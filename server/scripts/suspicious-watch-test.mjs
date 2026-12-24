// Быстро заметить подозрительное: все лазейки в отчёте, «счёт выдан давно», наличные на начало смены, «КОПИЯ».
// Своя временная база; запущенные серверы не нужны. Время сдвигаем прямо в базе, пока сервер остановлен.
// Запуск из папки server: node --import tsx scripts/suspicious-watch-test.mjs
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
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (cond ? '' : '  ' + (typeof extra === 'string' ? extra : JSON.stringify(extra).slice(0, 400))))
}
const tmp = mkdtempSync(join(tmpdir(), 'neopos-watch-'))
const screens = { kassaDir: join(tmp, 'kassa'), panelDir: join(tmp, 'panel') }
for (const dir of Object.values(screens)) mkdirSync(dir), writeFileSync(join(dir, 'index.html'), 'x')
const PORT = 4474
const opts = { dataDir: join(tmp, 'data'), secret: randomBytes(32).toString('hex'), port: PORT, ...screens }
const j = async (m, p, body, t) => {
  const r = await fetch(`http://127.0.0.1:${PORT}/api${p}`, {
    method: m,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(t ? { Authorization: 'Bearer ' + t } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const d = await r.json().catch(() => ({}))
  return Array.isArray(d) ? { s: r.status, list: d } : { s: r.status, ...d }
}
let core = await startCore(opts)
/** Останавливает сервер, меняет базу и запускает снова. */
const inDb = async (...queries) => {
  await core.stop()
  const db = new PGlite(join(opts.dataDir, 'db'))
  for (const q of queries) await db.exec(q)
  await db.close()
  core = await startCore(opts)
}
try {
  const setup = { venue: 'Watch Cafe', name: 'Owner', login: 'owner', password: randomBytes(9).toString('base64url'), pin: '4321', lang: 'ru' }
  const { deviceToken } = await j('POST', '/offline/setup', setup)
  const panel = (await j('POST', '/auth/login', { login: 'owner', password: setup.password })).token
  const roles = (await j('GET', '/roles', null, panel)).list
  const cashierRole = roles.find((r) => !r.panelAccess && r.permissions.includes('shift.open_close'))
  const waiterRole = roles.find((r) => !r.panelAccess && !r.permissions.length)
  await j('PATCH', '/roles/' + cashierRole.id, { name: cashierRole.name, panelAccess: false, terminalAccess: true, permissions: [...new Set([...cashierRole.permissions, 'receipt.transfer', 'shift.cash_movement', 'receipt.see_all'])] }, panel)
  await j('POST', '/staff', { name: 'Waiter', roleId: waiterRole.id, pin: '1111' }, panel)
  await j('POST', '/staff', { name: 'Cashier', roleId: cashierRole.id, pin: '3333' }, panel)
  await j('POST', '/products', { name: { uz: 'Osh', ru: 'Плов' }, price: 10000, cost: 5000 }, panel)
  const hall = await j('POST', '/halls', { name: 'Zal', servicePercent: 10 }, panel)
  await j('POST', '/tables/bulk', { hallId: hall.id, from: 1, to: 4 }, panel)
  const pin = async (p) => (await j('POST', '/pos/pin', { pin: p }, deviceToken)).token
  const [owner, cashier, waiter] = [await pin('4321'), await pin('3333'), await pin('1111')]
  const boot = await j('GET', '/pos/bootstrap', null, cashier)
  const m = Object.fromEntries(boot.paymentMethods.map((x) => [x.kind, x.id]))
  const product = boot.products[0].id
  const [t1, t2] = boot.halls[0].tables
  const settings = await j('GET', '/settings', null, panel)
  ok('defaults: 30 minutes, opening cash is compared', settings.billAlertMinutes === 30 && settings.openingCheck === true && boot.billAlertMinutes === 30)
  const day = new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10)
  const from = new Date(Date.now() - 2 * 86400_000).toISOString().slice(0, 10)
  const cases = async (kind) => (await j('GET', `/reports/suspicious?from=${from}&to=${day}`, null, panel)).cases.filter((c) => c.kind === kind)

  // ── Наличные на начало смены ──
  ok('first shift ever: nothing to compare with', (await j('POST', '/pos/shift/open', { openingCash: 50000, check: true }, cashier)).s === 200)

  const receipt = async (t, qty = 2, body = {}) => {
    const r = await j('POST', '/pos/receipts', body, t)
    return j('POST', `/pos/receipts/${r.id}/items`, { productId: product, qty: qty * 1000 }, t)
  }
  const P = (r, path, body, t = cashier) => j('POST', `/pos/receipts/${r.id}/${path}`, body, t)
  const total = async (r) => (await j('GET', '/pos/receipts/' + r.id, null, owner)).total
  const pay = async (r, kind = 'cash', extra = {}) => P(r, 'pay', { payments: [{ methodId: m[kind], amount: await total(r) }], ...extra })

  // ── Копия счёта ──
  const a = await receipt(waiter, 2, { tableId: t1.id })
  ok('first bill is not a copy', (await P(a, 'bill', undefined, waiter)).copy === false)
  ok('the same bill again is a copy', (await P(a, 'bill', undefined, waiter)).copy === true)
  await j('POST', `/pos/receipts/${a.id}/items`, { productId: product, qty: 1000 }, waiter)
  ok('something was added: a new bill, not a copy', (await P(a, 'bill', undefined, waiter)).copy === false)
  ok('one repeated bill in the report', (await cases('bill_again')).length === 1)

  // ── Копия чека ──
  const b = await receipt(cashier)
  ok('open receipt has no reprint', (await P(b, 'reprint')).error === 'receipt_not_closed')
  await pay(b, 'cash', { print: false })
  ok('waiter cannot reprint a foreign receipt', (await P(b, 'reprint', undefined, waiter)).s === 403)
  ok('not printed on payment: the first print is the original', (await P(b, 'reprint')).copy === false)
  ok('the next one is a copy', (await P(b, 'reprint')).copy === true)
  const b2 = await receipt(cashier)
  await pay(b2, 'cash', { print: true })
  ok('printed on payment: every reprint is a copy', (await P(b2, 'reprint')).copy === true)
  const b3 = await receipt(cashier)
  await pay(b3)
  ok('old kassa does not say: a copy', (await P(b3, 'reprint')).copy === true)
  const re = await cases('reprint')
  ok('copies are in the report, the original is not', re.length === 3 && re.every((c) => c.userName === 'Cashier'), re)

  // ── Долг ──
  const client = await j('POST', '/pos/customers', { name: 'Vali' }, cashier)
  await j('POST', `/pos/customers/${client.id}/operations`, { amount: 5000, methodId: m.cash }, cashier)
  const d = await receipt(cashier)
  await P(d, 'customer', { customerId: client.id })
  await pay(d, 'balance')
  const debt = await cases('debt')
  ok('debt: only the part above own money, with the client', debt.length === 1 && debt[0].amount === d.total - 5000 && debt[0].data.customer === 'Vali', debt)

  // ── «В зале» → «С собой» ──
  const s = await receipt(cashier, 2, { tableId: t2.id })
  const away = boot.saleTypes.find((x) => x.kind === 'takeaway')
  const moved = await P(s, 'sale-type', { saleTypeId: away.id })
  const down = await cases('service_down')
  ok('service removed by changing the sale type', s.serviceAmount > 0 ? down.length === 1 && down[0].amount === s.serviceAmount - moved.serviceAmount && down[0].data.serviceFrom > down[0].data.serviceTo : false, { s: s.serviceAmount, m: moved.serviceAmount, down })
  await pay(s)

  // ── Расход и изъятие ──
  const cat = (await j('GET', '/pos/finance-categories', null, cashier)).list.find((x) => x.kind === 'expense')
  await j('POST', '/pos/shift/cash', { type: 'expense', categoryId: cat.id, amount: 3000, note: 'taxi' }, cashier)
  await j('POST', '/pos/shift/cash', { type: 'collection', amount: 90_000_000 }, cashier)
  ok('expense is in the report', (await cases('cash_out')).some((c) => c.amount === 3000 && c.data.note === 'taxi'))
  ok('more taken than there was', (await cases('cash_over')).length === 1)
  const inc = (await j('GET', '/pos/finance-categories', null, owner)).list.find((x) => x.kind === 'income')
  await j('POST', '/pos/shift/cash', { type: 'income', categoryId: inc.id, amount: 90_000_000 }, owner)

  // ── Стёрто до кухни ──
  const quick = await receipt(waiter, 3)
  const slow = await receipt(waiter, 3)
  const gone = await receipt(waiter, 1)
  await j('PATCH', `/pos/receipts/${quick.id}/items/${quick.items[0].id}`, { qty: 0 }, waiter)
  ok('a slip of the finger is not suspicious', (await cases('unsent')).length === 0)
  ok('but it stays in the history', (await j('GET', `/pos/receipts/${quick.id}/history`, null, owner)).list.some((h) => h.action === 'item.remove'))

  // Прошло 40 минут: по счёту, по позициям.
  await inDb(
    `update audit_log set created_at = created_at - interval '40 minutes' where receipt_id = '${a.id}'`,
    `update receipt_items set created_at = created_at - interval '40 minutes' where receipt_id in ('${slow.id}', '${gone.id}')`,
  )
  await j('PATCH', `/pos/receipts/${slow.id}/items/${slow.items[0].id}`, { qty: 2000 }, waiter)
  await j('PATCH', `/pos/receipts/${slow.id}/items/${slow.items[0].id}`, { qty: 0 }, waiter)
  await j('DELETE', '/pos/receipts/' + gone.id, null, waiter)
  const un = await cases('unsent')
  ok('stood for 40 minutes and vanished: one case per item', un.length === 2 && un.map((c) => c.amount).sort((x, y) => x - y).join() === '10000,30000' && un.every((c) => c.data.minutes >= 40), un)

  // ── Счёт выдан давно ──
  const open = (await j('GET', '/pos/receipts', null, cashier)).receipts
  ok('kassa knows how long ago the bill was given', open.find((r) => r.id === a.id).billMinutes === 40 && open.find((r) => r.id === slow.id).billMinutes === null, open)
  const alerts = async () => (await j('GET', '/receipts/unpaid-bills', null, panel)).list
  ok('back office shows the alert', (await alerts()).length === 1 && (await alerts())[0].waiterName === 'Waiter' && (await alerts())[0].tableName === t1.name)
  ok('it is in the report on the waiter', (await cases('bill_late')).length === 1 && (await cases('bill_late'))[0].userName === 'Waiter')
  await P(a, 'bill', undefined, waiter)
  ok('printing the bill again does not reset the clock', (await alerts())[0]?.minutes === 40)
  ok('cashier has no access to the back office list', (await j('GET', '/receipts/unpaid-bills', null, cashier)).s === 403 || (await j('GET', '/receipts/unpaid-bills', null, cashier)).s === 401)
  await j('PATCH', '/settings', { ...settings, billAlertMinutes: 0 }, panel)
  ok('0 turns it off', (await alerts()).length === 0 && (await cases('bill_late')).length === 0)
  const { billAlertMinutes, openingCheck, ...oldPanel } = settings
  await j('PATCH', '/settings', { ...settings, billAlertMinutes: 45 }, panel)
  await j('PATCH', '/settings', oldPanel, panel)
  ok('own limit; old panel does not reset it', (await j('GET', '/settings', null, panel)).billAlertMinutes === 45 && (await alerts()).length === 0)
  await j('PATCH', '/settings', settings, panel)
  await pay(a)
  ok('paid: the alert is gone', (await alerts()).length === 0)
  // Чек открыли снова и дали счёт: отсчёт начинается заново.
  await P(a, 'reopen', { reason: 'test' }, owner)
  await P(a, 'bill', undefined, waiter)
  ok('reopened receipt starts the clock again', (await j('GET', '/pos/receipts', null, cashier)).receipts.find((r) => r.id === a.id).billMinutes === 0)
  await pay(a)

  // ── Следующая смена ──
  for (const r of (await j('GET', '/pos/receipts', null, owner)).receipts) await j('DELETE', '/pos/receipts/' + r.id, null, owner)
  const closed = await j('POST', '/pos/shift/close', { countedCash: 80000 }, owner)
  ok('shift closed', closed.s === 200, closed)
  const no = await j('POST', '/pos/shift/open', { openingCash: 60000, check: true }, cashier)
  ok('another sum: kassa asks why and does not say how much was left', no.error === 'opening_differs' && !JSON.stringify(no).includes('80000'), no)
  ok('with a reason the shift opens', (await j('POST', '/pos/shift/open', { openingCash: 60000, check: true, reason: 'given to the owner' }, cashier)).s === 200)
  const od = await cases('open_diff')
  ok('owner sees the difference and the reason', od.length === 1 && od[0].amount === -20000 && od[0].data.previousCash === 80000 && od[0].data.reason === 'given to the owner' && od[0].weight === 5, od)
  await j('POST', '/pos/shift/close', { countedCash: 60000 }, owner)
  ok('the same sum opens without questions', (await j('POST', '/pos/shift/open', { openingCash: 60000, check: true }, cashier)).s === 200 && (await cases('open_diff')).length === 1)
  await j('POST', '/pos/shift/close', { countedCash: 60000 }, owner)
  ok('old kassa is not blocked, but it is noted', (await j('POST', '/pos/shift/open', { openingCash: 1000 }, cashier)).s === 200 && (await cases('open_diff')).length === 2)
  await j('POST', '/pos/shift/close', { countedCash: 1000 }, owner)
  await j('PATCH', '/settings', { ...settings, openingCheck: false }, panel)
  ok('turned off: no question, no case', (await j('POST', '/pos/shift/open', { openingCash: 0, check: true }, cashier)).s === 200 && (await cases('open_diff')).length === 2)
} finally {
  await core.stop().catch(() => {})
  rmSync(tmp, { recursive: true, force: true })
}
console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exit(failed ? 1 : 0)
