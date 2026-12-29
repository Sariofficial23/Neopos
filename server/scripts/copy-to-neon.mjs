// Разовый перенос: копия облачной кассы из «NeoPos Kassa» на этом компьютере → новая база Neon.
// Строку подключения вводит владелец в этом окне: она не показывается, не сохраняется и никуда не пишется.
//   node server/scripts/copy-to-neon.mjs            — перенос
//   node server/scripts/copy-to-neon.mjs --try dir  — проба: вместо Neon база в новой папке dir
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'

const repo = resolve(fileURLToPath(import.meta.url), '../../..')
const source = join(process.env.APPDATA ?? '', 'NeoPos Kassa', 'local-db')
const tryDir = process.argv[2] === '--try' ? process.argv[3] : null
const stop = (text) => { console.log('\n' + text); process.exit(1) }

/** Ввод без показа на экране */
function secret(question) {
  return new Promise((done) => {
    process.stdout.write(question)
    let text = ''
    process.stdin.setRawMode?.(true)
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', function on(chunk) {
      for (const c of chunk) {
        if (c === '\u0003') process.exit(1)
        if (c === '\r' || c === '\n') { process.stdin.setRawMode?.(false); process.stdin.pause(); process.stdin.off('data', on); process.stdout.write('\n'); return done(text) }
        text = c === '\b' || c === '\u007f' ? text.slice(0, -1) : text + c
      }
    })
  })
}

if (!existsSync(join(source, 'PG_VERSION'))) stop('Копия NeoPos Kassa не найдена на этом компьютере.')
const tmp = mkdtempSync(join(tmpdir(), 'neopos-copy-'))
// Таблицы — ровно те, что у облачного сервера (ветка main): более новые он добавит сам.
execFileSync('git', ['-C', repo, 'archive', '-o', join(tmp, 'm.tar'), 'origin/main', 'server/drizzle'])
execFileSync('tar', ['-xf', 'm.tar'], { cwd: tmp })
const migrationsFolder = join(tmp, 'server', 'drizzle')

let url = ''
if (!tryDir) {
  const find = (text) => text.match(/postgres(?:ql)?:\/\/[^\s'"\x1b]+/)?.[0] ?? ''
  // Вставка в терминал срабатывает не у всех, поэтому строку можно просто скопировать: её возьмём из буфера обмена.
  const clipboard = () => { try { return execFileSync('powershell', ['-NoProfile', '-Command', 'Get-Clipboard -Raw'], { encoding: 'utf8' }) } catch { return '' } }
  url = find(await secret('Скопируйте строку в Neon (Connect) и нажмите здесь Enter: ')) || find(clipboard())
  if (url) console.log('Строка получена, переношу данные. Это займёт до минуты…')
  if (!url || !/\.neon\.tech$/.test(new URL(url).hostname)) stop('Это не строка подключения Neon. Она начинается с postgresql:// — скопируйте её кнопкой Connect.')
}

// Работаем с копией: сама программа NeoPos Kassa и её данные не меняются.
cpSync(source, join(tmp, 'db'), { recursive: true })
const { drizzle } = await import('drizzle-orm/pglite')
const { migrate } = await import('drizzle-orm/pglite/migrator')
const from = await PGlite.create(join(tmp, 'db'))
await migrate(drizzle(from), { migrationsFolder })

let to, close
if (tryDir) {
  mkdirSync(tryDir, { recursive: true })
  to = await PGlite.create(tryDir)
  await migrate(drizzle(to), { migrationsFolder })
  close = () => to.close()
} else {
  const { default: pg } = await import('pg')
  const node = await import('drizzle-orm/node-postgres')
  const { migrate: migrateNode } = await import('drizzle-orm/node-postgres/migrator')
  to = new pg.Client({ connectionString: url })
  await to.connect().catch((e) => stop('Не удалось подключиться к Neon: ' + e.message.replaceAll(url, '…')))
  await migrateNode(node.drizzle(to), { migrationsFolder })
  close = () => to.end()
}

const names = (await from.query("select tablename n from pg_tables where schemaname = 'public'")).rows.map((r) => r.n)
const links = (await from.query("select conrelid::regclass::text a, confrelid::regclass::text b from pg_constraint where contype = 'f' and conrelid <> confrelid")).rows
// Сначала таблицы, на которые ссылаются другие.
const order = []
while (order.length < names.length) {
  const next = names.filter((n) => !order.includes(n) && links.every((l) => l.a.replaceAll('"', '') !== n || order.includes(l.b.replaceAll('"', ''))))
  if (!next.length) stop('Круговая связь таблиц — перенос не начат.')
  order.push(...next)
}
const report = []
await to.query('begin')
try {
  for (const n of order) {
    // Настройки обмена этой кассы с облаком (platform_settings) облаку не нужны.
    if (n === 'platform_settings') continue
    const { rows } = await from.query(`select count(*)::int c, json_agg(t)::text j from "${n}" t`)
    if (!rows[0].c) continue
    const r = await to.query(`with x as (insert into "${n}" select * from json_populate_recordset(null::"${n}", $1::json) on conflict do nothing returning 1) select count(*)::int c from x`, [rows[0].j])
    report.push([n, rows[0].c, r.rows[0].c])
  }
  await to.query('commit')
} catch (e) {
  await to.query('rollback')
  await close()
  stop('Перенос отменён, в новой базе ничего не изменилось: ' + e.message)
}
for (const [n, all, added] of report) console.log(`${n}: ${added} из ${all}${added < all ? ' (остальные уже были)' : ''}`)
const { rows: [sum] } = await to.query("select count(*)::int c, coalesce(sum(total) filter (where status = 'closed'), 0)::float8 s from receipts")
const { rows: [was] } = await from.query("select count(*)::int c, coalesce(sum(total) filter (where status = 'closed'), 0)::float8 s from receipts")
console.log(`\nГотово. Чеков: ${sum.c} (в копии ${was.c}), выручка: ${sum.s} (в копии ${was.s}).`)
await from.close()
await close()
process.exit(0)
