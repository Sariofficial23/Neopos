// Утилита NeoPos: выдача лицензий и кодов сброса пароля. Работает без интернета, нужен только Node 22.18 или новее.
// Инструкция — README.md рядом. Закрытый ключ хранится вне проекта, путь к нему указывают при запуске.
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, isAbsolute } from 'node:path'
import { Writable } from 'node:stream'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { issueLicense, issueReset, parseMachineCode, readLicense, readReset } from '../../server/src/offline/license-format.ts'

const repo = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '../..'))
const KEY_FILE = process.env.NEOPOS_LICENSE_KEY_TS ?? join(repo, 'server/src/offline/license-key.ts')

class UserError extends Error {}
const stop = (text) => {
  throw new UserError(text)
}
const HELP = `
Создать ключи (один раз):
  node tools/license/license.mjs keygen --key E:\\neopos-license.pem

Выдать лицензию:
  node tools/license/license.mjs issue --key E:\\neopos-license.pem --machine XXXX-XXXX-XXXX-XXXX --org "Кафе Ромашка" --until 2027-12-31
  (бессрочно: --forever вместо --until; сохранить файл для флешки: --out E:\\romashka.lic)

Код сброса пароля владельца (действует 24 часа, один раз):
  node tools/license/license.mjs reset --key E:\\neopos-license.pem --machine XXXX-XXXX-XXXX-XXXX [--hours 24]
`

/** Папка файла с учётом ссылок; самой папки может ещё не быть. */
function realTarget(file) {
  let dir = dirname(resolve(file))
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir)
  return realpathSync(dir)
}
function assertOutsideRepo(file) {
  const rel = relative(repo, realTarget(file))
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) stop('Закрытый ключ нельзя хранить в папке проекта: он попадёт в GitHub. Укажите флешку или другую папку.')
}

/** Спрашивает пароль, не показывая его на экране. Для автотестов — переменная NEOPOS_LICENSE_PASS. */
async function askPassword(question) {
  if (process.env.NEOPOS_LICENSE_PASS !== undefined) return process.env.NEOPOS_LICENSE_PASS
  process.stdout.write(question)
  const rl = createInterface({ input: process.stdin, output: new Writable({ write: (_c, _e, cb) => cb() }), terminal: true })
  const answer = await rl.question('')
  rl.close()
  process.stdout.write('\n')
  return answer
}

async function loadKey(file) {
  if (!file) stop('Укажите путь к закрытому ключу: --key')
  assertOutsideRepo(file)
  if (!existsSync(file)) stop(`Файл ключа не найден: ${file}`)
  const pass = await askPassword('Пароль ключа: ')
  let key
  try {
    key = createPrivateKey({ key: readFileSync(file), passphrase: pass })
  } catch {
    stop('Ключ не открылся: неверный пароль или повреждённый файл.')
  }
  const pub = createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64')
  // Лицензия, подписанная не тем ключом, у клиента не подойдёт — лучше узнать об этом сразу.
  const built = /LICENSE_PUBLIC_KEY = '([^']*)'/.exec(readFileSync(KEY_FILE, 'utf8'))?.[1]
  if (built !== pub) stop('Этот ключ не подходит к программе: в ней записан другой публичный ключ.')
  return { key, pub }
}

function machineArg(text) {
  const code = parseMachineCode(text ?? '')
  if (!code) stop('В коде компьютера опечатка: должно быть 16 знаков, вида XXXX-XXXX-XXXX-XXXX. Попросите клиента продиктовать ещё раз.')
  return code
}

/** Рядом с ключом ведётся список выданного: видно, кому и до какого числа. */
const journal = (keyFile, row) => appendFileSync(join(dirname(resolve(keyFile)), 'neopos-issued.csv'), row.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(';') + '\r\n')

