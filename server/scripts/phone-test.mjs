// Телефоны официантов: подключение по коду, заказ одним запросом, печать через главную кассу.
// Запуск из папки server: node --import tsx scripts/phone-test.mjs
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const lanIp = Object.values(networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(i.address))?.address
if (!lanIp) {
  console.log('SKIP  компьютер не подключён к локальной сети — проверять нечем')
  process.exit(0)
}
let failed = 0
const ok = (name, cond, extra = '') => {
  if (!cond) failed++
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (cond || extra === '' ? '' : '  ' + JSON.stringify(extra)))
}
const PORT = 4474
const call = (origin) => async (m, p, body, t) => {
  const r = await fetch(origin + '/api' + p, {
    method: m,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(t ? { Authorization: 'Bearer ' + t } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const d = await r.json().catch(() => ({}))
  return Array.isArray(d) ? { s: r.status, list: d } : { s: r.status, ...d }
}
const main = call(`http://127.0.0.1:${PORT}`)
const lan = call(`http://${lanIp}:${PORT}`)
const tmp = mkdtempSync(join(tmpdir(), 'neopos-phone-'))
const secret = randomBytes(32).toString('hex')
let child
async function start() {
  let out = ''
  child = spawn(process.execPath, ['--import', 'tsx', 'src/offline/main.ts'], {
    cwd: resolve(dirname(fileURLToPath(import.meta.url)), '..'),
    env: { ...process.env, NODE_ENV: 'test', OFFLINE_DATA: join(tmp, 'data'), OFFLINE_LAN: '1', JWT_SECRET: secret, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  child.stdout.on('data', (d) => (out += d))
  for (let i = 0; i < 200 && !out.includes('READY') && child.exitCode === null; i++) await new Promise((r) => setTimeout(r, 200))
}
const stop = async () => {
  if (child.exitCode !== null || child.signalCode) return
  const gone = new Promise((r) => child.once('exit', r))
  child.kill()
  await gone
}

try {
  await start()
  const setup = { venue: 'Phone Cafe', name: 'Owner', login: 'owner', password: randomBytes(9).toString('base64url'), pin: '4321', lang: 'ru' }
  const { deviceToken: kassa } = await main('POST', '/offline/setup', setup)
  const panel = (await main('POST', '/auth/login', { login: 'owner', password: setup.password })).token
  const roles = (await main('GET', '/roles', null, panel)).list
  const waiterRole = roles.find((r) => !r.isOwner && !r.panelAccess && !r.permissions.includes('receipt.pay') && !r.permissions.includes('receipt.see_all'))
  await main('POST', '/staff', { name: 'Азиз', roleId: waiterRole.id, pin: '1111' }, panel)
  await main('POST', '/staff', { name: 'Камила', roleId: waiterRole.id, pin: '2222' }, panel)
  const deps = []
  for (const name of ['Мангал', 'Бар']) deps.push((await main('POST', '/departments', { name }, panel)).id)
  const prod = []
  for (const [ru, price, departmentId] of [['Шашлык', 22000, deps[0]], ['Кола', 16000, deps[1]], ['Хлеб', 3000, null]]) prod.push((await main('POST', '/products', { name: { uz: ru, ru }, price, departmentId }, panel)).id)
  const owner = (await main('POST', '/pos/pin', { pin: '4321' }, kassa)).token
  await main('POST', '/pos/shift/open', { openingCash: 0 }, owner)
  let boot = await main('GET', '/pos/bootstrap', null, owner)
  if (!boot.halls[0]?.tables?.length) {
    const hall = boot.halls[0] ?? (await main('POST', '/halls', { name: 'Зал' }, panel))
    for (const name of ['1', '2', '3']) await main('POST', '/tables', { hallId: hall.id, name, seats: 4 }, panel)
    boot = await main('GET', '/pos/bootstrap', null, owner)
  }
  const tables = boot.halls[0].tables
  ok('venue is ready: departments, products, tables', deps.every(Boolean) && prod.every(Boolean) && tables.length >= 3, { deps, prod, tables: tables.length })

  // ── Подключение ──
  ok('wrong code is refused', (await lan('POST', '/pos/phones/join', { code: 'nope' })).error === 'phone_code_old')
  const invite = await main('POST', '/pos/phones/invite', {}, owner)
  const a = await lan('POST', '/pos/phones/join', { code: invite.code })
  const b = await lan('POST', '/pos/phones/join', { code: invite.code })
  ok('two phones join with the code from the kassa', !!a.deviceToken && a.name === '1' && b.name === '2', { a: a.s, b: b.s })
  const aziz = (await lan('POST', '/pos/pin', { pin: '1111' }, a.deviceToken)).token
  const kamila = (await lan('POST', '/pos/pin', { pin: '2222' }, b.deviceToken)).token
  ok('waiter cannot invite phones', (await lan('POST', '/pos/phones/invite', {}, aziz)).s === 403)
  const phones = (await main('GET', '/pos/phones', null, owner)).list
  ok('kassa sees both phones, terminal lists stay clean', phones.length === 2 && phones.every((p) => p.online) && (await main('GET', '/terminals', null, panel)).terminals.length === 1 && (await main('GET', '/pos/terminals', null, kassa)).list.length === 1)

  // ── Печать доступна только главной кассе ──
  ok('print queue is closed for the network', (await lan('GET', '/print/next', null, a.deviceToken)).error === 'main_only')
  ok('print queue needs a device', (await main('GET', '/print/next')).s === 401)

  // ── Заказ ──
  const t0 = Date.now()
  const waiting = main('GET', '/print/next', null, kassa)
  await new Promise((r) => setTimeout(r, 1500))
  ok('kassa waits without busy polling', (await Promise.race([waiting, 'still'])) === 'still')
  const order = { id: randomUUID(), tableId: tables[0].id, guests: 2, items: [{ productId: prod[0], qty: 4000, comment: 'без лука' }, { productId: prod[0], qty: 1000 }, { productId: prod[1], qty: 1000 }] }
  const sentAt = Date.now()
  const res = await lan('POST', '/pos/phone/order', order, aziz)
  const next = await waiting
  ok(`order reaches the kassa at once (${Date.now() - sentAt} ms)`, next.jobs?.length === 1 && Date.now() - sentAt < 2000 && t0 > 0, next)
  ok('receipt: total, comment kept on its own line', res.receipt?.subtotal === 126000 && res.receipt.items.length === 3 && res.receipt.items.every((i) => i.sent) && res.receipt.items.filter((i) => i.comment === 'без лука').length === 1, res)
  const job = next.jobs[0]
  ok('one slip per department, venue data comes along', job.keys.length === 2 && deps.every((d) => job.keys.includes(d)) && next.venue.departments.length >= 2 && next.venue.venue === 'Phone Cafe', job.keys)
  ok('phone sees that printing has started', (await lan('GET', `/pos/phone/jobs/${order.id}`, null, aziz)).done === false)

  // ── Повтор после обрыва связи ──
  const again = await lan('POST', '/pos/phone/order', order, aziz)
  ok('same request twice makes one order', again.receipt?.id === res.receipt.id && again.receipt.items.length === 3 && again.receipt.subtotal === 126000)
  ok("someone else's order number is not shown", (await lan('POST', '/pos/phone/order', order, kamila)).s === 404)

  // ── Принтер не ответил ──
  await main('POST', `/print/${order.id}`, { parts: [{ key: deps[0], error: 'принтер не ответил' }, { key: deps[1], error: null }] }, kassa)
  const seen = await lan('GET', `/pos/phone/jobs/${order.id}`, null, aziz)
  ok('phone sees which department did not print', seen.done && seen.parts.find((p) => p.key === deps[0]).error === 'принтер не ответил' && seen.parts.find((p) => p.key === deps[1]).error === null, seen)
  await lan('POST', `/pos/phone/jobs/${order.id}/retry`, {}, aziz)
  const retry = (await main('GET', '/print/next', null, kassa)).jobs
  ok('retry prints only the failed department', retry.length === 1 && retry[0].keys.join() === deps[0], retry)
  await main('POST', `/print/${order.id}`, { parts: [{ key: deps[0], error: null }] }, kassa)
  const fine = await lan('GET', `/pos/phone/jobs/${order.id}`, null, aziz)
  ok('everything is printed after retry', fine.done && fine.parts.every((p) => p.error === null), fine)
  await lan('POST', `/pos/phone/jobs/${order.id}/retry`, {}, aziz)
  ok('retry does nothing when all is printed', (await lan('GET', `/pos/phone/jobs/${order.id}`, null, aziz)).done)

  // ── Права и отказы ──
  const free = async () => (await main('GET', '/pos/receipts', null, owner)).busyTables
  ok("another waiter cannot add to this table", (await lan('POST', '/pos/phone/order', { id: randomUUID(), tableId: tables[0].id, items: [{ productId: prod[1], qty: 1000 }] }, kamila)).error === 'table_taken')
  ok('empty order does not take a table', (await lan('POST', '/pos/phone/order', { id: randomUUID(), tableId: tables[1].id, items: [] }, kamila)).error === 'receipt_empty' && !(await free()).includes(tables[1].id))
  const bad = await lan('POST', '/pos/phone/order', { id: randomUUID(), tableId: tables[1].id, items: [{ productId: prod[1], qty: 1000 }, { productId: randomUUID(), qty: 1000 }] }, kamila)
  ok('unknown dish cancels the whole order', bad.error === 'bad_product' && !(await free()).includes(tables[1].id), bad)

  // ── Дозаказ и счёт ──
  const more = await lan('POST', '/pos/phone/order', { id: randomUUID(), receiptId: res.receipt.id, items: [{ productId: prod[2], qty: 2000 }] }, aziz)
  ok('second order goes to the same receipt', more.receipt?.number === res.receipt.number && more.receipt.items.length === 4 && more.job.itemIds.length === 1, more)
  const bill = { id: randomUUID(), receiptId: res.receipt.id }
  const billed = await lan('POST', '/pos/phone/bill', bill, aziz)
  const billJobs = (await main('GET', '/print/next', null, kassa)).jobs
  ok('bill is printed by the kassa', billed.receipt?.billPrinted && billJobs.some((j) => j.id === bill.id && j.keys.join() === 'bill' && !j.copy) && billJobs.some((j) => j.keys.join() === ''), billJobs?.map((j) => j.keys))
  for (const j of billJobs) await main('POST', `/print/${j.id}`, { parts: j.keys.map((key) => ({ key, error: null })) }, kassa)

  // ── Программу закрыли, не успев напечатать ──
  const late = { id: randomUUID(), tableId: tables[1].id, items: [{ productId: prod[0], qty: 1000 }] }
  await lan('POST', '/pos/phone/order', late, kamila)
  await stop()
  await start()
  ok('order waits for printing after a restart', (await lan('GET', `/pos/phone/jobs/${late.id}`, null, kamila)).waiting === true)
  const after = (await main('GET', '/print/next', null, kassa)).jobs
  ok('... and is printed when the kassa is back', after.length === 1 && after[0].id === late.id, after?.length)

  // ── Отключение ──
  ok('waiter cannot disconnect a phone', (await lan('DELETE', `/pos/phones/${phones[0].id}`, null, kamila)).s === 403)
  await main('DELETE', `/pos/phones/${phones[0].id}`, null, owner)
  ok('disconnected phone is not let in', (await lan('POST', '/pos/ping', {}, a.deviceToken)).s === 401 && (await lan('POST', '/pos/pin', { pin: '1111' }, a.deviceToken)).s === 401)
  ok('other terminals cannot be removed this way', (await main('DELETE', `/pos/phones/${JSON.parse(Buffer.from(kassa.split('.')[1], 'base64url')).did}`, null, owner)).s === 404)
} catch (e) {
  failed++
  console.log('FAIL', e)
} finally {
  await stop()
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}
console.log(failed ? `${failed} FAILED` : 'all passed')
process.exit(failed ? 1 : 0)
