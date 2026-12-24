import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { HttpError, makeAuthGuards } from '../auth.js'
import { schema, type DB } from '../db/index.js'
import { moveStock, recalcDishCosts, recipesOf } from '../stock.js'

const { supplies, supplyItems, products, users } = schema

const idParam = z.object({ id: z.string().uuid() })
const body = z.object({
  supplier: z.string().trim().max(120).default(''),
  note: z.string().trim().max(300).nullish(),
  date: z.string().datetime({ offset: true }).optional(),
  items: z
    .array(
      z.object({
        productId: z.string().uuid(),
        /** Количество в тысячных: 1000 = 1 шт */
        qty: z.number().int().min(1).max(100_000_000),
        /** Цена закупки за единицу, сум */
        cost: z.number().int().min(0).max(1_000_000_000),
      }),
    )
    .min(1)
    .max(300),
})

/**
 * «Приход»: накладная с товарами и ингредиентами увеличивает остаток и пересчитывает себестоимость.
 * Себестоимость — средняя взвешенная: (остаток × старая цена + приход × новая цена) / новый остаток.
 * Если остатка не было (или он ушёл в минус), себестоимостью становится цена прихода.
 */
export function supplyRoutes(app: FastifyInstance, db: DB) {
  const { requirePerm } = makeAuthGuards(db)
  const view = { preHandler: requirePerm('menu.view') }
  const edit = { preHandler: requirePerm('menu.edit') }

  app.get('/api/supplies', view, async (req) => {
    const tenantId = req.auth.tenantId
    const rows = await db
      .select({
        id: supplies.id,
        number: supplies.number,
        supplier: supplies.supplier,
        note: supplies.note,
        total: supplies.total,
        date: supplies.date,
        userName: users.name,
        positions: sql<number>`(select count(*) from supply_items si where si.supply_id = ${supplies.id})::int`.mapWith(Number),
      })
      .from(supplies)
      .leftJoin(users, eq(users.id, supplies.createdBy))
      .where(eq(supplies.tenantId, tenantId))
      .orderBy(desc(supplies.date), desc(supplies.number))
      .limit(500)
    return rows
  })

  app.get('/api/supplies/:id', view, async (req) => {
    const { id } = idParam.parse(req.params)
    const tenantId = req.auth.tenantId
    const [s] = await db.select().from(supplies).where(and(eq(supplies.id, id), eq(supplies.tenantId, tenantId)))
    if (!s) throw new HttpError(404, 'not_found')
    const items = await db
      .select({ id: supplyItems.id, productId: supplyItems.productId, name: products.name, unit: products.unit, qty: supplyItems.qty, cost: supplyItems.cost, total: supplyItems.total })
      .from(supplyItems)
      .innerJoin(products, eq(products.id, supplyItems.productId))
      .where(eq(supplyItems.supplyId, id))
    return { ...s, items }
  })

  app.post('/api/supplies', edit, async (req) => {
    const data = body.parse(req.body)
    const tenantId = req.auth.tenantId
    // Один товар в накладной — одна строка: одинаковые складываем, цену берём средней по строкам.
    const merged = new Map<string, { qty: number; sum: number }>()
    for (const i of data.items) {
      const cur = merged.get(i.productId) ?? { qty: 0, sum: 0 }
      cur.qty += i.qty
      cur.sum += Math.round((i.cost * i.qty) / 1000)
      merged.set(i.productId, cur)
    }
    return db.transaction(async (tx) => {
      const found = await tx
        .select()
        .from(products)
        .where(and(eq(products.tenantId, tenantId), inArray(products.id, [...merged.keys()]), isNull(products.deletedAt)))
      if (found.length !== merged.size) throw new HttpError(400, 'bad_product')
      // У блюда с техкартой своего остатка нет: приходуют его ингредиенты.
      if ((await recipesOf(tx, tenantId, found.map((p) => p.id))).size) throw new HttpError(400, 'dish_has_recipe')

      const [{ max }] = await tx
        .select({ max: sql<number>`coalesce(max(${supplies.number}), 0)::int`.mapWith(Number) })
        .from(supplies)
        .where(eq(supplies.tenantId, tenantId))
      const lines = found.map((p) => {
        const m = merged.get(p.id)!
        return { product: p, qty: m.qty, total: m.sum, cost: Math.round((m.sum * 1000) / m.qty) }
      })
      const [s] = await tx
        .insert(supplies)
        .values({
          tenantId,
          number: max + 1,
          supplier: data.supplier,
          note: data.note || null,
          total: lines.reduce((a, l) => a + l.total, 0),
          createdBy: req.auth.userId,
          ...(data.date ? { date: new Date(data.date) } : {}),
        })
        .returning()
      await tx.insert(supplyItems).values(lines.map((l) => ({ tenantId, supplyId: s.id, productId: l.product.id, qty: l.qty, cost: l.cost, total: l.total })))
      for (const l of lines) {
        const old = l.product.trackStock ? l.product.stock : 0
        const newStock = old + l.qty
        // Средняя взвешенная; при нулевом или отрицательном остатке — просто цена прихода.
        const cost = old > 0 ? Math.round((old * l.product.cost + l.qty * l.cost) / newStock) : l.cost
        await tx.update(products).set({ trackStock: true, stock: old, cost }).where(eq(products.id, l.product.id))
      }
      await moveStock(tx, tenantId, lines.map((l) => ({ productId: l.product.id, kind: 'supply' as const, qty: l.qty })), { docId: s.id })
      await recalcDishCosts(tx, tenantId, { ingredientIds: lines.map((l) => l.product.id) })
      return { id: s.id, number: s.number }
    })
  })

  // Удаление прихода (ошиблись при вводе): остаток уменьшается обратно. Себестоимость не пересчитываем назад.
  app.delete('/api/supplies/:id', edit, async (req) => {
    const { id } = idParam.parse(req.params)
    const tenantId = req.auth.tenantId
    return db.transaction(async (tx) => {
      const [s] = await tx.select({ id: supplies.id }).from(supplies).where(and(eq(supplies.id, id), eq(supplies.tenantId, tenantId)))
      if (!s) throw new HttpError(404, 'not_found')
      const items = await tx.select({ productId: supplyItems.productId, qty: supplyItems.qty }).from(supplyItems).where(eq(supplyItems.supplyId, id))
      await moveStock(tx, tenantId, items.map((i) => ({ productId: i.productId, kind: 'supply' as const, qty: -i.qty })), { docId: id })
      await tx.delete(supplies).where(eq(supplies.id, id))
      return { ok: true }
    })
  })
}
