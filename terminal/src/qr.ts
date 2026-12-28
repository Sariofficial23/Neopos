/**
 * QR-код без сторонних библиотек: байты, уровень коррекции M, версии 1–6 (до 106 символов) — для адреса кассы хватает.
 * По стандарту ISO/IEC 18004.
 */

/** версия → [всего кодовых слов, из них коррекции на блок, блоков] */
const VERSIONS = [
  [26, 10, 1],
  [44, 16, 1],
  [70, 26, 1],
  [100, 18, 2],
  [134, 24, 2],
  [172, 16, 4],
] as const

const EXP = new Uint8Array(512)
const LOG = new Uint8Array(256)
for (let i = 0, x = 1; i < 255; i++) {
  EXP[i] = EXP[i + 255] = x
  LOG[x] = i
  x = (x << 1) ^ (x & 128 ? 0x11d : 0)
}
const mul = (a: number, b: number) => (a && b ? EXP[LOG[a] + LOG[b]] : 0)

/** Коды Рида — Соломона для одного блока. */
function correction(data: number[], n: number) {
  let gen = [1]
  for (let i = 0; i < n; i++) {
    const next = new Array<number>(gen.length + 1).fill(0)
    gen.forEach((g, j) => {
      next[j] ^= g
      next[j + 1] ^= mul(g, EXP[i])
    })
    gen = next
  }
  const rest = [...data, ...new Array<number>(n).fill(0)]
  for (let i = 0; i < data.length; i++) {
    const k = rest[i]
    if (k) gen.forEach((g, j) => (rest[i + j] ^= mul(g, k)))
  }
  return rest.slice(data.length)
}

const MASKS: ((r: number, c: number) => boolean)[] = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
]

/** Чем меньше длинных полос и сплошных квадратов, тем легче камере. */
function penalty(m: boolean[][]) {
  const n = m.length
  let score = 0
  for (const at of [(a: number, b: number) => m[a][b], (a: number, b: number) => m[b][a]])
    for (let a = 0; a < n; a++) {
      let run = 1
      for (let b = 1; b <= n; b++) {
        if (b < n && at(a, b) === at(a, b - 1)) run++
        else {
          if (run >= 5) score += run - 2
          run = 1
        }
      }
    }
  for (let r = 1; r < n; r++) for (let c = 1; c < n; c++) if (m[r][c] === m[r - 1][c] && m[r][c] === m[r][c - 1] && m[r][c] === m[r - 1][c - 1]) score += 3
  const dark = m.flat().filter(Boolean).length / (n * n)
  return score + Math.floor(Math.abs(dark - 0.5) * 20) * 10
}

/** true — чёрная клетка. */
export function qrMatrix(text: string): boolean[][] {
  const bytes = [...new TextEncoder().encode(text)]
  const v = VERSIONS.findIndex(([total, ec, blocks]) => total - ec * blocks >= bytes.length + 2)
  if (v < 0) throw new Error('qr_too_long')
  const [total, ec, blocks] = VERSIONS[v]
  const room = total - ec * blocks

  // Режим «байты», длина, данные, конец; остаток места заполняется по стандарту.
  const bits = [0, 1, 0, 0]
  const put = (value: number, n: number) => {
    for (let i = n - 1; i >= 0; i--) bits.push((value >> i) & 1)
  }
  put(bytes.length, 8)
  bytes.forEach((b) => put(b, 8))
  put(0, 4)
  const data: number[] = []
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(''), 2))
  for (let pad = 0xec; data.length < room; pad ^= 0xec ^ 0x11) data.push(pad)

  const size = room / blocks
  const parts = Array.from({ length: blocks }, (_, i) => data.slice(i * size, (i + 1) * size))
  const checks = parts.map((p) => correction(p, ec))
  const words: number[] = []
  for (let i = 0; i < size; i++) parts.forEach((p) => words.push(p[i]))
  for (let i = 0; i < ec; i++) checks.forEach((p) => words.push(p[i]))

  const n = 21 + v * 4
  const base = Array.from({ length: n }, () => new Array<boolean>(n).fill(false))
  const fixed = Array.from({ length: n }, () => new Array<boolean>(n).fill(false))
  const set = (r: number, c: number, on: boolean) => {
    if (r < 0 || c < 0 || r >= n || c >= n) return
    base[r][c] = on
    fixed[r][c] = true
  }
  for (let i = 0; i < n; i++) {
    set(6, i, i % 2 === 0)
    set(i, 6, i % 2 === 0)
  }
  for (const [r, c] of [[3, 3], [3, n - 4], [n - 4, 3]])
    for (let y = -4; y <= 4; y++)
      for (let x = -4; x <= 4; x++) {
        const d = Math.max(Math.abs(x), Math.abs(y))
        set(r + y, c + x, d !== 2 && d !== 4)
      }
  if (v) for (let y = -2; y <= 2; y++) for (let x = -2; x <= 2; x++) set(n - 7 + y, n - 7 + x, Math.max(Math.abs(x), Math.abs(y)) !== 1)

  /** Служебная полоса: уровень M и номер маски, дважды. */
  const format = (mask: number, put: (r: number, c: number, on: boolean) => void) => {
    let rest = mask << 10
    for (let i = 14; i >= 10; i--) if ((rest >> i) & 1) rest ^= 0x537 << (i - 10)
    const code = ((mask << 10) | rest) ^ 0x5412
    for (let i = 0; i < 15; i++) {
      const on = !!((code >> i) & 1)
      if (i < 6) put(i, 8, on)
      else if (i < 8) put(i + 1, 8, on)
      else if (i < 9) put(8, 7, on)
      else put(8, 14 - i, on)
      if (i < 8) put(8, n - 1 - i, on)
      else put(n - 15 + i, 8, on)
    }
    put(n - 8, 8, true)
  }
  format(0, set)

  // Данные змейкой снизу вверх, парами столбцов справа налево.
  let at = 0
  for (let right = n - 1; right > 0; right -= 2) {
    if (right === 6) right = 5
    for (let i = 0; i < n; i++) {
      const r = ((right + 1) & 2) === 0 ? n - 1 - i : i
      for (const c of [right, right - 1]) if (!fixed[r][c]) base[r][c] = !!((words[at >> 3] >> (7 - (at++ & 7))) & 1)
    }
  }

  let best: boolean[][] = base
  let least = Infinity
  MASKS.forEach((flip, i) => {
    const m = base.map((row, r) => row.map((on, c) => (fixed[r][c] ? on : on !== flip(r, c))))
    format(i, (r, c, on) => (m[r][c] = on))
    const score = penalty(m)
    if (score < least) {
      least = score
      best = m
    }
  })
  return best
}
