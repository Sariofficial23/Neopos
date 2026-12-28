// NeoPos Kassa — Windows ilovasi. Kassa sahifasini oynada ochadi va chekni
// so'ramasdan tanlangan printerga chiqaradi.
const { app, BrowserWindow, dialog, ipcMain, Menu, shell, utilityProcess, nativeImage } = require('electron')
const crypto = require('node:crypto')
const path = require('node:path')
const fs = require('node:fs')
const net = require('node:net')
const os = require('node:os')

const SMOKE = process.argv.includes('--smoke')
/**
 * Офлайн-версия: отдельная программа без интернета. Свой сервер и база на этом компьютере, облака нет.
 * Признак записывает сборка (electron-builder.offline.cjs); NEOPOS_OFFLINE=1 — для запуска из исходников.
 */
const OFFLINE = require('./package.json').edition === 'offline' || (!app.isPackaged && process.env.NEOPOS_OFFLINE === '1')
if (OFFLINE && !app.isPackaged) app.setPath('userData', path.join(app.getPath('appData'), 'NeoPos Offline Dev'))
/** Сервер, экран кассы и бэк-офис внутри программы */
const PARTS = OFFLINE ? path.join(__dirname, 'offline-app') : __dirname
// У проверочного запуска свой порт: на основном может работать настоящий главный терминал.
const LOCAL_PORT = OFFLINE ? (SMOKE ? 4466 : 4470) : SMOKE ? 4465 : 4455
const LOCAL_URL = `http://127.0.0.1:${LOCAL_PORT}`

/** Kassa manzili. Sinov uchun NEOPOS_URL bilan almashtirish mumkin. */
const APP_URL = OFFLINE ? LOCAL_URL : process.env.NEOPOS_URL || 'https://neopos-terminal.vercel.app'
const ORIGIN = new URL(APP_URL).origin
// Проверочный запуск не должен трогать настройки и базу настоящей кассы на этом компьютере.
if (SMOKE) app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'neopos-smoke-')))

// ───────────── Sozlamalar (printer, to'liq ekran) ─────────────

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json')

function readSettings() {
  try {
    return JSON.parse(fs.readFileSync(settingsFile(), 'utf8'))
  } catch {
    return {}
  }
}

function writeSettings(patch) {
  const next = { ...readSettings(), ...patch }
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true })
  fs.writeFileSync(settingsFile(), JSON.stringify(next, null, 2))
  return next
}

// ───────────── Oyna ─────────────

if (!SMOKE && !app.requestSingleInstanceLock()) app.quit()

/** @type {BrowserWindow | null} */
let win = null

function isOurPage(url) {
  try {
    if (url.startsWith('file:')) return true
    const origin = new URL(url).origin
    // Касса открыта с сайта, с этого компьютера (главный терминал) или с главного терминала в локальной сети.
    return origin === ORIGIN || origin === new URL(homeUrl()).origin
  } catch {
    return false
  }
}

function createWindow({ show = true } = {}) {
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: app.getName(),
    backgroundColor: '#ebe8fb',
    icon: path.join(__dirname, 'build', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: !OFFLINE, // словари проверки орфографии скачиваются из интернета
      additionalArguments: OFFLINE ? ['--neopos-offline'] : [],
    },
  })
  Menu.setApplicationMenu(null)

  if (show) {
    win.once('ready-to-show', () => {
      if (readSettings().fullscreen) win.setFullScreen(true)
      else win.maximize()
      win.show()
    })
  }

  // Oynada faqat kassa sahifasi ochiladi; boshqa havolalar brauzerda.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (!OFFLINE && /^https?:/.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e, url) => {
    if (!isOurPage(url)) {
      e.preventDefault()
      if (!OFFLINE && /^https?:/.test(url)) shell.openExternal(url)
    }
  })

  // Internet bo'lmasa — "aloqa yo'q" sahifasi, u o'zi qayta urinadi.
  win.webContents.on('did-fail-load', (_e, code, _desc, url, isMainFrame) => {
    if (isMainFrame && code !== -3 && /^https?:/.test(url) && isOurPage(url)) {
      win.loadFile(path.join(__dirname, 'offline.html'), { query: { url: homeUrl(), mode: (OFFLINE ? 'offline-' : '') + netMode().mode } })
    }
  })

  win.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return
    const key = input.key.toLowerCase()
    if (input.key === 'F11') {
      e.preventDefault()
      win.setFullScreen(!win.isFullScreen())
      writeSettings({ fullscreen: win.isFullScreen() })
    } else if (input.key === 'F5' || (input.control && key === 'r')) {
      e.preventDefault()
      win.webContents.reload()
    } else if (input.control && input.shift && key === 'i') {
      win.webContents.toggleDevTools()
    }
  })

  win.on('closed', () => {
    win = null
    // Закрыли кассу — закрываем и бэк-офис, иначе программа останется работать без главного окна.
    panelWin?.close()
  })
  return openHome()
}

// ───────────── Локальная сеть: главный терминал и кассы, подключённые к нему ─────────────
// Главный терминал запускает на этом компьютере свой сервер NeoPos с базой на диске: касса работает
// без интернета, а сервер сам обменивается с облаком. Остальные кассы открывают кассу с его адреса.

const DEV_CLOUD_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/
const CLOUD_RE = /^https:\/\/[a-z0-9.-]+(:\d+)?$/i

/** { mode: 'cloud' } | { mode: 'main', token, cloud } | { mode: 'lan', host } */
function netMode() {
  const n = readSettings().net || {}
  if (!OFFLINE && n.mode === 'main' && typeof n.token === 'string' && typeof n.cloud === 'string') return n
  if (n.mode === 'lan' && IP_RE.test(String(n.host))) return n
  return { mode: OFFLINE ? 'main' : 'cloud' }
}

function homeUrl() {
  const n = netMode()
  return n.mode === 'main' ? LOCAL_URL : n.mode === 'lan' ? `http://${n.host}:${LOCAL_PORT}` : APP_URL
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function getJson(url, init = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeout ?? 4000) })
  if (!res.ok) throw new Error('http_' + res.status)
  return res.json()
}
async function waitFor(fn, ms) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try {
      const v = await fn()
      if (v) return v
    } catch {
      /* ещё не готово */
    }
    await sleep(500)
  }
  return null
}

/** @type {Electron.UtilityProcess | null} */
let serverProc = null
/** Кто ждёт ответа сервера: копия базы, восстановление */
const serverReplies = new Map()
let restarts = 0
let restartTimer = null

function startServer(cfg, dataDir = path.join(app.getPath('userData'), OFFLINE ? 'data' : 'local-db')) {
  if (serverProc) return
  let secret = readSettings().localSecret
  if (!secret) {
    secret = crypto.randomBytes(32).toString('hex')
    writeSettings({ localSecret: secret })
  }
  const logFile = path.join(app.getPath('userData'), 'local-server.log')
  try {
    if (fs.statSync(logFile).size > 5_000_000) fs.rmSync(logFile)
  } catch {
    /* журнала ещё нет */
  }
  const log = fs.createWriteStream(logFile, { flags: 'a' })
  const proc = utilityProcess.fork(path.join(PARTS, 'server', 'server.mjs'), [], {
    serviceName: 'NeoPos local server',
    stdio: 'pipe',
    env: {
      ...process.env,
      NODE_ENV: 'production',
      MIGRATIONS_DIR: path.join(PARTS, 'server', 'drizzle'),
      KASSA_DIR: path.join(PARTS, 'kassa'),
      PORT: String(LOCAL_PORT),
      JWT_SECRET: secret,
      ...(OFFLINE
        ? { OFFLINE_DATA: dataDir, OFFLINE_LAN: SMOKE ? '' : '1', RESTORE_FILE: cfg.restore ?? '', PANEL_DIR: path.join(PARTS, 'panel') }
        : {
            NEOPOS_LOCAL: '1',
            CLOUD_URL: cfg.cloud,
            SYNC_TOKEN: cfg.token,
            PGLITE_DIR: dataDir,
            HOST: '0.0.0.0',
            TELEGRAM_BOT_TOKEN: '',
            DATABASE_URL: '',
          }),
    },
  })
  proc.stdout?.pipe(log, { end: false })
  proc.stderr?.pipe(log, { end: false })
  proc.on('message', (m) => {
    if (m?.type === 'backup' || m?.type === 'restore') serverReplies.get(m.type)?.(m)
  })
  proc.on('exit', () => {
    for (const reply of serverReplies.values()) reply({ error: 'server_failed' })
    if (serverProc !== proc) return
    serverProc = null
    // Сервер офлайн-кассы упал сам — поднимаем снова, но не бесконечно.
    if (OFFLINE && ++restarts <= 5) restartTimer = setTimeout(() => startServer({ ...cfg, restore: undefined }, dataDir), 1000)
  })
  serverProc = proc
}

async function stopServer() {
  clearTimeout(restartTimer)
  const proc = serverProc
  if (!proc) return
  serverProc = null
  await new Promise((resolve) => {
    proc.once('exit', resolve)
    if (OFFLINE) proc.postMessage('stop')
    else proc.kill()
    setTimeout(() => {
      if (OFFLINE) proc.kill()
      resolve()
    }, OFFLINE ? 15_000 : 5000)
  })
}

const syncStatus = (origin = LOCAL_URL) => getJson(origin + '/api/sync/status')

function ownAddresses() {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => i.address)
}

/** Адреса своей локальной сети (x.x.x.1–254), где открыт нужный порт. */
async function scanPort(port) {
  const own = ownAddresses()
  const prefixes = [...new Set(own.map((a) => a.split('.').slice(0, 3).join('.')))].slice(0, 2)
  const targets = prefixes.flatMap((p) => Array.from({ length: 254 }, (_, i) => `${p}.${i + 1}`)).filter((ip) => !own.includes(ip))
  const found = []
  const probe = (ip) =>
    new Promise((resolve) => {
      const s = net.connect({ host: ip, port })
      const done = (ok) => {
        s.destroy()
        if (ok) found.push(ip)
        resolve()
      }
      s.setTimeout(400, () => done(false))
      s.on('connect', () => done(true))
      s.on('error', () => done(false))
    })
  for (let i = 0; i < targets.length; i += 64) await Promise.all(targets.slice(i, i + 64).map(probe))
  return found.sort((a, b) => Number(a.split('.')[3]) - Number(b.split('.')[3]))
}

/** Открывает кассу там, где она сейчас живёт. Главный терминал сначала поднимает свой сервер. */
async function openHome() {
  const n = netMode()
  if (n.mode !== 'main') return win.loadURL(homeUrl())
  await win.loadFile(path.join(__dirname, 'offline.html'), { query: { mode: 'starting' } })
  startServer(n)
  await waitFor(() => getJson(LOCAL_URL + '/api/health'), 120_000)
  // Касса открывается сама после включения компьютера. Записываем один раз: владелец может это выключить.
  if (OFFLINE && app.isPackaged && !SMOKE && !readSettings().autostart) {
    app.setLoginItemSettings({ openAtLogin: true })
    writeSettings({ autostart: true })
  }
  return win?.loadURL(LOCAL_URL)
}

