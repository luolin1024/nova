// T-128 图标管线；T-180 起双源分平台：`pnpm icons` 从 build/ 下两张源图生成全套产物——
//   Windows 小圆角风格.png → icon.ico（win）+ icons/ 全套 PNG（linux/Store）
//   macOS Big Sur 大圆角风格.png → icon.icns（mac，此前缺失用默认图标的补口）
// 源图归一化（GPT 放大图实证需要）：①瓦片定位裁切——边缘带不透明噪点像素（AI 放大伪影）
// 以「实像素行/列计数 ≥2%」判瓦片边界，裁掉噪点带 ②居中垫边至四边对称 10% 安全边距——
// 旧图瓷砖全出血贴边，任务栏小尺寸下平边读作黑条（负责人实测根因）。
// 产物：icon.ico（png2icons 容器：16-256 全尺寸，rcedit 兼容——手搓全 PNG 条目稳定触发
// electron-builder resEdit UNKNOWN，重打包实证）+ build/icons/ 全套 PNG（沿用既有
// 集文件名：icon/32/64/128/128@2x/Square*/StoreLogo）。
// PNG 编解码与盒式缩放走 Node stdlib zlib；缩放预乘 alpha——直通 RGBA 均值会把全透明
// 像素的 RGB=0 混进边缘半透明像素，形成色晕（黑边同族问题）。
import { readFileSync, writeFileSync } from 'node:fs'
import { inflateSync, deflateSync, crc32 } from 'node:zlib'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import png2icons from 'png2icons'

const BUILD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'build')
const SOURCES = { win: path.join(BUILD, 'Windows 小圆角风格.png'), mac: path.join(BUILD, 'macOS Big Sur 大圆角风格.png') }

const fail = (msg) => {
  console.error(`[icons] ${msg}`)
  process.exit(1)
}

// ---------- PNG 解码：8-bit 色型 0/2/3/4/6（灰/RGB/调色板/灰A/RGBA），非隔行。
// 覆盖主流导出器的常规输出；越界即报错给处理办法，不做静默兜底。
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function decodePNG(buf, label) {
  if (!buf.subarray(0, 8).equals(PNG_SIG)) fail(`${label} 不是 PNG`)
  let off = 8
  let head = null
  const idat = []
  let plte = null
  let trns = null
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off)
    const type = buf.toString('ascii', off + 4, off + 8)
    const body = buf.subarray(off + 8, off + 8 + len)
    if (type === 'IHDR') head = body
    else if (type === 'IDAT') idat.push(body)
    else if (type === 'PLTE') plte = body
    else if (type === 'tRNS') trns = body
    else if (type === 'IEND') break
    off += 12 + len
  }
  if (!head || idat.length === 0) fail(`${label} 缺 IHDR/IDAT`)
  const w = head.readUInt32BE(0)
  const h = head.readUInt32BE(4)
  const depth = head[8]
  const ctype = head[9]
  const interlace = head[12]
  if (depth !== 8) fail(`${label} 位深 ${depth}：导出为 8-bit PNG`)
  if (interlace !== 0) fail(`${label} 是隔行 PNG：导出时关闭 interlace/progressive`)
  const chans = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ctype]
  if (!chans) fail(`${label} 色型 ${ctype} 不支持：导出为 RGB/RGBA/灰度 PNG`)
  const stride = w * chans
  const raw = inflateSync(Buffer.concat(idat))
  if (raw.length !== (stride + 1) * h) fail(`${label} 像素数据长度异常`)
  const data = Buffer.alloc(w * h * 4)
  let prev = Buffer.alloc(stride)
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)]
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    for (let i = 0; i < stride; i++) {
      const a = i >= chans ? row[i - chans] : 0
      const b = prev[i]
      const c = i >= chans ? prev[i - chans] : 0
      let v = row[i]
      if (f === 1) v += a
      else if (f === 2) v += b
      else if (f === 3) v += (a + b) >> 1
      else if (f === 4) {
        const p = a + b - c
        const pa = Math.abs(p - a)
        const pb = Math.abs(p - b)
        const pc = Math.abs(p - c)
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c
      }
      row[i] = v & 0xff
    }
    for (let x = 0; x < w; x++) {
      const s = x * chans
      const o = (y * w + x) * 4
      let r, g, bl, al
      if (ctype === 6) {
        r = row[s]
        g = row[s + 1]
        bl = row[s + 2]
        al = row[s + 3]
      } else if (ctype === 2) {
        r = row[s]
        g = row[s + 1]
        bl = row[s + 2]
        al = 255
      } else if (ctype === 4) {
        r = row[s]
        g = row[s]
        bl = row[s]
        al = row[s + 1]
      } else if (ctype === 0) {
        r = row[s]
        g = row[s]
        bl = row[s]
        al = 255
      } else {
        const idx = row[s]
        r = plte[idx * 3]
        g = plte[idx * 3 + 1]
        bl = plte[idx * 3 + 2]
        al = trns && idx < trns.length ? trns[idx] : 255
      }
      data[o] = r
      data[o + 1] = g
      data[o + 2] = bl
      data[o + 3] = al
    }
    prev = row
  }
  return { w, h, data }
}

