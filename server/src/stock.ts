import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { schema, type DB } from './db/index.js'

/**
 * Склад: остатки и их движение.
 *
 * Остаток хранится у товара и ингредиента (products.stock, тысячные: 1000 = 1 кг, 1 л или 1 шт), а каждое
 * изменение записывается в stock_movements. Блюдо с техкартой своего остатка не имеет: при продаже
 * списываются его ингредиенты.
 */

const { products, recipeItems, receiptItems, receipts, stockMovements } = schema
export type Tx = Parameters<Parameters<DB['transaction']>[0]>[0]

/** supply — приход, sale — продан сам товар, cook — ингредиент ушёл в блюдо, writeoff — списание, count — инвентаризация */
export type MovementKind = 'supply' | 'sale' | 'cook' | 'writeoff' | 'count'
export type Movement = { productId: string; kind: MovementKind; qty: number }

/** Записывает движение и меняет остаток. Изменения с нулём пропускаются. */
export async function moveStock(tx: Tx, tenantId: string, list: Movement[], ref: { receiptId?: string; docId?: string; at?: Date } = {}) {
  const rows = list.filter((m) => m.qty !== 0)
  if (!rows.length) return
  await tx.insert(stockMovements).values(
    rows.map((m) => ({ tenantId, productId: m.productId, kind: m.kind, qty: m.qty, receiptId: ref.receiptId ?? null, docId: ref.docId ?? null, ...(ref.at ? { createdAt: ref.at } : {}) })),
  )
  for (const m of rows) await tx.update(products).set({ stock: sql`${products.stock} + ${m.qty}` }).where(eq(products.id, m.productId))
}

export type Recipe = { yield: number; items: { ingredientId: string; qty: number }[] }

/** Техкарты блюд: на сколько порций рассчитаны (тысячные) и сколько чего уходит. */
export async function recipesOf(db: Pick<DB, 'select'>, tenantId: string, productIds?: string[]) {
  const map = new Map<string, Recipe>()
  if (productIds && !productIds.length) return map
  const rows = await db
    .select({ productId: recipeItems.productId, ingredientId: recipeItems.ingredientId, qty: recipeItems.qty, yield: products.recipeYield })
    .from(recipeItems)
    .innerJoin(products, eq(products.id, recipeItems.productId))
    .where(and(eq(recipeItems.tenantId, tenantId), productIds ? inArray(recipeItems.productId, productIds) : undefined))
    .orderBy(recipeItems.sort)
  for (const r of rows) {
    const cur = map.get(r.productId) ?? { yield: r.yield, items: [] }
    cur.items.push({ ingredientId: r.ingredientId, qty: r.qty })
    map.set(r.productId, cur)
  }
  return map
}

/** Сколько ингредиентов ушло на проданное количество блюд (тысячные). */
export function consumption(sold: { productId: string | null; qty: number }[], recipes: Map<string, Recipe>) {
  const out = new Map<string, number>()
  for (const s of sold) {
    const recipe = s.productId ? recipes.get(s.productId) : undefined
    for (const i of recipe?.items ?? []) out.set(i.ingredientId, (out.get(i.ingredientId) ?? 0) + (s.qty * i.qty) / recipe!.yield)
  }
  for (const [k, v] of out) out.set(k, Math.round(v))
  return out
}

/** Себестоимость блюд считается по техкарте. Пересчитываем после прихода, правки ингредиента или самой техкарты. */
export async function recalcDishCosts(tx: Tx, tenantId: string, changed: { ingredientIds?: string[]; dishIds?: string[] }) {
  const dishIds = new Set(changed.dishIds ?? [])
  if (changed.ingredientIds?.length) {
    const rows = await tx.select({ id: recipeItems.productId }).from(recipeItems).where(and(eq(recipeItems.tenantId, tenantId), inArray(recipeItems.ingredientId, changed.ingredientIds)))
    for (const r of rows) dishIds.add(r.id)
  }
  const recipes = await recipesOf(tx, tenantId, [...dishIds])
  const ingredientIds = [...new Set([...recipes.values()].flatMap((r) => r.items.map((i) => i.ingredientId)))]
  if (!ingredientIds.length) return
  const costs = new Map((await tx.select({ id: products.id, cost: products.cost }).from(products).where(inArray(products.id, ingredientIds))).map((p) => [p.id, p.cost]))
  for (const [id, r] of recipes) {
    const cost = Math.round(r.items.reduce((a, i) => a + i.qty * (costs.get(i.ingredientId) ?? 0), 0) / r.yield)
    await tx.update(products).set({ cost }).where(eq(products.id, id))
  }
}

