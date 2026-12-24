import { useState, type FormEvent } from 'react'
import { api, ApiError, type L10n } from './api'
import { useI18n } from './i18n'
import { ErrorNote, Field, Modal } from './ui'

export type Unit = 'pcs' | 'kg' | 'l'
export type StockProduct = { id: string; type: string; name: L10n; category: L10n | null; price: number; cost: number; stock: number; trackStock: boolean; unit: Unit }
export type Stock = { products: StockProduct[]; value: number }

/** Единица склада и мелкая единица техкарты: рис лежит килограммами, а в блюдо идёт граммами. */
export const UNITS: Record<Unit, { big: { uz: string; ru: string }; small: { uz: string; ru: string } }> = {
  pcs: { big: { uz: 'dona', ru: 'шт' }, small: { uz: 'dona', ru: 'шт' } },
  kg: { big: { uz: 'kg', ru: 'кг' }, small: { uz: 'g', ru: 'г' } },
  l: { big: { uz: 'l', ru: 'л' }, small: { uz: 'ml', ru: 'мл' } },
}

/** 1500 → «1,5» */
export const showQty = (q: number) => (q / 1000).toLocaleString('ru-RU', { maximumFractionDigits: 3 }).replace('-', '−')
/** «1,5» → 1500; пусто или не число → null */
export const readQty = (s: string) => {
  const v = s.trim().replace(',', '.')
  return /^\d+(\.\d*)?$|^\.\d+$/.test(v) ? Math.round(Number(v) * 1000) : null
}
/** Оставляет в поле цифры и одну запятую с тремя знаками. */
export const cleanQty = (s: string) => {
  const [whole, ...rest] = s.replace(/\./g, ',').replace(/[^0-9,]/g, '').split(',')
  return whole.slice(0, 6) + (rest.length ? ',' + rest.join('').slice(0, 3) : '')
}
export const digits = (v: string, max = 9) => v.replace(/[^0-9]/g, '').slice(0, max)

const W = {
  add: { uz: 'Yangi ingredient', ru: 'Новый ингредиент' },
  edit: { uz: 'Ingredient', ru: 'Ингредиент' },
  unit: { uz: 'O‘lchov birligi', ru: 'Единица измерения' },
  cost: { uz: 'Xarid narxi, so‘m', ru: 'Цена закупки, сум' },
  costHint: { uz: '1 birlik uchun. Keyin kirimlar o‘zi yangilaydi.', ru: 'За единицу. Дальше её обновляют приходы.' },
} as const

/** Окно ингредиента: открывается со склада и прямо из техкарты. */
export function IngredientForm({ item, onClose, onSaved }: { item?: StockProduct; onClose: () => void; onSaved: (id: string) => void | Promise<void> }) {
  const { t, tErr, lang } = useI18n()
  const [name, setName] = useState<L10n>(item?.name ?? { uz: '', ru: '' })
  const [unit, setUnit] = useState<Unit>(item?.unit ?? 'kg')
  const [cost, setCost] = useState(item?.cost ? String(item.cost) : '')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  async function run(action: () => Promise<{ id?: string }>) {
    setBusy(true)
    setError(null)
    try {
      const r = await action()
      await onSaved(r.id ?? '')
    } catch (err) {
      setError(tErr(err instanceof ApiError ? err.code : 'internal'))
      setBusy(false)
    }
  }
  function submit(e: FormEvent) {
    e.preventDefault()
    const body = { name, unit, cost: Number(cost) || 0 }
    void run(() => (item ? api(`/ingredients/${item.id}`, { method: 'PATCH', body }) : api('/ingredients', { method: 'POST', body })))
  }

  return (
    <Modal title={item ? W.edit[lang] : W.add[lang]} onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t('nameUz')}>
            <input className="input" autoFocus required={!name.ru} maxLength={120} value={name.uz} onChange={(e) => setName({ ...name, uz: e.target.value })} />
          </Field>
          <Field label={t('nameRu')} hint={t('nameOneEnough')}>
            <input className="input" required={!name.uz} maxLength={120} value={name.ru} onChange={(e) => setName({ ...name, ru: e.target.value })} />
          </Field>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={W.unit[lang]}>
            <select className="input" value={unit} onChange={(e) => setUnit(e.target.value as Unit)}>
              <option value="kg">{t('unitKg')}</option>
              <option value="l">{t('unitL')}</option>
              <option value="pcs">{t('unitPcs')}</option>
            </select>
          </Field>
          <Field label={W.cost[lang]} hint={W.costHint[lang]}>
            <input className="input tabular-nums" inputMode="numeric" placeholder="0" value={cost} onChange={(e) => setCost(digits(e.target.value))} />
          </Field>
        </div>
        <ErrorNote text={error} />
        <div className="flex items-center justify-between gap-2">
          {item ? (
            <button type="button" className="btn btn-danger" disabled={busy} onClick={() => window.confirm(t('confirmDelete')) && void run(() => api(`/ingredients/${item.id}`, { method: 'DELETE' }))}>
              {t('delete')}
            </button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <button type="button" className="btn btn-ghost" onClick={onClose}>
              {t('cancel')}
            </button>
            <button className="btn btn-primary" disabled={busy}>
              {t('save')}
            </button>
          </div>
        </div>
      </form>
    </Modal>
  )
}
