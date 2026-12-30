// Собирает приложение официанта: waiter-app/dist/NeoPos-Ofitsiant.apk. Без Gradle и сторонних библиотек.
// Нужны JDK 17, Android build-tools 35 и platform 35 (папка ANDROID_TOOLS) и ключ подписи (папка NEOPOS_ANDROID_KEY).
// Ключ в репозиторий не кладём: без него нельзя выпустить обновление, а с ним — можно подделать приложение.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, copyFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const VERSION = '1.0.0'
const CODE = 1

const here = dirname(fileURLToPath(import.meta.url))
const tools = process.env.ANDROID_TOOLS ?? resolve(here, '../../android-tools')
const keyDir = process.env.NEOPOS_ANDROID_KEY ?? resolve(here, '../../neopos-android-key')
const jdk = join(tools, 'jdk/x', readdirSync(join(tools, 'jdk/x'))[0], 'bin')
const bt = join(tools, 'build-tools/x/android-15')
const android = join(tools, 'platform/x/android-35/android.jar')
const out = join(here, 'dist')
const run = (exe, args) => execFileSync(exe, args, { stdio: 'inherit' })
const java = (...args) => run(join(jdk, 'java.exe'), args)

rmSync(out, { recursive: true, force: true })
mkdirSync(join(out, 'classes'), { recursive: true })
const src = join(here, 'src/uz/neopos/waiter')

run(join(bt, 'aapt2.exe'), ['compile', '--dir', join(here, 'res'), '-o', join(out, 'res.zip')])
run(join(bt, 'aapt2.exe'), ['link', '-I', android, '--manifest', join(here, 'AndroidManifest.xml'), '--java', join(out, 'gen'), '--version-name', VERSION, '--version-code', String(CODE), '-o', join(out, 'base.apk'), join(out, 'res.zip')])
run(join(jdk, 'javac.exe'), ['-encoding', 'UTF-8', '-source', '8', '-target', '8', '-Xlint:-options', '-bootclasspath', android, '-classpath', join(bt, 'core-lambda-stubs.jar'), '-d', join(out, 'classes'), join(out, 'gen/uz/neopos/waiter/R.java'), ...readdirSync(src).map((f) => join(src, f))])
const classes = readdirSync(join(out, 'classes/uz/neopos/waiter')).map((f) => join(out, 'classes/uz/neopos/waiter', f))
java('-cp', join(bt, 'lib/d8.jar'), 'com.android.tools.r8.D8', '--release', '--min-api', '24', '--lib', android, '--output', out, ...classes)
run(join(jdk, 'jar.exe'), ['uf', join(out, 'base.apk'), '-C', out, 'classes.dex'])
run(join(bt, 'zipalign.exe'), ['-f', '4', join(out, 'base.apk'), join(out, 'aligned.apk')])

const store = join(keyDir, 'neopos-waiter.p12')
const pass = join(keyDir, 'password.txt')
if (!existsSync(store)) throw new Error(`Нет ключа подписи: ${store}`)
const apk = join(out, 'NeoPos-Ofitsiant.apk')
java('-jar', join(bt, 'lib/apksigner.jar'), 'sign', '--ks', store, '--ks-key-alias', 'neopos', '--ks-pass', `file:${pass}`, '--out', apk, join(out, 'aligned.apk'))
java('-jar', join(bt, 'lib/apksigner.jar'), 'verify', '--print-certs', apk)
// Отсюда приложение скачивают и с сайта, и прямо с кассы по Wi-Fi.
copyFileSync(apk, join(here, '../terminal/public/NeoPos-Ofitsiant.apk'))
console.log(`${apk}  ${(readFileSync(apk).length / 1024).toFixed(0)} КБ`)
