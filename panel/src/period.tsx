import { useEffect, useState } from 'react'
import { serverNow } from './api'
import { useI18n, type Key } from './i18n'

/** Время заведения — Ташкент (UTC+5, без летнего времени). */
const TZ = 'Asia/Tashkent'
const TZ_MS = 5 * 3600_000

/** Час начала рабочего дня заведения: до него ещё идёт вчерашний день. Приходит с сервера при входе. */
let dayStartHour = 6
export const setDayStartHour = (h: number | undefined) => {
  if (typeof h === 'number' && h >= 0 && h <= 12) dayStartHour = h
}

/** Дата «сегодня минус N дней» по времени и рабочему дню заведения, в виде ГГГГ-ММ-ДД. */
export const dayAgo = (n: number) => minus(new Date(serverNow() + TZ_MS - dayStartHour * 3_600_000).toISOString().slice(0, 10), n)
const minus = (day: string, n: number) => new Date(Date.parse(day) - n * 86_400_000).toISOString().slice(0, 10)

export type Period = { from: string; to: string }
export const todayPeriod = (): Period => ({ from: dayAgo(0), to: dayAgo(0) })

export const dateTime = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleString('ru-RU', { timeZone: TZ, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
    : '—'
export const timeOnly = (iso: string) => new Date(iso).toLocaleTimeString('ru-RU', { timeZone: TZ, hour: '2-digit', minute: '2-digit' })

export const fullTime = (at: string | number) =>
  new Date(at).toLocaleString('ru-RU', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })

/**
 * Период страницы. Бэк-офис может быть открыт сутками: начался новый рабочий день — «Сегодня», «Этот месяц»
 * и другие быстрые периоды сдвигаются сами. Третье значение растёт раз в минуту, пока в период входит сегодня:
 * по нему страница обновляет цифры.
 */
export function usePeriod(): [Period, (p: Period) => void, number] {
  const [state, setState] = useState(() => ({ period: todayPeriod(), today: dayAgo(0), beat: 0 }))
  useEffect(() => {
    const refresh = () =>
      setState((s) => {
        const today = dayAgo(0)
        if (today === s.today) return s.period.to === today ? { ...s, beat: s.beat + 1 } : s
        const was = presets(s.today).find((p) => minus(s.today, p.from) === s.period.from && minus(s.today, p.to) === s.period.to)
        const now = was && presets(today).find((p) => p.key === was.key)
        return { period: now ? { from: minus(today, now.from), to: minus(today, now.to) } : s.period, today, beat: s.beat + 1 }
      })
    const timer = window.setInterval(refresh, 60_000)
    window.addEventListener('focus', refresh)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', refresh)
    }
  }, [])
  return [state.period, (period) => setState((s) => ({ ...s, period })), state.beat]
}

/** Настоящее время сервера и границы рабочего дня: после полуночи «сегодня» — ещё вчерашняя дата. */
export function NowLine() {
  const { t } = useI18n()
  const [, tick] = useState(0)
  useEffect(() => {
    const timer = window.setInterval(() => tick((n) => n + 1), 5000)
    return () => window.clearInterval(timer)
  }, [])
  const [, m, d] = dayAgo(0).split('-')
  const [, m2, d2] = dayAgo(-1).split('-')
  return (
    <div className="text-sm text-slate-500" data-now>
      {t('nowIs')}: <b className="tabular-nums text-slate-900">{fullTime(serverNow())}</b>
      {dayStartHour > 0 && (
        <span className="tabular-nums">
          {' '}
          · {t('workDay')} {d}.{m}, {t('workDayTill')} {String(dayStartHour).padStart(2, '0')}:00 {d2}.{m2}
        </span>
      )}
    </div>
  )
}

/** Быстрые периоды, как в Clopos: границы считаются на момент показа (месяц меняется сам). */
function presets(today = dayAgo(0)): { key: Key; from: number; to: number }[] {
  const now = new Date(today)
  const dayOfMonth = now.getUTCDate()
  const prevMonthDays = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0)).getUTCDate()
  return [
    { key: 'pToday', from: 0, to: 0 },
    { key: 'pYesterday', from: 1, to: 1 },
    { key: 'p7', from: 6, to: 0 },
    { key: 'p30', from: 29, to: 0 },
    { key: 'pMonth', from: dayOfMonth - 1, to: 0 },
    { key: 'pPrevMonth', from: dayOfMonth - 1 + prevMonthDays, to: dayOfMonth },
  ]
}

/** Выбор периода: быстрые кнопки и две даты. Один на страницу, стоит над данными. */
export function PeriodPicker({ value, onChange }: { value: Period; onChange: (p: Period) => void }) {
  const { t } = useI18n()
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="inline-flex max-w-full overflow-x-auto rounded-xl bg-slate-200/70 p-1">
        {presets().map((p) => {
          const on = value.from === dayAgo(p.from) && value.to === dayAgo(p.to)
          return (
            <button
              key={p.key}
              type="button"
              aria-pressed={on}
              onClick={() => onChange({ from: dayAgo(p.from), to: dayAgo(p.to) })}
              className={`cursor-pointer whitespace-nowrap rounded-lg px-3 py-1.5 text-sm font-medium transition ${
                on ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {t(p.key)}
            </button>
          )
        })}
      </div>
      <input
        type="date"
        className="input w-auto"
        aria-label={t('pFrom')}
        value={value.from}
        max={value.to}
        onChange={(e) => e.target.value && onChange({ ...value, from: e.target.value })}
      />
      <span className="text-slate-400">—</span>
      <input
        type="date"
        className="input w-auto"
        aria-label={t('pTo')}
        value={value.to}
        min={value.from}
        max={dayAgo(0)}
        onChange={(e) => e.target.value && onChange({ ...value, to: e.target.value })}
      />
    </div>
  )
}
