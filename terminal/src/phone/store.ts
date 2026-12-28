import { useCallback, useEffect, useRef, useState } from 'react'
import { api, ApiError, type Boot, type L10n, type Receipt } from '../api'

/** Строка заказа, которая ещё не ушла на кухню. */
export type Line = { productId: string; qty: number; comment: string | null }

/** Заказ, на который касса не ответила. Номер не меняется: сколько раз ни отправь, на кухню он попадёт один раз. */
type Outgoing = { id: string; receiptId: string | null; lines: Line[] }

/** Черновик стола: лежит в телефоне, пока касса не подтвердит заказ. */
export type Draft = { guests: number; lines: Line[]; out?: Outgoing }
export type Drafts = Record<string, Draft>

/** Как напечаталось: error — null напечатано, строка — ошибка, нет — ещё печатается. */
export type JobView = {
  id: string
  receiptId: string
  itemIds: string[]
  done: boolean
  waiting: boolean
  seconds: number
  parts: { key: string; error?: string | null }[]
}
/** Отправленное, за печатью которого следит телефон. */
export type Sent = { id: string; tableId: string; tableName: string; items: { dep: string; name: L10n; qty: number }[] }
export type OrderResult = { receipt: Receipt; job: JobView }

/** crypto.randomUUID есть только на https, а касса в локальной сети открывается по http. */
export function uuid() {
  const b = crypto.getRandomValues(new Uint8Array(16))
  b[6] = (b[6] & 15) | 64
  b[8] = (b[8] & 63) | 128
  return [...b].map((x, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') + x.toString(16).padStart(2, '0')).join('')
}

/** Состояние, которое переживает закрытие приложения. Читать можно сразу после записи — через ref. */
export function useStored<T>(key: string, empty: T) {
  const [value, setValue] = useState<T>(() => {
    try {
      return (JSON.parse(localStorage.getItem(key) ?? 'null') as T | null) ?? empty
    } catch {
      return empty
    }
  })
  const ref = useRef(value)
  const update = useCallback(
    (fn: (v: T) => T) => {
      ref.current = fn(ref.current)
      setValue(ref.current)
      try {
        localStorage.setItem(key, JSON.stringify(ref.current))
      } catch {
        /* память телефона заполнена — работаем до закрытия приложения */
      }
    },
    [key],
  )
  return [value, update, ref] as const
}

/** Одинаковые блюда с одинаковым комментарием — одна строка. */
export const merge = (lines: Line[]) =>
  lines.reduce<Line[]>((all, l) => {
    const same = all.find((x) => x.productId === l.productId && x.comment === l.comment)
    return same ? all.map((x) => (x === same ? { ...x, qty: x.qty + l.qty } : x)) : [...all, l]
  }, [])

export const draftOf = (drafts: Drafts, tableId: string): Draft => drafts[tableId] ?? { guests: 1, lines: [] }
export const newLines = (d: Draft) => [...(d.out?.lines ?? []), ...d.lines]
export const linesTotal = (boot: Boot, lines: Line[]) =>
  lines.reduce((sum, l) => sum + Math.round(((boot.products.find((p) => p.id === l.productId)?.price ?? 0) * l.qty) / 1000), 0)

/** Запрос с пределом ожидания: на слабом Wi‑Fi телефон иначе ждал бы ответа минутами. */
export async function call<T>(path: string, init: { method?: string; body?: unknown; as?: 'user' | 'device' | 'none' } = {}): Promise<T> {
  const ctrl = new AbortController()
  const timer = window.setTimeout(() => ctrl.abort(), 8000)
  try {
    return await api<T>(path, { ...init, signal: ctrl.signal })
  } finally {
    window.clearTimeout(timer)
  }
}

/** Касса не ответила или не успела: неизвестно, принят ли заказ. */
export const unsure = (err: unknown) => !(err instanceof ApiError) || err.status === 0 || err.status >= 500 || err.status === 401

export const codeOf = (err: unknown) => (err instanceof ApiError ? err.code : 'network')

/** Следит за печатью отправленных заказов, даже если официант уже ушёл к другому столу. */
export function useJobs(sent: Sent[], forget: (id: string) => void) {
  const [views, setViews] = useState<Record<string, JobView>>({})
  const put = useCallback((v: JobView) => setViews((all) => ({ ...all, [v.id]: v })), [])
  const key = sent
    .filter((s) => !views[s.id]?.done)
    .map((s) => s.id)
    .join()
  useEffect(() => {
    if (!key) return
    const load = () =>
      key.split(',').forEach((id) =>
        call<JobView>(`/pos/phone/jobs/${id}`)
          .then(put)
          .catch((err) => {
            if (codeOf(err) === 'not_found') forget(id)
          }),
      )
    load()
    const timer = window.setInterval(load, 1500)
    return () => window.clearInterval(timer)
  }, [key, put, forget])
  return { views, put }
}
