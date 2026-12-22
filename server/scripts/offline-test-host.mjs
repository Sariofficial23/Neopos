// Главный компьютер для offline-lan-test: ядро отдельным процессом с тестовой лицензией.
import { startCore } from '../src/offline/core.ts'
import { code, license } from './offline-test-license.mjs'

const e = process.env
const core = await startCore({ dataDir: e.OFFLINE_DATA, secret: e.JWT_SECRET, port: Number(e.PORT), lan: true, kassaDir: e.KASSA_DIR, panelDir: e.PANEL_DIR, license, onBlocked: (r) => console.log('BLOCKED ' + JSON.stringify(r)) })
console.log('CODE ' + code)
console.log('READY ' + core.url)
