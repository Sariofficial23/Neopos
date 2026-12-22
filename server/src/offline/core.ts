import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import net from 'node:net'
import { join, resolve } from 'node:path'
import { buildApp } from '../app.js'
import { openDb } from '../db/index.js'
import { LICENSE_PUBLIC_KEY } from './license-key.js'
import { openLicense, type LicenseOptions } from './license.js'
import { machineFingerprint } from './machine.js'
import { installNetworkGuard, type BlockedRequest } from './network-guard.js'

export const DEFAULT_PORT = 4470

export type CoreOptions = {
  /** Папка данных; база лежит внутри, в `db` */
  dataDir: string
  /** Секрет подписи токенов. Хранит его программа (safeStorage), ядро его никуда не пишет. */
  secret: string
  port?: number
  /** Пускать остальные кассы заведения по локальной сети. Без этого сервер отвечает только своему компьютеру. */
  lan?: boolean
  migrationsDir?: string
  kassaDir?: string
  panelDir?: string
  onBlocked?: (r: BlockedRequest) => void
  /** Только для автотестов: свой ключ, отпечаток и часы. Из настроек и переменных окружения их задать нельзя. */
  license?: Partial<LicenseOptions>
}

/** Переменные, которые увели бы сервер в облачный режим: в офлайн-версии их не должно быть. */
const CLOUD_ENV = ['DATABASE_URL', 'CLOUD_URL', 'SYNC_TOKEN', 'NEOPOS_LOCAL', 'TELEGRAM_BOT_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'PUBLIC_URL', 'RENDER_EXTERNAL_URL']

/**
 * Замок на папку данных: две программы над одной базой её испортят. Именованный канал Windows
 * снимает сама, даже если программу убили или пропало питание, — «залипнуть» он не может.
 */
async function lockData(dataDir: string): Promise<() => Promise<void>> {
  const id = createHash('sha256').update(resolve(dataDir).toLowerCase()).digest('hex').slice(0, 24)
  const server = net.createServer((s) => s.destroy())
  await new Promise<void>((ok, fail) => {
    server.once('error', (e: NodeJS.ErrnoException) => fail(e.code === 'EADDRINUSE' ? new Error('already_running') : e))
    server.listen(process.platform === 'win32' ? `\\\\.\\pipe\\neopos-offline-${id}` : `\0neopos-offline-${id}`, ok)
  })
  return () => new Promise((done) => server.close(() => done()))
}

/** Ядро офлайн-версии: база + сервер на этом компьютере. От Electron не зависит. */
export async function startCore(o: CoreOptions) {
  if (o.secret.length < 32) throw new Error('weak_secret')
  for (const name of CLOUD_ENV) delete process.env[name]
  process.env.NEOPOS_EDITION = 'offline'
  process.env.JWT_SECRET = o.secret

  mkdirSync(o.dataDir, { recursive: true })
  const unlock = await lockData(o.dataDir)
  const blocked: BlockedRequest[] = []
  const removeGuard = installNetworkGuard((r) => {
    blocked.push(r)
    if (blocked.length > 500) blocked.shift()
    o.onBlocked?.(r)
  })
  const undo: (() => Promise<unknown> | void)[] = [unlock, removeGuard]
  const stop = async () => {
    while (undo.length) await undo.pop()!()
  }

  try {
    const db = await openDb({ dir: join(o.dataDir, 'db'), migrationsDir: o.migrationsDir })
    undo.push(() => (db as unknown as { $client: { close(): Promise<void> } }).$client.close())
    const license = await openLicense(db, { publicKey: LICENSE_PUBLIC_KEY, fingerprint: machineFingerprint, ...o.license })
    const clock = setInterval(() => void license.tick().catch(() => {}), 60_000)
    undo.push(() => clearInterval(clock))
    const app = await buildApp(db, { kassaDir: o.kassaDir, panelDir: o.panelDir, license })
    undo.push(() => app.close())
    const port = o.port ?? DEFAULT_PORT
    await app.listen({ port, host: o.lan ? '0.0.0.0' : '127.0.0.1' })
    return { url: `http://127.0.0.1:${port}`, blocked, stop }
  } catch (err) {
    await stop()
    throw err
  }
}
