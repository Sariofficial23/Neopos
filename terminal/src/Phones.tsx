import { useCallback, useEffect, useState } from 'react'
import { api } from './api'
import { useApp } from './app'
import { Dialog } from './Dialogs'
import { useNetState } from './LocalNet'
import { OFFLINE, ON_MAIN } from './offline'
import { desktop } from './print'
import { printsPhones, setPrintsPhones } from './PrintAgent'
import { qrMatrix } from './qr'

type PhoneRow = { id: string; name: string; online: boolean }

function Qr({ text }: { text: string }) {
  const m = qrMatrix(text)
  // Белые поля вокруг обязательны: без них камера код не находит.
  const n = m.length + 8
  return (
    <svg className="phones-qr" style={{ stroke: 'none' }} viewBox={`0 0 ${n} ${n}`} role="img" aria-label="QR" shapeRendering="crispEdges">
      <path fill="#fff" d={`M0 0h${n}v${n}H0z`} />
      <path fill="#000" d={m.flatMap((row, r) => row.map((on, c) => (on ? `M${c + 4} ${r + 4}h1v1h-1z` : ''))).join('')} />
    </svg>
  )
}

/** «Телефоны официантов»: QR-код для подключения и список подключённых. */
export function PhonesDialog({ onClose }: { onClose: () => void }) {
  const { t, fail } = useApp()
  const net = useNetState()
  const [code, setCode] = useState('')
  const [phones, setPhones] = useState<PhoneRow[]>([])
  const [host, setHost] = useState('')
  /** Телефон, который просят отключить: второе нажатие подтверждает */
  const [asked, setAsked] = useState('')
  const [printHere, setPrintHere] = useState(printsPhones)

  const load = useCallback(() => api<PhoneRow[]>('/pos/phones').then(setPhones), [])
  useEffect(() => {
    load().catch(fail)
    const timer = window.setInterval(() => load().catch(() => undefined), 3000)
    return () => window.clearInterval(timer)
    // fail меняется при каждой отрисовке кассы — перезапускать опрос из-за этого незачем.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load])

  // Код живёт 10 минут; пока окно открыто, он всегда свежий.
  useEffect(() => {
    const next = () =>
      api<{ code: string }>('/pos/phones/invite', { method: 'POST', body: {} })
        .then((r) => setCode(r.code))
        .catch(fail)
    void next()
    const timer = window.setInterval(next, 8 * 60_000)
    return () => window.clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // На главном компьютере может быть несколько сетей: телефон должен быть в той же, что и касса.
  const hosts = ON_MAIN ? (net?.addresses ?? []).filter((a) => !a.startsWith('169.254.')) : [window.location.hostname]
  const at = hosts.includes(host) ? host : hosts[0]
  const address = OFFLINE ? `${at}:${window.location.port}/phone` : `${window.location.host}/phone`

  const remove = async (id: string) => {
    if (asked !== id) return setAsked(id)
    try {
      await api(`/pos/phones/${id}`, { method: 'DELETE' })
      await load()
    } catch (err) {
      fail(err)
    }
  }

  return (
    <Dialog title={t('phones')} onClose={onClose}>
      {!at ? (
        <div className="muted">{ON_MAIN && !net ? t('loading') : t('phonesNoNet')}</div>
      ) : (
        code && (
          <div className="phones-join">
            <Qr text={`${window.location.protocol}//${address}#${code}`} />
            <ol>
              <li>{t('phonesStep1')}</li>
              <li>{t('phonesStep2')}</li>
              <li>{t('phonesStep3')}</li>
            </ol>
            <div className="lan-box">
              <div className="lan-line">
                <span>{t('phonesAddress')}</span>
                <b>{address}</b>
              </div>
              <div className="lan-line">
                <span>{t('phonesCode')}</span>
                <b className="num">{code}</b>
              </div>
            </div>
            {!OFFLINE &&
              (desktop ? (
                <label className="switch-row" style={{ gridColumn: '1 / -1' }}>
                  <span>{t('phonesPrintHere')}</span>
                  <input
                    type="checkbox"
                    role="switch"
                    className="switch"
                    checked={printHere}
                    onChange={(e) => {
                      setPrintHere(e.target.checked)
                      setPrintsPhones(e.target.checked)
                    }}
                  />
                </label>
              ) : (
                <div className="muted" style={{ gridColumn: '1 / -1' }}>
                  {t('phonesPrintApp')}
                </div>
              ))}
            {hosts.length > 1 && (
              <label className="field">
                <span>{t('phonesNet')}</span>
                <select className="input" value={at} onChange={(e) => setHost(e.target.value)}>
                  {hosts.map((h) => (
                    <option key={h}>{h}</option>
                  ))}
                </select>
              </label>
            )}
          </div>
        )
      )}
      {phones.length > 0 && (
        <>
          <h3 className="lan-h">
            {t('phonesList')} · {phones.length}
          </h3>
          <div className="lan-kassas">
            {phones.map((p) => (
              <div key={p.id} className={`lan-kassa ${p.online ? 'on' : ''}`}>
                <i aria-hidden="true" />
                <span className="lan-kassa-name">
                  {t('phone')} {p.name}
                </span>
                <b>{p.online ? t('phoneOnline') : t('phoneOffline')}</b>
                <button className="phones-off" onClick={() => void remove(p.id)}>
                  {t(asked === p.id ? 'phonesOffSure' : 'phonesOff')}
                </button>
              </div>
            ))}
          </div>
        </>
      )}
    </Dialog>
  )
}
