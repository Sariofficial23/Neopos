// Офлайн-версия с несколькими кассами: главный компьютер и четыре терминала связаны только локальной сетью,
// интернета и облака нет. Терминалы обращаются по сетевому адресу, как настоящие.
// Запуск из папки server: node scripts/offline-lan-test.mjs
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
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
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (cond || !extra ? '' : '  ' + extra))
}
const PORT = 4473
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

const tmp = mkdtempSync(join(tmpdir(), 'neopos-offline-lan-'))
for (const [dir, name] of [['kassa', 'KASSA'], ['panel', 'PANEL']]) {
  mkdirSync(join(tmp, dir))
  writeFileSync(join(tmp, dir, 'index.html'), `<!doctype html><title>${name}</title>`)
}
let out = ''
const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/offline-test-host.mjs'], {
  cwd: resolve(dirname(fileURLToPath(import.meta.url)), '..'),
  env: { ...process.env, NODE_ENV: 'test', OFFLINE_DATA: join(tmp, 'data'), JWT_SECRET: randomBytes(32).toString('hex'), PORT: String(PORT), KASSA_DIR: join(tmp, 'kassa'), PANEL_DIR: join(tmp, 'panel') },
  stdio: ['ignore', 'pipe', 'inherit'],
})
child.stdout.on('data', (d) => (out += d))

