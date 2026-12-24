import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { FastifyRequest } from 'fastify'
import { z } from 'zod'
import { checkThrottle, clearThrottle, hashPin, HttpError, legacyHashPin, noteFailure } from '../auth.js'
import { schema, type DB } from '../db/index.js'
import { ALL_PERMISSIONS } from '../permissions.js'
import { managerPinOf } from './settings.js'

type Tx = Parameters<Parameters<DB['transaction']>[0]>[0]
const { users, roles, tenants, auditLog, receipts } = schema

/** Чем кассир подтверждает опасное действие: причина словами и ПИН-код администратора или владельца. */
const body = z.object({
  reason: z.string().trim().min(2).max(200).optional(),
  approvePin: z.string().regex(/^\d{4,6}$/).optional(),
})
export const approvalOf = (req: FastifyRequest) => body.parse(req.body ?? {})

/** Доля скидки в процентах; копеечное округление не считается превышением. */
export const shareOf = (off: number, gross: number) => (gross > 0 ? Math.max(0, Math.round((off / gross) * 1000) / 10) : 0)

/**
 * Проверка опасного действия.
 * percent — это скидка: ПИН нужен, если она больше лимита должности.
 * Без percent — возврат, повторное открытие, удаление после счёта: ПИН нужен всем, кроме владельца и администраторов.
 * Возвращает то, что нужно записать в журнал: причину и кто разрешил.
 */
export async function approve(tx: Tx, req: FastifyRequest, need: { perm: string; percent?: number; reason?: boolean }) {
  const { reason, approvePin } = approvalOf(req)
  const { tenantId, role } = req.auth
  let pinNeeded: boolean
  if (need.percent !== undefined) pinNeeded = need.percent > role.maxDiscount
  else if (role.isOwner || role.panelAccess) pinNeeded = false
  else {
    const [t] = await tx.select({ settings: tenants.settings }).from(tenants).where(eq(tenants.id, tenantId))
    pinNeeded = managerPinOf(t?.settings)
  }
  if (pinNeeded && !approvePin) throw new HttpError(403, 'approval_required')
  if ((need.reason ?? pinNeeded) && !reason) throw new HttpError(400, 'reason_required')

  let approvedBy: string | undefined
  if (pinNeeded) {
    // Свой счётчик ошибок: вход под своим ПИН-кодом не должен обнулять подбор чужого.
    const key = `approve:${req.user.did ?? req.auth.userId}`
    checkThrottle(key)
    const [who] = await tx
      .select({ name: users.name, role: roles })
      .from(users)
      .innerJoin(roles, eq(roles.id, users.roleId))
      .where(and(eq(users.tenantId, tenantId), inArray(users.pinHash, [hashPin(tenantId, approvePin!), legacyHashPin(tenantId, approvePin!)]), eq(users.active, true), isNull(users.deletedAt)))
    if (!who) {
      noteFailure(key)
      // Не 401: иначе касса решит, что закончилась сессия самого кассира.
      throw new HttpError(403, 'bad_approve_pin')
    }
    const perms = who.role.isOwner ? ALL_PERMISSIONS : who.role.permissions
    const allowed = (who.role.isOwner || who.role.panelAccess) && perms.includes(need.perm) && (need.percent === undefined || who.role.isOwner || need.percent <= who.role.maxDiscount)
    if (!allowed) {
      noteFailure(key)
      throw new HttpError(403, 'approver_no_rights')
    }
    clearThrottle(key)
    approvedBy = who.name
  }
  return { ...(reason ? { reason } : {}), ...(approvedBy ? { approvedBy } : {}) }
}

/**
 * Гость уже видел счёт: его печатали по этому чеку, по чеку, из которого этот выделили или который присоединили,
 * либо чек уже был оплачен и открыт снова. Отметка billPrinted для этого не годится: разделение её снимает.
 */
export async function wasBilled(tx: Tx, receiptId: string) {
  const [row] = await tx
    .select({ id: auditLog.id })
    .from(auditLog)
    .where(and(eq(auditLog.receiptId, receiptId), sql`(${auditLog.action} in ('receipt.bill', 'receipt.reopen') or ${auditLog.data}->>'billed' = 'true')`))
    .limit(1)
  return !!row
}

/** Сколько минут назад гостю выдали счёт, который ещё не оплачен; null — счёта не было. Для запроса с соединёнными таблицами. */
export const billMinutes = () =>
  sql<number | null>`case when ${receipts.billPrinted} then (
    select floor(extract(epoch from now() - max(al.created_at)) / 60)::int from audit_log al
    where al.receipt_id = ${receipts.id} and al.action = 'receipt.bill' and coalesce(al.data->>'timer', 'true') = 'true'
  ) end`
