import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { api, ApiError, setClockWrongHandler } from './api'
import { useI18n, type Key } from './i18n'
import { OFFLINE } from './offline'
import { fullTime } from './period'
import { ErrorNote, Field } from './ui'

type State = { now: string; issue: { kind: 'back' | 'jump' | 'gap'; expected: string } | null }

/** Пока часы компьютера неверные, бэк-офис ждёт: отчёты показали бы чужие даты. Тот же экран есть на кассе. */
export function ClockGuard({ children }: { children: ReactNode }) {
  const [wrong, setWrong] = useState(false)
  useEffect(() => {
    if (!OFFLINE) return
    setClockWrongHandler(() => setWrong(true))
    api<State>('/offline/clock')
      .then((s) => s.issue && setWrong(true))
      .catch(() => undefined)
  }, [])
  return wrong ? <ClockScreen onDone={() => setWrong(false)} /> : children
}

function ClockScreen({ onDone }: { onDone: () => void }) {
  const { t, tErr } = useI18n()
  const [state, setState] = useState<State | null>(null)
  const [pin, setPin] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let timer = 0
    let gone = false
    const load = async () => {
      const s = await api<State>('/offline/clock').catch(() => null)
      if (gone) return
      if (s && !s.issue) return onDone()
      if (s) setState(s)
      timer = window.setTimeout(load, 2000)
    }
    void load()
    return () => {
      gone = true
      window.clearTimeout(timer)
    }
  }, [onDone])

  async function submit(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await api('/offline/clock/confirm', { method: 'POST', body: { pin } })
      onDone()
    } catch (err) {
      setError(tErr(err instanceof ApiError ? err.code : 'internal'))
      setPin('')
      setBusy(false)
    }
  }

  const kind = state?.issue?.kind
  return (
    <div className="flex min-h-screen items-center justify-center p-4">
      <form onSubmit={submit} className="card w-full max-w-sm space-y-4 p-6" data-clock-wrong>
        <h1 className="text-lg font-semibold">{t('ckTitle')}</h1>
        <div className="rounded-xl bg-brand-50 p-4 text-center">
          <div className="text-xs text-slate-500">{t('ckNow')}</div>
          <div className="text-xl font-bold tabular-nums">{state ? fullTime(state.now) : '…'}</div>
        </div>
        <p className="text-sm text-slate-600">
          {kind && (
            <>
              {t(`ck.${kind}` as Key)} <b className="tabular-nums">{fullTime(state!.issue!.expected)}</b>
              <br />
            </>
          )}
          {t('ckFix')}
        </p>
        <Field label={t(kind === 'back' ? 'ckConfirmAdmin' : 'ckConfirm')}>
          <input className="input" type="password" inputMode="numeric" autoComplete="off" required pattern="[0-9]{4,6}" maxLength={6} value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} />
        </Field>
        <ErrorNote text={error} />
        <button className="btn btn-primary w-full" disabled={busy || pin.length < 4}>
          {t('ckRight')}
        </button>
      </form>
    </div>
  )
}
