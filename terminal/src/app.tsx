import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { api, ApiError, device, session, setSessionLostHandler, type Boot, type Lang, type Receipt } from './api'
import { Activate, Pin, ShiftGate } from './Auth'
import { useCardScan } from './card'
import { ApproveDialog, type Approval, type ApprovalAsk } from './Approve'
import { NetStatus, useDeviceInfo, useTerminalPing, useVenuePhoto } from './Brand'
import { useAutoUpdate } from './update'
import { ControlPanel } from './ControlPanel'
import { Hall } from './Hall'
import { makeT, type Key } from './i18n'
import { OFFLINE } from './offline'
import { setPrintContext } from './print'
import { usePrintAgent } from './PrintAgent'
import { OfflineStart } from './Setup'
import { Order } from './Order'

type AppCtx = {
  boot: Boot
  lang: Lang
  t: (k: Key) => string
  tErr: (code: string) => string
  can: (perm: string) => boolean
  toast: (text: string) => void
  /** Показывает ошибку запроса всплывающей строкой */
  fail: (err: unknown) => void
  reloadBoot: () => Promise<void>
  logout: () => void
  /** Выполняет действие; если сервер требует ПИН-код администратора или причину — спрашивает и повторяет. null — отказались. */
  guarded: <T>(run: (extra: Approval) => Promise<T>, ask: { title: string; note?: string; reason?: boolean; reasonKind?: ApprovalAsk['reasonKind'] }) => Promise<T | null>
  /** Открыто окно подтверждения: клавиши сейчас не для экрана под ним */
  approving: boolean
}

const Ctx = createContext<AppCtx>(null!)
export const useApp = () => useContext(Ctx)

/** Ответы сервера, после которых открывается (или остаётся открытым) окно подтверждения. */
const APPROVAL_CODES = ['approval_required', 'reason_required', 'bad_approve_pin', 'bad_card', 'card_required', 'approver_no_rights']

const LANG_KEY = 'neopos.pos.lang'
/** Через сколько минут бездействия касса снова спрашивает ПИН-код. */
const IDLE_MINUTES = 5

function savedLang(): Lang {
  try {
    const v = localStorage.getItem(LANG_KEY)
    if (v === 'uz' || v === 'ru') return v
  } catch {
    /* нет хранилища */
  }
  return 'uz'
}

