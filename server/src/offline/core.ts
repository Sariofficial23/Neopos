import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import net from 'node:net'
import { join, resolve } from 'node:path'
import type { PGlite } from '@electric-sql/pglite'
import { and, asc, eq, isNotNull } from 'drizzle-orm'
import { buildApp } from '../app.js'
import { openDb, schema } from '../db/index.js'
import { backupTo, restoreFrom } from './backup.js'
import type { ClockSource } from './clock.js'
import { installNetworkGuard, type BlockedRequest } from './network-guard.js'
import { keepPinKey } from './pin-key.js'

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
  /** Открытый ключ поддержки; свой — только в тестах */
  supportKey?: string
  /** Часы сервера; свои — только в тестах */
  clock?: ClockSource
  onBlocked?: (r: BlockedRequest) => void
  /** Развернуть базу из этой копии перед запуском. Плохая копия — ошибка в restoreError, прежняя база остаётся. */
  restoreFile?: string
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
    let restoreError: string | undefined
    if (o.restoreFile) await restoreFrom(o.restoreFile, o.dataDir).catch((e: Error) => (restoreError = e.message))
    const db = await openDb({ dir: join(o.dataDir, 'db'), migrationsDir: o.migrationsDir })
    const client = (db as unknown as { $client: PGlite }).$client
    undo.push(() => client.close())
    await keepPinKey(db)
    const app = await buildApp(db, { kassaDir: o.kassaDir, panelDir: o.panelDir, supportKey: o.supportKey, clock: o.clock })
    undo.push(() => app.close())
    const port = o.port ?? DEFAULT_PORT
    await app.listen({ port, host: o.lan ? '0.0.0.0' : '127.0.0.1' })
    const hasVenue = async () => (await db.select({ id: schema.tenants.id }).from(schema.tenants).limit(1)).length > 0
    let copying: Promise<unknown> = Promise.resolve()
    // Базу нельзя закрывать посреди копирования.
    undo.push(() => copying)
    return {
      url: `http://127.0.0.1:${port}`,
      blocked,
      stop,
      restoreError,
      /** Копия базы в папки; null — копировать ещё нечего */
      async backup(dirs: string[], id: string) {
        if (!(await hasVenue())) return null
        const job = backupTo(client, dirs, id)
        copying = job.catch(() => {})
        return job
      },
      /** Токен первой кассы: после восстановления главный компьютер продолжает работать как она. */
      async mainDeviceToken() {
        const t = schema.terminals
        const [main] = await db.select({ id: t.id, tenantId: t.tenantId }).from(t).where(and(eq(t.active, true), eq(t.kind, 'kassa'), isNotNull(t.code))).orderBy(asc(t.createdAt)).limit(1)
        return main ? app.jwt.sign({ kind: 'device', tid: main.tenantId, did: main.id }, { expiresIn: '3650d' }) : null
      },
    }
  } catch (err) {
    await stop()
    throw err
  }
}
