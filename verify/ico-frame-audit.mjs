// 解析 icon.ico：逐帧解码，报告格式 / 尺寸 / alpha 边距 / 边距带内的深色像素（黑边根因定位）
import { readFileSync } from 'node:fs'
import { inflateSync } from 'node:zlib'

const path = process.argv[2]
const buf = readFileSync(path)
const count = buf.readUInt16LE(4)
console.log(`ico: ${count} frames, ${buf.length} bytes`)

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function decodePNG(b) {
  let off = 8
  let head = null
  const idat = []
  let plte = null
  let trns = null
  while (off + 8 <= b.length) {
    const len = b.readUInt32BE(off)
    const type = b.toString('ascii', off + 4, off + 8)
    const body = b.subarray(off + 8, off + 8 + len)
    if (type === 'IHDR') head = body
    else if (type === 'IDAT') idat.push(body)
    else if (type === 'PLTE') plte = body
    else if (type === 'tRNS') trns = body
    else if (type === 'IEND') break
    off += 12 + len
  }
  if (!head) throw new Error('no IHDR')
  const w = head.readUInt32BE(0)
  const h = head.readUInt32BE(4)
  const depth = head[8]
  const ctype = head[9]
  const chans = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ctype]
  if (!chans || depth !== 8) throw new Error(`unsupported depth=${depth} ctype=${ctype}`)
  const stride = w * chans
  const raw = inflateSync(Buffer.concat(idat))
  const data = Buffer.alloc(w * h * 4)
  let prev = Buffer.alloc(stride)
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)]
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    for (let i = 0; i < stride; i++) {
      const a = i >= chans ? row[i - chans] : 0
      const bb = prev[i]
      const c = i >= chans ? prev[i - chans] : 0
      let v = row[i]
      if (f === 1) v += a
      else if (f === 2) v += bb
      else if (f === 3) v += (a + bb) >> 1
      else if (f === 4) {
        const p = a + bb - c
        const pa = Math.abs(p - a), pb = Math.abs(p - bb), pc = Math.abs(p - c)
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : pc
      }
      row[i] = v & 0xff
    }
    for (let x = 0; x < w; x++) {
      const s = x * chans
      const o = (y * w + x) * 4
      let r, g, bl, al
      if (ctype === 6) { r = row[s]; g = row[s + 1]; bl = row[s + 2]; al = row[s + 3] }
      else if (ctype === 2) { r = row[s]; g = row[s + 1]; bl = row[s + 2]; al = 255 }
      else if (ctype === 4) { r = row[s]; g = row[s]; bl = row[s]; al = row[s + 1] }
      else if (ctype === 0) { r = row[s]; g = row[s]; bl = row[s]; al = 255 }
      else {
        const idx = row[s]
        r = plte[idx * 3]; g = plte[idx * 3 + 1]; bl = plte[idx * 3 + 2]
        al = trns && idx < trns.length ? trns[idx] : 255
      }
      data[o] = r; data[o + 1] = g; data[o + 2] = bl; data[o + 3] = al
    }
    prev = row
  }
  return { w, h, data }
}

// BMP(DIB) 帧解码：32bpp BGRA + 可能的 AND 掩码
function decodeDIB(b) {
  const hdrSize = b.readUInt32LE(0)
  const w = b.readInt32LE(4)
  const hRaw = b.readInt32LE(8)
  const bpp = b.readUInt16LE(14)
  const comp = b.readUInt32LE(16)
  const h = Math.abs(hRaw) / 2
  if (comp !== 0) throw new Error(`compressed DIB comp=${comp}`)
  if (bpp !== 32 && bpp !== 24) throw new Error(`bpp=${bpp}`)
  const bytesPP = bpp / 8
  const off = hdrSize
  const data = Buffer.alloc(w * h * 4)
  for (let y = 0; y < h; y++) {
    // DIB 行序自下而上（hRaw>0 时）
    const srcY = hRaw > 0 ? h - 1 - y : y
    for (let x = 0; x < w; x++) {
      const s = off + (srcY * w + x) * bytesPP
      const o = (y * w + x) * 4
      data[o] = b[s + 2]
      data[o + 1] = b[s + 1]
      data[o + 2] = b[s]
      data[o + 3] = bpp === 32 ? b[s + 3] : 255
    }
  }
  return { w, h, data }
}

function analyze(img, label) {
  const { w, h, data } = img
  let minX = w, maxX = -1, minY = h, maxY = -1
  let darkInMargin = 0
  let opaqueBlack = 0
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4
      const al = data[o + 3]
      if (al === 0) continue
      if (x < minX) minX = x
      if (x + 1 > maxX) maxX = x + 1
      if (y < minY) minY = y
      if (y + 1 > maxY) maxY = y + 1
      const lum = (data[o] + data[o + 1] + data[o + 2]) / 3
      if (lum < 60) opaqueBlack++
    }
  }
  if (maxX < 0) {
    console.log(`  ${label}: ${w}x${h} 全透明`)
    return
  }
  // 边距带（bbox 之外）里的不透明像素 = 视觉黑边/白边残留
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const inside = x >= minX && x < maxX && y >= minY && y < maxY
      if (inside) continue
      const o = (y * w + x) * 4
      if (data[o + 3] > 0) darkInMargin++
    }
  }
  const mL = minX, mR = w - maxX, mT = minY, mB = h - maxY
  const pct = ((mT / h) * 100).toFixed(1)
  console.log(
    `  ${label}: ${w}x${h} bbox x[${minX}..${maxX - 1}] y[${minY}..${maxY - 1}] 边距 上${mT}/下${mB}/左${mL}/右${mR} (上${pct}%) 不透明深色=${opaqueBlack} 边距带残留=${darkInMargin}`,
  )
}

for (let i = 0; i < count; i++) {
  const e = 6 + i * 16
  const wRaw = buf[e]
  const hRaw = buf[e + 1]
  const bpp = buf.readUInt16LE(e + 6)
  const size = buf.readUInt32LE(e + 8)
  const off = buf.readUInt32LE(e + 12)
  const frame = buf.subarray(off, off + size)
  const nominal = wRaw === 0 ? 256 : wRaw
  const isPng = frame.subarray(0, 8).equals(PNG_SIG)
  try {
    const img = isPng ? decodePNG(frame) : decodeDIB(frame)
    analyze(img, `frame${i} ${nominal}px ${isPng ? 'PNG' : 'BMP'} bpp${bpp}`)
  } catch (err) {
    console.log(`  frame${i} ${nominal}px ${isPng ? 'PNG' : 'BMP'} bpp${bpp}: 解码失败 ${err.message}`)
  }
}
