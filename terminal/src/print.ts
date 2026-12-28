import { API_BASE, money, qtyText, serverNow, type Boot, type Lang, type NetPrinter, type Receipt, type ReceiptItem, type ShiftSummary } from './api'
import { DEFAULT_RECEIPT_STYLE, printLogo, RECEIPT_CSS, receiptHtml } from './receipt'

/**
 * Печать через браузер на основной принтер компьютера (термолента 80 мм).
 * Каждый бегунок — отдельная «страница»: принтер с автообрезкой отрежет их по одному.
 *
 * Чтобы печать шла без окна подтверждения, Chrome запускают с ключом --kiosk-printing.
 */

const words = {
  table: { uz: 'Stol', ru: 'Стол' },
  noTable: { uz: 'Stolsiz', ru: 'Без стола' },
  receipt: { uz: 'Chek', ru: 'Чек' },
  waiter: { uz: 'Ofitsiant', ru: 'Официант' },
  client: { uz: 'Mijoz', ru: 'Клиент' },
  guests: { uz: 'Mehmonlar', ru: 'Гостей' },
  cancel: { uz: 'BEKOR QILINDI', ru: 'ОТМЕНА' },
  note: { uz: 'Izoh', ru: 'Заметка' },
  bill: { uz: 'HISOB', ru: 'СЧЁТ' },
  subtotal: { uz: 'Summa', ru: 'Сумма' },
  discount: { uz: 'Chegirma', ru: 'Скидка' },
  service: { uz: 'Xizmat haqi', ru: 'Обслуживание' },
  total: { uz: 'JAMI', ru: 'ИТОГО' },
  change: { uz: 'Qaytim', ru: 'Сдача' },
  notFiscal: { uz: 'Bu fiskal chek emas', ru: 'Не является фискальным чеком' },
  other: { uz: 'Boshqa', ru: 'Прочее' },
} as const

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)

const time = (iso: string | Date) =>
  // Время заведения (Ташкент), а не часового пояса, выставленного на компьютере кассы.
  new Date(iso).toLocaleString('ru-RU', { timeZone: 'Asia/Tashkent', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })

/** Гостей не спрашивали — в чеке всегда 1, печатать это незачем. Число, указанное вручную, печатаем. */
const guestsKnown = (r: Receipt, boot: Boot) => !!boot.askGuests || r.guests > 1

function place(r: Receipt, boot: Boot, lang: Lang) {
  if (r.tableName) return `${words.table[lang]} ${r.tableName}`
  return boot.saleTypes.find((s) => s.id === r.saleTypeId)?.name[lang] ?? words.noTable[lang]
}

/** Бегунки на кухню: по одному на каждый отдел. */
export function kitchenSlips(r: Receipt, items: ReceiptItem[], boot: Boot, lang: Lang, cancelled = false): string[] {
  const groups = new Map<string, ReceiptItem[]>()
  for (const i of items) {
    const key = i.departmentId ?? ''
    groups.set(key, [...(groups.get(key) ?? []), i])
  }
  return [...groups].map(([depId, list]) => {
    const dep = boot.departments.find((d) => d.id === depId)?.name ?? words.other[lang]
    return `
      <section class="slip" data-dep="${esc(depId)}">
        <div class="c big">${esc(dep)}</div>
        ${cancelled ? `<div class="c inv">${words.cancel[lang]}</div>` : ''}
        <div class="c huge">${esc(place(r, boot, lang))}</div>
        <div class="row"><span>${words.receipt[lang]} №${r.number}</span><span>${time(new Date(serverNow()))}</span></div>
        <div class="row"><span>${words.waiter[lang]}</span><span>${esc(r.waiterName ?? '')}</span></div>
        ${guestsKnown(r, boot) ? `<div class="row"><span>${words.guests[lang]}</span><span>${r.guests}</span></div>` : ''}
        <hr />
        ${list
          .map(
            (i) => `
          <div class="kline ${cancelled ? 'strike' : ''}"><b>${qtyText(i.qty)}</b><span>${esc(i.name[lang])}</span></div>
          ${i.comment ? `<div class="note">${words.note[lang]}: ${esc(i.comment)}</div>` : ''}`,
          )
          .join('')}
        ${r.comment && !cancelled ? `<hr /><div class="note">${words.note[lang]}: ${esc(r.comment)}</div>` : ''}
      </section>`
  })
}

