import { randomInt } from 'node:crypto'
import { and, asc, eq, gt, inArray, lt } from 'drizzle-orm'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { checkThrottle, clearThrottle, HttpError, makeAuthGuards, noteFailure } from '../auth.js'
import { schema, type DB } from '../db/index.js'
import type { PrintPart } from '../db/schema.js'
import { isOffline } from '../edition.js'
import { brandImages } from './brand.js'
import { listPrinters } from './finance.js'
import { printSettings } from './pos.js'
import { askGuestsOf } from './settings.js'

const { branches, departments, printJobs, saleTypes, tenants, terminals } = schema

type Tx = Parameters<Parameters<DB['transaction']>[0]>[0]
type Item = { id: string; departmentId: string | null }
type Receipt = { id: string; tableId: string | null; items: Item[] }

/** Действия с чеком, общие с кассой: права и проверки у телефона те же. */
type Pos<R extends Receipt> = {
  openReceipt: (tx: Tx, req: FastifyRequest, body: { tableId?: string | null; guests: number }) => Promise<R>
  addItem: (tx: Tx, req: FastifyRequest, id: string, body: { productId: string; qty: number; comment: string | null }) => Promise<void>
  loadOpen: (tx: Tx, req: FastifyRequest, id: string) => Promise<unknown>
  recalc: (tx: Tx, id: string) => Promise<unknown>
  sendItems: (tx: Tx, req: FastifyRequest, id: string) => Promise<{ receipt: R; sent: { id: string }[] }>
  billReceipt: (tx: Tx, req: FastifyRequest, id: string) => Promise<{ receipt: R; sentIds: string[]; copy: boolean }>
  fullReceipt: (tx: Tx | DB, tenantId: string, id: string) => Promise<R>
}

/** Сколько действует QR-код подключения телефона. */
const INVITE_MS = 10 * 60_000
/** Касса взяла задание и молчит дольше — считаем, что не напечатала. */
const PRINT_MS = 45_000
/** Задание старше этого само уже не печатается: кухне незачем вчерашний заказ (касса была выключена, базу восстановили из копии). */
const STALE_MS = 30 * 60_000
/** Сколько касса ждёт новый заказ в одном запросе. */
const WAIT_MS = 20_000
const KEEP_MS = 3 * 86_400_000
/** Главный терминал обменивался с облаком не позже этого — заведение работает через локальную сеть. */
const LOCAL_MS = 5 * 60_000

const uuid = z.string().uuid()
const idParam = z.object({ id: uuid })

/**
 * Телефоны официантов: подключение по QR, заказ одним запросом и печать через кассу.
 * Без интернета телефон работает с главным компьютером по Wi‑Fi, а печатает только он. Через интернет —
 * с облаком, а печатает касса в приложении для Windows (одна на заведение).
 */
