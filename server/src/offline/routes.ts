import { sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { hashPin, HttpError } from '../auth.js'
import { schema, type DB } from '../db/index.js'
import { createTenant } from '../tenant.js'
import { keepPinKey } from './pin-key.js'
import { issueOwnerCode, recoveryRoutes } from './recovery.js'

/** Первый запуск офлайн-версии: регистрации и админ-панели нет, поэтому заведение создаётся прямо на кассе — один раз. */
export function offlineRoutes(app: FastifyInstance, db: DB, supportKey: string) {
  recoveryRoutes(app, db, supportKey)
  const hasVenue = async () => (await db.select({ id: schema.tenants.id }).from(schema.tenants).limit(1)).length > 0
  let busy = false

  // По этому ответу кассы находят главный компьютер в локальной сети.
  app.get('/api/offline/state', async () => ({ app: 'neopos-offline', setUp: await hasVenue() }))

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
      await db.update(schema.users).set({ pinHash: hashPin(tenant.id, body.pin) }).where(sql`${schema.users.id} = ${owner.id}`)
      const [terminal] = await db
        .insert(schema.terminals)
        .values({ tenantId: tenant.id, branchId: branch.id, name: body.terminal, code: crypto.randomUUID() })
        .returning({ id: schema.terminals.id })
      await keepPinKey(db)
      return { deviceToken: app.jwt.sign({ kind: 'device', tid: tenant.id, did: terminal.id }, { expiresIn: '3650d' }), recoveryCode: await issueOwnerCode(db, owner.id) }
    } finally {
      busy = false
    }
  })
}
