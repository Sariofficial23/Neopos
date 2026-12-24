/**
 * QR-код для короткой строки (версия 4, уровень M): до 90 знаков из набора «цифры, A–Z, пробел $%*+-./:».
 * Своя реализация по ISO/IEC 18004, чтобы не тянуть библиотеку ради одного экрана. Возвращает клетки: true — чёрная.
 */
const CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:'
const SIZE = 33
const DATA = 32 // байтов данных в каждом из двух блоков
const EC = 18 // байтов коррекции в каждом блоке

const mul = (x: number, y: number) => {
  let z = 0
  for (let i = 7; i >= 0; i--) z = ((z << 1) ^ ((z >>> 7) * 0x11d)) ^ (((y >>> i) & 1) * x)
  return z & 255
}

function ecOf(data: number[]): number[] {
  const gen = Array<number>(EC).fill(0)
  gen[EC - 1] = 1
  let root = 1
  for (let i = 0; i < EC; i++) {
    for (let j = 0; j < EC; j++) gen[j] = mul(gen[j], root) ^ (gen[j + 1] ?? 0)
    root = mul(root, 2)
  }
  const rem = Array<number>(EC).fill(0)
  for (const b of data) {
    const f = b ^ rem.shift()!
    rem.push(0)
    gen.forEach((g, i) => (rem[i] ^= mul(g, f)))
  }
  return rem
}

function codewords(text: string): number[] {
  const bits: number[] = []
  const put = (v: number, n: number) => {
    for (let i = n - 1; i >= 0; i--) bits.push((v >>> i) & 1)
  }
  const at = [...text].map((c) => CHARS.indexOf(c))
  if (at.length > 90 || at.includes(-1)) throw new Error('qr: unsupported text')
  put(0b0010, 4)
  put(at.length, 9)
  for (let i = 0; i + 1 < at.length; i += 2) put(at[i] * 45 + at[i + 1], 11)
  if (at.length % 2) put(at[at.length - 1], 6)
  put(0, Math.min(4, DATA * 16 - bits.length))
  while (bits.length % 8) bits.push(0)
  const bytes: number[] = []
  for (let i = 0; i < bits.length; i += 8) bytes.push(bits.slice(i, i + 8).reduce((a, b) => a * 2 + b, 0))
  for (let pad = 0xec; bytes.length < DATA * 2; pad ^= 0xec ^ 0x11) bytes.push(pad)
  const blocks = [bytes.slice(0, DATA), bytes.slice(DATA)]
  const ec = blocks.map(ecOf)
  const mix = (b: number[][]) => b[0].flatMap((v, i) => [v, b[1][i]])
  return [...mix(blocks), ...mix(ec)]
}

const MASKS: ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
]

/** Чем меньше, тем легче камере: длинные одноцветные полосы, квадраты, ложные «глаза», перекос чёрного. */
function penalty(m: boolean[][]): number {
  let p = 0
  for (const g of [m, m.map((_, i) => m.map((r) => r[i]))])
    for (const row of g) {
      const s = row.map((v) => (v ? '1' : '0')).join('')
      for (const run of s.match(/1{5,}|0{5,}/g) ?? []) p += run.length - 2
      for (let i = 0; i + 11 <= SIZE; i++) if (['10111010000', '00001011101'].includes(s.slice(i, i + 11))) p += 40
    }
  for (let y = 1; y < SIZE; y++) for (let x = 1; x < SIZE; x++) if (m[y][x] === m[y - 1][x] && m[y][x] === m[y][x - 1] && m[y][x] === m[y - 1][x - 1]) p += 3
  const dark = m.flat().filter(Boolean).length / (SIZE * SIZE)
  return p + Math.floor(Math.abs(dark * 100 - 50) / 5) * 10
}

export function qr(text: string): boolean[][] {
  const m = Array.from({ length: SIZE }, () => Array<boolean>(SIZE).fill(false))
  const fixed = Array.from({ length: SIZE }, () => Array<boolean>(SIZE).fill(false))
  const set = (x: number, y: number, v: boolean) => {
    if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) return
    m[y][x] = v
    fixed[y][x] = true
  }
  for (let i = 0; i < SIZE; i++) {
    set(6, i, i % 2 === 0)
    set(i, 6, i % 2 === 0)
  }
  for (const [cx, cy] of [
    [3, 3],
    [SIZE - 4, 3],
    [3, SIZE - 4],
  ])
    for (let dy = -4; dy <= 4; dy++)
      for (let dx = -4; dx <= 4; dx++) {
        const d = Math.max(Math.abs(dx), Math.abs(dy))
        set(cx + dx, cy + dy, d !== 2 && d !== 4)
      }
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(26 + dx, 26 + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)

  const format = (mask: number) => {
    // Уровень M — биты 00, поэтому данные формата — это просто номер маски.
    let rem = mask
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
    const bits = ((mask << 10) | rem) ^ 0x5412
    const bit = (i: number) => ((bits >>> i) & 1) === 1
    for (let i = 0; i <= 5; i++) set(8, i, bit(i))
    set(8, 7, bit(6))
    set(8, 8, bit(7))
    set(7, 8, bit(8))
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i))
    for (let i = 0; i < 8; i++) set(SIZE - 1 - i, 8, bit(i))
    for (let i = 8; i < 15; i++) set(8, SIZE - 15 + i, bit(i))
    set(8, SIZE - 8, true)
  }
  format(0)

  const words = codewords(text)
  let n = 0
  for (let right = SIZE - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let v = 0; v < SIZE; v++)
      for (let j = 0; j < 2; j++) {
        const x = right - j
        const y = ((right + 1) & 2) === 0 ? SIZE - 1 - v : v
        if (fixed[y][x]) continue
        m[y][x] = n < words.length * 8 && ((words[n >>> 3] >>> (7 - (n & 7))) & 1) === 1
        n++
      }
  }

  const masked = (mask: number) => {
    format(mask)
    return m.map((row, y) => row.map((v, x) => (fixed[y][x] ? v : v !== MASKS[mask](x, y))))
  }
  const all = MASKS.map((_, i) => masked(i))
  const scores = all.map(penalty)
  return all[scores.indexOf(Math.min(...scores))]
}