export function phoneRoutes<R extends Receipt>(app: FastifyInstance, db: DB, pos: Pos<R>) {
  const { requirePos } = makeAuthGuards(db)
  const staff = { preHandler: requirePos }
  const cloud = !isOffline()
  /** Облако открыто всем, а не одной сети: код длиннее, чтобы его нельзя было подобрать за десять минут. */
  const codeLength = cloud ? 8 : 6

  /**
   * Заведение продаёт через свой главный терминал (локальная сеть): чеки ведёт он, облако их только получает.
   * Заказ, принятый облаком, на кассе не появился бы — честно отказываем.
   */
  async function assertCloudSells(conn: Tx | DB, tenantId: string) {
    if (!cloud) return
    const [t] = await conn
      .select({ id: terminals.id })
      .from(terminals)
      .where(and(eq(terminals.tenantId, tenantId), gt(terminals.syncAt, new Date(Date.now() - LOCAL_MS))))
      .limit(1)
    if (t) throw new HttpError(409, 'phones_local_net')
  }

  // ───────────── Подключение телефона ─────────────

  const invites = new Map<string, { tenantId: string; until: number }>()

  /** Подключает и отключает телефоны тот, кто ведёт кассу или настраивает заведение. */
  const manager = (req: FastifyRequest) => {
    if (!['shift.open_close', 'settings.edit'].some((p) => req.auth.role.permissions.includes(p))) throw new HttpError(403, 'no_permission')
  }

  app.post('/api/pos/phones/invite', staff, async (req) => {
    manager(req)
    await assertCloudSells(db, req.auth.tenantId)
    const now = Date.now()
    for (const [code, i] of invites) if (i.until < now) invites.delete(code)
    // Только цифры: код можно и набрать руками. От перебора защищает пауза после пяти ошибок.
    let code = ''
    do code = String(randomInt(10 ** codeLength)).padStart(codeLength, '0')
    while (invites.has(code))
    invites.set(code, { tenantId: req.auth.tenantId, until: now + INVITE_MS })
    return { code, seconds: INVITE_MS / 1000 }
  })

  app.post('/api/pos/phones/join', async (req) => {
    const { code } = z.object({ code: z.string().min(1).max(64) }).parse(req.body)
    const key = `phone:${req.ip}`
    checkThrottle(key)
    const invite = invites.get(code)
    if (!invite || invite.until < Date.now()) {
      noteFailure(key)
      throw new HttpError(401, 'phone_code_old')
    }
    clearThrottle(key)
    const { tenantId } = invite
    const row = await db.transaction(async (tx) => {
      const [branch] = await tx.select({ id: branches.id }).from(branches).where(eq(branches.tenantId, tenantId)).orderBy(asc(branches.createdAt)).limit(1)
      const names = (await tx.select({ name: terminals.name }).from(terminals).where(and(eq(terminals.tenantId, tenantId), eq(terminals.kind, 'phone')))).map((t) => t.name)
      let n = 1
      while (names.includes(String(n))) n++
      // Имя — только номер: слово «Телефон» касса пишет на языке сотрудника.
      const [t] = await tx
        .insert(terminals)
        .values({ tenantId, branchId: branch.id, name: String(n), code: crypto.randomUUID(), kind: 'phone', lastSeenAt: new Date() })
        .returning({ id: terminals.id, name: terminals.name })
      return t
    })
    return { deviceToken: app.jwt.sign({ kind: 'device', tid: tenantId, did: row.id }, { expiresIn: '3650d' }), name: row.name }
  })

  app.get('/api/pos/phones', staff, async (req) => {
    manager(req)
    const rows = await db
      .select({ id: terminals.id, name: terminals.name, lastSeenAt: terminals.lastSeenAt })
      .from(terminals)
      .where(and(eq(terminals.tenantId, req.auth.tenantId), eq(terminals.kind, 'phone')))
      .orderBy(asc(terminals.createdAt))
    return rows.map((t) => ({ ...t, online: !!t.lastSeenAt && Date.now() - t.lastSeenAt.getTime() < 2 * 60_000 }))
  })

  app.delete('/api/pos/phones/:id', staff, async (req) => {
    manager(req)
    const { id } = idParam.parse(req.params)
    const [row] = await db
      .delete(terminals)
      .where(and(eq(terminals.id, id), eq(terminals.tenantId, req.auth.tenantId), eq(terminals.kind, 'phone')))
      .returning({ id: terminals.id })
    if (!row) throw new HttpError(404, 'not_found')
    return { ok: true }
  })

  // ───────────── Заказ с телефона ─────────────

  type Job = typeof printJobs.$inferSelect

  /** Как задание видит телефон. Касса взяла его и пропала — это тоже «не напечатано». */
  const view = (j: Job) => {
    const lost = j.state === 'printing' && !!j.claimedAt && Date.now() - j.claimedAt.getTime() > PRINT_MS
    const stale = j.state === 'pending' && Date.now() - j.queuedAt.getTime() > STALE_MS
    const failed = lost || stale
    return {
      id: j.id,
      receiptId: j.receiptId,
      itemIds: j.itemIds,
      done: j.state === 'done' || failed,
      /** Касса ещё не взяла задание: программа на главном компьютере закрыта или занята */
      waiting: j.state === 'pending' && !stale,
      seconds: Math.round((Date.now() - j.queuedAt.getTime()) / 1000),
      parts: failed ? j.parts.map((p) => (p.error === undefined ? { ...p, error: '' } : p)) : j.parts,
    }
  }

  async function findJob(conn: Tx | DB, req: FastifyRequest, id: string) {
    const [j] = await conn.select().from(printJobs).where(eq(printJobs.id, id))
    if (j && (j.tenantId !== req.auth.tenantId || j.userId !== req.auth.userId)) throw new HttpError(404, 'not_found')
    return j
  }

  async function addJob(tx: Tx, req: FastifyRequest, id: string, receipt: R, itemIds: string[], bill?: { copy: boolean }) {
    const [t] = await tx.select({ settings: tenants.settings }).from(tenants).where(eq(tenants.id, req.auth.tenantId))
    const kitchen = printSettings(t.settings as Record<string, unknown>).kitchen
    const deps = kitchen ? [...new Set(receipt.items.filter((i) => itemIds.includes(i.id)).map((i) => i.departmentId ?? ''))] : []
    const parts: PrintPart[] = [...deps.map((key) => ({ key })), ...(bill ? [{ key: 'bill' }] : [])]
    await tx.delete(printJobs).where(lt(printJobs.createdAt, new Date(Date.now() - KEEP_MS)))
    const [job] = await tx
      .insert(printJobs)
      .values({ id, tenantId: req.auth.tenantId, receiptId: receipt.id, userId: req.auth.userId, lang: req.auth.lang === 'ru' ? 'ru' : 'uz', itemIds, parts, copy: bill?.copy ?? false, state: parts.length ? 'pending' : 'done' })
      .returning()
    return job
  }

  /** Одинаковый номер — это повтор того же запроса: заказ уже принят, второй раз на кухню он не уходит. */
  async function once(req: FastifyRequest, id: string, run: (tx: Tx) => Promise<{ receipt: R; job: Job }>) {
    const res = await db.transaction(async (tx) => {
      const old = await findJob(tx, req, id)
      if (old) return { receipt: await pos.fullReceipt(tx, req.auth.tenantId, old.receiptId), job: old }
      await assertCloudSells(tx, req.auth.tenantId)
      return run(tx)
    })
    wake(req.auth.tenantId)
    return { receipt: res.receipt, job: view(res.job) }
  }

  app.post('/api/pos/phone/order', staff, async (req) => {
    const body = z
      .object({
        id: uuid,
        receiptId: uuid.nullish(),
        tableId: uuid.nullish(),
        guests: z.number().int().min(1).max(200).default(1),
        items: z.array(z.object({ productId: uuid, qty: z.number().int().min(1).max(1_000_000), comment: z.string().trim().max(200).nullish() })).max(200),
      })
      .refine((b) => b.receiptId || b.tableId)
      .parse(req.body)
    return once(req, body.id, async (tx) => {
      const receiptId = body.receiptId ?? (await pos.openReceipt(tx, req, { tableId: body.tableId, guests: body.guests })).id
      await pos.loadOpen(tx, req, receiptId)
      for (const i of body.items) await pos.addItem(tx, req, receiptId, { productId: i.productId, qty: i.qty, comment: i.comment || null })
      await pos.recalc(tx, receiptId)
      const { receipt, sent } = await pos.sendItems(tx, req, receiptId)
      // Пустой заказ стол не занимает: всё откатывается.
      if (!sent.length) throw new HttpError(409, 'receipt_empty')
      return { receipt, job: await addJob(tx, req, body.id, receipt, sent.map((s) => s.id)) }
    })
  })

  app.post('/api/pos/phone/bill', staff, async (req) => {
    const body = z.object({ id: uuid, receiptId: uuid }).parse(req.body)
    return once(req, body.id, async (tx) => {
      const { receipt, sentIds, copy } = await pos.billReceipt(tx, req, body.receiptId)
      return { receipt, job: await addJob(tx, req, body.id, receipt, sentIds, { copy }) }
    })
  })

  app.get('/api/pos/phone/jobs/:id', staff, async (req) => {
    const job = await findJob(db, req, idParam.parse(req.params).id)
    if (!job) throw new HttpError(404, 'not_found')
    return view(job)
  })

  /** Повторить то, что не напечаталось. */
  app.post('/api/pos/phone/jobs/:id/retry', staff, async (req) => {
    const { id } = idParam.parse(req.params)
    const job = await db.transaction(async (tx) => {
      const old = await findJob(tx, req, id)
      if (!old) throw new HttpError(404, 'not_found')
      const v = view(old)
      if (!v.done || !v.parts.some((p) => p.error != null)) return old
      const parts = v.parts.map((p) => (p.error != null ? { key: p.key } : p))
      const [next] = await tx.update(printJobs).set({ parts, state: 'pending', queuedAt: new Date(), claimedAt: null }).where(eq(printJobs.id, id)).returning()
      return next
    })
    wake(req.auth.tenantId)
    return view(job)
  })

  // ───────────── Печать: касса ждёт заказы ─────────────
  // Без интернета адреса /api/print/* открыты только самому главному компьютеру (MAIN_ONLY в app.ts).
  // В облаке их может спросить любая касса заведения, но не телефон.

  type Waiter = { tenantId: string; wake: () => void }
  const waiting = new Set<Waiter>()
  const wake = (tenantId?: string) => {
    for (const w of [...waiting]) if (!tenantId || w.tenantId === tenantId) w.wake()
  }
  /**
   * Касс может быть несколько, а принтеры настроены на одной. Заказы берёт та, что взялась за печать первой;
   * пока она на связи, остальные ждут, а если её закрыли — заказ возьмёт следующая.
   */
  const printers = new Map<string, { terminalId: string; seen: number }>()
  const PRINTER_MS = WAIT_MS + 10_000
  function mayPrint(tenantId: string, terminalId: string) {
    const p = printers.get(tenantId)
    if (p && p.terminalId !== terminalId && Date.now() - p.seen < PRINTER_MS) return false
    printers.set(tenantId, { terminalId, seen: Date.now() })
    return true
  }
  let closing = false
  // Иначе сервер при выходе ждал бы, пока касса дождётся ответа.
  app.addHook('preClose', async () => {
    closing = true
    wake()
  })

  async function kassaOf(req: FastifyRequest) {
    let d: { kind?: string; tid: string; did?: string } | null = null
    try {
      d = app.jwt.verify(String(req.headers.authorization ?? '').replace(/^Bearer /, ''))
    } catch {
      /* ниже */
    }
    if (d?.kind !== 'device' || !d.did) throw new HttpError(401, 'device_not_activated')
    const [t] = await db
      .select({ active: terminals.active, kind: terminals.kind, blocked: tenants.blocked })
      .from(terminals)
      .innerJoin(tenants, eq(tenants.id, terminals.tenantId))
      .where(and(eq(terminals.id, d.did), eq(terminals.tenantId, d.tid)))
    if (!t?.active) throw new HttpError(401, 'device_not_activated')
    if (t.kind !== 'kassa' || t.blocked) throw new HttpError(403, 'forbidden')
    return { tenantId: d.tid, terminalId: d.did }
  }

  const claim = (tenantId: string) =>
    db
      .update(printJobs)
      .set({ state: 'printing', claimedAt: new Date() })
      .where(and(eq(printJobs.tenantId, tenantId), eq(printJobs.state, 'pending'), gt(printJobs.queuedAt, new Date(Date.now() - STALE_MS))))
      .returning()

  app.get('/api/print/next', async (req, reply) => {
    const { tenantId, terminalId } = await kassaOf(req)
    let gone = false
    const me: Waiter = { tenantId, wake: () => {} }
    // Ответ, а не соединение: через прокси хостинга одно соединение служит многим запросам.
    reply.raw.once('close', () => {
      gone = true
      me.wake()
    })
    const until = Date.now() + WAIT_MS
    let jobs: Job[] = []
    while (!gone && !closing) {
      // Сначала подписываемся, потом смотрим в базу: заказ между этими шагами не потеряется.
      let timer: NodeJS.Timeout | undefined
      const signal = new Promise<void>((resolve) => {
        me.wake = resolve
        waiting.add(me)
        timer = setTimeout(resolve, Math.max(0, until - Date.now()))
      })
      if (mayPrint(tenantId, terminalId)) jobs = await claim(tenantId)
      if (!jobs.length && Date.now() < until) await signal
      clearTimeout(timer)
      waiting.delete(me)
      if (jobs.length || Date.now() >= until) break
    }
    if (!jobs.length) return { jobs: [] }

    const [tenant] = await db.select({ name: tenants.name, settings: tenants.settings }).from(tenants).where(eq(tenants.id, tenantId))
    const settings = tenant.settings as Record<string, unknown>
    return {
      /** Всё, что нужно для бегунка и счёта: на главной кассе может никто не войти. */
      venue: {
        venue: tenant.name,
        print: printSettings(settings),
        printers: await listPrinters(db, tenantId),
        brand: await brandImages(db, tenantId),
        askGuests: askGuestsOf(settings),
        departments: await db.select({ id: departments.id, name: departments.name }).from(departments).where(eq(departments.tenantId, tenantId)),
        saleTypes: await db.select({ id: saleTypes.id, kind: saleTypes.kind, name: saleTypes.name, serviceBp: saleTypes.serviceBp }).from(saleTypes).where(eq(saleTypes.tenantId, tenantId)),
      },
      jobs: await Promise.all(
        jobs
          .sort((a, b) => a.queuedAt.getTime() - b.queuedAt.getTime())
          .map(async (j) => ({
            id: j.id,
            lang: j.lang,
            copy: j.copy,
            itemIds: j.itemIds,
            keys: j.parts.filter((p) => p.error === undefined).map((p) => p.key),
            receipt: await pos.fullReceipt(db, tenantId, j.receiptId),
          })),
      ),
    }
  })

  /** Касса отвечает по каждому отделу: null — напечатано, иначе текст ошибки. */
  app.post('/api/print/:id', async (req) => {
    const { tenantId } = await kassaOf(req)
    const { id } = idParam.parse(req.params)
    const { parts } = z.object({ parts: z.array(z.object({ key: z.string().max(64), error: z.string().max(500).nullable() })).max(100) }).parse(req.body)
    await db.transaction(async (tx) => {
      const [job] = await tx.select().from(printJobs).where(and(eq(printJobs.id, id), eq(printJobs.tenantId, tenantId), inArray(printJobs.state, ['printing', 'pending'])))
      if (!job) return
      const next = job.parts.map((p) => {
        const r = p.error === undefined && parts.find((x) => x.key === p.key)
        return r ? { ...p, error: r.error } : p
      })
      await tx.update(printJobs).set({ parts: next, state: next.every((p) => p.error !== undefined) ? 'done' : 'pending' }).where(eq(printJobs.id, id))
    })
    return { ok: true }
  })
}
