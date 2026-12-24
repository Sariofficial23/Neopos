import { and, eq, inArray, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { hashCard, hashPin, HttpError, legacyHashPin } from './auth.js'
import { schema, type DB } from './db/index.js'

const { users, roles, tenants } = schema

/** ПИН-код сотрудника с картой не действует: по умолчанию включено. */
export const cardOnlyOf = (settings: unknown) => (settings as Record<string, unknown> | null)?.cardOnly !== false

/** Номер, который напечатал считыватель: только цифры и латинские буквы. */
export const cardCode = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[0-9A-Z]{6,64}$/)
export const pinCode = z.string().regex(/^\d{4,6}$/)
export const staffKey = z.object({ pin: pinCode.optional(), card: cardCode.optional() }).refine((v) => !v.pin !== !v.card, 'pin or card')
export type StaffKey = z.infer<typeof staffKey>

/** Действующий сотрудник по ПИН-коду или карте; null — такого нет. */
export async function findByKey(conn: Pick<DB, 'select'>, tenantId: string, { pin, card }: StaffKey) {
  const [row] = await conn
    .select({ user: users, role: roles })
    .from(users)
    .innerJoin(roles, eq(roles.id, users.roleId))
    .where(
      and(
        eq(users.tenantId, tenantId),
        card ? eq(users.cardHash, hashCard(tenantId, card)) : inArray(users.pinHash, [hashPin(tenantId, pin!), legacyHashPin(tenantId, pin!)]),
        eq(users.active, true),
        isNull(users.deletedAt),
      ),
    )
  return row ?? null
}

/** У сотрудника есть карта, а ПИН-код при этом отключён в настройках: подсмотренный код ничего не открывает. */
export async function assertCardNotNeeded(conn: Pick<DB, 'select'>, tenantId: string, key: StaffKey, user: { cardHash: string | null }, status: number) {
  if (key.card || !user.cardHash) return
  const [t] = await conn.select({ settings: tenants.settings }).from(tenants).where(eq(tenants.id, tenantId))
  if (cardOnlyOf(t?.settings)) throw new HttpError(status, 'card_required')
}