/** Счёт гостю (предчек) или итоговый чек после оплаты. */
export function guestReceipt(r: Receipt, boot: Boot, lang: Lang, opts: { final: boolean; change?: number; copy?: boolean }): string {
  const p = boot.print
  return receiptHtml(
    {
      venue: boot.venue,
      address: p.address,
      phone: p.phone,
      header: p.header,
      footer: p.footer,
      logo,
      final: opts.final,
      copy: opts.copy,
      number: r.number,
      place: place(r, boot, lang),
      time: p.showTime ? time(opts.final && r.closedAt ? r.closedAt : new Date(serverNow())) : null,
      waiter: p.showWaiter ? (r.waiterName ?? '') : null,
      guests: p.showGuests && guestsKnown(r, boot) ? r.guests : null,
      client: opts.final && r.customer ? r.customer.name : null,
      items: r.items.filter((i) => !i.voided),
      subtotal: r.subtotal,
      discount: r.discountAmount > 0 ? { percent: r.discountKind === 'percent' ? r.discountValue : null, amount: r.discountAmount } : null,
      service: r.serviceAmount > 0 ? { percent: r.serviceBp / 100, amount: r.serviceAmount } : null,
      total: r.total,
      payments: r.payments.map((x) => ({ name: x.name, amount: x.amount + (x.kind === 'cash' ? (opts.change ?? 0) : 0) })),
      change: opts.change ?? 0,
    },
    p.style ?? DEFAULT_RECEIPT_STYLE,
    lang,
  )
}

/** Отчёт по текущей смене (X-отчёт): продажи, оплата, движение наличных. Смену не закрывает. */
export function shiftReport(s: ShiftSummary, boot: Boot, lang: Lang, shiftNumber: number): string {
  const L = {
    title: { uz: 'SMENA HISOBOTI', ru: 'ОТЧЁТ ПО СМЕНЕ' },
    shift: { uz: 'Smena', ru: 'Смена' },
    receipts: { uz: 'Cheklar', ru: 'Чеков' },
    revenue: { uz: 'TUSHUM', ru: 'ВЫРУЧКА' },
    opening: { uz: 'Smena boshida', ru: 'На начало смены' },
    cashSales: { uz: 'Naqd savdo', ru: 'Продажи наличными' },
    expense: { uz: 'Xarajat', ru: 'Расход' },
    income: { uz: 'Kirim', ru: 'Доход' },
    collection: { uz: 'Inkassatsiya', ru: 'Инкассация' },
    debt: { uz: 'Qarz qaytarildi', ru: 'Возврат долга' },
    expected: { uz: 'KASSADA', ru: 'В КАССЕ' },
    printed: { uz: 'Chop etildi', ru: 'Напечатано' },
  }
  const kv = (k: string, v: string, cls = '') => `<div class="row ${cls}"><span>${k}</span><span>${v}</span></div>`
  return `
    <section class="slip">
      <div class="c big">${esc(boot.venue)}</div>
      <div class="c big">${L.title[lang]}</div>
      ${kv(`${L.shift[lang]} №${shiftNumber}`, time(new Date(serverNow())))}
      <hr />
      ${kv(L.receipts[lang], String(s.receipts))}
      ${s.byMethod.map((m) => kv(esc(m.name[lang]), money(m.amount))).join('')}
      ${kv(L.revenue[lang], money(s.revenue), 'total')}
      <hr />
      ${kv(L.opening[lang], money(s.openingCash))}
      ${kv(L.cashSales[lang], money(s.cashSales))}
      ${s.movements
        .map((m) => {
          const type = m.type ?? (m.kind === 'out' ? 'expense' : 'income')
          const label = [L[type][lang], m.category, m.note].filter(Boolean).map((x) => esc(String(x))).join(': ')
          return kv(label, `${m.kind === 'out' ? '−' : '+'}${money(m.amount)}`)
        })
        .join('')}
      ${kv(L.expected[lang], money(s.expectedCash), 'total')}
      <hr />
      <div class="c small">${L.printed[lang]}: ${esc(boot.user.name)}</div>
    </section>`
}

