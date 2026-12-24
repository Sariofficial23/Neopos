// Техкарты и склад: списание ингредиентов при продаже, возвраты, списания, инвентаризация и недостача.
// Своя временная база; запущенные серверы не нужны.
// Запуск из папки server: node --import tsx scripts/recipes-stock-test.mjs
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.NODE_ENV = 'test'
const { startCore } = await import('../src/offline/core.ts')
let failed = 0
const ok = (name, cond, extra = '') => {
  if (!cond) failed++
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (cond ? '' : '  ' + (typeof extra === 'string' ? extra : JSON.stringify(extra).slice(0, 600))))
}
const tmp = mkdtempSync(join(tmpdir(), 'neopos-recipes-'))
const screens = { kassaDir: join(tmp, 'kassa'), panelDir: join(tmp, 'panel') }
for (const dir of Object.values(screens)) mkdirSync(dir), writeFileSync(join(dir, 'index.html'), 'x')
const PORT = 4476
const core = await startCore({ dataDir: join(tmp, 'data'), secret: randomBytes(32).toString('hex'), port: PORT, ...screens })
const j = async (m, p, body, t) => {
  const r = await fetch(`http://127.0.0.1:${PORT}/api${p}`, {
    method: m,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(t ? { Authorization: 'Bearer ' + t } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const d = await r.json().catch(() => ({}))
  return Array.isArray(d) ? { s: r.status, list: d } : { s: r.status, ...d }
}
try {
  const password = randomBytes(9).toString('base64url')
  const { deviceToken } = await j('POST', '/offline/setup', { venue: 'Recipes', name: 'Owner', login: 'owner', password, pin: '4321', lang: 'ru' })
  const panel = (await j('POST', '/auth/login', { login: 'owner', password })).token
  const P = (m, p, b) => j(m, p, b, panel)
  const waiterRole = (await P('GET', '/roles')).list.find((r) => !r.panelAccess && !r.permissions.length)
  await P('POST', '/staff', { name: 'Waiter', roleId: waiterRole.id, pin: '1111' })

  // ── Ингредиенты ──
  const ing = async (ru, unit, cost) => P('POST', '/ingredients', { name: { uz: '', ru }, unit, cost })
  const rice = await ing('Рис', 'kg', 20000)
  const meat = await ing('Мясо', 'kg', 100000)
  const oil = await ing('Масло', 'l', 18000)
  const plov = await P('POST', '/products', { name: { uz: 'Osh', ru: 'Плов' }, price: 45000, cost: 1 })
  const salad = await P('POST', '/products', { name: { uz: 'Salat', ru: 'Салат' }, price: 15000 })
  const cola = await P('POST', '/products', { name: { uz: 'Cola', ru: 'Кола' }, price: 12000 })
  const stock = async (x) => (await P('GET', '/stock')).products.find((p) => p.id === x.id)
  const left = async (...l) => Promise.all(l.map(async (x) => (await stock(x)).stock))
  ok('ingredient is on stock and not in the menu', (await stock(rice)).type === 'ingredient' && !(await P('GET', '/products')).list.some((p) => p.id === rice.id))

  // ── Техкарта на 10 порций: 2 кг риса, 1,5 кг мяса, 0,5 л масла ──
  const recipe = { yield: 10000, items: [{ ingredientId: rice.id, qty: 2000 }, { ingredientId: meat.id, qty: 1500 }, { ingredientId: oil.id, qty: 500 }] }
  const saved = await P('PUT', `/products/${plov.id}/recipe`, recipe)
  // (2 × 20000 + 1,5 × 100000 + 0,5 × 18000) / 10 = 19900
  ok('dish cost comes from the recipe', saved.cost === 19900, saved)
  const menuPlov = async () => (await P('GET', '/products')).list.find((p) => p.id === plov.id)
  ok('menu shows the recipe and its cost', (await menuPlov()).hasRecipe === true && (await menuPlov()).cost === 19900)
  ok('recipe reads back in the same order', JSON.stringify((await P('GET', `/products/${plov.id}/recipe`)).items) === JSON.stringify(recipe.items))
  await P('PATCH', '/products/' + plov.id, { name: { uz: 'Osh', ru: 'Плов' }, price: 45000, cost: 5 })
  ok('cost of a dish is not overwritten by hand', (await menuPlov()).cost === 19900)
  ok('dish itself has no stock', (await stock(plov)) === undefined)
  ok('dish cannot be supplied', (await P('POST', '/supplies', { items: [{ productId: plov.id, qty: 1000, cost: 1 }] })).error === 'dish_has_recipe')
  ok('dish cannot be an ingredient', (await P('PUT', `/products/${salad.id}/recipe`, { yield: 1000, items: [{ ingredientId: plov.id, qty: 1 }] })).s === 400)
  ok('dish cannot contain itself', (await P('PUT', `/products/${salad.id}/recipe`, { yield: 1000, items: [{ ingredientId: salad.id, qty: 1 }] })).s === 400)
  ok('same ingredient twice -> 400', (await P('PUT', `/products/${salad.id}/recipe`, { yield: 1000, items: [{ ingredientId: rice.id, qty: 1 }, { ingredientId: rice.id, qty: 2 }] })).s === 400)
  ok('ingredient in use cannot be deleted', (await P('DELETE', '/ingredients/' + rice.id)).error === 'in_recipe')
  ok('unit in use cannot be changed', (await P('PATCH', '/ingredients/' + rice.id, { name: { uz: '', ru: 'Рис' }, unit: 'pcs', cost: 20000 })).error === 'unit_in_use')

  // ── Первый пересчёт: начальный остаток ──
  const c0 = await P('POST', '/stock-counts', { items: [{ productId: meat.id, qty: 5000 }, { productId: oil.id, qty: 3000 }] })
  const d0 = await P('GET', '/stock-counts/' + c0.id)
  ok('first count is the opening stock, not a surplus', d0.s === 200 && d0.total === 0 && d0.surplus === 0 && d0.items.every((i) => i.first), d0)
  ok('stock equals what was counted', (await left(meat, oil)).join() === '5000,3000')

  // ── Приход: рис 10 кг по 24 000 → себестоимость плова растёт ──
  await P('POST', '/supplies', { items: [{ productId: rice.id, qty: 10000, cost: 24000 }, { productId: cola.id, qty: 24000, cost: 7000 }] })
  ok('supply raises the dish cost', (await menuPlov()).cost === 20700, (await menuPlov()).cost)

  // ── Продажа ──
  const pin = async (p) => (await j('POST', '/pos/pin', { pin: p }, deviceToken)).token
  const [owner, waiter] = [await pin('4321'), await pin('1111')]
  const K = (m, p, b, t = owner) => j(m, '/pos' + p, b, t)
  await K('POST', '/shift/open', { openingCash: 0 })
  const boot = await K('GET', '/bootstrap')
  ok('ingredients are not on the kassa', boot.products.length === 3 && !boot.products.some((p) => p.id === rice.id))
  const cash = boot.paymentMethods.find((m) => m.kind === 'cash').id
  const open = async (...items) => {
    const r = await K('POST', '/receipts', {})
    for (const [x, n] of items) await K('POST', `/receipts/${r.id}/items`, { productId: x.id, qty: n * 1000 })
    return r
  }
  const pay = async (r) => K('POST', `/receipts/${r.id}/pay`, { payments: [{ methodId: cash, amount: (await K('GET', '/receipts/' + r.id)).total }] })
  const empty = await K('POST', '/receipts', {})
  ok('ingredient cannot be sold', (await K('POST', `/receipts/${empty.id}/items`, { productId: rice.id, qty: 1000 })).error === 'bad_product')
  await K('DELETE', '/receipts/' + empty.id)
  const a = await open([plov, 5], [cola, 2])
  ok('nothing is taken before payment', (await left(rice, cola)).join() === '10000,24000')
  await pay(a)
  ok('payment takes the ingredients and the goods', (await left(rice, meat, oil, cola)).join() === '9000,4250,2750,22000', await left(rice, meat, oil, cola))

  // Техкарту поменяли, потом чек открыли снова: возвращается ровно то, что списали
  await P('PUT', `/products/${plov.id}/recipe`, { ...recipe, items: recipe.items.map((i) => ({ ...i, qty: i.qty * 2 })) })
  await K('POST', `/receipts/${a.id}/reopen`, { reason: 'ошибка' })
  ok('reopening returns exactly what was taken', (await left(rice, meat, oil, cola)).join() === '10000,5000,3000,24000', await left(rice, meat, oil, cola))
  await P('PUT', `/products/${plov.id}/recipe`, recipe)
  await pay(a)
  ok('paid again: taken once', (await left(rice, cola)).join() === '9000,22000')
  await K('POST', `/receipts/${a.id}/refund`, { reason: 'вернули' })
  ok('refund: cola is back on the shelf, plov is already cooked', (await left(rice, meat, cola)).join() === '9000,4250,24000', await left(rice, meat, cola))
  const u = await open([plov, 1])
  await K('POST', `/receipts/${u.id}/close-unpaid`, { reason: 'персонал' })
  ok('closed without payment: ingredients are taken', (await left(rice)).join() === '8800')

  // ── Списание ──
  ok('write-off needs a reason', (await P('POST', '/writeoffs', { note: '', items: [{ productId: rice.id, qty: 300 }] })).s === 400)
  const w = await P('POST', '/writeoffs', { note: 'испортилось', items: [{ productId: rice.id, qty: 300 }] })
  ok('write-off lowers the stock', (await left(rice)).join() === '8500' && (await P('GET', '/writeoffs')).list[0].total === 7200, await P('GET', '/writeoffs/' + w.id))

  // ── Инвентаризация с недостачей ──
  // Удалённое после кухни блюдо и поданное, но ещё не оплаченное
  const v = await open([plov, 2], [salad, 1])
  await K('POST', `/receipts/${v.id}/send`)
  const full = await K('GET', '/receipts/' + v.id)
  const reason = boot.reasons.find((r) => r.kind === 'void').id
  await K('POST', `/receipts/${v.id}/items/${full.items.find((i) => i.productId === plov.id).id}/void`, { reasonId: reason })
  const served = await open([plov, 3])
  await K('POST', `/receipts/${served.id}/send`)
  // По программе 8,5 кг, 0,6 кг уже на столах → должно быть 7,9; насчитали 6,9
  const c1 = await P('POST', '/stock-counts', { note: 'вечер', items: [{ productId: rice.id, qty: 6900 }, { productId: meat.id, qty: 3650 }, { productId: cola.id, qty: 25000 }] })
  const d1 = await P('GET', '/stock-counts/' + c1.id)
  const row = (x) => d1.items.find((i) => i.productId === x.id)
  ok('expected takes served dishes into account', row(rice).expected === 7900 && row(rice).first === false, row(rice))
  ok('where the rice went', JSON.stringify(row(rice).flow) === JSON.stringify({ open: 600, sold: 1200, start: 0, voided: 400, supplied: 10000, writtenOff: 300 }) || (({ open, sold, start, voided, supplied, writtenOff }) => open === 600 && sold === 1200 && start === 0 && voided === 400 && supplied === 10000 && writtenOff === 300)(row(rice).flow), row(rice).flow)
  ok('shortage of 1 kg of rice = 5 portions of plov', row(rice).portions?.name.ru === 'Плов' && row(rice).portions.qty === 5, row(rice))
  ok('meat is as expected', row(meat).expected === 3650 && row(meat).flow.start === 5000 && row(meat).portions === null, row(meat))
  ok('sums: shortage 24000, surplus 7000', d1.total === 24000 && d1.surplus === 7000, d1)
  await pay(served)
  ok('after the served dish is paid the shelf matches the program', (await left(rice)).join() === '6900')
  const c2 = await P('POST', '/stock-counts', { items: [{ productId: rice.id, qty: 6900 }] })
  const d2 = await P('GET', '/stock-counts/' + c2.id)
  ok('second count right after: no difference', d2.total === 0 && d2.surplus === 0 && d2.items[0].expected === 6900 && d2.items[0].flow.supplied === 0, d2)
  ok('list of counts, newest first', (await P('GET', '/stock-counts')).list.map((c) => c.number).join() === '3,2,1')
  ok('count cannot be deleted', (await P('DELETE', '/stock-counts/' + c1.id)).s === 404)
  ok('same product twice in a count -> 400', (await P('POST', '/stock-counts', { items: [{ productId: rice.id, qty: 1 }, { productId: rice.id, qty: 2 }] })).s === 400)
  ok('waiter has no access to the stock', (await j('POST', '/stock-counts', { items: [{ productId: rice.id, qty: 1 }] }, waiter)).s === 403 && (await j('GET', '/stock', null, waiter)).s === 403)

  // ── Убрать техкарту ──
  await P('PUT', `/products/${plov.id}/recipe`, { yield: 1000, items: [] })
  ok('without the recipe it is an ordinary product again', (await menuPlov()).hasRecipe === false && (await stock(plov)).trackStock === false)
  ok('free ingredient can be deleted', (await P('DELETE', '/ingredients/' + oil.id)).ok === true && (await stock(oil)) === undefined)
} catch (err) {
  failed++
  console.error(err)
} finally {
  await core.stop()
  rmSync(tmp, { recursive: true, force: true })
}
console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exit(failed ? 1 : 0)
