// Телефоны официантов через интернет: облако, несколько заведений и касс, печатает касса в программе для Windows.
// Своя временная база; запущенные серверы не нужны. Запуск из папки server: node --import tsx scripts/phone-cloud-test.mjs
import { randomBytes, randomUUID } from 'node:crypto'

process.env.NODE_ENV = 'test'
process.env.JWT_SECRET ??= randomBytes(32).toString('hex')
for (const k of ['DATABASE_URL', 'NEOPOS_EDITION', 'NEOPOS_LOCAL', 'TELEGRAM_BOT_TOKEN']) delete process.env[k]
let failed = 0
const ok = (name, cond, extra = '') => {
  if (!cond) failed++
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (cond || extra === '' ? '' : '  ' + JSON.stringify(extra)))
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const { openDb, schema } = await import('../src/db/index.ts')
const { buildApp } = await import('../src/app.ts')
const { createTenant } = await import('../src/tenant.ts')
const { eq } = await import('drizzle-orm')
const db = await openDb({ dir: 'memory://' })
const app = await buildApp(db)
await app.listen({ port: 0, host: '127.0.0.1' })
const ORIGIN = `http://127.0.0.1:${app.server.address().port}`
const j = async (m, p, body, t, signal) => {
  const r = await fetch(ORIGIN + '/api' + p, {
    method: m,
    headers: { Origin: 'https://kassa.example', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(t ? { Authorization: 'Bearer ' + t } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal,
  })
  const d = await r.json().catch(() => ({}))
  return Array.isArray(d) ? { s: r.status, list: d } : { s: r.status, ...d }
}
const didOf = (t) => JSON.parse(Buffer.from(t.split('.')[1], 'base64url')).did

async function venue(login) {
  const password = randomBytes(9).toString('base64url')
  const { tenant } = await createTenant(db, { venue: login, ownerName: 'Owner', login, password, lang: 'ru' })
  const panel = (await j('POST', '/auth/login', { login, password })).token
  const waiter = (await j('GET', '/roles', null, panel)).list.find((r) => !r.isOwner && !r.panelAccess && !r.permissions.includes('receipt.pay'))
  const admin = (await j('GET', '/roles', null, panel)).list.find((r) => !r.isOwner && r.panelAccess)
  await j('POST', '/staff', { name: 'Официант', roleId: waiter.id, pin: '1111' }, panel)
  await j('POST', '/staff', { name: 'Админ', roleId: admin.id, pin: '9999' }, panel)
  const dep = (await j('POST', '/departments', { name: 'Кухня' }, panel)).id
  const product = (await j('POST', '/products', { name: { uz: 'Osh', ru: 'Плов' }, price: 30000, departmentId: dep }, panel)).id
  const kassas = []
  for (const [name, pass] of [['Касса 1', '1234'], ['Касса 2', '5678']]) {
    await j('POST', '/terminals', { name, password: pass }, panel)
    kassas.push((await j('POST', '/pos/activate', { brand: login, password: pass })).deviceToken)
  }
  const cashier = (await j('POST', '/pos/pin', { pin: '9999' }, kassas[0])).token
  await j('POST', '/pos/shift/open', { openingCash: 0 }, cashier)
  let boot = await j('GET', '/pos/bootstrap', null, cashier)
  if (!boot.halls[0]?.tables?.length) {
    const hall = boot.halls[0] ?? (await j('POST', '/halls', { name: 'Зал' }, panel))
    for (const n of ['1', '2', '3']) await j('POST', '/tables', { hallId: hall.id, name: n, seats: 4 }, panel)
    boot = await j('GET', '/pos/bootstrap', null, cashier)
  }
  return { tenant, panel, dep, product, kassas, cashier, boot, tables: boot.halls[0].tables }
}

try {
  const a = await venue('alpha')
  const b = await venue('beta')
  ok('two venues are ready', a.kassas.every(Boolean) && b.kassas.every(Boolean) && a.tables.length >= 2 && !!a.product)
  ok('kassa is told that phones are available', a.boot.phones === true)

  const invite = await j('POST', '/pos/phones/invite', {}, a.cashier)
  ok('internet code is 8 digits', /^\d{8}$/.test(invite.code ?? ''))
  const phone = await j('POST', '/pos/phones/join', { code: invite.code })
  const waiter = (await j('POST', '/pos/pin', { pin: '1111' }, phone.deviceToken)).token
  ok('phone joins and the waiter signs in', !!waiter)
  ok('phone belongs to its own venue only', (await j('GET', '/pos/phones', null, a.cashier)).list.length === 1 && (await j('GET', '/pos/phones', null, b.cashier)).list.length === 0)
  ok('another venue cannot disconnect it', (await j('DELETE', `/pos/phones/${didOf(phone.deviceToken)}`, null, b.cashier)).s === 404)
  ok('phone is not listed among terminals', (await j('GET', '/terminals', null, a.panel)).terminals.every((t) => t.id !== didOf(phone.deviceToken)))

  ok('phone cannot take the print queue', (await j('GET', '/print/next', null, phone.deviceToken)).s === 403)
  ok('stranger cannot take the print queue', (await j('GET', '/print/next')).s === 401 && (await j('GET', '/print/next', null, waiter)).s === 401)

  // ── Меню изменили — номер настроек у этого заведения новый, у чужого прежний ──
  const revs = async () => [(await j('GET', '/pos/receipts', null, waiter)).rev, (await j('GET', '/pos/receipts', null, b.cashier)).rev]
  const before = await revs()
  ok('nothing changed: phone does not reload the menu', !!before[0] && before[0] === (await j('GET', '/pos/bootstrap', null, waiter)).rev && (await revs()).join() === before.join())
  const dish = (await j('POST', '/products', { name: { uz: 'Yangi', ru: 'Новое' }, price: 1000 }, a.panel)).id
  await wait(50)
  const after = await revs()
  const menu = await j('GET', '/pos/bootstrap', null, waiter)
  ok('new dish: phone sees the change and gets the dish', after[0] !== before[0] && menu.rev === after[0] && menu.products.some((p) => p.id === dish))
  ok('another venue is not touched', after[1] === before[1])
  await j('POST', '/pos/printers', { name: 'Oshxona', ip: '127.0.0.1', port: 9100, width: 80, departmentIds: [], receipts: false, active: false }, a.panel)
  await wait(50)
  ok('printer settings changed: everyone reloads them', (await revs())[0] !== after[0])

  // ── Две кассы и чужое заведение ждут одновременно: печатает только первая касса своего ──
  const stop = new AbortController()
  const first = j('GET', '/print/next', null, a.kassas[0])
  await wait(200)
  const second = j('GET', '/print/next', null, a.kassas[1], stop.signal).catch(() => 'closed')
  const alien = j('GET', '/print/next', null, b.kassas[0], stop.signal).catch(() => 'closed')
  await wait(200)
  const order = { id: randomUUID(), tableId: a.tables[0].id, guests: 2, items: [{ productId: a.product, qty: 2000 }] }
  const at = Date.now()
  const sent = await j('POST', '/pos/phone/order', order, waiter)
  const got = await first
  ok(`order reaches the kassa at once (${Date.now() - at} ms)`, got.jobs?.length === 1 && got.jobs[0].id === order.id && Date.now() - at < 2000, got)
  const quiet = await Promise.race([second, alien, wait(700).then(() => 'quiet')])
  ok('second kassa and another venue get nothing', quiet === 'quiet', quiet)
  ok('order is on the kassa', sent.receipt?.items.length === 1 && (await j('GET', '/pos/receipts', null, a.cashier)).busyTables.includes(a.tables[0].id))
  ok('another venue cannot answer for the job', (await j('POST', `/print/${order.id}`, { parts: [{ key: a.dep, error: 'чужой' }] }, b.kassas[0])).s === 200 && (await j('GET', `/pos/phone/jobs/${order.id}`, null, waiter)).done === false)
  await j('POST', `/print/${order.id}`, { parts: [{ key: a.dep, error: null }] }, a.kassas[0])
  const done = await j('GET', `/pos/phone/jobs/${order.id}`, null, waiter)
  ok('phone sees that it is printed', done.done && done.parts.every((p) => p.error === null), done)
  ok('same request twice makes one order', (await j('POST', '/pos/phone/order', order, waiter)).receipt?.items.length === 1)
  ok('another venue: foreign table is refused', (await j('POST', '/pos/phone/order', { id: randomUUID(), tableId: b.tables[0].id, items: [{ productId: a.product, qty: 1000 }] }, waiter)).s >= 400)
  stop.abort()
  await wait(200)

  // ── Касса закрылась, не дождавшись ответа: заказ не теряется ──
  const gone = new AbortController()
  const dropped = j('GET', '/print/next', null, a.kassas[0], gone.signal).catch(() => 'closed')
  await wait(200)
  gone.abort()
  await dropped
  await wait(200)
  const late = { id: randomUUID(), tableId: a.tables[1].id, items: [{ productId: a.product, qty: 1000 }] }
  await j('POST', '/pos/phone/order', late, waiter)
  await wait(200)
  ok('closed kassa does not swallow the order', (await j('GET', `/pos/phone/jobs/${late.id}`, null, waiter)).waiting === true)
  const back = await j('GET', '/print/next', null, a.kassas[0])
  ok('... it is printed when the kassa is back', back.jobs?.length === 1 && back.jobs[0].id === late.id, back)

  // ── Главный терминал локальной сети ведёт продажи сам ──
  await db.update(schema.terminals).set({ syncAt: new Date() }).where(eq(schema.terminals.id, didOf(a.kassas[0])))
  ok('local network mode: phones are refused honestly', (await j('POST', '/pos/phones/invite', {}, a.cashier)).error === 'phones_local_net' && (await j('POST', '/pos/phone/order', { ...order, id: randomUUID() }, waiter)).error === 'phones_local_net')
  await db.update(schema.terminals).set({ syncAt: null }).where(eq(schema.terminals.id, didOf(a.kassas[0])))

  // ── Отключение ──
  await j('DELETE', `/pos/phones/${didOf(phone.deviceToken)}`, null, a.cashier)
  ok('disconnected phone is not let in', (await j('POST', '/pos/pin', { pin: '1111' }, phone.deviceToken)).s === 401)
  for (let i = 0; i < 5; i++) await j('POST', '/pos/phones/join', { code: '00000000' })
  ok('guessing codes is stopped', (await j('POST', '/pos/phones/join', { code: '00000000' })).s === 429)
} catch (e) {
  failed++
  console.log('FAIL', e)
}
const closing = Date.now()
await app.close()
ok('server closes without waiting for kassas', Date.now() - closing < 5000)
console.log(failed ? `${failed} FAILED` : 'all passed')
process.exit(failed ? 1 : 0)
