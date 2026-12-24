import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { useCardScan } from './card'
import { api, ApiError, device, type Lang } from './api'
import { useApp } from './app'
import { mediaUrl, NetStatus, type DeviceInfo } from './Brand'
import { DOWNLOAD_URL } from './download'
import type { Key } from './i18n'
import { LocalNetDialog } from './LocalNet'
import { OFFLINE, ON_MAIN } from './offline'
import { desktop } from './print'

type Base = { t: (k: Key) => string; tErr: (c: string) => string; lang: Lang; setLang: (l: Lang) => void }

export function LangPick({ lang, setLang }: Pick<Base, 'lang' | 'setLang'>) {
  return (
    <div className="lang">
      <button type="button" className={lang === 'uz' ? 'on' : ''} onClick={() => setLang('uz')}>
        O‘zbekcha
      </button>
      <button type="button" className={lang === 'ru' ? 'on' : ''} onClick={() => setLang('ru')}>
        Русский
      </button>
    </div>
  )
}

/** Первый запуск на устройстве: вводят бренд и пароль терминала из панели (раздел «Терминалы»). */
export function Activate({ t, tErr, lang, setLang, onDone }: Base & { onDone: () => void }) {
  const [form, setForm] = useState({ brand: '', password: '' })
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function submit(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      const res = await api<{ deviceToken: string }>('/pos/activate', { method: 'POST', body: form, as: 'none' })
      device.set(res.deviceToken)
      onDone()
    } catch (err) {
      setError(tErr(err instanceof ApiError ? err.code : 'internal'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="center" data-scene="ocean">
      <form className="card glass" onSubmit={submit}>
        <div className="brand"><img src={`${import.meta.env.BASE_URL}brand/neopos.webp`} alt="NeoPos" /></div>
        <div className="sub">{t('activateHint')}</div>
        <label className="field">
          <span>{t('brandField')}</span>
          <input
            className="input"
            required
            autoFocus
            autoCapitalize="none"
            autoCorrect="off"
            autoComplete="off"
            spellCheck={false}
            value={form.brand}
            onChange={(e) => setForm({ ...form, brand: e.target.value })}
          />
        </label>
        <label className="field">
          <span>{t('terminalPassword')}</span>
          <input
            className="input num"
            required
            inputMode="numeric"
            autoComplete="off"
            maxLength={16}
            value={form.password}
            onChange={(e) => setForm({ ...form, password: e.target.value.replace(/[^0-9A-Za-z]/g, '') })}
          />
        </label>
        <div className="err" role="alert">
          {error}
        </div>
        <button className="btn send wide" disabled={busy}>
          {t('connect')}
        </button>
        {/* Офлайн: пароль терминала виден только в бэк-офисе, поэтому он открывается и отсюда. */}
        {ON_MAIN && desktop?.openPanel && (
          <button type="button" className="btn plain wide" onClick={() => void desktop!.openPanel!()}>
            {t('backOffice')}
          </button>
        )}
        {OFFLINE && !ON_MAIN && desktop?.netOff && (
          <button type="button" className="btn plain wide" onClick={() => void desktop!.netOff!()}>
            {t('lanLeaveOffline')}
          </button>
        )}
        <LangPick lang={lang} setLang={setLang} />
        {DOWNLOAD_URL && !desktop && (
          <a className="btn plain wide" href={DOWNLOAD_URL} style={{ textDecoration: 'none' }}>
            ⬇ {t('downloadApp')}
          </a>
        )}
      </form>
    </div>
  )
}

const PIN_LEN = 4

/** Вход сотрудника: ПИН-код набирается пальцем или с клавиатуры. */
export function Pin({
  t,
  tErr,
  info,
  onToken,
  onDeviceLost,
}: Pick<Base, 't' | 'tErr'> & { info: DeviceInfo | null; onToken: (token: string) => void; onDeviceLost: () => void }) {
  const [pin, setPin] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [shake, setShake] = useState(false)
  // Меню «⋮» рядом с брендом: «Обновить» и «Выйти». Выход из бренда — только по ПИН-коду администратора.
  const [menuOpen, setMenuOpen] = useState(false)
  const [exiting, setExiting] = useState(false)
  const [lanOpen, setLanOpen] = useState(false)

  async function refresh() {
    setMenuOpen(false)
    // В приложении для Windows сначала проверяем новую версию программы, затем заново загружаем кассу.
    if (desktop?.checkUpdate) {
      const res = await desktop.checkUpdate().catch(() => null)
      if (res?.status === 'installing') return
    }
    window.location.reload()
  }

  // Четыре цифры ждут чуть-чуть: вдруг это не пальцы, а начало номера карты.
  const pinTimer = useRef(0)
  /** Набранное сейчас: нажатия могут прийти быстрее, чем экран перерисуется */
  const typed = useRef('')
  typed.current = pin

  const submit = useCallback(
    async (key: { pin: string } | { card: string }) => {
      window.clearTimeout(pinTimer.current)
      setBusy(true)
      try {
        if (exiting) {
          await api('/pos/disconnect', { method: 'POST', body: key, as: 'device' })
          return onDeviceLost()
        }
        const res = await api<{ token: string }>('/pos/pin', { method: 'POST', body: key, as: 'device' })
        onToken(res.token)
      } catch (err) {
        const code = err instanceof ApiError ? err.code : 'internal'
        if (code === 'device_not_activated') return onDeviceLost()
        setError(tErr(code))
        setShake(true)
        window.setTimeout(() => setShake(false), 400)
        setPin('')
      } finally {
        setBusy(false)
      }
    },
    [onToken, onDeviceLost, tErr, exiting],
  )

  const press = useCallback(
    (d: string) => {
      if (busy) return
      setError('')
      window.clearTimeout(pinTimer.current)
      if (typed.current.length >= 6) return
      const next = typed.current + d
      typed.current = next
      setPin(next)
      // Четыре цифры — самый частый случай, входим сразу.
      if (next.length === PIN_LEN) pinTimer.current = window.setTimeout(() => void submit({ pin: next }), 180)
    },
    [busy, submit],
  )
  useCardScan(!lanOpen, (card) => {
    window.clearTimeout(pinTimer.current)
    setPin('')
    setError('')
    if (!busy) void submit({ card })
  })

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Пока открыто окно «Локальная сеть», цифры идут в его поле, а не в ПИН-код входа.
      if (lanOpen) return
      window.clearTimeout(pinTimer.current)
      if (/^\d$/.test(e.key)) press(e.key)
      else if (e.key === 'Backspace') setPin((p) => p.slice(0, -1))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [press, lanOpen])

  return (
    <div className="pin-split" data-scene="ocean">
      {lanOpen && <LocalNetDialog t={t} tErr={tErr} onClose={() => setLanOpen(false)} />}
      {/* Как в Clopos: слева фото заведения с названием бренда, справа белая панель с клавиатурой. */}
      <div className="pin-photo">
        {info?.venue && (
          <div className="pin-brand">
            {info.logo && <img src={mediaUrl(info.logo)} alt="" />}
            <span>{info.venue}</span>
          </div>
        )}
      </div>

      <div className="pin-panel">
        <header className="pin-bar">
          <div className="pin-menu">
            <button className="pin-ico" aria-label={t('more')} title={t('more')} aria-expanded={menuOpen} onClick={() => setMenuOpen((v) => !v)}>
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M4 7h16M4 12h16M4 17h16" />
              </svg>
            </button>
            {menuOpen && (
              <>
                <div className="pin-menu-veil" onPointerDown={() => setMenuOpen(false)} />
                <div className="pin-menu-list" role="menu">
                  <button role="menuitem" onClick={() => void refresh()}>
                    ↻ {t('cpRefresh')}
                  </button>
                  {ON_MAIN && desktop?.openPanel && (
                    <button
                      role="menuitem"
                      onClick={() => {
                        setMenuOpen(false)
                        void desktop!.openPanel!()
                      }}
                    >
                      ▤ {t('backOffice')}
                    </button>
                  )}
                  {desktop?.netStatus && (
                    <button
                      role="menuitem"
                      onClick={() => {
                        setMenuOpen(false)
                        setLanOpen(true)
                      }}
                    >
                      ⇄ {t('lanTitle')}
                    </button>
                  )}
                  <button
                    role="menuitem"
                    className="danger-text"
                    onClick={() => {
                      setMenuOpen(false)
                      setPin('')
                      setError('')
                      setExiting(true)
                    }}
                  >
                    ⎋ {t('exitBrand')}
                  </button>
                </div>
              </>
            )}
          </div>
          <span className="pin-sep" />
          <NetStatus t={t} />
        </header>

        <div className="pin-body">
          <img className="pin-logo" src={`${import.meta.env.BASE_URL}brand/neopos.webp`} alt="NeoPos" />
          <div className="pin-hint">{t(exiting ? 'exitPinHint' : info?.cards ? 'enterPinOrCard' : 'enterPin')}</div>
          <div className={`pin-dots ${shake ? 'shake' : ''}`} aria-label={`${pin.length}/${PIN_LEN}`}>
            {Array.from({ length: Math.max(PIN_LEN, pin.length) }, (_, i) => (
              <i key={i} className={i < pin.length ? 'on' : ''} />
            ))}
          </div>
          <div className="err" role="alert">
            {error}
          </div>
          <div className="pin-pad">
            {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => (
              <button key={d} onClick={() => press(d)}>
                {d}
              </button>
            ))}
            <button className="grey" aria-label="Backspace" onClick={() => setPin((v) => v.slice(0, -1))}>
              ⌫
            </button>
            <button onClick={() => press('0')}>0</button>
            {/* «×» стирает всё; в режиме выхода из бренда — отменяет выход */}
            <button
              className="grey"
              aria-label={exiting ? t('cancelExit') : 'Clear'}
              onClick={() => {
                setPin('')
                setError('')
                setExiting(false)
              }}
            >
              ✕
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

/** Смена закрыта: продавать нельзя, пока её не откроют. */
export function ShiftGate() {
  const { t, can, fail, reloadBoot, logout, boot } = useApp()
  const [cash, setCash] = useState('')
  const [busy, setBusy] = useState(false)
  /** Сумма не сошлась с остатком прошлой смены: null — ещё не спрашивали причину */
  const [reason, setReason] = useState<string | null>(null)

  async function open(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    try {
      await api('/pos/shift/open', { method: 'POST', body: { openingCash: Number(cash) || 0, check: true, ...(reason?.trim() ? { reason: reason.trim() } : {}) } })
      await reloadBoot()
    } catch (err) {
      if (err instanceof ApiError && err.code === 'opening_differs') return setReason((r) => r ?? '')
      fail(err)
      // Смену мог открыть кто-то с другой кассы — перечитываем состояние.
      await reloadBoot()
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="center" data-scene="ocean">
      <form className="card glass" onSubmit={open}>
        <div className="brand">{t('shiftClosed')}</div>
        <div className="sub">
          {boot.user.name} · {boot.venue}
        </div>
        {can('shift.open_close') ? (
          <>
            <label className="field">
              <span>
                {t('cashInDrawer')}, {t('sum')}
              </span>
              <input
                className="input num"
                inputMode="numeric"
                autoFocus
                placeholder="0"
                value={cash}
                onChange={(e) => {
                  setCash(e.target.value.replace(/\D/g, '').slice(0, 12))
                  setReason(null)
                }}
              />
            </label>
            {reason !== null && (
              <>
                <div className="err" role="alert">
                  {t('openingDiffers')}
                </div>
                <label className="field">
                  <span>{t('approveReason')}</span>
                  <input className="input" autoFocus maxLength={200} placeholder={t('approveReasonHint')} value={reason} onChange={(e) => setReason(e.target.value)} />
                </label>
              </>
            )}
            <button className="btn close wide" disabled={busy || (reason !== null && !reason.trim())}>
              {t('openShift')}
            </button>
          </>
        ) : (
          <div className="sub">{t('shiftNoRight')}</div>
        )}
        <button type="button" className="btn plain wide" onClick={logout}>
          {t('logout')}
        </button>
      </form>
    </div>
  )
}