/** Запускает сервер, ждёт первый обмен с облаком и получает токен кассы для этого компьютера. */
async function bringUpMain(cfg, dataDir) {
  startServer(cfg, dataDir)
  const first = await waitFor(async () => {
    const st = await syncStatus()
    return st.lastSyncAt ? st : null
  }, 120_000)
  if (!first) {
    const alive = !!serverProc
    await stopServer()
    throw new Error(alive ? 'no_sync' : 'server_failed')
  }
  const { deviceToken } = await getJson(LOCAL_URL + '/api/sync/adopt', { method: 'POST', headers: { Authorization: 'Bearer ' + cfg.token } })
  return deviceToken
}

/** Кладёт токен устройства в память страницы кассы на новом адресе и перезагружает её. */
async function openWithDevice(url, deviceToken) {
  await win.loadURL(url)
  await win.webContents.executeJavaScript(`localStorage.setItem('neopos.device', ${JSON.stringify(deviceToken)}); location.reload()`)
}

ipcMain.handle('neopos:net-status', async (e) => {
  if (!trusted(e)) return null
  const n = netMode()
  let sync = null
  if (!OFFLINE && n.mode !== 'cloud') sync = await syncStatus(new URL(homeUrl()).origin).catch(() => null)
  return { mode: n.mode, host: n.mode === 'lan' ? n.host : null, port: LOCAL_PORT, addresses: ownAddresses(), running: !!serverProc, sync }
})

ipcMain.handle('neopos:net-main-on', async (e, cfg) => {
  if (!trusted(e) || OFFLINE) return { ok: false, error: 'rejected' }
  const token = String(cfg?.token ?? '')
  const cloud = String(cfg?.cloud ?? '').replace(/\/+$/, '')
  if (!token || token.length > 4000 || !(CLOUD_RE.test(cloud) || (!app.isPackaged && DEV_CLOUD_RE.test(cloud)))) return { ok: false, error: 'bad_request' }
  if (netMode().mode !== 'cloud') return { ok: false, error: 'already_on' }
  try {
    const deviceToken = await bringUpMain({ token, cloud })
    writeSettings({ net: { mode: 'main', token, cloud } })
    // Главный терминал должен подняться сам после включения компьютера.
    if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: true })
    setTimeout(() => openWithDevice(LOCAL_URL, deviceToken).catch(() => {}), 300)
    return { ok: true }
  } catch (err) {
    await stopServer()
    return { ok: false, error: String(err?.message || err) }
  }
})

const offlineState = (origin) => getJson(origin + '/api/offline/state')
const isMainTerminal = (ip) =>
  (OFFLINE ? offlineState(`http://${ip}:${LOCAL_PORT}`) : syncStatus(`http://${ip}:${LOCAL_PORT}`))
    .then((st) => (OFFLINE ? st.app === 'neopos-offline' && st.setUp : st.mode === 'local'))
    .catch(() => false)

ipcMain.handle('neopos:net-lan-find', async (e) => {
  if (!trusted(e)) return []
  const out = []
  for (const ip of await scanPort(LOCAL_PORT)) if (await isMainTerminal(ip)) out.push({ ip })
  return out
})

ipcMain.handle('neopos:net-lan-on', async (e, host) => {
  if (!trusted(e)) return { ok: false, error: 'rejected' }
  const ip = String(host ?? '').trim()
  if (!IP_RE.test(ip)) return { ok: false, error: 'bad_request' }
  // Офлайн: пока заведение на этом компьютере не настроено, он может стать второй кассой; потом — уже нет.
  if (netMode().mode === 'main' && !(OFFLINE && (await offlineState(LOCAL_URL).then((s) => !s.setUp).catch(() => false)))) return { ok: false, error: 'already_on' }
  if (!(await isMainTerminal(ip))) return { ok: false, error: 'not_found' }
  writeSettings({ net: { mode: 'lan', host: ip } })
  if (OFFLINE) await stopServer()
  setTimeout(() => win?.loadURL(homeUrl()), 300)
  return { ok: true }
})

ipcMain.handle('neopos:net-off', async (e) => {
  if (!trusted(e)) return { ok: false, error: 'rejected' }
  const n = netMode()
  if (OFFLINE) {
    if (n.mode === 'main') return { ok: false, error: 'already_on' }
    writeSettings({ net: null })
    setTimeout(() => openHome().catch(() => {}), 300)
    return { ok: true }
  }
  if (n.mode === 'main') {
    // Пока продажи не дошли до облака, главный терминал выключать нельзя: они остались бы только здесь.
    const st = await syncStatus().catch(() => null)
    if (!st?.online) return { ok: false, error: 'not_synced' }
    await stopServer()
    if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: false })
  }
  writeSettings({ net: { mode: 'cloud' } })
  setTimeout(() => win?.loadURL(APP_URL), 300)
  return { ok: true }
})

app.on('before-quit', (e) => {
  if (!OFFLINE) return serverProc?.kill()
  // Сначала даём базе закрыться, потом выходим.
  if (!serverProc) return
  e.preventDefault()
  void stopServer().then(() => app.quit())
})

// ───────────── Бэк-офис офлайн-версии: отдельное окно на главном компьютере ─────────────

/** @type {BrowserWindow | null} */
let panelWin = null

function openPanel() {
  if (panelWin) {
    if (panelWin.isMinimized()) panelWin.restore()
    panelWin.focus()
    return panelWin
  }
  panelWin = new BrowserWindow({
    width: 1280,
    height: 800,
    show: !SMOKE,
    title: 'NeoPos',
    icon: path.join(__dirname, 'build', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload-panel.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
  })
  panelWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  panelWin.webContents.on('will-navigate', (e, url) => {
    if (new URL(url).origin !== LOCAL_URL) e.preventDefault()
  })
  panelWin.on('closed', () => {
    panelWin = null
  })
  panelWin.loadURL(LOCAL_URL + '/panel/').catch(() => {})
  return panelWin
}

ipcMain.handle('neopos:open-panel', (e) => {
  if (!OFFLINE || !trusted(e) || netMode().mode !== 'main') return false
  openPanel()
  return true
})

/** Окно Windows «Дата и время»: касса просит поставить настоящее время. */
ipcMain.handle('neopos:open-clock', async (e) => {
  if (!onMain(e)) return false
  await shell.openExternal('ms-settings:dateandtime')
  return true
})

// ───────────── Копии базы офлайн-версии ─────────────
// Сервер отдаёт базу одним файлом: в «Документы» этого компьютера и в выбранную папку (обычно на флешке).

const BACKUP_EVERY = 2 * 3_600_000

/** Ждёт одно сообщение сервера нужного вида. */
function serverReply(type, ms) {
  return new Promise((resolve) => {
    const done = (m) => {
      clearTimeout(timer)
      serverReplies.delete(type)
      resolve(m)
    }
    const timer = setTimeout(() => done({ error: 'timeout' }), ms)
    serverReplies.set(type, done)
  })
}

function backupState() {
  const b = readSettings().backup ?? {}
  const main = path.join(app.getPath(SMOKE ? 'userData' : 'documents'), 'NeoPos копии')
  return { id: b.id, folders: [main, b.extra].filter(Boolean).map((dir, i) => ({ dir, extra: i > 0, lastOk: b.log?.[dir]?.lastOk ?? null, error: b.log?.[dir]?.error ?? null })) }
}
const saveBackup = (patch) => writeSettings({ backup: { ...readSettings().backup, ...patch } })

let backupJob = null
function backupNow() {
  backupJob ??= (async () => {
    if (!backupState().id) saveBackup({ id: crypto.randomBytes(3).toString('hex') })
    const { id, folders } = backupState()
    let res = { error: 'server_failed' }
    if (serverProc) {
      const reply = serverReply('backup', 180_000)
      serverProc.postMessage({ type: 'backup', dirs: folders.map((f) => f.dir), id })
      res = await reply
    }
    if (!res.error && !res.results) return // заведение ещё не настроено — копировать нечего
    const log = { ...readSettings().backup?.log }
    for (const { dir } of folders) {
      const r = res.results?.find((x) => x.dir === dir)
      log[dir] = r?.ok ? { lastOk: Date.now(), error: null } : { ...log[dir], error: r?.error ?? res.error ?? 'failed' }
    }
    saveBackup({ log })
  })().finally(() => {
    backupJob = null
  })
  return backupJob
}

function scheduleBackups() {
  const check = () => {
    if (netMode().mode !== 'main' || !serverProc) return
    // Флешку могли вставить обратно: пока хоть одна папка отстаёт, пробуем снова.
    if (backupState().folders.some((f) => Date.now() - (f.lastOk ?? 0) > BACKUP_EVERY)) backupNow().catch(() => {})
  }
  setTimeout(check, 60_000)
  setInterval(check, 15 * 60_000)
}

/** Заменить базу копией можно, только пока заведение не настроено или база не открывается. */
async function restoreBackup(file) {
  const state = await offlineState(LOCAL_URL).catch(() => null)
  if (netMode().mode !== 'main' || state?.setUp) return { ok: false, error: 'already_on' }
  await stopServer()
  const reply = serverReply('restore', 180_000)
  startServer({ restore: file })
  const res = await reply
  if (res.error || !res.deviceToken) return { ok: false, error: res.error ?? 'failed' }
  setTimeout(() => openWithDevice(LOCAL_URL, res.deviceToken).catch(() => {}), 300)
  return { ok: true }
}

const onMain = (e) => OFFLINE && trusted(e) && netMode().mode === 'main'
ipcMain.handle('neopos:backup-status', (e) => (onMain(e) ? backupState() : { folders: [] }))
ipcMain.handle('neopos:backup-now', async (e) => {
  if (!onMain(e)) return { folders: [] }
  await backupNow()
  return backupState()
})
ipcMain.handle('neopos:backup-choose', async (e) => {
  if (!onMain(e)) return { folders: [] }
  const res = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] })
  if (!res.canceled && res.filePaths[0]) {
    await backupJob
    saveBackup({ extra: path.join(res.filePaths[0], 'NeoPos копии') })
    await backupNow()
  }
  return backupState()
})
ipcMain.handle('neopos:backup-restore', async (e) => {
  if (!onMain(e)) return { ok: false, error: 'rejected' }
  const res = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'NeoPos', extensions: ['neopos'] }] })
  return res.canceled || !res.filePaths[0] ? { ok: false, error: 'cancelled' } : restoreBackup(res.filePaths[0])
})

app.on('second-instance', () => {
  if (!win) return
  if (win.isMinimized()) win.restore()
  win.focus()
})

// ───────────── Chop etish ─────────────

/** So'rov faqat kassa sahifasidan kelgan bo'lsa qabul qilinadi. */
function trusted(e) {
  return isOurPage(e.senderFrame?.url ?? '')
}

/**
 * HTML hujjatni ko'rinmas oynada ochib, so'ramasdan printerga yuboradi.
 * Printer tanlanmagan bo'lsa — Windows'dagi asosiy printer.
 */
async function printHtml(html, deviceName) {
  const pw = new BrowserWindow({ show: false, webPreferences: { sandbox: true, javascript: false } })
  try {
    await pw.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
    await new Promise((resolve, reject) => {
      pw.webContents.print(
        { silent: true, printBackground: true, deviceName: deviceName || undefined, margins: { marginType: 'none' } },
        (ok, reason) => (ok ? resolve() : reject(new Error(reason || 'print_failed'))),
      )
    })
  } finally {
    pw.destroy()
  }
}

// ───────────── Печать на сетевой принтер по IP (ESC/POS, порт 9100) ─────────────

const IP_RE = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/
/** 72 мм рабочей ширины в CSS-пикселях (96 dpi): масштабируем чек под точки принтера. */
const SLIP_CSS_WIDTH = 272 // 72 мм при 96 точках на дюйм

