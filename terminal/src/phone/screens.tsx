import { useState } from 'react'
import { money, qtyText, serverNow, type Boot, type Lang, type OpenReceipt, type Receipt } from '../api'
import { Bottom, Head, Icon, NEXT, Pad, Warn, type T, type Table } from './parts'
import { linesTotal, type Draft, type Drafts, type JobView, type Line, type Sent } from './store'

// ───────────── Столы ─────────────

type HallProps = {
  boot: Boot
  t: T
  hallId: string
  setHallId: (id: string) => void
  receipts: OpenReceipt[]
  busyTables: string[]
  drafts: Drafts
  offline: boolean
  failed: Sent[]
  onFailed: (s: Sent) => void
  onTap: (t: Table, list: OpenReceipt[]) => void
  onLogout: () => void
}

export function Hall({ boot, t, hallId, setHallId, receipts, busyTables, drafts, offline, failed, onFailed, onTap, onLogout }: HallProps) {
  const hall = boot.halls.find((h) => h.id === hallId) ?? boot.halls[0]
  const redMs = (boot.tableRedMinutes ?? 0) * 60_000
  return (
    <main className="scr">
      <Head
        title={t('ph.tables')}
        right={
          <button className="who" onClick={onLogout} aria-label={`${t('logout')}: ${boot.user.name}`}>
            {boot.user.name}
            <Icon d="M14 4h6v16h-6M9 8l-4 4 4 4M5 12h11" />
          </button>
        }
      />
      {offline && <Warn text={t('ph.offline')} />}
      {failed.map((s) => (
        <button className="warn" key={s.id} onClick={() => onFailed(s)}>
          {t('table')} {s.tableName}: {t('ph.notPrintedLow')}
          <Icon d={NEXT} />
        </button>
      ))}
      {boot.halls.length > 1 && (
        <nav className="tabs">
          {boot.halls.map((h) => (
            <button key={h.id} className={h.id === hall?.id ? 'on' : ''} aria-pressed={h.id === hall?.id} onClick={() => setHallId(h.id)}>
              {h.name}
            </button>
          ))}
        </nav>
      )}
      <div className="bd">
        {!hall?.tables.length && <div className="empty">{t('noTables')}</div>}
        <div className="tg">
          {hall?.tables.map((tb) => {
            const list = receipts.filter((r) => r.tableId === tb.id)
            const mine = list.some((r) => r.waiterId === boot.user.userId)
            const taken = list.length > 0 || busyTables.includes(tb.id)
            const idle = Math.max(0, ...list.map((r) => serverNow() - new Date(r.lastItemAt ?? r.openedAt).getTime()))
            const late = redMs > 0 && idle > redMs
            const unsent = !!drafts[tb.id]
            const text = unsent
              ? t('ph.unsent')
              : late
                ? `${Math.floor(idle / 60_000)} ${t('min')}`
                : list.some((r) => r.billPrinted)
                  ? t('billPrintedTag')
                  : mine
                    ? money(list.reduce((a, r) => a + r.total, 0))
                    : taken
                      ? t('occupied')
                      : ''
            return (
              <button key={tb.id} className={`tb ${late ? 'h' : mine ? 'm' : taken ? 'o' : ''} ${unsent ? 'u' : ''}`} onClick={() => onTap(tb, list)}>
                <b>{tb.name}</b>
                {text && <small className="num">{text}</small>}
              </button>
            )
          })}
        </div>
      </div>
    </main>
  )
}

// ───────────── Стол: меню и заказ ─────────────

type TableView = {
  boot: Boot
  lang: Lang
  t: T
  title: string
  receipt: Receipt | null
  draft: Draft
  /** Всё, что касса ещё не подтвердила */
  fresh: Line[]
  total: number
  busy: boolean
  canSend: boolean
  warn: string
  sendText: string
  onBack: () => void
  onSend: () => void
}

const nameOf = (boot: Boot, lang: Lang, l: Line) => boot.products.find((p) => p.id === l.productId)?.name[lang] ?? '—'

