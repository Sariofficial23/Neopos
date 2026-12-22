import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { hashPassword, hashPin, HttpError } from '../auth.js'
import { schema, type DB } from '../db/index.js'
import { createTenant } from '../tenant.js'
import type { LicenseService } from './license.js'

/** Первый запуск офлайн-версии: регистрации и админ-панели нет, поэтому заведение создаётся прямо на кассе — один раз. */
export function offlineRoutes(app: FastifyInstance, db: DB, license: LicenseService) {
  const hasVenue = async () => (await db.select({ id: schema.tenants.id }).from(schema.tenants).limit(1)).length > 0
  let busy = false

  /** Журнал принадлежит заведению; до первой настройки записывать некуда. */
  async function audit(action: string, data: Record<string, unknown>) {
    const [tenant] = await db.select({ id: schema.tenants.id }).from(schema.tenants).limit(1)
    if (tenant) await db.insert(schema.auditLog).values({ tenantId: tenant.id, action, data })
  }

  // По этому ответу кассы находят главный компьютер в локальной сети.
  app.get('/api/offline/state', async () => {
    const { status, daysLeft, warn } = license.info()
    return { app: 'neopos-offline', setUp: await hasVenue(), license: { status, daysLeft, warn } }
  })

  // Код компьютера и сведения о лицензии — только на самом главном компьютере (MAIN_ONLY в app.ts).
  app.get('/api/offline/license', async () => ({ machine: license.machine, ...license.info() }))

  app.post('/api/offline/license', async (req) => {
    const { code } = z.object({ code: z.string().trim().min(1).max(2000) }).parse(req.body)
    await license.activate(code)
    await audit('license.activate', { until: license.info().until })
    return license.info()
  })

  /** Владелец забыл пароль: одноразовый подписанный код от нас разрешает задать новый. */
  app.post('/api/offline/reset', async (req) => {
    const body = z.object({ code: z.string().trim().min(1).max(2000), password: z.string().min(8).max(200) }).parse(req.body)
    const [owner] = await db
      .select({ id: schema.users.id, login: schema.users.login, tenantId: schema.users.tenantId })
      .from(schema.users)
      .innerJoin(schema.roles, eq(schema.roles.id, schema.users.roleId))
      .where(eq(schema.roles.isOwner, true))
      .orderBy(schema.users.createdAt)
      .limit(1)
    if (!owner) throw new HttpError(409, 'not_set_up')
    const passwordHash = await hashPassword(body.password)
    // Паузы после ошибок нет намеренно: подписанный код нельзя подобрать, а владельца она бы задержала.
    await license.useReset(body.code, async (tx) => {
      await tx.update(schema.users).set({ passwordHash, active: true, deletedAt: null }).where(eq(schema.users.id, owner.id))
      await tx.insert(schema.auditLog).values({ tenantId: owner.tenantId, userId: owner.id, action: 'owner.password_reset', suspicious: true })
    })
    return { login: owner.login }
  })

  // Панель спрашивает, показывать ли «Регистрацию».
  app.get('/api/meta/public', async () => ({ allowRegister: false }))

  app.post('/api/offline/setup', async (req) => {
    const body = z
      .object({
        venue: z.string().trim().min(2).max(80),
        name: z.string().trim().min(2).max(80),
        login: z.string().trim().toLowerCase().regex(/^[a-z0-9._-]{3,32}$/),
        password: z.string().min(8).max(200),
        pin: z.string().regex(/^\d{4}$/),
        terminal: z.string().trim().min(1).max(60).default('Kassa 1'),
        lang: z.enum(['uz', 'ru']).default('uz'),
      })
      .parse(req.body)
    // Двойное нажатие «Готово» не должно создать два заведения.
    if (busy || (await hasVenue())) throw new HttpError(409, 'already_set_up')
    busy = true
    try {
      const { tenant, branch, owner } = await createTenant(db, {
        venue: body.venue,
        ownerName: body.name,
        login: body.login,
        password: body.password,
        lang: body.lang,
      })
      await db.update(schema.users).set({ pinHash: hashPin(tenant.id, body.pin) }).where(eq(schema.users.id, owner.id))
      const [terminal] = await db
        .insert(schema.terminals)
        .values({ tenantId: tenant.id, branchId: branch.id, name: body.terminal, code: crypto.randomUUID() })
        .returning({ id: schema.terminals.id })
      return { deviceToken: app.jwt.sign({ kind: 'device', tid: tenant.id, did: terminal.id }, { expiresIn: '3650d' }) }
    } finally {
      busy = false
    }
  })
}
