import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { qrMatrix } from '../../../terminal/src/qr'
import { api, ApiError } from '../api'
import { useI18n, type Key } from '../i18n'
import { Badge, ErrorNote, Field, Toggle } from '../ui'

type Notify = { sales: boolean; shift: boolean; suspicious: boolean; digest: boolean }
type State = {
  on: boolean
  status: 'off' | 'connecting' | 'ok' | 'no_internet' | 'bad_token' | 'conflict'
  bot: { name: string; username: string } | null
  notify: Notify
  digestAt: string
  digestToday: boolean
  links: { id: string; name: string }[]
}
const KINDS: [keyof Notify, Key][] = [
  ['sales', 'tgSales'],
  ['shift', 'tgShift'],
  ['suspicious', 'tgSuspicious'],
  ['digest', 'tgDigest'],
]
const PROBLEMS: Partial<Record<State['status'], Key>> = { no_internet: 'tgNoInternet', bad_token: 'tgTokenDead', conflict: 'tgConflict' }

function Qr({ text }: { text: string }) {
  const { size, path } = useMemo(() => {
    const m = qrMatrix(text)
    return { size: m.length + 8, path: m.flatMap((row, y) => row.map((on, x) => (on ? `M${x + 4} ${y + 4}h1v1h-1z` : ''))).join('') }
  }, [text])
  return (
    <svg data-tg-qr viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges" role="img" aria-label="QR" className="w-52 shrink-0 rounded-lg border border-slate-200 bg-white">
      <path d={path} fill="#000" />
    </svg>
  )
}

