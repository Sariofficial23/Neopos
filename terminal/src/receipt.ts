/**
 * Вид чека гостю. Один и тот же код печатает чек на кассе и рисует его в разделе «Шаблон чека» бэк-офиса,
 * поэтому на бумаге выходит ровно то, что владелец видел на экране. Файл ни от чего не зависит.
 */

export const RECEIPT_TEMPLATES = ['classic', 'modern', 'compact', 'table'] as const
export const RECEIPT_FONTS = ['courier', 'consolas', 'arial', 'verdana', 'georgia'] as const
export const RECEIPT_SIZES = ['small', 'normal', 'large'] as const
export type ReceiptStyle = {
  template: (typeof RECEIPT_TEMPLATES)[number]
  font: (typeof RECEIPT_FONTS)[number]
  size: (typeof RECEIPT_SIZES)[number]
  logo: boolean
  venue: boolean
  address: boolean
  phone: boolean
  table: boolean
  client: boolean
  /** Цена за штуку рядом с количеством */
  price: boolean
}
export const DEFAULT_RECEIPT_STYLE: ReceiptStyle = { template: 'classic', font: 'courier', size: 'normal', logo: false, venue: true, address: true, phone: true, table: true, client: true, price: true }

type Lang = 'uz' | 'ru'
type Name = { uz: string; ru: string }
export type ReceiptDoc = {
  venue: string
  address: string
  phone: string
  header: string
  footer: string
  /** Готовая чёрно-белая картинка (data:), см. printLogo */
  logo: string | null
  /** false — счёт до оплаты */
  final: boolean
  /** Такой же чек уже печатали: крупная пометка «КОПИЯ» */
  copy?: boolean
  number: number
  place: string
  /** null — не печатать */
  time: string | null
  waiter: string | null
  guests: number | null
  client: string | null
  /** Количество — в тысячных долях, как в базе */
  items: { name: Name; qty: number; price: number; total: number }[]
  subtotal: number
  discount: { percent: number | null; amount: number } | null
  service: { percent: number; amount: number } | null
  total: number
  payments: { name: Name; amount: number }[]
  change: number
}

const words = {
  receipt: { uz: 'Chek', ru: 'Чек' },
  waiter: { uz: 'Ofitsiant', ru: 'Официант' },
  client: { uz: 'Mijoz', ru: 'Клиент' },
  guests: { uz: 'Mehmonlar', ru: 'Гостей' },
  bill: { uz: 'HISOB', ru: 'СЧЁТ' },
  copy: { uz: 'NUSXA', ru: 'КОПИЯ' },
  subtotal: { uz: 'Summa', ru: 'Сумма' },
  discount: { uz: 'Chegirma', ru: 'Скидка' },
  service: { uz: 'Xizmat haqi', ru: 'Обслуживание' },
  total: { uz: 'JAMI', ru: 'ИТОГО' },
  change: { uz: 'Qaytim', ru: 'Сдача' },
  notFiscal: { uz: 'Bu fiskal chek emas', ru: 'Не является фискальным чеком' },
  name: { uz: 'Nomi', ru: 'Название' },
  qty: { uz: 'Soni', ru: 'Кол' },
  price: { uz: 'Narxi', ru: 'Цена' },
} as const

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)
export const money = (n: number) => n.toLocaleString('ru-RU').replace(/,/g, ' ')
/** Количество хранится в тысячных: 1000 → «1», 350 → «0,35». */
export const qtyText = (q: number) => (q % 1000 === 0 ? String(q / 1000) : (q / 1000).toFixed(3).replace(/0+$/, '').replace('.', ','))

