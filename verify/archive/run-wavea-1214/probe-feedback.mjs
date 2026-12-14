// T-106 验收探针（AC-F1..F4，真 HTTP）：本地假飞书 + feedback_submit 全链路。
// 运行：node verify/run-wavea-1214/probe-feedback.mjs
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import readline from 'node:readline'

const EXE = 'D:/navo-target-qa/debug/nova-core.exe'
const base = path.resolve(import.meta.dirname)
const sleep = ms => new Promise(r => setTimeout(r, ms))
const out = []
const say = (...a) => { console.log(...a); out.push(a.join(' ')) }

// ---- 假飞书：随机端口，全请求落 feishu-reqs.jsonl ----
const reqLog = path.join(base, 'feishu-reqs.jsonl')
fs.writeFileSync(reqLog, '')
const hits = []
const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', d => { body += d })
  req.on('end', () => {
    const hit = { t: new Date().toISOString(), path: req.url, auth: req.headers.authorization ?? null, body }
    hits.push(hit)
    fs.appendFileSync(reqLog, JSON.stringify(hit) + '\n')
    const json = obj => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(obj)) }
    if (req.url.includes('tenant_access_token')) { setTimeout(() => json({ code: 0, msg: 'ok', tenant_access_token: 't1', expire: 7200 }), 2500); return }
    if (req.url.includes('/bitable/')) return json({ code: 0, msg: 'ok', data: { record: { record_id: 'rec1' } } })
    return json({ code: 0, msg: 'success' })
  })
})
await new Promise(r => server.listen(0, '127.0.0.1', r))
const port = server.address().port
say(`假飞书: http://127.0.0.1:${port} (token/bitable/webhook 全记录)`)

function rpc(env, calls, timeoutMs = 30000, holdMs = 0) {
  return new Promise(resolve => {
    const child = spawn(EXE, [], { cwd: base, env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stderr = ''
    const rl = readline.createInterface({ input: child.stdout })
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      const close = () => { try { child.stdin.end() } catch {} }
      if (holdMs > 0) setTimeout(close, holdMs); else close()
      const t = setTimeout(() => { try { child.kill() } catch {} }, 8000)
      child.once('exit', () => { clearTimeout(t); resolve({ calls, stderr, exit: child.exitCode }) })
    }
    rl.on('line', l => {
      let v; try { v = JSON.parse(l) } catch { return }
      if (v.event != null) return
      const c = calls.find(x => x.id === v.id && !x.resp)
      if (c) { c.resp = v; if (calls.every(x => x.resp)) done() }
    })
    child.stderr.on('data', d => { stderr += d })
    for (const c of calls) child.stdin.write(JSON.stringify({ id: c.id, method: c.method, params: c.params ?? {} }) + '\n')
    setTimeout(() => { if (!settled) { say(`[timeout] ${calls.filter(c => !c.resp).map(c => c.method)}`); try { child.kill() } catch {}; settled = true; child.once('exit', () => resolve({ calls, stderr, exit: child.exitCode })) } }, timeoutMs)
  })
}
const respOf = (r, id) => r.calls.find(c => c.id === id)?.resp

const readOutbox = home => {
  const p = path.join(home, 'feedback-outbox.jsonl')
  try { return fs.readFileSync(p, 'utf8').trim() } catch { return '(无文件)' }
}
const poll = async (home, pred, ms) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const txt = readOutbox(home)
    if (pred(txt)) return txt
    await sleep(300)
  }
  return readOutbox(home)
}

// ---- Run A：配置假凭据（webhook 指向假服务；token/bitable 面无 base 覆盖口） ----
const homeA = path.join(base, 'fb-home-a')
fs.mkdirSync(homeA, { recursive: true })
const cfg = { app_id: 'app-t', app_secret: 'sec-t', bitable_app_token: 'appT', bitable_table_id: 'tblT', group_webhook: `http://127.0.0.1:${port}/webhook`, open_base: `http://127.0.0.1:${port}` }
const rA = await rpc({ ...process.env, NOVA_HOME: homeA, NOVA_FEEDBACK_CONFIG_JSON: JSON.stringify(cfg) }, [
  { id: 1, method: '__bootstrap' },
  { id: 2, method: 'feedback_submit', params: { content: '验收测试反馈 1214' } },
], 30000, 6000)
say(`AC-F1 提交: ok=${respOf(rA, 2)?.ok} stderr=${JSON.stringify((rA.stderr || '').slice(0, 200))}`)
await sleep(1200)
const afterSubmit = readOutbox(homeA)
say(`AC-F1 入队（提交+1.2s，token 假延迟 2.5s 在途）: ${afterSubmit}`)
say(`AC-F1 6s 后 outbox（flush 经 open_base 打假服务，成功应剔行清空）: ${readOutbox(homeA) || '(空)'}`)
say(`假服务收到的请求时序: ${hits.map(h => h.path).join(' → ') || '(零请求)'}`)
const drained = readOutbox(homeA)

