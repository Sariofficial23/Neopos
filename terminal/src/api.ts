import type { ReceiptStyle } from './receipt'

const DEVICE_KEY = 'neopos.device'
const SESSION_KEY = 'neopos.pos.session'

const read = (store: Storage, key: string) => {
  try {
    return store.getItem(key)
  } catch {
    return null
  }
}
const write = (store: Storage, key: string, value: string | null) => {
  try {
    if (value) store.setItem(key, value)
    else store.removeItem(key)
  } catch {
    /* хранилище недоступно — работаем до перезагрузки страницы */
  }
}

/** Токен устройства живёт долго; сессия сотрудника — только пока открыта вкладка. */
export const device = {
  get: () => read(localStorage, DEVICE_KEY),
  set: (v: string | null) => write(localStorage, DEVICE_KEY, v),
}
export const session = {
  get: () => read(sessionStorage, SESSION_KEY),
  set: (v: string | null) => write(sessionStorage, SESSION_KEY, v),
}

/** В разработке запросы идут через прокси Vite; в боевой сборке адрес сервера задаёт VITE_API_URL. */
export const API_BASE = (import.meta.env.VITE_API_URL ?? '').replace(/\/+$/, '')

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(code)
  }
}

let onSessionLost: () => void = () => {}
export const setSessionLostHandler = (fn: () => void) => {
  onSessionLost = fn
}

/**
 * Время сервера (главного компьютера), а не этого экрана: на второй кассе часы могут идти по-своему.
 * Поправку берём из заголовка Date каждого ответа; небольшую разницу не замечаем — там точность до секунды.
 */
let clockOffset = 0
export const serverNow = () => Date.now() + clockOffset
function syncClock(res: Response) {
  const at = Date.parse(res.headers.get('date') ?? '')
  if (Number.isNaN(at)) return
  const diff = at + 500 - Date.now()
  clockOffset = Math.abs(diff) < 3000 ? 0 : diff
}

let onClockWrong: () => void = () => {}
/** Офлайн-сервер отказал: часы компьютера неверные */
export const setClockWrongHandler = (fn: () => void) => {
  onClockWrong = fn
}

