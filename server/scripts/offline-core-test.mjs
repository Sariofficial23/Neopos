// Офлайн-версия (PLAN-offline.md): ядро запускается обычным node, работает только на этом компьютере
// и не делает ни одного запроса наружу. Своя временная база; запущенные серверы не нужны.
// Запуск из папки server: node --import tsx scripts/offline-core-test.mjs
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import dgram from 'node:dgram'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.NODE_ENV = 'test'
// Как будто программу запустили с настройками облака: ядро обязано их отбросить.
process.env.DATABASE_URL = 'postgres://user:pw@db.example.com/neopos'
process.env.TELEGRAM_BOT_TOKEN = 'fake'
process.env.ANTHROPIC_API_KEY = 'fake'
const { startCore } = await import('../src/offline/core.ts')
const { license, code } = await import('./offline-test-license.mjs')

let failed = 0
const ok = (name, cond, extra = '') => {
  if (!cond) failed++
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (cond || !extra ? '' : '  ' + extra))
}

const tmp = mkdtempSync(join(tmpdir(), 'neopos-offline-'))
const screens = { kassaDir: join(tmp, 'kassa'), panelDir: join(tmp, 'panel') }
for (const [name, dir] of [['KASSA', screens.kassaDir], ['PANEL', screens.panelDir]]) {
  mkdirSync(dir)
  writeFileSync(join(dir, 'index.html'), `<!doctype html><title>${name}</title>`)
}
const PORT = 4471
const opts = { dataDir: join(tmp, 'data'), secret: randomBytes(32).toString('hex'), port: PORT, license, ...screens }
const ORIGIN = `http://127.0.0.1:${PORT}`
const j = async (m, p, body, t) => {
  const r = await fetch(ORIGIN + '/api' + p, {
    method: m,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(t ? { Authorization: 'Bearer ' + t } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const d = await r.json().catch(() => ({}))
  return Array.isArray(d) ? { s: r.status, list: d } : { s: r.status, ...d }
}
const raw = (headers, path = '/api/health') =>
  new Promise((res, rej) => http.get({ host: '127.0.0.1', port: PORT, path, headers }, (r) => (r.resume(), res(r.statusCode))).on('error', rej))
const connects = (host, port) =>
  new Promise((res) => {
    const s = net.connect({ host, port })
    s.on('connect', () => (s.destroy(), res(true))).on('error', () => res(false))
  })

let core = await startCore(opts)
try {
  // ── Кто может обратиться к серверу ──
  ok('second program on the same data is refused', (await startCore({ ...opts, port: PORT + 1 }).catch((e) => e.message)) === 'already_running')
  ok('foreign Host header -> 403', (await raw({ host: 'evil.example.com' })) === 403)
  ok('foreign Origin -> 403', (await raw({ origin: 'https://evil.example.com' })) === 403)
  ok('own Origin is accepted', (await raw({ origin: ORIGIN })) === 200)

  // ── Страницы ──
  const page = await fetch(ORIGIN + '/')
  const csp = page.headers.get('content-security-policy') ?? ''
  ok('kassa at /, panel at /panel/', (await page.text()).includes('KASSA') && (await (await fetch(ORIGIN + '/panel/reports')).text()).includes('PANEL'))
  ok('CSP has no outside addresses', csp.includes("default-src 'self'") && !/https?:|\*|unsafe-eval/.test(csp), csp)

  // ── Облачных функций нет ──
  for (const p of ['/admin/tenants', '/sync/status', '/admin/telegram', '/subscription']) ok(`no cloud route ${p}`, (await j('GET', p)).s === 404)

  // ── Первый запуск ──
  const setup = { venue: 'Offline Cafe', name: 'Owner', login: 'owner', password: randomBytes(9).toString('base64url'), pin: '4321', lang: 'ru' }
  ok('state: not set up', (await j('GET', '/offline/state')).setUp === false)
  ok('registration is closed', (await j('POST', '/auth/register', { ...setup })).s === 403)
  ok('activation by code', (await j('POST', '/offline/license', { code })).status === 'ok')
  const two = await Promise.all([j('POST', '/offline/setup', setup), j('POST', '/offline/setup', { ...setup, login: 'other' })])
  ok('setup works exactly once', two.filter((r) => r.s === 200).length === 1 && two.filter((r) => r.s === 409).length === 1, two.map((r) => r.s).join())
  const { deviceToken } = two.find((r) => r.s === 200)
  const login = two[0].s === 200 ? 'owner' : 'other'

  // ── Рабочий день ──
  const panel = (await j('POST', '/auth/login', { login, password: setup.password })).token
  const roles = (await j('GET', '/roles', null, panel)).list
  const waiterRole = roles.find((r) => !r.isOwner && !r.panelAccess && r.permissions.length === 0)
  await j('POST', '/staff', { name: 'Waiter', roleId: waiterRole.id, pin: '1111' }, panel)
  const product = await j('POST', '/products', { name: { uz: 'Osh', ru: 'Плов' }, price: 38000, cost: 20000 }, panel)
  ok('panel: product created', product.s === 200, JSON.stringify(product))
  const owner = (await j('POST', '/pos/pin', { pin: '4321' }, deviceToken)).token
  const waiter = (await j('POST', '/pos/pin', { pin: '1111' }, deviceToken)).token
  ok('PIN login owner + waiter', !!owner && !!waiter)
  const boot = await j('GET', '/pos/bootstrap', null, owner)
  const cash = boot.paymentMethods.find((m) => m.kind === 'cash').id
  ok('waiter cannot open a shift', (await j('POST', '/pos/shift/open', { openingCash: 0 }, waiter)).s === 403)
  await j('POST', '/pos/shift/open', { openingCash: 10000 }, owner)
  const receipt = await j('POST', '/pos/receipts', {}, waiter)
  await j('POST', `/pos/receipts/${receipt.id}/items`, { productId: boot.products[0].id, qty: 2000 }, waiter)
  ok('waiter cannot give a discount', (await j('POST', `/pos/receipts/${receipt.id}/discount`, { kind: 'percent', value: 10 }, waiter)).s === 403)
  await j('POST', `/pos/receipts/${receipt.id}/discount`, { kind: 'percent', value: 10 }, owner)
  const pay = await j('POST', `/pos/receipts/${receipt.id}/pay`, { payments: [{ methodId: cash, amount: 70000 }] }, waiter)
  ok('sale is paid, change is right', pay.s === 200 && pay.change === 1600, JSON.stringify(pay).slice(0, 200))
  const shift = await j('GET', '/pos/shift', null, owner)
  ok('cash and revenue add up', shift.summary?.revenue === 68400 && shift.summary?.expectedCash === 78400, JSON.stringify(shift.summary))
  ok('AI summary is off', (await j('GET', '/reports/ai-summary/status', null, panel)).configured === false)

  // ── Перезапуск программы ──
  await core.stop()
  ok('server is down after stop', !(await connects('127.0.0.1', PORT)))
  const before = core.blocked
  core = await startCore(opts)
  ok('data survives a restart', (await j('GET', '/offline/state')).setUp === true && (await j('GET', '/pos/shift', null, owner)).summary?.revenue === 68400)

  // ── Нет сети: за весь рабочий день — ни одной попытки выйти наружу ──
  const tried = [...before, ...core.blocked]
  ok('NO outgoing requests during the whole day', tried.length === 0, JSON.stringify(tried))

  // ── Сама страховка: теперь пробуем выйти наружу намеренно ──
  const err = await fetch('https://example.com/').catch((e) => e.cause?.code ?? e.code)
  ok('fetch to the internet is blocked', err === 'EOFFLINE', String(err))
  const plain = await fetch('http://example.com/').catch((e) => e.cause?.code ?? e.code)
  ok('plain http is blocked too, server stays alive', plain === 'EOFFLINE' && (await j('GET', '/health')).ok === true, String(plain))
  ok('plain connection to an outside IP is blocked', !(await connects('192.0.2.10', 80)))
  const udp = dgram.createSocket('udp4')
  await new Promise((r) => udp.send('x', 53, '192.0.2.10', r))
  udp.close()
  ok('attempts are written down', ['example.com', '192.0.2.10'].every((h) => core.blocked.some((b) => b.host === h)), JSON.stringify(core.blocked))
  // Доступ с адреса в сети проверяем без страховки, иначе она сама оборвёт соединение и проверка ничего не докажет.
  const lanIp = Object.values(networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address
  if (lanIp) {
    const probe = `require('net').connect(${PORT},'${lanIp}').on('connect',()=>{console.log('open');process.exit()}).on('error',()=>{console.log('closed');process.exit()});setTimeout(()=>{console.log('closed');process.exit()},3000)`
    const seen = await new Promise((r) => {
      let out = ''
      const p = spawn(process.execPath, ['-e', probe], { env: { ...process.env, NODE_OPTIONS: '' } })
      p.stdout.on('data', (d) => (out += d))
      p.on('close', () => r(out.trim()))
    })
    ok('server is not reachable from the network', seen === 'closed', seen)
  } else console.log('SKIP  нет сетевого адреса — доступ из сети проверить нечем')
} finally {
  await core.stop().catch(() => {})
  rmSync(tmp, { recursive: true, force: true })
}
console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exit(failed ? 1 : 0)
