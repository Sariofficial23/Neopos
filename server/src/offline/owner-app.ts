import { deflateRawSync } from 'node:zlib'
import { and, asc, count, desc, eq, gte, inArray, isNull, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { schema, type DB } from '../db/index.js'
import { buildSummary, reportApi, type ReportFilter, type SuspiciousCase } from '../routes/reports.js'
import { dayStartOf } from '../routes/settings.js'
import { businessDay, money, type Lang, type ReportWindow } from '../routes/telegram.js'
import { recipesOf } from '../stock.js'

/**
 * Окно владельца в Telegram (mini-app): сводка, подозрительные действия, смены, меню, склад, сотрудники.
 * Сервера у него нет: страница — просто оформление, а цифры касса кладёт в адрес кнопки после «#».
 * Эту часть адреса браузер на сайт не отправляет, поэтому продажи видят только владелец и Telegram.
 */
const PAGE = () => process.env.TELEGRAM_OWNER_APP?.trim() || 'https://neopos-panel.vercel.app/owner/index.html'

type Names = { uz: string; ru: string } | string | null
/** Номера полей всех строк — см. panel/public/owner/index.html */
type Period = [
  kind: 'd' | 'y' | 'w' | 'm' | 's',
  from: string,
  to: string,
  revenue: number,
  receipts: number,
  /** null — себестоимость не заполнена, прибыль посчитать нельзя */
  profit: number | null,
  expense: number,
  methods: number[][],
  dishes: number[][],
  people: number[][],
  /** Выручка по часам или дням, в тысячах: с какого часа (дня) и значения подряд */
  series: [first: number, values: number[]] | null,
]

/**
 * Сколько подробностей класть: у адреса кнопки есть предел, и если Telegram его не принял, берём следующую ступень.
 * only — остаётся сводка и тот раздел, который открывают.
 */
const LEVELS = [
  { dishes: 8, people: 8, name: 28, cases: 30, shifts: 14, stock: 20, series: true, only: false },
  { dishes: 5, people: 5, name: 22, cases: 12, shifts: 7, stock: 10, series: true, only: false },
  { dishes: 5, people: 5, name: 20, cases: 10, shifts: 5, stock: 10, series: true, only: true },
  { dishes: 0, people: 0, name: 14, cases: 0, shifts: 0, stock: 0, series: false, only: true },
]
export const LEVELS_COUNT = LEVELS.length

const DAY = 86_400_000
const TASHKENT = 5 * 3600_000
const plus = (day: string, days: number) => new Date(Date.parse(day + 'T00:00:00Z') + days * DAY).toISOString().slice(0, 10)
const when = (d: Date) => {
  const s = new Date(d.getTime() + TASHKENT).toISOString()
  return `${s.slice(8, 10)}.${s.slice(5, 7)} ${s.slice(11, 16)}`
}
const num = (v: unknown) => (typeof v === 'number' ? v : 0)

const UNITS = { ru: { pcs: 'шт', kg: 'кг', l: 'л' }, uz: { pcs: 'dona', kg: 'kg', l: 'l' } } as const
/** Что случилось — словами владельца, а не программы */
const KINDS: Record<string, [ru: string, uz: string]> = {
  void_after_bill: ['Удалено после счёта', 'Hisobdan keyin o‘chirildi'],
  void: ['Удалено блюдо', 'Taom o‘chirildi'],
  unsent: ['Стёрто до кухни', 'Oshxonagacha o‘chirildi'],
  cancel: ['Чек отменён', 'Chek bekor qilindi'],
  refund: ['Возврат чека', 'Chek qaytarildi'],
  reopen: ['Чек открыт повторно', 'Chek qayta ochildi'],
  unpaid: ['Чек закрыт без оплаты', 'Chek to‘lovsiz yopildi'],
  price_down: ['Снижена цена', 'Narx tushirildi'],
  discount: ['Большая скидка', 'Katta chegirma'],
  comp: ['Угощение', 'Mehmon qilindi'],
  service_down: ['Снижено обслуживание', 'Xizmat haqi kamaytirildi'],
  unlock: ['Снята блокировка чека', 'Chek blokdan chiqarildi'],
  cash_diff: ['Расхождение кассы', 'Kassa farqi'],
  card_diff: ['Расхождение по карте', 'Karta farqi'],
  open_diff: ['Расхождение на начало смены', 'Smena boshidagi farq'],
  cash_over: ['Взято больше, чем в кассе', 'Kassadagidan ko‘p olindi'],
  cash_out: ['Расход из кассы', 'Kassadan xarajat'],
  bill_late: ['Счёт выдан, но не оплачен', 'Hisob berilgan, to‘lanmagan'],
  debt: ['Закрыто в долг', 'Qarzga yopildi'],
  bill_again: ['Повторно напечатан счёт', 'Hisob qayta chop etildi'],
  reprint: ['Копия чека', 'Chek nusxasi'],
  clock: ['Перевод часов', 'Soat o‘zgartirildi'],
}
/** Отмена чека целиком тоже приходит как «стёрто до кухни», но без названия блюда. */
const kindOf = (c: SuspiciousCase, lang: Lang) => (KINDS[c.kind === 'unsent' && !c.data.name ? 'cancel' : c.kind] ?? [c.kind, c.kind])[lang === 'ru' ? 0 : 1]
/** Подробность одной строкой: блюдо, цена «было → стало», причина, кто разрешил. */
function detailOf({ kind, data: d }: SuspiciousCase, lang: Lang): string {
  const l10n = (v: unknown) => (v && typeof v === 'object' ? String((v as Record<string, unknown>)[lang] ?? '') : typeof v === 'string' ? v : '')
  const parts = [kind === 'debt' ? l10n(d.customer) : l10n(d.name)]
  if (parts[0] && num(d.qty) && num(d.qty) !== 1000) parts[0] += ` × ${num(d.qty) / 1000}`
  if (kind === 'price_down') parts.push(`${money(num(d.from))} → ${money(num(d.to))}`)
  if (kind === 'service_down') parts.push(`${String(d.serviceFrom ?? d.from)}% → ${String(d.serviceTo ?? d.to)}%`)
  if (kind === 'discount' && d.kind === 'percent') parts.push(`${num(d.value)}%`)
  if (kind === 'cash_out' || kind === 'cash_over') parts.push(l10n(d.category), l10n(d.note))
  if (kind === 'bill_late') parts.push(`${num(d.minutes)} ${lang === 'ru' ? 'мин назад' : 'daqiqa oldin'}`)
  parts.push(l10n(d.reason))
  if (typeof d.approvedBy === 'string') parts.push(`${lang === 'ru' ? 'разрешил' : 'ruxsat berdi'}: ${d.approvedBy}`)
  return parts.filter(Boolean).join(' · ')
}

type Tenant = { id: string; name: string; settings: unknown }
const T = {
  ru: { sum: 'сум', receipt: 'чек №', table: 'стол', bad: '⚠️ Подозрительные действия за 7 дней', calm: 'За 7 дней ничего подозрительного ✓', more: (n: number) => `…и ещё ${n}. Все — в окне отчётов.`, shifts: '🔒 Последние смены', noShifts: 'Смен ещё не было.', open: 'сейчас открыта', shift: 'Смена №', receipts: 'чеков', diff: 'Расхождение', same: 'Касса сошлась ✓', menu: '🍽 Что продаётся сегодня', empty: 'Продаж пока нет.', stopped: '⛔️ На стопе', stock: '📦 Склад', low: 'Заканчивается', enough: 'Всего хватает ✓', out: 'закончилось', days: (n: number) => (n < 1 ? 'меньше чем на день' : `примерно на ${n} дн.`), value: 'Товара на складе на', noStock: 'Учёт остатков не ведётся: он включается первым приходом товара.', staff: '👥 Сотрудники сегодня' },
  uz: { sum: 'so‘m', receipt: 'chek №', table: 'stol', bad: '⚠️ 7 kundagi shubhali amallar', calm: '7 kun ichida shubhali amal yo‘q ✓', more: (n: number) => `…va yana ${n} ta. Hammasi — hisobotlar oynasida.`, shifts: '🔒 So‘nggi smenalar', noShifts: 'Smena hali bo‘lmagan.', open: 'hozir ochiq', shift: 'Smena №', receipts: 'chek', diff: 'Farq', same: 'Kassa to‘g‘ri ✓', menu: '🍽 Bugun nima sotilyapti', empty: 'Savdo hali yo‘q.', stopped: '⛔️ Stopda', stock: '📦 Ombor', low: 'Tugayapti', enough: 'Hammasi yetarli ✓', out: 'tugadi', days: (n: number) => (n < 1 ? 'bir kunga ham yetmaydi' : `taxminan ${n} kunga yetadi`), value: 'Ombordagi mahsulot qiymati', noStock: 'Qoldiq hisobi yuritilmayapti: u birinchi kirimdan keyin yoqiladi.', staff: '👥 Bugungi xodimlar' },
} as const

export function ownerApp(db: DB) {
  const { receipts, shifts, users, products, stockMovements } = schema
  const startOf = (h: number) => (day: string) => new Date(Date.parse(day + 'T00:00:00Z') - TASHKENT + h * 3600_000)

  // ───────────── Данные разделов ─────────────

  const suspicious = async (tenant: Tenant) => {
    const h = dayStartOf(tenant.settings)
    return (await reportApi.suspicious?.(tenant.id, startOf(h)(plus(businessDay(h), -6)), new Date(Date.now() + 60_000))) ?? []
  }

  async function lastShifts(tenant: Tenant, limit: number) {
    const opener = alias(users, 'opener')
    const closer = alias(users, 'closer')
    const rows = await db
      .select({ id: shifts.id, number: shifts.number, openedAt: shifts.openedAt, closedAt: shifts.closedAt, expected: shifts.expectedCash, counted: shifts.countedCash, opener: opener.name, closer: closer.name })
      .from(shifts)
      .innerJoin(opener, eq(opener.id, shifts.openedBy))
      .leftJoin(closer, eq(closer.id, shifts.closedBy))
      .where(eq(shifts.tenantId, tenant.id))
      .orderBy(desc(shifts.openedAt))
      .limit(limit)
    if (!rows.length) return []
    const sums = await db
      .select({ id: receipts.shiftId, n: count(), sum: sql<number>`coalesce(sum(${receipts.total}), 0)::float8` })
      .from(receipts)
      .where(and(inArray(receipts.shiftId, rows.map((r) => r.id)), eq(receipts.status, 'closed')))
      .groupBy(receipts.shiftId)
    return rows.map((r) => ({ ...r, who: r.closer ?? r.opener, receipts: sums.find((s) => s.id === r.id)?.n ?? 0, revenue: sums.find((s) => s.id === r.id)?.sum ?? 0 }))
  }

  /** Остатки: сначала то, что закончилось, потом то, чего хватит меньше всего (по расходу за последнюю неделю). */
  async function stock(tenant: Tenant) {
    const [rows, recipes, used] = await Promise.all([
      db.select({ id: products.id, name: products.name, stock: products.stock, unit: products.unit, cost: products.cost }).from(products).where(and(eq(products.tenantId, tenant.id), eq(products.trackStock, true), isNull(products.deletedAt))),
      recipesOf(db, tenant.id),
      db
        .select({ id: stockMovements.productId, qty: sql<number>`-sum(${stockMovements.qty})::float8`, first: sql<number>`extract(epoch from min(${stockMovements.createdAt}))::float8` })
        .from(stockMovements)
        .where(and(eq(stockMovements.tenantId, tenant.id), inArray(stockMovements.kind, ['sale', 'cook']), gte(stockMovements.createdAt, new Date(Date.now() - 7 * DAY))))
        .groupBy(stockMovements.productId),
    ])
    const list = rows
      .filter((p) => !recipes.has(p.id))
      .map((p) => {
        const u = used.find((x) => x.id === p.id)
        const perDay = u && u.qty > 0 ? u.qty / Math.max(1, (Date.now() / 1000 - u.first) / 86_400) : 0
        /** На сколько дней хватит: 0 — закончилось, null — не расходуется */
        const days = p.stock <= 0 ? 0 : perDay ? Math.max(0.5, p.stock / perDay) : null
        return { ...p, days }
      })
      .sort((a, b) => (a.days ?? 1e9) - (b.days ?? 1e9))
    return { list, low: list.filter((p) => p.days !== null && p.days < 3), value: list.reduce((a, p) => a + (p.stock > 0 ? Math.round((p.stock * p.cost) / 1000) : 0), 0) }
  }

  const stopped = (tenant: Tenant) =>
    db.select({ name: products.name }).from(products).where(and(eq(products.tenantId, tenant.id), eq(products.stopped, true), eq(products.active, true), isNull(products.deletedAt))).orderBy(asc(products.sort)).limit(12)

  // ───────────── Окно ─────────────

  async function data(tenant: Tenant, lang: Lang, level: number, what: ReportWindow) {
    const limit = LEVELS[level]
    const h = dayStartOf(tenant.settings)
    const start = startOf(h)
    const today = businessDay(h)
    const now = Math.round(Date.now() / 60_000)
    const words: string[] = []
    /** Все слова лежат один раз, строки ссылаются на них номером; -1 — слова нет */
    const word = (n: Names, max = limit.name) => {
      const text = (typeof n === 'string' ? n : (n?.[lang] || n?.ru || '')).slice(0, max)
      if (!text) return -1
      const at = words.indexOf(text)
      return at >= 0 ? at : words.push(text) - 1
    }
    const ago = (d: Date) => now - Math.round(d.getTime() / 60_000)
    const caseRows = (list: SuspiciousCase[]) =>
      list.slice(0, limit.cases).map((c) => [ago(c.at), word(kindOf(c, lang), 40), word(c.userName), c.receiptNumber ?? 0, word(c.tableName), Math.round(c.amount), word(detailOf(c, lang), 70), c.weight >= 4 ? 1 : 0])

    async function period(kind: Period[0], from: string, to: string, filter: ReportFilter): Promise<Period> {
      const s = await buildSummary(db, tenant.id, filter)
      let series: Period[10] = null
      if (limit.series && s.totals.receipts) {
        if (kind === 'w' || kind === 'm') {
          const by = new Map(s.byDay.map((d) => [d.day, d.revenue]))
          const days = Math.round((Date.parse(to) - Date.parse(from)) / DAY) + 1
          series = [0, Array.from({ length: days }, (_, i) => Math.round((by.get(plus(from, i)) ?? 0) / 1000))]
        } else {
          // Часы идут от начала рабочего дня: ночь стоит после вечера, а не перед утром.
          const order = s.byHour.map((x) => ({ at: (x.hour - h + 24) % 24, revenue: x.revenue }))
          const first = Math.min(...order.map((x) => x.at))
          const last = Math.max(...order.map((x) => x.at))
          series = [(first + h) % 24, Array.from({ length: last - first + 1 }, (_, i) => Math.round((order.find((x) => x.at === first + i)?.revenue ?? 0) / 1000))]
        }
      }
      return [
        kind,
        from,
        to,
        s.totals.revenue,
        s.totals.receipts,
        s.totals.cost > 0 && s.totals.noCostAmount === 0 ? s.totals.net : null,
        s.cash.expense,
        s.byMethod.filter((m) => m.amount !== 0).map((m) => [word(m.name), m.amount]),
        s.byProduct.slice(0, limit.dishes).map((p) => [word(p.name), Math.round(p.qty / 100) / 10, p.amount]),
        s.byWaiter.slice(0, limit.people).map((w) => [word(w.name), w.receipts, w.revenue]),
        series,
      ]
    }

    const base = { v: 2, l: lang, n: tenant.name.slice(0, 40), t: now, w: words }
    if (what.shift !== undefined) {
      const [sh] = await db.select().from(shifts).where(and(eq(shifts.tenantId, tenant.id), eq(shifts.number, what.shift)))
      if (!sh) return null
      const p = await period('s', today, today, { shiftId: sh.id })
      const bad = (await reportApi.suspicious?.(tenant.id, sh.openedAt, sh.closedAt ? new Date(sh.closedAt.getTime() + 1000) : new Date())) ?? []
      return { ...base, p: [p], s: [sh.number, ago(sh.openedAt), sh.closedAt ? ago(sh.closedAt) : 0, sh.expectedCash ?? 0, sh.countedCash ?? 0], a: caseRows(bad), b: [bad.length, bad.length] }
    }

    const show = what.show ?? 'd'
    const periods = ([['d', today, today], ['y', plus(today, -1), plus(today, -1)], ['w', plus(today, -6), today], ['m', today.slice(0, 8) + '01', today]] as const).filter(([k]) => !limit.only || k === 'd' || k === show)
    const list: Period[] = []
    for (const [kind, from, to] of periods) list.push(await period(kind, from, to, { start: start(from), end: start(plus(to, 1)), dayStartHour: h }))
    const [open] = await db
      .select({ n: count(), sum: sql<number>`coalesce(sum(${receipts.total}), 0)::float8` })
      .from(receipts)
      .where(and(eq(receipts.tenantId, tenant.id), eq(receipts.status, 'open')))
    const has = (section: ReportWindow['show'], n: number) => n > 0 && (!limit.only || show === section)
    const bad = await suspicious(tenant)
    const units = UNITS[lang] as Record<string, string>
    const goods = has('stock', limit.stock) ? await stock(tenant) : null
    return {
      ...base,
      p: list,
      o: [open.n, open.sum],
      /** Подозрительных действий: сегодня и за 7 дней */
      b: [bad.filter((c) => c.at >= start(today)).length, bad.length],
      ...(has('bad', limit.cases) ? { a: caseRows(bad) } : {}),
      ...(has('shifts', limit.shifts)
        ? { h: (await lastShifts(tenant, limit.shifts)).map((s) => [s.number, ago(s.openedAt), s.closedAt ? ago(s.closedAt) : -1, s.revenue, s.receipts, s.expected ?? 0, s.counted ?? 0, word(s.who)]) }
        : {}),
      ...(goods
        ? { k: goods.list.slice(0, limit.stock).map((p) => [word(p.name), Math.round(p.stock / 100) / 10, word(units[p.unit] ?? p.unit), p.days === null ? -1 : Math.round(p.days * 10) / 10]), kv: [goods.value, goods.low.length, goods.list.length] }
        : {}),
      ...(has('menu', limit.dishes) ? { q: (await stopped(tenant)).map((p) => word(p.name)) } : {}),
    }
  }

  // ───────────── Тот же раздел коротким текстом: ответ бота ─────────────

  async function text(tenant: Tenant, lang: Lang, section: 'bad' | 'shifts' | 'menu' | 'stock' | 'staff'): Promise<string> {
    const L = T[lang]
    const h = dayStartOf(tenant.settings)
    const today = businessDay(h)
    if (section === 'bad') {
      const list = await suspicious(tenant)
      if (!list.length) return `${L.bad}\n\n${L.calm}`
      const lines = list.slice(0, 8).map((c) =>
        [`${c.weight >= 4 ? '🔴' : '🟡'} ${kindOf(c, lang)}${c.amount ? ` — ${money(c.amount)} ${L.sum}` : ''}`, [when(c.at), c.userName, c.receiptNumber && L.receipt + c.receiptNumber, c.tableName && `${L.table} ${c.tableName}`].filter(Boolean).join(' · '), detailOf(c, lang)].filter(Boolean).join('\n'),
      )
      return [`${L.bad}: ${list.length}`, ...lines, ...(list.length > 8 ? [L.more(list.length - 8)] : [])].join('\n\n')
    }
    if (section === 'shifts') {
      const list = await lastShifts(tenant, 5)
      if (!list.length) return `${L.shifts}\n\n${L.noShifts}`
      return [L.shifts, ...list.map((s) => {
        const diff = (s.counted ?? 0) - (s.expected ?? 0)
        return [`${L.shift}${s.number} · ${when(s.openedAt)} – ${s.closedAt ? when(s.closedAt) : L.open}`, `${money(s.revenue)} ${L.sum} (${L.receipts}: ${s.receipts}) · ${s.who}`, s.closedAt ? (diff ? `⚠️ ${L.diff}: ${diff > 0 ? '+' : '−'}${money(Math.abs(diff))} ${L.sum}` : L.same) : ''].filter(Boolean).join('\n')
      })].join('\n\n')
    }
    if (section === 'stock') {
      const s = await stock(tenant)
      if (!s.list.length) return `${L.stock}\n\n${L.noStock}`
      const units = UNITS[lang] as Record<string, string>
      const low = s.low.slice(0, 15).map((p) => `• ${p.name[lang]}: ${p.days ? `${String(Math.round(p.stock / 100) / 10).replace('.', ',')} ${units[p.unit] ?? ''} — ${L.days(Math.floor(p.days))}` : L.out}`)
      return [L.stock, low.length ? `${L.low}:\n${low.join('\n')}` : L.enough, `${L.value} ${money(s.value)} ${L.sum}`].join('\n\n')
    }
    const s = await buildSummary(db, tenant.id, { start: startOf(h)(today), end: startOf(h)(plus(today, 1)), dayStartHour: h })
    if (section === 'staff') return [L.staff, s.byWaiter.map((w) => `• ${w.name}: ${money(w.revenue)} ${L.sum} (${L.receipts}: ${w.receipts})`).join('\n') || L.empty].join('\n\n')
    const stop = await stopped(tenant)
    return [L.menu, s.byProduct.slice(0, 10).map((p, i) => `${i + 1}. ${p.name[lang]} × ${String(Math.round(p.qty / 100) / 10).replace('.', ',')} — ${money(p.amount)} ${L.sum}`).join('\n') || L.empty, ...(stop.length ? [`${L.stopped}: ${stop.map((p) => p.name[lang]).join(', ')}`] : [])].join('\n\n')
  }

  return {
    text,
    /** Адрес окна. what — какой раздел открыть первым или отчёт одной смены. */
    async url(tenant: Tenant, lang: Lang, level: number, what: ReportWindow = {}) {
      const body = await data(tenant, lang, level, what)
      if (!body) return null
      const { t: _, ...same } = body
      return {
        url: `${PAGE()}#${deflateRawSync(JSON.stringify(what.show ? { ...body, f: what.show } : body), { level: 9 }).toString('base64url')}`,
        /** Главные цифры: пока они те же, кнопку можно не обновлять */
        mark: JSON.stringify([same.p.map((p) => [p[1], p[3], p[4], p[6]]), 'o' in same ? same.o : 0, same.b]),
      }
    },
  }
}
