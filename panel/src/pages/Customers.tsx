import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { api, ApiError, money, type L10n } from '../api'
import { useI18n } from '../i18n'
import { useSession } from '../session'
import { ErrorNote, Field, Modal, Segmented } from '../ui'

type Customer = { id: string; name: string; phone: string | null; note: string | null; balance: number }
type Operation = {
  id: string
  kind: 'receipt' | 'cancel' | 'payment' | 'debt'
  amount: number
  receiptNumber: number | null
  method: L10n | null
  note: string | null
  userName: string | null
  createdAt: string
}
type Profile = Customer & {
  spent: number
  discount: number
  count: number
  receipts: { id: string; number: number; total: number; closedAt: string | null; payments: { name: L10n; kind: string; amount: number }[] }[]
  operations: Operation[]
}
type Method = { id: string; kind: string; name: L10n }

const W = {
  title: { uz: 'Mijozlar', ru: 'Клиенты' },
  hint: {
    uz: 'Kassada chek «Mijoz balansi» bilan yopilsa, summa mijozning qarziga yoziladi. Minus — mijoz qarzdor.',
    ru: 'Когда на кассе чек закрывают способом «Баланс клиента», сумма записывается клиенту в долг. Минус — клиент должен.',
  },
  search: { uz: 'Ism yoki telefon', ru: 'Имя или телефон' },
  all: { uz: 'Hammasi', ru: 'Все' },
  debtors: { uz: 'Qarzdorlar', ru: 'Должники' },
  totalDebt: { uz: 'Jami qarz', ru: 'Всего должны' },
  name: { uz: 'Ism va familiya', ru: 'Имя и фамилия' },
  phone: { uz: 'Telefon', ru: 'Телефон' },
  note: { uz: 'Izoh', ru: 'Примечание' },
  balance: { uz: 'Balans', ru: 'Баланс' },
  actions: { uz: 'Amallar', ru: 'Действия' },
  empty: { uz: 'Mijozlar hali yo‘q', ru: 'Клиентов пока нет' },
  notFound: { uz: 'Hech narsa topilmadi', ru: 'Ничего не найдено' },
  newCustomer: { uz: 'Yangi mijoz', ru: 'Новый клиент' },
  editCustomer: { uz: 'Mijozni tahrirlash', ru: 'Изменить клиента' },
  operations: { uz: 'Operatsiyalar', ru: 'Операции' },
  receipts: { uz: 'Cheklar', ru: 'Чеки' },
  addOperation: { uz: 'Operatsiya qo‘shish', ru: 'Добавить операцию' },
  payment: { uz: 'Pul qaytardi', ru: 'Вернул деньги' },
  debt: { uz: 'Qarz yozish', ru: 'Записать долг' },
  amount: { uz: 'Summa, so‘m', ru: 'Сумма, сум' },
  method: { uz: 'To‘lov usuli', ru: 'Способ оплаты' },
  after: { uz: 'Yangi balans', ru: 'Баланс станет' },
  paymentHint: {
    uz: 'Bu yerdagi operatsiya kassadagi naqd pulni o‘zgartirmaydi. Naqd pulni kassada qabul qiling: «Mijozlar» → ⋮ → «Operatsiya yaratish».',
    ru: 'Операция отсюда не меняет наличные в кассе. Наличные принимайте на кассе: «Клиенты» → ⋮ → «Создать операцию».',
  },
  debtHint: { uz: 'Masalan, daftardagi eski qarz.', ru: 'Например, старый долг из тетради.' },
  noOperations: { uz: 'Operatsiyalar hali yo‘q', ru: 'Операций пока нет' },
  noReceipts: { uz: 'Cheklar hali yo‘q', ru: 'Чеков пока нет' },
  spent: { uz: 'Jami xaridlar', ru: 'Общая сумма расходов' },
  discount: { uz: 'Jami chegirma', ru: 'Общая скидка' },
  count: { uz: 'Jami cheklar', ru: 'Всего чеков' },
  confirmDelete: { uz: 'Mijoz o‘chirilsinmi?', ru: 'Удалить клиента?' },
  'op.receipt': { uz: 'Qarzga chek', ru: 'В долг по чеку' },
  'op.cancel': { uz: 'Chek bekor qilindi', ru: 'Отмена чека' },
  'op.payment': { uz: 'Pul qaytardi', ru: 'Вернул деньги' },
  'op.debt': { uz: 'Qarz yozildi', ru: 'Записан долг' },
  'err.customer_phone_taken': { uz: 'Bu raqamli mijoz allaqachon bor', ru: 'Клиент с таким номером уже есть' },
  'err.customer_has_balance': { uz: 'Balansi nolga teng bo‘lmagan mijozni o‘chirib bo‘lmaydi', ru: 'Нельзя удалить клиента, пока его баланс не равен нулю' },
  'err.customer_not_found': { uz: 'Mijoz topilmadi', ru: 'Клиент не найден' },
  'err.bad_method': { uz: 'Bu to‘lov turi o‘chirilgan', ru: 'Этот способ оплаты выключен' },
} as const

