import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join, normalize, resolve, sep } from 'node:path'
import cors from '@fastify/cors'
import jwt from '@fastify/jwt'
import Fastify, { type FastifyInstance } from 'fastify'
import { ZodError } from 'zod'
import { getSecret, HttpError } from './auth.js'
import type { DB } from './db/index.js'
import { isOffline } from './edition.js'
import { clockGuard, type ClockSource } from './offline/clock.js'
import { isLocalPeer } from './offline/lan.js'
import { isLoopback } from './offline/network-guard.js'
import { offlineRoutes } from './offline/routes.js'
import { SUPPORT_KEY } from './offline/support-key.js'
import { adminRoutes } from './routes/admin.js'
import { authRoutes } from './routes/auth.js'
import { brandRoutes } from './routes/brand.js'
import { customerRoutes } from './routes/customers.js'
import { stockRoutes } from './routes/stock.js'
import { supplyRoutes } from './routes/supplies.js'
import { syncRoutes } from './routes/sync.js'
import { terminalRoutes } from './routes/terminals.js'
import { subscriptionRoutes } from './routes/subscription.js'
import { telegramChanged, telegramRoutes } from './routes/telegram.js'
import { telegramOffline } from './offline/telegram.js'
import { paymentMethodRoutes } from './routes/payment-methods.js'
import { financeRoutes } from './routes/finance.js'
import { hallRoutes, menuRoutes } from './routes/menu.js'
import { posRoutes } from './routes/pos.js'
import { reportRoutes } from './routes/reports.js'
import { settingsRoutes } from './routes/settings.js'
import { staffRoutes } from './routes/staff.js'
import { trackRev } from './rev.js'

export type AppOptions = { kassaDir?: string; panelDir?: string; /** Открытый ключ поддержки; свой — только в тестах */ supportKey?: string; /** Часы сервера; свои — только в тестах */ clock?: ClockSource }

export async function buildApp(db: DB, opts: AppOptions = {}) {
  const offline = isOffline()
  const app = Fastify({ logger: process.env.NODE_ENV !== 'test' })
  // Панель и касса живут на других доменах (Vercel), поэтому изменения и удаления
  // нужно разрешить явно: по умолчанию @fastify/cors пропускает только GET, HEAD и POST.
  // Вход по токену в заголовке, а не по cookie, поэтому разрешать любой домен безопасно.
  if (offline) onlyThisVenue(app)
  else
    await app.register(cors, {
      origin: true,
      methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
      allowedHeaders: ['Authorization', 'Content-Type'],
      maxAge: 86400,
    })
  await app.register(jwt, { secret: getSecret() })

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof HttpError) {
      return reply.status(err.status).send({ error: err.code })
    }
    if (err instanceof ZodError) {
      return reply
        .status(400)
        .send({ error: 'validation', fields: err.issues.map((i) => i.path.join('.')) })
    }
    // Ошибки самого Fastify (плохой JSON, слишком большое тело) — это ошибки клиента, не сервера.
    const status = (err as { statusCode?: number }).statusCode
    if (status && status >= 400 && status < 500) {
      return reply.status(status).send({ error: 'bad_request' })
    }
    app.log.error(err)
    return reply.status(500).send({ error: 'internal' })
  })

  if (offline) clockGuard(app, db, opts.clock)
  trackRev(app)
  // Рассылка в Telegram смотрит в базу только после изменений (см. startTelegramNotifier).
  if (!offline)
    app.addHook('onResponse', async (req, reply) => {
      if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS' && reply.statusCode < 400) telegramChanged()
    })

  // commit — какая версия кода запущена (Render передаёт его сам); помогает понять, обновился ли сервер.
  app.get('/api/health', async () => ({ ok: true, commit: process.env.RENDER_GIT_COMMIT?.slice(0, 7) ?? null }))
  authRoutes(app, db)
  staffRoutes(app, db)
  menuRoutes(app, db)
  hallRoutes(app, db)
  posRoutes(app, db)
  settingsRoutes(app, db)
  reportRoutes(app, db)
  financeRoutes(app, db)
  brandRoutes(app, db)
  supplyRoutes(app, db)
  stockRoutes(app, db)
  customerRoutes(app, db)
  terminalRoutes(app, db)
  paymentMethodRoutes(app, db)
  if (offline) {
    offlineRoutes(app, db, opts.supportKey ?? SUPPORT_KEY)
    telegramOffline(app, db)
  } else {
    // Функции, которым нужен интернет. В офлайн-версии этих адресов просто нет.
    adminRoutes(app, db)
    syncRoutes(app, db)
    subscriptionRoutes(app, db)
    telegramRoutes(app, db)
  }
  serveScreens(app, opts.kassaDir ?? process.env.KASSA_DIR, opts.panelDir)
  return app
}

