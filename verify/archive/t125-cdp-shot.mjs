// T-125 验证探针：CDP Page.captureScreenshot 抓单页（不需要窗口置顶）。
// 用法: node t125-cdp-shot.mjs <cdpPort> <outPng> [urlSubstringFilter | "!排除子串"]
import { writeFileSync } from 'node:fs'
const port = process.argv[2]
const out = process.argv[3]
const filter = process.argv[4] ?? ''
const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
const pages = list.filter(t => t.type === 'page')
console.log('TARGETS', JSON.stringify(pages.map(t => ({ url: t.url, title: t.title }))))
// 「!子串」= 反向过滤：取第一个不含该子串的页（区分 ?pick=1 新窗与原窗）
const neg = filter.startsWith('!') ? filter.slice(1) : ''
const page = pages.find(t => (neg ? !t.url.includes(neg) : t.url.includes(filter)))
if (!page) {
  console.error('NO_PAGE matching', filter)
  process.exit(1)
}
const ws = new WebSocket(page.webSocketDebuggerUrl)
ws.addEventListener('message', e => {
  const m = JSON.parse(String(e.data))
  if (m.id === 1) {
    writeFileSync(out, Buffer.from(m.result.data, 'base64'))
    console.log('SAVED', out, 'url=' + page.url)
    process.exit(0)
  }
})
ws.addEventListener('open', () => {
  ws.send(JSON.stringify({ id: 1, method: 'Page.captureScreenshot', params: { format: 'png' } }))
})
