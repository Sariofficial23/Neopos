import { useEffect, useMemo, useState, type FormEvent } from 'react'
import type { NetPrinter } from '../../../terminal/src/api'
import { printSlips, recoverySlip, setPrinters } from '../../../terminal/src/print'
import { api, ApiError, setToken } from '../api'
import { useI18n } from '../i18n'
import { qr } from '../qr'
import { useSession } from '../session'
import { ErrorNote, Field } from '../ui'

/** Телефон поддержки NeoPos: его видит владелец, который забыл пароль. */
const SUPPORT_PHONE = '+998 99 362-49-04'

const mono = 'font-mono tracking-wide uppercase'

/** Новый код восстановления: показывается один раз. */
function OwnerCode({ code, login }: { code: string; login: string }) {
  const { t, lang } = useI18n()
  const [note, setNote] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  async function print() {
    setBusy(true)
    setError(null)
    setNote(null)
    try {
      setPrinters(await api<NetPrinter[]>('/pos/printers'), lang)
      const failed = await printSlips([recoverySlip(code, login, lang)])
      if (failed) setError(`${t('rcNotPrinted')}: ${failed}`)
      else setNote(t('rcPrinted'))
    } catch {
      setError(t('rcNotPrinted'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-3">
      <div data-recovery-code className="rounded-xl bg-brand-50 px-3 py-4 text-center font-mono text-xl font-bold text-brand-700 select-all">
        {code}
      </div>
      <p className="text-sm text-slate-600">{t('rcKeep')}</p>
      <button type="button" className="btn btn-ghost w-full" disabled={busy} onClick={() => void print()}>
        {t('rcPrint')}
      </button>
      {note && <p className="text-sm font-medium text-emerald-600">✓ {note}</p>}
      <ErrorNote text={error} />
    </div>
  )
}

function Qr({ text }: { text: string }) {
  const path = useMemo(() => qr(text).flatMap((row, y) => row.map((v, x) => (v ? `M${x + 4} ${y + 4}h1v1h-1z` : ''))).join(''), [text])
  return (
    <svg viewBox="0 0 41 41" shapeRendering="crispEdges" role="img" aria-label="QR" className="mx-auto w-52 rounded-lg bg-white">
      <path d={path} fill="#000" />
    </svg>
  )
}

/** «Забыли пароль?» офлайн-версии: код владельца или ответ поддержки NeoPos, потом новый пароль. */
export function Recovery({ onBack }: { onBack: () => void }) {
  const { t, tErr } = useI18n()
  const { signIn } = useSession()
  const [step, setStep] = useState<'code' | 'support' | 'password' | 'done'>('code')
  const [value, setValue] = useState('')
  const [proof, setProof] = useState<{ code: string } | { answer: string } | null>(null)
  const [owner, setOwner] = useState('')
  const [form, setForm] = useState({ login: '', password: '' })
  const [request, setRequest] = useState<string | null>(null)
  const [result, setResult] = useState<{ token: string; code: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  async function run(job: () => Promise<void>) {
    setBusy(true)
    setError(null)
    try {
      await job()
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'internal'
      // Опечатка в длине — тот же «неверный код», а не «проверьте поля».
      setError(tErr(code === 'validation' && step !== 'password' ? (step === 'code' ? 'bad_recovery_code' : 'bad_recovery_answer') : code))
    } finally {
      setBusy(false)
    }
  }

  const askSupport = () =>
    run(async () => {
      const r = await api<{ request: string }>('/offline/recovery/request', { method: 'POST', body: {} })
      setRequest(r.request)
      setValue('')
      setStep('support')
    })

  const check = (e: FormEvent) => {
    e.preventDefault()
    void run(async () => {
      const p = step === 'code' ? { code: value } : { answer: value }
      const o = await api<{ name: string; login: string | null }>('/offline/recovery/check', { method: 'POST', body: p })
      setProof(p)
      setOwner(o.name)
      setForm({ login: o.login ?? '', password: '' })
      setStep('password')
    })
  }

  const save = (e: FormEvent) => {
    e.preventDefault()
    void run(async () => {
      const r = await api<{ token: string; code: string }>('/offline/recovery/reset', { method: 'POST', body: { ...proof, ...form } })
      setToken(r.token)
      setResult(r)
      setStep('done')
    })
  }

  if (step === 'done' && result)
    return (
      <div className="card space-y-4 p-6">
        <h1 className="text-lg font-semibold">{t('rcDone')}</h1>
        <p className="text-sm text-slate-600">{t('rcNewCode')}</p>
        <OwnerCode code={result.code} login={form.login} />
        <button type="button" className="btn btn-primary w-full" onClick={() => void signIn(result.token)}>
          {t('rcSaved')}
        </button>
      </div>
    )

  if (step === 'password')
    return (
      <form onSubmit={save} className="card space-y-4 p-6">
        <h1 className="text-lg font-semibold">{t('rcNewPassword')}</h1>
        <p className="text-sm text-slate-600">{owner}</p>
        <Field label={t('login')} hint={t('loginHint')}>
          <input className="input" required pattern="[a-z0-9._\-]{3,32}" autoCapitalize="none" autoComplete="username" value={form.login} onChange={(e) => setForm({ ...form, login: e.target.value.toLowerCase() })} />
        </Field>
        <Field label={t('rcNewPassword')} hint={t('passwordHint')}>
          <input className="input" type="password" required autoFocus minLength={8} maxLength={200} autoComplete="new-password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
        </Field>
        <ErrorNote text={error} />
        <button className="btn btn-primary w-full" disabled={busy}>
          {t('save')}
        </button>
      </form>
    )

  return (
    <form onSubmit={check} className="card space-y-4 p-6">
      <h1 className="text-lg font-semibold">{step === 'code' ? t('rcTitle') : t('rcSupportTitle')}</h1>
      {step === 'code' ? (
        <Field key="code" label={t('rcCode')} hint={t('rcCodeHint')}>
          <input className={`input ${mono}`} required autoFocus autoComplete="off" spellCheck={false} maxLength={40} placeholder="XXXX-XXXX-XXXX-XXXX" value={value} onChange={(e) => setValue(e.target.value)} />
        </Field>
      ) : (
        <>
          <p className="text-sm text-slate-600">{t('rcSupportHint')}</p>
          <p data-support-phone className="text-center text-lg font-semibold whitespace-nowrap select-all">
            {SUPPORT_PHONE}
          </p>
          {request && <Qr text={`NEOPOS ${request}`} />}
          <div data-recovery-request className="rounded-lg bg-slate-50 p-3 text-center font-mono text-sm leading-6 font-semibold select-all">
            {request}
          </div>
          <Field key="answer" label={t('rcAnswer')}>
            <input className="input font-mono text-lg" required inputMode="numeric" autoComplete="off" maxLength={14} placeholder="00000 00000" value={value} onChange={(e) => setValue(e.target.value)} />
          </Field>
        </>
      )}
      <ErrorNote text={error} />
      <button className="btn btn-primary w-full" disabled={busy}>
        {t('rcNext')}
      </button>
      {step === 'code' && (
        <button type="button" className="btn btn-ghost w-full" disabled={busy} onClick={() => void askSupport()}>
          {t('rcNoCode')}
        </button>
      )}
      <button
        type="button"
        className="w-full cursor-pointer text-center text-sm text-brand-600 hover:underline"
        onClick={() => {
          setError(null)
          setValue('')
          if (step === 'support') setStep('code')
          else onBack()
        }}
      >
        {t('rcBack')}
      </button>
    </form>
  )
}

/** Настройки → «Код восстановления пароля»: только владельцу и только в офлайн-версии. */
export function RecoveryCard() {
  const { t, tErr } = useI18n()
  const [state, setState] = useState<{ login: string | null; hasCode: boolean } | null>(null)
  const [open, setOpen] = useState(false)
  const [password, setPassword] = useState('')
  const [code, setCode] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    api<{ login: string | null; hasCode: boolean }>('/offline/recovery')
      .then(setState)
      .catch(() => setState(null))
  }, [])
  if (!state) return null

  async function create(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const r = await api<{ code: string }>('/offline/recovery/code', { method: 'POST', body: { password } })
      setCode(r.code)
      setState((s) => s && { ...s, hasCode: true })
      setOpen(false)
      setPassword('')
    } catch (err) {
      setError(tErr(err instanceof ApiError ? err.code : 'internal'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="card space-y-4 p-5" data-recovery-card>
      <h2 className="font-semibold">{t('rcCardTitle')}</h2>
      <p className={`text-sm ${state.hasCode ? 'text-slate-600' : 'font-medium text-amber-700'}`}>{t(state.hasCode ? 'rcHas' : 'rcHasNot')}</p>
      {code ? (
        <div className="max-w-sm">
          <OwnerCode code={code} login={state.login ?? ''} />
        </div>
      ) : open ? (
        <form onSubmit={create} className="max-w-sm space-y-4">
          <Field label={t('rcYourPassword')}>
            <input className="input" type="password" required autoFocus autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </Field>
          <ErrorNote text={error} />
          <button className="btn btn-primary" disabled={busy}>
            {t('rcCreate')}
          </button>
        </form>
      ) : (
        <button type="button" className="btn btn-ghost" onClick={() => setOpen(true)}>
          {t(state.hasCode ? 'rcCreateNew' : 'rcCreate')}
        </button>
      )}
    </section>
  )
}
