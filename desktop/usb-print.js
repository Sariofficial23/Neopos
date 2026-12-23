// USB-принтеры этого компьютера: что подключено кабелем, как настроено и как отправить на печать.
// Настройка хранится на самом компьютере (settings.json), а не в базе заведения: кабель воткнут именно сюда.
const crypto = require('node:crypto')
const { spawn } = require('node:child_process')

/** Порты Windows, за которыми стоит настоящий кабель. Виртуальные (PDF, факс, OneNote) и сетевые не показываем. */
const CABLE_PORT = /^(USB|ESDPRT|TMUSB|LPT|COM|DOT4|CNUSB)/i
/** Языки офисных принтеров (HP, Canon, Epson…): команды чековых принтеров они напечатают мусором. */
const OFFICE = /PCL|PJL|POSTSCRIPT|URF|PWG|ESCPL|ESCPR|BJRASTER|BJL|LIPS|CPCA|SPL|GDI|XPS|PDF/i
const UUID = /^[0-9a-f-]{36}$/i

const modelOf = (path) => /vid_[0-9a-f]{4}&pid_[0-9a-f]{4}/i.exec(path)?.[0].toLowerCase() ?? null
const portOf = (s) => String(s).split(',')[0].replace(/:$/, '').trim().toUpperCase()

/** «MFG:EPSON;MDL:TM-T20;CMD:ESC/POS;» → поля */
function parseId(text) {
  const f = {}
  for (const part of String(text).split(';')) {
    const i = part.indexOf(':')
    if (i > 0) f[part.slice(0, i).trim().toUpperCase()] = part.slice(i + 1).trim()
  }
  const maker = f.MFG ?? f.MANUFACTURER ?? ''
  const model = f.MDL ?? f.MODEL ?? ''
  const cmd = f.CMD ?? f['COMMAND SET'] ?? ''
  const name = model && maker && !model.toLowerCase().startsWith(maker.toLowerCase()) ? `${maker} ${model}` : model
  return { name: name.replace(/[^\x20-\x7e]/g, '').trim(), office: !/ESC\/?\s?POS/i.test(cmd) && OFFICE.test(cmd) }
}

/**
 * exe — помощник usbprint.exe; printHtml(html, имя) — печать через драйвер Windows.
 * fake() — «принтер» для проверки без железа: { path, name } или null.
 */
