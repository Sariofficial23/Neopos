// «Работать через интернет»: свой Telegram-бот в офлайн-версии. Настоящий Telegram не нужен — тест поднимает поддельный.
// Запуск из папки server: node --import tsx scripts/offline-telegram-test.mjs
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import https from 'node:https'
import { inflateRawSync } from 'node:zlib'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.NODE_ENV = 'test'
let failed = 0
const ok = (name, cond, extra = '') => {
  if (!cond) failed++
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (cond || extra === '' ? '' : '  ' + JSON.stringify(extra)))
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn, ms = 6000) => {
  for (const end = Date.now() + ms; Date.now() < end; await wait(50)) {
    const v = await fn()
    if (v) return v
  }
  return null
}

// ── Поддельный Telegram: два бота, очередь сообщений и ожидание, как у настоящего ──
const TOKEN = `1234567:${randomBytes(18).toString('hex')}`
const OTHER = `7654321:${randomBytes(18).toString('hex')}`
const HOOKED = `5555555:${randomBytes(18).toString('hex')}`
const BOTS = { [TOKEN]: { id: 1234567, first_name: 'Кафе бот', username: 'cafe_bot' }, [OTHER]: { id: 7654321, first_name: 'Новый бот', username: 'new_bot' }, [HOOKED]: { id: 5555555, first_name: 'Занят', username: 'busy_bot' } }
const sent = []
let updates = []
let nextUpdate = 1
let down = false
const seen = []
/** Кнопка «Отчёты» у каждого получателя */
const menus = new Map()
/** Предел длины адреса, который «примет» Telegram */
let maxUrl = 1e9
/** То, что покажет окно отчётов: цифры лежат в адресе после «#» */
const windowOf = (url) => JSON.parse(inflateRawSync(Buffer.from(url.split('#')[1], 'base64url')).toString())
const blockedChats = new Set()
const fake = createServer((req, res) => {
  let text = ''
  req.on('data', (c) => (text += c))
  req.on('end', async () => {
    if (down) return req.socket.destroy()
    const [, token, method] = /^\/bot([^/]+)\/(\w+)$/.exec(req.url) ?? []
    const body = JSON.parse(text || '{}')
    seen.push(method)
    const answer = (o) => (res.setHeader('Content-Type', 'application/json'), res.end(JSON.stringify(o)))
    if (!BOTS[token]) return answer({ ok: false, error_code: 401, description: 'Unauthorized' })
    if (method === 'getMe') return answer({ ok: true, result: BOTS[token] })
    if (method === 'getWebhookInfo') return answer({ ok: true, result: { url: token === HOOKED ? 'https://example.com/hook' : '' } })
    if (method === 'sendMessage') {
      if (blockedChats.has(String(body.chat_id))) return answer({ ok: false, error_code: 403, description: 'Forbidden' })
      const window = body.reply_markup?.inline_keyboard?.[0][0].web_app.url
      if (window?.length > maxUrl) return answer({ ok: false, error_code: 400, description: 'Bad Request: BUTTON_URL_INVALID' })
      sent.push({ window, chat: String(body.chat_id), text: body.text, keys: body.reply_markup?.keyboard?.flat().map((k) => k.text) })
      return answer({ ok: true, result: {} })
    }
    if (method === 'setChatMenuButton') {
      if (body.menu_button.web_app?.url.length > maxUrl) return answer({ ok: false, error_code: 400, description: 'Bad Request: BUTTON_URL_INVALID' })
      menus.set(String(body.chat_id), body.menu_button)
    }
    if (method === 'getUpdates') {
      updates = updates.filter((u) => u.update_id >= body.offset)
      for (let i = 0; i < 40 && !updates.length && !req.socket.destroyed; i++) await wait(50)
      return answer({ ok: true, result: updates })
    }
    answer({ ok: true, result: true })
  })
})
await new Promise((r) => fake.listen(0, '127.0.0.1', r))
process.env.TELEGRAM_API_URL = `http://127.0.0.1:${fake.address().port}`
const says = (chat, text, from = { first_name: 'Рустам', language_code: 'ru' }) => updates.push({ update_id: nextUpdate++, message: { chat: { id: chat, type: 'private' }, text, from } })
const got = (chat, part, from = 0) => until(() => sent.slice(from).find((m) => m.chat === String(chat) && m.text.includes(part)))

