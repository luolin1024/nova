// 从 PE 资源段提取全部图标帧（RT_ICON=3 / RT_GROUP_ICON=14），逐帧分析黑边
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { inflateSync } from 'node:zlib'
import path from 'node:path'

const exePath = process.argv[2]
const outDir = process.argv[3]
if (outDir) mkdirSync(outDir, { recursive: true })

const buf = readFileSync(exePath)
console.log(`exe: ${exePath} (${(buf.length / 1048576).toFixed(1)} MB)`)

const e_lfanew = buf.readUInt32LE(0x3c)
if (buf.readUInt32LE(e_lfanew) !== 0x4550) throw new Error('not PE')
const coff = e_lfanew + 4
const numSections = buf.readUInt16LE(coff + 2)
const sizeOptHdr = buf.readUInt16LE(coff + 16)
const optHdr = coff + 20
const magic = buf.readUInt16LE(optHdr)
const pe32plus = magic === 0x20b
const ddOff = optHdr + (pe32plus ? 112 : 96)
const rsrcRva = buf.readUInt32LE(ddOff + 2 * 8)
const rsrcSize = buf.readUInt32LE(ddOff + 2 * 8 + 4)
console.log(`PE32+=${pe32plus} sections=${numSections} rsrcRVA=0x${rsrcRva.toString(16)} size=${rsrcSize}`)

// 节表：找包含 rsrcRva 的节
const secTable = optHdr + sizeOptHdr
let rsrcFileOff = 0
for (let i = 0; i < numSections; i++) {
  const s = secTable + i * 40
  const name = buf.toString('ascii', s, s + 8).replace(/\0+$/, '')
  const vaddr = buf.readUInt32LE(s + 12)
  const vsize = buf.readUInt32LE(s + 8)
  const rawOff = buf.readUInt32LE(s + 20)
  if (rsrcRva >= vaddr && rsrcRva < vaddr + vsize) {
    rsrcFileOff = rawOff + (rsrcRva - vaddr)
    console.log(`  rsrc section: ${name} vaddr=0x${vaddr.toString(16)} raw=0x${rawOff.toString(16)}`)
  }
}
if (!rsrcFileOff) throw new Error('rsrc section not found')

const rvaToOff = rva => rsrcFileOff + (rva - rsrcRva)

// 遍历资源目录树（3 层：Type -> ID -> Lang）
function walkDir(dirOff, level, pathIds, out) {
  const nNamed = buf.readUInt16LE(dirOff + 12)
  const nId = buf.readUInt16LE(dirOff + 14)
  const total = nNamed + nId
  for (let i = 0; i < total; i++) {
    const e = dirOff + 16 + i * 8
    const nameField = buf.readUInt32LE(e)
    const dataField = buf.readUInt32LE(e + 4)
    let id
    if (nameField & 0x80000000) {
      const strOff = rsrcFileOff + (nameField & 0x7fffffff)
      const len = buf.readUInt16LE(strOff)
      id = buf.toString('utf16le', strOff + 2, strOff + 2 + len * 2)
    } else id = nameField
    const isDir = (dataField & 0x80000000) !== 0
    const childOff = rsrcFileOff + (dataField & 0x7fffffff)
    if (isDir) walkDir(childOff, level + 1, [...pathIds, id], out)
    else {
      const dataOff = rsrcFileOff + dataField
      const dataRva = buf.readUInt32LE(dataOff)
      const size = buf.readUInt32LE(dataOff + 4)
      out.push({ type: pathIds[0], id: pathIds[1], lang: pathIds[2], rva: dataRva, size })
    }
  }
}

const entries = []
walkDir(rsrcFileOff, 0, [], entries)
const icons = entries.filter(e => e.type === 3)
const groups = entries.filter(e => e.type === 14)
console.log(`resources: RT_ICON=${icons.length} RT_GROUP_ICON=${groups.length}`)

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const ctype3Check = head => head[9] === 3