/** Вид бумаги: термолента 80 мм, рабочая ширина 72 мм. */
const SLIP_CSS = `
  #print-root { width: 72mm; margin: 0 auto; color: #000; font-family: 'Courier New', 'Liberation Mono', monospace; font-size: 12px; line-height: 1.35; }
  #print-root .slip { padding: 2mm 0 6mm; break-after: page; page-break-after: always; }
  #print-root .slip:last-child { break-after: auto; page-break-after: auto; }
  #print-root hr { border: 0; border-top: 1px dashed #000; margin: 2mm 0; }
  #print-root .c { text-align: center; }
  #print-root .big { font-size: 16px; font-weight: 700; }
  #print-root .huge { font-size: 24px; font-weight: 700; margin: 1mm 0; }
  #print-root .small { font-size: 10px; margin-top: 1mm; }
  #print-root .inv { background: #000; color: #fff; font-size: 16px; font-weight: 700; padding: 1mm 0; margin: 1mm 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  #print-root .row { display: flex; justify-content: space-between; gap: 3mm; }
  #print-root .row span:last-child { text-align: right; white-space: nowrap; }
  #print-root .item { font-weight: 700; margin-top: 1mm; }
  #print-root .total { font-size: 17px; font-weight: 700; margin-top: 1mm; }
  #print-root .kline { display: flex; gap: 3mm; font-size: 17px; font-weight: 700; margin: 1.5mm 0; }
  #print-root .kline b { min-width: 9mm; }
  #print-root .strike { text-decoration: line-through; }
  #print-root .note { font-size: 13px; font-style: italic; margin: 0 0 1.5mm 12mm; }
`
const PAGE_CSS = '@page { size: 80mm auto; margin: 0; } html, body { margin: 0; background: #fff; }'

/** Состояние обмена главного терминала с облаком */
export type SyncState = { mode: 'local' | 'cloud'; online: boolean; lastSyncAt: string | null; error: string | null; pendingReceipts: number }
/** Локальная сеть: работает ли касса через интернет, сама является главным терминалом или подключена к нему */
export type NetState = { mode: 'cloud' | 'main' | 'lan'; host: string | null; port: number; addresses: string[]; running: boolean; sync: SyncState | null }
/** Копии базы офлайн-версии: папка на этом компьютере и, если выбрана, вторая (флешка) */
export type BackupState = { folders: { dir: string; extra: boolean; lastOk: number | null; error: string | null }[] }

/** Принтер, который виден на USB-кабеле. mode «driver» — офисный принтер без установленного драйвера. */
export type UsbDevice = { id: string; name: string; windowsName: string | null; mode: 'raw' | 'windows' | 'driver' }
/** Настройка USB-принтера: хранится на этом компьютере, потому что кабель воткнут в него. */
export type UsbPrinter = { id: string; device: string; name: string; width: number; departmentIds: string[]; receipts: boolean; active: boolean }
/** devices — подключены, но ещё не настроены; у настроенных deviceId = null, если кабель вынут или принтер выключен */
export type UsbState = { devices: UsbDevice[]; printers: (UsbPrinter & { deviceId: string | null })[] }
type NetResult = { ok: boolean; error?: string }