async function main() {
  const { values: a, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      key: { type: 'string' },
      machine: { type: 'string' },
      org: { type: 'string' },
      until: { type: 'string' },
      forever: { type: 'boolean' },
      features: { type: 'string', default: '' },
      out: { type: 'string' },
      hours: { type: 'string', default: '24' },
    },
  })
  const [command] = positionals

  if (command === 'keygen') {
    if (!a.key) stop('Укажите, куда сохранить закрытый ключ: --key E:\\neopos-license.pem')
    assertOutsideRepo(a.key)
    if (existsSync(a.key)) stop('Такой файл уже есть. Старый ключ не перезаписываю: без него нельзя продлить выданные лицензии.')
    const source = readFileSync(KEY_FILE, 'utf8')
    if (!source.includes("LICENSE_PUBLIC_KEY = ''")) stop('В программе уже записан публичный ключ. Новая пара сделала бы все выданные лицензии недействительными.')
    const pass = await askPassword('Придумайте пароль для ключа (не меньше 8 знаков): ')
    if (pass.length < 8) stop('Пароль короче 8 знаков.')
    if ((await askPassword('Повторите пароль: ')) !== pass) stop('Пароли не совпали.')
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    mkdirSync(dirname(resolve(a.key)), { recursive: true })
    writeFileSync(a.key, privateKey.export({ format: 'pem', type: 'pkcs8', cipher: 'aes-256-cbc', passphrase: pass }), { flag: 'wx', mode: 0o600 })
    const pub = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
    writeFileSync(KEY_FILE, source.replace("LICENSE_PUBLIC_KEY = ''", `LICENSE_PUBLIC_KEY = '${pub}'`))
    console.log(`Готово.\nЗакрытый ключ: ${resolve(a.key)}\nСделайте его копию на вторую флешку и запишите пароль: восстановить их нельзя.\nПубличный ключ записан в программу.`)
    return
  }

  if (command === 'issue') {
    const machine = machineArg(a.machine)
    if (!a.org?.trim()) stop('Укажите название организации: --org "Кафе Ромашка"')
    if (!!a.until === !!a.forever) stop('Укажите срок: --until 2027-12-31 или --forever')
    if (a.until && !(Date.parse(a.until) > Date.now())) stop('Дата окончания должна быть в будущем, в виде 2027-12-31.')
    if (a.out && existsSync(a.out)) stop(`Файл уже есть: ${a.out}`)
    const { key, pub } = await loadKey(a.key)
    const license = { machine, org: a.org.trim(), until: a.until ?? null, features: a.features.split(',').map((s) => s.trim()).filter(Boolean), issuedAt: Date.now() }
    let code
    try {
      code = issueLicense(license, key)
    } catch (e) {
      stop({ bad_date: 'Неверная дата, нужен вид 2027-12-31.', bad_org: 'Название организации слишком длинное.', bad_features: 'Возможности — латинские буквы, цифры и дефис, через запятую.' }[e.message] ?? e.message)
    }
    if (!readLicense(code, pub)) stop('Код не прошёл собственную проверку.')
    journal(a.key, [new Date().toISOString(), 'лицензия', machine, license.org, license.until ?? 'бессрочно', license.features.join(',')])
    if (a.out) writeFileSync(a.out, code + '\r\n', { flag: 'wx' })
    console.log(`Организация: ${license.org}\nКомпьютер:   ${machine}\nДействует:   ${license.until ? 'по ' + license.until : 'бессрочно'}\n\nКод активации:\n${code}${a.out ? '\n\nФайл: ' + resolve(a.out) : ''}`)
    return
  }

  if (command === 'reset') {
    const machine = machineArg(a.machine)
    const hours = Number(a.hours)
    if (!(hours >= 1 && hours <= 168)) stop('Срок кода — от 1 до 168 часов.')
    const { key, pub } = await loadKey(a.key)
    const now = Date.now()
    const code = issueReset({ machine, issuedAt: now, validUntil: now + hours * 3_600_000, nonce: randomBytes(8).toString('hex') }, key)
    if (!readReset(code, pub)) stop('Код не прошёл собственную проверку.')
    journal(a.key, [new Date().toISOString(), 'сброс пароля', machine, '', `${hours} ч`, ''])
    console.log(`Компьютер: ${machine}\nДействует: ${hours} ч, один раз\n\nКод сброса:\n${code}`)
    return
  }
  console.log(HELP)
}

main().catch((e) => {
  console.error(e instanceof UserError || e.code?.startsWith?.('ERR_PARSE_ARGS') ? 'Ошибка: ' + e.message : e)
  process.exitCode = 1
})
