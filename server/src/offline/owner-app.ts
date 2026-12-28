import { deflateRawSync } from 'node:zlib'
import { and, count, eq, gte, lt, sql } from 'drizzle-orm'
import { schema, type DB } from '../db/index.js'
import { buildSummary, type ReportFilter } from '../routes/reports.js'
import { dayStartOf } from '../routes/settings.js'
import { businessDay, type Lang } from '../routes/telegram.js'

/**
 * Окно отчётов владельца в Telegram (mini-app). Сервера у него нет: страница — просто оформление,
 * а цифры касса кладёт в адрес кнопки после «#». Эту часть адреса браузер на сайт не отправляет,
 * поэтому продажи видят только владелец и Telegram.
 */
const PAGE = () => process.env.TELEGRAM_OWNER_APP?.trim() || 'https://neopos-panel.vercel.app/owner/index.html'

type Names = { uz: string; ru: string } | string | null
/** Номера полей периода — см. panel/public/owner/index.html */
type Period = [
  kind: 'd' | 'y' | 'w' | 'm' | 's',
  from: string,
  to: string,
  revenue: number,
  receipts: number,
  /** null — себестоимость не заполнена, прибыль посчитать нельзя */
  profit: number | null,
  expense: number,
  suspicious: number,
  methods: number[][],
  dishes: number[][],
  people: number[][],
  /** Выручка по часам или дням, в тысячах: с какого часа (дня) и значения подряд */
  series: [first: number, values: number[]] | null,
]

/** Сколько подробностей класть: у адреса кнопки есть предел, и если Telegram его не принял, берём следующую ступень. */
const LEVELS = [
  { dishes: 7, people: 6, name: 28, periods: 4, series: true },
  { dishes: 5, people: 4, name: 20, periods: 4, series: true },
  { dishes: 3, people: 3, name: 16, periods: 2, series: true },
  { dishes: 0, people: 0, name: 14, periods: 2, series: false },
]
export const LEVELS_COUNT = LEVELS.length

const DAY = 86_400_000
const TASHKENT = 5 * 3600_000
const plus = (day: string, days: number) => new Date(Date.parse(day + 'T00:00:00Z') + days * DAY).toISOString().slice(0, 10)

type Tenant = { id: string; name: string; settings: unknown }

export function ownerApp(db: DB) {
  const { auditLog, receipts, shifts } = schema

  async function data(tenant: Tenant, lang: Lang, level: number, shiftNumber?: number) {
    const limit = LEVELS[level]
    const h = dayStartOf(tenant.settings)
    const today = businessDay(h)
    const words: string[] = []
    const word = (n: Names) => {
      const text = (typeof n === 'string' ? n : (n?.[lang] || n?.ru || '')).slice(0, limit.name)
      const at = words.indexOf(text)
      return at >= 0 ? at : words.push(text) - 1
    }
    const start = (day: string) => new Date(Date.parse(day + 'T00:00:00Z') - TASHKENT + h * 3600_000)

    async function period(kind: Period[0], from: string, to: string, filter: ReportFilter, since: Date, until: Date): Promise<Period> {
      const [s, [bad]] = await Promise.all([
        buildSummary(db, tenant.id, filter),
        db.select({ n: count() }).from(auditLog).where(and(eq(auditLog.tenantId, tenant.id), eq(auditLog.suspicious, true), gte(auditLog.createdAt, since), lt(auditLog.createdAt, until))),
      ])
      let series: Period[11] = null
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
        bad.n,
        s.byMethod.filter((m) => m.amount !== 0).map((m) => [word(m.name), m.amount]),
        s.byProduct.slice(0, limit.dishes).map((p) => [word(p.name), Math.round(p.qty / 100) / 10, p.amount]),
        s.byWaiter.slice(0, limit.people).map((w) => [word(w.name), w.receipts, w.revenue]),
        series,
      ]
    }

    const base = { v: 1, l: lang, n: tenant.name.slice(0, 40), t: Math.round(Date.now() / 60_000), w: words }
    if (shiftNumber !== undefined) {
      const [sh] = await db.select().from(shifts).where(and(eq(shifts.tenantId, tenant.id), eq(shifts.number, shiftNumber)))
      if (!sh) return null
      const day = businessDay(h)
      const minutes = (d: Date | null) => (d ? Math.round(d.getTime() / 60_000) : 0)
      const p = await period('s', day, day, { shiftId: sh.id }, sh.openedAt, sh.closedAt ? new Date(sh.closedAt.getTime() + 1) : new Date())
      return { ...base, p: [p], s: [sh.number, minutes(sh.openedAt), minutes(sh.closedAt), sh.expectedCash ?? 0, sh.countedCash ?? 0] }
    }
    const by = (kind: Period[0], from: string, to: string) => {
      const [a, b] = [start(from), start(plus(to, 1))]
      return period(kind, from, to, { start: a, end: b, dayStartHour: h }, a, b)
    }
    const list: Period[] = []
    for (const [kind, from, to] of ([['d', today, today], ['y', plus(today, -1), plus(today, -1)], ['w', plus(today, -6), today], ['m', today.slice(0, 8) + '01', today]] as const).slice(0, limit.periods))
      list.push(await by(kind, from, to))
    const [open] = await db
      .select({ n: count(), sum: sql<number>`coalesce(sum(${receipts.total}), 0)::float8` })
      .from(receipts)
      .where(and(eq(receipts.tenantId, tenant.id), eq(receipts.status, 'open')))
    return { ...base, p: list, o: [open.n, open.sum] }
  }

  /** Адрес окна с отчётами. show — какой период открыть первым; shift — отчёт одной смены. */
  return async function url(tenant: Tenant, lang: Lang, level: number, o: { show?: 'd' | 'y' | 'm'; shift?: number } = {}) {
    const body = await data(tenant, lang, level, o.shift)
    if (!body) return null
    const { t, ...same } = body
    return {
      url: `${PAGE()}#${deflateRawSync(JSON.stringify(o.show ? { ...body, f: o.show } : body), { level: 9 }).toString('base64url')}`,
      /** Те же цифры — то же значение: по нему видно, нужно ли обновлять кнопку */
      mark: JSON.stringify(same),
    }
  }
}
