import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { api, money, type Customer, type CustomerProfile } from './api'
import { useApp } from './app'
import type { Key } from './i18n'

const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join('')

/** +998901234567 → +998 90 123 45 67 */
const phoneText = (p: string | null) => (p ? p.replace(/^\+998(\d{2})(\d{3})(\d{2})(\d{2})$/, '+998 $1 $2 $3 $4') : '---')
const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString('ru-RU', { timeZone: 'Asia/Tashkent', day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' }) : ''
const signed = (n: number) => `${n < 0 ? '−' : ''}${money(Math.abs(n))}`

type View = { kind: 'profile' } | { kind: 'form'; edit: CustomerProfile | null } | { kind: 'operation' }

/**
 * Окно «Клиенты», как в Clopos: слева поиск и список, справа — профиль с «Применить» и «⋮».
 * onApply есть, когда окно открыто из чека: клиент привязывается к нему.
 */
export function ClientsDialog({ current = null, onApply, onClose }: { current?: string | null; onApply?: (id: string | null) => Promise<void>; onClose: () => void }) {
  const { t, lang, can, fail, toast } = useApp()
  const [list, setList] = useState<Customer[] | null>(null)
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<string | null>(current)
  const [profile, setProfile] = useState<CustomerProfile | null>(null)
  const [view, setView] = useState<View>({ kind: 'profile' })
  const [tab, setTab] = useState<'info' | 'receipts' | 'operations'>('info')
  const [menu, setMenu] = useState(false)
  const [busy, setBusy] = useState(false)
  // Принять деньги может тот, кто отвечает за кассу, — так же проверяет сервер.
  const canTake = can('shift.open_close') || can('shift.cash_movement')

  const load = useCallback(async () => {
    try {
      setList(await api<Customer[]>('/pos/customers'))
    } catch (err) {
      fail(err)
    }
  }, [fail])
  useEffect(() => void load(), [load])

  const open = useCallback(
    async (id: string) => {
      try {
        const p = await api<CustomerProfile>(`/pos/customers/${id}`)
        // Пока шёл запрос, могли выбрать другого клиента.
        setSelected((now) => (now === id ? (setProfile(p), now) : now))
      } catch (err) {
        fail(err)
      }
    },
    [fail],
  )
  useEffect(() => {
    if (selected) void open(selected)
  }, [selected, open])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (menu) setMenu(false)
      else if (view.kind !== 'profile') setView({ kind: 'profile' })
      else onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [menu, view, onClose])

  function pick(id: string) {
    setMenu(false)
    setView({ kind: 'profile' })
    if (id === selected) return
    setProfile(null)
    setTab('info')
    setSelected(id)
  }

  // Ищем по имени, фамилии (в любом порядке слов) и по цифрам телефона.
  const shown = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean)
    const digits = query.replace(/\D/g, '')
    if (!list || !words.length) return list ?? []
    return list.filter((c) => words.every((w) => c.name.toLowerCase().includes(w)) || (digits.length >= 2 && !/[^\d\s+()-]/.test(query) && (c.phone ?? '').includes(digits)))
  }, [list, query])

  async function apply(id: string | null) {
    if (!onApply || busy) return
    setBusy(true)
    try {
      await onApply(id)
      onClose()
    } catch (err) {
      fail(err)
    } finally {
      setBusy(false)
    }
  }

  async function saved(id: string) {
    setView({ kind: 'profile' })
    setQuery('')
    await load()
    if (id === selected) await open(id)
    else {
      setProfile(null)
      setTab('info')
      setSelected(id)
    }
  }

  const balanceClass = (n: number) => (n < 0 ? 'debt' : '')

  return (
    <div className="veil" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`cl ${selected || view.kind !== 'profile' ? 'has-pick' : ''}`} role="dialog" aria-modal="true" aria-label={t('clients')}>
        <header className="cl-head">
          <b>{t('clients')}</b>
          <button onClick={onClose} aria-label="Close">
            ✕
          </button>
        </header>

        <div className="cl-side">
          <div className="cl-search">
            <input type="search" autoFocus={!current} placeholder={t('clSearch')} aria-label={t('clSearch')} value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>
          <div className="cl-list">
            {list === null && <p className="muted">{t('loading')}</p>}
            {list !== null && shown.length === 0 && <p className="muted">{list.length ? t('nothingFound') : t('clEmpty')}</p>}
            {shown.map((c) => (
              <button key={c.id} className={c.id === selected ? 'on' : ''} onClick={() => pick(c.id)}>
                <i className="cl-ava">{initials(c.name)}</i>
                <span>
                  {c.name}
                  <small className="num">{phoneText(c.phone)}</small>
                </span>
                {c.balance !== 0 && <b className={`num ${balanceClass(c.balance)}`}>{signed(c.balance)}</b>}
              </button>
            ))}
          </div>
          <button className="cl-create" onClick={() => setView({ kind: 'form', edit: null })}>
            {t('clCreate')}
          </button>
        </div>

        <section className="cl-main">
          {view.kind === 'form' ? (
            <ClientForm edit={view.edit} onCancel={() => setView({ kind: 'profile' })} onSaved={(id) => void saved(id)} />
          ) : !selected ? (
            <div className="cl-none muted">{t('clPick')}</div>
          ) : !profile ? (
            <div className="cl-none muted">{t('loading')}</div>
          ) : view.kind === 'operation' ? (
            <OperationForm
              customer={profile}
              onCancel={() => setView({ kind: 'profile' })}
              onDone={(amount) => {
                toast(`${t('op.debt')}: ${money(amount)}`)
                setTab('operations')
                void saved(profile.id)
              }}
            />
          ) : (
            <>
              <div className="cl-title">
                <div>
                  <h3>{profile.name}</h3>
                  <span className="num">{phoneText(profile.phone)}</span>
                </div>
                <div className="cl-acts">
                  {onApply && (
                    <button className="cl-blue" disabled={busy} onClick={() => void apply(profile.id === current ? null : profile.id)}>
                      {profile.id === current ? t('clDetach') : t('clApply')}
                    </button>
                  )}
                  <button className="cl-blue cl-dots" aria-label={t('clMore')} aria-expanded={menu} onClick={() => setMenu(!menu)}>
                    ⋮
                  </button>
                  {menu && (
                    <div className="cl-menu" role="menu">
                      <button
                        role="menuitem"
                        onClick={() => {
                          setMenu(false)
                          setView({ kind: 'form', edit: profile })
                        }}
                      >
                        {t('clEdit')}
                      </button>
                      {canTake && (
                        <button
                          role="menuitem"
                          onClick={() => {
                            setMenu(false)
                            setView({ kind: 'operation' })
                          }}
                        >
                          {t('clOperation')}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>

              <div className="cl-tabs" role="tablist">
                {(['info', 'receipts', 'operations'] as const).map((k) => (
                  <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>
                    {t(`clTab.${k}` as Key)}
                  </button>
                ))}
              </div>

              {tab === 'info' && (
                <div className="cl-body">
                  <div className="cl-balance">
                    <i>
                      <svg viewBox="0 0 24 24">
                        <path d="M3 7h18v12H3zM3 11h18M7 15h3" />
                      </svg>
                    </i>
                    <span>
                      <b className={`num ${balanceClass(profile.balance)}`}>
                        {signed(profile.balance)} {t('sum')}
                      </b>
                      <small>{profile.balance < 0 ? t('clDebt') : t('clBalance')}</small>
                    </span>
                  </div>
                  <div className="cl-stats">
                    <span>
                      <small>{t('clSpent')}</small>
                      <b className="num">
                        {money(profile.spent)} {t('sum')}
                      </b>
                    </span>
                    <span>
                      <small>{t('clDiscount')}</small>
                      <b className="num">
                        {money(profile.discount)} {t('sum')}
                      </b>
                    </span>
                    <span>
                      <small>{t('clCount')}</small>
                      <b className="num">{profile.count}</b>
                    </span>
                  </div>
                  {profile.note && <p className="cl-note">{profile.note}</p>}
                </div>
              )}

              {tab === 'receipts' && (
                <div className="cl-body cl-rows">
                  {profile.receipts.length === 0 && <p className="muted">{t('clNoReceipts')}</p>}
                  {profile.receipts.map((r) => (
                    <div key={r.id}>
                      <span>
                        №{r.number}
                        <small className="num">{when(r.closedAt)}</small>
                      </span>
                      <em>{r.payments.map((p) => `${p.name[lang]} ${money(p.amount)}`).join(' · ')}</em>
                      <b className="num">{money(r.total)}</b>
                    </div>
                  ))}
                </div>
              )}

              {tab === 'operations' && (
                <div className="cl-body cl-rows">
                  {profile.operations.length === 0 && <p className="muted">{t('clNoOperations')}</p>}
                  {profile.operations.map((o) => (
                    <div key={o.id}>
                      <span>
                        {t(`clOp.${o.kind}` as Key)}
                        {o.receiptNumber ? ` №${o.receiptNumber}` : ''}
                        <small className="num">
                          {when(o.createdAt)}
                          {o.userName ? ` · ${o.userName}` : ''}
                        </small>
                      </span>
                      <em>{[o.method?.[lang], o.note].filter(Boolean).join(' · ')}</em>
                      <b className={`num ${o.amount < 0 ? 'debt' : 'paid'}`}>
                        {o.amount < 0 ? '−' : '+'}
                        {money(Math.abs(o.amount))}
                      </b>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </section>
      </div>
    </div>
  )
}

function ClientForm({ edit, onCancel, onSaved }: { edit: CustomerProfile | null; onCancel: () => void; onSaved: (id: string) => void }) {
  const { t, fail } = useApp()
  const [form, setForm] = useState({ name: edit?.name ?? '', phone: edit?.phone ? phoneText(edit.phone) : '', note: edit?.note ?? '' })
  const [busy, setBusy] = useState(false)

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    try {
      const row = await api<Customer>(edit ? `/pos/customers/${edit.id}` : '/pos/customers', { method: edit ? 'PATCH' : 'POST', body: form })
      onSaved(row.id)
    } catch (err) {
      fail(err)
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="cl-form" onSubmit={submit}>
      <h3>{edit ? t('clEdit') : t('clCreate')}</h3>
      <label className="field">
        <span>{t('clName')}</span>
        <input className="input" required maxLength={80} autoFocus value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
      </label>
      <label className="field">
        <span>{t('clPhone')}</span>
        <input className="input num" type="tel" inputMode="tel" maxLength={25} placeholder="+998 90 123 45 67" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
      </label>
      <label className="field">
        <span>{t('description')}</span>
        <input className="input" maxLength={300} value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} />
      </label>
      <div className="cl-form-foot">
        <button type="button" className="btn plain" onClick={onCancel}>
          {t('cancel')}
        </button>
        <button className="btn send" disabled={busy || !form.name.trim()}>
          {t('save')}
        </button>
      </div>
    </form>
  )
}

/** «Создать операцию»: сколько денег вернул клиент и каким способом. */
function OperationForm({ customer, onCancel, onDone }: { customer: CustomerProfile; onCancel: () => void; onDone: (amount: number) => void }) {
  const { t, lang, boot, fail } = useApp()
  const methods = boot.paymentMethods.filter((m) => m.kind !== 'balance')
  const [methodId, setMethodId] = useState((methods.find((m) => m.kind === 'cash') ?? methods[0])?.id ?? '')
  const [amount, setAmount] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const value = Number(amount)

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (busy || value <= 0) return
    setBusy(true)
    try {
      await api(`/pos/customers/${customer.id}/operations`, { method: 'POST', body: { amount: value, methodId, note } })
      onDone(value)
    } catch (err) {
      fail(err)
      setBusy(false)
    }
  }

  return (
    <form className="cl-form" onSubmit={submit}>
      <h3>{t('clOperation')}</h3>
      <div className="kv">
        <span>{customer.name}</span>
        <b className={`num ${customer.balance < 0 ? 'debt' : ''}`}>
          {signed(customer.balance)} {t('sum')}
        </b>
      </div>
      <label className="field">
        <span>
          {t('clReturned')}, {t('sum')}
        </span>
        <input className="input num" inputMode="numeric" required autoFocus placeholder="0" value={amount && money(value)} onChange={(e) => setAmount(e.target.value.replace(/\D/g, '').slice(0, 12))} />
      </label>
      <div className="cl-methods" role="radiogroup" aria-label={t('payment')}>
        {methods.map((m) => (
          <button key={m.id} type="button" role="radio" aria-checked={m.id === methodId} className={m.id === methodId ? 'on' : ''} onClick={() => setMethodId(m.id)}>
            {m.name[lang]}
          </button>
        ))}
      </div>
      <label className="field">
        <span>{t('description')}</span>
        <input className="input" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} />
      </label>
      {value > 0 && (
        <div className="kv">
          <span>{t('clAfter')}</span>
          <b className={`num ${customer.balance + value < 0 ? 'debt' : ''}`}>
            {signed(customer.balance + value)} {t('sum')}
          </b>
        </div>
      )}
      <div className="cl-form-foot">
        <button type="button" className="btn plain" onClick={onCancel}>
          {t('cancel')}
        </button>
        <button className="btn send" disabled={busy || value <= 0 || !methodId}>
          {t('addOp')}
        </button>
      </div>
    </form>
  )
}