/** Чек гостю одним куском HTML; стили — RECEIPT_CSS. */
export function receiptHtml(d: ReceiptDoc, s: ReceiptStyle, lang: Lang): string {
  const w = (k: keyof typeof words) => words[k][lang]
  const kv = (k: string, v: string, cls = '') => (k || v ? `<div class="gr-row ${cls}"><span>${k}</span><span>${v}</span></div>` : '')
  const c = (text: string, cls = '') => (text ? `<div class="gr-c ${cls}">${esc(text)}</div>` : '')
  const hr = '<div class="gr-hr"></div>'
  const place = s.table ? esc(d.place) : ''
  const number = `${w('receipt')} №${d.number}`
  const guests = d.guests != null ? `${w('guests')}: ${d.guests}` : ''
  const client = s.client && d.client ? kv(w('client'), esc(d.client)) : ''

  const head = `
    ${s.logo && d.logo ? `<img class="gr-logo" src="${esc(d.logo)}" alt="" />` : ''}
    ${s.venue ? c(d.venue, 'gr-venue') : ''}
    ${s.address ? c(d.address) : ''}
    ${s.phone ? c(d.phone) : ''}
    ${c(d.header)}`
  const bill = (d.copy ? c(w('copy'), 'gr-copy') : '') + (d.final ? '' : c(w('bill'), 'gr-bill'))

  let meta: string
  let items: string
  const amount = (i: ReceiptDoc['items'][number]) => (s.price ? `${qtyText(i.qty)} × ${money(i.price)}` : `× ${qtyText(i.qty)}`)
  if (s.template === 'modern') {
    meta = `
      <div class="gr-row gr-lead"><span>${place || number}</span><span>${place ? `№${d.number}` : ''}</span></div>
      ${kv(d.time ?? '', guests)}
      ${d.waiter ? kv(w('waiter'), esc(d.waiter)) : ''}${client}`
    items = d.items.map((i) => `<div class="gr-item">${kv(esc(i.name[lang]), money(i.total), 'gr-b')}<div class="gr-sub">${amount(i)}</div></div>`).join('')
  } else if (s.template === 'compact') {
    meta = `
      ${kv([number, place].filter(Boolean).join(' · '), d.time ?? '')}
      ${kv(d.waiter ? esc(d.waiter) : '', guests)}${client}`
    items = d.items.map((i) => kv(`${qtyText(i.qty)} × ${esc(i.name[lang])}${s.price && i.qty !== 1000 ? ` <small>(${money(i.price)})</small>` : ''}`, money(i.total))).join('')
  } else if (s.template === 'table') {
    meta = `
      ${kv(number, d.time ?? '')}
      ${kv(place, guests)}
      ${d.waiter ? kv(w('waiter'), esc(d.waiter)) : ''}${client}`
    const cols = [w('name'), w('qty'), ...(s.price ? [w('price')] : []), w('subtotal')]
    items = `<table class="gr-table"><thead><tr>${cols.map((x) => `<th>${x}</th>`).join('')}</tr></thead><tbody>${d.items
      .map((i) => `<tr><td>${esc(i.name[lang])}</td><td>${qtyText(i.qty)}</td>${s.price ? `<td>${money(i.price)}</td>` : ''}<td>${money(i.total)}</td></tr>`)
      .join('')}</tbody></table>`
  } else {
    meta = `
      ${kv(number, d.time ?? '')}
      ${kv(place, guests)}
      ${d.waiter ? kv(w('waiter'), esc(d.waiter)) : ''}${client}`
    items = d.items.map((i) => `<div class="gr-item"><div class="gr-b">${esc(i.name[lang])}</div>${kv(amount(i), money(i.total))}</div>`).join('')
  }

  const sums = `
    ${d.discount || d.service ? kv(w('subtotal'), money(d.subtotal)) : ''}
    ${d.discount ? kv(`${w('discount')}${d.discount.percent != null ? ` ${d.discount.percent}%` : ''}`, `−${money(d.discount.amount)}`) : ''}
    ${d.service ? kv(`${w('service')} ${d.service.percent}%`, money(d.service.amount)) : ''}`
  const paid = d.final ? d.payments.map((p) => kv(esc(p.name[lang]), money(p.amount))).join('') + (d.change ? kv(w('change'), money(d.change)) : '') : ''

  return `
    <section class="slip"><div class="gr gr-${s.template} gr-f-${s.font} gr-s-${s.size}">
      ${head}
      ${hr}
      ${bill}
      ${meta}
      ${s.template === 'table' ? '' : hr}
      ${items}
      ${s.template === 'table' ? '' : hr}
      ${sums}
      ${kv(w('total'), money(d.total), 'gr-total')}
      ${paid ? (s.template === 'compact' ? '' : hr) + paid : ''}
      ${hr}
      ${c(d.footer)}
      <div class="gr-c gr-small">${w('notFiscal')}</div>
    </div></section>`
}

