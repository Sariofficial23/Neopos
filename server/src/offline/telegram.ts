import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'
import { and, asc, eq, isNotNull, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { getSecret, HttpError, makeAuthGuards } from '../auth.js'
import { schema, type DB } from '../db/index.js'
import { reportApi } from '../routes/reports.js'
import { dayStartOf } from '../routes/settings.js'
import { businessDay, createNotifier, digestDue, money, niceDay, telegramCall, type Lang, type ReportWindow } from '../routes/telegram.js'
import { allowHost, blockHost } from './network-guard.js'
import { LEVELS_COUNT, ownerApp } from './owner-app.js'

/**
 * «Работать через интернет» в офлайн-версии: владелец подключает своего Telegram-бота по токену.
 * Касса от интернета по-прежнему не зависит: наружу разрешён один адрес — api.telegram.org, и только пока
 * выключатель включён. Входящих соединений нет: программа сама спрашивает у Telegram новые сообщения.
 */
const HOST = 'api.telegram.org'
const KEY = 'offline.telegram'
const INVITE_MS = 30 * 60_000

const notifyShape = z.object({ sales: z.boolean(), shift: z.boolean(), suspicious: z.boolean(), digest: z.boolean() })
type Notify = z.infer<typeof notifyShape>
type Bot = { id: number; name: string; username: string }
type Config = {
  on: boolean
  /** С какого момента сообщаем о продажах: всё, что было при выключенном интернете, не присылаем */
  since: string
  /** Токен бота, зашифрованный секретом этого компьютера: в копии базы на флешке он бесполезен */
  token: string | null
  bot: Bot | null
  notify: Notify
  /** Во сколько присылать отчёт за день */
  digestAt: string
}
const EMPTY: Config = { digestAt: '09:00', on: false, since: '', token: null, bot: null, notify: { sales: true, shift: true, suspicious: true, digest: true } }
type Status = 'off' | 'connecting' | 'ok' | 'no_internet' | 'bad_token' | 'conflict'

const cipherKey = () => Buffer.from(hkdfSync('sha256', getSecret(), '', 'neopos-telegram-token-v1', 32))
function seal(text: string): string {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', cipherKey(), iv)
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()])
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64')
}
/** null — токен зашифрован на другом компьютере (базу перенесли из копии): его нужно ввести заново. */
function unseal(sealed: string | null): string | null {
  if (!sealed) return null
  try {
    const raw = Buffer.from(sealed, 'base64')
    const d = createDecipheriv('aes-256-gcm', cipherKey(), raw.subarray(0, 12), { authTagLength: 16 })
    d.setAuthTag(raw.subarray(12, 28))
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8')
  } catch {
    return null
  }
}

