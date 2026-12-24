import { useCallback, useEffect, useState, type FormEvent } from 'react'
import type { ReceiptStyle } from '../../../terminal/src/receipt'
import { api, ApiError } from '../api'
import { useI18n } from '../i18n'
import { setDayStartHour } from '../period'
import { ErrorNote, Field, Toggle } from '../ui'
import { BrandCard } from './Brand'
import { FinanceCategoriesCard } from './FinanceCategories'
import { PaymentMethodsCard } from './PaymentMethods'
import { ReasonsCard } from './Reasons'
import { OFFLINE } from '../offline'
import { RecoveryCard } from './Recovery'

export type Settings = {
  name: string
  address: string
  phone: string
  receiptHeader: string
  receiptFooter: string
  receiptShowWaiter: boolean
  receiptShowGuests: boolean
  receiptShowTime: boolean
  printKitchen: boolean
  printReceipt: boolean
  tableRedMinutes: number
  dayStartHour: number
  autoLogoutMinutes: number
  askGuests: boolean
  blindClose: boolean
  managerPin: boolean
  cardOnly: boolean
  billAlertMinutes: number
  openingCheck: boolean
  /** Меняется в разделе «Шаблон чека» */
  receiptStyle: ReceiptStyle
}

export function SettingsPage() {
  const { t, tErr } = useI18n()
  const [form, setForm] = useState<Settings | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [busy, setBusy] = useState(false)

  const errText = useCallback((err: unknown) => tErr(err instanceof ApiError ? err.code : 'internal'), [tErr])

  useEffect(() => {
    api<Settings>('/settings')
      .then(setForm)
      .catch((err) => setError(errText(err)))
  }, [errText])

  async function save(e: FormEvent) {
    e.preventDefault()
    if (!form) return
    setBusy(true)
    setError(null)
    setSaved(false)
    try {
      const next = await api<Settings>('/settings', { method: 'PATCH', body: form })
      setForm(next)
      setDayStartHour(next.dayStartHour)
      setSaved(true)
    } catch (err) {
      setError(errText(err))
    } finally {
      setBusy(false)
    }
  }

  const up = <K extends keyof Settings>(k: K, v: Settings[K]) => {
    setSaved(false)
    setForm((f) => (f ? { ...f, [k]: v } : f))
  }

  return (
    <div className="mx-auto max-w-3xl">
      <h1 className="mb-5 text-2xl font-semibold">{t('navSettings')}</h1>
      {!form && !error && <div className="text-sm text-slate-500">{t('loading')}</div>}
      {!form && <ErrorNote text={error} />}
      {form && (
        <form onSubmit={save}>
          <div className="space-y-5">
            <section className="card space-y-4 p-5">
              <h2 className="font-semibold">{t('setVenue')}</h2>
              <Field label={t('venueName')}>
                <input className="input" required minLength={2} maxLength={80} value={form.name} onChange={(e) => up('name', e.target.value)} />
              </Field>
              <Field label={t('address')}>
                <input className="input" maxLength={160} value={form.address} onChange={(e) => up('address', e.target.value)} />
              </Field>
              <Field label={t('phone')}>
                <input className="input" inputMode="tel" maxLength={40} placeholder="+998" value={form.phone} onChange={(e) => up('phone', e.target.value)} />
              </Field>
            </section>

            <section className="card space-y-4 p-5">
              <h2 className="font-semibold">{t('setGeneral')}</h2>
              <Field label={t('dayStart')} hint={t('dayStartHint')}>
                <select className="input max-w-40" value={form.dayStartHour} onChange={(e) => up('dayStartHour', Number(e.target.value))}>
                  {Array.from({ length: 13 }, (_, h) => (
                    <option key={h} value={h}>
                      {String(h).padStart(2, '0')}:00
                    </option>
                  ))}
                </select>
              </Field>
            </section>

            <section className="card space-y-4 p-5">
              <h2 className="font-semibold">{t('setTerminal')}</h2>
              <Toggle label={t('askGuests')} checked={form.askGuests} onChange={(v) => up('askGuests', v)} />
              <Field label={t('tableRedMinutes')} hint={t('tableRedHint')}>
                <input
                  className="input max-w-40"
                  inputMode="numeric"
                  value={form.tableRedMinutes ? String(form.tableRedMinutes) : ''}
                  placeholder="0"
                  onChange={(e) => up('tableRedMinutes', Math.min(1000, Number(e.target.value.replace(/[^0-9]/g, '')) || 0))}
                />
              </Field>
              <Field label={t('autoLogout')} hint={t('autoLogoutHint')}>
                <input
                  className="input max-w-40"
                  inputMode="numeric"
                  value={form.autoLogoutMinutes ? String(form.autoLogoutMinutes) : ''}
                  placeholder="0"
                  onChange={(e) => up('autoLogoutMinutes', Math.min(240, Number(e.target.value.replace(/[^0-9]/g, '')) || 0))}
                />
              </Field>
            </section>

            <section className="card space-y-4 p-5">
              <h2 className="font-semibold">{t('setProtection')}</h2>
              <div>
                <Toggle label={t('blindClose')} checked={form.blindClose} onChange={(v) => up('blindClose', v)} />
                <p className="mt-1 px-3 text-xs text-slate-500">{t('blindCloseHint')}</p>
              </div>
              <div>
                <Toggle label={t('managerPin')} checked={form.managerPin} onChange={(v) => up('managerPin', v)} />
                <p className="mt-1 px-3 text-xs text-slate-500">{t('managerPinHint')}</p>
              </div>
              <div>
                <Toggle label={t('cardOnly')} checked={form.cardOnly} onChange={(v) => up('cardOnly', v)} />
                <p className="mt-1 px-3 text-xs text-slate-500">{t('cardOnlyHint')}</p>
              </div>
              <div>
                <Toggle label={t('openingCheck')} checked={form.openingCheck} onChange={(v) => up('openingCheck', v)} />
                <p className="mt-1 px-3 text-xs text-slate-500">{t('openingCheckHint')}</p>
              </div>
              <Field label={t('billAlert')} hint={t('billAlertHint')}>
                <input
                  className="input max-w-40"
                  inputMode="numeric"
                  value={form.billAlertMinutes ? String(form.billAlertMinutes) : ''}
                  placeholder="0"
                  onChange={(e) => up('billAlertMinutes', Math.min(600, Number(e.target.value.replace(/[^0-9]/g, '')) || 0))}
                />
              </Field>
            </section>

            <ErrorNote text={error} />
            <div className="flex items-center gap-3">
              <button className="btn btn-primary" disabled={busy}>
                {t('save')}
              </button>
              {saved && <span className="text-sm font-medium text-emerald-600">✓ {t('savedOk')}</span>}
            </div>
          </div>

        </form>
      )}
      <div className="mt-5 space-y-5">
        {OFFLINE && <RecoveryCard />}
        <PaymentMethodsCard />
        <ReasonsCard />
        <BrandCard />
        <FinanceCategoriesCard />
      </div>
    </div>
  )
}
