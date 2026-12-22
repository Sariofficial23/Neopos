import { and, asc, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { HttpError, makeAuthGuards, type AuthContext } from '../auth.js'
import { schema, type DB } from '../db/index.js'

/**
 * Клиенты и их долговые счета, как «Баланс клиента» в Clopos.
 * Чек закрывают способом «Баланс клиента» — сумма списывается со счёта (минус — клиент должен).
 * Когда клиент возвращает деньги, в его профиле добавляют операцию — баланс растёт.
 */
const { customers, customerOperations, receipts, payments, paymentMethods, shifts, cashMovements, auditLog } = schema

type Tx = Parameters<Parameters<DB['transaction']>[0]>[0]
type Conn = DB | Tx

const idParam = z.object({ id: z.string().uuid() })
/** Телефон храним одними цифрами с плюсом: «+998 90 123-45-67» и «901234567» — один и тот же номер. */
const phone = z
  .string()
  .max(40)
  .nullish()
  .transform((v) => (v ?? '').replace(/\D/g, ''))
  .transform((v) => (v.length === 9 ? `998${v}` : v))
  .refine((v) => v === '' || (v.length >= 7 && v.length <= 15))
  .transform((v) => (v ? `+${v}` : null))
const text = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => v || null)
const profileBody = z.object({ name: z.string().trim().min(1).max(80), phone, note: text(300) })
const amount = z.number().int().min(1).max(1e12)
const note = text(200)

const balanceSum = sql<number>`coalesce(sum(${customerOperations.amount}), 0)::bigint`.mapWith(Number)

/** Клиент с балансом. alive — только действующий: удалённому новый чек не приписать. */
export async function customerOf(conn: Conn, tenantId: string, id: string, alive = false) {
  const [c] = await conn
    .select({ id: customers.id, name: customers.name, phone: customers.phone, note: customers.note })
    .from(customers)
    .where(and(eq(customers.id, id), eq(customers.tenantId, tenantId), alive ? isNull(customers.deletedAt) : undefined))
  if (!c) throw new HttpError(404, 'customer_not_found')
  const [{ balance }] = await conn.select({ balance: balanceSum }).from(customerOperations).where(eq(customerOperations.customerId, id))
  return { ...c, balance }
}

type NewOperation = Pick<typeof customerOperations.$inferInsert, 'customerId' | 'kind' | 'receiptId' | 'receiptNumber' | 'shiftId' | 'method' | 'note'> & {
  amount: number
}

export async function addCustomerOperation(tx: Tx, auth: AuthContext, op: NewOperation) {
  await tx.insert(customerOperations).values({ ...op, tenantId: auth.tenantId, userName: auth.name })
}

/** Чек вернули или открыли снова: списанное по нему со счёта клиента возвращаем отдельной строкой. */
export async function cancelReceiptDebt(tx: Tx, auth: AuthContext, r: { id: string; number: number; shiftId: string | null }) {
  const rows = await tx
    .select({ customerId: customerOperations.customerId, left: balanceSum })
    .from(customerOperations)
    .where(and(eq(customerOperations.tenantId, auth.tenantId), eq(customerOperations.receiptId, r.id)))
    .groupBy(customerOperations.customerId)
  for (const row of rows)
    if (row.left !== 0)
      await addCustomerOperation(tx, auth, { customerId: row.customerId, kind: 'cancel', amount: -row.left, receiptId: r.id, receiptNumber: r.number, shiftId: r.shiftId })
}

