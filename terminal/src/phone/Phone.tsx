import { useCallback, useEffect, useMemo, useState } from 'react'
import { device, session, setSessionLostHandler, type Boot, type Lang } from '../api'
import { useDeviceInfo, useTerminalPing } from '../Brand'
import { makeT } from '../i18n'
import { useAutoUpdate } from '../update'
import { Join, Login } from './Enter'
import { Head } from './parts'
import { call, codeOf } from './store'
import { Work } from './Work'

/** Телефон официанта: подключение → ПИН-код → столы и заказы. Оплата, скидки и возвраты — только на кассе. */
export function Phone() {
  const [hasDevice, setHasDevice] = useState(() => device.get() !== null)
  const [token, setToken] = useState(() => session.get())
  const info = useDeviceInfo(hasDevice)
  const lang: Lang = info?.lang ?? (navigator.language.startsWith('ru') ? 'ru' : 'uz')
  const { t, tErr } = useMemo(() => makeT(lang), [lang])

  const logout = useCallback(() => {
    session.set(null)
    setToken(null)
  }, [])
  // Телефон отключили на кассе — нужен новый QR-код.
  const lost = useCallback(() => {
    logout()
    device.set(null)
    setHasDevice(false)
  }, [logout])
  useTerminalPing(hasDevice, lost)
  useEffect(() => setSessionLostHandler(logout), [logout])
  useAutoUpdate(!token)

  if (!hasDevice) return <Join t={t} tErr={tErr} onDone={() => setHasDevice(true)} />
  if (!token)
    return (
      <Login
        t={t}
        tErr={tErr}
        venue={info?.venue ?? ''}
        onLost={lost}
        onToken={(tk) => {
          session.set(tk)
          setToken(tk)
        }}
      />
    )
  return <Session key={token} lang={lang} onLogout={logout} />
}

/** Официант вошёл: загружаем меню и столы, ждём открытой смены. */
function Session({ lang: before, onLogout }: { lang: Lang; onLogout: () => void }) {
  const [boot, setBoot] = useState<Boot | null>(null)
  const [error, setError] = useState('')
  const lang = boot?.user.lang ?? before
  const { t, tErr } = useMemo(() => makeT(lang), [lang])

  const reload = useCallback(async () => {
    try {
      setBoot(await call<Boot>('/pos/bootstrap'))
      setError('')
    } catch (err) {
      setError(codeOf(err))
    }
  }, [])
  // Меню, стоп-лист и смена меняются на кассе — телефон узнаёт о них сам.
  // Об изменениях во время работы экран столов узнаёт раньше (Work.tsx), а пока смены нет — спрашиваем чаще.
  const working = !!boot?.shift
  useEffect(() => {
    void reload()
    const timer = window.setInterval(() => void reload(), working ? 30_000 : 5000)
    return () => window.clearInterval(timer)
  }, [reload, working])

  // Телефон не должен оставаться открытым под чужим именем: срок тот же, что на кассе.
  const minutes = boot?.autoLogoutMinutes ?? 5
  useEffect(() => {
    if (!minutes) return
    let timer = 0
    const reset = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(onLogout, minutes * 60_000)
    }
    reset()
    window.addEventListener('pointerdown', reset)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('pointerdown', reset)
    }
  }, [minutes, onLogout])

  if (boot?.shift) return <Work boot={boot} lang={lang} t={t} tErr={tErr} reload={reload} onLogout={onLogout} />
  return (
    <main className="scr">
      <Head title={boot?.user.name ?? t('ph.app')} />
      <div className="bd enter">
        <h2>{boot ? t('shiftClosed') : error ? t('ph.offline') : t('loading')}</h2>
        {(boot || error) && <p>{boot ? t('ph.shiftHint') : error === 'network' ? t('ph.offlineHint') : tErr(error)}</p>}
      </div>
      <footer className="ft">
        <button className="bt" onClick={() => void reload()}>
          {t('ph.check')}
        </button>
        <button className="bt sec" onClick={onLogout}>
          {t('logout')}
        </button>
      </footer>
    </main>
  )
}
