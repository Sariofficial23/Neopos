// Защита от воровства: права на оплату и долг, ПИН-код администратора с причиной, лимит скидки,
// закрытие смены вслепую и сверка карты. Своя временная база; запущенные серверы не нужны.
// Запуск из папки server: node --import tsx scripts/theft-protection-test.mjs
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.NODE_ENV = 'test'
const { startCore } = await import('../src/offline/core.ts')
let failed = 0
const ok = (name, cond, extra = '') => {
  if (!cond) failed++
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (cond ? '' : '  ' + (typeof extra === 'string' ? extra : JSON.stringify(extra).slice(0, 300))))
}
const tmp = mkdtempSync(join(tmpdir(), 'neopos-theft-'))
const screens = { kassaDir: join(tmp, 'kassa'), panelDir: join(tmp, 'panel') }
for (const dir of Object.values(screens)) mkdirSync(dir), writeFileSync(join(dir, 'index.html'), 'x')
const PORT = 4473
const j = async (m, p, body, t) => {
  const r = await fetch(`http://127.0.0.1:${PORT}/api${p}`, {
    method: m,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(t ? { Authorization: 'Bearer ' + t } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const d = await r.json().catch(() => ({}))
  return Array.isArray(d) ? { s: r.status, list: d } : { s: r.status, ...d }
}
const core = await startCore({ dataDir: join(tmp, 'data'), secret: randomBytes(32).toString('hex'), port: PORT, ...screens })
try {
  const setup = { venue: 'Theft Cafe', name: 'Owner', login: 'owner', password: randomBytes(9).toString('base64url'), pin: '4321', lang: 'ru' }
  const { deviceToken } = await j('POST', '/offline/setup', setup)
  const panel = (await j('POST', '/auth/login', { login: 'owner', password: setup.password })).token
  const roles = (await j('GET', '/roles', null, panel)).list
  const adminRole = roles.find((r) => !r.isOwner && r.panelAccess)
  const cashierRole = roles.find((r) => !r.panelAccess && r.permissions.includes('shift.open_close'))
  const waiterRole = roles.find((r) => !r.panelAccess && !r.permissions.length)
  ok('defaults: cashier may take payment, waiter may not', cashierRole.permissions.includes('receipt.pay') && cashierRole.permissions.includes('receipt.debt') && cashierRole.maxDiscount === 20 && adminRole.maxDiscount === 100)
  // Кассиру даём все опасные права: проверяем, что даже с ними нужен администратор.
  const full = [...cashierRole.permissions, 'receipt.discount', 'receipt.void_sent_item', 'receipt.comp', 'receipt.refund', 'receipt.reopen', 'receipt.change_price', 'shift.cash_movement']
  const roleBody = (r, patch) => ({ name: r.name, panelAccess: r.panelAccess, terminalAccess: r.terminalAccess, permissions: r.permissions, ...patch })
  ok('limit is saved', (await j('PATCH', '/roles/' + cashierRole.id, roleBody(cashierRole, { permissions: full, maxDiscount: 10 }), panel)).maxDiscount === 10)
  ok('old panel does not reset the limit', (await j('PATCH', '/roles/' + cashierRole.id, roleBody(cashierRole, { permissions: full }), panel)).maxDiscount === 10)
  await j('POST', '/staff', { name: 'Waiter', roleId: waiterRole.id, pin: '1111' }, panel)
  await j('POST', '/staff', { name: 'Cashier', roleId: cashierRole.id, pin: '3333' }, panel)
  await j('POST', '/staff', { name: 'Admin', roleId: adminRole.id, pin: '2222' }, panel)
  await j('POST', '/products', { name: { uz: 'Osh', ru: 'Плов' }, price: 10000, cost: 5000 }, panel)
  const pin = async (p) => (await j('POST', '/pos/pin', { pin: p }, deviceToken)).token
  const [owner, admin, cashier, waiter] = [await pin('4321'), await pin('2222'), await pin('3333'), await pin('1111')]
  const boot = await j('GET', '/pos/bootstrap', null, cashier)
  const m = Object.fromEntries(boot.paymentMethods.map((x) => [x.kind, x.id]))
  const product = boot.products[0].id
  const reason = boot.reasons.find((r) => r.kind === 'void').id
  ok('blind closing is on for the cashier, off for owner and admin', boot.blindClose === true && (await j('GET', '/pos/bootstrap', null, owner)).blindClose === false && (await j('GET', '/pos/bootstrap', null, admin)).blindClose === false)
  await j('POST', '/pos/shift/open', { openingCash: 50000 }, cashier)

  const receipt = async (n = 10, t = cashier) => {
    const r = await j('POST', '/pos/receipts', {}, t)
    return j('POST', `/pos/receipts/${r.id}/items`, { productId: product, qty: n * 1000 }, t)
  }
  const P = (r, path, body, t = cashier) => j('POST', `/pos/receipts/${r.id}/${path}`, body, t)
  const payAll = async (r, kind = 'cash', t = cashier, extra = {}) => P(r, 'pay', { payments: [{ methodId: m[kind], amount: (await j('GET', '/pos/receipts/' + r.id, null, owner)).total }], ...extra }, t)

  // ── Оплата и долг ──
  const w = await receipt(2, waiter)
  ok('waiter cannot take payment', (await payAll(w, 'cash', waiter)).error === 'no_permission')
  ok('waiter cannot close unpaid', (await P(w, 'close-unpaid', {}, waiter)).s === 403)
  const client = await j('POST', '/pos/customers', { name: 'Client' }, waiter)
  await P(w, 'customer', { customerId: client.id }, waiter)
  ok('waiter cannot close to debt', (await payAll(w, 'balance', waiter)).s === 403)
  await j('PATCH', '/roles/' + cashierRole.id, roleBody(cashierRole, { permissions: full.filter((p) => p !== 'receipt.debt') }), panel)
  ok('no debt right -> cashier cannot close to debt', (await payAll(w, 'balance')).error === 'no_permission')
  await j('POST', `/pos/customers/${client.id}/operations`, { amount: 20000, methodId: m.card }, cashier)
  ok("client's own money on the account needs no right", (await payAll(w, 'balance')).s === 200)
  await j('PATCH', '/roles/' + cashierRole.id, roleBody(cashierRole, { permissions: full }), panel)
  const d = await receipt(1)
  await P(d, 'customer', { customerId: client.id })
  ok('with the right debt works', (await payAll(d, 'balance')).s === 200)

  // ── Возврат и повторное открытие ──
  const a = await receipt(3)
  await payAll(a)
  ok('refund asks for an admin PIN', (await P(a, 'refund')).error === 'approval_required')
  ok('PIN without a reason', (await P(a, 'refund', { approvePin: '2222' })).error === 'reason_required')
  ok('own PIN does not approve', (await P(a, 'refund', { approvePin: '3333', reason: 'test' })).error === 'approver_no_rights')
  const wrong = await P(a, 'refund', { approvePin: '9999', reason: 'test' })
  ok('wrong PIN keeps the session (403)', wrong.s === 403 && wrong.error === 'bad_approve_pin', wrong)
  ok('receipt is still closed', (await j('GET', '/pos/receipts/' + a.id, null, cashier)).status === 'closed')
  const back = await P(a, 'refund', { approvePin: '2222', reason: 'Гость вернул' })
  ok('refund with PIN and reason', back.status === 'refunded', back)
  const last = (await j('GET', `/pos/receipts/${a.id}/history`, null, cashier)).list.at(-1)
  ok('journal keeps the reason and who allowed', last.data.reason === 'Гость вернул' && last.data.approvedBy === 'Admin', last)
  const b = await receipt(3)
  await payAll(b)
  ok('admin reopens himself, but with a reason', (await P(b, 'reopen', null, admin)).error === 'reason_required' && (await P(b, 'reopen', { reason: 'Не тот способ' }, admin)).status === 'open')
  ok('void after reopening needs an admin', (await P(b, `items/${b.items[0].id}/void`, { reasonId: reason })).error === 'approval_required')
  await payAll(b)

  // ── Удаление и угощение после счёта, в том числе после разделения и объединения ──
  const c = await receipt(4)
  await P(c, 'send')
  await j('POST', `/pos/receipts/${c.id}/items`, { productId: product, qty: 1000 }, cashier)
  let cur = await P(c, 'send')
  ok('void before the bill: no PIN', (await P(c, `items/${cur.receipt.items[1].id}/void`, { reasonId: reason })).s === 200)
  await P(c, 'bill')
  const line = cur.receipt.items[0].id
  ok('void after the bill: PIN', (await P(c, `items/${line}/void`, { reasonId: reason })).error === 'approval_required')
  ok('comp after the bill: PIN', (await P(c, `items/${line}/comp`, { comp: true })).error === 'approval_required')
  const sp = await P(c, 'split', { items: [{ itemId: line, qty: 2000 }] })
  ok('split does not help: both parts remember the bill', (await P(sp.created, `items/${sp.created.items[0].id}/void`, { reasonId: reason })).error === 'approval_required' && (await P(c, `items/${line}/void`, { reasonId: reason })).error === 'approval_required')
  const e = await receipt(1)
  const merged = await P(e, 'merge', { fromId: sp.created.id })
  ok('merge does not help either', (await P(e, `items/${merged.items.find((i) => i.sent).id}/void`, { reasonId: reason })).error === 'approval_required')
  const vo = await P(c, `items/${line}/void`, { reasonId: reason, approvePin: '4321' })
  ok('owner PIN approves the void', vo.s === 200 && vo.items.find((i) => i.id === line).voided)
  await payAll(e)

  // ── Лимит скидки (10 %) ──
  const g = await receipt(10)
  const disc = (kind, value, extra) => P(g, 'discount', { kind, value, ...extra })
  ok('10 % is within the limit', (await disc('percent', 10)).discountAmount === 10000)
  ok('11 % needs a PIN', (await disc('percent', 11)).error === 'approval_required')
  ok('refused discount is not applied', (await j('GET', '/pos/receipts/' + g.id, null, cashier)).discountValue === 10)
  const it = `items/${g.items[0].id}`
  ok('discount cannot be stacked item by item', (await P(g, `${it}/discount`, { kind: 'percent', value: 10 })).error === 'approval_required')
  ok('price cut counts as a discount', (await P(g, `${it}/price`, { price: 8000 })).error === 'approval_required' && (await P(g, `${it}/price`, { price: 9500 })).s === 200)
  ok('price cuts in small steps are caught', (await P(g, `${it}/price`, { price: 8900 })).error === 'approval_required')
  await P(g, `${it}/price`, { price: 10000 })
  ok('30 % with PIN and reason', (await disc('percent', 30, { approvePin: '2222', reason: 'Постоянный гость' })).discountAmount === 30000)
  ok('close unpaid = 100 %', (await P(g, 'close-unpaid')).error === 'approval_required')
  ok('10 000 as an amount is within the limit', (await disc('amount', 10000)).s === 200)
  await j('PATCH', `/pos/receipts/${g.id}/items/${g.items[0].id}`, { qty: 1000 }, cashier)
  ok('amount discount on a shrunk receipt is caught at payment', (await P(g, 'pay', { payments: [{ methodId: m.cash, amount: 10000 }] })).error === 'approval_required')
  await disc('none')
  await payAll(g)
  const h = await receipt(10)
  await P(h, `items/${h.items[0].id}/discount`, { kind: 'amount', value: 10000 })
  const small = await j('PATCH', `/pos/receipts/${h.id}/items/${h.items[0].id}`, { qty: 1000 }, cashier)
  ok('item discount shrinks with the quantity', small.total === 9000, small)
  await payAll(h, 'card')

  // ── Подбор ПИН-кода ──
  const z = await receipt(1)
  await payAll(z)
  let codes = []
  for (let i = 0; i < 6; i++) codes.push((await P(z, 'refund', { approvePin: '900' + i, reason: 'test' })).error)
  ok('guessing is stopped, login of the cashier still works', codes.at(-1) === 'too_many_attempts' && !!(await pin('3333')), codes)

  // ── Выключатель ──
  const set = await j('GET', '/settings', null, panel)
  await j('PATCH', '/settings', { ...set, managerPin: false }, panel)
  ok('PIN can be turned off, the reason stays', (await P(z, 'refund')).error === 'reason_required' && (await P(z, 'refund', { reason: 'test' })).status === 'refunded')

  // ── Закрытие смены вслепую ──
  const sh = await j('GET', '/pos/shift', null, cashier)
  ok('cashier sees no sums, only what to count', sh.summary === null && sh.closing.methods.length === 1 && !JSON.stringify(sh.closing).includes('expected'), sh)
  ok('cashier has no revenue report', (await j('GET', '/pos/report?shiftId=' + sh.shift.id, null, cashier)).s === 403 && (await j('GET', '/pos/report?shiftId=' + sh.shift.id, null, admin)).s === 200)
  const cat = (await j('GET', '/pos/finance-categories', null, cashier)).list.find((x) => x.kind === 'expense')
  const mv = await j('POST', '/pos/shift/cash', { type: 'collection', amount: 1000 }, cashier)
  ok('cash operation does not leak the sum', mv.s === 200 && mv.summary === null, { mv, cat })
  // Отказ «в кассе столько нет» выдал бы сумму подбором: вслепую операция проходит, но помечается.
  const big = await j('POST', '/pos/shift/cash', { type: 'collection', amount: 900_000_000 }, cashier)
  ok('the drawer cannot be guessed by refusals', big.s === 200 && big.summary === null, big)
  const income = (await j('GET', '/pos/finance-categories', null, owner)).list.find((x) => x.kind === 'income')
  await j('POST', '/pos/shift/cash', { type: 'income', categoryId: income.id, amount: 900_000_000 }, owner)
  ok('owner is still refused', (await j('POST', '/pos/shift/cash', { type: 'collection', amount: 900_000_000 }, owner)).error === 'not_enough_cash')
  const seen = (await j('GET', '/pos/shift', null, owner)).summary
  for (const r of (await j('GET', '/pos/receipts', null, owner)).receipts) {
    const x = await j('GET', '/pos/receipts/' + r.id, null, owner)
    if (x.items.some((i) => !i.voided)) await payAll(x, 'cash', owner)
    else await P(x, `items`, { productId: product, qty: 1000 }, owner).then(() => payAll(x, 'cash', owner))
  }
  const sum = (await j('GET', '/pos/shift', null, owner)).summary
  ok('owner sees sums', seen.expectedCash > 0 && sum.expectedCash >= seen.expectedCash)
  const cardSales = sum.byMethod.find((x) => x.kind === 'card').amount
  const cl = await j('POST', '/pos/shift/close', { countedCash: sum.expectedCash - 7000, counted: [{ methodId: m.card, amount: cardSales + 20000 - 3000 }] }, cashier)
  ok('closed; the answer has no sums', cl.s === 200 && cl.summary === null && !('expectedCash' in cl.shift), cl)
  const day = new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10)
  const from = new Date(Date.now() - 86400_000).toISOString().slice(0, 10)
  const row = (await j('GET', `/reports/shifts?from=${from}&to=${day}`, null, panel)).list[0]
  ok('owner sees the card mismatch; debt repaid by card is included', row.countedMethods[0].expected === cardSales + 20000 && row.countedMethods[0].counted === cardSales + 17000, row)
  const sus = await j('GET', `/reports/suspicious?from=${from}&to=${day}`, null, panel)
  const kinds = Object.fromEntries(['cash_diff', 'card_diff', 'void_after_bill', 'refund'].map((k) => [k, sus.cases.filter((x) => x.kind === k)]))
  ok('both mismatches are in the report', kinds.cash_diff[0]?.amount === -7000 && kinds.card_diff[0]?.amount === 3000, kinds)
  ok('approved actions stay in the report with the name', kinds.void_after_bill.length === 1 && kinds.void_after_bill[0].data.approvedBy === 'Owner')
} finally {
  await core.stop().catch(() => {})
  rmSync(tmp, { recursive: true, force: true })
}
console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exit(failed ? 1 : 0)
