// 一次性补丁：把 w4-s1.mjs 的失败断言换成富诊断 dump
const fs = require('fs')
let t = fs.readFileSync('D:/navo-probe/w4-s1.mjs', 'utf8')
const anchor = "record('s1-task-running-before-kill'"
const start = t.indexOf(anchor)
if (start < 0) { console.log('ANCHOR NOT FOUND'); process.exit(1) }
const lineEnd = t.indexOf('\n', start)
const repl = `(async () => {
  const list = await researchList(app.ws)
  const dock = await evalJs(app.ws, "document.querySelector('aside')?.textContent || ''")
  record('s1-dump', false, {
    list,
    hasQuestion: dock.includes('调研'),
    tail: dock.slice(-320),
    notice: (dock.match(/技能.{0,40}|不可用.{0,30}/g) || []).slice(0, 3),
    btn: await evalJs(app.ws, "[...document.querySelectorAll('aside button')].map(b => b.textContent?.trim()).filter(Boolean).join('|')"),
    taValue: await evalJs(app.ws, "document.querySelector('aside textarea')?.value?.slice(0, 80)"),
  })
})()`
t = t.slice(0, start) + repl + t.slice(lineEnd)
fs.writeFileSync('D:/navo-probe/w4-s1.mjs', t)
console.log('patched, lines:', t.split('\n').length)