// ---- Run B：无凭据（unset NOVA_FEEDBACK_CONFIG_JSON） ----
const homeB = path.join(base, 'fb-home-b')
fs.mkdirSync(homeB, { recursive: true })
const hitsBefore = hits.length
const envB = { ...process.env, NOVA_HOME: homeB }
delete envB.NOVA_FEEDBACK_CONFIG_JSON
const rB = await rpc(envB, [
  { id: 1, method: '__bootstrap' },
  { id: 2, method: 'feedback_submit', params: { content: '验收测试反馈 1214' } },
])
say(`AC-F4 无凭据提交: ok=${respOf(rB, 2)?.ok} stderr=${JSON.stringify((rB.stderr || '').slice(0, 200))}`)
await sleep(3000)
say(`AC-F4 3s 后 outbox（应原行保留 attempts=0）: ${readOutbox(homeB)}`)
say(`AC-F4 期间假服务新增请求: ${hits.length - hitsBefore}（应 0）`)

// ---- 日志面（报错取证） ----
for (const [tag, home] of [['A', homeA], ['B', homeB]]) {
  const logsDir = path.join(home, 'logs')
  try {
    const f = fs.readdirSync(logsDir).map(x => path.join(logsDir, x)).map(p => fs.readFileSync(p, 'utf8')).join('')
    const lines = f.split('\n').filter(l => l.toLowerCase().includes('feedback') || l.toLowerCase().includes('panic'))
    say(`Run ${tag} 日志 feedback/panic 行: ${lines.length === 0 ? '(无)' : JSON.stringify(lines.slice(0, 3))}`)
  } catch { say(`Run ${tag} 日志: (无 logs 目录)`) }
}

// ---- 汇总 ----
const item = s => { try { return JSON.parse(s.split('\n')[0]) } catch { return null } }
const ia = item(afterSubmit)
const f1enqueue = ia?.content === '验收测试反馈 1214' && typeof ia?.version === 'string' && typeof ia?.created_at === 'string'
const f1drain = drained === '' || drained === '(无文件)'
const bitHit = hits.find(h => h.path.includes('/bitable/'))
let bitFields = null
try { bitFields = JSON.parse(bitHit.body).fields } catch {}
const fieldKeys = bitFields ? Object.keys(bitFields).sort() : []
const f2 = !!bitFields && fieldKeys.length === 3 && ['content', 'created_at', 'version'].every(k => fieldKeys.includes(k))
say(`AC-F2 bitable 记录字段: ${JSON.stringify(bitFields)}（恰 content/version/created_at = ${f2}）`)
const whHit = hits.find(h => h.path.includes('/webhook'))
const whText = (() => { try { return JSON.parse(whHit.body).content.text } catch { return null } })()
const f3 = !!whText && whText.includes('收到 1 条 Nova 反馈')
say(`AC-F3 webhook 文本: ${JSON.stringify(whText)}（含通知文案 = ${f3}）`)
const orderOk = hits.findIndex(h => h.path.includes('/bitable/')) < hits.findIndex(h => h.path.includes('/webhook')) && hits.some(h => h.path.includes('/webhook'))
say(`AC-F3 顺序（bitable 成功后才 webhook）: ${orderOk}`)
const ib = item(readOutbox(homeB))
const f4 = respOf(rB, 2)?.ok === true && ib && ib.attempts === 0 && hits.length === hitsBefore
say(`VERDICT: AC-F1(入队)=${f1enqueue ? 'PASS' : 'FAIL'} AC-F1(flush剔行)=${f1drain ? 'PASS' : 'FAIL'} AC-F2(bitable字段面)=${f2 ? 'PASS' : 'FAIL'} AC-F3(webhook)=${f3 ? 'PASS' : 'FAIL'} AC-F4(无凭据)=${f4 ? 'PASS' : 'FAIL'}`)
fs.writeFileSync(path.join(base, 'feedback-evidence.log'), out.join('\n'))
server.close()
process.exit(0)
