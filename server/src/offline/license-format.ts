import { createHash, createPublicKey, sign, verify, type KeyObject } from 'node:crypto'

/**
 * Формат кодов офлайн-лицензии. Общий для программы и утилиты tools/license, поэтому здесь
 * только стандартный модуль crypto и никаких зависимостей от сервера.
 *
 * Код = base32(данные + подпись Ed25519). Подпись покрывает данные и строку-назначение,
 * поэтому код сброса нельзя выдать за код активации и наоборот.
 */

/** Алфавит Crockford: нет I, L, O, U — их легко спутать, когда код диктуют или переписывают. */
const ABC = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const MACHINE_BYTES = 10
const SIG_BYTES = 64
export const MINUTE = 60_000
const DAY = 86_400_000
/** Срок считается по дням Ташкента (UTC+5): лицензия действует весь указанный день. */
const TASHKENT = 5 * 3_600_000

export type License = {
  machine: string
  org: string
  /** Последний день работы, «2027-12-31»; null — бессрочно */
  until: string | null
  /** Подключённые возможности (на будущее), имена через запятую внутри кода */
  features: string[]
  issuedAt: number
}
export type Reset = { machine: string; issuedAt: number; validUntil: number; nonce: string }

export function toBase32(buf: Uint8Array): string {
  let bits = 0
  let value = 0
  let out = ''
  for (const b of buf) {
    value = (value << 8) | b
    bits += 8
    while (bits >= 5) {
      out += ABC[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
    value &= (1 << bits) - 1
  }
  return bits ? out + ABC[(value << (5 - bits)) & 31] : out
}

/** Убирает пробелы и дефисы, прощает O вместо 0, I и L вместо 1. */
const normalize = (text: string) => text.toUpperCase().replace(/[\s\-–—]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1')

export function fromBase32(text: string): Buffer | null {
  let bits = 0
  let value = 0
  const out: number[] = []
  for (const ch of normalize(text)) {
    const v = ABC.indexOf(ch)
    if (v < 0) return null
    value = (value << 5) | v
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255)
      bits -= 8
      value &= (1 << bits) - 1
    }
  }
  return Buffer.from(out)
}

export const group = (code: string, size = 4) => code.match(new RegExp(`.{1,${size}}`, 'g'))?.join('-') ?? ''

// ───────────── Код компьютера: 16 знаков, последний — контрольный ─────────────

const checkChar = (body: string) => ABC[createHash('sha256').update('neopos-machine-check:' + body).digest()[0] & 31]

export function machineCode(fingerprint: string): string {
  const body = toBase32(createHash('sha256').update('neopos-machine:' + fingerprint).digest()).slice(0, 15)
  return group(body + checkChar(body))
}

/** Приводит код к виду XXXX-XXXX-XXXX-XXXX; null — в коде опечатка. */
export function parseMachineCode(text: string): string | null {
  const code = normalize(text)
  if (code.length !== 16 || [...code].some((c) => !ABC.includes(c)) || checkChar(code.slice(0, 15)) !== code[15]) return null
  return group(code)
}

const machineBytes = (code: string) => {
  const ok = parseMachineCode(code)
  if (!ok) throw new Error('bad_machine_code')
  return fromBase32(ok)!
}
const machineFrom = (buf: Buffer) => group(toBase32(buf))

// ───────────── Подпись ─────────────

const context = (kind: number) => Buffer.from(kind === 1 ? 'neopos-offline:license:' : 'neopos-offline:reset:')

function seal(kind: number, payload: Buffer, key: KeyObject): string {
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('not_ed25519')
  return group(toBase32(Buffer.concat([payload, sign(null, Buffer.concat([context(kind), payload]), key)])), 5)
}

function open(kind: number, code: string, publicKey: string): Buffer | null {
  if (code.length > 2000) return null
  const buf = fromBase32(code)
  if (!buf || buf.length < SIG_BYTES + 2) return null
  const payload = buf.subarray(0, buf.length - SIG_BYTES)
  const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' })
  if (key.asymmetricKeyType !== 'ed25519') return null
  if (!verify(null, Buffer.concat([context(kind), payload]), key, buf.subarray(buf.length - SIG_BYTES))) return null
  return payload[0] === kind ? payload : null
}

const minutes = (ms: number) => {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(Math.floor(ms / MINUTE))
  return b
}
const dayNumber = (iso: string) => {
  const ms = Date.parse(iso + 'T00:00:00Z')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== iso) throw new Error('bad_date')
  return ms / DAY
}

// ───────────── Код активации ─────────────

export function issueLicense(l: License, key: KeyObject): string {
  const text = Buffer.from([l.org.trim(), ...l.features].join('\n'), 'utf8')
  if (!l.org.trim() || l.org.includes('\n') || text.length > 200) throw new Error('bad_org')
  if (l.features.some((f) => !/^[a-z0-9-]{1,20}$/.test(f))) throw new Error('bad_features')
  const day = Buffer.alloc(2)
  day.writeUInt16BE(l.until ? dayNumber(l.until) : 0)
  return seal(1, Buffer.concat([Buffer.from([1]), machineBytes(l.machine), minutes(l.issuedAt), day, text]), key)
}

/** Лицензия из кода, если подпись верна. Компьютер и срок проверяет вызывающий. */
export function readLicense(code: string, publicKey: string): License | null {
  const p = open(1, code, publicKey)
  if (!p || p.length < 1 + MACHINE_BYTES + 6) return null
  const day = p.readUInt16BE(MACHINE_BYTES + 5)
  const [org, ...features] = p.subarray(MACHINE_BYTES + 7).toString('utf8').split('\n')
  return {
    machine: machineFrom(p.subarray(1, 1 + MACHINE_BYTES)),
    issuedAt: p.readUInt32BE(1 + MACHINE_BYTES) * MINUTE,
    until: day ? new Date(day * DAY).toISOString().slice(0, 10) : null,
    org,
    features,
  }
}

/** Момент, когда лицензия перестаёт действовать; null — никогда. */
export const endsAt = (l: License) => (l.until ? (dayNumber(l.until) + 1) * DAY - TASHKENT : null)

// ───────────── Код сброса пароля владельца ─────────────

export function issueReset(r: Reset, key: KeyObject): string {
  return seal(2, Buffer.concat([Buffer.from([2]), machineBytes(r.machine), minutes(r.issuedAt), minutes(r.validUntil), Buffer.from(r.nonce, 'hex')]), key)
}

export function readReset(code: string, publicKey: string): Reset | null {
  const p = open(2, code, publicKey)
  if (!p || p.length !== 1 + MACHINE_BYTES + 8 + 8) return null
  const at = 1 + MACHINE_BYTES
  return {
    machine: machineFrom(p.subarray(1, at)),
    issuedAt: p.readUInt32BE(at) * MINUTE,
    validUntil: p.readUInt32BE(at + 4) * MINUTE,
    nonce: p.subarray(at + 8).toString('hex'),
  }
}
