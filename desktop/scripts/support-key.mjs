// Страница поддержки «Клиент забыл пароль» с секретным ключом NeoPos. Только для компьютера поддержки.
// Запуск: node desktop/scripts/support-key.mjs <папка вне репозитория>
// Первый раз создаёт ключ: закрытая половина остаётся в странице, открытая попадает в программу
// (server/src/offline/support-key.ts). Потом только обновляет страницу, ключ не меняется.
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const dir = process.argv[2] && resolve(process.argv[2])
if (!dir) throw new Error('Укажите папку')
if (!relative(root, dir).startsWith('..') && !/^[a-z]:/i.test(relative(root, dir))) throw new Error('Репозиторий открытый: секретному ключу здесь не место')

const page = join(dir, 'NeoPos-Support.html')
const pub = join(root, 'server/src/offline/support-key.ts')
const template = readFileSync(join(here, 'support-page.html'), 'utf8')
const SLOT = /\/\*KEY\*\/(.*?)\/\*END\*\//
const known = existsSync(pub) ? /'([\w-]{43})'/.exec(readFileSync(pub, 'utf8'))?.[1] : undefined

let key = existsSync(page) ? JSON.parse(SLOT.exec(readFileSync(page, 'utf8'))[1]) : null
if (known && key?.x !== known) throw new Error('В программе уже другой ключ. Найдите прежний файл NeoPos-Support.html: новый ключ не подойдёт к установленным программам.')
if (!key) {
  key = generateKeyPairSync('x25519').privateKey.export({ format: 'jwk' })
  mkdirSync(dir, { recursive: true })
}
writeFileSync(page, template.replace(SLOT, () => `/*KEY*/${JSON.stringify(key)}/*END*/`))
if (!known)
  writeFileSync(
    pub,
    `/**\n * Открытый ключ поддержки NeoPos — для «Забыли пароль?». Закрытая половина лежит только у поддержки\n * (desktop/scripts/support-key.mjs). Менять нельзя: к установленным программам новый ключ не подойдёт.\n */\nexport const SUPPORT_KEY = '${key.x}'\n`,
  )
console.log('ready: ' + page)