export function Menu(v: TableView & { onAdd: (id: string) => void; onOrder: () => void }) {
  const { boot, lang, t, receipt, fresh, total } = v
  const [cat, setCat] = useState<string | null | undefined>(undefined)
  const cats: { id: string | null; name: string }[] = boot.categories.filter((c) => boot.products.some((p) => p.categoryId === c.id)).map((c) => ({ id: c.id, name: c.name[lang] }))
  if (boot.products.some((p) => !p.categoryId)) cats.push({ id: null, name: t('ph.other') })
  const current = cats.find((c) => c.id === cat) ?? cats[0]
  return (
    <main className="scr">
      <Head title={v.title} back={t('back')} onBack={v.onBack} right={total > 0 && `${money(total)} ${t('sum')}`} />
      {v.warn && <Warn text={v.warn} />}
      {fresh.length > 0 || receipt ? (
        <button className="chk num" onClick={v.onOrder}>
          <span className="chk-in">
            {fresh.map((l, i) => (
              <span className="chk-l" key={i}>
                <b>{qtyText(l.qty)}</b>
                <span>{nameOf(boot, lang, l)}</span>
                <span>{money(linesTotal(boot, [l]))}</span>
              </span>
            ))}
            {receipt && (
              <span className="chk-l mut">
                {t('ph.inOrder')}: {receipt.items.filter((i) => !i.voided).length}
              </span>
            )}
          </span>
          <Icon d={NEXT} />
        </button>
      ) : (
        <div className="chk-hint">{t('ph.pick')}</div>
      )}
      <nav className="tabs">
        {cats.map((c) => (
          <button key={c.id ?? ''} className={c === current ? 'on' : ''} aria-pressed={c === current} onClick={() => setCat(c.id)}>
            {c.name}
          </button>
        ))}
      </nav>
      <div className="bd" key={current?.id ?? ''}>
        <div className="pg">
          {boot.products
            .filter((p) => (p.categoryId ?? null) === (current?.id ?? null))
            .map((p) => {
              const qty = fresh.filter((l) => l.productId === p.id).reduce((a, l) => a + l.qty, 0)
              return (
                <button key={p.id} className={`pc ${qty ? 'in' : ''}`} disabled={p.stopped} onClick={() => v.onAdd(p.id)}>
                  <span className="pn">{p.name[lang]}</span>
                  <span className="num">{p.stopped ? t('ph.stopped') : money(p.price)}</span>
                  {qty > 0 && <em className="num">{qtyText(qty)}</em>}
                </button>
              )
            })}
        </div>
      </div>
      <footer className="ft">
        {v.canSend ? (
          <button className="bt" disabled={v.busy} onClick={v.onSend}>
            {v.sendText}
          </button>
        ) : (
          <button className="bt sec" disabled={!receipt} onClick={v.onOrder}>
            {t('ph.openOrder')}
          </button>
        )}
      </footer>
    </main>
  )
}

export function OrderView(v: TableView & { onChange: (index: number, by: number) => void; onComment: (index: number) => void; onBill: () => void }) {
  const { boot, lang, t, receipt, draft } = v
  const row = (key: string, name: string, sum: number, comment: string | null, qty: number) => (
    <div className="li" key={key}>
      <span className="n">
        {name}
        <small className="num">
          {money(sum)}
          {comment && ` · ${comment}`}
        </small>
      </span>
      <b className="num q">{qtyText(qty)}</b>
    </div>
  )
  const group = (label: string, sent: boolean) => {
    const items = receipt?.items.filter((i) => !i.voided && i.sent === sent) ?? []
    if (!items.length) return null
    return (
      <section>
        <div className="lab">{label}</div>
        {items.map((i) => row(i.id, i.name[lang], i.total, i.comment, i.qty))}
      </section>
    )
  }
  return (
    <main className="scr">
      <Head title={v.title} back={t('back')} onBack={v.onBack} right={receipt && `${t('ph.order')} №${receipt.number}`} />
      {v.warn && <Warn text={v.warn} />}
      <div className="bd">
        {v.fresh.length > 0 && <div className="lab">{t('ph.fresh')}</div>}
        {/* Касса не ответила: состав менять нельзя, иначе повтор был бы уже другим заказом */}
        {draft.out?.lines.map((l, i) => row(`out${i}`, nameOf(boot, lang, l), linesTotal(boot, [l]), l.comment, l.qty))}
        {draft.lines.map((l, i) => (
          <div className="li" key={i}>
            <button className="n" onClick={() => v.onComment(i)}>
              {nameOf(boot, lang, l)}
              <small className="num">
                {money(linesTotal(boot, [l]))} · <span className={l.comment ? '' : 'add'}>{l.comment ?? `+ ${t('comment')}`}</span>
              </small>
            </button>
            <span className="step num">
              <button onClick={() => v.onChange(i, -1000)} aria-label={`− ${nameOf(boot, lang, l)}`}>
                −
              </button>
              <b>{qtyText(l.qty)}</b>
              <button onClick={() => v.onChange(i, 1000)} aria-label={`+ ${nameOf(boot, lang, l)}`}>
                +
              </button>
            </span>
          </div>
        ))}
        {group(t('ph.onKassa'), false)}
        {group(t('ph.cooking'), true)}
      </div>
      <footer className="ft">
        <div className="sum">
          <span>{t('ph.total')}</span>
          <span className="num">
            {money(v.total)} {t('sum')}
          </span>
        </div>
        {v.canSend && (
          <button className="bt" disabled={v.busy} onClick={v.onSend}>
            {v.sendText}
          </button>
        )}
        {receipt && (
          <button className="bt sec" disabled={v.busy} onClick={v.onBill}>
            {t(receipt.billPrinted ? 'ph.billAgain' : 'ph.bill')}
          </button>
        )}
      </footer>
    </main>
  )
}