/** «Интернет и Telegram» офлайн-версии: выключатель, бот заведения и те, кому он пишет. Видит только владелец. */
export function InternetPage() {
  const { t, tErr } = useI18n()
  const [state, setState] = useState<State | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [token, setToken] = useState('')
  const [invite, setInvite] = useState<{ url: string; had: number } | null>(null)
  const [asked, setAsked] = useState<string | null>(null)

  const errText = useCallback((err: unknown) => tErr(err instanceof ApiError ? err.code : 'internal'), [tErr])
  useEffect(() => {
    let live = true
    const load = () =>
      api<State>('/offline/telegram')
        .then((s) => live && setState(s))
        .catch((err) => live && setError(errText(err)))
    void load()
    const timer = window.setInterval(load, 3000)
    return () => {
      live = false
      window.clearInterval(timer)
    }
  }, [errText])

  // Владелец нажал «Старт» в Telegram — QR-код больше не нужен.
  const linked = state?.links.length ?? 0
  useEffect(() => {
    if (invite && linked > invite.had) setInvite(null)
  }, [invite, linked])

  async function run(job: () => Promise<State | void>) {
    setBusy(true)
    setError(null)
    setAsked(null)
    try {
      const next = await job()
      if (next) setState(next)
    } catch (err) {
      setError(errText(err))
    } finally {
      setBusy(false)
    }
  }
  const put = (body: object) => run(() => api<State>('/offline/telegram', { method: 'PUT', body }))
  const connect = (e: FormEvent) => {
    e.preventDefault()
    void run(async () => {
      const next = await api<State>('/offline/telegram/bot', { method: 'POST', body: { token } })
      setToken('')
      return next
    })
  }
  const addOwner = () =>
    run(async () => {
      const { url } = await api<{ url: string }>('/offline/telegram/invite', { method: 'POST', body: {} })
      setInvite({ url, had: linked })
    })
  /** Удаление — вторым нажатием на ту же кнопку. */
  const remove = (key: string, path: string) => (asked === key ? void run(() => api<State>(path, { method: 'DELETE' })) : setAsked(key))

  const problem = state && PROBLEMS[state.status]
  return (
    <div className="mx-auto max-w-3xl">
      <h1 className="mb-5 text-2xl font-semibold">{t('navInternet')}</h1>
      {!state && !error && <div className="text-sm text-slate-500">{t('loading')}</div>}
      <div className="space-y-5">
        <ErrorNote text={error} />
        {state && (
          <section className="card p-5">
            <Toggle label={t('inetOn')} checked={state.on} disabled={busy} onChange={(on) => (setInvite(null), void put({ on }))} />
            <p className="mt-1 px-3 text-xs text-slate-500">{t('inetHint')}</p>
          </section>
        )}

        {state?.on && !state.bot && (
          <section className="card space-y-4 p-5">
            <h2 className="font-semibold">{t('tgConnect')}</h2>
            <ol className="list-decimal space-y-1 pl-5 text-sm text-slate-600">
              <li>{t('tgStep1')}</li>
              <li>{t('tgStep2')}</li>
              <li>{t('tgStep3')}</li>
            </ol>
            <form onSubmit={connect} className="space-y-4">
              <Field label={t('tgToken')}>
                <input className="input font-mono" type="password" required autoComplete="off" spellCheck={false} value={token} onChange={(e) => setToken(e.target.value)} />
              </Field>
              <button className="btn btn-primary" disabled={busy || !token.trim()}>
                {busy ? t('tgChecking') : t('tgConnectBtn')}
              </button>
            </form>
          </section>
        )}

        {state?.on && state.bot && (
          <>
            <section className="card space-y-4 p-5">
              <div className="flex flex-wrap items-center gap-3">
                <div className="min-w-0 flex-1">
                  <h2 className="truncate font-semibold">{state.bot.name}</h2>
                  <div className="text-sm text-slate-500">@{state.bot.username}</div>
                </div>
                <Badge tone={state.status === 'ok' ? 'green' : 'slate'}>{t(state.status === 'ok' ? 'tgOnline' : problem ? 'tgOffline' : 'tgConnecting')}</Badge>
                <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => remove('bot', '/offline/telegram/bot')}>
                  {t(asked === 'bot' ? 'tgSure' : 'tgRemoveBot')}
                </button>
              </div>
              {problem && <p className="text-sm font-medium text-amber-700">{t(problem)}</p>}
            </section>

            <section className="card space-y-4 p-5">
              <h2 className="font-semibold">{t('tgWho')}</h2>
              {state.links.length > 0 && (
                <ul className="divide-y divide-slate-100">
                  {state.links.map((l) => (
                    <li key={l.id} className="flex items-center gap-3 py-2">
                      <span className="min-w-0 flex-1 truncate text-sm">{l.name}</span>
                      <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => remove(l.id, `/offline/telegram/links/${l.id}`)}>
                        {t(asked === l.id ? 'tgSure' : 'tgRemove')}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {invite ? (
                <div className="flex flex-wrap items-center gap-5">
                  <Qr text={invite.url} />
                  <ol className="min-w-52 flex-1 list-decimal space-y-2 pl-5 text-sm text-slate-600">
                    <li>{t('tgScan1')}</li>
                    <li>{t('tgScan2')}</li>
                    <li>{t('tgScan3')}</li>
                  </ol>
                </div>
              ) : (
                <button type="button" className={`btn ${linked ? 'btn-ghost' : 'btn-primary'}`} disabled={busy} onClick={() => void addOwner()}>
                  {t(linked ? 'tgAddMore' : 'tgAddOwner')}
                </button>
              )}
            </section>

            <section className="card space-y-2 p-5">
              <h2 className="mb-2 font-semibold">{t('tgWhat')}</h2>
              {KINDS.map(([k, label]) => (
                <Toggle key={k} label={t(label)} checked={state.notify[k]} disabled={busy} onChange={(v) => void put({ notify: { ...state.notify, [k]: v } })} />
              ))}
              {state.notify.digest && (
                <div className="flex flex-wrap items-center gap-3 px-3 pt-1">
                  <input
                    key={state.digestAt}
                    className="input w-32"
                    type="time"
                    aria-label={t('tgDigestAt')}
                    defaultValue={state.digestAt}
                    disabled={busy}
                    onBlur={(e) => e.target.value && e.target.value !== state.digestAt && void put({ digestAt: e.target.value })}
                    onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
                  />
                  <span className="text-xs text-slate-500">{t(state.digestToday ? 'tgDigestToday' : 'tgDigestYesterday')}</span>
                </div>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  )
}