/** Мост к приложению NeoPos Kassa для Windows — есть только внутри приложения. */
type Desktop = {
  /** Есть с версии приложения 0.2.0: локальная сеть (главный терминал, работа без интернета) */
  netStatus?: () => Promise<NetState | null>
  netMainOn?: (cfg: { token: string; cloud: string }) => Promise<NetResult>
  netLanFind?: () => Promise<{ ip: string }[]>
  netLanOn?: (host: string) => Promise<NetResult>
  netOff?: () => Promise<NetResult>
  /** Только в офлайн-версии: открыть бэк-офис в отдельном окне (на главном компьютере) */
  openClock?: () => Promise<boolean>
  openPanel?: () => Promise<boolean>
  backupStatus?: () => Promise<BackupState>
  backupNow?: () => Promise<BackupState>
  /** Спрашивает папку и сразу делает в неё копию */
  backupChoose?: () => Promise<BackupState>
  /** Спрашивает файл копии и разворачивает его; доступно, пока заведение не настроено */
  backupRestore?: () => Promise<NetResult>
  info: () => Promise<{ version: string; printer: string } | null>
  printers: () => Promise<{ name: string; displayName: string; isDefault: boolean }[]>
  setPrinter: (name: string) => Promise<boolean>
  print: (html: string) => Promise<{ ok: boolean; error?: string }>
  /** Есть с версии приложения 0.1.4: печать на сетевой принтер по IP и поиск принтеров */
  printNet?: (job: { ip: string; port: number; width: number; slips: string[] }) => Promise<{ ok: boolean; error?: string }>
  /** Есть с версии с печатью по USB: принтеры, подключённые кабелем к этому компьютеру */
  usbState?: () => Promise<UsbState>
  usbPrinters?: () => Promise<UsbPrinter[]>
  usbSave?: (p: Omit<UsbPrinter, 'id'> & { id?: string }) => Promise<{ ok: boolean; id?: string; error?: string }>
  usbRemove?: (id: string) => Promise<{ ok: boolean }>
  usbPrint?: (job: { device: string; width: number; slips: string[] }) => Promise<{ ok: boolean; error?: string }>
  scanPrinters?: () => Promise<{ ip: string; network: string }[]>
  /** Есть с версии приложения 0.1.3: проверить и установить новую версию программы */
  checkUpdate?: () => Promise<{ status: 'latest' | 'installing' | 'dev' | 'error'; version?: string; error?: string }>
}
export const desktop: Desktop | null = (window as unknown as { neoposDesktop?: Desktop }).neoposDesktop ?? null

/** Отдельный документ для печати без окна подтверждения (приложение Windows). */
export const slipDocument = (slips: string[]) =>
  `<!doctype html><html><head><meta charset="utf-8"><style>${PAGE_CSS}${SLIP_CSS}${RECEIPT_CSS}</style></head><body><div id="print-root">${slips.join('')}</div></body></html>`

// ───────────── Куда печатать ─────────────

let netPrinters: NetPrinter[] = []
let printLang: Lang = 'uz'
/** Логотип заведения, готовый к печати; грузится заранее, чтобы чек не ждал картинку. */
let logo: string | null = null
let logoUrl: string | null = null

/** Принтеры заведения, язык сообщений и логотип. Вызывается при загрузке кассы. */
export function setPrintContext(boot: Boot) {
  netPrinters = boot.printers ?? []
  printLang = boot.user.lang
  void loadLogo(boot)
}

/** Логотип для чеков; ждать его нужно, только если печатаем сразу после запуска. */
export async function loadLogo(boot: Pick<Boot, 'print' | 'brand'>) {
  const url = boot.print.style?.logo && boot.brand?.logo ? API_BASE + boot.brand.logo : null
  if (url === logoUrl) return
  logoUrl = url
  logo = null
  if (url)
    await printLogo(url).then((v) => {
      // Не загрузился — попробуем при следующем обновлении данных кассы.
      if (logoUrl === url) v ? (logo = v) : (logoUrl = null)
    })
}

/** То же для бэк-офиса: он печатает только код восстановления. */
export function setPrinters(printers: NetPrinter[], lang: Lang) {
  netPrinters = printers
  printLang = lang
}

const PRINT_ERRORS: Record<string, { uz: string; ru: string }> = {
  printer_timeout: { uz: 'printer javob bermadi', ru: 'принтер не ответил' },
  printer_refused: { uz: 'printer ulanishni rad etdi', ru: 'принтер отклонил подключение' },
  printer_unplugged: { uz: 'printer ulanmagan: USB kabel va printer yoqilganini tekshiring', ru: 'принтер не подключён: проверьте USB-кабель и включён ли принтер' },
  printer_stalled: { uz: 'printer javob bermadi: qog‘oz va qopqoqni tekshiring', ru: 'принтер не принимает печать: проверьте бумагу и крышку' },
  printer_no_paper: { uz: 'printerda qog‘oz tugagan', ru: 'в принтере кончилась бумага' },
  printer_busy: { uz: 'printer band: boshqa dastur ishlatyapti', ru: 'принтер занят другой программой' },
  printer_queue: { uz: 'Windows chop etish navbati xato berdi', ru: 'очередь печати Windows вернула ошибку' },
  printer_driver: { uz: 'bu ofis printeri: avval Windows drayverini o‘rnating', ru: 'это офисный принтер: сначала установите его драйвер в Windows' },
  printer_unreachable: { uz: 'printer tarmoqda topilmadi', ru: 'принтер не найден в сети' },
}
const errorText = (code: string | undefined, lang: Lang) => (code && PRINT_ERRORS[code]?.[lang]) || code || 'error'

