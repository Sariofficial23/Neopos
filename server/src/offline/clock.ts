import { uptime } from 'node:os'
import { max } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { checkThrottle, clearThrottle, HttpError, noteFailure } from '../auth.js'
import { schema, type DB } from '../db/index.js'
import { assertCardNotNeeded, findByKey, staffKey } from '../staffKey.js'

const MINUTE = 60_000
/** Настолько часы могут разойтись сами: поправка времени в Windows — не повод останавливать кассу. */
const TOLERANCE = 10 * MINUTE
/** Программа молчала дольше — просим сверить дату: пока компьютер был выключен, перевод часов вперёд иначе не заметить. */
const GAP = 3 * 24 * 60 * MINUTE

/** back — часы перевели назад, jump — вперёд во время работы, gap — программа долго не работала. */
export type ClockIssue = { kind: 'back' | 'jump' | 'gap'; expected: number }
export type ClockSource = { /** Часы Windows, мс */ wall: () => number; /** Время с включения компьютера, мс: перевод часов на него не влияет, сон — учитывается */ up: () => number }

const real: ClockSource = { wall: Date.now, up: () => uptime() * 1000 }

/**
 * Защита от перевода часов без интернета. Сервер помнит последний момент, когда он работал (в базе),
 * и сверяет часы Windows со временем работы компьютера. Не сошлось — касса и бэк-офис ждут:
 * либо поставят настоящее время, либо его подтвердит администратор. И то, и другое остаётся в журнале.
 */
export function clockGuard(app: FastifyInstance, db: DB, src: ClockSource = real) {
  const { clockGuard: table, tenants, auditLog } = schema
  let tenantId: string | null = null
  /** Последний момент, которому верим. */
  let seen: number | null = null
  /** Пара «часы Windows — время работы компьютера», снятая, когда часам верили. */
  let anchor: { wall: number; up: number } | null = null
  let issue: ClockIssue | null = null
  /** Что показывали неверные часы — для журнала. */
  let wrong = 0

  const trust = (now: number) => {
    anchor = { wall: now, up: src.up() }
    issue = null
  }

  /** Верны ли часы сейчас. Всё в памяти, поэтому вызывается на каждый запрос. */
  function check(): ClockIssue | null {
    const now = src.wall()
    if (!tenantId) return trust(now), null
    if (anchor) {
      const expected = anchor.wall + src.up() - anchor.up
      const off = now - expected
      if (Math.abs(off) > TOLERANCE) {
        issue = { kind: off < 0 ? 'back' : 'jump', expected }
        wrong = now
        // Настоящее время идёт и сейчас: перезапуск программы его не «забудет».
        seen = Math.max(seen ?? expected, expected)
        return issue
      }
      // Раз в час сверяемся заново, чтобы за недели не накопилась обычная погрешность часов.
      if (issue || src.up() - anchor.up > 60 * MINUTE) trust(now)
    } else {
      if (seen !== null && now < seen - TOLERANCE) issue = { kind: 'back', expected: seen }
      else if (seen !== null && now - seen > GAP) issue = { kind: 'gap', expected: seen }
      else trust(now)
      if (issue) return (wrong = now), issue
    }
    seen = Math.max(seen ?? now, now)
    return null
  }

  const save = async () => {
    if (!tenantId || seen === null) return
    const seenAt = new Date(seen)
    await db.insert(table).values({ id: 1, seenAt }).onConflictDoUpdate({ target: table.id, set: { seenAt } })
  }
  const note = (action: 'clock.changed' | 'clock.confirm', userId: string | null, was: ClockIssue, actual: number) =>
    db.insert(auditLog).values({
      // Перевод часов записываем настоящим временем, а не тем, что поставили.
      createdAt: new Date(action === 'clock.changed' ? was.expected : actual),
      tenantId: tenantId!,
      userId,
      action,
      suspicious: was.kind !== 'gap',
      data: { kind: was.kind, expected: new Date(was.expected).toISOString(), actual: new Date(actual).toISOString() },
    })

  let saved = -Infinity
  let noted = false
  async function tick() {
    if (!tenantId) tenantId = (await db.select({ id: tenants.id }).from(tenants).limit(1))[0]?.id ?? null
    const now = check()
    // Записываем сразу: перезапуск или возврат часов следа не уберёт.
    const fresh = now !== null && !noted
    noted = now !== null
    if (fresh && now.kind !== 'gap') await note('clock.changed', null, now, wrong)
    if (tenantId && (fresh || src.up() - saved >= MINUTE)) {
      saved = src.up()
      await save()
    }
  }

  let timer: NodeJS.Timeout | undefined
  /** Проверки идут по одной: подтверждение и сверка не должны записать одно и то же дважды. */
  let queue: Promise<unknown> = Promise.resolve()
  const inTurn = <T>(job: () => Promise<T>): Promise<T> => {
    const run = queue.then(job)
    queue = run.catch(() => {})
    return run
  }

  app.addHook('onReady', async () => {
    const [row] = await db.select({ seenAt: table.seenAt }).from(table).limit(1)
    // Обновились со старой версии: последний известный момент — последняя запись журнала.
    seen = (row?.seenAt ?? (await db.select({ at: max(auditLog.createdAt) }).from(auditLog))[0]?.at)?.getTime() ?? null
    await inTurn(tick)
    timer = setInterval(() => void inTurn(tick).catch((err) => app.log.error(err)), 5_000)
    timer.unref()
  })
  app.addHook('onClose', async () => {
    clearInterval(timer)
    check()
    await inTurn(save)
  })

  // Пока время неверное, ни одна продажа, смена или отчёт не попадут под чужую дату.
  const FREE = new Set(['/api/health', '/api/offline/state', '/api/offline/clock', '/api/offline/clock/confirm'])
  app.addHook('onRequest', async (req) => {
    const path = req.routeOptions.url
    if (path?.startsWith('/api/') && !FREE.has(path) && check()) throw new HttpError(409, 'clock_wrong')
  })

  const state = () => {
    const now = check()
    return { now: new Date(src.wall()).toISOString(), issue: now && { kind: now.kind, expected: new Date(now.expected).toISOString() } }
  }
  app.get('/api/offline/clock', async () => {
    await inTurn(tick)
    return state()
  })

  /** «Время верное»: назад — подтверждает администратор, вперёд и после перерыва — тот, кто открывает смену. */
  app.post('/api/offline/clock/confirm', async (req) => {
    const by = staffKey.parse(req.body)
    return inTurn(async () => {
      await tick()
      const was = check()
      if (!was || !tenantId) return state()
      checkThrottle('clock')
      const who = await findByKey(db, tenantId, by)
      if (!who) {
        noteFailure('clock')
        throw new HttpError(403, by.card ? 'bad_card' : 'bad_pin')
      }
      await assertCardNotNeeded(db, tenantId, by, who.user, 403)
      clearThrottle('clock')
      const need = was.kind === 'back' ? 'settings.edit' : 'shift.open_close'
      if (!who.role.isOwner && !who.role.permissions.includes(need)) throw new HttpError(403, 'clock_no_rights')
      const now = src.wall()
      trust(now)
      seen = now
      noted = false
      await save()
      await note('clock.confirm', who.user.id, was, now)
      return state()
    })
  })
}
