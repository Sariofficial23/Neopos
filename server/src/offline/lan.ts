import { isLoopback } from './network-guard.js'

/** Адрес внутренней сети заведения (RFC 1918) или прямого соединения кабелем (169.254.x.x). Интернет-адреса сюда не входят. */
export function isLanAddress(ip: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  if (!m) return false
  const [a, b, c, d] = m.slice(1).map(Number)
  if ([a, b, c, d].some((n) => n > 255)) return false
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)
}

/** Свой компьютер или касса в сети заведения. */
export const isLocalPeer = (ip: string) => isLoopback(ip) || isLanAddress(ip)
