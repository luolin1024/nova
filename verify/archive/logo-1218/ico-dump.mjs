// 从 Nova.exe 资源段导出第 1 图标组为标准 .ico（9 帧全尺寸，供桌面快捷方式 IconLocation 重指）
import { readFileSync, writeFileSync } from 'node:fs'

const exePath = process.argv[2]
const outPath = process.argv[3]
const buf = readFileSync(exePath)

const e_lfanew = buf.readUInt32LE(0x3c)
if (buf.readUInt32LE(e_lfanew) !== 0x4550) throw new Error('not PE')
const coff = e_lfanew + 4
const numSections = buf.readUInt16LE(coff + 2)
const sizeOptHdr = buf.readUInt16LE(coff + 16)
const optHdr = coff + 20
const pe32plus = buf.readUInt16LE(optHdr) === 0x20b
const ddOff = optHdr + (pe32plus ? 112 : 96)
const rsrcRva = buf.readUInt32LE(ddOff + 16)
const secTable = optHdr + sizeOptHdr
let rsrcFileOff = 0
for (let i = 0; i < numSections; i++) {
  const s = secTable + i * 40
  const vaddr = buf.readUInt32LE(s + 12)
  const vsize = buf.readUInt32LE(s + 8)
  const rawOff = buf.readUInt32LE(s + 20)
  if (rsrcRva >= vaddr && rsrcRva < vaddr + vsize) rsrcFileOff = rawOff + (rsrcRva - vaddr)
}
if (!rsrcFileOff) throw new Error('rsrc not found')
const rvaToOff = rva => rsrcFileOff + (rva - rsrcRva)

function readDir(off) {
  const out = []
  const named = buf.readUInt16LE(off + 12)
  const ids = buf.readUInt16LE(off + 14)
  for (let i = 0; i < named + ids; i++) {
    const e = off + 16 + i * 8
    const nameOrOff = buf.readUInt32LE(e)
    if (nameOrOff & 0x80000000) continue // 命名条目（本 exe 资源段首条为命名项，跳过只认 ID 条目）
    out.push({ id: nameOrOff, off: buf.readUInt32LE(e + 4) & 0x7fffffff })
  }
  return out
}

// 偏移域：目录条目的子目录偏移=资源节相对（rsrcFileOff+）；仅 DATA 描述符内 DataRVA 才是 RVA
function dataEntries(typeEntry) {
  const out = []
  for (const id of readDir(rsrcFileOff + typeEntry.off)) {
    for (const lang of readDir(rsrcFileOff + id.off)) {
      const dataOff = rsrcFileOff + lang.off // 描述符地址同样节相对；仅其内容 DataRva 是 RVA
      out.push({ id: id.id, dataRva: buf.readUInt32LE(dataOff), size: buf.readUInt32LE(dataOff + 4) })
    }
  }
  return out
}

const iconTypes = readDir(rsrcFileOff)
const groupData = dataEntries(iconTypes.find(t => t.id === 14))[0] // 第一组
const iconMap = new Map(dataEntries(iconTypes.find(t => t.id === 3)).map(d => [d.id, d]))

const gOff = rvaToOff(groupData.dataRva)
const count = buf.readUInt16LE(gOff + 4)
const imgs = []
for (let i = 0; i < count; i++) {
  const e = gOff + 6 + i * 14
  const resId = buf.readUInt16LE(e + 12)
  const blob = iconMap.get(resId)
  if (!blob) throw new Error(`frame ${resId} missing`)
  imgs.push({
    w: buf.readUInt8(e), h: buf.readUInt8(e + 1), colors: buf.readUInt8(e + 2),
    planes: buf.readUInt16LE(e + 4), bitcount: buf.readUInt16LE(e + 6),
    size: buf.readUInt32LE(e + 8),
    data: buf.subarray(rvaToOff(blob.dataRva), rvaToOff(blob.dataRva) + blob.size),
  })
}

const dir = Buffer.alloc(6)
dir.writeUInt16LE(0, 0); dir.writeUInt16LE(1, 2); dir.writeUInt16LE(count, 4)
const entries = Buffer.alloc(16 * count)
let pos = 6 + 16 * count
const blobs = []
for (let i = 0; i < count; i++) {
  const m = imgs[i], e = i * 16
  entries.writeUInt8(m.w % 256, e); entries.writeUInt8(m.h % 256, e + 1)
  entries.writeUInt8(m.colors, e + 2); entries.writeUInt8(0, e + 3)
  entries.writeUInt16LE(m.planes, e + 4); entries.writeUInt16LE(m.bitcount, e + 6)
  entries.writeUInt32LE(m.data.length, e + 8); entries.writeUInt32LE(pos, e + 12)
  blobs.push(m.data)
  pos += m.data.length
}
writeFileSync(outPath, Buffer.concat([dir, entries, ...blobs]))
console.log(`ico: ${outPath} frames=${count} bytes=${pos} sizes=${imgs.map(m => m.h % 256).join('/')}`)