try {
  for (let i = 0; i < 200 && !out.includes('READY') && child.exitCode === null; i++) await new Promise((r) => setTimeout(r, 200))
  ok(`main computer answers on ${lanIp}`, (await lan('GET', '/offline/state')).app === 'neopos-offline')
  const page = (p) => fetch(`http://${lanIp}:${PORT}${p}`)
  ok('terminal gets the kassa screen from the main computer', (await (await page('/')).text()).includes('KASSA'))

  // ── Что по сети нельзя ──
  const setup = { venue: 'LAN Cafe', name: 'Owner', login: 'owner', password: randomBytes(9).toString('base64url'), pin: '4321', lang: 'ru' }
  ok('first setup is refused from the network', (await lan('POST', '/offline/setup', setup)).error === 'main_only')
  ok('panel page is refused from the network', (await page('/panel/')).status === 403)
  const bad = await new Promise((res) => http.get({ host: lanIp, port: PORT, path: '/api/health', headers: { host: 'evil.example.com' } }, (r) => (r.resume(), res(r.statusCode))))
  ok('foreign site name is refused', bad === 403)

  // ── Главный компьютер: заведение, сотрудники, меню, терминалы, принтеры ──
  const code = /CODE (\S+)/.exec(out)?.[1]
  ok('licence page is refused from the network', (await lan('GET', '/offline/license')).error === 'main_only' && (await lan('POST', '/offline/license', { code })).error === 'main_only')
  await main('POST', '/offline/license', { code })
  ok('terminal sees the licence state', (await lan('GET', '/offline/state')).license?.status === 'ok')
  const { deviceToken } = await main('POST', '/offline/setup', setup)
  const cred = { login: 'owner', password: setup.password }
  ok('panel login is refused from the network', (await lan('POST', '/auth/login', cred)).error === 'main_only')
  const encoded = await fetch(`http://${lanIp}:${PORT}/api/%61uth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cred) })
  ok('... also when the address is written differently', encoded.status === 403 || encoded.status === 404, String(encoded.status))
  const { token: panel } = await main('POST', '/auth/login', cred)
  const roles = (await main('GET', '/roles', null, panel)).list
  const waiterRole = roles.find((r) => !r.isOwner && !r.panelAccess && r.permissions.length === 0)
  await main('POST', '/staff', { name: 'Waiter', roleId: waiterRole.id, pin: '1111' }, panel)
  for (const [uz, ru, price] of [['Osh', 'Плов', 38000], ['Choy', 'Чай', 5000]]) await main('POST', '/products', { name: { uz, ru }, price }, panel)
  for (let i = 1; i <= 4; i++) await main('POST', '/terminals', { name: `Terminal ${i}`, password: `100${i}` }, panel)
  const owner = (await main('POST', '/pos/pin', { pin: '4321' }, deviceToken)).token
  await main('POST', '/pos/shift/open', { openingCash: 0 }, owner)
  const printer = { name: 'Кухня', ip: '192.168.1.50', port: 9100, width: 80, receipts: true }
  ok('kitchen printer by IP is saved', (await main('POST', '/pos/printers', printer, owner)).s === 200)
  ok('internet address is not accepted as a printer', (await main('POST', '/pos/printers', { ...printer, ip: '8.8.8.8' }, owner)).s === 400)

  // ── Четыре терминала подключаются по сети: бренд и пароль терминала ──
  ok('wrong terminal password is refused', (await lan('POST', '/pos/activate', { brand: 'owner', password: '9999' })).s === 401)
  const kassas = []
  for (let i = 1; i <= 4; i++) {
    const a = await lan('POST', '/pos/activate', { brand: 'owner', password: `100${i}` })
    kassas.push({ device: a.deviceToken, token: (await lan('POST', '/pos/pin', { pin: i <= 2 ? '4321' : '1111' }, a.deviceToken)).token })
  }
  ok('4 terminals are connected and logged in', kassas.every((k) => k.device && k.token))
  const list = (await lan('GET', '/pos/terminals', null, kassas[0].device)).list
  ok('terminal list: 5 kassas online, one is the main', list.length === 5 && list.every((t) => t.online) && list.filter((t) => t.main).map((t) => t.name).join() === 'Kassa 1', JSON.stringify(list.map((t) => [t.name, t.online, t.main])))
  const boot = await lan('GET', '/pos/bootstrap', null, kassas[3].token)
  ok('every terminal knows the kitchen printer', boot.printers?.some((p) => p.ip === '192.168.1.50'))
  const cash = boot.paymentMethods.find((m) => m.kind === 'cash').id
  const [dish1, dish2] = boot.products

  // ── Работают одновременно ──
  const opened = await Promise.all(kassas.map((k) => lan('POST', '/pos/receipts', {}, k.token)))
  ok('4 receipts opened at the same moment, numbers do not repeat', new Set(opened.map((r) => r.number)).size === 4)
  const adds = kassas.slice(0, 2).flatMap((k, i) => Array.from({ length: 10 }, () => lan('POST', `/pos/receipts/${opened[0].id}/items`, { productId: [dish1, dish2][i].id, qty: 1000 }, k.token)))
  await Promise.all(adds)
  const shared = await main('GET', `/pos/receipts/${opened[0].id}`, null, owner)
  ok('two terminals fill one receipt: nothing is lost, main computer sees it', shared.subtotal === (dish1.price + dish2.price) * 10, String(shared.subtotal))
  await Promise.all(kassas.map((k, i) => i && lan('POST', `/pos/receipts/${opened[i].id}/items`, { productId: dish1.id, qty: 1000 }, k.token)))
  const pays = await Promise.all(
    kassas.map(async (k, i) => {
      const r = await lan('GET', `/pos/receipts/${opened[i].id}`, null, k.token)
      return lan('POST', `/pos/receipts/${r.id}/pay`, { payments: [{ methodId: cash, amount: r.total }] }, k.token)
    }),
  )
  const { summary } = await main('GET', '/pos/shift', null, owner)
  const expected = (dish1.price + dish2.price) * 10 + dish1.price * 3
  ok('4 payments at the same moment, cash on the main computer adds up', pays.every((p) => p.s === 200) && summary.receipts === 4 && summary.revenue === expected && summary.expectedCash === expected, JSON.stringify(summary))
  ok('NO outgoing requests from the main computer', !out.includes('BLOCKED'), out)
} finally {
  const gone = new Promise((r) => child.once('exit', r))
  if (child.exitCode === null) {
    child.kill()
    await gone
  }
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
}
console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exitCode = failed ? 1 : 0
