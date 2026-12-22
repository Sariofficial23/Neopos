import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gunzip, gzip } from 'node:zlib'
import { PGlite } from '@electric-sql/pglite'

const pack = promisify(gzip)
const unpack = promisify(gunzip)
/** Сколько последних дней храним в каждой папке */
const KEEP = 30
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')

export type BackupResult = { dir: string; ok: boolean; error?: string }

/**
 * Копия всей базы одним файлом в каждую из папок. Файл — на день: копия за сегодня обновляется, прошлые дни
 * не меняются. `id` отличает компьютеры, чтобы две программы на одной флешке не затирали копии друг друга.
 */
export async function backupTo(client: PGlite, dirs: string[], id: string, now = new Date()): Promise<BackupResult[]> {
  // Сжимаем сами: пока база отдаёт данные, касса ждёт, поэтому эту часть держим короткой.
  const tar = Buffer.from(await (await client.dumpDataDir('none')).arrayBuffer())
  const data = await pack(tar)
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  const mine = new RegExp(`^NeoPos \\d{4}-\\d{2}-\\d{2} ${id}\\.neopos$`)
  return Promise.all(
    dirs.map(async (dir) => {
      const file = join(dir, `NeoPos ${day} ${id}.neopos`)
      const part = file + '.part'
      try {
        await mkdir(dir, { recursive: true })
        const f = await open(part, 'w')
        try {
          await f.writeFile(data)
          await f.sync()
        } finally {
          await f.close()
        }
        if (sha(await readFile(part)) !== sha(data)) throw new Error('verify_failed')
        await rename(part, file)
        const old = (await readdir(dir)).filter((n) => mine.test(n)).sort().slice(0, -KEEP)
        for (const n of old) await rm(join(dir, n), { force: true })
        return { dir, ok: true }
      } catch (err) {
        await rm(part, { force: true }).catch(() => {})
        const e = err as NodeJS.ErrnoException
        return { dir, ok: false, error: e.code ?? e.message }
      }
    }),
  )
}

/**
 * Разворачивает копию вместо базы. Сначала проверяет её в отдельной папке; прежняя база
 * не удаляется, а остаётся рядом под именем db-old-….
 */
export async function restoreFrom(file: string, dataDir: string): Promise<void> {
  const fresh = join(dataDir, 'db-restore')
  const target = join(dataDir, 'db')
  await rm(fresh, { recursive: true, force: true })
  let client: PGlite | undefined
  try {
    const tar = await unpack(await readFile(file))
    client = new PGlite(fresh, { loadDataDir: new Blob([new Uint8Array(tar)], { type: 'application/x-tar' }) })
    const { rows } = await client.query<{ n: number }>('select count(*)::int as n from tenants')
    if (rows[0]?.n !== 1) throw new Error('empty')
    await client.close()
  } catch {
    await client?.close().catch(() => {})
    await rm(fresh, { recursive: true, force: true }).catch(() => {})
    throw new Error('bad_backup')
  }
  const old = join(dataDir, `db-old-${Date.now()}`)
  const had = existsSync(target)
  if (had) await rename(target, old)
  try {
    await rename(fresh, target)
  } catch (err) {
    if (had) await rename(old, target)
    throw err
  }
}