/** Рисует один чек (HTML) картинкой шириной в точки принтера: 576 для 80 мм, 384 для 58 мм. */
async function renderSlip(html, dots) {
  const w = new BrowserWindow({ show: false, width: SLIP_CSS_WIDTH, height: 600, webPreferences: { offscreen: true, sandbox: true, javascript: false } })
  try {
    await w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
    // Окно Windows не бывает выше экрана, и длинный чек в нём обрезался бы. Поэтому размер листа задаём
    // самой странице: сначала узнаём высоту чека, потом снимаем его целиком.
    const page = w.webContents.debugger
    page.attach('1.3')
    const size = (height) => page.sendCommand('Emulation.setDeviceMetricsOverride', { width: SLIP_CSS_WIDTH, height, deviceScaleFactor: dots / SLIP_CSS_WIDTH, mobile: false })
    await page.sendCommand('Emulation.setScrollbarsHidden', { hidden: true })
    await size(100)
    const { cssContentSize } = await page.sendCommand('Page.getLayoutMetrics')
    await size(Math.min(7000, Math.ceil(cssContentSize.height)))
    const { data } = await page.sendCommand('Page.captureScreenshot', { format: 'png' })
    const img = nativeImage.createFromBuffer(Buffer.from(data, 'base64'))
    return img.getSize().width === dots ? img : img.resize({ width: dots, quality: 'best' })
  } finally {
    w.destroy()
  }
}

/** Картинка → команды ESC/POS: растр GS v 0 частями по 255 строк, пустой низ обрезается. */
function rasterCommands(img) {
  const { width, height } = img.getSize()
  const bmp = img.toBitmap() // BGRA
  const isInk = (x, y) => {
    const i = (y * width + x) * 4
    const lum = 0.114 * bmp[i] + 0.587 * bmp[i + 1] + 0.299 * bmp[i + 2]
    return bmp[i + 3] > 127 && lum < 160
  }
  let last = -1
  for (let y = height - 1; y >= 0 && last < 0; y--) {
    for (let x = 0; x < width; x += 2) {
      if (isInk(x, y)) {
        last = y
        break
      }
    }
  }
  const rows = Math.max(1, last + 16)
  const bytesPerRow = Math.ceil(width / 8)
  const parts = []
  for (let top = 0; top < rows; top += 255) {
    const h = Math.min(255, rows - top)
    const data = Buffer.alloc(bytesPerRow * h)
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < width; x++) {
        if (top + y < height && isInk(x, top + y)) data[y * bytesPerRow + (x >> 3)] |= 0x80 >> (x & 7)
      }
    }
    parts.push(Buffer.from([0x1d, 0x76, 0x30, 0x00, bytesPerRow & 0xff, bytesPerRow >> 8, h & 0xff, h >> 8]), data)
  }
  return Buffer.concat(parts)
}

function sendToPrinter(ip, port, buf) {
  return new Promise((resolve, reject) => {
    let finished = false
    const sock = net.connect({ host: ip, port })
    const fail = (err) => {
      if (finished) return
      finished = true
      sock.destroy()
      reject(err)
    }
    sock.setTimeout(5000, () => fail(new Error('printer_timeout')))
    sock.on('error', (err) => fail(new Error(err.code === 'ECONNREFUSED' ? 'printer_refused' : err.code === 'EHOSTUNREACH' ? 'printer_unreachable' : err.message)))
    sock.on('connect', () => sock.end(buf))
    sock.on('close', () => {
      if (finished) return
      finished = true
      resolve()
    })
  })
}

/** Задания на один принтер идут строго по очереди, разные принтеры печатают одновременно. */
const printerQueues = new Map()

/** Чеки (HTML) → готовые команды ESC/POS: картинка и отрез после каждого. */
async function escposJob(slips, width) {
  const dots = width === 58 ? 384 : 576
  const chunks = [Buffer.from([0x1b, 0x40])] // ESC @ — сброс принтера
  for (const html of slips) {
    chunks.push(rasterCommands(await renderSlip(html, dots)))
    chunks.push(Buffer.from([0x1b, 0x64, 0x04, 0x1d, 0x56, 0x42, 0x00])) // подача 4 строки и отрез
  }
  return Buffer.concat(chunks)
}

async function printToNetwork({ ip, port, width, slips }) {
  const job = await escposJob(slips, width)
  const key = `${ip}:${port}`
  const run = (printerQueues.get(key) ?? Promise.resolve()).catch(() => {}).then(() => sendToPrinter(ip, port, job))
  printerQueues.set(key, run)
  await run
  return job.length
}

// ───────────── Печать по USB-кабелю ─────────────

/** Только в проверочном запуске: «принтер» без железа, { path: канал Windows, name } */
let fakeUsb = null

const usb = require('./usb-print')({
  exe: path.join(__dirname, 'native', 'usbprint.exe'),
  readSettings,
  writeSettings,
  printHtml,
  fake: () => fakeUsb,
})

/** Бегунки, чеки и отчёты приходят со страницы: берём только строки разумного размера. */
const cleanSlips = (slips) => (Array.isArray(slips) ? slips.filter((s) => typeof s === 'string' && s.length < 2_000_000).slice(0, 30) : [])

/** { devices: подключены, но не настроены; printers: настроены на этом компьютере } */
ipcMain.handle('neopos:usb-state', async (e) => (trusted(e) ? usb.state() : { devices: [], printers: [] }))
ipcMain.handle('neopos:usb-printers', (e) => (trusted(e) ? usb.configured() : []))
ipcMain.handle('neopos:usb-save', (e, p) => (trusted(e) ? usb.save(p) : { ok: false, error: 'rejected' }))
ipcMain.handle('neopos:usb-remove', (e, id) => (trusted(e) ? usb.remove(String(id)) : { ok: false, error: 'rejected' }))
ipcMain.handle('neopos:usb-print', async (e, job) => {
  if (!trusted(e)) return { ok: false, error: 'rejected' }
  const slips = cleanSlips(job?.slips)
  if (!slips.length) return { ok: false, error: 'bad_job' }
  try {
    await usb.print(String(job.device), slips, () => escposJob(slips, Number(job.width)))
    return { ok: true }
  } catch (err) {
    return { ok: false, error: String(err?.message || err) }
  }
})

ipcMain.handle('neopos:print-net', async (e, job) => {
  if (!trusted(e)) return { ok: false, error: 'rejected' }
  const ip = String(job?.ip ?? '')
  const port = Number(job?.port ?? 9100)
  const slips = cleanSlips(job?.slips)
  if (!IP_RE.test(ip) || !(port > 0 && port < 65536) || !slips.length) return { ok: false, error: 'bad_job' }
  try {
    await printToNetwork({ ip, port, width: Number(job.width), slips })
    return { ok: true }
  } catch (err) {
    return { ok: false, error: String(err?.message || err) }
  }
})

/** Поиск принтеров: проверяем порт 9100 у всех адресов своей локальной сети (x.x.x.1–254). */
ipcMain.handle('neopos:scan-printers', async (e) => {
  if (!trusted(e)) return []
  return (await scanPort(9100)).map((ip) => ({ ip, network: ip.split('.').slice(0, 3).join('.') }))
})

ipcMain.handle('neopos:info', (e) => {
  if (!trusted(e)) return null
  return { version: app.getVersion(), printer: readSettings().printer || '' }
})

ipcMain.handle('neopos:printers', async (e) => {
  if (!trusted(e) || !win) return []
  const list = await win.webContents.getPrintersAsync()
  return list.map((p) => ({ name: p.name, displayName: p.displayName || p.name, isDefault: !!p.isDefault }))
})

ipcMain.handle('neopos:set-printer', (e, name) => {
  if (!trusted(e)) return false
  writeSettings({ printer: typeof name === 'string' ? name.slice(0, 200) : '' })
  return true
})

/**
 * Кнопка «Обновить» в кассе: проверяет новую версию программы. Если она есть — скачивает,
 * устанавливает и перезапускает программу. Если нет — касса просто перезагружает экран.
 */
ipcMain.handle('neopos:check-update', async (e) => {
  if (!trusted(e)) return { status: 'error', error: 'rejected' }
  if (OFFLINE) return { status: 'latest', version: app.getVersion() }
  if (!app.isPackaged) return { status: 'dev' }
  try {
    const { autoUpdater } = require('electron-updater')
    const result = await autoUpdater.checkForUpdates()
    if (!result || !result.isUpdateAvailable) return { status: 'latest', version: app.getVersion() }
    await result.downloadPromise
    setTimeout(() => autoUpdater.quitAndInstall(true, true), 1500)
    return { status: 'installing', version: result.updateInfo.version }
  } catch (err) {
    return { status: 'error', error: String(err?.message || err) }
  }
})

ipcMain.handle('neopos:print', async (e, html) => {
  if (!trusted(e) || typeof html !== 'string' || html.length > 2_000_000) return { ok: false, error: 'rejected' }
  try {
    await printHtml(html, readSettings().printer)
    return { ok: true }
  } catch (err) {
    return { ok: false, error: String(err?.message || err) }
  }
})

// ───────────── Ishga tushirish ─────────────

/**
 * Tekshiruv rejimi (`npm run smoke`): kassani yashirin oynada ochadi, ko'prik ishlashini,
 * printerlar ro'yxatini va chek ko'rinishini (PDF) tekshiradi, natijani chiqaradi.
 */
async function smoke() {
  const out = { url: APP_URL }
  try {
    await createWindow({ show: false })
    out.title = await win.webContents.executeJavaScript('document.title')
    out.bridge = await win.webContents.executeJavaScript('typeof window.neoposDesktop')
    out.info = await win.webContents.executeJavaScript('window.neoposDesktop.info()')
    out.printers = (await win.webContents.executeJavaScript('window.neoposDesktop.printers()')).length
    const pdfPath = process.argv.find((a) => a.startsWith('--pdf='))?.slice(6)
    if (pdfPath) {
      const html = fs.readFileSync(path.join(__dirname, 'build', 'sample-slip.html'), 'utf8')
      const pw = new BrowserWindow({ show: false, webPreferences: { sandbox: true, javascript: false } })
      await pw.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
      fs.writeFileSync(pdfPath, await pw.webContents.printToPDF({ printBackground: true, preferCSSPageSize: true, margins: { marginType: 'none' } }))
      pw.destroy()
      out.pdf = pdfPath
    }
    // --net-print=host:port — отправить пробный чек на сетевой принтер (или его имитацию)
    const netArg = process.argv.find((a) => a.startsWith('--net-print='))?.slice(12)
    if (netArg) {
      const [host, port] = netArg.split(':')
      const sample = fs.readFileSync(path.join(__dirname, 'build', 'sample-slip.html'), 'utf8')
      const started = Date.now()
      out.netBytes = await printToNetwork({ ip: host, port: Number(port), width: 80, slips: [sample, sample] })
      out.netMs = Date.now() - started
    }
    out.ok = out.bridge === 'object' && !!out.title
    // --local=<адрес облака>,<токен устройства> — поднять главный терминал во временной папке и открыть кассу с него
    const localArg = process.argv.find((a) => a.startsWith('--local='))?.slice(8)
    if (localArg) {
      const [cloud, token] = localArg.split(',')
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neopos-main-'))
      const deviceToken = await bringUpMain({ cloud, token }, dir)
      out.sync = await syncStatus()
      await win.loadURL(LOCAL_URL)
      await win.webContents.executeJavaScript(`localStorage.setItem('neopos.device', ${JSON.stringify(deviceToken)})`)
      await win.loadURL(LOCAL_URL)
      await sleep(2500)
      out.localTitle = await win.webContents.executeJavaScript('document.title')
      out.localBridge = await win.webContents.executeJavaScript('typeof window.neoposDesktop.netStatus')
      out.pinScreen = await win.webContents.executeJavaScript("!!document.querySelector('.pin-pad')")
      out.venue = await win.webContents.executeJavaScript("document.querySelector('.pin-brand span')?.textContent ?? null")
      // --shot=<файл.png> — открыть окно «Локальная сеть» и сохранить снимок экрана
      const shot = process.argv.find((a) => a.startsWith('--shot='))?.slice(7)
      if (shot) {
        writeSettings({ net: { mode: 'main', token, cloud } })
        win.setSize(1280, 800)
        win.showInactive()
        await win.webContents.executeJavaScript("document.querySelector('.pin-ico').click()")
        await sleep(300)
        out.menu = await win.webContents.executeJavaScript("[...document.querySelectorAll('.pin-menu-list button')].map((b) => b.textContent.trim())")
        await win.webContents.executeJavaScript("document.querySelectorAll('.pin-menu-list button')[1].click()")
        await sleep(6500)
        fs.writeFileSync(shot, (await win.webContents.capturePage()).toPNG())
        out.dialog = await win.webContents.executeJavaScript("document.querySelector('.dlg')?.innerText ?? null")
        writeSettings({ net: { mode: 'cloud' } })
      }
      await stopServer()
      out.ok = out.ok && out.sync?.mode === 'local' && out.pinScreen === true
    }
  } catch (err) {
    out.ok = false
    out.error = String(err?.message || err)
  }
  console.log('SMOKE ' + JSON.stringify(out))
  app.exit(out.ok ? 0 : 1)
}

