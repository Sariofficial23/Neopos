const TOKEN_KEY = 'neopos.token'

export function getToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY)
  } catch {
    return null
  }
}

export function setToken(token: string | null) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token)
    else localStorage.removeItem(TOKEN_KEY)
  } catch {
    /* хранилище недоступно */
  }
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

let onUnauthorized: () => void = () => {}
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn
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

export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const token = getToken()
  let res: Response
  try {
    res = await fetch(`${API_BASE}/api${path}`, {
      method: init.method ?? 'GET',
      headers: {
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    })
  } catch {
    throw new ApiError(0, 'network')
  }
  syncClock(res)
  if (!res.ok) {
    const data = await res.json().catch(() => ({}))
    if (data.error === 'clock_wrong') onClockWrong()
    // 401 на защищённом запросе значит, что сессия закончилась.
    if (res.status === 401 && token && !path.startsWith('/auth/login')) onUnauthorized()
    throw new ApiError(res.status, data.error ?? 'internal')
  }
  return res.json() as Promise<T>
}

export type Role = {
  id: string
  name: string
  isOwner: boolean
  panelAccess: boolean
  terminalAccess: boolean
  permissions: string[]
  /** Лимит скидки, %: больше — только с ПИН-кодом администратора */
  maxDiscount: number
  staffCount?: number
}

export type Staff = {
  id: string
  name: string
  phone: string | null
  login: string | null
  lang: 'uz' | 'ru'
  active: boolean
  roleId: string
  roleName: string
  isOwner: boolean
  hasPin: boolean
  /** Привязана карта для входа на кассе */
  hasCard?: boolean
  /** Сам ПИН-код — приходит только тем, кто может править сотрудников */
  pin?: string | null
  /** Зарплата: оклад в месяц и проценты в сотых долях (1000 = 10%) */
  salaryFixed?: number
  salarySalesBp?: number
  salaryServiceBp?: number
}

export type Me = {
  user: {
    userId: string
    name: string
    lang: 'uz' | 'ru'
    role: Role
  }
  tenant: { id: string; name: string; currency: string; dayStartHour?: number }
}

export type PermissionList = { panel: string[]; terminal: string[] }

export type L10n = { uz: string; ru: string }

export type Department = { id: string; name: string; printer: string | null }

export type Category = {
  id: string
  name: L10n
  color: string | null
  image?: string | null
  sort: number
  active: boolean
  productCount: number
}

export type Product = {
  id: string
  name: L10n
  categoryId: string | null
  departmentId: string | null
  price: number
  cost: number
  barcode: string | null
  unit: 'pcs' | 'kg' | 'l'
  byWeight: boolean
  favorite: boolean
  stopped: boolean
  active: boolean
  sort: number
  image?: string | null
  deletedAt?: string | null
  /** Есть техкарта: себестоимость считается по ней */
  hasRecipe?: boolean
}

export type Table = { id: string; hallId: string; name: string; seats: number; serviceBp: number | null; x: number; y: number; w: number; h: number; shape: 'rect' | 'round' }
export type Hall = { id: string; name: string; sort: number; serviceBp: number | null; tables: Table[] }

/** Сумма в сумах с пробелами между разрядами: 38 000 */
export const money = (n: number) => n.toLocaleString('ru-RU').replace(/,/g, ' ')
