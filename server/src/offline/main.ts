import { startCore } from './core.js'

/**
 * Запуск ядра отдельным процессом (программа для Windows, тесты, ручная проверка).
 * OFFLINE_DATA — папка данных, JWT_SECRET — секрет подписи, OFFLINE_LAN=1 — пускать кассы локальной сети.
 */
const env = process.env
if (!env.OFFLINE_DATA || !env.JWT_SECRET) throw new Error('OFFLINE_DATA and JWT_SECRET are required')

const core = await startCore({
  dataDir: env.OFFLINE_DATA,
  secret: env.JWT_SECRET,
  port: env.PORT ? Number(env.PORT) : undefined,
  lan: env.OFFLINE_LAN === '1',
  migrationsDir: env.MIGRATIONS_DIR,
  kassaDir: env.KASSA_DIR,
  panelDir: env.PANEL_DIR,
  restoreFile: env.RESTORE_FILE || undefined,
  onBlocked: (r) => console.log('BLOCKED ' + JSON.stringify(r)),
})
console.log('READY ' + core.url)
// Программа для Windows просит остановиться сообщением: так база успевает закрыться.
const parent = (process as unknown as { parentPort?: { on(e: 'message', fn: (m: { data: unknown }) => void): void; postMessage(m: unknown): void } }).parentPort
parent?.on('message', ({ data }) => {
  if (data === 'stop') return void core.stop().then(() => process.exit(0))
  const m = data as { type?: string; dirs: string[]; id: string }
  if (m.type === 'backup')
    core
      .backup(m.dirs, m.id)
      .then((results) => parent.postMessage({ type: 'backup', results }))
      .catch((e: Error) => parent.postMessage({ type: 'backup', error: e.message }))
})
if (env.RESTORE_FILE) parent?.postMessage({ type: 'restore', error: core.restoreError, deviceToken: core.restoreError ? null : await core.mainDeviceToken() })
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => void core.stop().then(() => process.exit(0)))
