import dgram from 'node:dgram'
import net from 'node:net'

export type BlockedRequest = { at: string; host: string; port: number | null }

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|::1|::ffff:127(\.\d{1,3}){3})$/i
export const isLoopback = (host: string) => LOOPBACK.test(host)

/** Единственное исключение — адреса, которые владелец сам разрешил выключателем «Работать через интернет». Только HTTPS. */
const allowed = new Set<string>()
export const allowHost = (host: string) => void allowed.add(host)
export const blockHost = (host: string) => void allowed.delete(host)

type Target = { host: string; port: number | null } | null

/** Куда подключаются. null — именованный канал или сокет-файл: это внутри компьютера. */
function targetOf(args: unknown[]): Target {
  // net.connect передаёт в Socket.connect уже разобранные аргументы одним массивом.
  const list = Array.isArray(args[0]) ? (args[0] as unknown[]) : args
  const first = list[0]
  if (first && typeof first === 'object') {
    const o = first as { path?: string | null; host?: string; port?: number | string }
    if (o.path && o.port === undefined) return null
    return { host: o.host || 'localhost', port: Number(o.port) || null }
  }
  if (typeof first === 'string' && !/^\d+$/.test(first)) return null
  return { host: typeof list[1] === 'string' ? list[1] : 'localhost', port: Number(first) || null }
}

/**
 * Страховка «без интернета»: любое соединение не с этим компьютером обрывается до обращения к DNS
 * и попадает в журнал. Действует на весь процесс — в том числе на сторонние библиотеки (fetch, http, tls, pg).
 */
export function installNetworkGuard(onBlocked: (r: BlockedRequest) => void) {
  const connect = net.Socket.prototype.connect
  const send = dgram.Socket.prototype.send
  const report = (host: string, port: number | null) => onBlocked({ at: new Date().toISOString(), host, port })

  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    const target = targetOf(args)
    if (target && !isLoopback(target.host) && !(target.port === 443 && allowed.has(target.host))) {
      report(target.host, target.port)
      const err = Object.assign(new Error(`offline: connection to ${target.host} is blocked`), { code: 'EOFFLINE' })
      // Не сразу, а как обычная сетевая ошибка: иначе вызывающий ещё не слушает 'error' и падает весь сервер.
      process.nextTick(() => this.destroy(err))
      return this
    }
    return (connect as (...a: unknown[]) => net.Socket).apply(this, args)
  } as typeof connect

  dgram.Socket.prototype.send = function (this: dgram.Socket, ...args: unknown[]) {
    // Адрес — последняя строка в аргументах (само сообщение тоже может быть строкой, но оно всегда первое).
    const host = args.slice(1).find((a): a is string => typeof a === 'string') ?? '127.0.0.1'
    if (!isLoopback(host)) {
      report(host, null)
      const cb = args.at(-1)
      const err = Object.assign(new Error(`offline: packet to ${host} is blocked`), { code: 'EOFFLINE' })
      if (typeof cb === 'function') process.nextTick(cb as (e: Error) => void, err)
      return
    }
    return (send as (...a: unknown[]) => void).apply(this, args)
  } as typeof send

  return () => {
    net.Socket.prototype.connect = connect
    dgram.Socket.prototype.send = send
  }
}
