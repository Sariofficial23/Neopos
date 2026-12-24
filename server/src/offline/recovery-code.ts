import { createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, createHash, randomBytes, type KeyObject } from 'node:crypto'

/** Без I, L, O и U: их путают с цифрами, когда читают с бумаги или диктуют (алфавит Crockford). */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

export function toText(bytes: Buffer): string {
  let bits = 0
  let acc = 0
  let out = ''
  for (const b of bytes) {
    acc = (acc << 8) | b
    bits += 8
    while (bits >= 5) {
      bits -= 5
      out += ALPHABET[(acc >> bits) & 31]
    }
    acc &= (1 << bits) - 1
  }
  if (bits) out += ALPHABET[(acc << (5 - bits)) & 31]
  return out
}

/** Как ввёл человек → как хранится: без пробелов и дефисов, О → 0, I и L → 1. */
export const cleanCode = (s: string) => s.toUpperCase().replace(/[\s-]/g, '').replace(/[OО]/g, '0').replace(/[IL]/g, '1')

export const groups = (s: string) => s.match(/.{1,4}/g)!.join('-')

/** Код владельца: 80 случайных бит, перебрать нельзя. */
export const newOwnerCode = () => groups(toText(randomBytes(10)))
export const OWNER_CODE = /^[0-9A-HJKMNP-TV-Z]{16}$/

/** Сумма для защиты от опечаток: страница поддержки сразу скажет, что запрос введён неверно. */
const checksum = (raw: Buffer) => createHash('sha256').update('neopos-recovery-request-v1').update(raw).digest().subarray(0, 3)

/**
 * Запрос в поддержку NeoPos. Программа создаёт одноразовую пару ключей X25519: открытая половина — это
 * и есть запрос, а ответ выводится из общего секрета с ключом поддержки (ECDH + HKDF-SHA256). Поэтому
 * ответ может быть коротким, чтобы его продиктовать, но посчитать его может только владелец закрытого ключа.
 * Закрытая половина нигде не сохраняется: остаётся только хеш ожидаемого ответа.
 */
export function newSupportRequest(supportKey: string): { request: string; answer: string } {
  const { publicKey, privateKey } = generateKeyPairSync('x25519')
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url')
  return { request: groups(toText(Buffer.concat([raw, checksum(raw)]))), answer: answerFor(privateKey, publicFrom(supportKey), raw) }
}

const publicFrom = (x: string) => createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x }, format: 'jwk' })

/** Десять цифр. Ту же формулу считает страница поддержки (desktop/scripts/support-page.html). */
export function answerFor(privateKey: KeyObject, publicKey: KeyObject, requestKey: Buffer): string {
  const shared = diffieHellman({ privateKey, publicKey })
  const okm = Buffer.from(hkdfSync('sha256', shared, requestKey, 'neopos-recovery-answer-v1', 8))
  return String(okm.readBigUInt64BE() % 10_000_000_000n).padStart(10, '0')
}