function decodePNG(b) {
  let off = 8, head = null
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
  if (ctype3Check(head)) {
    if (!plte) throw new Error('palette PNG without PLTE')
  }
  const w = head.readUInt32BE(0), h = head.readUInt32BE(4)
  const ctype = head[9]
  const depth = head[8]
  if (depth !== 8) throw new Error(`unsupported bit depth ${depth} (ctype=${ctype})`)
  const chans = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ctype]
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
        v += pa <= pb && pa <= pc ? a : pb <= pc ? bb : c
      }
      row[i] = v & 0xff
    }
    for (let x = 0; x < w; x++) {
      const s = x * chans, o = (y * w + x) * 4
      let r, g, bl, al
      if (ctype === 6) { r = row[s]; g = row[s + 1]; bl = row[s + 2]; al = row[s + 3] }
      else if (ctype === 2) { r = row[s]; g = row[s + 1]; bl = row[s + 2]; al = 255 }
      else if (ctype === 4) { r = row[s]; g = row[s]; bl = row[s]; al = row[s + 1] }
      else if (ctype === 0) { r = row[s]; g = row[s]; bl = row[s]; al = 255 }
      else {
        // 调色板 PNG（ctype=3）：必须查 PLTE / tRNS，否则会误判为黑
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

function decodeDIB(b) {
  const hdr = b.readUInt32LE(0)
  const w = b.readInt32LE(4)
  const hRaw = b.readInt32LE(8)
  const bpp = b.readUInt16LE(14)
  const comp = b.readUInt32LE(16)
  const h = Math.abs(hRaw) / 2
  if (comp !== 0) throw new Error(`comp=${comp}`)
  const bytesPP = bpp / 8
  const data = Buffer.alloc(w * h * 4)
  for (let y = 0; y < h; y++) {
    const srcY = hRaw > 0 ? h - 1 - y : y
    for (let x = 0; x < w; x++) {
      const s = hdr + (srcY * w + x) * bytesPP
      const o = (y * w + x) * 4
      data[o] = b[s + 2]; data[o + 1] = b[s + 1]; data[o + 2] = b[s]
      data[o + 3] = bpp === 32 ? b[s + 3] : 255
    }
  }
  return { w, h, data }
}

function analyze(img, label) {
  const { w, h, data } = img
  let minX = w, maxX = -1, minY = h, maxY = -1
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (data[(y * w + x) * 4 + 3] > 0) {
      if (x < minX) minX = x
      if (x + 1 > maxX) maxX = x + 1
      if (y < minY) minY = y
      if (y + 1 > maxY) maxY = y + 1
    }
  }
  if (maxX < 0) { console.log(`  ${label}: ${w}x${h} ALL TRANSPARENT`); return }
  const mT = minY, mB = h - maxY, mL = minX, mR = w - maxX
  // 包围盒内逐行近黑占比（lum<45 且不透明）
  const darkRows = []
  for (let y = minY; y < maxY; y++) {
    let dark = 0, tot = 0
    for (let x = minX; x < maxX; x++) {
      const o = (y * w + x) * 4
      tot++
      if (data[o + 3] > 200 && (data[o] + data[o + 1] + data[o + 2]) / 3 < 45) dark++
    }
    if (dark / tot > 0.5) darkRows.push(y)
  }
  const flag = darkRows.length ? `  *** DARK ROWS: ${darkRows.join(',')} ***` : ''
  console.log(
    `  ${label}: ${w}x${h} bbox x[${minX}..${maxX - 1}] y[${minY}..${maxY - 1}] margins T${mT} B${mB} L${mL} R${mR}${flag}`,
  )
}

// 解析 GROUP_ICON 目录（各帧的 id 与名义尺寸）
const groupSizes = new Map()
for (const g of groups) {
  const b = buf.subarray(rvaToOff(g.rva), rvaToOff(g.rva) + g.size)
  const n = b.readUInt16LE(4)
  for (let i = 0; i < n; i++) {
    const e = 6 + i * 14
    const wRaw = b[e], hRaw = b[e + 1]
    const id = b.readUInt16LE(e + 12)
    groupSizes.set(id, { w: wRaw === 0 ? 256 : wRaw, h: hRaw === 0 ? 256 : hRaw })
  }
}

let idx = 0
for (const ic of icons) {
  const data = buf.subarray(rvaToOff(ic.rva), rvaToOff(ic.rva) + ic.size)
  const isPng = data.subarray(0, 8).equals(PNG_SIG)
  const nominal = groupSizes.get(Number(ic.id))
  const label = `icon#${ic.id}${nominal ? ` (${nominal.w}px)` : ''} ${isPng ? 'PNG' : 'BMP'} ${ic.size}B`
  try {
    const img = isPng ? decodePNG(data) : decodeDIB(data)
    analyze(img, label)
    if (outDir) writeFileSync(path.join(outDir, `pe-icon-${ic.id}-${img.w}.${isPng ? 'png' : 'bmp'}`), data)
  } catch (err) {
    console.log(`  ${label}: decode failed: ${err.message}`)
  }
  idx++
}
