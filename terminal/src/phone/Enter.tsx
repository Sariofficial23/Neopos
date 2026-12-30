import { useCallback, useEffect, useRef, useState } from 'react'
import { device } from '../api'
import { OFFLINE } from '../offline'
import { Head, Pad, type T } from './parts'
import { call, codeOf } from './store'

/** Через интернет код длиннее (server/src/routes/phones.ts) */
const CODE_LEN = OFFLINE ? 6 : 8
const PIN_LEN = 4
/** Android-приложение (waiter-app) добавляет к имени браузера NeoPosWaiter: ему ссылка на само себя не нужна. */
const CAN_INSTALL = /Android/.test(navigator.userAgent) && !/NeoPosWaiter/.test(navigator.userAgent)

const GetApp = ({ t }: { t: T }) =>
  CAN_INSTALL ? (
    <a className="app-link" href="/NeoPos-Ofitsiant.apk" download>
      {t('ph.getApp')}
    </a>
  ) : null

/** Код из QR: адрес вида /phone#123456 */
const linkCode = () => /^#(\d+)$/.exec(window.location.hash)?.[1] ?? ''

/** Первый запуск: телефон получает доступ к кассе по коду из QR (или набранному руками). */
export function Join({ t, tErr, onDone }: { t: T; tErr: (c: string) => string; onDone: () => void }) {
  const [code, setCode] = useState('')
  const [error, setError] = useState('')
  const busy = useRef(false)

  const join = useCallback(
    async (value: string) => {
      if (busy.current) return
      busy.current = true
      setCode(value)
      setError('')
      try {
        const res = await call<{ deviceToken: string }>('/pos/phones/join', { method: 'POST', body: { code: value }, as: 'none' })
        device.set(res.deviceToken)
        history.replaceState(null, '', window.location.pathname)
        onDone()
      } catch (err) {
        setError(codeOf(err) === 'network' ? t('ph.offline') : tErr(codeOf(err)))
        setCode('')
      } finally {
        busy.current = false
      }
    },
    [onDone, t, tErr],
  )

  // Открыли по QR-коду — вводить ничего не нужно.
  useEffect(() => {
    const open = () => {
      const c = linkCode()
      if (c) void join(c)
    }
    open()
    window.addEventListener('hashchange', open)
    return () => window.removeEventListener('hashchange', open)
    // Только при открытии: смена языка не повод подключаться ещё раз.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const press = (d: string) => {
    if (busy.current || code.length >= CODE_LEN) return
    setError('')
    const next = code + d
    setCode(next)
    if (next.length === CODE_LEN) void join(next)
  }

  return (
    <main className="scr">
      <Head title={t('ph.app')} />
      <div className="bd enter">
        <h2>{t('ph.joinTitle')}</h2>
        <p>{t('ph.joinHint')}</p>
        <div className="code num" aria-live="polite">
          {code.padEnd(CODE_LEN, '·')}
        </div>
        <div className="er" role="alert">
          {error}
        </div>
        <Pad onDigit={press} onErase={() => setCode((c) => c.slice(0, -1))} erase={t('ph.erase')} />
        <GetApp t={t} />
      </div>
    </main>
  )
}

type LoginProps = { t: T; tErr: (c: string) => string; venue: string; onToken: (t: string) => void; onLost: () => void }

export function Login({ t, tErr, venue, onToken, onLost }: LoginProps) {
  const [pin, setPin] = useState('')
  const [error, setError] = useState('')
  const busy = useRef(false)
  /** Нажатия могут прийти быстрее, чем экран перерисуется */
  const typed = useRef('')
  const timer = useRef(0)

  const set = (v: string) => {
    typed.current = v
    setPin(v)
  }
  async function submit(value: string) {
    busy.current = true
    try {
      onToken((await call<{ token: string }>('/pos/pin', { method: 'POST', body: { pin: value }, as: 'device' })).token)
    } catch (err) {
      const code = codeOf(err)
      if (code === 'device_not_activated') return onLost()
      setError(code === 'network' ? t('ph.offline') : tErr(code))
      set('')
    } finally {
      busy.current = false
    }
  }
  const press = (d: string) => {
    window.clearTimeout(timer.current)
    if (busy.current || typed.current.length >= 6) return
    setError('')
    const next = typed.current + d
    set(next)
    if (next.length === PIN_LEN) timer.current = window.setTimeout(() => void submit(next), 180)
  }
  const erase = () => {
    window.clearTimeout(timer.current)
    if (!busy.current) set(typed.current.slice(0, -1))
  }

  return (
    <main className="scr">
      <Head title={venue || t('ph.app')} />
      <div className="bd enter">
        <h2>{t('enterPin')}</h2>
        <div className="dots" aria-label={`${pin.length}/${PIN_LEN}`}>
          {Array.from({ length: Math.max(PIN_LEN, pin.length) }, (_, i) => (
            <i key={i} className={i < pin.length ? 'f' : ''} />
          ))}
        </div>
        <div className="er" role="alert">
          {error}
        </div>
        <Pad onDigit={press} onErase={erase} erase={t('ph.erase')} />
        <GetApp t={t} />
      </div>
    </main>
  )
}
