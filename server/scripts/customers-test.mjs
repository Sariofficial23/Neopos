// Клиенты и долговые счета: чек «на баланс клиента», возврат денег, касса смены, отмена чека, права,
// перенос старой базы и обмен клиентами между главным терминалом и облаком.
// Своя временная база; запущенные серверы не нужны. Запуск из папки server: node --import tsx scripts/customers-test.mjs
import { randomBytes, randomUUID } from 'node:crypto'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.NODE_ENV = 'test'
process.env.JWT_SECRET ??= randomBytes(32).toString('hex')
delete process.env.DATABASE_URL
let failed = 0
const ok = (name, cond, extra = '') => {
  if (!cond) failed++
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (cond || !extra ? '' : '  ' + extra))
}
const client = (origin) => async (m, p, body, t) => {
  const r = await fetch(origin + '/api' + p, {
    method: m,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(t ? { Authorization: 'Bearer ' + t } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const d = await r.json().catch(() => ({}))
  return Array.isArray(d) ? { s: r.status, list: d } : { s: r.status, ...d }
}

const { openDb, schema } = await import('../src/db/index.ts')
const { buildApp } = await import('../src/app.ts')
const { createTenant } = await import('../src/tenant.ts')
const { eq } = await import('drizzle-orm')
const tmp = mkdtempSync(join(tmpdir(), 'neopos-customers-'))

// ── Старая база обновляется: клиенты на месте, способ «Баланс клиента» добавлен один раз ──
{
  const old = join(tmp, 'drizzle')
  cpSync('drizzle', old, { recursive: true })
  const file = join(old, 'meta/_journal.json')
  const journal = JSON.parse(readFileSync(file, 'utf8'))
  journal.entries = journal.entries.filter((e) => e.idx < 18)
  writeFileSync(file, JSON.stringify(journal))
  const dir = join(tmp, 'old')
  let db = await openDb({ dir, migrationsDir: old })
  // Напрямую: createTenant уже знает колонки, которых в старой базе ещё нет.
  const tenant = { id: randomUUID() }
  await db.execute(`insert into tenants (id, name) values ('${tenant.id}', 'Old')`)
  await db.execute(`insert into roles (tenant_id, name, panel_access, permissions) values ('${tenant.id}', 'Кассир', false, '["shift.open_close"]'), ('${tenant.id}', 'Официант', false, '[]'), ('${tenant.id}', 'Админ', true, '["receipt.refund"]')`)
  await db.execute(`insert into customers (tenant_id, name, phone) values ('${tenant.id}', 'Старый клиент', '+998901112233')`)
  await db.$client.close()
  db = await openDb({ dir })
  const methods = (await db.select().from(schema.paymentMethods)).filter((m) => m.kind === 'balance')
  ok('old base: balance method added once', methods.length === 1 && methods[0].active && methods[0].name.ru === 'Баланс клиента')
  ok('old base: its id is a valid UUID', /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/.test(methods[0]?.id))
  const roles = Object.fromEntries((await db.select().from(schema.roles)).map((r) => [r.name, r]))
  ok('old base: payment right goes to the cash desk only', roles['Кассир'].permissions.join() === 'shift.open_close,receipt.pay,receipt.debt' && roles['Админ'].permissions.includes('receipt.pay') && roles['Официант'].permissions.length === 0)
  ok('old base: discount limit 20 % without back office', roles['Кассир'].maxDiscount === 20 && roles['Админ'].maxDiscount === 100)
  ok('old base: customers are kept', (await db.select().from(schema.customers)).length === 1)
  await db.$client.close()
}

const db = await openDb({ dir: 'memory://' })
const app = await buildApp(db)
await app.listen({ port: 0, host: '127.0.0.1' })
const ORIGIN = `http://127.0.0.1:${app.server.address().port}`
const j = client(ORIGIN)
try {
  const password = randomBytes(9).toString('base64url')
  const { tenant } = await createTenant(db, { venue: 'Debt Cafe', ownerName: 'Owner', login: 'debt', password, lang: 'ru' })
  const other = await createTenant(db, { venue: 'Other', ownerName: 'Other', login: 'other', password, lang: 'ru' })
  const panel = (await j('POST', '/auth/login', { login: 'debt', password })).token
  const foreign = (await j('POST', '/auth/login', { login: 'other', password })).token
  const roles = (await j('GET', '/roles', null, panel)).list
  const waiterRole = roles.find((r) => !r.isOwner && r.permissions.length === 0)
  const cashierRole = roles.find((r) => !r.panelAccess && r.permissions.includes('shift.open_close'))
  const adminRole = roles.find((r) => !r.isOwner && r.panelAccess)
  for (const [name, roleId, pin] of [['Waiter', waiterRole.id, '1111'], ['Cashier', cashierRole.id, '2222'], ['Admin', adminRole.id, '3333']]) await j('POST', '/staff', { name, roleId, pin }, panel)
  const { deviceToken } = await j('POST', '/pos/activate', { login: 'debt', password, name: 'K1' })
  const [waiter, cashier, admin] = await Promise.all(['1111', '2222', '3333'].map(async (pin) => (await j('POST', '/pos/pin', { pin }, deviceToken)).token))
  const product = await j('POST', '/products', { name: { uz: 'Osh', ru: 'Плов' }, price: 40000 }, panel)
  const boot = await j('GET', '/pos/bootstrap', null, cashier)
  const m = Object.fromEntries(boot.paymentMethods.map((x) => [x.kind, x.id]))
  ok('new venue has the balance method', !!m.balance)
  await j('POST', '/pos/shift/open', { openingCash: 100000 }, cashier)

  // ── Профиль ──
  const ali = await j('POST', '/pos/customers', { name: 'Алишер Каримов', phone: '90 123-45-67' }, cashier)
  ok('customer created, phone normalised', ali.s === 200 && ali.phone === '+998901234567' && ali.balance === 0, JSON.stringify(ali))
  ok('same phone twice -> refused', (await j('POST', '/pos/customers', { name: 'X', phone: '+998 90 123 45 67' }, cashier)).error === 'customer_phone_taken')
  ok('no name -> 400', (await j('POST', '/pos/customers', { name: ' ' }, cashier)).s === 400)
  ok('no phone is allowed', (await j('POST', '/pos/customers', { name: 'Без номера' }, cashier)).s === 200)
  const upd = await j('PATCH', '/pos/customers/' + ali.id, { name: 'Алишер Каримов', phone: '901234567', note: 'Сосед' }, cashier)
  ok('profile edited, own phone is not "taken"', upd.s === 200 && upd.note === 'Сосед')
  const bal = async () => (await j('GET', '/pos/customers/' + ali.id, null, cashier)).balance

  // ── Чек в долг ──
  const receipt = async (qty = 1000) => {
    const r = await j('POST', '/pos/receipts', { saleTypeId: boot.saleTypes.find((s) => s.kind === 'takeaway').id }, cashier)
    return j('POST', `/pos/receipts/${r.id}/items`, { productId: product.id, qty }, cashier)
  }
  const pay = (id, list) => j('POST', `/pos/receipts/${id}/pay`, { payments: list.map(([k, amount]) => ({ methodId: m[k], amount })) }, cashier)
  const apply = (id, customerId, t = cashier) => j('POST', `/pos/receipts/${id}/customer`, { customerId }, t)
  const shift = async () => (await j('GET', '/pos/shift', null, admin)).summary

  const r1 = await receipt(2000)
  ok('debt without a customer -> refused', (await pay(r1.id, [['balance', 80000]])).error === 'customer_required')
  const applied = await apply(r1.id, ali.id)
  ok('customer is on the receipt', applied.customer?.name === 'Алишер Каримов' && applied.customer.balance === 0)
  ok('debt above the total -> refused', (await pay(r1.id, [['balance', 90000]])).error === 'overpaid_non_cash')
  const closed = await pay(r1.id, [['balance', 80000]])
  ok('receipt closed as debt', closed.s === 200 && closed.receipt.status === 'closed' && closed.receipt.customer.balance === -80000, JSON.stringify(closed).slice(0, 200))
  let s = await shift()
  ok('debt is revenue but not cash in the drawer', s.revenue === 80000 && s.expectedCash === 100000)

  const r2 = await receipt()
  await apply(r2.id, ali.id)
  await pay(r2.id, [['cash', 15000], ['balance', 25000]])
  ok('part cash, part debt', (await bal()) === -105000 && (await shift()).expectedCash === 115000)

  // ── Вернул деньги ──
  const op = (body, t = cashier) => j('POST', `/pos/customers/${ali.id}/operations`, body, t)
  ok('waiter cannot take the money', (await op({ amount: 1000, methodId: m.cash }, waiter)).s === 403)
  ok('balance cannot repay itself', (await op({ amount: 1000, methodId: m.balance })).error === 'bad_method')
  ok('zero / negative -> 400', (await op({ amount: 0, methodId: m.cash })).s === 400 && (await op({ amount: -5, methodId: m.cash })).s === 400)
  ok('returned 50 000 in cash', (await op({ amount: 50000, methodId: m.cash, note: 'частями' })).balance === -55000)
  s = await shift()
  ok('cash went to the drawer, revenue did not change', s.expectedCash === 165000 && s.revenue === 120000 && s.movements[0].type === 'debt' && s.movements[0].note.includes('Алишер'))
  ok('returned 20 000 by card', (await op({ amount: 20000, methodId: m.card })).balance === -35000 && (await shift()).expectedCash === 165000)

  // ── Повторное открытие и возврат чека ──
  const re = await j('POST', `/pos/receipts/${r2.id}/reopen`, { reason: 'test' }, admin)
  ok('reopened receipt gives the debt back', re.s === 200 && re.customer.id === ali.id && (await bal()) === -10000, JSON.stringify(re).slice(0, 150))
  await pay(r2.id, [['balance', 40000]])
  ok('closed again, counted once', (await bal()) === -50000)
  await j('POST', `/pos/receipts/${r2.id}/refund`, { reason: 'test' }, admin)
  ok('refund gives the debt back', (await bal()) === -10000)
  ok('overpaid money becomes a deposit', (await op({ amount: 30000, methodId: m.card })).balance === 20000)

  const p = await j('GET', '/pos/customers/' + ali.id, null, cashier)
  ok('profile totals and receipts', p.spent === 80000 && p.count === 1 && p.receipts.length === 1 && p.receipts[0].payments[0].kind === 'balance')
  ok('history: every step is there, sums to the balance', p.operations.length === 8 && p.operations.reduce((a, o) => a + o.amount, 0) === 20000, JSON.stringify(p.operations.map((o) => [o.kind, o.amount])))

  // ── Панель ──
  const pop = (body, t = panel) => j('POST', `/customers/${ali.id}/operations`, body, t)
  ok('panel: old debt written down', (await pop({ type: 'debt', amount: 70000, note: 'из тетради' })).balance === -50000)
  ok('panel: bank transfer does not touch the drawer', (await pop({ type: 'payment', amount: 10000, methodId: m.cash })).balance === -40000 && (await shift()).expectedCash === 150000 - 0 + 0, String((await shift()).expectedCash))
  ok('customer with a balance cannot be deleted', (await j('DELETE', '/customers/' + ali.id, null, panel)).error === 'customer_has_balance')
  ok('cashier session cannot use the panel', (await j('GET', '/customers', null, cashier)).s === 403)
  ok('another venue sees nothing', (await j('GET', '/customers', null, foreign)).list.length === 0 && (await j('GET', '/customers/' + ali.id, null, foreign)).s === 404)
  const r3 = await receipt()
  const stranger = await j('POST', '/customers', { name: 'Чужой' }, foreign)
  ok('customer of another venue cannot be applied', (await apply(r3.id, stranger.id)).s === 404)
  await pop({ type: 'payment', amount: 40000, methodId: m.card })
  ok('zero balance -> deleted', (await j('DELETE', '/customers/' + ali.id, null, panel)).s === 200 && !(await j('GET', '/pos/customers', null, cashier)).list.some((c) => c.id === ali.id))
  ok('deleted customer cannot be applied', (await apply(r3.id, ali.id)).s === 404)
  await j('POST', `/pos/receipts/${r3.id}/pay`, { payments: [{ methodId: m.cash, amount: 40000 }] }, cashier)

  // ── Способ оплаты ──
  const pm = (await j('GET', '/payment-methods', null, panel)).list.find((x) => x.kind === 'balance')
  ok('balance method cannot be deleted', (await j('DELETE', '/payment-methods/' + pm.id, null, panel)).s === 409)
  ok('second balance method cannot be created', (await j('POST', '/payment-methods', { name: { uz: 'x', ru: 'x' }, kind: 'balance' }, panel)).s === 400)
  ok('it cannot become another kind', (await j('PATCH', '/payment-methods/' + pm.id, { ...pm, kind: 'cash' }, panel)).s === 400)
  ok('it can be switched off and on', (await j('PATCH', '/payment-methods/' + pm.id, { ...pm, active: false }, panel)).active === false && (await j('PATCH', '/payment-methods/' + pm.id, pm, panel)).active === true)

  // ── Главный терминал ↔ облако ──
  const { pullFromCloud, pushToCloud } = await import('../src/routes/sync.ts')
  process.env.CLOUD_URL = ORIGIN
  process.env.SYNC_TOKEN = deviceToken
  const local = await openDb({ dir: 'memory://' })
  const vali = await j('POST', '/customers', { name: 'Вали', phone: '935554433' }, panel)
  await j('POST', `/customers/${vali.id}/operations`, { type: 'debt', amount: 90000 }, panel)
  await pullFromCloud(local)
  const { customerOf, addCustomerOperation } = await import('../src/routes/customers.ts')
  ok('sync: old debt reached the terminal', (await customerOf(local, tenant.id, vali.id)).balance === -90000)
  ok('sync: the terminal has the balance method', (await local.select().from(schema.paymentMethods)).some((x) => x.kind === 'balance'))
  const oldPull = await j('GET', '/sync/pull', null, deviceToken)
  ok('sync: a terminal before 0.4.0 does not get the balance method', oldPull.tables.paymentMethods.length > 0 && !oldPull.tables.paymentMethods.some((x) => x.kind === 'balance'))
  // Без связи: на терминале новый клиент, долг вернули, имя поправили.
  const auth = { tenantId: tenant.id, name: 'Cashier' }
  const [fresh] = await local.insert(schema.customers).values({ tenantId: tenant.id, name: 'Офлайн' }).returning()
  await addCustomerOperation(local, auth, { customerId: vali.id, kind: 'payment', amount: 30000 })
  await addCustomerOperation(local, auth, { customerId: fresh.id, kind: 'receipt', amount: -5000 })
  await local.update(schema.customers).set({ name: 'Вали Ака', updatedAt: new Date() }).where(eq(schema.customers.id, vali.id))
  await pushToCloud(local, tenant.id, null)
  await pushToCloud(local, tenant.id, null)
  const inCloud = (await j('GET', '/customers', null, panel)).list
  ok('sync: terminal changes reached the cloud, once', inCloud.find((c) => c.id === vali.id)?.balance === -60000 && inCloud.find((c) => c.id === fresh.id)?.balance === -5000)
  ok('sync: later edit wins', inCloud.find((c) => c.id === vali.id)?.name === 'Вали Ака')
  await j('PATCH', '/customers/' + vali.id, { name: 'Вали Панель', phone: '935554433' }, panel)
  await pushToCloud(local, tenant.id, null)
  ok('sync: an older copy does not overwrite a newer one', (await j('GET', '/customers/' + vali.id, null, panel)).name === 'Вали Панель')
  await pullFromCloud(local)
  ok('sync: panel edit reached the terminal', (await customerOf(local, tenant.id, vali.id)).name === 'Вали Панель' && (await customerOf(local, tenant.id, vali.id)).balance === -60000)
  const evil = await fetch(ORIGIN + '/api/sync/push', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + deviceToken }, body: JSON.stringify({ customers: [{ id: stranger.id, tenantId: other.tenant.id, name: 'hack' }] }) })
  ok('sync: customers of another venue -> 403', evil.status === 403)
  await local.$client.close()
} finally {
  await app.close()
  await db.$client.close()
  rmSync(tmp, { recursive: true, force: true })
}
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED')
process.exit(failed ? 1 : 0)
