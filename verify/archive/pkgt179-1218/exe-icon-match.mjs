// Locate every icon.ico frame byte-exact inside packaged Nova.exe (group written by resEdit).
import { readFileSync } from 'node:fs'
const ico = readFileSync('desktop/build/icon.ico')
const exe = readFileSync('desktop/release/win-unpacked/Nova.exe')
const count = ico.readUInt16LE(4)
let hit = 0
for (let i = 0; i < count; i++) {
  const e = 6 + i * 16
  const size = ico.readUInt32LE(e + 8)
  const off = ico.readUInt32LE(e + 12)
  const w = ico[e] || 256, bpp = ico.readUInt16LE(e + 6)
  const frame = ico.subarray(off, off + size)
  const at = exe.indexOf(frame)
  console.log(`frame${i} ${w}px ${bpp}bpp ${size}B -> ${at >= 0 ? 'IN-EXE @' + at : 'MISSING'}`)
  if (at >= 0) hit++
}
console.log(`${hit}/${count} frames byte-exact in Nova.exe`)
