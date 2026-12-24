import { and, asc, eq, isNull, ne, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { checkThrottle, clearThrottle, hashPassword, HttpError, makeAuthGuards, noteFailure, verifyPassword } from '../auth.js'
import { schema, type DB } from '../db/index.js'
import { cleanCode, newOwnerCode, newSupportRequest, OWNER_CODE } from './recovery-code.js'

const REQUEST_DAYS = 3
const REQUEST_TRIES = 5
const THROTTLE = 'recovery'

const proof = {
  code: z.string().max(60).transform(cleanCode).pipe(z.string().regex(OWNER_CODE)).optional(),
  answer: z.string().max(30).transform((s) => s.replace(/\D/g, '')).pipe(z.string().length(10)).optional(),
}
type Proof = { code?: string; answer?: string }
const oneProof = (b: Proof) => (b.code === undefined) !== (b.answer === undefined)

/** Новый код владельца; прежний перестаёт действовать. Сам код нигде не хранится — только хеш. */
export async function issueOwnerCode(db: DB, userId: string): Promise<string> {
  const code = newOwnerCode()
  await db.update(schema.users).set({ recoveryHash: await hashPassword(cleanCode(code)) }).where(eq(schema.users.id, userId))
  return code
}

/**
 * «Забыли пароль?» без интернета — двумя путями: код восстановления владельца или ответ поддержки NeoPos.
 * Всё это работает только на самом главном компьютере (см. MAIN_ONLY в app.ts).
 */
export function recoveryRoutes(app: FastifyInstance, db: DB, supportKey: string) {
  const { requirePanel } = makeAuthGuards(db)
  const { users, roles, tenants } = schema

  /** Действующие владельцы: сначала те, у кого есть вход в бэк-офис, потом по старшинству. */
  const owners = () =>
    db
      .select({ id: users.id, tenantId: users.tenantId, name: users.name, login: users.login, recoveryHash: users.recoveryHash })
      .from(users)
      .innerJoin(roles, eq(roles.id, users.roleId))
      .where(and(eq(roles.isOwner, true), eq(users.active, true), isNull(users.deletedAt)))
      .orderBy(sql`${users.login} is null`, asc(users.createdAt))

  const venue = async () => {
    const [t] = await db.select({ id: tenants.id, request: tenants.recoveryRequest }).from(tenants).limit(1)
    if (!t) throw new HttpError(409, 'not_set_up')
    return t
  }
  type Request = NonNullable<Awaited<ReturnType<typeof venue>>['request']>
  const alive = (r: Request | null): r is Request => !!r && r.tries < REQUEST_TRIES && Date.parse(r.expiresAt) > Date.now()

  /** Кого восстанавливаем. Ошибка — если код или ответ не подошёл. */
  async function whoIs(p: Proof) {
    checkThrottle(THROTTLE)
    const list = await owners()
    if (p.code !== undefined) {
      for (const o of list) if (await verifyPassword(p.code, o.recoveryHash)) return o
      noteFailure(THROTTLE)
      throw new HttpError(403, 'bad_recovery_code')
    }
    const { id, request } = await venue()
    if (!alive(request)) throw new HttpError(410, 'recovery_expired')
    // Попытку считаем до проверки: параллельные запросы не дадут угадывать больше положенного.
    const [spent] = await db
      .update(tenants)
      .set({ recoveryRequest: sql`jsonb_set(${tenants.recoveryRequest}, '{tries}', to_jsonb((${tenants.recoveryRequest}->>'tries')::int + 1))` })
      .where(and(eq(tenants.id, id), sql`${tenants.recoveryRequest}->>'request' = ${request.request}`, sql`(${tenants.recoveryRequest}->>'tries')::int < ${REQUEST_TRIES}`))
      .returning({ request: tenants.recoveryRequest })
    if (!spent) throw new HttpError(410, 'recovery_expired')
    if (!(await verifyPassword(p.answer!, request.answerHash))) {
      noteFailure(THROTTLE)
      throw new HttpError(spent.request!.tries >= REQUEST_TRIES ? 410 : 403, spent.request!.tries >= REQUEST_TRIES ? 'recovery_expired' : 'bad_recovery_answer')
    }
    // Верный ответ попыток не тратит: дальше владелец ещё придумывает пароль.
    await db.update(tenants).set({ recoveryRequest: { ...request, tries: 0 } }).where(eq(tenants.id, id))
    if (!list.length) throw new HttpError(409, 'not_set_up')
    return list[0]
  }

  /** Номер запроса для поддержки. Пока он действует, показываем тот же: ответ могут продиктовать позже. */
  app.post('/api/offline/recovery/request', async () => {
    const { id, request } = await venue()
    if (alive(request)) return { request: request.request, expiresAt: request.expiresAt }
    const next = newSupportRequest(supportKey)
    const expiresAt = new Date(Date.now() + REQUEST_DAYS * 86_400_000).toISOString()
    await db
      .update(tenants)
      .set({ recoveryRequest: { request: next.request, answerHash: await hashPassword(next.answer), tries: 0, expiresAt } })
      .where(eq(tenants.id, id))
    return { request: next.request, expiresAt }
  })

  app.post('/api/offline/recovery/check', async (req) => {
    const body = z.object(proof).refine(oneProof).parse(req.body)
    const owner = await whoIs(body)
    clearThrottle(THROTTLE)
    return { name: owner.name, login: owner.login }
  })

  app.post('/api/offline/recovery/reset', async (req) => {
    const { login, password, ...body } = z
      .object({ ...proof, login: z.string().trim().toLowerCase().regex(/^[a-z0-9._-]{3,32}$/), password: z.string().min(8).max(200) })
      .refine(oneProof)
      .parse(req.body)
    const owner = await whoIs(body)
    const [taken] = await db.select({ id: users.id }).from(users).where(and(eq(users.login, login), ne(users.id, owner.id)))
    if (taken) throw new HttpError(409, 'login_taken')
    await db.update(users).set({ login, passwordHash: await hashPassword(password) }).where(eq(users.id, owner.id))
    // И код, и ответ одноразовые: использованный больше не подойдёт, владелец получает новый код.
    await db.update(tenants).set({ recoveryRequest: null, ownerPassword: null }).where(eq(tenants.id, owner.tenantId))
    clearThrottle(THROTTLE)
    return { token: app.jwt.sign({ sub: owner.id, tid: owner.tenantId }, { expiresIn: '30d' }), code: await issueOwnerCode(db, owner.id) }
  })

  // ───────────── В настройках бэк-офиса ─────────────

  app.get('/api/offline/recovery', { preHandler: requirePanel }, async (req) => {
    if (!req.auth.role.isOwner) throw new HttpError(403, 'forbidden')
    const [u] = await db.select({ login: users.login, hash: users.recoveryHash }).from(users).where(eq(users.id, req.auth.userId))
    return { login: u.login, hasCode: u.hash !== null }
  })

  /** Новый код — только по паролю: иначе его тихо создал бы любой, кто подошёл к открытому бэк-офису. */
  app.post('/api/offline/recovery/code', { preHandler: requirePanel }, async (req) => {
    if (!req.auth.role.isOwner) throw new HttpError(403, 'forbidden')
    const { password } = z.object({ password: z.string().max(200) }).parse(req.body)
    const key = 'recovery-code:' + req.auth.userId
    checkThrottle(key)
    const [u] = await db.select({ passwordHash: users.passwordHash }).from(users).where(eq(users.id, req.auth.userId))
    if (!(await verifyPassword(password, u.passwordHash))) {
      noteFailure(key)
      throw new HttpError(403, 'bad_password')
    }
    clearThrottle(key)
    return { code: await issueOwnerCode(db, req.auth.userId) }
  })
}