// ---------- PNG 编码：RGBA8、filter 0（图标场景够用）、deflate level 9。
function chunk(type, body) {
  const out = Buffer.alloc(12 + body.length)
  out.writeUInt32BE(body.length, 0)
  out.write(type, 4, 'ascii')
  body.copy(out, 8)
  out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length)
  return out
}

function encodePNG({ w, h, data }) {
  const head = Buffer.alloc(13)
  head.writeUInt32BE(w, 0)
  head.writeUInt32BE(h, 4)
  head[8] = 8
  head[9] = 6
  const stride = w * 4
  const raw = Buffer.alloc((stride + 1) * h)
  for (let y = 0; y < h; y++)
    data.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  return Buffer.concat([
    PNG_SIG,
    chunk('IHDR', head),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

// ---------- 盒式下采样（面积加权均值），预乘 alpha：RGB 先乘 α 累加再除回。
// 仅缩小（全部产物 ≤ 源尺寸）；输出方形。
function shrink({ w, h, data }, size) {
  if (size > w) fail(`源图 ${w}px 小于目标 ${size}px：换更大的源图`)
  const out = Buffer.alloc(size * size * 4)
  for (let ty = 0; ty < size; ty++) {
    const y0 = (ty * w) / size
    const y1 = ((ty + 1) * w) / size
    for (let tx = 0; tx < size; tx++) {
      const x0 = (tx * w) / size
      const x1 = ((tx + 1) * w) / size
      let r = 0, g = 0, b = 0, a = 0, area = 0
      for (let y = Math.floor(y0); y < Math.ceil(y1); y++) {
        const wy = Math.min(y1, y + 1) - Math.max(y0, y)
        if (wy <= 0) continue
        for (let x = Math.floor(x0); x < Math.ceil(x1); x++) {
          const wx = Math.min(x1, x + 1) - Math.max(x0, x)
          if (wx <= 0) continue
          const o = (y * w + x) * 4
          const al = data[o + 3]
          const cov = wx * wy
          r += data[o] * al * cov
          g += data[o + 1] * al * cov
          b += data[o + 2] * al * cov
          a += al * cov
          area += cov
        }
      }
      const o = (ty * size + tx) * 4
      if (a > 0) {
        out[o] = Math.round(r / a)
        out[o + 1] = Math.round(g / a)
        out[o + 2] = Math.round(b / a)
        out[o + 3] = Math.round(a / area)
      }
    }
  }
  return { w: size, h: size, data: out }
}

// ---------- 非透明像素包围盒到四边的距离（px）。
function alphaMargins({ w, h, data }) {
  let l = w, r = 0, t = h, b = 0
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      if (data[(y * w + x) * 4 + 3] > 0) {
        if (x < l) l = x
        if (x + 1 > r) r = x + 1
        if (y < t) t = y
        if (y + 1 > b) b = y + 1
      }
  return { l, r: w - r, t, b: h - b }
}

// ---------- T-180 源图归一化：实像素行/列计数定位瓦片（稀疏噪点带被计数门槛滤掉）→
// 裁切 → 居中垫边到四边 10%。GPT 放大图边缘噪点若不裁，缩到 16px 就是边缘脏斑。
function solidBBox({ w, h, data }, label) {
  const rowSolid = (y) => {
    let n = 0
    for (let x = 0; x < w; x++) if (data[(y * w + x) * 4 + 3] >= 200) n++
    return n
  }
  const colSolid = (x) => {
    let n = 0
    for (let y = 0; y < h; y++) if (data[(y * w + x) * 4 + 3] >= 200) n++
    return n
  }
  const gate = Math.max(2, Math.round(w * 0.02))
  let t = 0
  while (t < h && rowSolid(t) < gate) t++
  let b = h - 1
  while (b > t && rowSolid(b) < gate) b--
  let l = 0
  while (l < w && colSolid(l) < gate) l++
  let r = w - 1
  while (r > l && colSolid(r) < gate) r--
  if (b - t < w * 0.3 || r - l < w * 0.3) fail(`${label} 瓦片定位失败（bbox ${r - l}x${b - t} 过小）：源图噪点占比过高，手工裁切后再放 build/`)
  return { l, t, r: r + 1, b: b + 1 }
}

function crop({ w, h, data }, box) {
  const cw = box.r - box.l
  const ch = box.b - box.t
  const side = Math.min(cw, ch)
  // 方形化：长边向中心收齐（瓦片本应方形；不对称 = 噪点残留，取中点收）
  const cx = (box.l + box.r) >> 1
  const cy = (box.t + box.b) >> 1
  const l = cx - (side >> 1)
  const t = cy - (side >> 1)
  const out = Buffer.alloc(side * side * 4)
  for (let y = 0; y < side; y++)
    for (let x = 0; x < side; x++) {
      const sx = Math.min(w - 1, l + x)
      const sy = Math.min(h - 1, t + y)
      data.copy(out, (y * side + x) * 4, (sy * w + sx) * 4, (sy * w + sx) * 4 + 4)
    }
  return { w: side, h: side, data: out }
}

function padCenter({ w, h, data }, label) {
  let canvas = Math.round(w / 0.8)
  if ((canvas - w) % 2 !== 0) canvas += 1  // 差值取偶：左右/上下边距严格相等
  const out = Buffer.alloc(canvas * canvas * 4)
  const off = (canvas - w) >> 1
  for (let y = 0; y < h; y++) {
    const o = ((y + off) * canvas + off) * 4
    data.copy(out, o, y * w * 4, (y + 1) * w * 4)
  }
  const img = { w: canvas, h: canvas, data: out }
  const m = alphaMargins(img)
  if (m.l !== m.r || m.t !== m.b) fail(`${label} 垫边后仍不对称（L${m.l} R${m.r} T${m.t} B${m.b}）`)
  return img
}

function assertEdgeTransparent({ w, h, data }, label) {
  const mx = w >> 1, my = h >> 1
  for (const [x, y] of [[mx, 0], [mx, h - 1], [0, my], [w - 1, my]])
    if (data[(y * w + x) * 4 + 3] !== 0) fail(`${label} 边缘 (${x},${y}) 非透明——安全边距丢失`)
}

// ---------- 产物清单（文件名沿用既有 集，尺寸即名义值）。
const PNG_ASSETS = [
  ['icons/icon.png', 512],
  ['icons/32x32.png', 32],
  ['icons/64x64.png', 64],
  ['icons/128x128.png', 128],
  ['icons/128x128@2x.png', 256],
  ['icons/Square30x30Logo.png', 30],
  ['icons/Square44x44Logo.png', 44],
  ['icons/Square71x71Logo.png', 71],
  ['icons/Square89x89Logo.png', 89],
  ['icons/Square107x107Logo.png', 107],
  ['icons/Square142x142Logo.png', 142],
  ['icons/Square150x150Logo.png', 150],
  ['icons/Square284x284Logo.png', 284],
  ['icons/Square310x310Logo.png', 310],
  ['icons/StoreLogo.png', 50],
]

// ---------- 主流程：双源归一化（裁噪点+居中垫边）→ 生成 → 复核（尺寸/边距/ico 目录逐条断言）。
function normalizeSource(file, label) {
  const src = decodePNG(readFileSync(file), label)
  if (src.w !== src.h) fail(`${label} 必须方形：${src.w}x${src.h}`)
  const box = solidBBox(src, label)
  const tile = crop(src, box)
  const img = padCenter(tile, label)
  assertEdgeTransparent(img, label)
  // 背板残影复核：包围盒顶/底界行不得含深色像素（2026-12-17 实证的黑切边根因）。
  const m2 = alphaMargins(img)
  const isDarkPx = (x, y) => {
    const o = (y * img.w + x) * 4
    return img.data[o + 3] > 0 && (img.data[o] + img.data[o + 1] + img.data[o + 2]) / 3 < 80
  }
  for (const [edge, row] of [['顶', m2.t], ['底', img.h - m2.b - 1]])
    for (let x = 0; x < img.w; x++)
      if (isDarkPx(x, row))
        fail(`${label} 瓦片${edge}界行(y=${row})含深色像素(x=${x})：背板/描边残影——源图需重制`)
  return img
}

const win = normalizeSource(SOURCES.win, 'Windows 源图')
const mac = normalizeSource(SOURCES.mac, 'macOS 源图')

const cache = new Map()
const pngFor = (img) => {
  const k = img.w
  if (!cache.has(k)) cache.set(k, encodePNG(shrink(img, k === img.w ? img.w : k)))
  return cache.get(k)
}
const sizedPng = (img, size) => encodePNG(shrink(img, size))

// ico（win 源）+ icns（mac 源，T-180 补口）：png2icons 容器（rcedit 兼容）；必需尺寸集断言。
const winPng = encodePNG(win)
const icoRaw = png2icons.createICO(winPng, png2icons.BILINEAR, 0, true)
if (!icoRaw) fail('png2icons 生成 icon.ico 失败')
const icnsRaw = png2icons.createICNS(encodePNG(mac), png2icons.BILINEAR, 0)
if (!icnsRaw || icnsRaw.toString('ascii', 0, 4) !== 'icns') fail('png2icons 生成 icon.icns 失败')
writeFileSync(path.join(BUILD, 'icon.icns'), icnsRaw)
writeFileSync(path.join(BUILD, 'icon.ico'), icoRaw)

if (icoRaw.readUInt16LE(2) !== 1) fail('icon.ico 头异常')
const n = icoRaw.readUInt16LE(4)
if (n < 7) fail(`icon.ico 条目数 ${n} < 7`)
const seen = new Set()
for (let i = 0; i < n; i++) {
  const e = 6 + i * 16
  const size = icoRaw[e] === 0 ? 256 : icoRaw[e]
  seen.add(size)
  const bytes = icoRaw.readUInt32LE(e + 8)
  const off = icoRaw.readUInt32LE(e + 12)
  if (off + bytes > icoRaw.length) fail(`icon.ico 条目 ${size}px 越界`)
}
for (const s of [16, 24, 32, 48, 64, 128, 256]) if (!seen.has(s)) fail(`icon.ico 缺 ${s}px 条目`)

for (const [rel, size] of PNG_ASSETS) {
  const png = sizedPng(win, size)
  writeFileSync(path.join(BUILD, rel), png)
  const img = decodePNG(png, rel)
  if (img.w !== size || img.h !== size) fail(`${rel} 尺寸 ${img.w}x${img.h} ≠ ${size}`)
  assertEdgeTransparent(img, rel)
}

console.log(`[icons] win 源 ${win.w}x${win.w}（四边 ${(100 * alphaMargins(win).l / win.w).toFixed(0)}%）→ icon.ico（${n} 条目 16-256）+ ${PNG_ASSETS.length} 个 PNG；mac 源 ${mac.w}x${mac.w} → icon.icns（${icnsRaw.length}B）`)