const { startCore } = await import('../src/offline/core.ts')
const tmp = mkdtempSync(join(tmpdir(), 'neopos-tg-'))
const PORT = 4476
const secret = randomBytes(32).toString('hex')
let core
const boot = async (s = secret) => (core = await startCore({ dataDir: join(tmp, 'data'), secret: s, port: PORT, lan: true }))
const j = async (m, p, body, t) => {
  const r = await fetch(`http://127.0.0.1:${PORT}/api${p}`, { method: m, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(t ? { Authorization: 'Bearer ' + t } : {}) }, body: body ? JSON.stringify(body) : undefined })
  const d = await r.json().catch(() => ({}))
  return Array.isArray(d) ? { s: r.status, list: d } : { s: r.status, ...d }
}
/** Запрос из другого процесса: в этом сетевая защита не выпускает дальше своего компьютера. */
const outside = (url, t) => new Promise((r) => execFile(process.execPath, ['-e', 'fetch(process.argv[1],{headers:{Authorization:"Bearer "+process.argv[2]}}).then((x)=>x.text()).then(console.log)', url, t], (_e, out) => r(out)))
const reach = (host, port = 443) => new Promise((r) => https.get({ host, port, timeout: 1500, path: '/' }, () => r('open')).on('timeout', function () { this.destroy(); r('open') }).on('error', (e) => r(e.code === 'EOFFLINE' ? 'blocked' : 'open')))