/** Только чёрный цвет: термопринтер серого не печатает. Размеры — в em, их задаёт «Размер текста». */
export const RECEIPT_CSS = `
  .gr, .gr * { box-sizing: border-box; }
  .gr { color: #000; line-height: 1.35; overflow-wrap: anywhere; }
  .gr-s-small { font-size: 10.5px; } .gr-s-normal { font-size: 12px; } .gr-s-large { font-size: 14px; }
  .gr-f-courier { font-family: 'Courier New', 'Liberation Mono', monospace; }
  .gr-f-consolas { font-family: Consolas, 'DejaVu Sans Mono', monospace; }
  .gr-f-arial { font-family: Arial, 'Liberation Sans', sans-serif; }
  .gr-f-verdana { font-family: Verdana, 'DejaVu Sans', sans-serif; }
  .gr-f-georgia { font-family: Georgia, 'Liberation Serif', serif; }
  .gr-logo { display: block; margin: 0 auto 1.5mm; max-width: 34mm; max-height: 22mm; }
  .gr-c { text-align: center; }
  .gr-b { font-weight: 700; }
  .gr-small { font-size: .833em; margin-top: 1mm; }
  .gr-venue, .gr-bill { font-size: 1.333em; font-weight: 700; }
  .gr-copy { background: #000; color: #fff; font-size: 2em; line-height: 1.3; font-weight: 700; letter-spacing: .15em; margin-bottom: 1.5mm; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .gr-hr { border-top: 1px dashed #000; margin: 2mm 0; }
  .gr-row { display: flex; justify-content: space-between; gap: 3mm; }
  .gr-row > span:last-child { text-align: right; white-space: nowrap; }
  .gr-item { margin-top: 1mm; }
  .gr-total { font-size: 1.417em; font-weight: 700; margin-top: 1mm; }
  .gr-modern .gr-venue { font-size: 1.75em; line-height: 1.15; margin-bottom: 1mm; }
  .gr-modern .gr-hr { border-top: 2px solid #000; }
  .gr-modern .gr-lead { font-size: 1.5em; font-weight: 700; }
  .gr-modern .gr-item { margin-top: 1.5mm; }
  .gr-modern .gr-total { background: #000; color: #fff; padding: 1.2mm 2mm; margin-top: 2mm; font-size: 1.5em; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .gr-compact { line-height: 1.2; }
  .gr-compact .gr-venue, .gr-compact .gr-bill { font-size: 1.1em; }
  .gr-compact .gr-hr { margin: 1mm 0; }
  .gr-compact .gr-total { font-size: 1.25em; margin-top: .5mm; }
  .gr-table { line-height: 1.35; }
  table.gr-table { width: 100%; border-collapse: collapse; margin: 2mm 0; font: inherit; }
  table.gr-table th, table.gr-table td { border: 1px solid #000; padding: .6mm 1mm; text-align: right; vertical-align: top; white-space: nowrap; }
  table.gr-table th { font-weight: 700; }
  table.gr-table th:first-child, table.gr-table td:first-child { text-align: left; white-space: normal; width: 100%; }
  .gr-table .gr-total { border-top: 3px double #000; border-bottom: 3px double #000; padding: 1mm 0; margin-top: 1.5mm; }
`

/** Логотип для печати: уменьшенный и чисто чёрно-белый, с тем же порогом, что у принтера. Не вышло — null. */
export async function printLogo(url: string): Promise<string | null> {
  try {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.src = url
    await img.decode()
    const k = Math.min(1, 320 / img.naturalWidth, 210 / img.naturalHeight)
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(img.naturalWidth * k))
    canvas.height = Math.max(1, Math.round(img.naturalHeight * k))
    const g = canvas.getContext('2d')!
    g.fillStyle = '#fff'
    g.fillRect(0, 0, canvas.width, canvas.height)
    g.drawImage(img, 0, 0, canvas.width, canvas.height)
    const px = g.getImageData(0, 0, canvas.width, canvas.height)
    for (let i = 0; i < px.data.length; i += 4) {
      const v = 0.299 * px.data[i] + 0.587 * px.data[i + 1] + 0.114 * px.data[i + 2] < 160 ? 0 : 255
      px.data[i] = px.data[i + 1] = px.data[i + 2] = v
    }
    g.putImageData(px, 0, 0)
    return canvas.toDataURL('image/png')
  } catch {
    return null
  }
}
