import type { FastifyInstance } from 'fastify'

/**
 * Номер настроек заведения: меню, стоп-лист, столы, принтеры, права, смена. Касса и телефоны видят его в списке
 * чеков, который и так спрашивают каждые несколько секунд, и перечитывают меню, только когда номер другой.
 * Хранить его не нужно: после перезапуска сервера номер новый, и все просто обновятся один раз.
 */
const start = Date.now().toString(36)
const revs = new Map<string, number>()

export const revOf = (tenantId: string) => `${start}.${revs.get(tenantId) ?? 0}`

/** Чеки, печать и вход меняются постоянно, но на меню и настройки не влияют. */
const matters = (url: string) => (url.startsWith('/api/pos/') ? /^\/api\/pos\/(shift|printers)\b/.test(url) : !url.startsWith('/api/print/'))

export function trackRev(app: FastifyInstance) {
  app.addHook('onResponse', async (req, reply) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || reply.statusCode >= 400 || !matters(req.url)) return
    const tenantId = (req.auth as typeof req.auth | undefined)?.tenantId
    if (tenantId) revs.set(tenantId, (revs.get(tenantId) ?? 0) + 1)
  })
}
