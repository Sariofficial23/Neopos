import { eq } from 'drizzle-orm'
import { pinKey, setPinKey } from '../auth.js'
import { schema, type DB } from '../db/index.js'

/**
 * Ключ ПИН-кодов храним в самой базе. По умолчанию он выводится из секрета компьютера, и на новом
 * компьютере, куда базу перенесли из копии, ПИН-коды сотрудников перестали бы подходить.
 */
export async function keepPinKey(db: DB) {
  const [tenant] = await db.select({ id: schema.tenants.id }).from(schema.tenants).limit(1)
  if (!tenant) return
  const key = 'offline.pinKey'
  await db.insert(schema.platformSettings).values({ key, value: pinKey(tenant.id) }).onConflictDoNothing()
  const [row] = await db.select().from(schema.platformSettings).where(eq(schema.platformSettings.key, key))
  setPinKey(tenant.id, row.value as string)
}
