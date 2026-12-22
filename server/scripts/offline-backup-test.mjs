// Копии базы офлайн-версии: создание, хранение 30 дней, восстановление на «новом компьютере» (другой секрет).
// Запуск из папки server: node --import tsx scripts/offline-backup-test.mjs
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.NODE_ENV = 'test'
const { startCore } = await import('../src/offline/core.ts')
const { setPinKey } = await import('../src/auth.ts')
let failed = 0
const ok = (name, cond, extra = '') => {
  if (!cond) failed++
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (cond || !extra ? '' : '  ' + extra))
}
const tmp = mkdtempSync(join(tmpdir(), 'neopos-backup-'))
const PORT = 4476
const j = async (m, p, body, t) => {
  const r = await fetch(`http://127.0.0.1:${PORT}/api${p}`, {
    method: m,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(t ? { Authorization: 'Bearer ' + t } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  return { s: r.status, ...(await r.json().catch(() => ({}))) }
}
const start = (dir, extra = {}) => startCore({ dataDir: join(tmp, dir), secret: randomBytes(32).toString('hex'), port: PORT, ...extra })
const A = join(tmp, 'копии')
const B = join(tmp, 'flash')

let core = await start('pc1')
try {
  ok('nothing to copy before setup', (await core.backup([A], 'aaaa')) === null)
  const setup = { venue: 'Кафе', name: 'Owner', login: 'owner', password: randomBytes(9).toString('hex'), pin: '4321', lang: 'ru' }
  const { deviceToken } = await j('POST', '/offline/setup', setup)
  const panel = (await j('POST', '/auth/login', { login: 'owner', password: setup.password })).token
  await j('POST', '/products', { name: { uz: 'Osh', ru: 'Плов' }, price: 1000 }, panel)
  const owner = (await j('POST', '/pos/pin', { pin: '4321' }, deviceToken)).token
  const boot = await j('GET', '/pos/bootstrap', null, owner)
  await j('POST', '/pos/shift/open', { openingCash: 0 }, owner)
  const sell = async () => {
    const r = await j('POST', '/pos/receipts', {}, owner)
    await j('POST', `/pos/receipts/${r.id}/items`, { productId: boot.products[0].id, qty: 1000 }, owner)
    return j('POST', `/pos/receipts/${r.id}/pay`, { payments: [{ methodId: boot.paymentMethods.find((m) => m.kind === 'cash').id, amount: 1000 }] }, owner)
  }
  await sell()

  // ── Копия ──
  mkdirSync(B)
  for (let d = 1; d <= 35; d++) writeFileSync(join(B, `NeoPos 2020-${d > 28 ? '02' : '01'}-${String(d > 28 ? d - 28 : d).padStart(2, '0')} aaaa.neopos`), 'x')
  writeFileSync(join(B, 'NeoPos 2020-01-01 bbbb.neopos'), 'other computer')
  writeFileSync(join(B, 'photo.jpg'), 'mine')
  writeFileSync(join(tmp, 'not-a-folder'), '')
  const t = Date.now()
  const [res, during] = await Promise.all([core.backup([A, B, join(tmp, 'not-a-folder', 'x')], 'aaaa'), sell()])
  console.log(`      (copy took ${Date.now() - t} ms, ${Math.round(statSync(join(A, readdirSync(A)[0])).size / 1024)} KB)`)
  ok('copy to both folders; a missing one is reported', res.map((r) => r.ok).join() === 'true,true,false' && !!res[2].error, JSON.stringify(res))
  ok('sale during copying works', during.s === 200)
  const left = readdirSync(B)
  ok('keeps 30 days, leaves other files alone', left.filter((n) => n.includes(' aaaa.')).length === 30 && left.includes('photo.jpg') && left.some((n) => n.includes('bbbb')) && !left.some((n) => n.endsWith('.part')))
  await core.backup([A], 'aaaa')
  ok('one file a day', readdirSync(A).length === 1)
  const file = join(A, readdirSync(A)[0])
  await core.stop()

  // ── Новый компьютер: другой секрет, пустая папка ──
  const tenantId = JSON.parse(Buffer.from(deviceToken.split('.')[1], 'base64url')).tid
  setPinKey(tenantId, 'forgotten') // тот же процесс: стираем ключ, который помнит прошлый запуск
  core = await start('pc2', { restoreFile: file })
  ok('restore on another computer', !core.restoreError && (await j('GET', '/offline/state')).setUp === true, core.restoreError)
  const token2 = await core.mainDeviceToken()
  const again = await j('POST', '/pos/pin', { pin: '4321' }, token2)
  ok('PIN works there', !!again.token, JSON.stringify(again))
  ok('old device token does not', (await j('POST', '/pos/pin', { pin: '4321' }, deviceToken)).s === 401)
  ok('back-office password works', !!(await j('POST', '/auth/login', { login: 'owner', password: setup.password })).token)
  ok('sales are in place', (await j('GET', '/pos/shift', null, again.token)).summary?.revenue === 2000)
  await core.stop()

  // ── Плохая копия: прежние данные не страдают ──
  const cut = join(tmp, 'cut.neopos')
  writeFileSync(cut, readFileSync(file).subarray(0, 50_000))
  core = await start('pc2', { restoreFile: cut })
  ok('damaged copy is refused, data is kept', core.restoreError === 'bad_backup' && (await j('GET', '/offline/state')).setUp === true)
  await core.stop()
  core = await start('pc2', { restoreFile: file })
  ok('restoring over data keeps the old database', !core.restoreError && readdirSync(join(tmp, 'pc2')).some((n) => n.startsWith('db-old-')) && !existsSync(join(tmp, 'pc2', 'db-restore')))
} finally {
  await core.stop().catch(() => {})
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
}
console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exit(failed ? 1 : 0)