export function customerRoutes(app: FastifyInstance, db: DB) {
  const { requirePos, requirePerm } = makeAuthGuards(db)
  const pos = { preHandler: requirePos }
  const view = { preHandler: requirePerm('customers.view') }
  const edit = { preHandler: requirePerm('customers.edit') }

  const list = async (req: FastifyRequest) => {
    const tenantId = req.auth.tenantId
    const rows = await db
      .select({ id: customers.id, name: customers.name, phone: customers.phone, note: customers.note })
      .from(customers)
      .where(and(eq(customers.tenantId, tenantId), isNull(customers.deletedAt)))
      .orderBy(asc(customers.name))
    const sums = await db
      .select({ id: customerOperations.customerId, balance: balanceSum })
      .from(customerOperations)
      .where(eq(customerOperations.tenantId, tenantId))
      .groupBy(customerOperations.customerId)
    const byId = new Map(sums.map((x) => [x.id, x.balance]))
    return rows.map((c) => ({ ...c, balance: byId.get(c.id) ?? 0 }))
  }

  /** Профиль: баланс, сколько всего купил, последние чеки и операции. */
  const profile = async (req: FastifyRequest) => {
    const { id } = idParam.parse(req.params)
    const tenantId = req.auth.tenantId
    const customer = await customerOf(db, tenantId, id, true)
    const mine = and(eq(receipts.tenantId, tenantId), eq(receipts.customerId, id), eq(receipts.status, 'closed'))
    const [totals] = await db
      .select({
        spent: sql<number>`coalesce(sum(${receipts.total}), 0)::bigint`.mapWith(Number),
        discount: sql<number>`coalesce(sum(${receipts.discountAmount}), 0)::bigint`.mapWith(Number),
        count: sql<number>`count(*)::int`.mapWith(Number),
      })
      .from(receipts)
      .where(mine)
    const rows = await db
      .select({ id: receipts.id, number: receipts.number, total: receipts.total, closedAt: receipts.closedAt })
      .from(receipts)
      .where(mine)
      .orderBy(desc(receipts.closedAt))
      .limit(100)
    const paid = rows.length
      ? await db
          .select({ receiptId: payments.receiptId, name: paymentMethods.name, kind: paymentMethods.kind, amount: payments.amount })
          .from(payments)
          .innerJoin(paymentMethods, eq(paymentMethods.id, payments.methodId))
          .where(
            inArray(
              payments.receiptId,
              rows.map((r) => r.id),
            ),
          )
      : []
    const operations = await db
      .select({
        id: customerOperations.id,
        kind: customerOperations.kind,
        amount: customerOperations.amount,
        receiptNumber: customerOperations.receiptNumber,
        method: customerOperations.method,
        note: customerOperations.note,
        userName: customerOperations.userName,
        createdAt: customerOperations.createdAt,
      })
      .from(customerOperations)
      .where(and(eq(customerOperations.tenantId, tenantId), eq(customerOperations.customerId, id)))
      .orderBy(desc(customerOperations.createdAt))
      .limit(200)
    return {
      ...customer,
      ...totals,
      receipts: rows.map((r) => ({ ...r, payments: paid.filter((p) => p.receiptId === r.id).map((p) => ({ name: p.name, kind: p.kind, amount: p.amount })) })),
      operations,
    }
  }

  /** Один номер — один клиент: иначе долг одного человека разойдётся по двум профилям. */
  async function assertPhoneFree(tenantId: string, value: string | null, exceptId?: string) {
    if (!value) return
    const [same] = await db
      .select({ id: customers.id })
      .from(customers)
      .where(and(eq(customers.tenantId, tenantId), eq(customers.phone, value), isNull(customers.deletedAt), exceptId ? ne(customers.id, exceptId) : undefined))
      .limit(1)
    if (same) throw new HttpError(409, 'customer_phone_taken')
  }

  const create = async (req: FastifyRequest) => {
    const data = profileBody.parse(req.body)
    const tenantId = req.auth.tenantId
    await assertPhoneFree(tenantId, data.phone)
    const [row] = await db
      .insert(customers)
      .values({ tenantId, ...data })
      .returning({ id: customers.id })
    return customerOf(db, tenantId, row.id)
  }

  const update = async (req: FastifyRequest) => {
    const { id } = idParam.parse(req.params)
    const data = profileBody.parse(req.body)
    const tenantId = req.auth.tenantId
    await customerOf(db, tenantId, id, true)
    await assertPhoneFree(tenantId, data.phone, id)
    await db
      .update(customers)
      .set({ ...data, updatedAt: new Date() })
      .where(and(eq(customers.id, id), eq(customers.tenantId, tenantId)))
    return customerOf(db, tenantId, id)
  }

  /** Каким способом вернули деньги: любым включённым, кроме самого баланса. */
  async function methodOf(tenantId: string, methodId: string) {
    const [m] = await db
      .select()
      .from(paymentMethods)
      .where(and(eq(paymentMethods.id, methodId), eq(paymentMethods.tenantId, tenantId), eq(paymentMethods.active, true)))
    if (!m || m.kind === 'balance') throw new HttpError(400, 'bad_method')
    return m
  }

  // ───── Касса ─────

  app.get('/api/pos/customers', pos, list)
  app.get('/api/pos/customers/:id', pos, profile)
  app.post('/api/pos/customers', pos, create)
  app.patch('/api/pos/customers/:id', pos, update)

  /** «Создать операцию» на кассе: клиент вернул деньги. Наличные попадают в кассу текущей смены. */
  app.post('/api/pos/customers/:id/operations', pos, async (req) => {
    const { role, tenantId, userId } = req.auth
    // Деньги принимает тот, кто отвечает за кассу: официант погасить долг не может.
    if (!role.isOwner && !role.permissions.includes('shift.open_close') && !role.permissions.includes('shift.cash_movement')) throw new HttpError(403, 'no_permission')
    const { id } = idParam.parse(req.params)
    const body = z.object({ amount, methodId: z.string().uuid(), note }).parse(req.body)
    const method = await methodOf(tenantId, body.methodId)
    return db.transaction(async (tx) => {
      const [shift] = await tx
        .select()
        .from(shifts)
        .where(and(eq(shifts.tenantId, tenantId), isNull(shifts.closedAt)))
        .orderBy(desc(shifts.openedAt))
        .limit(1)
      if (!shift) throw new HttpError(409, 'shift_closed')
      const customer = await customerOf(tx, tenantId, id, true)
      await addCustomerOperation(tx, req.auth, { customerId: id, kind: 'payment', amount: body.amount, shiftId: shift.id, method: method.name, note: body.note })
      if (method.kind === 'cash')
        await tx.insert(cashMovements).values({
          tenantId,
          shiftId: shift.id,
          userId,
          kind: 'in',
          type: 'debt',
          amount: body.amount,
          note: [customer.name, body.note].filter(Boolean).join(', '),
        })
      await tx.insert(auditLog).values({
        tenantId,
        userId,
        action: 'customer.payment',
        data: { customer: customer.name, amount: body.amount, method: method.name, note: body.note, shift: shift.number },
      })
      return customerOf(tx, tenantId, id)
    })
  })

  // ───── Панель ─────

  app.get('/api/customers', view, list)
  app.get('/api/customers/:id', view, profile)
  app.post('/api/customers', edit, create)
  app.patch('/api/customers/:id', edit, update)

  app.get('/api/customers/methods', view, async (req) =>
    db
      .select({ id: paymentMethods.id, kind: paymentMethods.kind, name: paymentMethods.name })
      .from(paymentMethods)
      .where(and(eq(paymentMethods.tenantId, req.auth.tenantId), eq(paymentMethods.active, true), ne(paymentMethods.kind, 'balance')))
      .orderBy(asc(paymentMethods.sort)),
  )

  /**
   * Операция из панели: клиент заплатил мимо кассы (например, переводом на счёт) либо долг записывают
   * вручную — старый долг из тетради или исправление ошибки. Наличные в кассе смены это не меняет.
   */
  app.post('/api/customers/:id/operations', edit, async (req) => {
    const { tenantId, userId } = req.auth
    const { id } = idParam.parse(req.params)
    const body = z
      .discriminatedUnion('type', [
        z.object({ type: z.literal('payment'), amount, methodId: z.string().uuid(), note }),
        z.object({ type: z.literal('debt'), amount, note }),
      ])
      .parse(req.body)
    const method = body.type === 'payment' ? await methodOf(tenantId, body.methodId) : null
    return db.transaction(async (tx) => {
      const customer = await customerOf(tx, tenantId, id, true)
      await addCustomerOperation(tx, req.auth, {
        customerId: id,
        kind: body.type,
        amount: body.type === 'debt' ? -body.amount : body.amount,
        method: method?.name,
        note: body.note,
      })
      await tx.insert(auditLog).values({
        tenantId,
        userId,
        action: `customer.${body.type}`,
        data: { customer: customer.name, amount: body.amount, method: method?.name ?? null, note: body.note, panel: true },
      })
      return customerOf(tx, tenantId, id)
    })
  })

  /** Удалить можно только клиента с нулевым балансом: долг не должен пропасть вместе с профилем. */
  app.delete('/api/customers/:id', edit, async (req) => {
    const { id } = idParam.parse(req.params)
    const tenantId = req.auth.tenantId
    const customer = await customerOf(db, tenantId, id, true)
    if (customer.balance !== 0) throw new HttpError(409, 'customer_has_balance')
    const now = new Date()
    await db
      .update(customers)
      .set({ deletedAt: now, updatedAt: now })
      .where(and(eq(customers.id, id), eq(customers.tenantId, tenantId)))
    return { ok: true }
  })
}
