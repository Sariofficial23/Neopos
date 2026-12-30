// Проверка поиска кассы на обычной Java. Запуск: node waiter-app/test/run.mjs
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const here = dirname(fileURLToPath(import.meta.url))
const jdks = join(process.env.ANDROID_TOOLS ?? resolve(here, '../../../android-tools'), 'jdk/x')
const bin = join(jdks, readdirSync(jdks)[0], 'bin')
const out = mkdtempSync(join(tmpdir(), 'lan-test-'))
execFileSync(join(bin, 'javac.exe'), ['-encoding', 'UTF-8', '-d', out, join(here, '../src/uz/neopos/waiter/Lan.java'), join(here, 'LanTest.java')], { stdio: 'inherit' })
execFileSync(join(bin, 'java.exe'), ['-cp', out, 'uz.neopos.waiter.LanTest'], { stdio: 'inherit' })