/** Стол открывается сразу; после включения «Спрашивать количество гостей» в бэк-офисе касса спрашивает. */
async function smokeGuests(js, until, shot) {
  const r = {}
  const table = (n) => js(win, `[...document.querySelectorAll('button.table')].find((b) => b.querySelector('b').textContent.trim().endsWith(' ${n}')).click()`)
  await until(win, "document.querySelectorAll('button.table').length === 2")
  await table(1)
  r.opensAtOnce = !!(await until(win, "!!document.querySelector('.order-work') && !document.querySelector('.gpad')"))
  await shot(win, 'guests-1-order')
  await js(panelWin, "document.querySelector('aside nav a[href*=settings]').click()")
  const toggle = "[...document.querySelectorAll('label')].find((l) => l.textContent.includes('Спрашивать количество гостей'))"
  await until(panelWin, `!!${toggle}`)
  r.offByDefault = await js(panelWin, `!${toggle}.querySelector('input').checked`)
  await js(panelWin, `${toggle}.scrollIntoView({ block: 'center' }); ${toggle}.querySelector('input').click()`)
  await shot(panelWin, 'guests-2-switch')
  await js(panelWin, "document.querySelector('form').requestSubmit()")
  r.saved = !!(await until(panelWin, "document.body.innerText.includes('✓')"))
  await win.loadURL(LOCAL_URL)
  await until(win, "!!document.querySelector('.pin-pad') || !!document.querySelector('button.table')")
  if (await js(win, "!!document.querySelector('.pin-pad')")) await js(win, "for (const d of '4321') [...document.querySelectorAll('.pin-pad button')].find((b) => b.textContent.trim() === d).click()")
  await until(win, "document.querySelectorAll('button.table').length === 2")
  await table(2)
  r.asksWhenOn = !!(await until(win, "!!document.querySelector('.gpad')"))
  await js(win, "document.querySelector('.dlg h2 button').click()")
  r.ok = Object.values(r).every(Boolean)
  return r
}

/** «Шаблон чека»: четыре вида рисуются, выбор сохраняется, а счёт с кассы печатается уже по новому шаблону. */
async function smokeReceipt(js, until, shot) {
  const r = {}
  const shots = process.argv.find((a) => a.startsWith('--shots='))?.slice(8)
  const jobs = []
  const pipe = '\\\\.\\pipe\\neopos-usb-' + process.pid
  const printer = net.createServer((sock) => {
    const parts = []
    sock.on('error', () => {})
    sock.on('data', (d) => parts.push(d))
    sock.on('close', () => jobs.push(Buffer.concat(parts)))
  })
  await new Promise((resolve) => printer.listen(pipe, resolve))
  await js(
    panelWin,
    `(async () => {
      const call = (method, p, body) => fetch('/api' + p, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), Authorization: 'Bearer ' + localStorage.getItem('neopos.token') }, body: body && JSON.stringify(body) }).then((x) => x.json())
      const cat = await call('POST', '/categories', { name: { uz: 'Taomlar', ru: 'Блюда' } })
      for (const [uz, ru, price] of [['Osh', 'Плов', 38000], ['Shashlik', 'Шашлык', 18000]]) await call('POST', '/products', { name: { uz, ru }, categoryId: cat.id, price })
      const image = await fetch('/panel/brand/icon.png').then((x) => x.blob()).then((b) => new Promise((ok) => { const f = new FileReader(); f.onload = () => ok(f.result); f.readAsDataURL(b) }))
      await call('PUT', '/brand/logo', { image })
      await call('PATCH', '/settings', { ...(await call('GET', '/settings')), address: 'г. Ташкент, ул. Навои, 12', phone: '+998 90 123 45 67', receiptHeader: 'Wi-Fi: kafe2026', receiptFooter: 'Спасибо за визит!' })
    })()`,
  )
  const picked = (sel) => js(panelWin, `document.querySelector('${sel}').getAttribute('aria-checked') === 'true'`)
  const click = (sel) => js(panelWin, `document.querySelector('${sel}').click()`)
  await click('aside nav a[href*=receipt-template]')
  await until(panelWin, "!!document.querySelector('[data-receipt-preview]')")
  await until(panelWin, "[...document.querySelectorAll('label')].some((l) => l.textContent === 'Логотип' && !l.querySelector('input').disabled)")
  await js(panelWin, "[...document.querySelectorAll('label')].find((l) => l.textContent === 'Логотип').querySelector('input').click()")
  r.logo = !!(await until(panelWin, "!!document.querySelector('[data-receipt-preview] img.gr-logo')"))
  const seen = new Set()
  for (const [name, font] of [['classic', 'courier'], ['compact', 'consolas'], ['table', 'arial'], ['modern', 'arial']]) {
    await click(`[data-template=${name}]`)
    await click(`[data-font=${font}]`)
    await until(panelWin, `!!document.querySelector('[data-receipt-preview] .gr-${name}.gr-f-${font}')`)
    const html = await js(panelWin, "'<!doctype html><meta charset=utf-8><style>html,body{margin:0;background:#fff}#print-root{width:72mm;margin:0 auto}' + [...document.querySelectorAll('style')].map((x) => x.textContent).find((x) => x.includes('.gr-venue')) + '</style><div id=print-root>' + document.querySelector('[data-receipt-preview]').innerHTML + '</div>'")
    const job = await escposJob([html], 80)
    seen.add(job.toString('base64'))
    if (shots) fs.writeFileSync(path.join(shots, `receipt-${name}.png`), rasterToPng(job))
    await shot(panelWin, 'receipt-page-' + name)
  }
  r.templates = seen.size === 4
  const long = Array.from({ length: 60 }, (_, i) => `<div style="height:30px">${i}</div>`).join('') + '<div style="height:20px;background:#000"></div>'
  const rows = rasterRows(await escposJob([`<!doctype html><style>html,body{margin:0}</style>${long}`], 80))
  r.longIsWhole = rows.length > 3800 && rows.slice(3820, 3840).every((x) => x.every((b) => b === 0xff))
  await js(panelWin, "document.querySelector('form').requestSubmit()")
  await until(panelWin, "document.body.innerText.includes('✓')")
  await panelWin.loadURL(LOCAL_URL + '/panel/receipt-template')
  await until(panelWin, "!!document.querySelector('[data-template=modern]')")
  r.saved = (await picked('[data-template=modern]')) && (await picked('[data-font=arial]'))
  // Счёт с кассы: стол 1 открыт раньше, добавляем блюда и печатаем.
  fakeUsb = { path: pipe, name: 'XP-80C' }
  await win.loadURL(LOCAL_URL)
  await until(win, "!!document.querySelector('.pin-pad') || !!document.querySelector('button.table')")
  if (await js(win, "!!document.querySelector('.pin-pad')")) await js(win, "for (const d of '4321') [...document.querySelectorAll('.pin-pad button')].find((b) => b.textContent.trim() === d).click()")
  await until(win, "document.querySelectorAll('button.table').length === 2")
  await js(win, "[...document.querySelectorAll('button.table')].find((b) => b.querySelector('b').textContent.trim().endsWith(' 1')).click()")
  const dish = (name) => `[...document.querySelectorAll('.order-work button')].find((b) => b.textContent.includes('${name}'))`
  await until(win, `!!${dish('Плов')} || !!${dish('Блюда')}`)
  if (await js(win, `!${dish('Плов')}`)) await js(win, `${dish('Блюда')}.click()`)
  await until(win, `!!${dish('Плов')}`)
  await js(win, `${dish('Плов')}.click()`)
  await until(win, "!!document.querySelector('.rail-print') && !document.querySelector('.rail-print').disabled")
  await js(win, "document.querySelector('.rail-print').click()")
  r.printed = !!(await waitFor(async () => jobs.length > 0, 20_000))
  if (shots) jobs.forEach((job, i) => fs.writeFileSync(path.join(shots, `receipt-from-pos-${i}.png`), rasterToPng(job)))
  await shot(win, 'receipt-order')
  // Тот же счёт ещё раз: на бумаге появляется ещё одна чёрная полоса — «КОПИЯ».
  const first = jobs.length
  const black = (job) => rasterRows(job).filter((row) => row.filter((b) => b === 0xff).length > 45).length
  await until(win, "!document.querySelector('.rail-print').disabled")
  await js(win, "document.querySelector('.rail-print').click()")
  r.copyPrinted = !!(await waitFor(async () => jobs.length > first, 20_000))
  r.copyMarked = black(jobs.at(-1)) > black(jobs[first - 1]) + 5
  // Телефон официанта: страница открывается, заказ и счёт печатает эта касса, хотя на ней никто ничего не нажимал.
  const before = jobs.length
  const phone = await js(
    win,
    `(async () => {
      const call = (m, p, b, t) => fetch('/api/pos' + p, { method: m, headers: { ...(b ? { 'Content-Type': 'application/json' } : {}), Authorization: 'Bearer ' + t }, body: b && JSON.stringify(b) }).then((x) => x.json())
      const mine = sessionStorage.getItem('neopos.pos.session')
      const { code } = await call('POST', '/phones/invite', {}, mine)
      const { deviceToken } = await call('POST', '/phones/join', { code }, '')
      const { token } = await call('POST', '/pin', { pin: '4321' }, deviceToken)
      const boot = await call('GET', '/bootstrap', null, token)
      const ids = [crypto.randomUUID(), crypto.randomUUID()]
      const { receipt } = await call('POST', '/phone/order', { id: ids[0], tableId: boot.halls[0].tables[1].id, guests: 1, items: [{ productId: boot.products[0].id, qty: 2000, comment: 'без лука' }] }, token)
      if (receipt) await call('POST', '/phone/bill', { id: ids[1], receiptId: receipt.id }, token)
      let done = []
      for (let i = 0; i < 100 && !(done.length && done.every((j) => j.done)); i++) {
        await new Promise((ok) => setTimeout(ok, 200))
        done = await Promise.all(ids.map((id) => call('GET', '/phone/jobs/' + id, null, token)))
      }
      if (receipt) await call('DELETE', '/phones/' + (await fetch('/api/pos/phones', { headers: { Authorization: 'Bearer ' + mine } }).then((x) => x.json()))[0].id, null, mine)
      return { page: (await fetch('/phone')).ok, errors: done.flatMap((j) => (j.parts ?? [{ error: j.error }]).map((p) => p.error)), done: done.every((j) => j.done) }
    })()`,
  )
  r.phonePage = phone.page
  r.phonePrinted = phone.done && phone.errors.every((e) => e === null) && jobs.length >= before + 2
  if (!r.phonePrinted) console.log('phone', JSON.stringify(phone), jobs.length - before)
  if (shots) jobs.slice(before).forEach((job, i) => fs.writeFileSync(path.join(shots, `phone-print-${i}.png`), rasterToPng(job)))
  if (shots) fs.writeFileSync(path.join(shots, 'receipt-copy.png'), rasterToPng(jobs.at(-1)))
  // Чёрная полоса «ИТОГО» есть только в «Современном»: ищем строку точек почти целиком чёрную.
  r.newLook = jobs.some((job) => rasterRows(job).some((row) => row.filter((b) => b === 0xff).length > 45))
  fakeUsb = null
  printer.close()
  await win.loadURL(LOCAL_URL)
  await until(win, "!!document.querySelector('.pin-pad') || !!document.querySelector('button.table')")
  if (await js(win, "!!document.querySelector('.pin-pad')")) await js(win, "for (const d of '4321') [...document.querySelectorAll('.pin-pad button')].find((b) => b.textContent.trim() === d).click()")
  await until(win, "document.querySelectorAll('button.table').length === 2")
  await js(win, "document.querySelector('header button.ico').click()")
  await until(win, "!!document.querySelector('.cp-tile')")
  r.ok = Object.values(r).every(Boolean)
  return r
}

