// 生成应用图标源图（打磨轮 3 N4）：墨蓝灰圆底 + 白色星芒（BrandMark 同族的四芒星 + 右上小星）。
// 1024×1024 RGBA PNG 纯手写编码（zlib + CRC32，不加依赖），再跑 `pnpm exec tauri icon <png>` 重生成全套。
// 用法：node verify/make-icon.mjs [out.png]   （默认 out：verify/icon-1024.png）
import { deflateSync } from 'node:zlib'
import { writeFileSync } from 'node:fs'

const SIZE = 1024
const BG = [44, 52, 64] // #2c3440 墨蓝灰（tokens 的 ink）
const FG = [255, 255, 255] // 白色星芒

/** 四芒星凹八边形顶点：外点在正上下左右，内点在对角，r = R*ratio（取自 BrandMark 的比例 ~0.43） */
function starPoly(cx, cy, R, ratio) {
  const pts = []
  for (let k = 0; k < 8; k++) {
    const ang = ((90 - k * 45) * Math.PI) / 180
    const r = k % 2 === 0 ? R : R * ratio
    pts.push([cx + r * Math.cos(ang), cy - r * Math.sin(ang)])
  }
  return pts
}

function inPoly(px, py, pts) {
  let inside = false
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i]
    const [xj, yj] = pts[j]
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

const CX = SIZE / 2
const CY = SIZE / 2
const CIRCLE_R = SIZE / 2 - 12
// 居中放大的主星 + 右上小星（BrandMark 同构）
const stars = [
  starPoly(CX, CY + 26, 330, 0.43),
  starPoly(CX + 252, CY - 216, 122, 0.4),
]

const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1)) // 每行一个 filter 字节（0）
const SUB = [
  [0.25, 0.25],
  [0.75, 0.25],
  [0.25, 0.75],
  [0.75, 0.75],
]
let o = 0
for (let y = 0; y < SIZE; y++) {
  raw[o++] = 0 // filter: none
  for (let x = 0; x < SIZE; x++) {
    let circle = 0
    let star = 0
    for (const [dx, dy] of SUB) {
      const sx = x + dx
      const sy = y + dy
      const d = Math.hypot(sx - CX, sy - CY)
      if (d > CIRCLE_R) continue
      circle++
      if (stars.some(pts => inPoly(sx, sy, pts))) star++
    }
    const t = circle > 0 ? star / circle : 0
    raw[o++] = Math.round(BG[0] + (FG[0] - BG[0]) * t)
    raw[o++] = Math.round(BG[1] + (FG[1] - BG[1]) * t)
    raw[o++] = Math.round(BG[2] + (FG[2] - BG[2]) * t)
    raw[o++] = Math.round((circle / SUB.length) * 255)
  }
}

// ---- 最小 PNG 编码：IHDR + IDAT + IEND ----
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
function crc32(buf) {
  let c = 0xffffffff
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function chunk(type, data) {
  const head = Buffer.alloc(4)
  head.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([head, body, crc])
}
const ihdr = Buffer.alloc(13)
ihdr.writeUInt32BE(SIZE, 0)
ihdr.writeUInt32BE(SIZE, 4)
ihdr[8] = 8 // bit depth
ihdr[9] = 6 // RGBA
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
])

const out = process.argv[2] ?? new URL('./icon-1024.png', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
writeFileSync(out, png)
console.log(`written ${out} (${png.length} bytes)`)
