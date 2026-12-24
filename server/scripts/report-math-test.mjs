// Отчёты против ручного расчёта: выручка, себестоимость, расходы, чистая прибыль — в бэк-офисе и на кассе.
// Своя временная база; запущенные серверы не нужны.
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'

process.env.NODE_ENV = 'test'
const { startCore } = await import('../src/offline/core.ts')
let failed = 0
const ok = (name, cond, extra = '') => {
  if (!cond) failed++
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (cond ? '' : '  ' + JSON.stringify(extra).slice(0, 500)))
}
const tmp = mkdtempSync(join(tmpdir(), 'neopos-t-'))
const screens = { kassaDir: join(tmp, 'kassa'), panelDir: join(tmp, 'panel') }
for (const dir of Object.values(screens)) mkdirSync(dir), writeFileSync(join(dir, 'index.html'), 'x')
const PORT = 4480
const j = async (m, p, body, t) => {
  const r = await fetch(`http://127.0.0.1:${PORT}/api${p}`, {
    method: m,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(t ? { Authorization: 'Bearer ' + t } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const d = await r.json().catch(() => ({}))
  return Array.isArray(d) ? { s: r.status, list: d } : { s: r.status, ...d }
}
const opts = { dataDir: join(tmp, 'data'), secret: randomBytes(32).toString('hex'), port: PORT, ...screens }
let core = await startCore(opts)
try {
  const password = randomBytes(9).toString('base64url')
  const { deviceToken } = await j('POST', '/offline/setup', { venue: 'Math', name: 'Owner', login: 'owner', password, pin: '4321', lang: 'ru' })
  const panel = (await j('POST', '/auth/login', { login: 'owner', password })).token
  const P = (m, p, b) => j(m, p, b, panel)
  const make = (ru, price, cost) => P('POST', '/products', { name: { uz: ru, ru }, price, cost })
  const [plov, cola, salad] = [await make('Плов', 45000, 20000), await make('Кола', 12000, 7000), await make('Салат', 15000, 0)]
  const hall = await P('POST', '/halls', { name: 'Зал', servicePercent: 10 })
  await P('POST', '/tables/bulk', { hallId: hall.id, from: 1, to: 2 })
  const { token } = await j('POST', '/pos/pin', { pin: '4321' }, deviceToken)
  const K = (m, p, b) => j(m, '/pos' + p, b, token)
  await K('POST', '/shift/open', { openingCash: 0 })
  const boot = await K('GET', '/bootstrap')
  const method = Object.fromEntries(boot.paymentMethods.map((x) => [x.kind, x.id]))
  const open = async (table, ...items) => {
    const r = await K('POST', '/receipts', table ? { tableId: table } : {})
    for (const [x, n] of items) await K('POST', `/receipts/${r.id}/items`, { productId: x.id, qty: n * 1000 })
    return K('GET', '/receipts/' + r.id)
  }
  const pay = async (r, kind = 'cash') => {
    const { total } = await K('GET', '/receipts/' + r.id)
    const res = await K('POST', `/receipts/${r.id}/pay`, { payments: [{ methodId: method[kind], amount: total }] })
    if (res.s !== 200) throw new Error('pay ' + JSON.stringify(res))
    return total
  }
  // А: стол, 2 плова + кола = 102 000 + 10% = 112 200; себестоимость 47 000
  const a = await open(boot.halls[0].tables[0].id, [plov, 2], [cola, 1])
  ok('A: table with service', (await pay(a)) === 112200)
  // Б: плов 45 000, кола — угощение; себестоимость 20 000 + 7 000
  const b = await open(null, [plov, 1], [cola, 1])
  await K('POST', `/receipts/${b.id}/items/${b.items.find((i) => i.productId === cola.id).id}/comp`, { comp: true })
  ok('B: treat is not paid for', (await pay(b)) === 45000)
  // В: плов со скидкой 10%, картой = 40 500; себестоимость 20 000
  const c = await open(null, [plov, 1])
  await K('POST', `/receipts/${c.id}/discount`, { kind: 'percent', value: 10 })
  ok('C: discount, by card', (await pay(c, 'card')) === 40500)
  // Г: возврат — нигде не считается
  const d = await open(null, [cola, 1])
  await pay(d)
  ok('D: refunded', (await K('POST', `/receipts/${d.id}/refund`, { reason: 'вернули' })).status === 'refunded')
  // Д: салат удалили после кухни, остался плов 45 000; себестоимость 20 000
  const e = await open(null, [plov, 1], [salad, 1])
  await K('POST', `/receipts/${e.id}/send`, {})
  const gone = await K('POST', `/receipts/${e.id}/items/${e.items.find((i) => i.productId === salad.id).id}/void`, { reasonId: boot.reasons.find((r) => r.kind === 'void')?.id ?? boot.reasons[0].id })
  ok('E: dish removed after the kitchen', gone.s === 200 && (await pay(e)) === 45000, gone)
  // Е: закрыт без оплаты: выручка 0, себестоимость 7 000
  const f = await open(null, [cola, 1])
  ok('F: closed without payment', (await K('POST', `/receipts/${f.id}/close-unpaid`, { reason: 'персонал' })).s === 200)

  const cats = (await K('GET', '/finance-categories')).list
  const cat = (kind, name) => cats.find((x) => x.kind === kind && x.name === name).id
  const cash = (type, amount, categoryId) => K('POST', '/shift/cash', { type, amount, ...(categoryId ? { categoryId } : {}) })
  await cash('income', 100000, cat('income', 'Размен'))
  await cash('expense', 30000, cat('expense', 'Такси'))
  await cash('expense', 5000, cat('expense', 'Хозтовары'))
  // Закупка продуктов уже в себестоимости: деньги из кассы ушли, а прибыль та же
  await cash('expense', 40000, cat('expense', 'Мясо'))
  await cash('collection', 50000)

  const want = { receipts: 5, revenue: 242700, cost: 121000, profit: 121700, net: 86700, service: 10200 }
  const same = (t) => Object.entries(want).every(([k, v]) => t[k] === v)
  const day = (n = 0) => new Date(Date.now() - 3600_000 - n * 86_400_000).toISOString().slice(0, 10) // UTC+5 минус 6 часов рабочего дня
  const get = (p, n = 0) => P('GET', `/reports/${p}?from=${day(n)}&to=${day(n)}`)
  const s = await get('summary')
  ok('back office: revenue, cost, expenses, net profit', same(s.totals), s.totals)
  ok('expenses, income and collection are apart', s.cash.expense === 75000 && s.cash.goods === 40000 && s.cash.income === 100000 && s.cash.collection === 50000, s.cash)
  ok('payments add up to revenue', s.byMethod.reduce((x, m) => x + m.amount, 0) === 242700)
  ok('by day, hour, waiter, sale type: the same revenue', ['byDay', 'byHour', 'byWaiter', 'bySaleType'].every((k) => s[k].reduce((x, r) => x + r.revenue, 0) === 242700))
  const pr = (await get('products')).rows
  ok('products report has the same cost', pr.reduce((x, r) => x + r.cost, 0) === 121000, pr)
  ok('kassa report by date is the same', same((await K('GET', `/report?from=${encodeURIComponent(new Date(Date.now() - 3600_000).toISOString())}&to=${encodeURIComponent(new Date(Date.now() + 1000).toISOString())}`)).totals))
  const shift = await K('GET', '/shift')
  ok('kassa report by shift is the same', same((await K('GET', '/report?shiftId=' + shift.shift.id)).totals))
  ok('cash in the drawer: 202 200 + 100 000 − 75 000 − 50 000', shift.summary.expectedCash === 177200, shift.summary.expectedCash)
  const food = cats.find((x) => x.name === 'Продукты')
  const setGoods = (goods) => P('PATCH', '/finance-categories/' + food.id, { kind: 'expense', name: food.name, sort: food.sort, goods })
  await setGoods(false)
  ok('switch off: purchases are subtracted again', (await get('summary')).totals.net === 46700)
  await setGoods(undefined)
  ok('rename without the switch does not change it', (await get('summary')).totals.net === 46700)
  await setGoods(true)
  ok('switch on: not subtracted', (await get('summary')).totals.net === 86700)
  ok('yesterday is empty', (await get('summary', 1)).totals.revenue === 0)

  // Чек А закрыли за минуту до начала рабочего дня, чек Б — через минуту после
  await core.stop()
  const db = new PGlite(join(opts.dataDir, 'db'))
  const start = new Date(day() + 'T06:00:00+05:00').getTime()
  await db.query('update receipts set closed_at = $1 where id = $2', [new Date(start - 60_000), a.id])
  await db.query('update receipts set closed_at = $1 where id = $2', [new Date(start + 60_000), b.id])
  await db.close()
  core = await startCore(opts)
  const [today, yesterday] = [await get('summary'), await get('summary', 1)]
  ok('05:59 belongs to yesterday, 06:01 to today', yesterday.totals.revenue === 112200 && today.totals.revenue === 130500, [today.totals, yesterday.totals])
  ok('byDay uses the same border', yesterday.byDay.length === 1 && yesterday.byDay[0].day === day(1))
} finally {
  await core.stop()
  rmSync(tmp, { recursive: true, force: true })
}
console.log(failed ? `${failed} FAILED` : 'all passed')
process.exit(failed ? 1 : 0)