/** Чек: какие товары и ингредиенты уходят со склада. Угощение тоже списывается — его съели. */
async function receiptUse(tx: Tx, tenantId: string, receiptId: string): Promise<Movement[]> {
  const sold = await tx
    .select({ productId: receiptItems.productId, qty: sql<number>`sum(${receiptItems.qty})::int`.mapWith(Number) })
    .from(receiptItems)
    .where(and(eq(receiptItems.receiptId, receiptId), isNull(receiptItems.voidedAt), isNotNull(receiptItems.productId)))
    .groupBy(receiptItems.productId)
  const recipes = await recipesOf(tx, tenantId, sold.map((s) => s.productId!))
  const cook = consumption(sold, recipes)
  const ids = [...new Set([...sold.map((s) => s.productId!), ...cook.keys()])]
  if (!ids.length) return []
  const tracked = new Set((await tx.select({ id: products.id }).from(products).where(and(inArray(products.id, ids), eq(products.trackStock, true)))).map((p) => p.id))
  return [
    ...sold.filter((s) => !recipes.has(s.productId!)).map((s) => ({ productId: s.productId!, kind: 'sale' as const, qty: -s.qty })),
    ...[...cook].map(([productId, qty]) => ({ productId, kind: 'cook' as const, qty: -qty })),
  ].filter((m) => tracked.has(m.productId))
}

/**
 * Остатки по чеку.
 *   sold     — чек оплачен: списываем;
 *   reopened — чек открыли снова: возвращаем ровно то, что списали (техкарта за это время могла измениться);
 *   refunded — деньги вернули: товар возвращается на полку, а продукты на блюдо уже потрачены.
 */
export async function adjustStockForReceipt(tx: Tx, receiptId: string, event: 'sold' | 'reopened' | 'refunded', fromSync = false) {
  // На главном терминале остаток не трогаем: его считает облако по присланным чекам и возвращает при обмене.
  if (process.env.NEOPOS_LOCAL === '1' && !fromSync) return
  const [r] = await tx.select({ tenantId: receipts.tenantId, closedAt: receipts.closedAt }).from(receipts).where(eq(receipts.id, receiptId))
  if (!r) return
  // Чек, пришедший при обмене, мог быть закрыт раньше.
  const ref = { receiptId, ...(fromSync && r.closedAt ? { at: r.closedAt } : {}) }
  if (event === 'sold') return moveStock(tx, r.tenantId, await receiptUse(tx, r.tenantId, receiptId), ref)

  const done = await tx
    .select({ productId: stockMovements.productId, kind: stockMovements.kind, qty: sql<number>`sum(${stockMovements.qty})::int`.mapWith(Number) })
    .from(stockMovements)
    .where(eq(stockMovements.receiptId, receiptId))
    .groupBy(stockMovements.productId, stockMovements.kind)
  // Чек оплатили до обновления программы: журнала по нему нет, тогда списывались только сами товары.
  const back = done.length ? done : (await receiptUse(tx, r.tenantId, receiptId)).filter((m) => m.kind === 'sale')
  await moveStock(
    tx,
    r.tenantId,
    back.filter((m) => event === 'reopened' || m.kind === 'sale').map((m) => ({ productId: m.productId, kind: m.kind as MovementKind, qty: -m.qty })),
    ref,
  )
}

/**
 * Обмен с облаком: чек присылают несколько раз. Прошлое списание по нему убираем целиком, чтобы затем записать заново.
 */
export async function forgetReceiptStock(tx: Tx, receiptId: string, wasClosed: boolean) {
  const done = await tx.delete(stockMovements).where(eq(stockMovements.receiptId, receiptId)).returning({ productId: stockMovements.productId, qty: stockMovements.qty })
  for (const m of done) await tx.update(products).set({ stock: sql`${products.stock} - ${m.qty}` }).where(eq(products.id, m.productId))
  if (done.length || !wasClosed) return
  // Чек из времён до журнала: возвращаем только сами товары.
  const [r] = await tx.select({ tenantId: receipts.tenantId }).from(receipts).where(eq(receipts.id, receiptId))
  if (!r) return
  for (const m of await receiptUse(tx, r.tenantId, receiptId)) {
    if (m.kind === 'sale') await tx.update(products).set({ stock: sql`${products.stock} - ${m.qty}` }).where(eq(products.id, m.productId))
  }
}
