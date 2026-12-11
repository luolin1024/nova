// 补丁3：即时 dump 之后补点「发送」，验证 slash 路由是否工作
const fs = require('fs')
let t = fs.readFileSync('D:/navo-probe/w4-s1.mjs', 'utf8')
const anchor = "msgs: await evalJs(app.ws, \"[...document.querySelectorAll('aside [class*=message], aside [class*=bubble]')].length\"),"
if (!t.includes(anchor)) { console.log('ANCHOR NOT FOUND'); process.exit(1) }
const add = `${anchor}
    sendClick: await evalJs(app.ws, "[...document.querySelectorAll('aside button')].find(b => b.textContent?.trim() === '发送') ? 'found' : 'missing'"),`
t = t.replace(anchor, add)
// 再在 s1-dump 的 IIFE 之后（其 })() 之后）插入发送+观察块
const tailAnchor = '})()\n'
const idx = t.indexOf(tailAnchor, t.indexOf('s1-dump'))
const inject = `${tailAnchor}  ;(async () => {
    await evalJs(app.ws, "[...document.querySelectorAll('aside button')].find(b => b.textContent?.trim() === '发送')?.click(); true")
    await sleep(6000)
    record('s1-probe-after-send', false, {
      list: await researchList(app.ws),
      ta: await evalJs(app.ws, "document.querySelector('aside textarea')?.value?.slice(0, 60) ?? 'NULL'"),
      notice: (await evalJs(app.ws, "document.querySelector('aside textarea')?.closest('aside')?.textContent || ''")).match(/技能.{0,50}|不可用.{0,30}|开始研究/g)?.slice(0, 4),
    })
  })()
`
t = t.slice(0, idx) + inject + t.slice(idx + tailAnchor.length)
fs.writeFileSync('D:/navo-probe/w4-s1.mjs', t)
console.log('patched3')
