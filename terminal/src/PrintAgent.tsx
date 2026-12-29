import { useEffect } from 'react'
import { api, ApiError, device, type Boot, type Lang, type Receipt } from './api'
import { OFFLINE, ON_MAIN } from './offline'
import { desktop, guestReceipt, kitchenSlips, loadLogo, printSlips } from './print'

/** Для бегунка и счёта хватает этих данных заведения: сотрудник на кассе может быть и не вошёл. */
type Venue = Pick<Boot, 'venue' | 'print' | 'printers' | 'brand' | 'askGuests' | 'departments' | 'saleTypes'>
type Job = { id: string; lang: Lang; copy: boolean; itemIds: string[]; keys: string[]; receipt: Receipt }

async function printJob(job: Job, venue: Venue) {
  const boot = venue as Boot
  const items = job.receipt.items.filter((i) => job.itemIds.includes(i.id))
  const slip = (key: string) =>
    key === 'bill'
      ? [guestReceipt(job.receipt, boot, job.lang, { final: false, copy: job.copy })]
      : kitchenSlips(job.receipt, items.filter((i) => (i.departmentId ?? '') === key), boot, job.lang)
  // Отделы печатают одновременно, и об отказе одного принтера телефон узнаёт отдельно.
  const parts = await Promise.all(
    job.keys.map(async (key) => ({
      key,
      error: await printSlips(slip(key), { printers: venue.printers, lang: job.lang }).catch((e: Error) => e.message || 'print_failed'),
    })),
  )
  await api(`/print/${job.id}`, { method: 'POST', body: { parts }, as: 'device' })
}

const PRINT_KEY = 'neopos.printPhones'
/** Печатать ли заказы с телефонов здесь. Выключают на второй кассе, где принтеров нет. */
export const printsPhones = () => localStorage.getItem(PRINT_KEY) !== '0'
export function setPrintsPhones(on: boolean) {
  localStorage.setItem(PRINT_KEY, on ? '1' : '0')
  window.dispatchEvent(new Event(PRINT_KEY))
}
/** Сервер держит запрос 20 секунд. Молчит дольше — связь оборвалась, спрашиваем заново. */
const SILENT_MS = 45_000

/**
 * Касса в приложении для Windows (без интернета — на главном компьютере) печатает заказы с телефонов
 * официантов. Работает всегда, пока программа открыта: и на экране ПИН-кода, и в свёрнутом окне — поэтому ждёт ответа сервера, а не опрашивает его по таймеру.
 */
export function usePrintAgent() {
  useEffect(() => {
    if (!desktop || (OFFLINE && !ON_MAIN)) return
    let stop = new AbortController()
    const run = async ({ signal }: AbortController) => {
      while (!signal.aborted) {
        const one = new AbortController()
        const cancel = () => one.abort()
        signal.addEventListener('abort', cancel)
        const timer = window.setTimeout(cancel, SILENT_MS)
        try {
          if (!device.get()) throw new Error('no_device')
          const res = await api<{ jobs: Job[]; venue?: Venue }>('/print/next', { as: 'device', signal: one.signal })
          if (!res.jobs.length) continue
          await loadLogo(res.venue!)
          // Следующие заказы не ждут, пока напечатаются эти.
          for (const job of res.jobs) void printJob(job, res.venue!).catch(() => undefined)
        } catch (err) {
          // 404: главный терминал локальной сети — телефонов у него нет (или сервер ещё не обновился).
          const pause = err instanceof ApiError && err.status === 404 ? 5 * 60_000 : OFFLINE ? 2000 : 10_000
          await new Promise((r) => window.setTimeout(r, pause))
        } finally {
          window.clearTimeout(timer)
          signal.removeEventListener('abort', cancel)
        }
      }
    }
    const start = () => {
      stop.abort()
      stop = new AbortController()
      if (OFFLINE || printsPhones()) void run(stop)
    }
    start()
    window.addEventListener(PRINT_KEY, start)
    return () => {
      window.removeEventListener(PRINT_KEY, start)
      stop.abort()
    }
  }, [])
}
