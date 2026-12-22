/** Офлайн-версия (программа с флешки, без интернета): задаётся при сборке. */
export const OFFLINE = import.meta.env.VITE_OFFLINE === '1'
/** Эта касса открыта на самом главном компьютере, а не по сети. */
export const ON_MAIN = OFFLINE && window.location.hostname === '127.0.0.1'
