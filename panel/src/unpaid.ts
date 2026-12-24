import { useEffect, useState } from 'react'
import { api } from './api'

export type UnpaidBill = { id: string; number: number; tableName: string | null; waiterName: string | null; total: number; minutes: number }

/** Счета, которые выдали гостю давно, а оплаты нет. Обновляются сами раз в минуту. */
export function useUnpaidBills(on: boolean) {
  const [rows, setRows] = useState<UnpaidBill[]>([])
  useEffect(() => {
    if (!on) return
    let stale = false
    const load = () =>
      api<UnpaidBill[]>('/receipts/unpaid-bills')
        .then((r) => !stale && setRows(r))
        .catch(() => {
          /* временный обрыв связи: попробуем через минуту */
        })
    void load()
    const id = window.setInterval(() => void load(), 60_000)
    return () => {
      stale = true
      window.clearInterval(id)
    }
  }, [on])
  return on ? rows : []
}
