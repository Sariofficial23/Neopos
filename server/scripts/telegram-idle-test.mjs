// Рассылка в Telegram не должна будить базу без причины: у бесплатной базы ограничены часы работы.
// Запуск: node --import tsx server/scripts/telegram-idle-test.mjs   (сервер не нужен)
process.env.TELEGRAM_BOT_TOKEN = 'test'
process.env.TELEGRAM_POLL_MS = '1000'
const { startTelegramNotifier, telegramChanged } = await import('../src/routes/telegram.ts')

let failed = 0
const ok = (name, cond, extra = '') => {
  if (!cond) failed++
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (extra ? '  ' + extra : ''))
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
// Часы стоят на 15:00 по Ташкенту, минуты идут: утренняя проверка включается в тесте отдельно.
const realNow = Date.now
let base = Date.UTC(2026, 11, 29, 10, 0, 0)
const started = realNow()
Date.now = () => base + (realNow() - started)

let reads = 0
let broken = false
const db = { select: () => ({ from: () => ({ where: async () => { reads++; if (broken) throw new Error('down'); return [] } }) }) }
startTelegramNotifier(db, { info() {}, warn() {} })

await wait(5500)
ok('after start: one look, then silence', reads === 1, `reads ${reads}`)
telegramChanged()
await wait(3500)
ok('after a change: exactly one more look', reads === 2, `reads ${reads}`)
base += 19 * 3600_000 // 10:00 следующего дня
await wait(4500)
ok('in the morning: one look per hour for the digest', reads === 3, `reads ${reads}`)
broken = true
telegramChanged()
await wait(12_500)
ok('failure: retries get rarer', reads >= 5 && reads <= 7, `reads ${reads - 3} in 12 s`)
broken = false
await wait(10_000)
const after = reads
await wait(3500)
ok('recovered: silence again', reads === after, `reads ${reads}`)
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED')
process.exit(failed ? 1 : 0)
