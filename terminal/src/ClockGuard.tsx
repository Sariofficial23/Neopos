import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { api, ApiError, setClockWrongHandler, type Lang } from './api'
import { useCardScan } from './card'
import { makeT, type Key } from './i18n'
import { OFFLINE, ON_MAIN } from './offline'
import { desktop, tashkentTime } from './print'

type State = { now: string; issue: { kind: 'back' | 'jump' | 'gap'; expected: string } | null }

/** Пока часы главного компьютера неверные, касса не работает: иначе продажи попадут под чужую дату. */
export function ClockGuard({ children }: { children: ReactNode }) {
  const [wrong, setWrong] = useState(false)
  useEffect(() => {
    if (!OFFLINE) return
    setClockWrongHandler(() => setWrong(true))
    api<State>('/offline/clock', { as: 'none' })
      .then((s) => s.issue && setWrong(true))
      .catch(() => undefined)
  }, [])
  return wrong ? <ClockScreen onDone={() => setWrong(false)} /> : children
}

function ClockScreen({ onDone }: { onDone: () => void }) {
  const [lang] = useState<Lang>(() => {
    try {
      return localStorage.getItem('neopos.pos.lang') === 'ru' || localStorage.getItem('neopos.lang') === 'ru' ? 'ru' : 'uz'
    } catch {
      return 'uz'
    }
  })
  const { t, tErr } = makeT(lang)
  const [state, setState] = useState<State | null>(null)
  const [pin, setPin] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  // Часы поправили — экран закрывается сам.
  useEffect(() => {
    let timer = 0
    let gone = false
    const load = async () => {
      const s = await api<State>('/offline/clock', { as: 'none' }).catch(() => null)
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

  async function confirm(key: { pin: string } | { card: string }) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await api('/offline/clock/confirm', { method: 'POST', body: key, as: 'none' })
      onDone()
    } catch (err) {
      setError(tErr(err instanceof ApiError ? err.code : 'internal'))
      setPin('')
      setBusy(false)
    }
  }
  useCardScan(true, (card) => {
    setPin('')
    void confirm({ card })
  })

  const kind = state?.issue?.kind
  return (
    <div className="center" data-scene="ocean">
      <form
        className="card glass clock-wrong"
        onSubmit={(e: FormEvent) => {
          e.preventDefault()
          void confirm({ pin })
        }}
      >
        <div className="brand">{t('ckTitle')}</div>
        <div className="clock-now">
          <span>{t('ckNow')}</span>
          <b>{state ? tashkentTime(state.now) : '…'}</b>
        </div>
        {kind && (
          <div className="sub">
            {t(`ck.${kind}` as Key)} <b>{tashkentTime(state!.issue!.expected)}</b>
          </div>
        )}
        <div className="sub">{t(ON_MAIN ? 'ckFix' : 'ckFixMain')}</div>
        {ON_MAIN && desktop?.openClock && (
          <button type="button" className="btn wide" onClick={() => void desktop!.openClock!()}>
            {t('ckOpen')}
          </button>
        )}
        <label className="field">
          <span>{t(kind === 'back' ? 'ckConfirmAdmin' : 'ckConfirm')}</span>
          <input className="input num" type="password" inputMode="numeric" autoComplete="off" autoFocus required pattern="[0-9]{4,6}" maxLength={6} value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} />
        </label>
        {error && (
          <div className="err" role="alert">
            {error}
          </div>
        )}
        <button className="btn send wide" disabled={busy || pin.length < 4}>
          {t('ckRight')}
        </button>
      </form>
    </div>
  )
}