/** Строки растра из задания ESC/POS (для проверки): как принтер, читаем подряд блоки GS v 0. */
function rasterRows(job) {
  const rows = []
  const head = Buffer.from([0x1d, 0x76, 0x30, 0x00])
  for (let i = job.indexOf(head); i >= 0; i = job.indexOf(head, i)) {
    const bytes = job[i + 4] | (job[i + 5] << 8)
    const h = job[i + 6] | (job[i + 7] << 8)
    for (let y = 0; y < h; y++) rows.push(job.subarray(i + 8 + y * bytes, i + 8 + (y + 1) * bytes))
    i += 8 + bytes * h
  }
  return rows
}
function rasterToPng(job) {
  const rows = rasterRows(job)
  const width = rows[0].length * 8
  const px = Buffer.alloc(width * rows.length * 4, 255)
  rows.forEach((row, y) => {
    for (let x = 0; x < width; x++) if (row[x >> 3] & (0x80 >> (x & 7))) px.fill(0, (y * width + x) * 4, (y * width + x) * 4 + 3)
  })
  return nativeImage.createFromBitmap(px, { width, height: rows.length }).toPNG()
}

/** Официант без прав видит в меню кассы только «Меню» и «Чеки» и не получает выручку смены. */
async function smokeWaiter(js, until, shot) {
  const r = {}
  const pin = async (code) => {
    await js(win, "document.querySelector('.cp-bottom .cp-tile:nth-child(2)').click()")
    await until(win, "!!document.querySelector('.pin-pad')")
    await js(win, `for (const d of '${code}') [...document.querySelectorAll('.pin-pad button')].find((b) => b.textContent.trim() === d).click()`)
    await until(win, "!!document.querySelector('header button.ico') && !document.querySelector('.pin-pad')")
    if (!(await js(win, "!!document.querySelector('.cp-tile')"))) await js(win, "document.querySelector('header button.ico').click()")
    await until(win, "!!document.querySelector('.cp-tile')")
  }
  const tiles = () => js(win, "[...document.querySelectorAll('.cp-tile')].map((b) => b.textContent)")
  await pin('1111')
  r.tiles = (await tiles()).join(', ')
  r.money = await js(win, "fetch('/api/pos/shift', { headers: { Authorization: 'Bearer ' + sessionStorage.getItem('neopos.pos.session') } }).then((x) => x.json()).then((x) => (x.shift ? (x.summary ? 'visible' : 'hidden') : 'no shift'))")
  await shot(win, 'waiter-menu')
  await pin('4321')
  r.owner = (await tiles()).length
  r.ownerMoney = await js(win, "fetch('/api/pos/shift', { headers: { Authorization: 'Bearer ' + sessionStorage.getItem('neopos.pos.session') } }).then((x) => x.json()).then((x) => (x.shift ? (x.summary ? 'visible' : 'hidden') : 'no shift'))")
  r.ok = r.tiles === 'Menyu, Cheklar, Yangilash, Chiqish, To‘liq ekran' && r.owner === 16 && r.money === 'hidden' && r.ownerMoney === 'visible'
  return r
}

/**
 * Защита от воровства: официант не видит оплату, кассир возвращает чек только с ПИН-кодом администратора,
 * закрывает смену вслепую; в бэк-офисе есть выключатели.
 */