/** Принтер, на который касса печатает сама: по сети или по USB-кабелю. */
type Target = { id: string; label: string; departmentIds: string[]; receipts: boolean; send: (docs: string[]) => Promise<{ ok: boolean; error?: string }> }
const netTarget = (p: NetPrinter): Target => ({
  ...p,
  label: `${p.name} (${p.ip})`,
  send: (slips) => desktop!.printNet!({ ip: p.ip, port: p.port, width: p.width, slips }),
})
const usbTarget = (p: UsbPrinter): Target => ({
  ...p,
  label: `${p.name} (USB)`,
  send: (slips) => desktop!.usbPrint!({ device: p.device, width: p.width, slips }),
})

/**
 * Отправляет подготовленные бегунки на печать.
 *
 * В приложении для Windows с настроенными принтерами (по сети и по USB) каждый бегунок кухни уходит
 * на принтеры своего отдела, а счета, чеки гостю и отчёты — на принтер «чеки гостям».
 * Отдел без своего принтера печатается на принтере чеков. Всё, для чего принтера нет,
 * печатается как раньше: на принтер Windows без окна или через окно печати браузера.
 * Возвращает текст ошибки, если что-то не напечаталось, иначе null.
 */
export async function printSlips(slips: string[], ctx: { printers: NetPrinter[]; lang: Lang } = { printers: netPrinters, lang: printLang }): Promise<string | null> {
  if (!slips.length) return null
  const live: Target[] = [
    ...(desktop?.printNet ? ctx.printers.filter((p) => p.active).map(netTarget) : []),
    ...((await desktop?.usbPrinters?.()) ?? []).filter((p) => p.active).map(usbTarget),
  ]
  const errors: string[] = []
  let local = slips

  if (live.length) {
    local = []
    const byPrinter = new Map<string, { printer: Target; docs: string[] }>()
    for (const html of slips) {
      const dep = /data-dep="([^"]*)"/.exec(html)?.[1]
      let targets = dep ? live.filter((p) => p.departmentIds.includes(dep)) : []
      if (!targets.length) targets = live.filter((p) => p.receipts)
      if (!targets.length) {
        local.push(html)
        continue
      }
      for (const printer of targets) {
        const entry = byPrinter.get(printer.id) ?? { printer, docs: [] }
        entry.docs.push(slipDocument([html]))
        byPrinter.set(printer.id, entry)
      }
    }
    // Разные принтеры печатают одновременно: кухня и бар получают бегунки сразу.
    const results = await Promise.all(
      [...byPrinter.values()].map(async ({ printer, docs }) => {
        const res = await printer.send(docs)
        return res.ok ? null : `${printer.label} — ${errorText(res.error, ctx.lang)}`
      }),
    )
    for (const r of results) if (r) errors.push(r)
  }

  if (local.length) {
    if (desktop) {
      const res = await desktop.print(slipDocument(local))
      if (!res.ok) errors.push(res.error ?? 'print_failed')
    } else browserPrint(local)
  }
  return errors.length ? errors.join('; ') : null
}

const testSlip = (venue: string, name: string, where: string) =>
  slipDocument([
    `<section class="slip"><div class="c big">${esc(venue)}</div><hr /><div class="c huge">${esc(name)}</div><div class="c">${esc(where)}</div><div class="c">Test · Тест · ${new Date().toLocaleString('ru-RU', { timeZone: 'Asia/Tashkent' })}</div></section>`,
  ])