// ───────────── Отправлено ─────────────

type DoneProps = {
  title: string
  boot: Boot
  lang: Lang
  t: T
  busy: boolean
  jobs: { sent?: Sent; view?: JobView }[]
  onRetry: (ids: string[]) => void
  onClose: () => void
}

/** Что вышло в отделах. Заказ на кассе виден в любом случае — сюда смотрят, чтобы кухня его не пропустила. */
export function Done({ title, boot, lang, t, busy, jobs, onRetry, onClose }: DoneProps) {
  const rows = jobs.flatMap(({ sent, view }) =>
    (view?.parts ?? []).map((p) => {
      const isBill = p.key === 'bill'
      return {
        key: `${view!.id}:${p.key}`,
        isBill,
        error: p.error,
        name: isBill ? t('ph.billName') : (boot.departments.find((d) => d.id === p.key)?.name ?? t('ph.kitchen')),
        items: isBill ? '' : (sent?.items ?? []).filter((i) => i.dep === p.key).map((i) => `${i.name[lang]} ×${qtyText(i.qty)}`).join(', '),
      }
    }),
  )
  const bad = rows.filter((r) => r.error != null)
  const printing = jobs.some((j) => !j.view?.done)
  // Касса не взяла заказ за 8 секунд — значит, программа на главном компьютере закрыта.
  const stuck = jobs.some(({ view }) => view?.waiting && view.seconds >= 8)
  const onlyBill = rows.length > 0 && rows.every((r) => r.isBill)
  const hint = printing ? (stuck ? 'ph.kassaOff' : 'ph.printingHint') : !rows.length ? 'ph.noSlips' : onlyBill ? 'ph.billDone' : 'ph.allPrinted'
  const again = jobs.flatMap((j) => (j.view?.parts.some((p) => p.error != null) ? [j.view.id] : []))
  return (
    <main className="scr">
      <Head title={title} />
      {bad.length > 0 && <Warn text={`${t('ph.failTitle')}: ${bad.map((r) => r.name).join(', ')}. ${t('ph.failHint')}`} />}
      {!bad.length && stuck && <Warn text={t('ph.kassaOff')} />}
      <div className="bd">
        {!bad.length && (
          <>
            <div className={`ok ${printing ? 'wait' : ''}`}>
              <Icon d="M5 12.5l4.5 4.5L19 7.5" />
            </div>
            <h2>{t(onlyBill ? 'ph.billSent' : 'ph.sent')}</h2>
            <p>{t(stuck ? 'ph.noSlips' : hint)}</p>
          </>
        )}
        {rows.map((r) => (
          <div className="li" key={r.key}>
            <span className="n">
              {r.name}
              {r.items && <small>{r.items}</small>}
              {r.error && <small className="why">{r.error}</small>}
            </span>
            <b className={`pr ${r.error === null ? 'good' : r.error === undefined ? '' : 'bad'}`}>
              {t(r.error === null ? 'ph.printed' : r.error === undefined ? 'ph.printing' : 'ph.notPrinted')}
            </b>
          </div>
        ))}
      </div>
      <footer className="ft">
        {bad.length > 0 && (
          <button className="bt" disabled={busy || printing} onClick={() => onRetry(again)}>
            {t('ph.retry')}
          </button>
        )}
        <button className={`bt ${bad.length ? 'sec' : ''}`} onClick={onClose}>
          {t('ph.toTables')}
        </button>
      </footer>
    </main>
  )
}

// ───────────── Окна ─────────────

export function Guests({ t, onClose, onDone }: { t: T; onClose: () => void; onDone: (n: number) => void }) {
  const [n, setN] = useState('')
  return (
    <Bottom title={t('guestsPick')} close={t('ph.close')} onClose={onClose}>
      <div className="code num">{n || '1'}</div>
      <Pad onDigit={(d) => setN((v) => (v + d).replace(/^0+/, '').slice(0, 2))} onErase={() => setN((v) => v.slice(0, -1))} erase={t('ph.erase')} />
      <button className="bt" onClick={() => onDone(Number(n) || 1)}>
        {t('ph.next')}
      </button>
    </Bottom>
  )
}

export function Comment({ t, title, value, onClose, onSave }: { t: T; title: string; value: string; onClose: () => void; onSave: (v: string) => void }) {
  const [text, setText] = useState(value)
  return (
    <Bottom title={title} close={t('ph.close')} onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          onSave(text)
        }}
      >
        <input autoFocus maxLength={200} aria-label={t('comment')} placeholder={t('ph.commentHint')} value={text} onChange={(e) => setText(e.target.value)} />
        <button className="bt">{t('save')}</button>
      </form>
    </Bottom>
  )
}
