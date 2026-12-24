import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { HttpError, makeAuthGuards } from '../auth.js'
import { schema, type DB } from '../db/index.js'
import type { StockFlow } from '../db/schema.js'
import { consumption, moveStock, recalcDishCosts, recipesOf, type Movement, type Tx } from '../stock.js'

const { products, categories, recipeItems, receiptItems, receipts, stockDocs, stockDocItems, stockMovements, supplyItems, users } = schema

const idParam = z.object({ id: z.string().uuid() })
const l10n = z
  .object({ uz: z.string().trim().max(120).default(''), ru: z.string().trim().max(120).default('') })
  .refine((v) => v.uz.length > 0 || v.ru.length > 0, { message: 'name_required' })
  .transform((v) => ({ uz: v.uz || v.ru, ru: v.ru || v.uz }))
const ingredientBody = z.object({
  name: l10n,
  unit: z.enum(['pcs', 'kg', 'l']),
  /** Цена закупки за единицу; дальше её обновляют приходы */
  cost: z.number().int().min(0).max(1_000_000_000).default(0),
})
/** Одна строка на товар: повтор — ошибка ввода, а не повод сложить (в инвентаризации это исказит итог). */
const unique = (list: { productId: string }[]) => new Set(list.map((i) => i.productId)).size === list.length
const lines = (min: number) =>
  z
    .array(z.object({ productId: z.string().uuid(), qty: z.number().int().min(min).max(1_000_000_000) }))
    .min(1)
    .max(1000)
    .refine(unique, { message: 'duplicate' })

const sum = (qty: number, cost: number) => Math.round((qty * cost) / 1000)

