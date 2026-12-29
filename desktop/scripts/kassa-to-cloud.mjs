// Возвращает NeoPos Kassa на этом компьютере из режима «Главный терминал» в обычный, через интернет.
// Нужно, когда прежнее облако недоступно и сама касса выключить этот режим не даёт (not_synced).
// Старые данные не удаляются: база остаётся на месте, рядом делается её копия и копия настроек.
// Запуск: node desktop/scripts/kassa-to-cloud.mjs [папка данных — только для проверки]
import { execFileSync, spawn } from 'node:child_process'
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const testDir = process.argv[2]
const dir = testDir ?? join(process.env.APPDATA ?? '', 'NeoPos Kassa')
const file = join(dir, 'settings.json')
const running = () => !testDir && /NeoPos Kassa\.exe/i.test(execFileSync('tasklist', ['/FI', 'IMAGENAME eq NeoPos Kassa.exe'], { encoding: 'latin1' }))
const stop = (text) => {
  console.log(text)
  process.exit(1)
}

if (!existsSync(file)) stop('Настройки NeoPos Kassa не найдены.')
if (running()) {
  console.log('Закройте окно NeoPos Kassa крестиком. Жду…')
  while (running()) await new Promise((r) => setTimeout(r, 1000))
}

const settings = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
if (settings.net?.mode !== 'main') stop(`Режим «Главный терминал» уже выключен (сейчас: ${settings.net?.mode ?? 'cloud'}). Ничего не изменено.`)

const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')
const db = join(dir, 'local-db')
if (existsSync(db)) {
  cpSync(db, `${db}-copy-${stamp}`, { recursive: true, errorOnExist: true, force: false })
  console.log(`Копия старых данных: ${db}-copy-${stamp}`)
}
writeFileSync(join(dir, `settings-copy-${stamp}.json`), readFileSync(file))
writeFileSync(file, JSON.stringify({ ...settings, net: { mode: 'cloud' } }))
console.log('Готово. Касса теперь работает через интернет.')

const exe = join(process.env.LOCALAPPDATA ?? '', 'Programs', 'neopos-desktop', 'NeoPos Kassa.exe')
if (!testDir && existsSync(exe)) spawn(exe, [], { detached: true, stdio: 'ignore' }).unref()
