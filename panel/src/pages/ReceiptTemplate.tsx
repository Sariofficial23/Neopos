import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { DEFAULT_RECEIPT_STYLE, printLogo, RECEIPT_CSS, RECEIPT_FONTS, RECEIPT_SIZES, RECEIPT_TEMPLATES, receiptHtml, type ReceiptDoc, type ReceiptStyle } from '../../../terminal/src/receipt'
import { api, API_BASE, ApiError } from '../api'
import { useI18n, type Key } from '../i18n'
import { ErrorNote, Field, Toggle } from '../ui'
import type { Settings } from './Settings'

const FONT_NAMES: Record<ReceiptStyle['font'], string> = { courier: 'Courier New', consolas: 'Consolas', arial: 'Arial', verdana: 'Verdana', georgia: 'Georgia' }

/** Пример чека: на нём видно все строки, которые можно включить и выключить. */
function sample(f: Settings, logo: string | null, ru: boolean): ReceiptDoc {
  return {
    venue: f.name || '—',
    address: f.address,
    phone: f.phone,
    header: f.receiptHeader,
    footer: f.receiptFooter,
    logo,
    final: true,
    number: 128,
    place: ru ? 'Стол 5' : 'Stol 5',
    time: f.receiptShowTime ? '24.12.2026, 19:40' : null,
    waiter: f.receiptShowWaiter ? 'Aziz' : null,
    guests: f.receiptShowGuests && f.askGuests ? 2 : null,
    client: 'Dilshod',
    items: [
      { name: { uz: 'Osh (to‘y oshi)', ru: 'Плов свадебный' }, qty: 2000, price: 38000, total: 76000 },
      { name: { uz: 'Shashlik', ru: 'Шашлык' }, qty: 3000, price: 18000, total: 54000 },
      { name: { uz: 'Ko‘k choy', ru: 'Чай зелёный' }, qty: 1000, price: 6000, total: 6000 },
    ],
    subtotal: 136000,
    discount: null,
    service: { percent: 10, amount: 13600 },
    total: 149600,
    payments: [{ name: { uz: 'Naqd', ru: 'Наличные' }, amount: 150000 }],
    change: 400,
  }
}

