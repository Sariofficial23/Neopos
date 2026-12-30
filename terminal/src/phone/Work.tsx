import { useCallback, useEffect, useRef, useState } from 'react'
import type { Boot, Lang, OpenReceipt, Receipt } from '../api'
import { money } from '../api'
import { Bottom, type T, type Table } from './parts'
import { Comment, Done, Guests, Hall, Menu, OrderView } from './screens'
import { call, codeOf, draftOf, linesTotal, merge, newLines, unsure, useJobs, useStored, uuid, type Draft, type Drafts, type JobView, type OrderResult, type Sent } from './store'

type Screen = { name: 'hall' } | { name: 'menu' | 'order'; table: Table } | { name: 'done'; table: Table; jobs: string[] }
type Sheet = { kind: 'guests'; table: Table } | { kind: 'receipts'; table: Table; list: OpenReceipt[] } | { kind: 'comment'; index: number }
type Open = { rev?: string; receipts: OpenReceipt[]; busyTables: string[] }

const HALL: Screen = { name: 'hall' }
const failedPart = (v?: JobView) => !!v?.done && v.parts.some((p) => p.error != null)

type Props = { boot: Boot; lang: Lang; t: T; tErr: (c: string) => string; reload: () => Promise<void>; onLogout: () => void }

/** Работа официанта: столы, меню с заказом, отправка на кухню и счёт. */
export function Work({ boot, lang, t, tErr, reload, onLogout }: Props) {
  const [screen, setScreen] = useState<Screen>(HALL)
  const [sheet, setSheet] = useState<Sheet | null>(null)
  const [open, setOpen] = useState<Open>({ receipts: [], busyTables: [] })
  const [receipt, setReceipt] = useState<Receipt | null>(null)
  const [hallId, setHallId] = useState('')
  const [offline, setOffline] = useState(false)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const [drafts, setDrafts, draftsNow] = useStored<Drafts>(`neopos.phone.drafts.${boot.user.userId}`, {})
  const [sent, setSent] = useStored<Sent[]>(`neopos.phone.sent.${boot.user.userId}`, [])
  const forget = useCallback((id: string) => setSent((all) => all.filter((s) => s.id !== id)), [setSent])
  const { views, put } = useJobs(sent, forget)
  const table = screen.name === 'hall' ? null : screen.table
  const tableId = table?.id
  const receiptId = receipt?.id ?? null
  /** Счёт уже просили, а касса не ответила: повтор с тем же номером не напечатает его дважды */
  const billAsk = useRef<{ receiptId: string; id: string } | null>(null)
  const guests = useRef(1)

  useEffect(() => {
    if (!note) return
    // Подсказка уходит сама или при следующем нажатии, чтобы не закрывать новый экран.
    const clear = () => setNote('')
    window.addEventListener('click', clear, true)
    const timer = window.setTimeout(clear, 3000)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('click', clear, true)
    }
  }, [note])

  // ── Кнопка «Назад» телефона ведёт на экран выше, а не закрывает приложение ──
  const guard = useRef(false)
  useEffect(() => {
    const deep = screen.name !== 'hall' || sheet !== null
    if (deep && !guard.current) {
      guard.current = true
      history.pushState(null, '')
    } else if (!deep && guard.current) {
      guard.current = false
      history.back()
    }
  }, [screen, sheet])
  const up = () => {
    if (sheet) setSheet(null)
    else setScreen(screen.name === 'order' ? { name: 'menu', table: screen.table } : HALL)
  }
  const upNow = useRef(up)
  upNow.current = up
  useEffect(() => {
    const onPop = () => {
      if (!guard.current) return
      guard.current = false
      upNow.current()
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  // ── Столы и открытый чек обновляются сами: их меняют и с кассы ──
  const refresh = useCallback(async () => {
    try {
      setOpen(await call<Open>('/pos/receipts'))
      setOffline(false)
    } catch (err) {
      if (codeOf(err) === 'network') setOffline(true)
    }
  }, [])
  useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => void refresh(), 5000)
    // Достали телефон из кармана — сразу свежие данные.
    const back = () => document.visibilityState === 'visible' && void refresh()
    document.addEventListener('visibilitychange', back)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', back)
    }
  }, [refresh])
  // Меню, стоп-лист или настройки поменяли — забираем их сразу, а не ждём общего обновления.
  const stale = !!open.rev && open.rev !== boot.rev
  useEffect(() => {
    if (stale) void reload()
  }, [stale, open.rev, boot.rev, reload])
  useEffect(() => {
    if (!receiptId || !tableId) return
    let alive = true
    const timer = window.setInterval(() => {
      call<Receipt>(`/pos/receipts/${receiptId}`)
        // Чек закрыли на кассе или перенесли на другой стол — у этого стола его больше нет.
        .then((r) => alive && setReceipt(r.status === 'open' && r.tableId === tableId ? r : null))
        .catch(() => undefined)
    }, 5000)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [receiptId, tableId])

  // ── Черновик ──
  const draft = tableId ? draftOf(drafts, tableId) : null
  const setDraft = (id: string, fn: (d: Draft) => Draft) =>
    setDrafts((all) => {
      const next = fn(draftOf(all, id))
      const rest = { ...all }
      delete rest[id]
      return next.lines.length || next.out ? { ...rest, [id]: next } : rest
    })
  const add = (productId: string) =>
    tableId && setDraft(tableId, (d) => ({ ...d, guests: guests.current, lines: merge([...d.lines, { productId, qty: 1000, comment: null }]) }))
  const change = (index: number, by: number) =>
    tableId && setDraft(tableId, (d) => ({ ...d, lines: d.lines.map((l, i) => (i === index ? { ...l, qty: l.qty + by } : l)).filter((l) => l.qty > 0) }))
  const comment = (index: number, text: string) =>
    tableId && setDraft(tableId, (d) => ({ ...d, lines: merge(d.lines.map((l, i) => (i === index ? { ...l, comment: text.trim() || null } : l))) }))

  // ── Стол ──
  async function enter(tb: Table, r?: OpenReceipt, people = draftOf(draftsNow.current, tb.id).guests) {
    if (busy) return
    guests.current = people
    if (!r) {
      setReceipt(null)
      setSheet(null)
      setScreen({ name: 'menu', table: tb })
      return
    }
    setBusy(true)
    try {
      setReceipt(await call<Receipt>(`/pos/receipts/${r.id}`))
      setSheet(null)
      setScreen({ name: 'menu', table: tb })
    } catch (err) {
      if (codeOf(err) === 'network') setOffline(true)
      else setNote(tErr(codeOf(err)))
      void refresh()
    } finally {
      setBusy(false)
    }
  }
  function tap(tb: Table, list: OpenReceipt[]) {
    if (list.length > 1) setSheet({ kind: 'receipts', table: tb, list })
    else if (list.length) void enter(tb, list[0])
    else if (open.busyTables.includes(tb.id)) setNote(tErr('table_taken'))
    // Свободный стол спрашивает число гостей, если это включено в настройках.
    else if (boot.askGuests && !drafts[tb.id]) setSheet({ kind: 'guests', table: tb })
    else void enter(tb)
  }

  // ── Отправка ──
  function accept(tb: Table, res: OrderResult) {
    setReceipt(res.receipt)
    setOffline(false)
    put(res.job)
    const items = res.receipt.items.filter((i) => res.job.itemIds.includes(i.id)).map((i) => ({ dep: i.departmentId ?? '', name: i.name, qty: i.qty }))
    setSent((all) => [...all.filter((s) => s.id !== res.job.id), { id: res.job.id, tableId: tb.id, tableName: tb.name, items }].slice(-50))
    return res.job.id
  }

  const unsentOnKassa = !!receipt?.items.some((i) => !i.sent && !i.voided)

  /** Отправляет всё новое. Сначала то, на что касса не ответила, — с прежним номером, потом добавленное позже. */
  async function flush(tb: Table): Promise<{ jobs: string[]; receiptId: string | null }> {
    const jobs: string[] = []
    let target = receiptId
    let waiting = unsentOnKassa
    for (;;) {
      let d = draftOf(draftsNow.current, tb.id)
      if (!d.out) {
        if (!d.lines.length && !waiting) return { jobs, receiptId: target }
        const out = { id: uuid(), receiptId: target, lines: d.lines }
        setDraft(tb.id, (x) => ({ guests: x.guests, lines: [], out }))
        d = draftOf(draftsNow.current, tb.id)
      }
      const out = d.out!
      try {
        const body = { id: out.id, receiptId: out.receiptId, tableId: tb.id, guests: d.guests, items: out.lines }
        const res = await call<OrderResult>('/pos/phone/order', { method: 'POST', body })
        setDraft(tb.id, (x) => ({ guests: x.guests, lines: x.lines }))
        jobs.push(accept(tb, res))
        target = res.receipt.id
        waiting = false
      } catch (err) {
        // Касса ответила отказом: заказа нет, блюда возвращаются в черновик. Молчит — ждём повтора с тем же номером.
        if (!unsure(err)) setDraft(tb.id, (x) => ({ guests: x.guests, lines: merge([...out.lines, ...x.lines]) }))
        throw err
      }
    }
  }

  async function run(work: (tb: Table) => Promise<string[]>) {
    if (busy || !table) return
    setBusy(true)
    try {
      const jobs = await work(table)
      if (jobs.length) setScreen({ name: 'done', table, jobs })
    } catch (err) {
      const code = codeOf(err)
      if (code === 'network') setOffline(true)
      else setNote(tErr(code))
      if (code === 'receipt_closed') setReceipt(null)
      if (['product_stopped', 'bad_product', 'shift_closed'].includes(code)) void reload()
    } finally {
      setBusy(false)
      void refresh()
    }
  }
  const send = () => void run(async (tb) => (await flush(tb)).jobs)
  const bill = () =>
    void run(async (tb) => {
      const { jobs, receiptId: id } = await flush(tb)
      if (!id) return jobs
      if (billAsk.current?.receiptId !== id) billAsk.current = { receiptId: id, id: uuid() }
      const res = await call<OrderResult>('/pos/phone/bill', { method: 'POST', body: { id: billAsk.current.id, receiptId: id } })
      billAsk.current = null
      return [...jobs, accept(tb, res)]
    })
  async function retry(ids: string[]) {
    setBusy(true)
    try {
      for (const id of ids) put(await call<JobView>(`/pos/phone/jobs/${id}/retry`, { method: 'POST', body: {} }))
    } catch (err) {
      setNote(codeOf(err) === 'network' ? t('ph.offline') : tErr(codeOf(err)))
    } finally {
      setBusy(false)
    }
  }

  // Напечаталось, и официант уже ушёл с экрана — следить больше не за чем.
  const shown = screen.name === 'done' ? screen.jobs : null
  useEffect(() => {
    const ready = sent.filter((s) => views[s.id]?.done && !failedPart(views[s.id]) && !shown?.includes(s.id))
    if (ready.length) setSent((all) => all.filter((s) => !ready.some((r) => r.id === s.id)))
  }, [sent, views, shown, setSent])
  /** Официант видел, что не напечаталось: напоминать об этом на экране столов незачем */
  const closeDone = () => {
    if (shown) setSent((all) => all.filter((s) => !(shown.includes(s.id) && views[s.id]?.done)))
    setScreen(HALL)
  }

  const fresh = draft ? newLines(draft) : []
  // Процент обслуживания касса добавит сама — показываем сумму сразу с ним.
  const serviceBp = receipt?.serviceBp ?? boot.saleTypes.find((s) => s.kind === 'hall')?.serviceBp ?? 0
  const total = (receipt?.total ?? 0) + Math.round(linesTotal(boot, fresh) * (1 + serviceBp / 10_000))
  const view = table && draft && {
    boot,
    lang,
    t,
    title: `${t('table')} ${table.name}`,
    receipt,
    draft,
    fresh,
    total,
    busy,
    canSend: fresh.length > 0 || unsentOnKassa,
    warn: draft.out && !busy ? t('ph.kept') : offline ? t('ph.offline') : '',
    sendText: busy ? t('ph.sending') : draft.out ? t('ph.resend') : t('ph.send'),
    onBack: up,
    onSend: send,
  }

  return (
    <>
      {screen.name === 'hall' && (
        <Hall
          boot={boot}
          t={t}
          hallId={hallId}
          setHallId={setHallId}
          receipts={open.receipts}
          busyTables={open.busyTables}
          drafts={drafts}
          offline={offline}
          failed={sent.filter((s) => failedPart(views[s.id]))}
          onFailed={(s) => setScreen({ name: 'done', table: { id: s.tableId, name: s.tableName }, jobs: [s.id] })}
          onTap={tap}
          onLogout={onLogout}
        />
      )}
      {screen.name === 'menu' && view && <Menu {...view} onAdd={add} onOrder={() => setScreen({ name: 'order', table: screen.table })} />}
      {screen.name === 'order' && view && <OrderView {...view} onChange={change} onComment={(index) => setSheet({ kind: 'comment', index })} onBill={bill} />}
      {screen.name === 'done' && (
        <Done
          title={`${t('table')} ${screen.table.name}`}
          boot={boot}
          lang={lang}
          t={t}
          busy={busy}
          jobs={screen.jobs.map((id) => ({ sent: sent.find((s) => s.id === id), view: views[id] }))}
          onRetry={(ids) => void retry(ids)}
          onClose={closeDone}
        />
      )}

      {sheet?.kind === 'receipts' && (
        <Bottom title={`${t('table')} ${sheet.table.name}`} close={t('ph.close')} onClose={up}>
          {sheet.list.map((r) => (
            <button key={r.id} className="li" onClick={() => void enter(sheet.table, r)}>
              <span className="n">
                №{r.number}
                <small>{r.waiterName}</small>
              </span>
              <b className="num">{money(r.total)}</b>
            </button>
          ))}
        </Bottom>
      )}
      {sheet?.kind === 'guests' && <Guests t={t} onClose={up} onDone={(n) => void enter(sheet.table, undefined, n)} />}
      {sheet?.kind === 'comment' && draft?.lines[sheet.index] && (
        <Comment
          t={t}
          title={boot.products.find((p) => p.id === draft.lines[sheet.index].productId)?.name[lang] ?? ''}
          value={draft.lines[sheet.index].comment ?? ''}
          onClose={up}
          onSave={(text) => {
            comment(sheet.index, text)
            setSheet(null)
          }}
        />
      )}
      {note && (
        <div className="toast" role="status">
          {note}
        </div>
      )}
    </>
  )
}
