// Собирает содержимое офлайн-версии в desktop/offline-app: сервер, экран кассы и бэк-офис.
// Запуск: node desktop/scripts/build-offline.mjs   (из корня репозитория)
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import './build-usbprint.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const out = join(root, 'desktop/offline-app')
rmSync(out, { recursive: true, force: true })
mkdirSync(join(out, 'server'), { recursive: true })

for (const [app, dir, base] of [
  ['terminal', 'kassa', '/'],
  ['panel', 'panel', '/panel/'],
]) {
  const vite = join(dirname(createRequire(join(root, app, 'package.json')).resolve('vite/package.json')), 'bin/vite.js')
  execFileSync(process.execPath, [vite, 'build', '--base', base, '--outDir', join(out, dir), '--emptyOutDir'], {
    cwd: join(root, app),
    env: { ...process.env, VITE_API_URL: '', VITE_DOWNLOAD_URL: '', VITE_OFFLINE: '1' },
    stdio: 'inherit',
  })
}

await build({
  entryPoints: [join(root, 'server/src/offline/main.ts')],
  outfile: join(out, 'server/server.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['@electric-sql/pglite', 'pg-native'],
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  logLevel: 'info',
})
cpSync(join(root, 'server/drizzle'), join(out, 'server/drizzle'), { recursive: true })
console.log('offline build ready: desktop/offline-app')