/** Код восстановления пароля владельца — чтобы убрать в сейф. */
export function recoverySlip(code: string, login: string, lang: Lang): string {
  const half = Math.ceil(code.length / 2)
  const L = {
    title: { uz: 'PAROLNI TIKLASH KODI', ru: 'КОД ВОССТАНОВЛЕНИЯ ПАРОЛЯ' },
    login: { uz: 'Bek-ofis logini', ru: 'Логин бэк-офиса' },
    keep: { uz: 'Seyfda saqlang. Bu kod bilan bek-ofisga yangi parol qo‘yish mumkin.', ru: 'Храните в сейфе. С этим кодом можно поставить новый пароль бэк-офиса.' },
  }
  return `
    <section class="slip">
      <div class="c big">NeoPos</div>
      <div class="c big">${L.title[lang]}</div>
      <hr />
      <div class="c huge">${esc(code.slice(0, half))}<br />${esc(code.slice(half))}</div>
      <hr />
      <div class="row"><span>${L.login[lang]}</span><span>${esc(login)}</span></div>
      <div class="row"><span></span><span>${time(new Date(serverNow()))}</span></div>
      <div class="c">${L.keep[lang]}</div>
    </section>`
}

/** Пробный чек по USB-кабелю. */
export async function testUsbPrinter(p: { device: string; name: string; width: number }, venue: string): Promise<string | null> {
  const res = await desktop!.usbPrint!({ device: p.device, width: p.width, slips: [testSlip(venue, p.name, 'USB')] })
  return res.ok ? null : errorText(res.error, printLang)
}

/** Пробный чек на конкретный сетевой принтер. */
export async function testNetPrinter(printer: NetPrinter, venue: string): Promise<string | null> {
  if (!desktop?.printNet) return 'no_desktop'
  const res = await desktop.printNet({ ip: printer.ip, port: printer.port, width: printer.width, slips: [testSlip(venue, printer.name, `${printer.ip}:${printer.port}`)] })
  return res.ok ? null : errorText(res.error, printLang)
}

/** Стили для печати из браузера: на экране бегунков не видно, на бумаге — только они. */
function ensureBrowserStyles() {
  if (document.getElementById('print-style')) return
  const st = document.createElement('style')
  st.id = 'print-style'
  st.textContent = `#print-root { display: none; }
@media print {
  ${PAGE_CSS}
  html, body, #root { height: auto !important; }
  body { overflow: visible !important; }
  #root, .toast, .veil { display: none !important; }
  #print-root { display: block; }
  ${SLIP_CSS}
  ${RECEIPT_CSS}
}`
  document.head.append(st)
}

function browserPrint(slips: string[]) {
  ensureBrowserStyles()
  let root = document.getElementById('print-root')
  if (!root) {
    root = document.createElement('div')
    root.id = 'print-root'
    document.body.append(root)
  }
  root.innerHTML = slips.join('')
  const clear = () => {
    root!.innerHTML = ''
    window.removeEventListener('afterprint', clear)
  }
  window.addEventListener('afterprint', clear)
  // Даём браузеру отрисовать содержимое, иначе на бумагу уйдёт пустой лист.
  window.setTimeout(() => window.print(), 60)
}

// ───────────── Отчёт за период (кнопка «Создать отчёт») ─────────────

export const REPORT_TYPES = ['standard', 'products', 'categories', 'departments', 'saleTypes', 'staff', 'finance'] as const
export type ReportType = (typeof REPORT_TYPES)[number]

const R = {
  standard: { uz: 'Standart', ru: 'Стандартный' },
  products: { uz: 'Mahsulotlar', ru: 'Товары' },
  categories: { uz: 'Kategoriyalar', ru: 'Категории' },
  departments: { uz: 'Bo‘limlar', ru: 'Отделы' },
  saleTypes: { uz: 'Savdo turi', ru: 'Тип продажи' },
  staff: { uz: 'Xodimlar', ru: 'Сотрудники' },
  finance: { uz: 'Moliyaviy hisobot', ru: 'Финансовый отчёт' },
  report: { uz: 'HISOBOT', ru: 'ОТЧЁТ' },
  receipts: { uz: 'Cheklar', ru: 'Чеков' },
  guests: { uz: 'Mehmonlar', ru: 'Гостей' },
  average: { uz: 'O‘rtacha chek', ru: 'Средний чек' },
  discounts: { uz: 'Chegirmalar', ru: 'Скидки' },
  service: { uz: 'Xizmat haqi', ru: 'Обслуживание' },
  revenue: { uz: 'TUSHUM', ru: 'ВЫРУЧКА' },
  payments: { uz: 'To‘lov turlari', ru: 'Оплата' },
  cashOps: { uz: 'Kassa operatsiyalari', ru: 'Операции кассы' },
  expense: { uz: 'Xarajatlar', ru: 'Расходы' },
  income: { uz: 'Kirimlar', ru: 'Доходы' },
  collection: { uz: 'Inkassatsiya', ru: 'Инкассация' },
  voids: { uz: 'O‘chirilgan pozitsiyalar', ru: 'Удалённые позиции' },
  cost: { uz: 'Tannarx', ru: 'Себестоимость' },
  gross: { uz: 'Yalpi foyda', ru: 'Валовая прибыль' },
  net: { uz: 'SOF FOYDA', ru: 'ЧИСТАЯ ПРИБЫЛЬ' },
  goods: { uz: 'Mahsulot xaridi', ru: 'Закупка продуктов' },
  notProfit: { uz: 'Foydaga kirmaydi', ru: 'Не входит в прибыль' },
  noCost: { uz: 'Tannarxsiz savdo', ru: 'Продажи без себестоимости' },
  total: { uz: 'JAMI', ru: 'ИТОГО' },
  empty: { uz: 'Bu davrda ma’lumot yo‘q', ru: 'За этот период данных нет' },
  noCategory: { uz: 'Kategoriyasiz', ru: 'Без категории' },
  printed: { uz: 'Chop etildi', ru: 'Напечатано' },
} as const

