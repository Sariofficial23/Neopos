import { OFFLINE } from './offline'
import { useEffect, useState } from 'react'
import { api, API_BASE, ApiError, type Lang } from './api'
import type { Key } from './i18n'
import type { SyncState } from './print'

/** Что показывает экран ПИН-кода до входа: название, логотип и фото заведения, язык владельца. */
export type DeviceInfo = { venue: string; lang: Lang; logo: string | null; photo: string | null; cards?: boolean }

const INFO_KEY = 'neopos.device.info'

const cached = (): DeviceInfo | null => {
  try {
    const v = localStorage.getItem(INFO_KEY)
    return v ? (JSON.parse(v) as DeviceInfo) : null
  } catch {
    return null
  }
}

/** Данные заведения для экрана ПИН-кода: сначала из памяти (касса могла стартовать без интернета), затем с сервера. */
export function useDeviceInfo(hasDevice: boolean) {
  const [info, setInfo] = useState<DeviceInfo | null>(() => (hasDevice ? cached() : null))
  useEffect(() => {
    if (!hasDevice) return setInfo(null)
    let alive = true
    const load = () =>
      api<DeviceInfo>('/pos/device', { as: 'device' })
        .then((next) => {
          if (!alive) return
          setInfo(next)
          try {
            localStorage.setItem(INFO_KEY, JSON.stringify(next))
          } catch {
            /* нет хранилища */
          }
        })
        .catch(() => {
          /* без интернета остаёмся на сохранённых данных */
        })
    void load()
    // Владелец мог сменить логотип или фото в панели — подхватываем без перезапуска.
    const timer = window.setInterval(load, 10 * 60_000)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [hasDevice])
  return info
}

export const mediaUrl = (path: string) => `${API_BASE}${path}`

/** Фото заведения ставится фоном на всех экранах кассы вместо стандартных картинок. */
export function useVenuePhoto(path: string | null | undefined) {
  useEffect(() => {
    const body = document.body.style
    if (path) body.setProperty('--scene', `url("${mediaUrl(path)}")`)
    else body.removeProperty('--scene')
  }, [path])
}

/** Есть ли связь с сервером: проверяем не только сеть компьютера, но и ответ сервера NeoPos. */
export function useOnline() {
  const [online, setOnline] = useState(() => OFFLINE || navigator.onLine)
  useEffect(() => {
    let alive = true
    const check = async () => {
      // Главному компьютеру офлайн-версии сеть не нужна вовсе: важен только ответ сервера.
      if (!OFFLINE && !navigator.onLine) return alive && setOnline(false)
      const ctrl = new AbortController()
      const timer = window.setTimeout(() => ctrl.abort(), 5000)
      try {
        const res = await fetch(`${API_BASE}/api/health`, { cache: 'no-store', signal: ctrl.signal })
        if (alive) setOnline(res.ok)
      } catch {
        if (alive) setOnline(false)
      } finally {
        window.clearTimeout(timer)
      }
    }
    void check()
    const timer = window.setInterval(check, 15_000)
    window.addEventListener('online', check)
    window.addEventListener('offline', check)
    return () => {
      alive = false
      window.clearInterval(timer)
      window.removeEventListener('online', check)
      window.removeEventListener('offline', check)
    }
  }, [])
  return online
}

/**
 * Касса открыта с главного терминала (локальная сеть)? Тогда он сообщает, есть ли у него связь с облаком.
 * null — касса работает напрямую через интернет.
 */
function useLocalSync() {
  const [sync, setSync] = useState<SyncState | null>(null)
  useEffect(() => {
    if (OFFLINE) return
    let alive = true
    const check = () =>
      fetch(`${API_BASE}/api/sync/status`, { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((s: SyncState | null) => alive && setSync(s?.mode === 'local' ? s : null))
        .catch(() => {})
    void check()
    const timer = window.setInterval(check, 10_000)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [])
  return sync
}

/** Значок Wi-Fi с подписью: зелёный — есть интернет, красный — нет. В локальной сети — оранжевый, когда облако недоступно. */
export function NetStatus({ t }: { t: (k: Key) => string }) {
  const online = useOnline()
  const local = useLocalSync()
  if (OFFLINE ? online : local && online)
    return (
      <span className={`net ${!local || local.online ? 'ok' : 'lan'}`} role="status">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M12 3v6M5 21v-5h14v5M12 9v7M3 21h4M10 21h4M17 21h4" />
        </svg>
        {!local || local.online ? t('netLocal') : `${t('netLocalWait')} ${local.pendingReceipts}`}
      </span>
    )
  if (local === null && !online && (OFFLINE || window.location.port === '4455'))
    return (
      <span className="net off" role="status">
        {t('netNoMain')}
      </span>
    )
  return (
    <span className={`net ${online ? 'ok' : 'off'}`} role="status">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M2 8.5a15 15 0 0 1 20 0M5 12a10 10 0 0 1 14 0M8.5 15.5a5 5 0 0 1 7 0" />
        <circle cx="12" cy="19" r="1.3" fill="currentColor" />
        {!online && <path d="M3 3l18 18" />}
      </svg>
      {online ? t('netOnline') : t('netOffline')}
    </span>
  )
}

/**
 * Касса раз в минуту сообщает серверу, что она на связи: в панели у терминала горит «Онлайн».
 * Если терминал в панели удалили или выключили, касса возвращается на экран подключения.
 */
export function useTerminalPing(hasDevice: boolean, onLost: () => void) {
  useEffect(() => {
    if (!hasDevice) return
    const ping = () =>
      api('/pos/ping', { method: 'POST', as: 'device' }).catch((err) => {
        if (err instanceof ApiError && err.code === 'device_not_activated') onLost()
      })
    void ping()
    // Раз в 30 секунд: так в окне «Локальная сеть» быстро видно, что касса пропала из сети.
    const timer = window.setInterval(ping, 30_000)
    return () => window.clearInterval(timer)
  }, [hasDevice, onLost])
}
