import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { api, ApiError, money, type Product } from '../api'
import { useI18n } from '../i18n'
import { cleanQty, digits, IngredientForm, readQty, UNITS, type Stock, type StockProduct } from '../stockUi'
import { ErrorNote, Field, Modal } from '../ui'

const W = {
  title: { uz: 'Texkarta', ru: 'Техкарта' },
  yield: { uz: 'Necha porsiyaga', ru: 'На сколько порций' },
  yieldHint: { uz: 'Masalan, qozon 50 porsiya bo‘lsa — 50 yozing va butun qozon masalliqlarini kiriting.', ru: 'Например, казан на 50 порций: напишите 50 и укажите продукты на весь казан.' },
  ingredient: { uz: 'Ingredient', ru: 'Ингредиент' },
  qty: { uz: 'Miqdori', ru: 'Количество' },
  sum: { uz: 'Summa', ru: 'Сумма' },
  choose: { uz: 'Ingredientni tanlang', ru: 'Выберите ингредиент' },
  create: { uz: '+ Yangi ingredient…', ru: '+ Новый ингредиент…' },
  addRow: { uz: 'Qator qo‘shish', ru: 'Добавить строку' },
  perPortion: { uz: '1 porsiya tannarxi', ru: 'Себестоимость порции' },
  profit: { uz: 'Foyda', ru: 'Прибыль' },
  gross: { uz: 'Og‘irlikni tozalashdan oldingi holatda yozing: ombordan shuncha chiqadi.', ru: 'Указывайте вес до чистки: столько уходит со склада.' },
  remove: { uz: 'Texkartani o‘chirish', ru: 'Убрать техкарту' },
  confirmRemove: { uz: 'Texkarta o‘chirilsinmi? Sotuvda ingredientlar ombordan chiqmaydi.', ru: 'Убрать техкарту? При продаже ингредиенты перестанут списываться.' },
} as const

type Line = { key: number; id: string; qty: string }

/** Мелкая единица: граммы и миллилитры — целые, штуки можно дробить (половина лимона). */
const parse = (p: StockProduct | undefined, s: string) => (p?.unit === 'pcs' ? readQty(s) : s ? Number(s) : null)
const print = (p: StockProduct | undefined, q: number) => (p?.unit === 'pcs' ? String(q / 1000).replace('.', ',') : String(q))

