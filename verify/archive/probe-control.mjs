// 对照实验：同一 Input.dispatchMouseEvent 拖选序列，普通 chromium（Playwright 直驱）下能否产生选区
import pw from 'file:///D:/Projects/2070/nova/verify/e2e/node_modules/@playwright/test/index.js'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

const { chromium } = pw
const dir = import.meta.dirname
const PORT = 18642
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(fs.readFileSync(`${dir}/realpage.html`))
})
await new Promise(r => server.listen(PORT, '127.0.0.1', r))
const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 900, height: 600 } })
await page.goto(`http://127.0.0.1:${PORT}/real`)
await page.evaluate(`(() => {
  window.__log = []
  for (const t of ['mousedown','mousemove','mouseup','selectionchange']) {
    document.addEventListener(t, () => { if (t !== 'mousemove') window.__log.push(t) }, true)
  }
  return true
})()`)
const cdp = await page.context().newCDPSession(page)
const mouse = (type, p) => cdp.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...p })
// 序列 A：与 Electron 探针完全一致（无预 hover，release 带 buttons:1）
await mouse('mousePressed', { x: 196, y: 162, buttons: 1 })
for (let i = 1; i <= 6; i++) await mouse('mouseMoved', { x: 196 + i * 16, y: 162, buttons: 1 })
await mouse('mouseReleased', { x: 292, y: 162, buttons: 1 })
await new Promise(r => setTimeout(r, 300))
console.log('A raw-sel:', await page.evaluate(`JSON.stringify({ sel: document.getSelection().toString().slice(0,12), log: window.__log.slice(0,12) })`))
// 序列 B：release 带 buttons:0
await page.evaluate(`document.getSelection().removeAllRanges()`)
await mouse('mousePressed', { x: 196, y: 162, buttons: 1 })
for (let i = 1; i <= 6; i++) await mouse('mouseMoved', { x: 196 + i * 16, y: 162, buttons: 1 })
await mouse('mouseReleased', { x: 292, y: 162, buttons: 0 })
await new Promise(r => setTimeout(r, 300))
console.log('B raw-sel:', await page.evaluate(`JSON.stringify({ sel: document.getSelection().toString().slice(0,12), log: window.__log.slice(0,20) })`))
// 序列 C：Playwright 高层 mouse
await page.evaluate(`document.getSelection().removeAllRanges()`)
await page.mouse.move(196, 162)
await page.mouse.down()
for (let i = 1; i <= 6; i++) { await page.mouse.move(196 + i * 16, 162); await page.waitForTimeout(30) }
await page.mouse.up()
await new Promise(r => setTimeout(r, 300))
console.log('C pw-sel:', await page.evaluate(`document.getSelection().toString().slice(0,12)`))
await browser.close(); server.close(); process.exit(0)