async function smokeGuard(js, until, shot) {
  const r = {}
  const pin = async (code) => {
    for (let i = 0; i < 4 && !(await js(win, "!!document.querySelector('.cp-tile')")); i++) {
      await js(win, "document.querySelector('header button.ico').click()")
      await sleep(400)
    }
    await until(win, "!!document.querySelector('.cp-bottom .cp-tile')")
    await js(win, "document.querySelector('.cp-bottom .cp-tile:nth-child(2)').click()")
    await until(win, "!!document.querySelector('.pin-pad')")
    await js(win, `for (const d of '${code}') [...document.querySelectorAll('.pin-pad button')].find((b) => b.textContent.trim() === d).click()`)
    await until(win, "!!document.querySelector('header button.ico') && !document.querySelector('.pin-pad')")
    if (!(await js(win, "!!document.querySelector('.cp-tile')"))) await js(win, "document.querySelector('header button.ico').click()")
    await until(win, "!!document.querySelector('.cp-tile')")
  }
  const button = (text) => `[...document.querySelectorAll('button')].find((b) => b.textContent.includes('${text}'))`
  const click = async (text) => {
    await until(win, `!!${button(text)}`)
    await js(win, `${button(text)}.click()`)
  }
  const type = (sel, i, v) =>
    js(win, `(() => { const el = document.querySelectorAll('${sel}')[${i}]; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, '${v}'); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  // Кассир со всеми правами на кассе, но без бэк-офиса; один оплаченный чек и один открытый у официанта.
  r.ready = await js(
    panelWin,
    `(async () => {
      const call = (m, p, body, token) => fetch('/api' + p, { method: m, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), Authorization: 'Bearer ' + (token ?? localStorage.getItem('neopos.token')) }, body: body ? JSON.stringify(body) : undefined }).then((x) => x.json())
      const role = (await call('GET', '/roles')).find((x) => !x.panelAccess && x.permissions.includes('shift.open_close'))
      await call('PATCH', '/roles/' + role.id, { name: role.name, panelAccess: false, terminalAccess: true, maxDiscount: 10, permissions: [...role.permissions, 'receipt.refund', 'receipt.reopen', 'receipt.discount'] })
      return !!(await call('POST', '/staff', { name: 'Кассир Проба', roleId: role.id, pin: '3333', lang: 'ru' })).id
    })()`,
  )
  const api = (body) => js(win, `(async () => { const call = (m, p, b) => fetch('/api/pos' + p, { method: m, headers: { ...(b ? { 'Content-Type': 'application/json' } : {}), Authorization: 'Bearer ' + sessionStorage.getItem('neopos.pos.session') }, body: b ? JSON.stringify(b) : undefined }).then((x) => x.json()); ${body} })()`)
  await pin('1111')
  r.waiterReceipt = await api("const boot = await call('GET', '/bootstrap'); const c = await call('POST', '/receipts', {}); await call('POST', '/receipts/' + c.id + '/items', { productId: boot.products[0].id, qty: 2000 }); return !!c.id")
  await click('Cheklar')
  await until(win, "!!document.querySelector('.rc-row')")
  await js(win, "document.querySelector('.rc-row').click()")
  await until(win, "!!document.querySelector('.rc-detail .btn.send')")
  await js(win, "document.querySelector('.rc-detail .btn.send').click()")
  r.waiterNoPay = !!(await until(win, "!!document.querySelector('.order-work .btn.send') && !document.querySelector('.order-work .btn.close')"))
  await shot(win, 'guard-1-waiter-order')
  await pin('3333')
  r.cashierPaid = await api("const boot = await call('GET', '/bootstrap'); const c = await call('POST', '/receipts', {}); const f = await call('POST', '/receipts/' + c.id + '/items', { productId: boot.products[0].id, qty: 1000 }); const p = await call('POST', '/receipts/' + c.id + '/pay', { payments: [{ methodId: boot.paymentMethods.find((m) => m.kind === 'cash').id, amount: f.total }] }); return boot.blindClose === true && !!p.receipt")
  await shot(win, 'guard-2-cashier-menu')
  r.blindTile = await js(win, "[...document.querySelectorAll('.cp-tile')].some((b) => b.textContent === 'Кассовая смена') && ![...document.querySelectorAll('.cp-tile')].some((b) => b.textContent === 'Создать отчёт')")
  await click('Чеки')
  await sleep(600)
  await js(win, "document.querySelectorAll('.rc .tabs button')[1].click()")
  await sleep(800)
  await shot(win, 'guard-3-closed')
  await js(win, "document.querySelector('.rc-row').click()")
  await sleep(600)
  await click('Возврат')
  r.asksReason = !!(await until(win, "!!document.querySelector('.approve .pin-pad')"))
  await type('.approve input', 0, 'Гость отказался')
  for (const d of '9999') await js(win, `[...document.querySelectorAll('.approve .pin-pad button')].find((b) => b.textContent.trim() === '${d}').click()`)
  await shot(win, 'guard-4-approve')
  await click('Подтвердить')
  r.wrongPin = !!(await until(win, "document.querySelector('.approve .err')?.textContent.includes('Неверный')"))
  for (const d of '4321') await js(win, `[...document.querySelectorAll('.approve .pin-pad button')].find((b) => b.textContent.trim() === '${d}').click()`)
  await click('Подтвердить')
  r.refunded = !!(await until(win, "!document.querySelector('.approve')"))
  await sleep(600)
  await shot(win, 'guard-5-refunded')
  await pin('3333')
  // Остальные чеки закрываем, чтобы увидеть саму форму пересчёта.
  await api("const cash = (await call('GET', '/bootstrap')).paymentMethods.find((m) => m.kind === 'cash').id; for (const c of (await call('GET', '/receipts')).receipts) { const f = await call('GET', '/receipts/' + c.id); if (f.total) await call('POST', '/receipts/' + c.id + '/pay', { payments: [{ methodId: cash, amount: f.total }] }); else await call('DELETE', '/receipts/' + c.id) }")
  await click('Кассовая смена')
  r.blind = !!(await until(win, "document.querySelector('.dlg')?.innerText.includes('Расхождение увидит владелец')"))
  r.noSums = await js(win, "!document.querySelector('.dlg').innerText.includes('Выручка')")
  r.countsCard = (await js(win, "document.querySelectorAll('.dlg form input').length")) === 2
  await shot(win, 'guard-6-blind-close')
  await js(win, "document.querySelector('.dlg h2 button').click()")
  await js(panelWin, "document.querySelector('aside nav a[href*=settings]').click()")
  r.switches = !!(await until(panelWin, "document.body.innerText.includes('Закрытие смены вслепую')"))
  await js(panelWin, "[...document.querySelectorAll('h2')].find((h) => h.textContent.includes('Защита')).scrollIntoView({ block: 'center' })")
  await shot(panelWin, 'guard-7-settings')
  await js(panelWin, "document.querySelector('aside nav a[href*=roles]').click()")
  const row = "[...document.querySelectorAll('tbody tr')].find((x) => x.textContent.includes('Кассир'))"
  await until(panelWin, `!!${row}?.querySelector('button')`)
  await js(panelWin, `[...${row}.querySelectorAll('button')].at(-1).click()`)
  r.limit = !!(await until(panelWin, "document.body.innerText.includes('Лимит скидки, %') && document.body.innerText.includes('Закрывать чек в долг')"))
  await js(panelWin, "[...document.querySelectorAll('label')].find((l) => l.textContent.includes('Лимит скидки')).scrollIntoView({ block: 'center' })")
  await shot(panelWin, 'guard-8-role')
  await pin('4321')
  // Смену закрыли с одной суммой, открывают с другой: касса спрашивает причину.
  await api("await call('POST', '/shift/close', { countedCash: 500000 })")
  await win.loadURL(LOCAL_URL)
  await until(win, "!!document.querySelector('.pin-pad') || !!document.querySelector('form .btn.close')")
  if (await js(win, "!!document.querySelector('.pin-pad')")) await js(win, "for (const d of '4321') [...document.querySelectorAll('.pin-pad button')].find((b) => b.textContent.trim() === d).click()")
  await until(win, "!!document.querySelector('form .btn.close')")
  await type('form input', 0, '300000')
  await js(win, "document.querySelector('form').requestSubmit()")
  r.openingAsks = !!(await until(win, "document.querySelectorAll('form input').length === 2 && document.querySelector('form .btn.close').disabled"))
  await type('form input', 1, 'Отдали владельцу')
  await shot(win, 'guard-9-opening')
  await js(win, "document.querySelector('form').requestSubmit()")
  r.openingDone = !!(await until(win, "!document.querySelector('form') && !!document.querySelector('header button.ico')"))
  await panelWin.loadURL(LOCAL_URL + '/panel/reports')
  await until(panelWin, "[...document.querySelectorAll('button')].some((b) => b.textContent === 'Подозрительные')")
  await js(panelWin, "[...document.querySelectorAll('button')].find((b) => b.textContent === 'Подозрительные').click()")
  r.report = !!(await until(panelWin, "document.body.innerText.includes('Отдали владельцу') && document.body.innerText.includes('Копия счёта')"))
  await shot(panelWin, 'guard-10-suspicious')
  await js(win, "document.querySelector('header button.ico').click()")
  await until(win, "!!document.querySelector('.cp-tile')")
  r.ok = Object.values(r).every(Boolean)
  return r
}

/** Склад: техкарта с новым ингредиентом, продажа на кассе списала его, инвентаризация показала недостачу. */
async function smokeStock(js, until, shot) {
  const r = {}
  const kassa = (body) => js(win, `(async () => { const call = (m, p, b) => fetch('/api/pos' + p, { method: m, headers: { ...(b ? { 'Content-Type': 'application/json' } : {}), Authorization: 'Bearer ' + sessionStorage.getItem('neopos.pos.session') }, body: b ? JSON.stringify(b) : undefined }).then((x) => x.json()); ${body} })()`)
  const set = (el, v) =>
    js(panelWin, `(() => { const el = ${el}; Object.getOwnPropertyDescriptor((el.tagName === 'SELECT' ? HTMLSelectElement : HTMLInputElement).prototype, 'value').set.call(el, '${v}'); el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })) })()`)
  const submit = () => js(panelWin, "[...document.querySelectorAll('[role=dialog] form')].at(-1).requestSubmit()")
  const tab = (text) => js(panelWin, `[...document.querySelectorAll('[role=tab]')].find((b) => b.textContent === '${text}').click()`)
  await js(panelWin, 'window.confirm = () => true; 1')
  const dish = await kassa("return (await call('GET', '/bootstrap')).products[0]")
  await js(panelWin, "document.querySelector('aside nav a[href*=menu]').click()")
  const row = `[...document.querySelectorAll('tbody tr')].find((x) => x.textContent.includes(${JSON.stringify(dish.name.ru)}))`
  await until(panelWin, `!!${row}`)
  await js(panelWin, `[...${row}.querySelectorAll('button')].find((b) => b.textContent.includes('Техкарта')).click()`)
  await until(panelWin, "!!document.querySelector('[data-recipe-line] select')")
  await set("document.querySelector('[data-recipe-line] select')", 'new')
  await until(panelWin, "document.querySelectorAll('[role=dialog]').length === 2")
  const last = "[...document.querySelectorAll('[role=dialog]')].at(-1)"
  await set(`${last}.querySelectorAll('input')[1]`, 'Рис Проба')
  await set(`${last}.querySelectorAll('input')[2]`, '20000')
  await submit()
  await until(panelWin, "document.querySelectorAll('[role=dialog]').length === 1 && document.querySelector('[data-recipe-line] select').value.length > 10")
  await set("document.querySelector('[data-recipe-line] input')", '250')
  await sleep(300)
  await shot(panelWin, 'stock-1-recipe')
  await submit()
  // 250 г по 20 000 за кг
  r.cost = !!(await until(panelWin, `!document.querySelector('[role=dialog]') && ${row}?.textContent.includes('✓ Техкарта') && /5\\s000/.test(${row}.textContent)`))
  await js(panelWin, "document.querySelector('aside nav a[href*=supplies]').click()")
  await until(panelWin, "[...document.querySelectorAll('[role=tab]')].some((b) => b.textContent === 'Инвентаризация')")
  await tab('Инвентаризация')
  const count = async (value) => {
    await until(panelWin, "[...document.querySelectorAll('button')].some((b) => b.textContent.includes('Начать инвентаризацию'))")
    await js(panelWin, "[...document.querySelectorAll('button')].find((b) => b.textContent.includes('Начать инвентаризацию')).click()")
    const field = "[...document.querySelectorAll('[data-count-row]')].find((x) => x.textContent.includes('Рис Проба'))"
    await until(panelWin, `!!${field}`)
    const blind = await js(panelWin, `${field}.querySelector('input').value === ''`)
    await set(`${field}.querySelector('input')`, value)
    await sleep(300)
    await submit()
    await until(panelWin, "!document.querySelector('[role=dialog]') && !!document.querySelector('tbody tr.cursor-pointer')")
    return blind
  }
  r.blind = await count('10')
  r.sold = await kassa(`const c = await call('POST', '/receipts', {}); const f = await call('POST', '/receipts/' + c.id + '/items', { productId: '${dish.id}', qty: 4000 }); const cash = (await call('GET', '/bootstrap')).paymentMethods.find((m) => m.kind === 'cash').id; return !!(await call('POST', '/receipts/' + c.id + '/pay', { payments: [{ methodId: cash, amount: f.total }] })).receipt`)
  await count('8,5')
  await until(panelWin, "document.querySelectorAll('tbody tr').length === 2")
  await js(panelWin, "document.querySelector('tbody tr').click()")
  // Было 10 кг, по чекам ушёл 1 кг, насчитали 8,5: не хватает 0,5 кг = 2 порции
  r.shortage = !!(await until(panelWin, "(() => { const t = document.querySelector('[role=dialog]')?.innerText ?? ''; return t.includes('9 кг') && t.includes('−0,5') && t.includes('≈ 2 порц.') })()"))
  await shot(panelWin, 'stock-2-count')
  r.ok = Object.values(r).every(Boolean)
  return r
}

/** Вход по карте: считыватель — это очень быстрая клавиатура, поэтому нажимаем настоящие клавиши. */
async function smokeCard(js, until, shot) {
  const r = {}
  const scan = async (w, code, enter = true) => {
    w.webContents.focus()
    for (const c of code) {
      w.webContents.sendInputEvent({ type: 'keyDown', keyCode: c })
      w.webContents.sendInputEvent({ type: 'char', keyCode: c })
      w.webContents.sendInputEvent({ type: 'keyUp', keyCode: c })
      await sleep(8)
    }
    if (enter) for (const type of ['keyDown', 'char', 'keyUp']) w.webContents.sendInputEvent({ type, keyCode: 'Enter' })
    await sleep(300)
  }
  const kassa = (body) => js(win, `(async () => { const call = (m, p, b) => fetch('/api/pos' + p, { method: m, headers: { ...(b ? { 'Content-Type': 'application/json' } : {}), Authorization: 'Bearer ' + sessionStorage.getItem('neopos.pos.session') }, body: b ? JSON.stringify(b) : undefined }).then((x) => x.json()); ${body} })()`)
  const leave = async () => {
    await js(win, "document.querySelector('.session-bar button').click()")
    await until(win, "!!document.querySelector('.pin-pad') && !document.querySelector('.session-bar')")
  }
  const name = (n) => until(win, `document.querySelector('.session-name')?.textContent === '${n}'`)
  const button = (text) => `[...document.querySelectorAll('button')].find((b) => b.textContent.includes('${text}'))`
  const click = async (w, text) => {
    await until(w, `!!${button(text)}`)
    await js(w, `${button(text)}.click()`)
  }
  await panelWin.loadURL(LOCAL_URL + '/panel/staff')
  const bind = async (row, code) => {
    await until(panelWin, `!!${row}?.querySelector('button')`)
    await js(panelWin, `${row}.querySelector('button').click()`)
    await click(panelWin, 'Привязать карту')
    await until(panelWin, "document.querySelector('[data-card]').innerText.includes('Приложите карту')")
    await scan(panelWin, code)
    const read = await js(panelWin, "document.querySelector('[data-card]')?.innerText.includes('Карта прочитана') === true")
    const clean = await js(panelWin, `!document.querySelector('[role=dialog] input').value.includes('${code.slice(0, 4)}')`)
    await shot(panelWin, 'card-1-bind')
    await js(panelWin, "document.querySelector('[role=dialog] form').requestSubmit()")
    return read && clean && !!(await until(panelWin, `!document.querySelector('[role=dialog]') && ${row}.textContent.includes('✓')`))
  }
  const cashier = "[...document.querySelectorAll('tbody tr')].find((x) => x.textContent.includes('Кассир Проба'))"
  const boss = "document.querySelector('tbody tr')"
  r.bound = await bind(cashier, 'A1B2C3D4')
  r.ownerBound = await bind(boss, '0012345678')
  await leave()
  await win.loadURL(LOCAL_URL)
  r.hint = !!(await until(win, "document.querySelector('.pin-hint')?.textContent.includes('Приложите карту')"))
  await shot(win, 'card-2-login')
  await scan(win, '9998887776')
  r.unknown = !!(await until(win, "document.querySelector('.pin-body .err').textContent.includes('ни к кому не привязана')"))
  await js(win, "for (const d of '3333') [...document.querySelectorAll('.pin-pad button')].find((b) => b.textContent.trim() === d).click()")
  r.pinOff = !!(await until(win, "document.querySelector('.pin-body .err').textContent.includes('ПИН-код отключён')"))
  // Считыватель без Enter и с буквами
  await scan(win, 'A1B2C3D4', false)
  r.login = !!(await name('Кассир Проба'))
  await leave()
  await scan(win, 'A1B2C3D4')
  r.loginEnter = !!(await name('Кассир Проба'))
  // Карту приложили на экране оплаты: чек не должен закрыться сам.
  if (!r.loginEnter) {
    await shot(win, 'card-failed')
    return { ...r, screen: await js(win, 'document.body.innerText.slice(0, 400)'), ok: false }
  }
  const id = await kassa("const boot = await call('GET', '/bootstrap'); const c = await call('POST', '/receipts', {}); await call('POST', '/receipts/' + c.id + '/items', { productId: boot.products[0].id, qty: 1000 }); return c.id")
  if (!(await js(win, "!!document.querySelector('.cp-tile')"))) await js(win, "document.querySelector('header button.ico').click()")
  await click(win, 'Чеки')
  await until(win, "!!document.querySelector('.rc-row')")
  await js(win, "document.querySelector('.rc-row').click()")
  await until(win, "!!document.querySelector('.rc-detail .btn.send')")
  await js(win, "document.querySelector('.rc-detail .btn.send').click()")
  await until(win, "!!document.querySelector('.order-work .btn.close')")
  await js(win, "document.querySelector('.order-work .btn.close').click()")
  await sleep(600)
  await shot(win, 'card-3-pay')
  await scan(win, '0012345678')
  await sleep(500)
  r.payNotTriggered = (await kassa(`return (await call('GET', '/receipts/${id}')).status`)) === 'open'
  await kassa(`const f = await call('GET', '/receipts/${id}'); await call('POST', '/receipts/${id}/pay', { payments: [{ methodId: (await call('GET', '/bootstrap')).paymentMethods.find((m) => m.kind === 'cash').id, amount: f.total }] })`)
  // Возврат: причину пишут в поле, карта владельца печатается туда же, но в причину не попадает.
  await win.loadURL(LOCAL_URL)
  await name('Кассир Проба')
  if (!(await js(win, "!!document.querySelector('.cp-tile')"))) await js(win, "document.querySelector('header button.ico').click()")
  await click(win, 'Чеки')
  await sleep(600)
  await js(win, "document.querySelectorAll('.rc .tabs button')[1].click()")
  await sleep(800)
  await js(win, "document.querySelector('.rc-row').click()")
  await click(win, 'Возврат')
  await until(win, "!!document.querySelector('.approve .pin-pad')")
  await js(win, "document.querySelector('.approve input').focus()")
  await scan(win, '0012345678')
  r.waitsReason = !!(await until(win, "document.querySelector('.approve .ok')?.textContent.includes('Карта принята') && document.querySelector('.approve input').value === ''"))
  await shot(win, 'card-4-approve')
  await js(win, "(() => { const el = document.querySelector('.approve input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, 'Холодный плов'); el.dispatchEvent(new Event('input', { bubbles: true })); el.focus() })()")
  await sleep(200)
  await scan(win, '0012345678')
  r.approved = !!(await until(win, "!document.querySelector('.approve')"))
  await sleep(500)
  const last = (await kassa(`return await call('GET', '/receipts/${id}/history')`)).at(-1)
  r.reasonClean = last.data.reason === 'Холодный плов' && !!last.data.approvedBy
  // Карту владельца отвязываем: дальше он входит ПИН-кодом.
  await js(panelWin, `${boss}.querySelector('button').click()`)
  await click(panelWin, 'Отвязать')
  await js(panelWin, "document.querySelector('[role=dialog] form').requestSubmit()")
  r.unbound = !!(await until(panelWin, `!document.querySelector('[role=dialog]') && !${boss}.textContent.includes('✓')`))
  await leave()
  await js(win, "for (const d of '4321') [...document.querySelectorAll('.pin-pad button')].find((b) => b.textContent.trim() === d).click()")
  r.ownerPin = !!(await until(win, "!!document.querySelector('.session-bar') && !document.querySelector('.pin-pad')"))
  r.ok = Object.values(r).every(Boolean)
  return r
}

/** Владелец забыл пароль: код из первой настройки, новый пароль, запрос в поддержку, печать нового кода. */
async function smokeRecovery(js, until, shot, code, password) {
  const r = {}
  const next = crypto.randomBytes(9).toString('hex')
  const type = (sel, v) =>
    js(panelWin, `(() => { const el = document.querySelector('${sel}'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(v)}); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  const click = (text) => js(panelWin, `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '${text}').click()`)
  const send = () => js(panelWin, "document.querySelector('form').requestSubmit()")
  await js(panelWin, "localStorage.removeItem('neopos.token')")
  await panelWin.loadURL(LOCAL_URL + '/panel/')
  await until(panelWin, "document.body.innerText.includes('Забыли пароль?')")
  await shot(panelWin, 'recovery-1-login')
  await click('Забыли пароль?')
  await until(panelWin, "document.body.innerText.includes('Восстановление пароля')")
  await shot(panelWin, 'recovery-2-code')
  await type('form input', 'AAAA-AAAA-AAAA-AAAA')
  await send()
  r.wrong = !!(await until(panelWin, "document.body.innerText.includes('Код неверный')"))
  await click('Кода нет — обратиться в NeoPos')
  r.request = /^([0-9A-Z]{4}-){13}[0-9A-Z]{4}$/.test(await until(panelWin, "document.querySelector('[data-recovery-request]')?.textContent.trim()"))
  r.phone = await js(panelWin, "/^\\+998 \\d\\d \\d{3}-\\d\\d-\\d\\d$/.test(document.querySelector('[data-support-phone]')?.textContent.trim())")
  await shot(panelWin, 'recovery-3-support')
  await type('form input', '00000 00000')
  await send()
  r.wrongAnswer = !!(await until(panelWin, "document.body.innerText.includes('Ответ не подходит')"))
  await click('Назад')
  await until(panelWin, "document.body.innerText.includes('Восстановление пароля')")
  await type('form input', code.toLowerCase())
  await send()
  r.login = (await until(panelWin, "document.querySelector('input[type=password]') && document.querySelector('form input').value")) === 'admin'
  await shot(panelWin, 'recovery-4-password')
  await type('input[type=password]', next)
  await send()
  const second = await until(panelWin, "document.querySelector('[data-recovery-code]')?.textContent")
  r.newCode = !!second && second !== code
  await shot(panelWin, 'recovery-5-new-code')
  await click('Код сохранён, войти')
  r.signedIn = !!(await until(panelWin, "!!document.querySelector('aside nav a')"))
  const post = (body) => js(panelWin, `fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: ${JSON.stringify(JSON.stringify(body))} }).then((x) => x.status)`)
  r.oldPassword = (await post({ login: 'admin', password })) === 401
  r.newPassword = (await post({ login: 'admin', password: next })) === 200
  // Настройки: новый код и печать на USB-принтер, настроенный раньше на кассе.
  await js(panelWin, "document.querySelector('aside nav a[href*=settings]').click()")
  await until(panelWin, "document.querySelector('[data-recovery-card]')?.innerText.includes('Код создан')")
  await click('Создать новый код')
  await until(panelWin, "!!document.querySelector('[data-recovery-card] input')")
  await type('[data-recovery-card] input', next)
  await js(panelWin, "document.querySelector('[data-recovery-card] form').requestSubmit()")
  r.settingsCode = !!(await until(panelWin, "!!document.querySelector('[data-recovery-card] [data-recovery-code]')"))
  const jobs = []
  const pipe = '\\\\.\\pipe\\neopos-usb-' + process.pid
  const printer = net.createServer((sock) => {
    const parts = []
    sock.on('error', () => {})
    sock.on('data', (d) => parts.push(d))
    sock.on('close', () => jobs.push(Buffer.concat(parts)))
  })
  await new Promise((resolve) => printer.listen(pipe, resolve))
  fakeUsb = { path: pipe, name: 'XP-80C' }
  await click('Напечатать')
  r.printed = !!(await until(panelWin, "document.body.innerText.includes('✓ Напечатано')")) && !!(await waitFor(async () => jobs[0]?.length > 1000, 10_000))
  fakeUsb = null
  printer.close()
  const shots = process.argv.find((a) => a.startsWith('--shots='))?.slice(8)
  if (shots && jobs[0]) fs.writeFileSync(path.join(shots, 'recovery-print.bin'), jobs[0])
  await js(panelWin, "document.querySelector('[data-recovery-card]').scrollIntoView({ block: 'center' })")
  await shot(panelWin, 'recovery-6-settings')
  // Мост печати не даёт бэк-офису ничего лишнего.
  r.bridge = (await js(panelWin, 'Object.keys(window.neoposDesktop).sort().join()')) === 'print,printNet,usbPrint,usbPrinters'
  r.ok = Object.values(r).every(Boolean)
  return r
}

