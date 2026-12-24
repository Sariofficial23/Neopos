import { useEffect, useRef, useState } from 'react'
import type { Boot, Lang } from './api'
import { useCardScan } from './card'
import { Dialog } from './Dialogs'
import type { Key } from './i18n'

/** Что приложить к повторному запросу: причина и ПИН-код или карта администратора. */
export type Approval = { reason?: string; approvePin?: string; approveCard?: string }
export type ApprovalAsk = {
  title: string
  note?: string
  /** Спрашивать ПИН-код администратора */
  pin: boolean
  /** Спрашивать причину словами */
  reason: boolean
  /** Какие причины из справочника предложить кнопками */
  reasonKind?: 'void' | 'refund' | 'comp'
  error: string | null
  initialReason: string
  done: (a: Approval | null) => void
}

/** Подтверждение опасного действия: администратор вводит свой ПИН-код прямо на кассе, кассир пишет причину. */
export function ApproveDialog({ ask, boot, lang, t }: { ask: ApprovalAsk; boot: Boot; lang: Lang; t: (k: Key) => string }) {
  const [reason, setReason] = useState(ask.initialReason)
  const [pin, setPin] = useState('')
  /** Карту приложили раньше, чем написали причину */
  const [card, setCard] = useState('')
  const before = useRef(reason)
  const input = useRef<HTMLInputElement>(null)
  const ready = (!ask.reason || reason.trim().length >= 2) && (!ask.pin || !!card || pin.length >= 4)
  const chips = ask.reason ? boot.reasons.filter((r) => r.kind === (ask.reasonKind ?? 'void')) : []

  const submit = () => {
    if (ready) ask.done({ ...(ask.reason ? { reason: reason.trim() } : {}), ...(!ask.pin ? {} : card ? { approveCard: card } : { approvePin: pin }) })
  }
  useCardScan(
    ask.pin,
    (code) => {
      // Номер мог напечататься в поле причины — возвращаем её как была.
      const text = before.current
      setReason(text)
      setPin('')
      if (ask.reason && text.trim().length < 2) setCard(code)
      else ask.done({ ...(ask.reason ? { reason: text.trim() } : {}), approveCard: code })
    },
    () => (before.current = reason),
  )
  const press = (d: string) => {
    setCard('')
    setPin((v) => (v + d).slice(0, 6))
  }

  // Ловим клавиши раньше окон под этим: Esc не должен закрыть и их, а цифры — попасть в сумму оплаты.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = document.activeElement === input.current
      if (e.key === 'Escape') ask.done(null)
      else if (e.key === 'Enter') submit()
      else if (typing || !ask.pin) return
      else if (/^[0-9]$/.test(e.key)) press(e.key)
      else if (e.key === 'Backspace') setPin((v) => v.slice(0, -1))
      else return
      e.preventDefault()
      e.stopImmediatePropagation()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  })

  return (
    <div className="approve">
      <Dialog title={ask.title} onClose={() => ask.done(null)}>
        {ask.note && <div className="muted approve-note">{ask.note}</div>}
        {ask.reason && (
          <div className="field">
            <span>{t('approveReason')}</span>
            {chips.length > 0 && (
              <div className="quick">
                {chips.map((r) => (
                  <button key={r.id} type="button" className={reason === r.name[lang] ? 'on' : ''} onClick={() => setReason(r.name[lang])}>
                    {r.name[lang]}
                  </button>
                ))}
              </div>
            )}
            <input ref={input} className="input" maxLength={200} aria-label={t('approveReason')} placeholder={t('approveReasonHint')} value={reason} onChange={(e) => setReason(e.target.value)} />
          </div>
        )}
        {ask.pin && (
          <div className="approve-pin">
            <div className={card ? 'ok' : 'muted'}>{card ? t('cardAccepted') : t('approvePin')}</div>
            <div className="pin-dots" aria-label={`${pin.length}`}>
              {Array.from({ length: Math.max(4, pin.length) }, (_, i) => (
                <i key={i} className={i < pin.length ? 'on' : ''} />
              ))}
            </div>
            <div className="pin-pad">
              {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => (
                <button key={d} type="button" onClick={() => press(d)}>
                  {d}
                </button>
              ))}
              <button type="button" className="grey" aria-label="Backspace" onClick={() => setPin((v) => v.slice(0, -1))}>
                ⌫
              </button>
              <button type="button" onClick={() => press('0')}>
                0
              </button>
              <button type="button" className="grey" aria-label="Clear" onClick={() => setPin('')}>
                ✕
              </button>
            </div>
          </div>
        )}
        <div className="err" role="alert">
          {ask.error}
        </div>
        <button type="button" className="btn send wide" disabled={!ready} onClick={submit}>
          {t('approveDo')}
        </button>
      </Dialog>
    </div>
  )
}