/** Склад: ингредиенты, техкарты, остатки, списания и инвентаризация. */
export function stockRoutes(app: FastifyInstance, db: DB) {
  const { requirePerm } = makeAuthGuards(db)
  const view = { preHandler: requirePerm('menu.view') }
  const edit = { preHandler: requirePerm('menu.edit') }

  /** Всё, что можно оприходовать, списать и пересчитать: ингредиенты и товары без техкарты. */
  app.get('/api/stock', view, async (req) => {
    const tenantId = req.auth.tenantId
    const rows = await db
      .select({ id: products.id, type: products.type, name: products.name, category: categories.name, price: products.price, cost: products.cost, stock: products.stock, trackStock: products.trackStock, unit: products.unit })
      .from(products)
      .leftJoin(categories, eq(categories.id, products.categoryId))
      .where(and(eq(products.tenantId, tenantId), isNull(products.deletedAt)))
      .orderBy(asc(products.sort), asc(products.createdAt))
    const recipes = await recipesOf(db, tenantId)
    const list = rows.filter((p) => !recipes.has(p.id))
    return {
      products: list,
      /** Стоимость остатков по себестоимости */
      value: list.filter((p) => p.trackStock && p.stock > 0).reduce((a, p) => a + sum(p.stock, p.cost), 0),
    }
  })

  // ───────────── Ингредиенты ─────────────

  app.post('/api/ingredients', edit, async (req) => {
    const body = ingredientBody.parse(req.body)
    // Учёт остатка включён сразу: продажи до первого прихода уведут остаток в минус, и это будет видно.
    const [row] = await db
      .insert(products)
      .values({ tenantId: req.auth.tenantId, type: 'ingredient', trackStock: true, ...body })
      .returning()
    return row
  })

  async function ingredient(tx: Pick<DB, 'select'>, tenantId: string, id: string) {
    const [row] = await tx.select().from(products).where(and(eq(products.id, id), eq(products.tenantId, tenantId), eq(products.type, 'ingredient'), isNull(products.deletedAt)))
    if (!row) throw new HttpError(404, 'not_found')
    return row
  }
  const usedInDish = async (tx: Pick<DB, 'select'>, id: string) =>
    (
      await tx
        .select({ id: products.id })
        .from(recipeItems)
        .innerJoin(products, eq(products.id, recipeItems.productId))
        .where(and(eq(recipeItems.ingredientId, id), isNull(products.deletedAt)))
        .limit(1)
    ).length > 0

  app.patch('/api/ingredients/:id', edit, async (req) => {
    const { id } = idParam.parse(req.params)
    const body = ingredientBody.parse(req.body)
    const tenantId = req.auth.tenantId
    return db.transaction(async (tx) => {
      const old = await ingredient(tx, tenantId, id)
      // «1000» значит и килограмм, и штуку: сменить единицу у того, что уже посчитано, нельзя.
      if (old.unit !== body.unit && (old.stock !== 0 || (await usedInDish(tx, id)))) throw new HttpError(409, 'unit_in_use')
      const [row] = await tx.update(products).set(body).where(eq(products.id, id)).returning()
      if (old.cost !== body.cost) await recalcDishCosts(tx, tenantId, { ingredientIds: [id] })
      return row
    })
  })

  app.delete('/api/ingredients/:id', edit, async (req) => {
    const { id } = idParam.parse(req.params)
    await ingredient(db, req.auth.tenantId, id)
    if (await usedInDish(db, id)) throw new HttpError(409, 'in_recipe')
    await db.update(products).set({ deletedAt: new Date(), active: false }).where(eq(products.id, id))
    return { ok: true }
  })

  // ───────────── Техкарта блюда ─────────────

  app.get('/api/products/:id/recipe', view, async (req) => {
    const { id } = idParam.parse(req.params)
    const recipe = (await recipesOf(db, req.auth.tenantId, [id])).get(id)
    return recipe ?? { yield: 1000, items: [] }
  })

  /** Пустой список убирает техкарту: позиция снова становится обычным товаром. */
  app.put('/api/products/:id/recipe', edit, async (req) => {
    const { id } = idParam.parse(req.params)
    const body = z
      .object({
        yield: z.number().int().min(1000).max(10_000_000),
        items: z
          .array(z.object({ ingredientId: z.string().uuid(), qty: z.number().int().min(1).max(1_000_000_000) }))
          .max(100)
          .refine((l) => new Set(l.map((i) => i.ingredientId)).size === l.length, { message: 'duplicate' }),
      })
      .parse(req.body)
    const tenantId = req.auth.tenantId
    return db.transaction(async (tx) => {
      const [dish] = await tx.select().from(products).where(and(eq(products.id, id), eq(products.tenantId, tenantId), ne(products.type, 'ingredient'), isNull(products.deletedAt)))
      if (!dish) throw new HttpError(404, 'not_found')
      const ids = body.items.map((i) => i.ingredientId)
      if (ids.length) {
        // Остаток самого блюда пропал бы из учёта: сначала его надо продать, списать или обнулить пересчётом.
        if (dish.trackStock && dish.stock !== 0) throw new HttpError(409, 'dish_has_stock')
        if (await usedInDish(tx, id)) throw new HttpError(409, 'in_recipe')
        const found = await tx.select({ id: products.id }).from(products).where(and(inArray(products.id, ids), eq(products.tenantId, tenantId), isNull(products.deletedAt)))
        if (found.length !== ids.length || ids.includes(id) || (await recipesOf(tx, tenantId, ids)).size) throw new HttpError(400, 'bad_product')
        // Товар в составе блюда (кола в коктейле) тоже должен уходить со склада.
        await tx.update(products).set({ trackStock: true }).where(inArray(products.id, ids))
      }
      await tx.delete(recipeItems).where(eq(recipeItems.productId, id))
      await tx.update(products).set({ recipeYield: body.yield, ...(ids.length ? { trackStock: false } : {}) }).where(eq(products.id, id))
      if (ids.length) await tx.insert(recipeItems).values(body.items.map((i, sort) => ({ tenantId, productId: id, ...i, sort })))
      await recalcDishCosts(tx, tenantId, { dishIds: [id] })
      const [row] = await tx.select({ cost: products.cost }).from(products).where(eq(products.id, id))
      return { ok: true, cost: row.cost }
    })
  })

  // ───────────── Списания и инвентаризация ─────────────

  const KINDS = { writeoffs: 'writeoff', 'stock-counts': 'count' } as const
  for (const [path, kind] of Object.entries(KINDS)) {
    app.get(`/api/${path}`, view, async (req) =>
      db
        .select({
          id: stockDocs.id,
          number: stockDocs.number,
          note: stockDocs.note,
          total: stockDocs.total,
          surplus: stockDocs.surplus,
          createdAt: stockDocs.createdAt,
          userName: users.name,
          positions: sql<number>`(select count(*) from stock_doc_items i where i.doc_id = ${stockDocs.id})::int`.mapWith(Number),
        })
        .from(stockDocs)
        .leftJoin(users, eq(users.id, stockDocs.createdBy))
        .where(and(eq(stockDocs.tenantId, req.auth.tenantId), eq(stockDocs.kind, kind)))
        .orderBy(desc(stockDocs.number))
        .limit(500),
    )

    app.get(`/api/${path}/:id`, view, async (req) => {
      const { id } = idParam.parse(req.params)
      const [doc] = await db
        .select({ id: stockDocs.id, number: stockDocs.number, note: stockDocs.note, total: stockDocs.total, surplus: stockDocs.surplus, createdAt: stockDocs.createdAt, userName: users.name })
        .from(stockDocs)
        .leftJoin(users, eq(users.id, stockDocs.createdBy))
        .where(and(eq(stockDocs.id, id), eq(stockDocs.tenantId, req.auth.tenantId), eq(stockDocs.kind, kind)))
      if (!doc) throw new HttpError(404, 'not_found')
      const items = await db
        .select({
          id: stockDocItems.id,
          productId: stockDocItems.productId,
          name: products.name,
          unit: products.unit,
          qty: stockDocItems.qty,
          expected: stockDocItems.expected,
          first: stockDocItems.first,
          cost: stockDocItems.cost,
          flow: stockDocItems.flow,
          portions: stockDocItems.portions,
        })
        .from(stockDocItems)
        .innerJoin(products, eq(products.id, stockDocItems.productId))
        .where(eq(stockDocItems.docId, id))
      return { ...doc, items }
    })
  }

  async function newDoc(tx: Tx, tenantId: string, userId: string, kind: 'writeoff' | 'count', values: { note: string | null; total: number; surplus?: number }) {
    const [{ max }] = await tx
      .select({ max: sql<number>`coalesce(max(${stockDocs.number}), 0)::int`.mapWith(Number) })
      .from(stockDocs)
      .where(and(eq(stockDocs.tenantId, tenantId), eq(stockDocs.kind, kind)))
    const [doc] = await tx.insert(stockDocs).values({ tenantId, kind, number: max + 1, createdBy: userId, ...values }).returning()
    return doc
  }
  /** Товары документа: свои, не удалённые, с учётом остатка и без техкарты. */
  async function stockItems(tx: Tx, tenantId: string, ids: string[]) {
    const found = await tx.select().from(products).where(and(inArray(products.id, ids), eq(products.tenantId, tenantId), eq(products.trackStock, true), isNull(products.deletedAt)))
    if (found.length !== ids.length || (await recipesOf(tx, tenantId, ids)).size) throw new HttpError(400, 'bad_product')
    return new Map(found.map((p) => [p.id, p]))
  }

  app.post('/api/writeoffs', edit, async (req) => {
    const body = z.object({ note: z.string().trim().min(1).max(300), items: lines(1) }).parse(req.body)
    const tenantId = req.auth.tenantId
    return db.transaction(async (tx) => {
      const by = await stockItems(tx, tenantId, body.items.map((i) => i.productId))
      const doc = await newDoc(tx, tenantId, req.auth.userId, 'writeoff', { note: body.note, total: body.items.reduce((a, i) => a + sum(i.qty, by.get(i.productId)!.cost), 0) })
      await tx.insert(stockDocItems).values(body.items.map((i) => ({ tenantId, docId: doc.id, ...i, cost: by.get(i.productId)!.cost })))
      await moveStock(tx, tenantId, body.items.map((i) => ({ productId: i.productId, kind: 'writeoff' as const, qty: -i.qty })), { docId: doc.id })
      return { id: doc.id, number: doc.number }
    })
  })

  /**
   * Инвентаризация: присылают только то, что насчитали руками. Сколько должно быть, сервер считает сам и показывает
   * уже после сохранения. Остаток становится равен насчитанному. Удалить инвентаризацию нельзя.
   */
  app.post('/api/stock-counts', edit, async (req) => {
    const body = z.object({ note: z.string().trim().max(300).nullish(), items: lines(0) }).parse(req.body)
    const tenantId = req.auth.tenantId
    return db.transaction(async (tx) => {
      const ids = body.items.map((i) => i.productId)
      const by = await stockItems(tx, tenantId, ids)
      const recipes = await recipesOf(tx, tenantId)

      // С какого момента считаем движение: у каждого товара — его прошлая инвентаризация.
      const last = new Map(
        (
          await tx
            .select({ productId: stockDocItems.productId, at: sql<Date>`max(${stockDocs.createdAt})`.mapWith(stockDocs.createdAt) })
            .from(stockDocItems)
            .innerJoin(stockDocs, eq(stockDocs.id, stockDocItems.docId))
            .where(and(eq(stockDocs.kind, 'count'), eq(stockDocs.tenantId, tenantId), inArray(stockDocItems.productId, ids)))
            .groupBy(stockDocItems.productId)
        ).map((r) => [r.productId, r.at]),
      )
      const supplied = new Set((await tx.selectDistinct({ id: supplyItems.productId }).from(supplyItems).where(inArray(supplyItems.productId, ids))).map((r) => r.id))

      /** Расход по строкам чеков: сами товары и ингредиенты блюд. */
      const use = (rows: { productId: string | null; qty: number }[]) => {
        const map = consumption(rows, recipes)
        for (const r of rows) if (r.productId && !recipes.has(r.productId)) map.set(r.productId, (map.get(r.productId) ?? 0) + r.qty)
        return map
      }
      const itemsWhere = (cond: ReturnType<typeof and>) =>
        tx
          .select({ productId: receiptItems.productId, qty: sql<number>`sum(${receiptItems.qty})::int`.mapWith(Number) })
          .from(receiptItems)
          .innerJoin(receipts, eq(receipts.id, receiptItems.receiptId))
          .where(and(eq(receiptItems.tenantId, tenantId), cond))
          .groupBy(receiptItems.productId)

      // Блюда уже поданы, но чек ещё не оплачен: продуктов на полке нет, а программа их ещё не списала.
      const open = use(await itemsWhere(and(eq(receipts.status, 'open'), isNotNull(receiptItems.sentAt), isNull(receiptItems.voidedAt))))

      // У большинства товаров прошлая инвентаризация общая, поэтому запросов получается один-два.
      const periods = new Map<number, { voided: Map<string, number>; dishes: { productId: string | null; qty: number }[]; moves: { productId: string; kind: string; qty: number }[] }>()
      const period = async (since: Date | undefined) => {
        const key = since?.getTime() ?? 0
        let p = periods.get(key)
        if (!p) {
          p = {
            voided: use(await itemsWhere(and(isNotNull(receiptItems.voidedAt), isNotNull(receiptItems.sentAt), since ? gt(receiptItems.voidedAt, since) : undefined))),
            dishes: await itemsWhere(and(inArray(receipts.status, ['closed', 'refunded']), isNull(receiptItems.voidedAt), since ? gt(receipts.closedAt, since) : undefined)),
            moves: await tx
              .select({ productId: stockMovements.productId, kind: stockMovements.kind, qty: sql<number>`sum(${stockMovements.qty})::int`.mapWith(Number) })
              .from(stockMovements)
              .where(and(eq(stockMovements.tenantId, tenantId), ne(stockMovements.kind, 'count'), since ? gt(stockMovements.createdAt, since) : undefined))
              .groupBy(stockMovements.productId, stockMovements.kind),
          }
          periods.set(key, p)
        }
        return p
      }
      const names = new Map((await tx.select({ id: products.id, name: products.name, deletedAt: products.deletedAt }).from(products).where(eq(products.tenantId, tenantId))).map((p) => [p.id, p]))

      const rows: Omit<typeof stockDocItems.$inferInsert, 'docId'>[] = []
      const moves: Movement[] = []
      let shortage = 0
      let surplus = 0
      for (const i of body.items) {
        const p = by.get(i.productId)!
        const since = last.get(p.id)
        const { voided, dishes, moves: done } = await period(since)
        const moved = (...kinds: string[]) => done.filter((m) => m.productId === p.id && kinds.includes(m.kind)).reduce((a, m) => a + m.qty, 0)
        const inOpen = open.get(p.id) ?? 0
        const expected = p.stock - inOpen
        const flow: StockFlow = { start: 0, supplied: moved('supply'), sold: -moved('sale', 'cook'), writtenOff: -moved('writeoff'), open: inOpen, voided: voided.get(p.id) ?? 0 }
        flow.start = p.stock - flow.supplied + flow.sold + flow.writtenOff
        // Ни прихода, ни пересчёта ещё не было — это начальный остаток, а не излишек.
        const first = !since && !supplied.has(p.id)
        const diff = i.qty - expected

        let portions: { name: { uz: string; ru: string }; qty: number } | null = null
        if (!first && diff < 0) {
          let best = 0
          for (const [dishId, r] of recipes) {
            const per = (r.items.find((x) => x.ingredientId === p.id)?.qty ?? 0) / r.yield
            const dish = names.get(dishId)
            if (!per || !dish || dish.deletedAt) continue
            const used = per * ((dishes.find((d) => d.productId === dishId)?.qty ?? 0) + 1)
            if (used <= best) continue
            best = used
            portions = { name: dish.name, qty: Math.round(-diff / per / 1000) }
          }
          if (portions && portions.qty < 1) portions = null
        }
        if (!first) {
          if (diff < 0) shortage += sum(-diff, p.cost)
          else surplus += sum(diff, p.cost)
        }
        rows.push({ tenantId, productId: p.id, qty: i.qty, expected, first, cost: p.cost, flow, portions })
        moves.push({ productId: p.id, kind: 'count', qty: diff })
      }
      const doc = await newDoc(tx, tenantId, req.auth.userId, 'count', { note: body.note || null, total: shortage, surplus })
      await tx.insert(stockDocItems).values(rows.map((r) => ({ ...r, docId: doc.id })))
      await moveStock(tx, tenantId, moves, { docId: doc.id })
      return { id: doc.id, number: doc.number }
    })
  })
}