/** USB-принтер от кабеля до чека: появился в «Устройствах», пробная печать, настройка, чек, кабель вынули. */
async function smokeUsb(js, until, shot) {
  const r = {}
  let jobs = []
  const pipe = '\\\\.\\pipe\\neopos-usb-' + process.pid
  const printer = net.createServer((sock) => {
    const parts = []
    sock.on('error', () => {})
    sock.on('data', (d) => parts.push(d))
    sock.on('close', () => jobs.push(Buffer.concat(parts)))
  })
  await new Promise((resolve) => printer.listen(pipe, resolve))
  const row = "[...document.querySelectorAll('.printer-row')].find((x) => x.querySelector('b').textContent === 'XP-80C')"
  const press = (scope, text) => js(win, `[...(${scope}).querySelectorAll('button')].find((b) => b.textContent.trim() === '${text}').click()`)
  const printed = async () => {
    const got = await waitFor(async () => jobs.length > 0, 20_000)
    const job = jobs[0] ?? Buffer.alloc(0)
    jobs = []
    // ESC @ в начале, растр GS v 0 и отрез GS V в конце
    return !!got && job.readUInt16BE(0) === 0x1b40 && job.includes(Buffer.from([0x1d, 0x76, 0x30])) && job.subarray(-4).equals(Buffer.from([0x1d, 0x56, 0x42, 0])) ? job : null
  }
  await js(win, "document.querySelector('header button.ico').click()")
  await until(win, "[...document.querySelectorAll('.cp-tile')].some((b) => b.textContent === 'Устройства')")
  await js(win, "[...document.querySelectorAll('.cp-tile')].find((b) => b.textContent === 'Устройства').click()")
  r.empty = !!(await until(win, "document.querySelector('.dlg')?.innerText.includes('USB-принтер не найден')"))
  await shot(win, 'usb-1-empty')
  fakeUsb = { path: pipe, name: 'XP-80C' }
  r.appeared = !!(await until(win, `!!${row}`))
  await shot(win, 'usb-2-found')
  await press(row, 'Тест')
  r.test = !!(await printed())
  await press(row, 'Настроить')
  await until(win, "!!document.querySelector('.dlg form')")
  await shot(win, 'usb-3-form')
  await press("document.querySelector('.dlg form')", 'Пробная печать')
  const wide = await printed()
  // 80 мм — 576 точек, 72 байта в строке
  r.width80 = wide?.[wide.indexOf(Buffer.from([0x1d, 0x76, 0x30])) + 4] === 72
  await until(win, "!document.querySelector('.dlg form .btn.send').disabled")
  await js(win, "document.querySelector('.dlg form').requestSubmit()")
  r.saved = !!(await until(win, `(${row})?.innerText.includes('Чеки гостям')`))
  await shot(win, 'usb-4-saved')
  // Эта кнопка печатает тем же путём, что и чеки гостям.
  await js(win, "document.querySelector('.sys-printer').open = true")
  await until(win, "!!document.querySelector('.sys-printer .btn')")
  await js(win, "document.querySelector('.sys-printer .btn').click()")
  const receipt = await printed()
  r.receipt = !!receipt
  const shots = process.argv.find((a) => a.startsWith('--shots='))?.slice(8)
  if (shots && wide && receipt) fs.writeFileSync(path.join(shots, 'usb-print.bin'), Buffer.concat([wide, receipt]))
  fakeUsb = null
  printer.close()
  r.unplugged = !!(await until(win, `(${row})?.innerText.includes('Не подключён')`))
  await press(row, 'Тест')
  r.error = !!(await until(win, "document.body.innerText.includes('проверьте USB-кабель')"))
  await shot(win, 'usb-5-unplugged')
  await js(win, "document.querySelector('.dlg h2 button').click()")
  await until(win, "!document.querySelector('.dlg')")
  r.ok = Object.values(r).every(Boolean)
  return r
}

