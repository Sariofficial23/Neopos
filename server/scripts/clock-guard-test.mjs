// Перевод часов: назад, вперёд, после перерыва; подтверждение ПИН-кодом, журнал, второй запуск.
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
const PORT = 4481
const j = async (m, p, body, t) => {
  const r = await fetch(`http://127.0.0.1:${PORT}/api${p}`, {
    method: m,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(t ? { Authorization: 'Bearer ' + t } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const d = await r.json().catch(() => ({}))
  return Array.isArray(d) ? { s: r.status, list: d } : { s: r.status, ...d }
}
/** На сколько перевели часы Windows и сколько компьютер «проспал» */
let shift = 0
let slept = 0
const HOUR = 3600_000
const DAY = 24 * HOUR
const opts = { dataDir: join(tmp, 'data'), secret: randomBytes(32).toString('hex'), port: PORT, ...screens,
  clock: { wall: () => Date.now() + shift, up: () => performance.now() + slept } }
let core = await startCore(opts)
const clock = () => j('GET', '/offline/clock')
const kind = async () => (await clock()).issue?.kind ?? null
const confirm = (pin) => j('POST', '/offline/clock/confirm', { pin })
const restart = async (between = () => {}) => {
  await core.stop()
  await between()
  core = await startCore(opts)
}
try {
  shift = -400 * DAY
  ok('before the first setup any clock is accepted', (await kind()) === null)
  shift = 0
  const password = randomBytes(9).toString('base64url')
  const { deviceToken } = await j('POST', '/offline/setup', { venue: 'Clock', name: 'Owner', login: 'owner', password, pin: '4321', lang: 'ru' })
  await clock()
  const panel = (await j('POST', '/auth/login', { login: 'owner', password })).token
  const roles = (await j('GET', '/roles', null, panel)).list
  await j('POST', '/staff', { name: 'Waiter', roleId: roles.find((r) => !r.panelAccess && !r.permissions.length).id, pin: '1111' }, panel)
  await j('POST', '/staff', { name: 'Cashier', roleId: roles.find((r) => !r.panelAccess && r.permissions.includes('shift.open_close')).id, pin: '3333' }, panel)
  const { token } = await j('POST', '/pos/pin', { pin: '4321' }, deviceToken)
  const boot = () => j('GET', '/pos/bootstrap', null, token)
  const history = async () => (await j('GET', `/reports/history?from=2020-01-01&to=2020-01-02`, null, panel)).s
  ok('normal clock: everything works', (await kind()) === null && (await boot()).s === 200)

  shift = -5 * 60_000
  ok('5 minutes is a normal correction', (await boot()).s === 200)
  shift = 0

  // ── Назад во время работы ──
  shift = -DAY
  const refused = await boot()
  ok('clock moved back: kassa stops at once', refused.s === 409 && refused.error === 'clock_wrong', refused)
  ok('back office and login stop too', (await history()) === 409 && (await j('POST', '/pos/pin', { pin: '4321' }, deviceToken)).error === 'clock_wrong' && (await j('POST', '/pos/shift/open', { openingCash: 0 }, token)).error === 'clock_wrong')
  const c = await clock()
  ok('screen is told what the time should be', c.issue.kind === 'back' && Math.abs(Date.parse(c.issue.expected) - Date.now()) < 5000 && Math.abs(Date.parse(c.now) - Date.now() + DAY) < 5000, c)
  ok('the program can still be found and is alive', (await j('GET', '/offline/state')).s === 200 && (await j('GET', '/health')).s === 200)
  ok('wrong PIN', (await confirm('9999')).error === 'bad_pin')
  ok('waiter and cashier cannot confirm a clock moved back', (await confirm('1111')).error === 'clock_no_rights' && (await confirm('3333')).error === 'clock_no_rights')
  await restart()
  ok('restarting does not help', (await kind()) === 'back' && (await boot()).s === 409)
  shift = 0
  ok('real time is back: works by itself', (await kind()) === null && (await boot()).s === 200)

  // ── Вперёд во время работы ──
  shift = 5 * HOUR
  ok('clock moved ahead: stops', (await boot()).error === 'clock_wrong' && (await kind()) === 'jump')
  ok('waiter cannot confirm', (await confirm('1111')).error === 'clock_no_rights')
  ok('cashier confirms', (await confirm('3333')).issue === null && (await boot()).s === 200)
  shift = 0
  ok('and returning it is noticed as well', (await kind()) === 'back')
  ok('administrator confirms', (await confirm('4321')).issue === null && (await boot()).s === 200)
  await restart()
  ok('confirmed time survives a restart', (await kind()) === null)

  // ── Сон и перерыв ──
  shift = slept = 8 * HOUR
  ok('computer slept 8 hours: not a clock change', (await boot()).s === 200)
  await restart(() => void (shift += 2 * DAY))
  ok('closed for 2 days: no questions', (await kind()) === null)
  await restart(() => void (shift += 5 * DAY))
  ok('closed for 5 days: asks to check the date', (await kind()) === 'gap' && (await boot()).s === 409)
  ok('cashier confirms the date', (await confirm('3333')).issue === null && (await boot()).s === 200)

  // ── Журнал ──
  await core.stop()
  const db = new PGlite(join(opts.dataDir, 'db'))
  const log = (await db.query("select action, suspicious, user_id is not null as who, data->>'kind' as kind from audit_log where action like 'clock.%'")).rows.map((r) => [r.action, r.kind, r.suspicious, r.who].join()).sort()
  ok('everything is in the journal', log.join(' ') === ['clock.changed,back,true,false', 'clock.changed,back,true,false', 'clock.changed,jump,true,false', 'clock.confirm,jump,true,true', 'clock.changed,back,true,false', 'clock.confirm,back,true,true', 'clock.confirm,gap,false,true'].sort().join(' '), log)
  // Обновление со старой версии: отметки ещё нет, ориентир — последняя запись журнала
  await db.exec('delete from clock_guard')
  await db.close()
  shift = -DAY
  slept = 0
  core = await startCore(opts)
  ok('first start after the update: compares with the journal', (await kind()) === 'back')
  shift = 0
  await confirm('4321')
  const again = await j('POST', '/pos/pin', { pin: '4321' }, deviceToken)
  const iso = (n) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10)
  const owner = (await j('POST', '/auth/login', { login: 'owner', password })).token
  const su = await j('GET', `/reports/suspicious?from=${iso(-2)}&to=${iso(1)}`, null, owner)
  ok('suspicious report shows the clock changes', again.s === 200 && su.cases?.filter((x) => x.kind === 'clock').length >= 4, su.cases ?? su)
} finally {
  await core.stop()
  rmSync(tmp, { recursive: true, force: true })
}
console.log(failed ? `${failed} FAILED` : 'all passed')
process.exit(failed ? 1 : 0)
