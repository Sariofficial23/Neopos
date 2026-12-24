import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { api, ApiError, device, type Lang } from './api'
import { Activate, LangPick } from './Auth'
import type { Key } from './i18n'
import { ON_MAIN } from './offline'
import { desktop } from './print'

type Props = { t: (k: Key) => string; tErr: (c: string) => string; lang: Lang; setLang: (l: Lang) => void; onDone: () => void }

/** Офлайн-версия без токена кассы: первый запуск — настройка, иначе — обычное подключение по паролю терминала. */
export function OfflineStart(p: Props) {
  const [setUp, setSetUp] = useState<boolean | null>(null)
  useEffect(() => {
    let timer = 0
    const load = () =>
      api<{ setUp: boolean }>('/offline/state', { as: 'none' })
        .then((s) => setSetUp(s.setUp))
        .catch(() => {
          timer = window.setTimeout(load, 2000)
        })
    void load()
    return () => window.clearTimeout(timer)
  }, [])

  if (setUp === null)
    return (
      <div className="center">
        <div className="card glass">
          <div className="sub">{p.t('loading')}</div>
        </div>
      </div>
    )
  // Настраивать заведение можно только на самом главном компьютере.
  if (!setUp && ON_MAIN) return <FirstRun {...p} />
  return <Activate {...p} />
}

function FirstRun({ t, tErr, lang, setLang, onDone }: Props) {
  const [form, setForm] = useState({ venue: '', name: '', login: 'admin', password: '', pin: '' })
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [join, setJoin] = useState(false)
  const [code, setCode] = useState('')

  async function submit(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      const terminal = lang === 'ru' ? 'Касса 1' : 'Kassa 1'
      const res = await api<{ deviceToken: string; recoveryCode: string }>('/offline/setup', { method: 'POST', body: { ...form, terminal, lang }, as: 'none' })
      device.set(res.deviceToken)
      // Бэк-офис открывается с того же адреса: пусть сразу будет на выбранном языке.
      localStorage.setItem('neopos.lang', lang)
      setCode(res.recoveryCode)
    } catch (err) {
      setError(tErr(err instanceof ApiError ? err.code : 'internal'))
    } finally {
      setBusy(false)
    }
  }

  async function restore() {
    setBusy(true)
    setError('')
    const res = await desktop!.backupRestore!().catch(() => ({ ok: false, error: 'failed' }))
    // При успехе программа сама откроет кассу с восстановленной базой.
    if (res.ok) return
    setBusy(false)
    if (res.error !== 'cancelled') setError(t(res.error === 'bad_backup' ? 'bkBad' : 'lanErr.failed'))
  }

  // Код показываем один раз: в программе хранится только его отпечаток.
  if (code)
    return (
      <div className="center" data-scene="ocean">
        <div className="card glass">
          <div className="brand">{t('rcTitle')}</div>
          <div className="recovery-code">{code}</div>
          <div className="muted">{t('rcHint')}</div>
          <button className="btn send wide" onClick={onDone}>
            {t('rcSaved')}
          </button>
        </div>
      </div>
    )

  if (join) return <JoinMain t={t} onBack={() => setJoin(false)} />

  const field = (key: keyof typeof form, label: Key, extra: React.InputHTMLAttributes<HTMLInputElement>, hint?: ReactNode) => (
    <label className={key === 'venue' ? 'field full' : 'field'}>
      <span>{t(label)}</span>
      <input className="input" required autoComplete="off" spellCheck={false} value={form[key]} onChange={(e) => setForm({ ...form, [key]: e.target.value })} {...extra} />
      {hint}
    </label>
  )

  return (
    <div className="center" data-scene="ocean">
      <form className="card glass setup" onSubmit={submit}>
        <div className="brand">
          <img src={`${import.meta.env.BASE_URL}brand/neopos.webp`} alt="NeoPos" />
        </div>
        <div className="sub">{t('setupHint')}</div>
        {field('venue', 'setupVenue', { autoFocus: true, minLength: 2, maxLength: 80 })}
        {field('name', 'setupName', { minLength: 2, maxLength: 80 })}
        {field('login', 'setupLogin', { minLength: 3, maxLength: 32, autoCapitalize: 'none', onChange: (e) => setForm({ ...form, login: e.target.value.toLowerCase().replace(/[^a-z0-9._-]/g, '') }) })}
        {field('password', 'setupPassword', { type: 'password', autoComplete: 'new-password', minLength: 8, maxLength: 200 })}
        {field('pin', 'setupPin', {
          className: 'input num',
          inputMode: 'numeric',
          pattern: '[0-9]{4}',
          maxLength: 4,
          onChange: (e) => setForm({ ...form, pin: e.target.value.replace(/\D/g, '') }),
        })}
        {error && (
          <div className="err" role="alert">
            {error}
          </div>
        )}
        <button className="btn send wide" disabled={busy}>
          {busy ? '…' : t('setupStart')}
        </button>
        {desktop?.netLanFind && (
          <button type="button" className="btn plain wide" onClick={() => setJoin(true)}>
            {t('setupJoin')}
          </button>
        )}
        {desktop?.backupRestore && (
          <button type="button" className="btn plain wide" disabled={busy} onClick={() => void restore()}>
            {t('bkRestore')}
          </button>
        )}
        <LangPick lang={lang} setLang={setLang} />
      </form>
    </div>
  )
}

/** Вторая и следующие кассы: найти главный компьютер в сети заведения или ввести его адрес. */
function JoinMain({ t, onBack }: { t: Props['t']; onBack: () => void }) {
  const [found, setFound] = useState<{ ip: string }[] | null>(null)
  const [host, setHost] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function search() {
    setFound(null)
    setError('')
    setBusy(true)
    try {
      setFound(await desktop!.netLanFind!())
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => void search(), [])

  async function connect(ip: string) {
    setBusy(true)
    setError('')
    const res = await desktop!.netLanOn!(ip).catch(() => ({ ok: false, error: 'failed' }))
    // При успехе программа сама откроет кассу с главного компьютера.
    if (res.ok) return
    setBusy(false)
    setError(t(res.error === 'not_found' ? 'lanErr.not_found' : 'lanErr.failed'))
  }

  return (
    <div className="center" data-scene="ocean">
      <div className="card glass">
        <div className="brand">{t('lanJoinTitle')}</div>
        {busy && <div className="muted">{t('lanSearching')}</div>}
        {found && !found.length && <div className="muted">{t('lanNotFound')}</div>}
        {found?.map((f) => (
          <button key={f.ip} className="btn send wide" disabled={busy} onClick={() => void connect(f.ip)}>
            {t('lanJoin')} · {f.ip}
          </button>
        ))}
        <div className="lan-manual">
          <input className="input num" placeholder="192.168.1.10" value={host} onChange={(e) => setHost(e.target.value.replace(/[^0-9.]/g, '').slice(0, 15))} />
          <button className="btn plain" disabled={busy || !/^[0-9]+(\.[0-9]+){3}$/.test(host)} onClick={() => void connect(host)}>
            {t('lanJoin')}
          </button>
        </div>
        <div className="err" role="alert">
          {error}
        </div>
        <button className="btn plain wide" disabled={busy} onClick={() => void search()}>
          {t('lanSearch')}
        </button>
        <button className="btn plain wide" onClick={onBack}>
          {t('setupBack')}
        </button>
      </div>
    </div>
  )
}