/** Проверка офлайн-программы от первого запуска до продажи: --smoke --shots=<папка>. Данные — временные. */
async function smokeOffline() {
  const out = {}
  const shots = process.argv.find((a) => a.startsWith('--shots='))?.slice(8)
  const js = (w, code) => w.webContents.executeJavaScript(code)
  const until = (w, code) => waitFor(() => js(w, code), 20_000)
  const shot = async (w, name) => {
    if (!shots) return
    w.showInactive()
    await sleep(700)
    fs.writeFileSync(path.join(shots, name + '.png'), (await w.webContents.capturePage()).toPNG())
  }
  const fill = (w, i, v) =>
    js(w, `(() => { const el = document.querySelectorAll('form input')[${i}]; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(v)}); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  const password = crypto.randomBytes(9).toString('hex')
  try {
    const started = Date.now()
    await createWindow({ show: false })
    win.setSize(1280, 800)
    out.firstRun = !!(await until(win, "document.querySelectorAll('form input').length === 5"))
    out.startMs = Date.now() - started
    await js(win, "[...document.querySelectorAll('.lang button')].at(-1).click()")
    await shot(win, '1-first-run')
    // --join=<IP> — вместо настройки подключиться второй кассой к главной по сети.
    const join = process.argv.find((a) => a.startsWith('--join='))?.slice(7)
    if (join) {
      await js(win, "[...document.querySelectorAll('form button')].find((b) => b.textContent.includes('главной')).click()")
      await until(win, "!!document.querySelector('.lan-manual input') && !document.body.innerText.includes('Идёт поиск')")
      out.join = await js(win, `window.neoposDesktop.netLanOn(${JSON.stringify(join)})`)
      out.joined = !!(await until(win, `location.hostname === ${JSON.stringify(join)} && document.querySelectorAll('form input').length === 2`))
      out.ownServerStopped = !serverProc
      out.noPanel = !(await js(win, 'window.neoposDesktop.openPanel()'))
      await shot(win, '5-second-kassa')
      out.ok = out.join.ok && out.joined && out.ownServerStopped && out.noPanel
      console.log('SMOKE ' + JSON.stringify(out))
      return app.exit(out.ok ? 0 : 1)
    }
    for (const [i, v] of ['Кафе Проба', 'Владелец', 'admin', password, '4321'].entries()) await fill(win, i, v)
    await js(win, "document.querySelector('form').requestSubmit()")
    const ownerCode = await until(win, "document.querySelector('.recovery-code')?.textContent")
    await shot(win, '1-recovery-code')
    await js(win, "document.querySelector('.btn.send').click()")
    out.pin = !!(await until(win, "!!document.querySelector('.pin-pad')"))
    await shot(win, '2-pin')
    out.panelOpened = await js(win, 'window.neoposDesktop.openPanel()')
    await until(panelWin, "document.querySelectorAll('form input').length >= 2")
    await fill(panelWin, 0, 'admin')
    await fill(panelWin, 1, password)
    await js(panelWin, "document.querySelector('form').requestSubmit()")
    out.panel = !!(await until(panelWin, "!!document.querySelector('aside nav a')"))
    out.panelMenu = await js(panelWin, "document.querySelectorAll('aside nav a').length")
    out.noSubscription = await js(panelWin, "!document.querySelector('a[href*=subscription]')")
    await shot(panelWin, '3-back-office')
    await js(
      panelWin,
      `(async () => {
        const post = (p, body) => fetch('/api' + p, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + localStorage.getItem('neopos.token') }, body: JSON.stringify(body) }).then((r) => r.json())
        const hall = await post('/halls', { name: 'Зал' })
        const roles = await fetch('/api/roles', { headers: { Authorization: 'Bearer ' + localStorage.getItem('neopos.token') } }).then((r) => r.json())
        await post('/staff', { name: 'Официант Проба', roleId: roles.find((r) => r.name === 'Официант' || r.name === 'Ofitsiant').id, pin: '1111' })
        for (const name of ['1', '2']) await post('/tables', { hallId: hall.id, name })
      })()`,
    )
    await js(win, "for (const d of '4321') [...document.querySelectorAll('.pin-pad button')].find((b) => b.textContent.trim() === d).click()")
    out.shift = !!(await until(win, "!!document.querySelector('.btn.close')"))
    await js(win, "document.querySelector('form').requestSubmit()")
    out.hall = !!(await until(win, "!document.querySelector('form') && !document.querySelector('.pin-pad') && !!document.querySelector('header')"))
    out.status = await js(win, "document.querySelector('.net')?.textContent")
    await shot(win, '4-hall')
    out.printers = (await js(win, 'window.neoposDesktop.printers()')).length
    out.panelLang = await js(panelWin, 'document.querySelector("aside nav").innerText.includes("Меню")')
    out.guests = await smokeGuests(js, until, shot)
    out.usb = await smokeUsb(js, until, shot)
    out.receipt = await smokeReceipt(js, until, shot)
    out.waiter = await smokeWaiter(js, until, shot)
    out.guard = await smokeGuard(js, until, shot)
    out.stock = await smokeStock(js, until, shot)
    out.card = await smokeCard(js, until, shot)
    out.recovery = await smokeRecovery(js, until, shot, ownerCode, password)
    // Пока владелец был в бэк-офисе, касса могла выйти сама.
    await js(win, "if (document.querySelector('.pin-pad')) for (const d of '4321') [...document.querySelectorAll('.pin-pad button')].find((b) => b.textContent.trim() === d).click()")
    await until(win, "!!document.querySelector('header button.ico') && !document.querySelector('.pin-pad')")
    // Копия: в папку компьютера и на «флешку»; окно показывает обе.
    const flash = fs.mkdtempSync(path.join(os.tmpdir(), 'neopos-flash-'))
    saveBackup({ extra: flash })
    out.backup = (await js(win, 'window.neoposDesktop.backupNow()')).folders.map((f) => !!f.lastOk && !f.error)
    await js(win, "if (!document.querySelector('.cp-tile')) document.querySelector('header button.ico').click()")
    await until(win, "[...document.querySelectorAll('.cp-tile')].some((b) => b.textContent === 'Копии базы')")
    await js(win, "[...document.querySelectorAll('.cp-tile')].find((b) => b.textContent === 'Копии базы').click()")
    out.backupDialog = !!(await until(win, "document.querySelectorAll('.lan-box b.ok').length === 2"))
    await shot(win, '6-backups')
    out.restoreRefused = (await restoreBackup('x')).error === 'already_on'
    // Перезапуск сервера: данные на месте.
    await stopServer()
    startServer({})
    out.kept = !!(await waitFor(async () => (await offlineState(LOCAL_URL)).setUp, 60_000))
    await stopServer()
    // «Новый компьютер»: базы нет, секрет другой. Восстанавливаем из копии и входим тем же ПИН-кодом.
    fs.renameSync(path.join(app.getPath('userData'), 'data'), path.join(app.getPath('userData'), 'data-before'))
    writeSettings({ localSecret: crypto.randomBytes(32).toString('hex') })
    await js(win, 'localStorage.clear(); sessionStorage.clear()')
    startServer({})
    await waitFor(() => offlineState(LOCAL_URL), 60_000)
    await win.loadURL(LOCAL_URL)
    await until(win, "document.querySelectorAll('form input').length === 5")
    await js(win, "[...document.querySelectorAll('.lang button')].at(-1).click()")
    await shot(win, '7-restore-button')
    const restored = await restoreBackup(path.join(flash, fs.readdirSync(flash)[0]))
    out.restored = restored.ok && !!(await until(win, "!!document.querySelector('.pin-pad') && document.querySelector('.pin-brand span')?.textContent === 'Кафе Проба'"))
    await js(win, "for (const d of '4321') [...document.querySelectorAll('.pin-pad button')].find((b) => b.textContent.trim() === d).click()")
    out.pinAfterRestore = !!(await until(win, "!!document.querySelector('.session-bar') && !document.querySelector('.pin-pad')"))
    await stopServer()
    fs.rmSync(flash, { recursive: true, force: true })
    out.blocked = (fs.readFileSync(path.join(app.getPath('userData'), 'local-server.log'), 'utf8').match(/^BLOCKED/gm) ?? []).length
    out.ok = out.firstRun && out.pin && out.panel && out.noSubscription && out.shift && out.hall && out.guests.ok && out.usb.ok && out.waiter.ok && out.guard.ok && out.stock.ok && out.card.ok && out.recovery.ok && out.receipt.ok && out.kept && out.backup.join() === 'true,true' && out.backupDialog && out.restoreRefused && out.restored && out.pinAfterRestore && out.blocked === 0
  } catch (err) {
    out.ok = false
    out.error = String(err?.message || err)
    await shot(win, 'error').catch(() => {})
  }
  if (!out.ok) {
    try {
      out.log = fs.readFileSync(path.join(app.getPath('userData'), 'local-server.log'), 'utf8').slice(-1500)
    } catch {
      /* журнала нет */
    }
  }
  console.log('SMOKE ' + JSON.stringify(out))
  if (shots) fs.writeFileSync(path.join(shots, 'result.json'), JSON.stringify(out, null, 2))
  await stopServer()
  app.exit(out.ok ? 0 : 1)
}

app.whenReady().then(() => {
  if (SMOKE) return OFFLINE ? smokeOffline() : smoke()
  createWindow()
  if (OFFLINE) scheduleBackups()
  // Yangi versiya chiqsa — fonda yuklab olinadi va ilova yopilganda o'rnatiladi.
  if (app.isPackaged && !OFFLINE) {
    try {
      require('electron-updater').autoUpdater.checkForUpdatesAndNotify().catch(() => {})
    } catch {
      /* yangilash serveri sozlanmagan */
    }
  }
})

app.on('window-all-closed', () => app.quit())