export function RecipeModal({ product, onClose, onSaved }: { product: Product; onClose: () => void; onSaved: () => void | Promise<void> }) {
  const { t, tErr, lang } = useI18n()
  const [stock, setStock] = useState<StockProduct[] | null>(null)
  const [portions, setPortions] = useState('1')
  const [lines, setLines] = useState<Line[]>([])
  const [creatingFor, setCreatingFor] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const errText = useCallback((err: unknown) => tErr(err instanceof ApiError ? err.code : 'internal'), [tErr])

  const loadStock = useCallback(async () => {
    const list = (await api<Stock>('/stock')).products.filter((p) => p.id !== product.id)
    // Сначала ингредиенты, ниже товары из меню: колу тоже можно положить в коктейль.
    list.sort((a, b) => Number(b.type === 'ingredient') - Number(a.type === 'ingredient') || a.name[lang].localeCompare(b.name[lang]))
    setStock(list)
    return list
  }, [product.id, lang])

  useEffect(() => {
    void (async () => {
      try {
        const [list, recipe] = await Promise.all([loadStock(), api<{ yield: number; items: { ingredientId: string; qty: number }[] }>(`/products/${product.id}/recipe`)])
        const by = new Map(list.map((p) => [p.id, p]))
        setPortions(String(recipe.yield / 1000))
        setLines(recipe.items.length ? recipe.items.map((i, key) => ({ key, id: i.ingredientId, qty: print(by.get(i.ingredientId), i.qty) })) : [{ key: 0, id: '', qty: '' }])
      } catch (err) {
        setError(errText(err))
      }
    })()
    // Загружаем один раз при открытии: смена языка не должна стереть введённое.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [product.id])

  const by = useMemo(() => new Map((stock ?? []).map((p) => [p.id, p])), [stock])
  const set = (key: number, patch: Partial<Line>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)))
  const sum = (l: Line) => ((parse(by.get(l.id), l.qty) ?? 0) * (by.get(l.id)?.cost ?? 0)) / 1000
  const filled = lines.filter((l) => l.id || l.qty)
  const ready = filled.filter((l) => l.id && (parse(by.get(l.id), l.qty) ?? 0) > 0)
  const count = Number(portions) || 0
  const cost = count ? Math.round(lines.reduce((a, l) => a + sum(l), 0) / count) : 0
  const valid = count > 0 && ready.length > 0 && ready.length === filled.length

  async function save(items: { ingredientId: string; qty: number }[]) {
    setBusy(true)
    setError(null)
    try {
      await api(`/products/${product.id}/recipe`, { method: 'PUT', body: { yield: (count || 1) * 1000, items } })
      await onSaved()
    } catch (err) {
      setError(errText(err))
      setBusy(false)
    }
  }
  function submit(e: FormEvent) {
    e.preventDefault()
    if (valid) void save(ready.map((l) => ({ ingredientId: l.id, qty: parse(by.get(l.id), l.qty)! })))
  }

  const cols = 'sm:grid-cols-[minmax(0,1fr)_150px_100px_28px]'
  return (
    <>
      <Modal title={`${W.title[lang]}: ${product.name[lang]}`} onClose={() => creatingFor === null && onClose()} wide>
        {!stock ? (
          error ? <ErrorNote text={error} /> : <div className="text-sm text-slate-500">{t('loading')}</div>
        ) : (
          <form onSubmit={submit} className="space-y-4">
            <Field label={W.yield[lang]} hint={W.yieldHint[lang]}>
              <input className="input max-w-32 tabular-nums" inputMode="numeric" value={portions} onChange={(e) => setPortions(digits(e.target.value, 4))} />
            </Field>
            <div className="space-y-2">
              <div className={`hidden gap-2 text-xs font-medium uppercase tracking-wide text-slate-500 sm:grid ${cols}`}>
                <span>{W.ingredient[lang]}</span>
                <span>{W.qty[lang]}</span>
                <span className="text-right">{W.sum[lang]}</span>
              </div>
              {lines.map((l) => {
                const p = by.get(l.id)
                const taken = new Set(lines.filter((x) => x.key !== l.key).map((x) => x.id))
                return (
                  <div key={l.key} data-recipe-line className={`grid gap-2 sm:items-center ${cols}`}>
                    <select
                      className="input"
                      aria-label={W.ingredient[lang]}
                      value={l.id}
                      onChange={(e) => (e.target.value === 'new' ? setCreatingFor(l.key) : set(l.key, { id: e.target.value, ...(by.get(e.target.value)?.unit !== p?.unit ? { qty: '' } : {}) }))}
                    >
                      <option value="">{W.choose[lang]}</option>
                      <option value="new">{W.create[lang]}</option>
                      {stock
                        .filter((x) => !taken.has(x.id))
                        .map((x) => (
                          <option key={x.id} value={x.id}>
                            {x.name[lang]}
                          </option>
                        ))}
                    </select>
                    <span className="flex items-center gap-2">
                      <input
                        className="input tabular-nums"
                        inputMode="decimal"
                        aria-label={W.qty[lang]}
                        value={l.qty}
                        onChange={(e) => set(l.key, { qty: p?.unit === 'pcs' ? cleanQty(e.target.value) : digits(e.target.value, 8) })}
                      />
                      <span className="w-9 shrink-0 text-sm text-slate-500">{p ? UNITS[p.unit].small[lang] : ''}</span>
                    </span>
                    <span className="text-right text-sm tabular-nums">{money(Math.round(sum(l)))}</span>
                    <button
                      type="button"
                      className="cursor-pointer text-lg text-slate-400 hover:text-red-600"
                      aria-label={t('delete')}
                      onClick={() => setLines((ls) => (ls.length > 1 ? ls.filter((x) => x.key !== l.key) : [{ key: l.key, id: '', qty: '' }]))}
                    >
                      ×
                    </button>
                  </div>
                )
              })}
              <button
                type="button"
                className="cursor-pointer text-sm font-medium text-brand-600 hover:underline"
                onClick={() => setLines((ls) => [...ls, { key: Math.max(...ls.map((x) => x.key)) + 1, id: '', qty: '' }])}
              >
                + {W.addRow[lang]}
              </button>
              <p className="text-xs text-slate-500">{W.gross[lang]}</p>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-slate-50 px-4 py-3 text-sm">
              <span>
                {W.perPortion[lang]}: <b className="text-base tabular-nums">{money(cost)}</b>
              </span>
              <span>
                {t('price')}: <b className="tabular-nums">{money(product.price)}</b>
              </span>
              <span>
                {W.profit[lang]}: <b className={`tabular-nums ${product.price < cost ? 'text-red-600' : 'text-emerald-700'}`}>{money(product.price - cost)}</b>
              </span>
            </div>
            <ErrorNote text={error} />
            <div className="flex items-center justify-between gap-2">
              {product.hasRecipe ? (
                <button type="button" className="btn btn-danger" disabled={busy} onClick={() => window.confirm(W.confirmRemove[lang]) && void save([])}>
                  {W.remove[lang]}
                </button>
              ) : (
                <span />
              )}
              <div className="flex gap-2">
                <button type="button" className="btn btn-ghost" onClick={onClose}>
                  {t('cancel')}
                </button>
                <button className="btn btn-primary" disabled={busy || !valid}>
                  {t('save')}
                </button>
              </div>
            </div>
          </form>
        )}
      </Modal>
      {creatingFor !== null && (
        <IngredientForm
          onClose={() => setCreatingFor(null)}
          onSaved={async (id) => {
            await loadStock()
            set(creatingFor, { id, qty: '' })
            setCreatingFor(null)
          }}
        />
      )}
    </>
  )
}