/** «Шаблон чека»: как выглядит чек гостю и что в нём напечатано. */
export function ReceiptTemplatePage() {
  const { t, tErr, lang } = useI18n()
  const [form, setForm] = useState<Settings | null>(null)
  const [logo, setLogo] = useState<string | null>(null)
  const [hasLogo, setHasLogo] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [busy, setBusy] = useState(false)

  const errText = useCallback((err: unknown) => tErr(err instanceof ApiError ? err.code : 'internal'), [tErr])

  useEffect(() => {
    Promise.all([api<Settings>('/settings'), api<{ logo: string | null }>('/brand')])
      .then(([s, brand]) => {
        setForm({ ...s, receiptStyle: s.receiptStyle ?? DEFAULT_RECEIPT_STYLE })
        setHasLogo(!!brand.logo)
        if (brand.logo) void printLogo(API_BASE + brand.logo).then(setLogo)
      })
      .catch((err) => setError(errText(err)))
  }, [errText])

  async function save(e: FormEvent) {
    e.preventDefault()
    if (!form) return
    setBusy(true)
    setError(null)
    setSaved(false)
    try {
      setForm(await api<Settings>('/settings', { method: 'PATCH', body: form }))
      setSaved(true)
    } catch (err) {
      setError(errText(err))
    } finally {
      setBusy(false)
    }
  }

  const up = (patch: Partial<Settings>) => {
    setSaved(false)
    setForm((f) => (f ? { ...f, ...patch } : f))
  }

  if (!form)
    return (
      <div className="mx-auto max-w-5xl">
        <h1 className="mb-5 text-2xl font-semibold">{t('navReceiptTemplate')}</h1>
        {error ? <ErrorNote text={error} /> : <div className="text-sm text-slate-500">{t('loading')}</div>}
      </div>
    )

  const s = form.receiptStyle
  const style = (patch: Partial<ReceiptStyle>) => up({ receiptStyle: { ...s, ...patch } })
  const doc = sample(form, logo, lang === 'ru')
  const paper = (st: ReceiptStyle) => ({ __html: receiptHtml(doc, st, lang) })
  const flag = (k: 'logo' | 'venue' | 'address' | 'phone' | 'table' | 'client' | 'price', label: Key, disabled = false) => (
    <Toggle label={t(label)} checked={s[k] && !disabled} disabled={disabled} onChange={(v) => style({ [k]: v })} />
  )

  return (
    <div className="mx-auto max-w-5xl">
      <style>{RECEIPT_CSS}</style>
      <h1 className="mb-5 text-2xl font-semibold">{t('navReceiptTemplate')}</h1>
      <form onSubmit={save} className="grid items-start gap-5 min-[700px]:grid-cols-[minmax(0,1fr)_304px]">
        <div className="space-y-5">
          <section className="card space-y-4 p-5">
            <h2 className="font-semibold">{t('rtTemplate')}</h2>
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" role="radiogroup" aria-label={t('rtTemplate')}>
              {RECEIPT_TEMPLATES.map((k) => (
                <button
                  key={k}
                  type="button"
                  role="radio"
                  aria-checked={s.template === k}
                  data-template={k}
                  onClick={() => style({ template: k })}
                  className={`cursor-pointer rounded-lg border-2 p-2 text-center transition-colors ${s.template === k ? 'border-brand-500 bg-brand-50' : 'border-slate-200 bg-slate-50 hover:border-brand-500'}`}
                >
                  <div className="flex h-44 justify-center overflow-hidden rounded bg-white pt-2" aria-hidden="true">
                    <div className="w-[272px] shrink-0 text-left" style={{ zoom: 0.4 }} dangerouslySetInnerHTML={paper({ ...s, template: k, size: 'normal' })} />
                  </div>
                  <div className="pt-2 text-sm font-medium">{t(`rt.${k}` as Key)}</div>
                </button>
              ))}
            </div>
          </section>

          <section className="card space-y-4 p-5">
            <h2 className="font-semibold">{t('rtFont')}</h2>
            <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={t('rtFont')}>
              {RECEIPT_FONTS.map((k) => (
                <button key={k} type="button" role="radio" aria-checked={s.font === k} data-font={k} onClick={() => style({ font: k })} className={`btn ${s.font === k ? 'btn-primary' : 'btn-ghost'}`} style={{ fontFamily: `'${FONT_NAMES[k]}'` }}>
                  {FONT_NAMES[k]}
                </button>
              ))}
            </div>
            <h2 className="font-semibold">{t('rtSize')}</h2>
            <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={t('rtSize')}>
              {RECEIPT_SIZES.map((k) => (
                <button key={k} type="button" role="radio" aria-checked={s.size === k} data-size={k} onClick={() => style({ size: k })} className={`btn ${s.size === k ? 'btn-primary' : 'btn-ghost'}`}>
                  {t(`rtSize.${k}` as Key)}
                </button>
              ))}
            </div>
          </section>

          <section className="card space-y-4 p-5">
            <h2 className="font-semibold">{t('rtFields')}</h2>
            <div className="grid gap-2 lg:grid-cols-2">
              {flag('logo', 'rtLogo', !hasLogo)}
              {flag('venue', 'venueName')}
              {flag('address', 'address')}
              {flag('phone', 'phone')}
              <Toggle label={t('rtTime')} checked={form.receiptShowTime} onChange={(v) => up({ receiptShowTime: v })} />
              {flag('table', 'rtTable')}
              <Toggle label={t('rtWaiter')} checked={form.receiptShowWaiter} onChange={(v) => up({ receiptShowWaiter: v })} />
              <Toggle label={t('rtGuests')} checked={form.receiptShowGuests && form.askGuests} disabled={!form.askGuests} onChange={(v) => up({ receiptShowGuests: v })} />
              {flag('client', 'rtClient')}
              {flag('price', 'rtPrice')}
            </div>
            {(!hasLogo || !form.askGuests) && (
              <p className="text-xs text-slate-500">
                {!hasLogo && t('rtNoLogo')} {!form.askGuests && t('rtNoGuests')}
              </p>
            )}
          </section>

          <section className="card space-y-4 p-5">
            <h2 className="font-semibold">{t('setReceiptText')}</h2>
            <Field label={t('receiptHeader')} hint={t('receiptHeaderHint')}>
              <input className="input" maxLength={120} value={form.receiptHeader} onChange={(e) => up({ receiptHeader: e.target.value })} />
            </Field>
            <Field label={t('receiptFooter')} hint={t('receiptFooterHint')}>
              <input className="input" maxLength={200} value={form.receiptFooter} onChange={(e) => up({ receiptFooter: e.target.value })} />
            </Field>
          </section>

          <section className="card space-y-4 p-5">
            <h2 className="font-semibold">{t('setPrint')}</h2>
            <div className="grid gap-2">
              <Toggle label={t('printKitchen')} checked={form.printKitchen} onChange={(v) => up({ printKitchen: v })} />
              <Toggle label={t('printReceipt')} checked={form.printReceipt} onChange={(v) => up({ printReceipt: v })} />
            </div>
            <p className="text-xs text-slate-500">{t('printNote')}</p>
          </section>

          <ErrorNote text={error} />
          <div className="flex items-center gap-3">
            <button className="btn btn-primary" disabled={busy}>
              {t('save')}
            </button>
            {saved && <span className="text-sm font-medium text-emerald-600">✓ {t('savedOk')}</span>}
          </div>
        </div>

        {/* Живой вид: тот же код, что печатает чек на кассе */}
        <aside aria-label={t('receiptPreview')} className="min-[700px]:sticky min-[700px]:top-6">
          <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">{t('receiptPreview')}</div>
          <div className="mx-auto w-[304px] rounded-lg bg-white p-4 shadow-md ring-1 ring-slate-200" data-receipt-preview dangerouslySetInnerHTML={paper(s)} />
        </aside>
      </form>
    </div>
  )
}