const TEXT = {
  uz: {
    today: '📊 Bugun',
    yesterday: '📅 Kecha',
    month: '🗓 Shu oy',
    menu: { today: 'Bugungi savdo', yesterday: 'Kechagi savdo', month: 'Shu oy savdosi', bad: 'Shubhali amallar', shifts: 'Smena hisobotlari', menu: 'Nima sotilyapti', stock: 'Nima tugayapti', staff: 'Xodimlar savdosi' },
    linked: (v: string) => `✅ «${v}» ulandi.\n\nBot endi o‘zi yozadi: har bir savdo, smena yopilishi, shubhali amallar va kunlik hisobot. Hozirgi savdo — pastdagi tugmalar yoki «Hisobotlar» oynasi orqali.`,
    stranger: 'Bu bot — yopiq. Ulanish uchun NeoPos bek-ofisida «Internet va Telegram» bo‘limini oching va QR-kodni skanerlang.',
    sections: { today: '📊 Umumiy', bad: '⚠️ Shubhali amallar', shifts: '🔒 Smenalar', menu: '🍽 Menyu', stock: '📦 Ombor', staff: '👥 Xodimlar' },
    hint: 'Pastdagi tugmalardan birini bosing.',
    day: (d: string) => `📊 ${d}`,
    monthTitle: (a: string, b: string) => `🗓 ${a} – ${b}`,
    open: (n: number, s: string) => `🍽 Hozir ochiq cheklar: ${n}, ${s} so‘m`,
    noOpen: '🍽 Hozir ochiq chek yo‘q',
    empty: 'Savdo hali yo‘q.',
    window: '📈 Hisobotni ochish',
    menuButton: 'Hisobotlar',
  },
  ru: {
    today: '📊 Сегодня',
    yesterday: '📅 Вчера',
    month: '🗓 Этот месяц',
    menu: { today: 'Продажи за сегодня', yesterday: 'Продажи за вчера', month: 'Продажи за этот месяц', bad: 'Подозрительные действия', shifts: 'Отчёты по сменам', menu: 'Что продаётся', stock: 'Что заканчивается', staff: 'Продажи сотрудников' },
    linked: (v: string) => `✅ «${v}» подключено.\n\nТеперь бот сам пришлёт каждую продажу, закрытие смены, подозрительные действия и отчёт за день. Продажи прямо сейчас — кнопками внизу или в окне «Отчёты».`,
    stranger: 'Это закрытый бот. Чтобы подключиться, откройте в бэк-офисе NeoPos раздел «Интернет и Telegram» и отсканируйте QR-код.',
    sections: { today: '📊 Сводка', bad: '⚠️ Подозрительные действия', shifts: '🔒 Смены', menu: '🍽 Меню', stock: '📦 Склад', staff: '👥 Сотрудники' },
    hint: 'Нажмите одну из кнопок внизу.',
    day: (d: string) => `📊 ${d}`,
    monthTitle: (a: string, b: string) => `🗓 ${a} – ${b}`,
    open: (n: number, s: string) => `🍽 Сейчас открыто чеков: ${n}, на ${s} сум`,
    noOpen: '🍽 Сейчас открытых чеков нет',
    empty: 'Продаж пока нет.',
    window: '📈 Открыть отчёт',
    menuButton: 'Отчёты',
  },
} as const

/** Разделы владельца, кроме сводки: кнопка в боте отвечает коротким текстом и открывает этот раздел в окне */
const SECTIONS = ['bad', 'shifts', 'menu', 'stock', 'staff'] as const

type Update = { update_id: number; message?: { chat: { id: number; type: string }; text?: string; from?: { first_name?: string; last_name?: string; language_code?: string } } }

