import { useEffect, useState } from 'react'
import { Dialog } from './Dialogs'
import type { Key } from './i18n'
import { desktop, type BackupState } from './print'

const when = (ms: number) => new Date(ms).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })

/** «Копии базы»: где лежат, когда сделаны, папка на флешке. Только на главном компьютере офлайн-версии. */
export function BackupDialog({ t, onClose }: { t: (k: Key) => string; onClose: () => void }) {
  const [state, setState] = useState<BackupState | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => void desktop?.backupStatus?.().then(setState), [])

  async function run(job: (() => Promise<BackupState>) | undefined) {
    if (!job) return
    setBusy(true)
    try {
      setState(await job())
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog title={t('bkTitle')} onClose={onClose}>
      <div className="muted" style={{ fontSize: 13 }}>
        {t('bkHint')}
      </div>
      {state?.folders.map((f) => (
        <div className="lan-box" key={f.dir}>
          <div className="lan-line">
            <span>{t(f.extra ? 'bkFlash' : 'bkComputer')}</span>
            <b className={f.error || !f.lastOk ? 'off' : 'ok'}>{f.error ? t('bkFailed') : f.lastOk ? when(f.lastOk) : t('bkNever')}</b>
          </div>
          {f.error && f.lastOk && (
            <div className="lan-line">
              <span>{t('bkLast')}</span>
              <b>{when(f.lastOk)}</b>
            </div>
          )}
          <div className="muted" style={{ fontSize: 12, overflowWrap: 'anywhere' }}>
            {f.dir}
          </div>
        </div>
      ))}
      {state && !state.folders.some((f) => f.extra) && <div className="err">{t('bkNoFlash')}</div>}
      <button className="btn send wide" disabled={busy || !state} onClick={() => void run(desktop?.backupNow)}>
        {busy ? '…' : t('bkNow')}
      </button>
      <button className="btn plain wide" disabled={busy || !state} onClick={() => void run(desktop?.backupChoose)}>
        {t('bkChoose')}
      </button>
    </Dialog>
  )
}
