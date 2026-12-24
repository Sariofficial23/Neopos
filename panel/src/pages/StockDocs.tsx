import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { api, ApiError, money, type L10n } from '../api'
import { useI18n } from '../i18n'
import { cleanQty, readQty, showQty, UNITS, type StockProduct, type Unit } from '../stockUi'
import { ErrorNote, Field, Modal } from '../ui'

export type DocKind = 'writeoffs' | 'stock-counts'
type DocRow = { id: string; number: number; note: string | null; total: number; surplus: number; createdAt: string; userName: string | null; positions: number }
type Flow = { start: number; supplied: number; sold: number; writtenOff: number; open: number; voided: number }
type DocItem = { id: string; productId: string; name: L10n; unit: Unit; qty: number; expected: number | null; first: boolean; cost: number; flow: Flow | null; portions: { name: L10n; qty: number } | null }

const W = {
  writeoff: { uz: 'Hisobdan chiqarish', ru: 'Списание' },
  count: { uz: 'Inventarizatsiya', ru: 'Инвентаризация' },
  emptyWriteoffs: { uz: 'Hisobdan chiqarishlar hali yo‘q', ru: 'Списаний пока нет' },
  emptyCounts: { uz: 'Inventarizatsiya hali o‘tkazilmagan', ru: 'Инвентаризаций пока не было' },
  date: { uz: 'Sana', ru: 'Дата' },
  reason: { uz: 'Sababi', ru: 'Причина' },
  reasonHint: { uz: 'Masalan: buzildi, to‘kildi', ru: 'Например: испортилось, разлили' },
  note: { uz: 'Izoh', ru: 'Примечание' },
  positions: { uz: 'Pozitsiyalar', ru: 'Позиций' },
  sum: { uz: 'Summa', ru: 'Сумма' },
  who: { uz: 'Kim kiritdi', ru: 'Кто внёс' },
  shortage: { uz: 'Kamomad', ru: 'Недостача' },
  surplus: { uz: 'Ortiqcha', ru: 'Излишек' },
  product: { uz: 'Mahsulot', ru: 'Продукт' },
  qty: { uz: 'Miqdori', ru: 'Количество' },
  choose: { uz: 'Mahsulotni tanlang', ru: 'Выберите продукт' },
  addRow: { uz: 'Qator qo‘shish', ru: 'Добавить строку' },
  countHint: {
    uz: 'Ombordagi va oshxonadagi mahsulotni sanang va yozing. Qancha bo‘lishi kerakligi saqlangandan keyin ko‘rinadi. Sanalmaganini bo‘sh qoldiring, tugaganiga 0 yozing.',
    ru: 'Посчитайте продукты на складе и на кухне и запишите. Сколько должно быть, программа покажет после сохранения. Что не считали — оставьте пустым, закончилось — напишите 0.',
  },
  draft: { uz: 'Oynani yopsangiz ham yozganlaringiz saqlanib turadi.', ru: 'Окно можно закрыть: записанное не пропадёт.' },
  counted: { uz: 'Sanaldi', ru: 'Посчитано' },
  search: { uz: 'Qidirish', ru: 'Поиск' },
  confirmCount: { uz: 'Inventarizatsiya saqlansinmi? Qoldiqlar siz yozgan miqdorga tenglashadi. Uni o‘chirib bo‘lmaydi.', ru: 'Сохранить инвентаризацию? Остатки станут равны записанным. Удалить её нельзя.' },
  expected: { uz: 'Bo‘lishi kerak', ru: 'Должно быть' },
  fact: { uz: 'Sanaldi', ru: 'Насчитали' },
  diff: { uz: 'Farq', ru: 'Разница' },
  first: { uz: 'boshlang‘ich qoldiq', ru: 'начальный остаток' },
  portions: { uz: 'porsiya', ru: 'порц.' },
  start: { uz: 'edi', ru: 'было' },
  supplied: { uz: 'keldi', ru: 'пришло' },
  sold: { uz: 'cheklar bo‘yicha', ru: 'ушло по чекам' },
  writtenOff: { uz: 'hisobdan chiqdi', ru: 'списано' },
  open: { uz: 'stollarda', ru: 'на столах' },
  voided: { uz: 'o‘chirilgan taomlarga', ru: 'на удалённые блюда' },
  noProducts: { uz: 'Avval ingredient yoki kirim qo‘shing.', ru: 'Сначала добавьте ингредиент или приход.' },
} as const

