/**
 * Редакция программы. offline — всё на одном компьютере без интернета (PLAN-offline.md):
 * облачные функции (админ-панель, обмен, Telegram, ИИ) в ней не подключаются.
 */
export const isOffline = () => process.env.NEOPOS_EDITION === 'offline'