export function App() {
  const [hasDevice, setHasDevice] = useState(() => device.get() !== null)
  const [token, setToken] = useState(() => session.get())
  const [boot, setBoot] = useState<Boot | null>(null)
  const [bootError, setBootError] = useState<string | null>(null)
  const [uiLang, setUiLang] = useState<Lang>(savedLang)
  const [receipt, setReceipt] = useState<Receipt | null>(null)
  const orderQueue = useRef<Promise<unknown>>(Promise.resolve())
  const [signingOut, setSigningOut] = useState(false)
  const [hallId, setHallId] = useState('')
  const [menu, setMenu] = useState(false)
  const [toastText, setToastText] = useState<string | null>(null)
  const [ask, setAsk] = useState<ApprovalAsk | null>(null)
  const askRef = useRef<ApprovalAsk | null>(null)
  const toastTimer = useRef<number | undefined>(undefined)

  const deviceInfo = useDeviceInfo(hasDevice)
  // Новая версия кассы ставится сама, когда никто не вошёл (экран ПИН-кода).
  useAutoUpdate(!token)
  // Фото заведения из панели — фоном на всех экранах кассы.
  useVenuePhoto(boot?.brand?.photo ?? deviceInfo?.photo)

  // До входа — язык владельца заведения (на первом подключении — выбранный вручную), после входа — язык сотрудника.
  const lang = boot?.user.lang ?? deviceInfo?.lang ?? uiLang
  const { t, tErr } = useMemo(() => makeT(lang), [lang])

  const pickLang = (l: Lang) => {
    setUiLang(l)
    try {
      localStorage.setItem(LANG_KEY, l)
    } catch {
      /* нет хранилища */
    }
  }

  // Карту приложили, когда касса уже открыта: номер с Enter не должен подтвердить оплату или форму на экране.
  useCardScan(!!token && !ask, () => undefined)

  const showAsk = useCallback((next: ApprovalAsk | null) => {
    askRef.current = next
    setAsk(next)
  }, [])

  const logout = useCallback(() => {
    askRef.current?.done(null)
    session.set(null)
    setSigningOut(false)
    setToken(null)
    setBoot(null)
    setReceipt(null)
    setMenu(false)
  }, [])

  const guarded: AppCtx['guarded'] = useCallback(
    async (run, { title, note, reason = true, reasonKind }) => {
      let extra: Approval = {}
      let pin = false
      for (;;) {
        try {
          return await run(extra)
        } catch (err) {
          const code = err instanceof ApiError ? err.code : ''
          if (!APPROVAL_CODES.includes(code) && !(pin && code === 'too_many_attempts')) throw err
          if (code !== 'reason_required') pin = true
          const answer = await new Promise<Approval | null>((resolve) =>
            showAsk({
              title,
              note,
              pin,
              reason,
              reasonKind,
              error: code === 'approval_required' || code === 'reason_required' ? null : tErr(code),
              initialReason: extra.reason ?? '',
              done: (a) => {
                showAsk(null)
                resolve(a)
              },
            }),
          )
          if (!answer) return null
          extra = answer
        }
      }
    },
    [showAsk, tErr],
  )

  async function signOut() {
    setSigningOut(true)
    askRef.current?.done(null)
    await orderQueue.current
    logout()
  }

  // Терминал удалили или выключили в панели — касса возвращается на экран подключения.
  const deviceLost = useCallback(() => {
    logout()
    device.set(null)
    setHasDevice(false)
  }, [logout])
  useTerminalPing(hasDevice, deviceLost)
  usePrintAgent()

  const toast = useCallback((text: string) => {
    setToastText(text)
    window.clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToastText(null), 2600)
  }, [])

  const fail = useCallback(
    (err: unknown) => toast(tErr(err instanceof ApiError ? err.code : 'internal')),
    [toast, tErr],
  )

  const reloadBoot = useCallback(async () => {
    try {
      const currentSession = session.get()
      const nextBoot = await api<Boot>('/pos/bootstrap')
      if (session.get() !== currentSession) return
      setBoot(nextBoot)
      setBootError(null)
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) setBootError(err instanceof ApiError ? err.code : 'internal')
    }
  }, [])

  useEffect(() => {
    setSessionLostHandler(logout)
  }, [logout])

  // Печать знает, какие сетевые принтеры у заведения и на каком языке писать ошибки.
  useEffect(() => {
    if (boot) setPrintContext(boot)
  }, [boot])

  useEffect(() => {
    if (token) void reloadBoot()
  }, [token, reloadBoot])

  // Автоматический выход при бездействии: касса не должна оставаться открытой под чужим именем.
  useEffect(() => {
    if (!token) return
    // Время задаётся в панели («Настройки → Терминал»); 0 — не выходить никогда.
    const minutes = boot?.autoLogoutMinutes ?? IDLE_MINUTES
    if (!minutes) return
    let timer = window.setTimeout(logout, minutes * 60_000)
    const reset = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(logout, minutes * 60_000)
    }
    const events = ['pointerdown', 'keydown'] as const
    events.forEach((e) => window.addEventListener(e, reset))
    return () => {
      window.clearTimeout(timer)
      events.forEach((e) => window.removeEventListener(e, reset))
    }
  }, [token, logout])

  function showReceipt(next: Receipt) {
    if (token && session.get() === token) setReceipt(next)
  }

  let screen: ReactNode
  if (!hasDevice) {
    const Start = OFFLINE ? OfflineStart : Activate
    screen = <Start t={t} tErr={tErr} lang={lang} setLang={pickLang} onDone={() => setHasDevice(true)} />
  } else if (!token) {
    screen = (
      <Pin
        t={t}
        tErr={tErr}
        info={deviceInfo}
        onToken={(tk) => {
          session.set(tk)
          setToken(tk)
        }}
        onDeviceLost={() => {
          device.set(null)
          setHasDevice(false)
        }}
      />
    )
  } else if (!boot) {
    screen = (
      <div className="center">
        <div className="card glass">
          <div className="brand"><img src={`${import.meta.env.BASE_URL}brand/neopos.webp`} alt="NeoPos" /></div>
          <div className={bootError ? 'err' : 'sub'}>{bootError ? tErr(bootError) : t('loading')}</div>
          {bootError && (
            <button className="btn plain" onClick={() => void reloadBoot()}>
              ↻
            </button>
          )}
        </div>
      </div>
    )
  } else {
    const ctx: AppCtx = {
      boot,
      lang,
      t,
      tErr,
      can: (perm) => boot.user.role.permissions.includes(perm),
      toast,
      fail,
      reloadBoot,
      logout,
      guarded,
      approving: ask !== null,
    }
    screen = (
      <Ctx.Provider value={ctx}>
        {!boot.shift ? (
          <ShiftGate />
        ) : receipt ? (
          <Order queue={orderQueue} receipt={receipt} setReceipt={showReceipt} onBack={() => setReceipt(null)} />
        ) : menu ? (
          <ControlPanel
            onBack={() => setMenu(false)}
            onOpenReceipt={(r) => {
              setMenu(false)
              showReceipt(r)
            }}
          />
        ) : (
          <Hall hallId={hallId} setHallId={setHallId} onOpen={showReceipt} onMenu={() => setMenu(true)} />
        )}
      </Ctx.Provider>
    )
  }

  return (
    <>
      {hasDevice && token && (
        <div className="session-bar">
          <button type="button" disabled={signingOut} onClick={() => void signOut()}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4M9 8l-4 4 4 4M5 12h11" />
            </svg>
            <span className="session-name">{boot ? boot.user.name : t('logout')}</span>
          </button>
          <NetStatus t={t} />
        </div>
      )}
      {screen}
      {ask && boot && <ApproveDialog key={ask.error ?? ''} ask={ask} boot={boot} lang={lang} t={t} />}
      {toastText && (
        <div className="toast" role="status">
          {toastText}
        </div>
      )}
    </>
  )
}