const signed = (n: number) => `${n < 0 ? '−' : ''}${money(Math.abs(n))}`
const tone = (n: number) => (n < 0 ? 'text-red-600' : n > 0 ? 'text-emerald-600' : '')
const phoneText = (p: string | null) => (p ? p.replace(/^\+998(\d{2})(\d{3})(\d{2})(\d{2})$/, '+998 $1 $2 $3 $4') : '—')
const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString('ru-RU', { timeZone: 'Asia/Tashkent', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—'

type Dialog = { kind: 'form'; edit: Customer | null } | { kind: 'operation'; customer: Customer } | { kind: 'history'; id: string }

/** «Клиенты»: список с балансами, как в Clopos «Маркетинг → Клиенты». */
export function CustomersPage() {
  const { t, tErr, lang } = useI18n()
  const { can } = useSession()
  const [rows, setRows] = useState<Customer[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<'all' | 'debtors'>('all')
  const [dialog, setDialog] = useState<Dialog | null>(null)
  // Меню строки рисуем поверх страницы: внутри таблицы с прокруткой его бы обрезало.
  const [menu, setMenu] = useState<{ customer: Customer; top: number; right: number } | null>(null)
  const canEdit = can('customers.edit')

  const errText = useCallback(
    (err: unknown) => {
      const code = err instanceof ApiError ? err.code : 'internal'
      const key = `err.${code}` as keyof typeof W
      return key in W ? W[key][lang] : tErr(code)
    },
    [tErr, lang],
  )

  const load = useCallback(async () => {
    try {
      setRows(await api<Customer[]>('/customers'))
      setError(null)
    } catch (err) {
      setError(errText(err))
    }
  }, [errText])
  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (!menu) return
    const close = () => setMenu(null)
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close()
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [menu])

  const shown = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean)
    const digits = /[^\d\s+()-]/.test(query) ? '' : query.replace(/\D/g, '')
    return (rows ?? []).filter(
      (c) =>
        (filter === 'all' || c.balance < 0) &&
        (words.every((w) => c.name.toLowerCase().includes(w)) || (digits.length >= 2 && (c.phone ?? '').includes(digits))),
    )
  }, [rows, query, filter])
  const totalDebt = useMemo(() => (rows ?? []).reduce((a, c) => a + Math.max(0, -c.balance), 0), [rows])

  async function remove(c: Customer) {
    if (!window.confirm(`${c.name}\n\n${W.confirmDelete[lang]}`)) return
    try {
      await api(`/customers/${c.id}`, { method: 'DELETE' })
      await load()
    } catch (err) {
      setError(errText(err))
    }
  }

  const done = () => {
    setDialog(null)
    void load()
  }
  const item = 'block w-full cursor-pointer px-4 py-2 text-left text-sm hover:bg-slate-50'

  return (
    <div className="mx-auto max-w-5xl">
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">{W.title[lang]}</h1>
        {canEdit && (
          <button className="btn btn-primary" onClick={() => setDialog({ kind: 'form', edit: null })}>
            + {t('create')}
          </button>
        )}
      </div>
      <p className="mb-4 text-sm text-slate-500">{W.hint[lang]}</p>

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <input type="search" className="input w-full sm:w-72" placeholder={W.search[lang]} aria-label={W.search[lang]} value={query} onChange={(e) => setQuery(e.target.value)} />
        <Segmented
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: W.all[lang] },
            { value: 'debtors', label: W.debtors[lang] },
          ]}
        />
        <div className="ml-auto text-sm text-slate-600">
          {W.totalDebt[lang]}: <b className={`tabular-nums ${totalDebt ? 'text-red-600' : 'text-slate-900'}`}>{money(totalDebt)}</b>
        </div>
      </div>

      <ErrorNote text={error} />
      {!rows && !error && <div className="text-sm text-slate-500">{t('loading')}</div>}

      {rows && (
        <div className="card overflow-x-auto">
          <table className="w-full min-w-[620px] text-left text-sm">
            <thead className="border-b border-slate-200 text-xs uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-3">{W.name[lang]}</th>
                <th className="px-4 py-3">{W.phone[lang]}</th>
                <th className="px-4 py-3">{W.note[lang]}</th>
                <th className="px-4 py-3 text-right">{W.balance[lang]}</th>
                <th className="w-14 px-4 py-3" aria-label={W.actions[lang]} />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {shown.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center text-slate-500">
                    {rows.length ? W.notFound[lang] : W.empty[lang]}
                  </td>
                </tr>
              )}
              {shown.map((c) => (
                <tr key={c.id} className="cursor-pointer hover:bg-slate-50" onClick={() => setDialog({ kind: 'history', id: c.id })}>
                  <td className="px-4 py-3 font-medium text-brand-600">{c.name}</td>
                  <td className="whitespace-nowrap px-4 py-3 tabular-nums">{phoneText(c.phone)}</td>
                  <td className="px-4 py-3 text-slate-600">{c.note ?? '—'}</td>
                  <td className={`whitespace-nowrap px-4 py-3 text-right font-medium tabular-nums ${tone(c.balance)}`}>{signed(c.balance)}</td>
                  <td className="px-2 py-1 text-right">
                    <button
                      type="button"
                      aria-label={`${W.actions[lang]}: ${c.name}`}
                      className="size-9 cursor-pointer rounded-lg text-lg text-slate-500 hover:bg-slate-200"
                      onClick={(e) => {
                        e.stopPropagation()
                        const r = e.currentTarget.getBoundingClientRect()
                        // У нижнего края экрана меню открывается вверх.
                        setMenu({ customer: c, top: Math.min(r.bottom + 4, window.innerHeight - 180), right: document.documentElement.clientWidth - r.right })
                      }}
                    >
                      ⋮
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {menu && (
        <div className="fixed inset-0 z-40" onClick={() => setMenu(null)}>
          <div role="menu" className="absolute min-w-52 rounded-xl border border-slate-200 bg-white py-1 shadow-lg" style={{ top: menu.top, right: menu.right }}>
            {canEdit && (
              <button role="menuitem" className={item} onClick={() => setDialog({ kind: 'form', edit: menu.customer })}>
                {t('edit')}
              </button>
            )}
            <button role="menuitem" className={item} onClick={() => setDialog({ kind: 'history', id: menu.customer.id })}>
              {W.operations[lang]}
            </button>
            {canEdit && (
              <>
                <button role="menuitem" className={item} onClick={() => setDialog({ kind: 'operation', customer: menu.customer })}>
                  {W.addOperation[lang]}
                </button>
                <button role="menuitem" className={`${item} text-red-600`} onClick={() => void remove(menu.customer)}>
                  {t('delete')}
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {dialog?.kind === 'form' && <CustomerForm edit={dialog.edit} errText={errText} onClose={() => setDialog(null)} onDone={done} />}
      {dialog?.kind === 'operation' && <OperationForm customer={dialog.customer} errText={errText} onClose={() => setDialog(null)} onDone={done} />}
      {dialog?.kind === 'history' && (
        <History id={dialog.id} errText={errText} onClose={() => setDialog(null)} onAdd={canEdit ? (customer) => setDialog({ kind: 'operation', customer }) : undefined} />
      )}
    </div>
  )
}

type FormProps = { errText: (err: unknown) => string; onClose: () => void; onDone: () => void }

function CustomerForm({ edit, errText, onClose, onDone }: FormProps & { edit: Customer | null }) {
  const { t, lang } = useI18n()
  const [form, setForm] = useState({ name: edit?.name ?? '', phone: edit?.phone ? phoneText(edit.phone) : '', note: edit?.note ?? '' })
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  async function submit(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    try {
      await api(edit ? `/customers/${edit.id}` : '/customers', { method: edit ? 'PATCH' : 'POST', body: form })
      onDone()
    } catch (err) {
      setError(errText(err))
      setBusy(false)
    }
  }

  return (
    <Modal title={edit ? W.editCustomer[lang] : W.newCustomer[lang]} onClose={onClose}>
      <form className="space-y-4" onSubmit={submit}>
        <Field label={W.name[lang]}>
          <input className="input" required autoFocus maxLength={80} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        </Field>
        <Field label={W.phone[lang]}>
          <input className="input" type="tel" maxLength={25} placeholder="+998 90 123 45 67" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
        </Field>
        <Field label={W.note[lang]}>
          <input className="input" maxLength={300} value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} />
        </Field>
        <ErrorNote text={error} />
        <div className="flex justify-end gap-2">
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            {t('cancel')}
          </button>
          <button className="btn btn-primary" disabled={busy || !form.name.trim()}>
            {t('save')}
          </button>
        </div>
      </form>
    </Modal>
  )
}

function OperationForm({ customer, errText, onClose, onDone }: FormProps & { customer: Customer }) {
  const { t, lang } = useI18n()
  const [type, setType] = useState<'payment' | 'debt'>('payment')
  const [amount, setAmount] = useState('')
  const [methods, setMethods] = useState<Method[]>([])
  const [methodId, setMethodId] = useState('')
  const [note, setNote] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const value = Number(amount)
  const after = customer.balance + (type === 'debt' ? -value : value)

  useEffect(() => {
    api<Method[]>('/customers/methods')
      .then((list) => {
        setMethods(list)
        // Из панели чаще всего отмечают перевод на счёт или карту, а не наличные.
        setMethodId((list.find((m) => m.kind !== 'cash') ?? list[0])?.id ?? '')
      })
      .catch((err: unknown) => setError(errText(err)))
  }, [errText])

  async function submit(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    try {
      await api(`/customers/${customer.id}/operations`, { method: 'POST', body: { type, amount: value, note, ...(type === 'payment' ? { methodId } : {}) } })
      onDone()
    } catch (err) {
      setError(errText(err))
      setBusy(false)
    }
  }

  return (
    <Modal title={W.addOperation[lang]} onClose={onClose}>
      <form className="space-y-4" onSubmit={submit}>
        <div className="flex justify-between gap-3 text-sm">
          <b>{customer.name}</b>
          <span>
            {W.balance[lang]}: <b className={`tabular-nums ${tone(customer.balance)}`}>{signed(customer.balance)}</b>
          </span>
        </div>
        <Segmented
          value={type}
          onChange={setType}
          options={[
            { value: 'payment', label: W.payment[lang] },
            { value: 'debt', label: W.debt[lang] },
          ]}
        />
        <Field label={W.amount[lang]}>
          <input className="input tabular-nums" inputMode="numeric" required autoFocus placeholder="0" value={amount && money(value)} onChange={(e) => setAmount(e.target.value.replace(/\D/g, '').slice(0, 12))} />
        </Field>
        {type === 'payment' && (
          <Field label={W.method[lang]}>
            <select className="input" required value={methodId} onChange={(e) => setMethodId(e.target.value)}>
              {methods.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name[lang]}
                </option>
              ))}
            </select>
          </Field>
        )}
        <Field label={W.note[lang]}>
          <input className="input" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
        <p className="text-xs text-slate-500">{type === 'payment' ? W.paymentHint[lang] : W.debtHint[lang]}</p>
        {value > 0 && (
          <div className="flex justify-between text-sm">
            <span>{W.after[lang]}</span>
            <b className={`tabular-nums ${tone(after)}`}>{signed(after)}</b>
          </div>
        )}
        <ErrorNote text={error} />
        <div className="flex justify-end gap-2">
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            {t('cancel')}
          </button>
          <button className="btn btn-primary" disabled={busy || value <= 0 || (type === 'payment' && !methodId)}>
            {t('save')}
          </button>
        </div>
      </form>
    </Modal>
  )
}

function History({ id, errText, onClose, onAdd }: { id: string; errText: (err: unknown) => string; onClose: () => void; onAdd?: (c: Customer) => void }) {
  const { t, lang } = useI18n()
  const [data, setData] = useState<Profile | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [tab, setTab] = useState<'operations' | 'receipts'>('operations')

  useEffect(() => {
    api<Profile>(`/customers/${id}`)
      .then(setData)
      .catch((err: unknown) => setError(errText(err)))
  }, [id, errText])

  const row = 'grid grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_auto] items-center gap-3 py-2.5 text-sm'
  return (
    <Modal wide title={data?.name ?? W.operations[lang]} onClose={onClose}>
      <ErrorNote text={error} />
      {!data && !error && <div className="text-sm text-slate-500">{t('loading')}</div>}
      {data && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <div className={`text-2xl font-semibold tabular-nums ${tone(data.balance)}`}>{signed(data.balance)}</div>
              <div className="text-sm text-slate-500">
                {W.balance[lang]} · {phoneText(data.phone)}
              </div>
            </div>
            {onAdd && (
              <button className="btn btn-primary" onClick={() => onAdd(data)}>
                {W.addOperation[lang]}
              </button>
            )}
          </div>
          <div className="flex flex-wrap gap-x-8 gap-y-2 text-sm text-slate-600">
            <span>
              {W.spent[lang]}: <b className="tabular-nums text-slate-900">{money(data.spent)}</b>
            </span>
            <span>
              {W.discount[lang]}: <b className="tabular-nums text-slate-900">{money(data.discount)}</b>
            </span>
            <span>
              {W.count[lang]}: <b className="tabular-nums text-slate-900">{data.count}</b>
            </span>
          </div>
          <Segmented
            value={tab}
            onChange={setTab}
            options={[
              { value: 'operations', label: W.operations[lang] },
              { value: 'receipts', label: W.receipts[lang] },
            ]}
          />
          <div className="max-h-[50vh] divide-y divide-slate-100 overflow-y-auto pr-1">
            {tab === 'operations' && data.operations.length === 0 && <p className="py-4 text-sm text-slate-500">{W.noOperations[lang]}</p>}
            {tab === 'operations' &&
              data.operations.map((o) => (
                <div key={o.id} className={row}>
                  <span>
                    {W[`op.${o.kind}`][lang]}
                    {o.receiptNumber ? ` №${o.receiptNumber}` : ''}
                    <small className="block text-xs text-slate-500">
                      {when(o.createdAt)}
                      {o.userName ? ` · ${o.userName}` : ''}
                    </small>
                  </span>
                  <span className="text-slate-600">{[o.method?.[lang], o.note].filter(Boolean).join(' · ')}</span>
                  <b className={`tabular-nums ${tone(o.amount)}`}>
                    {o.amount > 0 ? '+' : ''}
                    {signed(o.amount)}
                  </b>
                </div>
              ))}
            {tab === 'receipts' && data.receipts.length === 0 && <p className="py-4 text-sm text-slate-500">{W.noReceipts[lang]}</p>}
            {tab === 'receipts' &&
              data.receipts.map((r) => (
                <div key={r.id} className={row}>
                  <span>
                    №{r.number}
                    <small className="block text-xs text-slate-500">{when(r.closedAt)}</small>
                  </span>
                  <span className="text-slate-600">{r.payments.map((p) => `${p.name[lang]} ${money(p.amount)}`).join(' · ')}</span>
                  <b className="tabular-nums">{money(r.total)}</b>
                </div>
              ))}
          </div>
        </div>
      )}
    </Modal>
  )
}