export const reportTypeName = (t: ReportType, lang: Lang) => R[t][lang]

type Named = { uz: string; ru: string }
export type PeriodSummary = {
  totals: { receipts: number; revenue: number; guests: number; discounts: number; service: number; average: number; cost: number; profit: number; /** Нет — сервер старый */ net?: number; noCostAmount: number }
  voids: { count: number; amount: number }
  cash: { expense: number; /** Закупка товара; нет — сервер старый */ goods?: number; income: number; collection: number; byCategory: { type: string; name: string | null; parent: string | null; goods?: boolean; amount: number; count: number }[] }
  byMethod: { id: string; name: Named; amount: number }[]
  bySaleType: { id: string; name: Named; receipts: number; revenue: number }[]
  byWaiter: { id: string; name: string; receipts: number; revenue: number }[]
  byCategory: { id: string | null; name: Named | null; qty: number; amount: number }[]
  byDepartment: { id: string | null; name: Named | null; qty: number; amount: number }[]
  byProduct: { productId: string | null; name: Named; qty: number; amount: number }[]
}

/** Отчёт за период одной «лентой»: тот же HTML показывается на экране и уходит на принтер. */
export function periodReport(s: PeriodSummary, type: ReportType, boot: Boot, lang: Lang, period: string[]): string {
  const kv = (k: string, v: string, cls = '') => `<div class="row ${cls}"><span>${k}</span><span>${v}</span></div>`
  const L = (k: keyof typeof R) => R[k][lang]
  const empty = `<div class="c">${L('empty')}</div>`
  const signed = (sign: string, n: number) => (n ? sign : '') + money(n)
  const named = (n: Named | null) => esc(n?.[lang] ?? L('noCategory'))
  const qtyRows = (rows: { name: string; qty: number; amount: number }[]) =>
    rows.length
      ? rows.map((r) => `<div class="item">${r.name}</div>${kv(qtyText(r.qty), money(r.amount))}`).join('') +
        `<hr />${kv(L('total'), money(rows.reduce((a, r) => a + r.amount, 0)), 'total')}`
      : empty
  const countRows = (rows: { name: string; receipts: number; revenue: number }[]) =>
    rows.length
      ? rows.map((r) => kv(`${r.name} (${r.receipts})`, money(r.revenue))).join('') +
        `<hr />${kv(L('total'), money(rows.reduce((a, r) => a + r.revenue, 0)), 'total')}`
      : empty
  const cashList = (kind: string, goods = false) =>
    s.cash.byCategory
      .filter((c) => c.type === kind && !!c.goods === goods)
      .map((c) => kv(esc([c.parent, c.name ?? L('noCategory')].filter(Boolean).join(' → ')) + (c.count > 1 ? ` (${c.count})` : ''), money(c.amount)))
      .join('')

  let body: string
  if (type === 'standard') {
    body = `
      ${kv(L('receipts'), String(s.totals.receipts))}
      ${kv(L('guests'), String(s.totals.guests))}
      ${kv(L('average'), money(s.totals.average))}
      ${s.totals.discounts ? kv(L('discounts'), '−' + money(s.totals.discounts)) : ''}
      ${s.totals.service ? kv(L('service'), money(s.totals.service)) : ''}
      ${kv(L('revenue'), money(s.totals.revenue), 'total')}
      <hr /><div class="item">${L('payments')}</div>
      ${s.byMethod.map((m) => kv(esc(m.name[lang]), money(m.amount))).join('') || kv('—', '0')}
      ${s.bySaleType.length > 1 ? `<hr /><div class="item">${L('saleTypes')}</div>${s.bySaleType.map((x) => kv(`${esc(x.name[lang])} (${x.receipts})`, money(x.revenue))).join('')}` : ''}
      <hr /><div class="item">${L('cashOps')}</div>
      ${kv(L('expense'), signed('−', s.cash.expense))}
      ${kv(L('income'), signed('+', s.cash.income))}
      ${kv(L('collection'), signed('−', s.cash.collection))}
      ${s.voids.count ? `<hr />${kv(`${L('voids')} (${s.voids.count})`, money(s.voids.amount))}` : ''}`
  } else if (type === 'products') {
    body = qtyRows(s.byProduct.map((p) => ({ name: esc(p.name[lang]), qty: p.qty, amount: p.amount })))
  } else if (type === 'categories') {
    body = qtyRows(s.byCategory.map((c) => ({ name: named(c.name), qty: c.qty, amount: c.amount })))
  } else if (type === 'departments') {
    body = qtyRows(s.byDepartment.map((d) => ({ name: named(d.name), qty: d.qty, amount: d.amount })))
  } else if (type === 'saleTypes') {
    body = countRows(s.bySaleType.map((x) => ({ name: esc(x.name[lang]), receipts: x.receipts, revenue: x.revenue })))
  } else if (type === 'staff') {
    body = countRows(s.byWaiter.map((w) => ({ name: esc(w.name), receipts: w.receipts, revenue: w.revenue })))
  } else {
    // Финансовый: выручка − себестоимость − расходы из кассы = чистая прибыль.
    const net = s.totals.net ?? s.totals.revenue - s.totals.cost - s.cash.expense
    const goods = s.cash.goods ?? 0
    // Закупка продуктов уже в себестоимости; размен, деньги владельца и инкассация прибыль не меняют — показываем отдельно, после итога.
    const other = (goods ? cashList('expense', true) + kv(L('goods'), '−' + money(goods), 'item') : '') + (s.cash.income ? cashList('income') + kv(L('income'), '+' + money(s.cash.income), 'item') : '') + (s.cash.collection ? kv(L('collection'), '−' + money(s.cash.collection)) : '')
    body = `
      ${kv(L('revenue'), money(s.totals.revenue), 'total')}
      ${kv(L('cost'), (s.totals.cost ? '−' : '') + money(s.totals.cost))}
      ${kv(L('gross'), money(s.totals.profit))}
      <hr /><div class="item">${L('expense')}</div>
      ${cashList('expense') || kv('—', '0')}
      ${kv(L('expense'), '−' + money(s.cash.expense - goods), 'item')}
      <hr />${kv(L('net'), money(net), 'total')}
      ${s.totals.noCostAmount ? `<div class="small">${L('noCost')}: ${money(s.totals.noCostAmount)}</div>` : ''}
      ${other ? `<hr /><div class="item">${L('notProfit')}</div>${other}` : ''}`
  }

  return `
    <section class="slip">
      <div class="c big">${esc(boot.venue)}</div>
      <div class="c big">${L('report')}: ${esc(R[type][lang].toUpperCase())}</div>
      ${period.map((p) => `<div class="c">${esc(p)}</div>`).join('')}
      <hr />
      ${body}
      <hr />
      <div class="c small">${L('printed')}: ${esc(boot.user.name)}, ${time(new Date(serverNow()))}</div>
    </section>`
}

/** Тот же вид ленты для показа на экране. */
export function ensureSlipPreviewStyles() {
  if (document.getElementById('slip-preview-style')) return
  const st = document.createElement('style')
  st.id = 'slip-preview-style'
  st.textContent = SLIP_CSS.replaceAll('#print-root', '.slip-preview')
  document.head.append(st)
}

export const tashkentTime = time