export async function api<T>(
  path: string,
  init: { method?: string; body?: unknown; as?: 'user' | 'device' | 'none'; signal?: AbortSignal } = {},
): Promise<T> {
  const as = init.as ?? 'user'
  const token = as === 'user' ? session.get() : as === 'device' ? device.get() : null
  let res: Response
  try {
    res = await fetch(`${API_BASE}/api${path}`, {
      method: init.method ?? 'GET',
      headers: {
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: init.signal,
    })
  } catch {
    throw new ApiError(0, 'network')
  }
  syncClock(res)
  if (!res.ok) {
    const data = await res.json().catch(() => ({}))
    if (data.error === 'clock_wrong') onClockWrong()
    if (res.status === 401 && as === 'user') onSessionLost()
    throw new ApiError(res.status, data.error ?? 'internal')
  }
  return res.json() as Promise<T>
}

export type L10n = { uz: string; ru: string }
export type Lang = 'uz' | 'ru'

export type Boot = {
  /** Номер настроек: у списка чеков другой — меню или настройки изменились */
  rev?: string
  venue: string
  print: {
    address: string
    phone: string
    header: string
    footer: string
    showWaiter: boolean
    showGuests: boolean
    showTime: boolean
    kitchen: boolean
    receipt: boolean
    /** Шаблон, шрифт и состав чека; нет — сервер старый, печатаем обычный вид */
    style?: ReceiptStyle
  }
  departments: { id: string; name: string }[]
  printers: NetPrinter[]
  brand?: { logo: string | null; photo: string | null }
  /** Через сколько минут простоя стол краснеет; 0 — выключено */
  tableRedMinutes?: number
  /** Через сколько минут после счёта без оплаты стол тревожит красным; 0 — никогда */
  billAlertMinutes?: number
  /** Час начала рабочего дня и автовыход при бездействии (минуты, 0 — никогда) */
  dayStartHour?: number
  autoLogoutMinutes?: number
  /** Спрашивать количество гостей при открытии стола; выключено — стол открывается сразу */
  askGuests?: boolean
  /** Смену закрывают вслепую: этому сотруднику выручку и ожидаемую сумму не показываем */
  blindClose?: boolean
  /** К этому серверу можно подключать телефоны официантов */
  phones?: boolean
  user: { userId: string; name: string; lang: Lang; role: { name: string; permissions: string[] } }
  shift: Shift | null
  categories: { id: string; name: L10n; color: string | null; image?: string | null }[]
  products: { id: string; name: L10n; image?: string | null; price: number; categoryId: string | null; favorite: boolean; stopped: boolean }[]
  halls: { id: string; name: string; tables: { id: string; name: string; seats: number; x?: number; y?: number; w?: number; h?: number; shape?: string }[] }[]
  saleTypes: { id: string; kind: string; name: L10n; serviceBp: number }[]
  paymentMethods: { id: string; kind: string; name: L10n }[]
  reasons: { id: string; kind: string; name: L10n }[]
}

export type Shift = { id: string; number: number; openedAt: string; openingCash: number }

/** Что посчитать при закрытии смены, кроме наличных: карта, переводы */
export type ShiftClosing = { openReceipts: number; methods: { methodId: string; name: L10n }[] }

export type ShiftSummary = {
  receipts: number
  revenue: number
  openReceipts: number
  expectedCash: number
  byMethod: { methodId: string; kind: string; name: L10n; amount: number }[]
  openingCash: number
  cashSales: number
  cashIn: number
  cashOut: number
  movements: {
    id: string
    kind: 'in' | 'out'
    type: 'expense' | 'income' | 'collection' | 'debt' | null
    category: string | null
    amount: number
    note: string | null
    createdAt: string
    userName: string | null
  }[]
}

export type ReceiptItem = {
  id: string
  productId: string | null
  departmentId: string | null
  name: L10n
  price: number
  qty: number
  total: number
  /** Скидка на саму позицию: сумма и, если задана процентом, процент */
  discountAmount?: number
  discountPercent?: number
  comment: string | null
  sent: boolean
  voided: boolean
  comp?: boolean
}

/** Клиент; баланс меньше нуля — он должен заведению */
export type Customer = { id: string; name: string; phone: string | null; note: string | null; balance: number }
export type CustomerProfile = Customer & {
  spent: number
  discount: number
  count: number
  receipts: { id: string; number: number; total: number; closedAt: string | null; payments: { name: L10n; kind: string; amount: number }[] }[]
  operations: {
    id: string
    kind: 'receipt' | 'cancel' | 'payment' | 'debt'
    amount: number
    receiptNumber: number | null
    method: L10n | null
    note: string | null
    userName: string | null
    createdAt: string
  }[]
}

export type Receipt = {
  id: string
  number: number
  status: string
  tableId: string | null
  tableName: string | null
  saleTypeId: string | null
  waiterId: string | null
  waiterName: string | null
  guests: number
  comment: string | null
  subtotal: number
  discountKind: 'percent' | 'amount' | null
  discountValue: number
  discountAmount: number
  serviceBp: number
  serviceAmount: number
  total: number
  openedAt: string
  closedAt: string | null
  billPrinted: boolean
  /** Чек заблокирован: менять нельзя, пока не снимут блокировку */
  locked?: boolean
  lastItemAt?: string | null
  customer?: Customer | null
  payments: { name: L10n; kind: string; amount: number }[]
  items: ReceiptItem[]
}

export type OpenReceipt = {
  id: string
  number: number
  tableId: string | null
  tableName: string | null
  saleTypeId: string | null
  waiterId: string | null
  waiterName: string | null
  total: number
  billPrinted: boolean
  /** Сколько минут назад выдали неоплаченный счёт */
  billMinutes?: number | null
  lastItemAt?: string | null
  openedAt: string
}

export { money, qtyText } from './receipt'

/** Сетевой принтер заведения (печать по IP из приложения для Windows). */
export type NetPrinter = {
  id: string
  name: string
  ip: string
  port: number
  width: number
  departmentIds: string[]
  receipts: boolean
  active: boolean
}