try {
  await boot()
  const password = randomBytes(9).toString('base64url')
  const { deviceToken } = await j('POST', '/offline/setup', { venue: 'Кафе Проба', name: 'Владелец', login: 'owner', password, pin: '4321', lang: 'ru' })
  let owner = (await j('POST', '/auth/login', { login: 'owner', password })).token
  const roles = (await j('GET', '/roles', null, owner)).list
  const manager = roles.find((r) => !r.isOwner && r.panelAccess)
  const mgrPassword = randomBytes(9).toString('base64url')
  await j('POST', '/staff', { name: 'Менеджер', roleId: manager.id, login: 'manager', password: mgrPassword, pin: '7777' }, owner)
  const mgr = (await j('POST', '/auth/login', { login: 'manager', password: mgrPassword })).token
  const pos = (await j('POST', '/pos/pin', { pin: '4321' }, deviceToken)).token
  await j('POST', '/pos/shift/open', { openingCash: 0 }, pos)
  const dish = (await j('POST', '/products', { name: { uz: 'Osh', ru: 'Плов' }, price: 40000 }, owner)).id
  let b = await j('GET', '/pos/bootstrap', null, pos)
  if (!b.halls[0]?.tables?.length) {
    const hall = b.halls[0] ?? (await j('POST', '/halls', { name: 'Зал' }, owner))
    for (const name of ['1', '2']) await j('POST', '/tables', { hallId: hall.id, name, seats: 4 }, owner)
    b = await j('GET', '/pos/bootstrap', null, pos)
  }
  const cash = b.paymentMethods.find((m) => m.kind === 'cash')
  const table = b.halls[0].tables[0]
  const sell = async (qty = 1000) => {
    const r = await j('POST', '/pos/receipts', { tableId: table.id, guests: 1 }, pos)
    const id = r.receipt?.id ?? r.id
    const full = await j('POST', `/pos/receipts/${id}/items`, { productId: dish, qty }, pos)
    const total = (full.receipt ?? full).total
    const paid = await j('POST', `/pos/receipts/${id}/pay`, { payments: [{ methodId: cash.id, amount: total }] }, pos)
    if (paid.s !== 200) console.log('sell failed', r.s, full.s, paid)
    return total
  }

  // ── За какой день отчёт ──
  {
    const { digestDue } = await import('../src/routes/telegram.ts')
    const at = (iso) => Date.parse(iso + ':00+05:00')
    const due = (t, h, now) => digestDue(t, h, at(now)).day
    ok('09:00 — yesterday, 23:00 — today', due('09:00', 6, '2026-12-28T10:00') === '2026-12-27' && due('23:00', 6, '2026-12-28T23:00') === '2026-12-28')
    ok('02:00 closes the day that began yesterday', due('02:00', 6, '2026-12-28T02:05') === '2026-12-27')
    ok('missed hour: the report of that day, not of the new one', due('23:00', 6, '2026-12-29T08:00') === '2026-12-28')
    ok('before the hour the previous one counts', due('09:00', 0, '2026-12-28T08:59') === '2026-12-26' && due('00:30', 0, '2026-12-28T00:40') === '2026-12-27')
  }

  // ── Пока выключено ──
  ok('off by default', (({ on, status, bot }) => !on && status === 'off' && bot === null)(await j('GET', '/offline/telegram', null, owner)))
  ok('Telegram is unreachable while the switch is off', (await reach('api.telegram.org')) === 'blocked')
  ok('a manager cannot see or change it', (await j('GET', '/offline/telegram', null, mgr)).s === 403 && (await j('PUT', '/offline/telegram', { on: true }, mgr)).s === 403 && !!mgr)
  const lanIp = Object.values(networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(i.address))?.address
  if (lanIp) ok('closed for other computers and phones', (await outside(`http://${lanIp}:${PORT}/api/offline/telegram`, owner)).includes('main_only'))
  else console.log('SKIP  no local network')
  ok('bot cannot be connected while off', (await j('POST', '/offline/telegram/bot', { token: TOKEN }, owner)).error === 'internet_off')
  ok('nothing was asked from Telegram', seen.length === 0, seen)
  await sell()

  // ── Включение и бот ──
  await j('PUT', '/offline/telegram', { on: true }, owner)
  ok('only api.telegram.org:443 is opened', (await reach('api.telegram.org')) === 'open' && (await reach('example.com')) === 'blocked' && (await reach('api.telegram.org', 8443)) === 'blocked')
  ok('garbage instead of a token', (await j('POST', '/offline/telegram/bot', { token: 'hello' }, owner)).error === 'telegram_bad_token')
  ok('wrong token is refused', (await j('POST', '/offline/telegram/bot', { token: `111111:${'a'.repeat(35)}` }, owner)).error === 'telegram_bad_token')
  ok('a bot used by another program is not taken away', (await j('POST', '/offline/telegram/bot', { token: HOOKED }, owner)).error === 'telegram_bot_busy' && !seen.includes('deleteWebhook'))
  const con = await j('POST', '/offline/telegram/bot', { token: TOKEN }, owner)
  ok('bot is connected', con.bot?.username === 'cafe_bot' && !JSON.stringify(con).includes(TOKEN), con)
  ok('status becomes ok', !!(await until(async () => (await j('GET', '/offline/telegram', null, owner)).status === 'ok')))

  // ── Владелец ──
  says(900, '/start')
  ok('a stranger gets nothing but an explanation', (await got(900, 'закрытый бот'))?.keys === undefined)
  const { url } = await j('POST', '/offline/telegram/invite', {}, owner)
  const code = new URL(url).searchParams.get('start')
  ok('invite link leads to the bot', url.startsWith('https://t.me/cafe_bot?start=') && code.length === 16, url)
  says(901, '/start wrongcode12345')
  await got(901, 'закрытый бот')
  says(100, `/start ${code}`)
  const hello = await got(100, 'подключено')
  ok('owner is linked and sees the buttons', hello?.keys?.length === 3, hello)
  ok('owner is in the list by Telegram name', (await j('GET', '/offline/telegram', null, owner)).links?.map((l) => l.name).join() === 'Рустам')
  says(902, `/start ${code}`)
  ok('the code works once', !!(await got(902, 'закрытый бот')))
  await wait(300)
  ok('«Отчёты» button appears for the owner only', !!(await until(() => menus.get('100')?.type === 'web_app')) && menus.size === 1)
  ok('old sales are not sent', !sent.some((m) => m.text.includes('Продажа')))

  // ── Продажа приходит сразу ──
  let mark = sent.length
  const t0 = Date.now()
  const total = await sell(2000)
  const sale = await got(100, 'Продажа', mark)
  ok(`sale arrives at once (${Date.now() - t0} ms)`, sale && Date.now() - t0 < 3000, sale)
  const money = (n) => n.toLocaleString('ru-RU').replace(/[\u00a0\u202f]/g, ' ')
  ok('sale: sum, table, payment, day total', sale?.text.includes(money(total)) && sale.text.includes(`стол ${table.name}`) && sale.text.includes(cash.name.ru) && /Всего за сегодня: .*чеков: 2/.test(sale.text), sale?.text)
  ok('strangers do not get sales', !sent.some((m) => m.chat !== '100' && m.text.includes('Продажа')))

  // ── Вопросы владельца ──
  mark = sent.length
  await j('POST', '/pos/receipts', { tableId: b.halls[0].tables[1].id, guests: 1 }, pos)
  says(100, '📊 Сегодня')
  const today = await got(100, 'Сейчас открыто чеков: 1', mark)
  ok('«Сегодня»: sales right now and open receipts', today?.text.includes(money(total + total / 2)), today?.text)
  const w = windowOf(today.window)
  ok('report window: address, venue, first tab', today.window.startsWith('https://neopos-panel.vercel.app/owner/index.html#') && w.n === 'Кафе Проба' && w.l === 'ru' && w.f === 'd' && w.p.map((p) => p[0]).join('') === 'dywm', w)
  const day = w.p[0]
  ok('report window: revenue, receipts, payment, dish, waiter', day[3] === total + total / 2 && day[4] === 2 && w.w[day[8][0][0]] === cash.name.ru && day[8][0][1] === day[3] && w.w[day[9][0][0]] === 'Плов' && day[9][0][1] === 3 && w.w[day[10][0][0]] === 'Владелец', day)
  ok('report window: open receipts and hours', w.o[0] === 1 && day[11][1].reduce((a, x) => a + x, 0) === Math.round(day[3] / 1000), [w.o, day[11]])
  console.log('      window address length', today.window.length)
  maxUrl = today.window.length - 60
  let from2 = sent.length
  says(100, '📊 Сегодня')
  const shorter = await got(100, 'Сейчас открыто', from2)
  ok('too long address: the same report with fewer details', shorter?.window?.length <= maxUrl && windowOf(shorter.window).p[0][3] === day[3], shorter?.window?.length)
  maxUrl = 50
  from2 = sent.length
  says(100, '📊 Сегодня')
  ok('no address fits: the report still comes as text', (await got(100, 'Сейчас открыто', from2))?.window === undefined)
  maxUrl = 1e9
  says(100, '📅 Вчера')
  ok('«Вчера» without sales', !!(await got(100, 'Продаж пока нет', mark)))
  says(100, '/month')
  ok('month by command', !!(await got(100, '🗓', mark)))
  mark = sent.length
  says(900, '📊 Сегодня')
  ok('a stranger cannot ask for sales', (await got(900, '', mark))?.text.includes('закрытый бот'))

  // ── Нет интернета ──
  down = true
  mark = sent.length
  const slow = Date.now()
  let sum = 0
  for (let i = 0; i < 7; i++) sum += await sell()
  ok('kassa does not wait for the internet', Date.now() - slow < 5000, Date.now() - slow)
  ok('page tells there is no connection', !!(await until(async () => (await j('GET', '/offline/telegram', null, owner)).status === 'no_internet')))
  down = false
  const many = await until(() => sent.slice(mark).find((m) => m.text.includes('пока не было связи')), 20_000)
  ok('missed sales come as one message', many?.text.includes('7 чеков') && many.text.includes(money(sum)) && sent.slice(mark).filter((m) => m.text.includes('💰')).length === 1, many?.text)

  // ── Выключатели ──
  await j('PUT', '/offline/telegram', { notify: { sales: false, shift: true, suspicious: true, digest: true } }, owner)
  mark = sent.length
  await sell()
  await wait(600)
  ok('sales can be muted', sent.length === mark)
  await j('PUT', '/offline/telegram', { notify: { sales: true, shift: true, suspicious: true, digest: true } }, owner)
  await wait(400)
  ok('muted sales do not come later', sent.length === mark, sent.slice(mark))
  await j('PUT', '/offline/telegram', { on: false }, owner)
  const quiet = seen.length
  await sell()
  await wait(600)
  ok('switched off: silence, Telegram is blocked again', seen.length === quiet && (await reach('api.telegram.org')) === 'blocked')
  await j('PUT', '/offline/telegram', { on: true }, owner)
  await until(async () => (await j('GET', '/offline/telegram', null, owner)).status === 'ok')
  await wait(300)
  ok('switched on: bot and owner are kept, sales made while off are not sent', sent.length === mark && (await j('GET', '/offline/telegram', null, owner)).links.length === 1, sent.slice(mark))

  // ── Отчёт в заданное время ──
  ok('wrong time is refused', (await j('PUT', '/offline/telegram', { digestAt: '25:00' }, owner)).s === 400)
  const clock = new Date(Date.now() + 5 * 3600_000 - 60_000).toISOString().slice(11, 16)
  mark = sent.length
  const timed = await j('PUT', '/offline/telegram', { digestAt: clock }, owner)
  ok('report time is saved', timed.digestAt === clock && typeof timed.digestToday === 'boolean', timed)
  await sell()
  await got(100, 'Продажа', mark)
  await wait(500)
  ok('a person added after that time waits for the next one', !sent.slice(mark).some((m) => m.text.includes('Сводка за')))

  // ── Смена и перезапуск ──
  await core.stop()
  {
    // Как будто бот подключили три дня назад, а в назначенный час компьютер был выключен.
    const { PGlite } = await import('@electric-sql/pglite')
    const raw = new PGlite(join(tmp, 'data', 'db'))
    await raw.query("update telegram_links set created_at = now() - interval '3 days'")
    await raw.query("update platform_settings set value = jsonb_set(value, '{since}', to_jsonb((now() - interval '3 days')::text)) where key = 'offline.telegram'")
    await raw.query('update audit_log set notified_at = now() where notified_at is null')
    if (!timed.digestToday) await raw.query("update receipts set closed_at = closed_at - interval '1 day' where status = 'closed'")
    await raw.close()
  }
  mark = sent.length
  await boot()
  const daily = await got(100, 'Сводка за', mark)
  ok('daily report comes at the set time, late if the computer was off', daily && windowOf(daily.window).f === (timed.digestToday ? 'd' : 'y'), daily?.text)
  owner = (await j('POST', '/auth/login', { login: 'owner', password })).token
  await wait(500)
  ok('daily report comes once', sent.slice(mark).filter((m) => m.text.includes('Сводка за')).length === 1)
  ok('after restart the bot works by itself', !!(await until(async () => (await j('GET', '/offline/telegram', null, owner)).status === 'ok')))
  mark = sent.length
  await sell()
  ok('sale after restart', !!(await got(100, 'Продажа', mark)))
  const open = (await j('GET', '/pos/receipts', null, pos)).receipts ?? []
  for (const r of open) await j('DELETE', `/pos/receipts/${r.id}`, null, pos)
  const closing = await j('POST', '/pos/shift/close', { countedCash: 0 }, pos)
  ok('shift is closed', closing.s === 200, closing)
  const shiftReport = await got(100, 'Смена №1 закрыта', mark)
  ok('shift report: shortage and payments', shiftReport?.text.includes('Расхождение') && shiftReport.text.includes(`   ${cash.name.ru}: `), shiftReport?.text)
  const sw = shiftReport?.window && windowOf(shiftReport.window)
  ok('shift report window: one shift with cash', sw?.p.length === 1 && sw.p[0][0] === 's' && sw.s[0] === 1 && sw.s[4] === 0 && sw.s[3] > 0 && sw.p[0][3] > 0, sw)

  // ── Получатель остановил бот, другой бот, другой компьютер ──
  blockedChats.add('100')
  await j('PUT', '/offline/telegram', { notify: { sales: true, shift: true, suspicious: true, digest: true } }, owner)
  await j('POST', '/pos/shift/open', { openingCash: 0 }, pos)
  await sell()
  ok('a person who stopped the bot is removed', !!(await until(async () => (await j('GET', '/offline/telegram', null, owner)).links.length === 0)))
  blockedChats.clear()
  menus.clear()
  const again = await j('POST', '/offline/telegram/invite', {}, owner)
  says(100, `/start ${new URL(again.url).searchParams.get('start')}`)
  await until(() => menus.get('100')?.type === 'web_app')
  const [me] = (await j('GET', '/offline/telegram', null, owner)).links
  await until(() => menus.get('100')?.type === 'web_app')
  await wait(500)
  await j('DELETE', `/offline/telegram/links/${me.id}`, null, owner)
  ok('removed person loses the button with figures', menus.get('100').type === 'default' && (await j('GET', '/offline/telegram', null, owner)).links.length === 0)
  const other = await j('POST', '/offline/telegram/bot', { token: OTHER }, owner)
  ok('bot can be replaced', other.bot?.username === 'new_bot')
  await core.stop()
  await boot(randomBytes(32).toString('hex'))
  owner = (await j('POST', '/auth/login', { login: 'owner', password })).token
  const moved = await j('GET', '/offline/telegram', null, owner)
  ok('on another computer the token is asked again', moved.on && moved.bot === null && moved.status === 'off', moved)
  const { PGlite } = await import('@electric-sql/pglite')
  await core.stop()
  core = null
  const raw = new PGlite(join(tmp, 'data', 'db'))
  const { rows } = await raw.query("select value::text v from platform_settings where key = 'offline.telegram'")
  await raw.close()
  ok('token is not stored in the open', rows.length === 1 && !rows[0].v.includes(OTHER) && !rows[0].v.includes(OTHER.split(':')[1]))
} catch (e) {
  failed++
  console.log('FAIL  ' + e.stack)
} finally {
  await core?.stop()
  fake.close()
  fake.closeAllConnections()
  rmSync(tmp, { recursive: true, force: true })
}
console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exit(failed ? 1 : 0)
