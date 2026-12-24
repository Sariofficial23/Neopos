// «Забыли пароль?» без интернета: код владельца, запрос в поддержку, страница поддержки, QR-код.
// Своя временная база и свой ключ поддержки. Запуск из папки server: node --import tsx scripts/password-recovery-test.mjs
import { execFile } from 'node:child_process'
import { generateKeyPairSync, randomBytes, webcrypto } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.NODE_ENV = 'test'
const { startCore } = await import('../src/offline/core.ts')
const { clearThrottle } = await import('../src/auth.ts')
const { qr } = await import('../../panel/src/qr.ts')
let failed = 0
const ok = (name, cond, extra = '') => {
  if (!cond) failed++
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (cond ? '' : '  ' + JSON.stringify(extra).slice(0, 400)))
}

// Формула — из самой страницы поддержки, а не повторённая здесь: разойдутся — тест упадёт.
const support = generateKeyPairSync('x25519').privateKey.export({ format: 'jwk' })
const page = readFileSync(new URL('../../desktop/scripts/support-page.html', import.meta.url), 'utf8')
const src = /<script>([\s\S]*?)let turn = 0/.exec(page)[1].replace(/\/\*KEY\*\/.*?\/\*END\*\//, JSON.stringify(support))
const { parse, answerFor } = new Function('crypto', 'document', src + '; return { parse, answerFor }')(webcrypto, {})
const reply = async (text) => answerFor(parse(text))

const tmp = mkdtempSync(join(tmpdir(), 'neopos-recovery-'))
const screens = { kassaDir: join(tmp, 'kassa'), panelDir: join(tmp, 'panel') }
for (const dir of Object.values(screens)) mkdirSync(dir), writeFileSync(join(dir, 'index.html'), 'x')
const PORT = 4479
const start = () => startCore({ dataDir: join(tmp, 'data'), secret: 's'.repeat(40), port: PORT, lan: true, supportKey: support.x, ...screens })
let core = await start()
const j = async (m, p, body, t, host = '127.0.0.1') => {
  const r = await fetch(`http://${host}:${PORT}/api${p}`, {
    method: m,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(t ? { Authorization: 'Bearer ' + t } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const d = await r.json().catch(() => ({}))
  return Array.isArray(d) ? { s: r.status, list: d } : { s: r.status, ...d }
}
const R = (p, b, t) => j('POST', '/offline/recovery/' + p, b, t)
const pass = () => randomBytes(9).toString('base64url')
const login = (password, name = 'owner') => j('POST', '/auth/login', { login: name, password })
// Пауза после пяти ошибок хранится в памяти процесса: настоящий перезапуск её снимает. Остальное лежит в базе.
const restart = async () => {
  await core.stop()
  clearThrottle('recovery')
  core = await start()
}
try {
  const first = pass()
  ok('nothing to recover before setup', (await R('request', {})).error === 'not_set_up')
  const setup = await j('POST', '/offline/setup', { venue: 'Recovery', name: 'Owner', login: 'owner', password: first, pin: '4321', lang: 'ru' })
  const code1 = setup.recoveryCode
  ok('setup gives a code', /^([0-9A-HJKMNP-TV-Z]{4}-){3}[0-9A-HJKMNP-TV-Z]{4}$/.test(code1), code1)

  // ── Код владельца ──
  ok('wrong code', (await R('check', { code: 'AAAA-AAAA-AAAA-AAAA' })).error === 'bad_recovery_code')
  ok('garbage, both or none -> 400', (await R('check', { code: '123' })).s === 400 && (await R('check', {})).s === 400 && (await R('check', { code: code1, answer: '1234567890' })).s === 400)
  const sloppy = code1.toLowerCase().replace(/-/g, ' ').replace(/0/g, 'o').replace(/1/g, 'l')
  ok('typed carelessly: login is shown', (await R('check', { code: sloppy })).login === 'owner')
  ok('checking does not change the password', !!(await login(first)).token)
  ok('short password refused', (await R('reset', { code: code1, login: 'owner', password: 'short' })).s === 400)
  const second = pass()
  const reset = await R('reset', { code: code1, login: 'owner', password: second })
  ok('reset: signed in, new code', (await j('GET', '/auth/me', null, reset.token)).user?.role.isOwner === true && reset.code && reset.code !== code1)
  ok('new password works, old does not', !!(await login(second)).token && (await login(first)).s === 401)
  ok('code works once', (await R('check', { code: code1 })).error === 'bad_recovery_code' && (await R('check', { code: reset.code })).login === 'owner')

  // ── Настройки ──
  const T = reset.token
  ok('settings: has a code', (await j('GET', '/offline/recovery', null, T)).hasCode === true)
  ok('new code needs the password', (await R('code', { password: 'nope' }, T)).error === 'bad_password' && (await R('code', { password: second })).s === 401)
  const code3 = (await R('code', { password: second }, T)).code
  ok('new code replaces the old one', (await R('check', { code: reset.code })).error === 'bad_recovery_code' && (await R('check', { code: code3 })).login === 'owner')
  const adminRole = (await j('GET', '/roles', null, T)).list.find((r) => !r.isOwner && r.panelAccess)
  const adminPass = pass()
  await j('POST', '/staff', { name: 'Admin', roleId: adminRole.id, login: 'manager', password: adminPass, lang: 'ru', active: true }, T)
  const A = (await login(adminPass, 'manager')).token
  ok('administrator cannot make a code', (await R('code', { password: adminPass }, A)).s === 403 && (await j('GET', '/offline/recovery', null, A)).s === 403)
  ok('login of another person refused', (await R('reset', { code: code3, login: 'manager', password: pass() })).error === 'login_taken')
  const staff = JSON.stringify(await j('GET', '/staff', null, T))
  ok('staff list keeps it secret', !staff.includes('recovery') && !staff.includes('s1$'))

  // ── Поддержка ──
  await restart()
  const q = await R('request', {})
  ok('request: 14 groups', /^([0-9A-HJKMNP-TV-Z]{4}-){13}[0-9A-HJKMNP-TV-Z]{4}$/.test(q.request), q)
  await restart()
  ok('same request after restart', (await R('request', {})).request === q.request)
  const answer = await reply(`Здравствуйте NEOPOS ${q.request}`.replace(/[а-я]+/gi, ''))
  ok('answer is 10 digits', /^\d{10}$/.test(answer), answer)
  const typo = q.request.replace(/^./, (c) => (c === 'A' ? 'B' : 'A'))
  ok('support page notices a typo', await reply(typo).then(() => false, (e) => String(e).includes('опечатка')))
  const wrong = String((BigInt(answer) + 1n) % 10n ** 10n).padStart(10, '0')
  ok('wrong answer', (await R('check', { answer: wrong })).error === 'bad_recovery_answer')
  const third = pass()
  ok('spoken with a space: accepted', (await R('check', { answer: answer.slice(0, 5) + ' ' + answer.slice(5) })).login === 'owner')
  const viaSupport = await R('reset', { answer, login: 'boss', password: third })
  ok('reset by answer, login changed too', !!viaSupport.token && !!(await login(third, 'boss')).token && (await login(third)).s === 401)
  ok('answer works once', (await R('check', { answer })).error === 'recovery_expired')
  ok('owner code changed as well', (await R('check', { code: code3 })).error === 'bad_recovery_code')
  await restart()
  const q2 = await R('request', {})
  ok('next request is different, old answer does not fit', q2.request !== q.request && (await R('check', { answer })).error === 'bad_recovery_answer')
  const right = await reply(q2.request)
  const bad = (n) => String((BigInt(right) + BigInt(n)) % 10n ** 10n).padStart(10, '0')
  // Все разом: счётчик попыток не должен «потерять» параллельные.
  const burst = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map((n) => R('check', { answer: bad(n) })))
  ok('five tries at most', burst.every((r) => r.s !== 200) && burst.filter((r) => r.error === 'bad_recovery_answer').length <= 3, burst)
  await restart()
  const late = await R('check', { answer: right })
  ok('request is burnt: even the right answer is late', late.error === 'recovery_expired', { late, burst })
  ok('and a new one is given', (await R('request', {})).request !== q2.request)
  for (let i = 0; i < 6; i++) await R('check', { code: 'AAAA-AAAA-AAAA-AAA' + i })
  ok('guessing codes is limited', (await R('check', { code: viaSupport.code })).error === 'too_many_attempts')

  // ── Только главный компьютер ──
  const lan = Object.values(networkInterfaces()).flat().find((a) => a.family === 'IPv4' && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address))?.address
  // Отдельным процессом: в этом соединения не с самим собой обрывает защита «без интернета».
  const far = (p) => new Promise((done) => execFile(process.execPath, ['-e', `fetch('http://${lan}:${PORT}/api${p}', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then((r) => r.text()).then(console.log)`], (_e, out) => done(out)))
  if (lan) ok('other kassas cannot recover', (await Promise.all(['request', 'check', 'reset', 'code'].map((p) => far('/offline/recovery/' + p)))).every((x) => x.includes('main_only')))
  else console.log('SKIP  no LAN address on this computer')
  ok('nothing went to the internet', core.blocked.length === 0)

  // ── QR: читаем матрицу обратно по стандарту ──
  const text = `NEOPOS ${q.request}`
  ok('QR reads back', readQr(qr(text)) === text && readQr(qr('NEOPOS 1')) === 'NEOPOS 1')
} catch (err) {
  failed++
  console.error(err)
} finally {
  await core.stop()
  rmSync(tmp, { recursive: true, force: true })
}
console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exit(failed ? 1 : 0)

/** Декодер версии 4-M: известные строки формата, снятие маски, проверка Рида — Соломона, текст. */
function readQr(m) {
  const FORMAT = ['101010000010010', '101000100100101', '101111001111100', '101101101001011', '100010111111001', '100000011001110', '100111110010111', '100101010100000']
  const b = (r, c) => (m[r][c] ? '1' : '0')
  const a = [0, 1, 2, 3, 4, 5, 7, 8].map((c) => b(8, c)).join('') + [7, 5, 4, 3, 2, 1, 0].map((r) => b(r, 8)).join('')
  const copy = [32, 31, 30, 29, 28, 27, 26].map((r) => b(r, 8)).join('') + [25, 26, 27, 28, 29, 30, 31, 32].map((c) => b(8, c)).join('')
  const mask = FORMAT.indexOf(a)
  if (mask < 0 || a !== copy || !m[25][8]) return 'bad format'
  const flip = [(r, c) => (r + c) % 2, (r) => r % 2, (r, c) => c % 3, (r, c) => (r + c) % 3, (r, c) => ((r >> 1) + Math.floor(c / 3)) % 2, (r, c) => ((r * c) % 2) + ((r * c) % 3), (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2, (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2][mask]
  const service = (r, c) => (r < 9 && c < 9) || (r < 9 && c > 24) || (r > 24 && c < 9) || r === 6 || c === 6 || (r > 23 && r < 29 && c > 23 && c < 29)
  let bits = ''
  let up = true
  for (const right of [32, 30, 28, 26, 24, 22, 20, 18, 16, 14, 12, 10, 8, 5, 3, 1]) {
    for (let i = 0; i < 33; i++) for (const c of [right, right - 1]) {
      const r = up ? 32 - i : i
      if (!service(r, c)) bits += m[r][c] !== (flip(r, c) === 0) ? '1' : '0'
    }
    up = !up
  }
  const bytes = bits.match(/.{8}/g).map((x) => parseInt(x, 2))
  if (bytes.length !== 100) return 'bad size ' + bytes.length
  const exp = [1]
  for (let i = 1; i < 255; i++) exp[i] = (exp[i - 1] << 1) ^ (exp[i - 1] > 127 ? 0x11d : 0)
  const times = (x, y) => (x && y ? exp[(exp.indexOf(x) + exp.indexOf(y)) % 255] : 0)
  const blocks = [0, 1].map((k) => bytes.filter((_, i) => i % 2 === k))
  for (const block of blocks) for (let i = 0; i < 18; i++) if (block.reduce((s, v) => times(s, exp[i]) ^ v, 0)) return 'bad correction'
  const data = blocks.flatMap((x) => x.slice(0, 32)).map((x) => x.toString(2).padStart(8, '0')).join('')
  if (data.slice(0, 4) !== '0010') return 'bad mode'
  const A = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:'
  let n = parseInt(data.slice(4, 13), 2)
  let out = ''
  for (let i = 13; n > 0; n -= 2) {
    const v = parseInt(data.slice(i, i + (n > 1 ? 11 : 6)), 2)
    out += n > 1 ? A[Math.floor(v / 45)] + A[v % 45] : A[v]
    i += 11
  }
  return out
}