const when = (iso: string) => new Date(iso).toLocaleString('ru-RU', { timeZone: 'Asia/Tashkent', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })
const sumOf = (qty: number, cost: number) => Math.round((qty * cost) / 1000)

/** Список списаний или инвентаризаций; строка открывает документ. */
export function StockDocs({ kind, version }: { kind: DocKind; version: number }) {
  const { t, tErr, lang } = useI18n()
  const [rows, setRows] = useState<DocRow[] | null>(null)
  const [detail, setDetail] = useState<(DocRow & { items: DocItem[] }) | null>(null)
  const [error, setError] = useState<string | null>(null)
  const isCount = kind === 'stock-counts'
  const errText = useCallback((err: unknown) => tErr(err instanceof ApiError ? err.code : 'internal'), [tErr])

  useEffect(() => {
    let live = true
    setRows(null)
    api<DocRow[]>(`/${kind}`)
      .then((r) => live && (setRows(r), setError(null)))
      .catch((err) => live && setError(errText(err)))
    return () => {
      live = false
    }
  }, [kind, version, errText])

  const open = (id: string) =>
    api<DocRow & { items: DocItem[] }>(`/${kind}/${id}`)
      .then(setDetail)
      .catch((err) => setError(errText(err)))

  return (
    <>
      <ErrorNote text={error} />
      {!rows && !error && <div className="text-sm text-slate-500">{t('loading')}</div>}
      {rows && (
        <div className="card overflow-x-auto">
          <table className="w-full min-w-[640px] text-left text-sm">
            <thead className="border-b border-slate-200 text-xs uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-3">№</th>
                <th className="px-4 py-3">{W.date[lang]}</th>
                <th className="px-4 py-3">{isCount ? W.note[lang] : W.reason[lang]}</th>
                <th className="px-4 py-3 text-right">{W.positions[lang]}</th>
                <th className="px-4 py-3 text-right">{isCount ? W.shortage[lang] : W.sum[lang]}</th>
                {isCount && <th className="px-4 py-3 text-right">{W.surplus[lang]}</th>}
                <th className="px-4 py-3">{W.who[lang]}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-slate-500">
                    {isCount ? W.emptyCounts[lang] : W.emptyWriteoffs[lang]}
                  </td>
                </tr>
              )}
              {rows.map((d) => (
                <tr key={d.id} className="cursor-pointer hover:bg-slate-50" onClick={() => void open(d.id)}>
                  <td className="px-4 py-3 font-medium text-brand-600">{d.number}</td>
                  <td className="px-4 py-3">{when(d.createdAt)}</td>
                  <td className="px-4 py-3">{d.note || '—'}</td>
                  <td className="px-4 py-3 text-right tabular-nums">{d.positions}</td>
                  <td className={`px-4 py-3 text-right font-medium tabular-nums ${isCount && d.total > 0 ? 'text-red-600' : ''}`}>{d.total ? money(d.total) : '—'}</td>
                  {isCount && <td className="px-4 py-3 text-right tabular-nums">{d.surplus ? money(d.surplus) : '—'}</td>}
                  <td className="px-4 py-3 text-slate-600">{d.userName ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {detail && (
        <Modal title={`${isCount ? W.count[lang] : W.writeoff[lang]} №${detail.number} · ${when(detail.createdAt)}`} onClose={() => setDetail(null)} wide>
          {isCount ? <CountDetail doc={detail} /> : <WriteoffDetail doc={detail} />}
        </Modal>
      )}
    </>
  )
}

function WriteoffDetail({ doc }: { doc: DocRow & { items: DocItem[] } }) {
  const { lang } = useI18n()
  return (
    <div className="space-y-4 text-sm">
      <div className="text-slate-600">
        {W.reason[lang]}: <b className="text-slate-900">{doc.note}</b>
      </div>
      <div className="divide-y divide-slate-100 rounded-lg border border-slate-200">
        {doc.items.map((i) => (
          <div key={i.id} className="flex items-center justify-between gap-3 px-3 py-2">
            <span className="min-w-0 flex-1 truncate font-medium">{i.name[lang]}</span>
            <span className="tabular-nums text-slate-600">
              {showQty(i.qty)} {UNITS[i.unit].big[lang]}
            </span>
            <b className="w-28 text-right tabular-nums">{money(sumOf(i.qty, i.cost))}</b>
          </div>
        ))}
      </div>
    </div>
  )
}

/** Итог инвентаризации: сначала самые дорогие недостачи, под каждой — откуда взялась ожидаемая цифра. */
function CountDetail({ doc }: { doc: DocRow & { items: DocItem[] } }) {
  const { lang } = useI18n()
  const items = useMemo(() => {
    const loss = (i: DocItem) => (i.first ? 0 : sumOf(i.qty - (i.expected ?? 0), i.cost))
    return [...doc.items].sort((a, b) => loss(a) - loss(b))
  }, [doc])
  return (
    <div className="space-y-4 text-sm">
      <div className="grid grid-cols-2 gap-3">
        <div className={`rounded-lg px-4 py-3 ${doc.total > 0 ? 'bg-red-50 text-red-700' : 'bg-slate-50'}`}>
          <div className="text-xs uppercase tracking-wide">{W.shortage[lang]}</div>
          <div className="text-xl font-bold tabular-nums">{money(doc.total)}</div>
        </div>
        <div className="rounded-lg bg-slate-50 px-4 py-3">
          <div className="text-xs uppercase tracking-wide text-slate-500">{W.surplus[lang]}</div>
          <div className="text-xl font-bold tabular-nums">{money(doc.surplus)}</div>
        </div>
      </div>
      {doc.note && <div className="text-slate-600">{doc.note}</div>}
      <div className="overflow-x-auto rounded-lg border border-slate-200">
        <table className="w-full min-w-[560px] text-left">
          <thead className="border-b border-slate-200 text-xs uppercase tracking-wide text-slate-500">
            <tr>
              <th className="px-3 py-2">{W.product[lang]}</th>
              <th className="px-3 py-2 text-right">{W.expected[lang]}</th>
              <th className="px-3 py-2 text-right">{W.fact[lang]}</th>
              <th className="px-3 py-2 text-right">{W.diff[lang]}</th>
              <th className="px-3 py-2 text-right">{W.sum[lang]}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {items.map((i) => {
              const diff = i.qty - (i.expected ?? 0)
              const unit = UNITS[i.unit].big[lang]
              const parts = i.flow
                ? (['start', 'supplied', 'sold', 'writtenOff', 'open'] as const).filter((k) => k === 'start' || i.flow![k] !== 0).map((k) => `${W[k][lang]} ${showQty(i.flow![k])}`)
                : []
              return (
                <tr key={i.id} className={`align-top ${!i.first && diff < 0 ? 'bg-red-50/60' : ''}`}>
                  <td className="px-3 py-2">
                    <div className="font-medium">{i.name[lang]}</div>
                    {!i.first && diff < 0 && i.portions && (
                      <div className="text-xs font-medium text-red-700">
                        ≈ {i.portions.qty} {W.portions[lang]} «{i.portions.name[lang]}»
                      </div>
                    )}
                    {!i.first && diff !== 0 && <div className="text-xs text-slate-500">{parts.join(' · ')}</div>}
                    {!i.first && diff < 0 && !!i.flow?.voided && (
                      <div className="text-xs text-slate-500">
                        {W.voided[lang]} — {showQty(i.flow.voided)} {unit}
                      </div>
                    )}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">{i.first ? '—' : `${showQty(i.expected ?? 0)} ${unit}`}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">
                    {showQty(i.qty)} {unit}
                  </td>
                  <td className={`whitespace-nowrap px-3 py-2 text-right font-medium tabular-nums ${!i.first && diff < 0 ? 'text-red-600' : ''}`}>
                    {i.first ? <span className="text-xs font-normal text-slate-500">{W.first[lang]}</span> : `${diff > 0 ? '+' : ''}${showQty(diff)}`}
                  </td>
                  <td className={`whitespace-nowrap px-3 py-2 text-right font-medium tabular-nums ${!i.first && diff < 0 ? 'text-red-600' : ''}`}>{i.first || !diff ? '—' : money(sumOf(diff, i.cost))}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}

type FormProps = { products: StockProduct[]; onClose: () => void; onSaved: () => void | Promise<void> }

export function WriteoffForm({ products, onClose, onSaved }: FormProps) {
  const { t, tErr, lang } = useI18n()
  const [note, setNote] = useState('')
  const [lines, setLines] = useState([{ key: 1, id: '', qty: '' }])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const by = useMemo(() => new Map(products.map((p) => [p.id, p])), [products])
  const set = (key: number, patch: { id?: string; qty?: string }) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)))
  const filled = lines.filter((l) => l.id || l.qty)
  const ready = filled.filter((l) => l.id && (readQty(l.qty) ?? 0) > 0)
  const valid = !!note.trim() && ready.length > 0 && ready.length === filled.length

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!valid) return
    setBusy(true)
    setError(null)
    try {
      await api('/writeoffs', { method: 'POST', body: { note, items: ready.map((l) => ({ productId: l.id, qty: readQty(l.qty) })) } })
      await onSaved()
    } catch (err) {
      setError(tErr(err instanceof ApiError ? err.code : 'internal'))
      setBusy(false)
    }
  }

  return (
    <Modal title={W.writeoff[lang]} onClose={onClose} wide>
      {products.length === 0 ? (
        <div className="text-sm text-slate-600">{W.noProducts[lang]}</div>
      ) : (
        <form onSubmit={submit} className="space-y-4">
          <Field label={W.reason[lang]} hint={W.reasonHint[lang]}>
            <input className="input" autoFocus maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />
          </Field>
          <div className="space-y-2">
            {lines.map((l) => {
              const taken = new Set(lines.filter((x) => x.key !== l.key).map((x) => x.id))
              const p = by.get(l.id)
              return (
                <div key={l.key} className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_160px_28px] sm:items-center">
                  <select className="input" aria-label={W.product[lang]} value={l.id} onChange={(e) => set(l.key, { id: e.target.value })}>
                    <option value="">{W.choose[lang]}</option>
                    {products
                      .filter((x) => !taken.has(x.id))
                      .map((x) => (
                        <option key={x.id} value={x.id}>
                          {x.name[lang]}
                        </option>
                      ))}
                  </select>
                  <span className="flex items-center gap-2">
                    <input className="input tabular-nums" inputMode="decimal" aria-label={W.qty[lang]} placeholder={W.qty[lang]} value={l.qty} onChange={(e) => set(l.key, { qty: cleanQty(e.target.value) })} />
                    <span className="w-9 shrink-0 text-sm text-slate-500">{p ? UNITS[p.unit].big[lang] : ''}</span>
                  </span>
                  <button type="button" className="cursor-pointer text-lg text-slate-400 hover:text-red-600" aria-label={t('delete')} onClick={() => setLines((ls) => (ls.length > 1 ? ls.filter((x) => x.key !== l.key) : ls))}>
                    ×
                  </button>
                </div>
              )
            })}
            <button type="button" className="cursor-pointer text-sm font-medium text-brand-600 hover:underline" onClick={() => setLines((ls) => [...ls, { key: Math.max(...ls.map((x) => x.key)) + 1, id: '', qty: '' }])}>
              + {W.addRow[lang]}
            </button>
          </div>
          <ErrorNote text={error} />
          <div className="flex justify-end gap-2">
            <button type="button" className="btn btn-ghost" onClick={onClose}>
              {t('cancel')}
            </button>
            <button className="btn btn-primary" disabled={busy || !valid}>
              {t('save')}
            </button>
          </div>
        </form>
      )}
    </Modal>
  )
}

const DRAFT = 'neopos.stock.count'
const readDraft = (): Record<string, string> => {
  try {
    return JSON.parse(localStorage.getItem(DRAFT) ?? '{}') as Record<string, string>
  } catch {
    return {}
  }
}

/** Инвентаризация вслепую: остаток по программе здесь не показываем, чтобы его не переписали вместо пересчёта. */
export function CountForm({ products, onClose, onSaved }: FormProps) {
  const { t, tErr, lang } = useI18n()
  const [values, setValues] = useState(readDraft)
  const [note, setNote] = useState('')
  const [query, setQuery] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    try {
      localStorage.setItem(DRAFT, JSON.stringify(values))
    } catch {
      /* хранилище недоступно */
    }
  }, [values])

  const items = products.flatMap((p) => {
    const qty = readQty(values[p.id] ?? '')
    return qty === null ? [] : [{ productId: p.id, qty }]
  })
  const q = query.trim().toLowerCase()
  const shown = products.filter((p) => !q || p.name.uz.toLowerCase().includes(q) || p.name.ru.toLowerCase().includes(q))

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!items.length || !window.confirm(`${W.counted[lang]}: ${items.length} / ${products.length}\n\n${W.confirmCount[lang]}`)) return
    setBusy(true)
    setError(null)
    try {
      await api('/stock-counts', { method: 'POST', body: { note: note || null, items } })
      setValues({})
      localStorage.removeItem(DRAFT)
      await onSaved()
    } catch (err) {
      setError(tErr(err instanceof ApiError ? err.code : 'internal'))
      setBusy(false)
    }
  }

  return (
    <Modal title={W.count[lang]} onClose={onClose} wide>
      {products.length === 0 ? (
        <div className="text-sm text-slate-600">{W.noProducts[lang]}</div>
      ) : (
        <form onSubmit={submit} className="space-y-4">
          <p className="text-sm text-slate-600">
            {W.countHint[lang]} {W.draft[lang]}
          </p>
          {products.length > 12 && <input className="input" type="search" placeholder={W.search[lang]} aria-label={W.search[lang]} value={query} onChange={(e) => setQuery(e.target.value)} />}
          <div className="max-h-[45vh] divide-y divide-slate-100 overflow-y-auto rounded-lg border border-slate-200">
            {shown.map((p) => (
              <label key={p.id} data-count-row className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                <span className="min-w-0 flex-1 truncate font-medium">{p.name[lang]}</span>
                <input className="input w-28 text-right tabular-nums" inputMode="decimal" value={values[p.id] ?? ''} onChange={(e) => setValues((v) => ({ ...v, [p.id]: cleanQty(e.target.value) }))} />
                <span className="w-9 shrink-0 text-slate-500">{UNITS[p.unit].big[lang]}</span>
              </label>
            ))}
          </div>
          <Field label={W.note[lang]}>
            <input className="input" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />
          </Field>
          <ErrorNote text={error} />
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm text-slate-600">
              {W.counted[lang]}: <b className="tabular-nums">{items.length}</b> / {products.length}
            </span>
            <div className="flex gap-2">
              <button type="button" className="btn btn-ghost" onClick={onClose}>
                {t('cancel')}
              </button>
              <button className="btn btn-primary" disabled={busy || !items.length}>
                {t('save')}
              </button>
            </div>
          </div>
        </form>
      )}
    </Modal>
  )
}
