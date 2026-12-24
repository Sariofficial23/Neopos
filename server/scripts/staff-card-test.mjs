// Вход по карте: привязка, вход, подтверждение картой, отключённый ПИН-код, потерянная карта.
// Своя временная база; запущенные серверы не нужны.
// Запуск из папки server: node --import tsx scripts/staff-card-test.mjs
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.NODE_ENV = 'test'
const { startCore } = await import('../src/offline/core.ts')
let failed = 0
const ok = (name, cond, extra = '') => {
  if (!cond) failed++
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (cond ? '' : '  ' + JSON.stringify(extra).slice(0, 400)))
}
const tmp = mkdtempSync(join(tmpdir(), 'neopos-card-'))
const screens = { kassaDir: join(tmp, 'kassa'), panelDir: join(tmp, 'panel') }
for (const dir of Object.values(screens)) mkdirSync(dir), writeFileSync(join(dir, 'index.html'), 'x')
const PORT = 4477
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
  const { deviceToken } = await j('POST', '/offline/setup', { venue: 'Cards', name: 'Owner', login: 'owner', password, pin: '4321', lang: 'ru' })
  const panel = (await j('POST', '/auth/login', { login: 'owner', password })).token
  const P = (m, p, b) => j(m, p, b, panel)
  const enter = (key) => j('POST', '/pos/pin', key, deviceToken)
  const roles = (await P('GET', '/roles')).list
  const adminRole = roles.find((r) => !r.isOwner && r.panelAccess)
  const cashierRole = roles.find((r) => !r.panelAccess && r.permissions.includes('shift.open_close'))
  await P('PATCH', '/roles/' + cashierRole.id, { name: cashierRole.name, panelAccess: false, terminalAccess: true, permissions: [...cashierRole.permissions, 'receipt.refund'] })
  const person = (name, roleId, pin, extra) => ({ name, roleId, pin, lang: 'ru', active: true, ...extra })

  ok('no cards yet: login screen does not mention them', (await j('GET', '/pos/device', null, deviceToken)).cards === false)
  const admin = await P('POST', '/staff', person('Admin', adminRole.id, '2222', { card: '0012345678' }))
  const cashier = await P('POST', '/staff', person('Cashier', cashierRole.id, '3333'))
  const row = async (x) => (await P('GET', '/staff')).list.find((s) => s.id === x.id)
  const list = await P('GET', '/staff')
  ok('list says who has a card, but never shows it', (await row(admin)).hasCard === true && (await row(cashier)).hasCard === false && !JSON.stringify(list).includes('12345678') && !/[0-9a-f]{64}/.test(JSON.stringify(list)))
  ok('login screen mentions cards', (await j('GET', '/pos/device', null, deviceToken)).cards === true)

  // ── Вход ──
  ok('login by card', !!(await enter({ card: '0012345678' })).token)
  ok('unknown card', (await enter({ card: '9999999999' })).error === 'bad_card')
  ok('letters: case does not matter', (await P('PATCH', '/staff/' + cashier.id, person('Cashier', cashierRole.id, null, { card: 'a1b2c3d4' }))).ok && !!(await enter({ card: 'A1B2C3D4' })).token)
  ok('garbage and both keys at once -> 400', (await enter({ card: '12 34' })).s === 400 && (await enter({ card: '0012345678', pin: '2222' })).s === 400 && (await enter({})).s === 400)
  ok('PIN is off for those with a card', (await enter({ pin: '2222' })).error === 'card_required' && (await enter({ pin: '3333' })).error === 'card_required')
  ok('no card -> PIN works', !!(await enter({ pin: '4321' })).token)
  ok('one card, one person', (await P('PATCH', '/staff/' + cashier.id, person('Cashier', cashierRole.id, null, { card: '0012345678' }))).error === 'card_taken')
  ok('saving without the field keeps the card', (await P('PATCH', '/staff/' + cashier.id, person('Cashier', cashierRole.id, null))).ok && (await row(cashier)).hasCard === true)

  // ── Подтверждение картой ──
  const K = (m, p, b, t) => j(m, '/pos' + p, b, t)
  const T = (await enter({ card: 'A1B2C3D4' })).token
  await P('POST', '/products', { name: { uz: 'Osh', ru: 'Плов' }, price: 10000 })
  await K('POST', '/shift/open', { openingCash: 0 }, T)
  const boot = await K('GET', '/bootstrap', null, T)
  const paid = async () => {
    const r = await K('POST', '/receipts', {}, T)
    await K('POST', `/receipts/${r.id}/items`, { productId: boot.products[0].id, qty: 1000 }, T)
    await K('POST', `/receipts/${r.id}/pay`, { payments: [{ methodId: boot.paymentMethods.find((m) => m.kind === 'cash').id, amount: 10000 }] }, T)
    return r
  }
  const r1 = await paid()
  const refund = (b) => K('POST', `/receipts/${r1.id}/refund`, { reason: 'вернули', ...b }, T)
  ok('stolen admin PIN does not approve', (await refund({ approvePin: '2222' })).error === 'card_required')
  ok('own card does not approve', (await refund({ approveCard: 'A1B2C3D4' })).error === 'approver_no_rights')
  const bad = await refund({ approveCard: '7777777777' })
  ok('unknown card keeps the session (403)', bad.s === 403 && bad.error === 'bad_card')
  ok('admin card approves', (await refund({ approveCard: '0012345678' })).status === 'refunded')
  ok('journal keeps who allowed', (await K('GET', `/receipts/${r1.id}/history`, null, T)).list.at(-1).data.approvedBy === 'Admin')

  // ── Выход из бренда ──
  ok('leaving the brand: PIN refused, cashier card refused, admin card accepted', (await j('POST', '/pos/disconnect', { pin: '2222' }, deviceToken)).error === 'card_required' && (await j('POST', '/pos/disconnect', { card: 'A1B2C3D4' }, deviceToken)).error === 'no_permission' && (await j('POST', '/pos/disconnect', { card: '0012345678' }, deviceToken)).ok === true)

  // ── Считыватель сломался: выключатель возвращает ПИН-коды ──
  const set = await P('GET', '/settings')
  ok('protection is on by default', set.cardOnly === true)
  await P('PATCH', '/settings', { ...set, cardOnly: false })
  ok('switched off: both PIN and card work', !!(await enter({ pin: '2222' })).token && !!(await enter({ card: '0012345678' })).token)
  await P('PATCH', '/settings', { ...set, cardOnly: true })

  // ── Потеряли карту ──
  await P('PATCH', '/staff/' + admin.id, person('Admin', adminRole.id, null, { card: null }))
  ok('unbound card does not work, PIN works again', (await enter({ card: '0012345678' })).error === 'bad_card' && !!(await enter({ pin: '2222' })).token)
  await P('PATCH', '/staff/' + cashier.id, { ...person('Cashier', cashierRole.id, null), active: false })
  ok('card of a disabled person does not work', (await enter({ card: 'A1B2C3D4' })).error === 'bad_card')
  await P('DELETE', '/staff/' + cashier.id)
  ok('deleted person frees the card', (await P('PATCH', '/staff/' + admin.id, person('Admin', adminRole.id, null, { card: 'A1B2C3D4' }))).ok === true)
  let last
  for (let i = 0; i < 12; i++) last = await enter({ card: '55555555' + (10 + i) })
  ok('guessing is limited', last.error === 'too_many_attempts', last)
} catch (err) {
  failed++
  console.error(err)
} finally {
  await core.stop()
  rmSync(tmp, { recursive: true, force: true })
}
console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exit(failed ? 1 : 0)