export function telegramOffline(app: FastifyInstance, db: DB) {
  const { requirePanel } = makeAuthGuards(db)
  const { platformSettings, telegramLinks, tenants, receipts, users } = schema
  const log = { info: (m: string) => app.log.info(m), warn: (m: string) => app.log.warn(m) }
  const ownerWindow = ownerApp(db)
  const windowUrl = ownerWindow.url
  const api = () => process.env.TELEGRAM_API_URL?.trim() || `https://${HOST}`

  let config: Config = EMPTY
  let status: Status = 'off'
  let invite: { code: string; tenantId: string; userId: string; lang: Lang; until: number } | null = null
  /** Пока бот работает: остановка и «проверь журнал сейчас» */
  let running: { stop: () => Promise<void>; poke: () => void; forget: (chatIds: string[]) => Promise<void> } | null = null

  const load = async () => {
    const [row] = await db.select().from(platformSettings).where(eq(platformSettings.key, KEY))
    config = { ...EMPTY, ...((row?.value as Partial<Config> | undefined) ?? {}) }
  }
  const save = async (next: Config) => {
    await db.insert(platformSettings).values({ key: KEY, value: next }).onConflictDoUpdate({ target: platformSettings.key, set: { value: next } })
    config = next
  }

  // ───────────── Работа бота ─────────────

  function start(token: string) {
    const stopper = new AbortController()
    const { signal } = stopper
    const call = <T = unknown>(method: string, body: unknown, timeout?: number) => telegramCall<T>(api(), token, method, body, { timeout, signal })
    const pause = (ms: number) =>
      new Promise<void>((done) => {
        const timer = setTimeout(done, ms)
        signal.addEventListener('abort', () => (clearTimeout(timer), done()), { once: true })
      })
    status = 'connecting'

    // ── Окно отчётов (mini-app) ──
    type Tenant = Parameters<typeof windowUrl>[0]
    /** С какой подробности начинать: если Telegram не принял длинный адрес, дальше сразу шлём короче */
    let level = 0
    /** Отправить с адресом окна: слишком длинный Telegram отклоняет (400), тогда пробуем с меньшими подробностями. */
    async function withWindow(tenant: Tenant, lang: Lang, what: ReportWindow, method: string, body: (url: string) => object, plain?: object) {
      for (let i = level; i < LEVELS_COUNT; i++) {
        const w = await windowUrl(tenant, lang, i, what)
        if (!w) break
        const res = await call(method, body(w.url))
        if (res.ok) level = i
        if (res.ok || res.error_code !== 400) return res
      }
      return plain ? call(method, plain) : null
    }
    const sendReport = async (tenant: Tenant, lang: Lang, chatId: string, text: string, what: ReportWindow) => {
      const message = { chat_id: chatId, text: text.slice(0, 4000) }
      return (await withWindow(tenant, lang, what, 'sendMessage', (url) => ({ ...message, reply_markup: { inline_keyboard: [[{ text: TEXT[lang].window, web_app: { url } }]] } }), message))!
    }
    const tenantOf = async (id: string) => (await db.select({ id: tenants.id, name: tenants.name, settings: tenants.settings }).from(tenants).where(eq(tenants.id, id)))[0]

    /** Кнопка «Отчёты» рядом с полем ввода: в ней всегда последние цифры. */
    const marks = new Map<string, { mark: string; at: number }>()
    let changed = true
    let menuAt = 0
    async function refreshMenu() {
      const now = Date.now()
      // После продаж — не чаще раза в 15 секунд; без них — раз в 10 минут, чтобы время «данные на…» не отставало.
      if (now - menuAt < (changed ? 15_000 : 600_000)) return
      menuAt = now
      const had = changed
      changed = false
      try {
        await updateMenus(now)
      } catch (err) {
        changed = had
        throw err
      }
    }
    async function updateMenus(now: number) {
      const links = await db.select({ chatId: telegramLinks.chatId, lang: telegramLinks.lang, tenantId: telegramLinks.tenantId }).from(telegramLinks).where(isNotNull(telegramLinks.chatId))
      for (const l of links) {
        const lang: Lang = l.lang === 'ru' ? 'ru' : 'uz'
        const tenant = await tenantOf(l.tenantId)
        const mark = (await windowUrl(tenant, lang, level))?.mark ?? ''
        const last = marks.get(l.chatId!)
        if (last?.mark === mark && now - last.at < 600_000) continue
        const res = await withWindow(tenant, lang, {}, 'setChatMenuButton', (url) => ({ chat_id: l.chatId, menu_button: { type: 'web_app', text: TEXT[lang].menuButton, web_app: { url } } }))
        if (res?.ok) marks.set(l.chatId!, { mark, at: now })
      }
    }

    // ── Что присылает бот сам ──
    const notify = createNotifier(db, {
      call,
      log,
      sales: true,
      since: () => new Date(config.since),
      lookbackMs: 7 * 86_400_000,
      digestAt: () => config.digestAt,
      sendReport: async (l, text, what) => sendReport(await tenantOf(l.tenantId), l.lang === 'ru' ? 'ru' : 'uz', l.chatId!, text, what),
    })
    let busy: Promise<void> | null = null
    let again = false
    const poke = () => {
      if (signal.aborted) return
      if (busy) return void (again = true)
      busy = notify()
        .then(refreshMenu)
        .catch((err: Error) => void (signal.aborted || log.warn(`telegram: рассылка не прошла — ${err.message}`)))
        .finally(() => {
          busy = null
          if (again) {
            again = false
            poke()
          }
        })
    }
    // Продажи уходят сразу после действия на кассе; раз в полминуты — то, что не ушло без связи, и утренняя сводка.
    const timer = setInterval(poke, 30_000)
    poke()

    // ── Что спрашивает владелец ──
    async function onMessage(m: NonNullable<Update['message']>) {
      if (m.chat.type !== 'private') return
      const chatId = String(m.chat.id)
      const text = (m.text ?? '').trim()
      const keyboard = (lang: Lang) => {
        const s = TEXT[lang].sections
        return { keyboard: [[s.today, s.shifts], [s.bad], [s.menu, s.stock, s.staff]].map((row) => row.map((text) => ({ text }))), resize_keyboard: true, is_persistent: true }
      }
      const reply = (body: string, lang?: Lang) => call('sendMessage', { chat_id: m.chat.id, text: body.slice(0, 4000), ...(lang ? { reply_markup: keyboard(lang) } : {}) })

      const code = /^\/start\s+(\S+)$/.exec(text)?.[1]
      if (code && invite && code === invite.code && invite.until > Date.now()) {
        const { tenantId, userId, lang } = invite
        invite = null
        const name = [m.from?.first_name, m.from?.last_name].filter(Boolean).join(' ').slice(0, 80) || chatId
        const row = { userId, lang, name, notify: config.notify, createdAt: new Date(), digestSentOn: null }
        await db.insert(telegramLinks).values({ tenantId, chatId, ...row }).onConflictDoUpdate({ target: [telegramLinks.tenantId, telegramLinks.chatId], set: row })
        const [t] = await db.select({ name: tenants.name }).from(tenants).where(eq(tenants.id, tenantId))
        await reply(TEXT[lang].linked(t.name), lang)
        marks.delete(chatId)
        menuAt = 0
        poke()
        return
      }

      const [link] = await db
        .select({ tenantId: telegramLinks.tenantId, lang: telegramLinks.lang, settings: tenants.settings, venue: tenants.name })
        .from(telegramLinks)
        .innerJoin(tenants, eq(tenants.id, telegramLinks.tenantId))
        .where(eq(telegramLinks.chatId, chatId))
      if (!link) return void (await reply(TEXT[m.from?.language_code?.startsWith('ru') ? 'ru' : 'uz'].stranger))
      const lang: Lang = link.lang === 'ru' ? 'ru' : 'uz'
      const L = TEXT[lang]
      const is = (what: 'today' | 'yesterday' | 'month') => text === TEXT.uz[what] || text === TEXT.ru[what] || text === '/' + what
      const tenant = { id: link.tenantId, name: link.venue, settings: link.settings }
      const section = SECTIONS.find((s) => text === TEXT.uz.sections[s] || text === TEXT.ru.sections[s] || text === '/' + s)
      if (section) return void (await sendReport(tenant, lang, chatId, await ownerWindow.text(tenant, lang, section), { show: section }))
      const h = dayStartOf(link.settings)
      const today = businessDay(h)
      const [from, to] = is('today') || text === '/report' || text === TEXT.uz.sections.today || text === TEXT.ru.sections.today ? [today, today] : is('yesterday') ? [businessDay(h, -1), businessDay(h, -1)] : is('month') ? [today.slice(0, 8) + '01', today] : []
      if (!from || !to || !reportApi.digest) return void (await reply(L.hint, lang))
      const d = await reportApi.digest(link.tenantId, from, to, lang)
      const parts = [`${from === to ? L.day(niceDay(from)) : L.monthTitle(niceDay(from), niceDay(to))}\n${link.venue}`, d.receipts ? d.text : L.empty]
      if (to === today && from === to) {
        const [o] = await db
          .select({ n: sql<number>`count(*)::int`, sum: sql<number>`coalesce(sum(${receipts.total}), 0)::float8` })
          .from(receipts)
          .where(and(eq(receipts.tenantId, link.tenantId), eq(receipts.status, 'open')))
        parts.push(o.n ? L.open(o.n, money(o.sum)) : L.noOpen)
      }
      await sendReport(tenant, lang, chatId, parts.join('\n\n'), { show: is('month') ? 'm' : is('yesterday') ? 'y' : 'd' })
    }

    async function listen() {
      let offset = 0
      let named = false
      while (!signal.aborted) {
        try {
          const res = await call<Update[]>('getUpdates', { offset, timeout: 25, allowed_updates: ['message'] }, 40_000)
          if (!res.ok) {
            status = res.error_code === 409 ? 'conflict' : res.error_code === 401 || res.error_code === 404 ? 'bad_token' : 'no_internet'
            await pause(status === 'bad_token' ? 60_000 : 10_000)
            continue
          }
          // Связь появилась снова — сразу отдаём накопившееся.
          if (status !== 'ok') poke()
          status = 'ok'
          if (!named) {
            named = true
            for (const lang of ['uz', 'ru'] as const)
              await call('setMyCommands', { ...(lang === 'ru' ? { language_code: 'ru' } : {}), commands: (['today', 'yesterday', 'month', ...SECTIONS] as const).map((c) => ({ command: c, description: TEXT[lang].menu[c] })) })
          }
          for (const u of res.result ?? []) {
            offset = u.update_id + 1
            if (u.message) await onMessage(u.message).catch((err: Error) => log.warn(`telegram: ответ не отправлен — ${err.message}`))
          }
        } catch {
          if (signal.aborted) break
          status = 'no_internet'
          await pause(10_000)
        }
      }
    }
    const listening = listen()

    return {
      poke() {
        changed = true
        poke()
      },
      /** Получателя убрали: кнопка с цифрами у него пропадает (нет связи — ну что ж, новых цифр там уже не будет). */
      async forget(chatIds: string[]) {
        for (const chat_id of chatIds) {
          marks.delete(chat_id)
          await call('setChatMenuButton', { chat_id, menu_button: { type: 'default' } }, 3000).catch(() => {})
        }
      },
      async stop() {
        stopper.abort()
        clearInterval(timer)
        await Promise.all([listening, busy])
      },
    }
  }

  /** Привести работу бота в соответствие с настройками. */
  async function apply() {
    await running?.stop()
    running = null
    status = 'off'
    const token = config.on ? unseal(config.token) : null
    if (config.on) allowHost(HOST)
    else blockHost(HOST)
    if (token) running = start(token)
  }
  // Настройки меняют по очереди: два одновременных нажатия не должны запустить двух ботов.
  let queue: Promise<unknown> = Promise.resolve()
  const inTurn = <T>(job: () => Promise<T>): Promise<T> => {
    const next = queue.then(job)
    queue = next.catch(() => {})
    return next
  }

  app.addHook('onReady', () => inTurn(async () => (await load(), await apply())))
  app.addHook('onClose', () => inTurn(async () => {
    await running?.stop()
    running = null
    blockHost(HOST)
  }))
  app.addHook('onResponse', async (req, reply) => {
    if (running && req.method !== 'GET' && reply.statusCode < 400 && req.url.startsWith('/api/pos/')) running.poke()
  })

  // ───────────── Страница в бэк-офисе: только владелец ─────────────

  const owner = {
    preHandler: [
      requirePanel,
      async (req: { auth: { role: { isOwner: boolean } } }) => {
        if (!req.auth.role.isOwner) throw new HttpError(403, 'forbidden')
      },
    ],
  }
  const digestToday = async (tenantId: string) => {
    const [t] = await db.select({ settings: tenants.settings }).from(tenants).where(eq(tenants.id, tenantId))
    const h = dayStartOf(t?.settings)
    const due = digestDue(config.digestAt, h)
    return due.day === new Date(due.at.getTime() + (5 - h) * 3600_000).toISOString().slice(0, 10)
  }
  /** Убрать кнопку с цифрами у тех, кого отключают. */
  const forget = async (where: ReturnType<typeof and>) => {
    const gone = await db.delete(telegramLinks).where(where).returning({ chatId: telegramLinks.chatId })
    await running?.forget(gone.flatMap((g) => g.chatId ?? []))
  }
  const view = async (tenantId: string) => ({
    on: config.on,
    status,
    bot: unseal(config.token) ? config.bot : null,
    notify: config.notify,
    digestAt: config.digestAt,
    /** За какой день будет отчёт в это время: сегодняшний или вчерашний */
    digestToday: await digestToday(tenantId),
    links: await db
      .select({ id: telegramLinks.id, name: sql<string>`coalesce(${telegramLinks.name}, ${users.name}, '')` })
      .from(telegramLinks)
      .leftJoin(users, eq(users.id, telegramLinks.userId))
      .where(and(eq(telegramLinks.tenantId, tenantId), isNotNull(telegramLinks.chatId)))
      .orderBy(asc(telegramLinks.createdAt)),
  })

  app.get('/api/offline/telegram', owner, async (req) => view(req.auth.tenantId))

  app.put('/api/offline/telegram', owner, async (req) => {
    const body = z.object({ on: z.boolean().optional(), notify: notifyShape.optional(), digestAt: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional() }).parse(req.body)
    return inTurn(async () => {
      if (body.notify) {
        await save({ ...config, notify: body.notify })
        await db.update(telegramLinks).set({ notify: body.notify }).where(eq(telegramLinks.tenantId, req.auth.tenantId))
      }
      if (body.digestAt) await save({ ...config, digestAt: body.digestAt })
      if (body.on !== undefined && body.on !== config.on) {
        await save({ ...config, on: body.on, since: body.on ? new Date().toISOString() : config.since })
        await apply()
      }
      return view(req.auth.tenantId)
    })
  })

  app.post('/api/offline/telegram/bot', owner, async (req) => {
    const token = z.object({ token: z.string().trim().max(200) }).parse(req.body).token
    if (!/^\d{5,20}:[A-Za-z0-9_-]{20,100}$/.test(token)) throw new HttpError(400, 'telegram_bad_token')
    return inTurn(async () => {
      if (!config.on) throw new HttpError(409, 'internet_off')
      const ask = <T>(method: string) =>
        telegramCall<T>(api(), token, method, {}).catch(() => {
          throw new HttpError(503, 'telegram_unreachable')
        })
      const me = await ask<{ id: number; first_name: string; username: string }>('getMe')
      if (!me.ok || !me.result) throw new HttpError(400, 'telegram_bad_token')
      // Бот, который уже отвечает другой программе, не отбираем: у неё он перестал бы работать.
      const hook = await ask<{ url?: string }>('getWebhookInfo')
      if (hook.result?.url) throw new HttpError(409, 'telegram_bot_busy')
      const bot = { id: me.result.id, name: me.result.first_name, username: me.result.username }
      // Получатели привязаны к боту: новому боту они ещё не писали.
      if (config.bot?.id !== bot.id) await forget(eq(telegramLinks.tenantId, req.auth.tenantId))
      await save({ ...config, token: seal(token), bot, since: new Date().toISOString() })
      await apply()
      return view(req.auth.tenantId)
    })
  })

  app.delete('/api/offline/telegram/bot', owner, async (req) =>
    inTurn(async () => {
      invite = null
      await forget(eq(telegramLinks.tenantId, req.auth.tenantId))
      await save({ ...config, token: null, bot: null })
      await apply()
      return view(req.auth.tenantId)
    }),
  )

  /** Ссылка для владельца: код одноразовый, действует полчаса. */
  app.post('/api/offline/telegram/invite', owner, async (req) => {
    if (!running || !config.bot) throw new HttpError(409, 'internet_off')
    invite = { code: randomBytes(12).toString('base64url'), tenantId: req.auth.tenantId, userId: req.auth.userId, lang: req.auth.lang === 'ru' ? 'ru' : 'uz', until: Date.now() + INVITE_MS }
    return { url: `https://t.me/${config.bot.username}?start=${invite.code}` }
  })

  app.delete('/api/offline/telegram/links/:id', owner, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params)
    await forget(and(eq(telegramLinks.id, id), eq(telegramLinks.tenantId, req.auth.tenantId)))
    return view(req.auth.tenantId)
  })
}
