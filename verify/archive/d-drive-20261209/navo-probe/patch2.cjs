// 补丁2：在 ask 之后 2 秒抓即时全态（而非 20s 后的迟到快照）
const fs = require('fs')
let t = fs.readFileSync('D:/navo-probe/w4-s1.mjs', 'utf8')
const askCall = "await ask(app.ws, '/knowledge-research 调研一下本地优先知识库的增量索引机制', '开始研究')"
if (!t.includes(askCall)) { console.log('ASK CALL NOT FOUND'); process.exit(1) }
const probe = `${askCall}
  await sleep(2000)
  record('s1-immediate', false, {
    ta: await evalJs(app.ws, "document.querySelector('aside textarea')?.value?.slice(0, 60) ?? 'NULL'"),
    taCount: await evalJs(app.ws, "document.querySelectorAll('aside textarea').length"),
    asides: await evalJs(app.ws, "document.querySelectorAll('aside').length"),
    dockText: await evalJs(app.ws, "[...document.querySelectorAll('aside')].map(a => a.textContent?.slice(0, 120)).join(' ¶ ')"),
    btns: await evalJs(app.ws, "[...document.querySelectorAll('aside button')].map(b => (b.textContent?.trim() || b.getAttribute('aria-label') || '?')).join('|')"),
    list: await researchList(app.ws),
    msgs: await evalJs(app.ws, "[...document.querySelectorAll('aside [class*=message], aside [class*=bubble]')].length"),
  })`
t = t.replace(askCall, probe)
fs.writeFileSync('D:/navo-probe/w4-s1.mjs', t)
console.log('patched2')