module.exports = function createUsbPrint({ exe, readSettings, writeSettings, printHtml, fake }) {
  /** Помощник отвечает строкой. Завис — не ждём его, касса должна работать. */
  function run(args, input, limit) {
    return new Promise((resolve) => {
      const chunks = []
      const p = spawn(exe, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
      const timer = setTimeout(() => {
        p.kill()
        resolve({ ok: false, text: 'printer_stalled' })
      }, limit)
      const done = (r) => {
        clearTimeout(timer)
        resolve(r)
      }
      p.on('error', () => done({ ok: false, text: 'helper_missing' }))
      p.stdout.on('data', (d) => chunks.push(d))
      p.on('close', (code) => done({ ok: code === 0, text: Buffer.concat(chunks).toString('utf8') }))
      p.stdin.on('error', () => {})
      p.stdin.end(input)
    })
  }

  /** Что принтер сообщил о себе: спрашиваем один раз после подключения, чтобы не дёргать его каждые секунды. */
  const about = new Map()

  async function devices() {
    const res = await run(['list'], undefined, 6000)
    let list = { usb: [], win: [] }
    if (res.ok) list = JSON.parse(res.text)
    const test = fake?.()
    if (test) list.usb.push({ path: test.path, name: test.name, port: '' })
    for (const p of about.keys()) if (!list.usb.some((u) => u.path === p)) about.delete(p)

    const out = []
    for (const u of list.usb) {
      if (!about.has(u.path)) {
        const id = u.path === test?.path ? { ok: false } : await run(['id', u.path], undefined, 4000)
        about.set(u.path, id.ok ? parseId(id.text) : { name: '', office: false })
      }
      const info = about.get(u.path)
      const win = u.port ? list.win.find((w) => portOf(w.port) === u.port.toUpperCase()) : undefined
      const bus = /printing support|поддержка .*печати/i.test(u.name) ? '' : u.name
      out.push({
        id: 'usb:' + u.path,
        name: info.name || bus || win?.name || 'USB printer',
        windowsName: win?.name ?? null,
        // raw — чековый принтер напрямую; windows — офисный через драйвер; driver — офисный, а драйвера нет
        mode: !info.office ? 'raw' : win ? 'windows' : 'driver',
      })
    }
    // Принтеры, чей драйвер забирает кабель себе (Epson и другие): их видно только в списке Windows.
    for (const w of list.win) {
      const port = portOf(w.port)
      if (w.offline || !CABLE_PORT.test(port) || /^USB\d+$/.test(port)) continue
      out.push({ id: 'win:' + w.name, name: w.name, windowsName: w.name, mode: 'raw' })
    }
    return out
  }

  const configured = () => {
    const list = readSettings().usbPrinters
    return Array.isArray(list) ? list : []
  }

  /**
   * Подключённое устройство для настройки. Переставили кабель в другой разъём — путь меняется,
   * поэтому ищем единственный свободный принтер той же модели.
   */
  function match(device, found, all) {
    const exact = found.find((d) => d.id === device)
    if (exact) return exact
    const model = device.startsWith('usb:') && modelOf(device)
    if (!model) return null
    const same = found.filter((d) => modelOf(d.id) === model && !all.some((c) => c.device === d.id))
    const lost = all.filter((c) => modelOf(c.device) === model && !found.some((d) => d.id === c.device))
    return same.length === 1 && lost.length === 1 ? same[0] : null
  }

  async function state() {
    const found = await devices()
    const all = configured()
    const printers = all.map((c) => ({ ...c, deviceId: match(c.device, found, all)?.id ?? null }))
    return { devices: found.filter((d) => !printers.some((p) => p.deviceId === d.id)), printers }
  }

  function save(p) {
    const name = String(p?.name ?? '').trim().slice(0, 60)
    const device = String(p?.device ?? '')
    if (!name || !/^(usb|win):.{1,500}$/.test(device)) return { ok: false, error: 'bad_job' }
    const row = {
      id: UUID.test(p.id ?? '') ? p.id : crypto.randomUUID(),
      device,
      name,
      width: Number(p.width) === 58 ? 58 : 80,
      departmentIds: Array.isArray(p.departmentIds) ? [...new Set(p.departmentIds.filter((d) => UUID.test(d)))].slice(0, 50) : [],
      receipts: !!p.receipts,
      active: p.active !== false,
    }
    const list = configured()
    const at = list.findIndex((c) => c.id === row.id)
    writeSettings({ usbPrinters: at < 0 ? [...list, row] : list.map((c, i) => (i === at ? row : c)) })
    return { ok: true, id: row.id }
  }

  function remove(id) {
    writeSettings({ usbPrinters: configured().filter((c) => c.id !== id) })
    return { ok: true }
  }

  /** Задания на один принтер идут по очереди. */
  const queues = new Map()

  /** job(): готовые команды принтера; slips — те же чеки в HTML для печати через драйвер. */
  async function print(device, slips, job) {
    const all = configured()
    const target = match(device, await devices(), all)
    if (!target) throw new Error('printer_unplugged')
    if (target.mode === 'driver') throw new Error('printer_driver')
    const viaDriver = async (name) => {
      for (const html of slips) await printHtml(html, name)
    }
    const send = async () => {
      if (target.mode === 'windows') return viaDriver(target.windowsName)
      const data = await job()
      let res
      if (target.id.startsWith('usb:')) {
        res = await run(['usb', target.id.slice(4)], data, 120_000)
        // Кабель держит очередь Windows — печатаем через неё.
        if (res.text === 'printer_busy' && target.windowsName) res = await run(['win', target.windowsName], data, 60_000)
      } else res = await run(['win', target.windowsName], data, 60_000)
      if (res.text === 'raw_unsupported') return viaDriver(target.windowsName)
      if (!res.ok) throw new Error(res.text || 'print_failed')
    }
    const next = (queues.get(target.id) ?? Promise.resolve()).catch(() => {}).then(send)
    queues.set(target.id, next)
    await next
  }

  return { state, save, remove, print, configured }
}
module.exports.parseId = parseId