/** Страницы и скрипты — только из программы, запросы — только к ней же. */
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ')

/**
 * Офлайн-версия отвечает этому компьютеру и кассам в сети заведения — и только своим страницам.
 * Обращаться можно лишь по адресу (не по имени): иначе чужой сайт, открытый в браузере на одном
 * из компьютеров, мог бы добраться до сервера через подставное имя (DNS rebinding).
 * Первая настройка, восстановление пароля и панель владельца — только на самом главном компьютере: по сети работает касса.
 */
const MAIN_ONLY = /^\/(panel(\/|$)|api\/(auth\/login|print|offline\/(setup|recovery|telegram))(\/|$))/i

function onlyThisVenue(app: FastifyInstance) {
  app.addHook('onRequest', async (req, reply) => {
    const { host = '', origin } = req.headers
    if (!isLocalPeer(req.ip) || !isLocalPeer(host.replace(/:\d+$/, '')) || (origin !== undefined && origin !== `http://${host}`)) throw new HttpError(403, 'forbidden')
    // Для API берём адрес найденного маршрута: запись вида /api/%61uth/login проверку не обойдёт.
    const path = req.routeOptions.url ?? req.url.split('?')[0]
    if (!isLoopback(req.ip) && MAIN_ONLY.test(path)) throw new HttpError(403, 'main_only')
    reply.header('Content-Security-Policy', CSP)
    reply.header('X-Content-Type-Options', 'nosniff')
    reply.header('Referrer-Policy', 'no-referrer')
  })
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.woff2': 'font/woff2',
  '.apk': 'application/vnd.android.package-archive',
}

/**
 * Главный терминал сам отдаёт экран кассы (папка KASSA_DIR): без интернета сайт кассы недоступен,
 * а остальные кассы заведения открывают её по локальной сети с этого же адреса.
 * В офлайн-версии рядом лежит и панель владельца — по адресу /panel/.
 */
function serveScreens(app: FastifyInstance, kassaDir?: string, panelDir?: string) {
  const screen = (dir?: string) => (dir && existsSync(join(resolve(dir), 'index.html')) ? resolve(dir) : '')
  const kassa = screen(kassaDir)
  const panel = screen(panelDir)
  if (!kassa && !panel) return
  app.setNotFoundHandler((req, reply) => {
    const url = req.url.split('?')[0]
    const inPanel = !!panel && (url === '/panel' || url.startsWith('/panel/'))
    const root = inPanel ? panel : kassa
    const path = inPanel ? url.slice('/panel'.length) || '/' : url
    if (!root || req.method !== 'GET' || url.startsWith('/api/')) return reply.status(404).send({ error: 'not_found' })
    let file = normalize(join(root, decodeURIComponent(path)))
    // Наружу из папки кассы не выходим; неизвестный адрес — это страница кассы.
    if (!(file + sep).startsWith(root + sep) || !existsSync(file) || !statSync(file).isFile()) file = join(root, 'index.html')
    const ext = extname(file).toLowerCase()
    return reply
      .header('Content-Type', MIME[ext] ?? 'application/octet-stream')
      // Файлы с отпечатком в имени не меняются; саму страницу и приложение для телефона всегда берём свежими.
      .header('Cache-Control', ext === '.html' || ext === '.apk' ? 'no-store' : 'public, max-age=31536000, immutable')
      .send(readFileSync(file))
  })
}
