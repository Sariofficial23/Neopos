import type { ReactNode } from 'react'
import type { Key } from '../i18n'

export type T = (k: Key) => string
export type Table = { id: string; name: string }

export const Icon = ({ d }: { d: string }) => (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d={d} />
  </svg>
)
export const NEXT = 'M9 5l7 7-7 7'

export function Head({ title, right, onBack, back }: { title: string; right?: ReactNode; onBack?: () => void; back?: string }) {
  return (
    <header className="hd">
      {onBack && (
        <button className="hd-back" onClick={onBack} aria-label={back}>
          <Icon d="M15 5l-7 7 7 7" />
        </button>
      )}
      <h1>{title}</h1>
      <span className="r num">{right}</span>
    </header>
  )
}

export const Warn = ({ text }: { text: string }) => (
  <div className="warn" role="alert">
    {text}
  </div>
)

/** Цифры одинаковые для ПИН-кода, кода подключения и числа гостей. */
export function Pad({ onDigit, onErase, erase }: { onDigit: (d: string) => void; onErase: () => void; erase: string }) {
  return (
    <div className="pad num">
      {[...'123456789'].map((d) => (
        <button type="button" key={d} onClick={() => onDigit(d)}>
          {d}
        </button>
      ))}
      <span />
      <button type="button" onClick={() => onDigit('0')}>
        0
      </button>
      <button type="button" className="e" onClick={onErase} aria-label={erase}>
        ⌫
      </button>
    </div>
  )
}

/** Окно, которое выезжает снизу. */
export function Bottom({ title, close, onClose, children }: { title: string; close: string; onClose: () => void; children: ReactNode }) {
  return (
    <div className="veil" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="sheet" role="dialog" aria-modal="true" aria-label={title}>
        <div className="sheet-h">
          <h2>{title}</h2>
          <button onClick={onClose} aria-label={close}>
            <Icon d="M6 6l12 12M18 6L6 18" />
          </button>
        </div>
        {children}
      </div>
    </div>
  )
}
