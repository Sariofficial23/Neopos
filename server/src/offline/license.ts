import { eq } from 'drizzle-orm'
import { HttpError } from '../auth.js'
import { schema, type DB } from '../db/index.js'
import { endsAt, machineCode, MINUTE, readLicense, readReset, type License } from './license-format.js'

const DAY = 86_400_000
const { platformSettings } = schema

/**
 * ok — работаем; none — не активирована (или лицензия от другого компьютера);
 * expired — срок вышел; clock — часы переведены назад больше чем на сутки.
 */
export type LicenseStatus = 'ok' | 'none' | 'expired' | 'clock'

export type LicenseOptions = {
  publicKey: string
  fingerprint: () => Promise<string>
  now?: () => number
}

/** Проверка лицензии без интернета. Состояние хранится в базе: код активации, последнее увиденное время, использованные коды сброса. */
export async function openLicense(db: DB, o: LicenseOptions) {
  const now = o.now ?? Date.now
  const machine = machineCode(await o.fingerprint())

  const read = async <T>(key: string) => (await db.select().from(platformSettings).where(eq(platformSettings.key, key)))[0]?.value as T | undefined
  const write = (key: string, value: unknown, conn: Pick<DB, 'insert'> = db) =>
    conn.insert(platformSettings).values({ key, value }).onConflictDoUpdate({ target: platformSettings.key, set: { value } })

  const saved = await read<string>('offline.license')
  const parsed = saved && o.publicKey ? readLicense(saved, o.publicKey) : null
  let license: License | null = parsed?.machine === machine ? parsed : null
  let seen = (await read<number>('offline.clock')) ?? 0
  let stored = seen

  /** Запоминает время; на диск — не чаще раза в 10 минут. */
  async function tick() {
    const t = now()
    if (t <= seen) return
    seen = t
    if (seen - stored < 10 * MINUTE) return
    stored = seen
    await write('offline.clock', seen)
  }

  function status(): LicenseStatus {
    const t = now()
    if (seen - t > DAY) return 'clock'
    if (!license) return 'none'
    const end = endsAt(license)
    // Часы могли отстать меньше чем на сутки: срок считаем по самому позднему увиденному времени.
    return end !== null && Math.max(t, seen) >= end ? 'expired' : 'ok'
  }

  await tick()

  return {
    machine,
    status,
    tick,
    info() {
      const s = status()
      const end = license ? endsAt(license) : null
      const daysLeft = end === null ? null : Math.max(0, Math.ceil((end - Math.max(now(), seen)) / DAY))
      return { status: s, org: license?.org ?? null, until: license?.until ?? null, features: license?.features ?? [], daysLeft, warn: s === 'ok' && daysLeft !== null && daysLeft <= 7 }
    },

    async activate(code: string) {
      if (!o.publicKey) throw new HttpError(503, 'license_key_missing')
      const next = readLicense(code, o.publicKey)
      if (!next) throw new HttpError(400, 'license_bad_code')
      if (next.machine !== machine) throw new HttpError(409, 'license_other_computer')
      // Код выдан «в будущем» — значит, отстают часы этого компьютера.
      if (next.issuedAt - now() > DAY) throw new HttpError(409, 'license_clock')
      if (license && next.issuedAt < license.issuedAt) throw new HttpError(409, 'license_older')
      const newer = !license || next.issuedAt > license.issuedAt
      const end = endsAt(next)
      if (end !== null && now() >= end) throw new HttpError(409, 'license_expired')
      // Если часы однажды ушли вперёд, «последнее увиденное время» осталось в будущем и держит блокировку.
      // Новый код от нас снимает её: он сам доказывает, что сейчас не раньше его выдачи.
      if (seen - now() > DAY) {
        if (!newer) throw new HttpError(409, 'license_clock')
        seen = stored = Math.max(now(), next.issuedAt)
      }
      await db.transaction(async (tx) => {
        await write('offline.license', code, tx)
        await write('offline.clock', seen, tx)
      })
      license = next
    },

    /** Проверяет код сброса и сразу помечает его использованным — в той же транзакции, что и новый пароль. */
    async useReset(code: string, apply: (tx: Parameters<Parameters<DB['transaction']>[0]>[0]) => Promise<void>) {
      if (!o.publicKey) throw new HttpError(503, 'license_key_missing')
      const r = readReset(code, o.publicKey)
      if (!r) throw new HttpError(400, 'reset_bad_code')
      if (r.machine !== machine) throw new HttpError(409, 'license_other_computer')
      if (status() === 'clock' || r.issuedAt - now() > DAY) throw new HttpError(409, 'license_clock')
      if (Math.max(now(), seen) >= r.validUntil) throw new HttpError(409, 'reset_expired')
      await db.transaction(async (tx) => {
        const [row] = await tx.select().from(platformSettings).where(eq(platformSettings.key, 'offline.resets'))
        const used = (row?.value as string[] | undefined) ?? []
        if (used.includes(r.nonce)) throw new HttpError(409, 'reset_used')
        await write('offline.resets', [...used, r.nonce], tx)
        await apply(tx)
      })
    },
  }
}
export type LicenseService = Awaited<ReturnType<typeof openLicense>>

/** Новые продажи: без действующей лицензии их начать нельзя, а закончить начатое — можно. */
const NEW_SALES = new Set(['/api/pos/shift/open', '/api/pos/receipts', '/api/pos/receipts/:id/items', '/api/pos/receipts/:id/reopen', '/api/offline/setup'])
/** Что можно при сбитых часах, кроме просмотра: войти и всё, что относится к самой лицензии. */
const WITH_BAD_CLOCK = /^\/api\/(auth\/login|pos\/(pin|ping|disconnect)|offline\/(license|reset))$/

export function licenseGate(license: LicenseService) {
  return async (method: string, route: string) => {
    if (method === 'GET' || method === 'HEAD') return
    const status = license.status()
    if (status === 'clock' && !WITH_BAD_CLOCK.test(route)) throw new HttpError(403, 'license_clock')
    if (status !== 'ok' && method === 'POST' && NEW_SALES.has(route)) throw new HttpError(403, status === 'expired' ? 'license_expired' : 'license_none')
    await license.tick()
  }
}
