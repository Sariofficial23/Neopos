// Лицензия офлайн-версии: подпись, чужой компьютер, срок, перевод часов, код сброса, утилита выдачи.
// Ключи создаются временные. Запуск из папки server: node --import tsx scripts/offline-license-test.mjs
import { spawnSync } from 'node:child_process'
import { createPrivateKey, generateKeyPairSync, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

process.env.NODE_ENV = 'test'
const { startCore } = await import('../src/offline/core.ts')
const F = await import('../src/offline/license-format.ts')

let failed = 0
const ok = (name, cond, extra = '') => {
  if (!cond) failed++
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (cond || !extra ? '' : '  ' + extra))
}
const DAY = 86_400_000
const HOUR = 3_600_000
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const tmp = mkdtempSync(join(tmpdir(), 'neopos-license-'))
const PORT = 4475
const j = async (m, p, body, t) => {
  const r = await fetch(`http://127.0.0.1:${PORT}/api${p}`, {
    method: m,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(t ? { Authorization: 'Bearer ' + t } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  return { s: r.status, ...(await r.json().catch(() => ({}))) }
}

// ── Утилита выдачи: свой временный файл публичного ключа, настоящий не трогаем ──
const keyTs = join(tmp, 'license-key.ts')
const pem = join(tmp, 'key.pem')
writeFileSync(keyTs, "export const LICENSE_PUBLIC_KEY = ''\n")
const tool = (args, pass = 'correct horse') => {
  const r = spawnSync(process.execPath, [join(root, 'tools/license/license.mjs'), ...args], { encoding: 'utf8', env: { ...process.env, NEOPOS_LICENSE_PASS: pass, NEOPOS_LICENSE_KEY_TS: keyTs } })
  return { code: r.status, out: r.stdout + r.stderr, last: r.stdout.trim().split(/\r?\n/).at(-1) }
}
const inRepo = join(root, 'tools/license/should-not-exist.pem')
ok('tool: private key inside the project is refused', tool(['keygen', '--key', inRepo]).code === 1 && !existsSync(inRepo))
ok('tool: keygen', tool(['keygen', '--key', pem]).code === 0 && readFileSync(pem, 'utf8').includes('ENCRYPTED PRIVATE KEY'))
ok('tool: second keygen is refused', tool(['keygen', '--key', join(tmp, 'other.pem')]).code === 1)
const publicKey = /'([^']+)'/.exec(readFileSync(keyTs, 'utf8'))[1]
const key = createPrivateKey({ key: readFileSync(pem), passphrase: 'correct horse' })
const stranger = generateKeyPairSync('ed25519').privateKey

const machine = F.machineCode('test-machine')
const iso = (ms) => new Date(ms).toISOString().slice(0, 10)
const T0 = Date.parse('2027-03-10T07:00:00Z')
let now = T0
let fingerprint = 'test-machine'
const lic = (o = {}, k = key) => F.issueLicense({ machine, org: 'Кафе Ромашка', until: iso(T0 + 30 * DAY), features: [], issuedAt: now, ...o }, k)
const reset = (o = {}, k = key) => F.issueReset({ machine, issuedAt: now, validUntil: now + 24 * HOUR, nonce: randomBytes(8).toString('hex'), ...o }, k)

ok('machine code: 4 groups, forgives O/0 and case', /^(\w{4}-){3}\w{4}$/.test(machine) && F.parseMachineCode(machine.toLowerCase().replace(/0/g, 'o').replace(/-/g, ' ')) === machine)
const typos = [...machine].flatMap((c, i) => (c === '-' ? [] : [machine.slice(0, i) + (c === '7' ? '8' : '7') + machine.slice(i + 1)])).filter((c) => F.parseMachineCode(c)).length
ok('machine code: almost every one-character typo is noticed', typos <= 2, String(typos))

const opts = { dataDir: join(tmp, 'data'), secret: randomBytes(32).toString('hex'), port: PORT, license: { publicKey, fingerprint: async () => fingerprint, now: () => now } }
let core = await startCore(opts)
const restart = async () => {
  await core.stop()
  core = await startCore(opts)
}
const activate = (code) => j('POST', '/offline/license', { code })
const status = async () => (await j('GET', '/offline/state')).license
try {
  // ── Активация ──
  const setup = { venue: 'Cafe', name: 'Owner', login: 'owner', password: 'first-password', pin: '4321', lang: 'ru' }
  ok('not activated: computer code is shown', (await j('GET', '/offline/license')).machine === machine && (await status()).status === 'none')
  ok('not activated: setup is refused', (await j('POST', '/offline/setup', setup)).error === 'license_none')
  ok('garbage code', (await activate('ABCD-EFGH')).error === 'license_bad_code')
  ok('signed by another key', (await activate(lic({}, stranger))).error === 'license_bad_code')
  const good = lic()
  const pos = 30
  ok('one changed character', (await activate(good.slice(0, pos) + (good[pos] === '7' ? '8' : '7') + good.slice(pos + 1))).error === 'license_bad_code')
  ok('another computer', (await activate(lic({ machine: F.machineCode('other') }))).error === 'license_other_computer')
  ok('already expired', (await activate(lic({ until: iso(T0 - 2 * DAY) }))).error === 'license_expired')
  ok('reset code is not a licence', (await activate(reset())).error === 'license_bad_code')
  const act = await activate(good.toLowerCase().replace(/-/g, ' '))
  ok('activation', act.status === 'ok' && act.org === 'Кафе Ромашка' && act.warn === false, JSON.stringify(act))

  // ── Работа ──
  const { deviceToken } = await j('POST', '/offline/setup', setup)
  const panel = (await j('POST', '/auth/login', { login: 'owner', password: 'first-password' })).token
  await j('POST', '/products', { name: { uz: 'Osh', ru: 'Плов' }, price: 1000 }, panel)
  const owner = (await j('POST', '/pos/pin', { pin: '4321' }, deviceToken)).token
  const boot = await j('GET', '/pos/bootstrap', null, owner)
  const cash = boot.paymentMethods.find((m) => m.kind === 'cash').id
  const item = { productId: boot.products[0].id, qty: 1000 }
  await j('POST', '/pos/shift/open', { openingCash: 0 }, owner)
  const receipt = await j('POST', '/pos/receipts', {}, owner)
  ok('licensed: sale works', (await j('POST', `/pos/receipts/${receipt.id}/items`, item, owner)).s === 200)

  // ── Срок: предупреждение, последний день, окончание ──
  now = T0 + 22 * DAY
  ok('9 days left: no warning', (await status()).warn === false, JSON.stringify(await status()))
  now = T0 + 24 * DAY
  const w = await status()
  ok('7 days left: warning', w.warn === true && w.daysLeft === 7, JSON.stringify(w))
  const end = Date.parse(iso(T0 + 30 * DAY) + 'T00:00:00+05:00') + DAY
  now = end - 1000
  ok('last day works until midnight in Tashkent', (await status()).status === 'ok')
  now = end + 1000
  ok('then it is expired', (await status()).status === 'expired')
  await restart()
  ok('expired: new receipt, new dish, reopening are refused', (await Promise.all([j('POST', '/pos/receipts', {}, owner), j('POST', `/pos/receipts/${receipt.id}/items`, item, owner), j('POST', `/pos/receipts/${receipt.id}/reopen`, {}, owner)])).every((r) => r.error === 'license_expired'))
  // Токены в тесте живут по настоящим часам, поэтому вход после перезапуска остаётся в силе.
  const paid = await j('POST', `/pos/receipts/${receipt.id}/pay`, { payments: [{ methodId: cash, amount: 1000 }] }, owner)
  ok('expired: started receipt can be paid', paid.s === 200, JSON.stringify(paid))
  ok('expired: shift can be closed', (await j('POST', '/pos/shift/close', { countedCash: 1000 }, owner)).s === 200)
  ok('expired: new shift is refused', (await j('POST', '/pos/shift/open', { openingCash: 0 }, owner)).error === 'license_expired')
  ok('expired: reports are open', (await j('GET', '/pos/shift', null, owner)).s === 200 && (await j('GET', '/auth/me', null, panel)).s === 200)

  // ── Часы назад ──
  now = T0 + 20 * DAY
  ok('clock moved back: blocked, also after restart', (await status()).status === 'clock' && (await restart(), (await status()).status === 'clock'))
  ok('clock moved back: nothing can be changed, viewing works', (await j('POST', '/products', { name: { uz: 'A', ru: 'A' }, price: 1 }, panel)).error === 'license_clock' && (await j('GET', '/auth/me', null, panel)).s === 200)
  ok('clock moved back: old code does not help', (await activate(good)).error === 'license_clock')
  now = end - 5 * HOUR
  ok('small shift back does not bring the licence back', (await status()).status === 'expired')

  // ── Продление ──
  now = end + DAY
  const renewed = lic({ until: iso(end + 400 * DAY) })
  ok('renewal', (await activate(renewed)).status === 'ok' && (await j('POST', '/pos/shift/open', { openingCash: 0 }, owner)).s === 200)
  ok('older code is refused after renewal', (await activate(good)).error === 'license_older')

  // ── Часы по ошибке ушли вперёд, потом их исправили ──
  const real = now + HOUR
  now = real + 100 * DAY
  await j('POST', '/pos/ping', null, deviceToken)
  now = real
  ok('clock was wrong in the future: blocked', (await status()).status === 'clock')
  ok('... and a fresh code from us unlocks it', (await activate(lic({ until: null }))).status === 'ok')
  ok('licence without an end date', (await j('GET', '/offline/license')).until === null)

  // ── Сброс пароля владельца ──
  const change = (code, password = 'second-password') => j('POST', '/offline/reset', { code, password })
  const canLogin = async (password) => (await j('POST', '/auth/login', { login: 'owner', password })).s === 200
  ok('reset: licence code is not accepted', (await change(renewed)).error === 'reset_bad_code')
  ok('reset: another computer', (await change(reset({ machine: F.machineCode('other') }))).error === 'license_other_computer')
  ok('reset: expired code', (await change(reset({ issuedAt: now - 2 * DAY, validUntil: now - DAY }))).error === 'reset_expired')
  const rc = reset()
  ok('reset: short password does not use up the code', (await change(rc, '123')).s === 400)
  const both = await Promise.all([change(rc), change(rc, 'third-password')])
  ok('reset: works exactly once', both.filter((r) => r.login === 'owner').length === 1 && both.some((r) => r.error === 'reset_used'), JSON.stringify(both))
  ok('reset: old password no longer works', !(await canLogin('first-password')) && ((await canLogin('second-password')) || (await canLogin('third-password'))))
  await restart()
  ok('reset: used code stays used after restart', (await change(rc)).error === 'reset_used')

  // ── Базу скопировали на другой компьютер ──
  fingerprint = 'stolen'
  await restart()
  ok('data copied to another computer: not licensed', (await status()).status === 'none')
  fingerprint = 'test-machine'

  // ── Коды из самой утилиты: настоящие часы, чистая база ──
  await core.stop()
  now = Date.now()
  core = await startCore({ ...opts, dataDir: join(tmp, 'data2') })
  const base = ['--key', pem, '--machine', machine]
  ok('tool: typo in the computer code is noticed', tool(['issue', '--key', pem, '--machine', machine.slice(0, -1) + (machine.at(-1) === '7' ? '8' : '7'), '--org', 'A', '--forever']).code === 1)
  ok('tool: wrong password', tool(['issue', ...base, '--org', 'A', '--forever'], 'wrong password').code === 1)
  ok('tool: impossible date', tool(['issue', ...base, '--org', 'A', '--until', '2031-02-30']).code === 1)
  const file = join(tmp, 'a.lic')
  const issued = tool(['issue', ...base, '--org', 'Кафе «Ромашка»', '--until', '2099-12-31', '--features', 'lan', '--out', file])
  const viaFile = await activate(readFileSync(file, 'utf8'))
  ok('tool: issued .lic file activates the program', issued.code === 0 && viaFile.status === 'ok' && viaFile.org === 'Кафе «Ромашка»' && viaFile.features.join() === 'lan', issued.out + JSON.stringify(viaFile))
  await j('POST', '/offline/setup', setup)
  const toolReset = tool(['reset', ...base])
  ok('tool: issued reset code works', (await change(toolReset.last)).login === 'owner', toolReset.out)
  ok('tool: journal is kept next to the key', readFileSync(join(tmp, 'neopos-issued.csv'), 'utf8').trim().split('\n').length === 2)
  console.log(`      (code length: ${issued.last.startsWith('Файл') ? readFileSync(file, 'utf8').trim().length : issued.last.length})`)

  // ── Настоящий отпечаток этого компьютера и программа без ключа ──
  await core.stop()
  core = await startCore({ ...opts, dataDir: join(tmp, 'data3'), license: { publicKey: '' } })
  const own = (await j('GET', '/offline/license')).machine
  ok('program built without a key cannot be activated', (await activate(good)).error === 'license_key_missing')
  ok('real computer code is readable', F.parseMachineCode(own) === own)
  const { machineFingerprint } = await import('../src/offline/machine.ts')
  ok('... and stable', F.machineCode(await machineFingerprint()) === own)
} finally {
  await core.stop().catch(() => {})
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
}
console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exitCode = failed ? 1 : 0
