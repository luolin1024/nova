// 诊断：outbox 行级时序观测（200ms 采样），定位「先入队」窗口
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import readline from 'node:readline'

const EXE = 'D:/navo-target-qa/debug/nova-core.exe'
const base = path.resolve(import.meta.dirname)
const home = path.join(base, 'diag-home')
fs.rmSync(home, { recursive: true, force: true })
fs.mkdirSync(home, { recursive: true })
const sleep = ms => new Promise(r => setTimeout(r, ms))
const T0 = Date.now()
const ts = () => `+${((Date.now() - T0) / 1000).toFixed(2)}s`

const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', d => { body += d })
  req.on('end', () => {
    console.log(`${ts()} 假服务收到 ${req.url}`)
    const json = obj => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(obj)) }
    if (req.url.includes('tenant_access_token')) { setTimeout(() => json({ code: 0, msg: 'ok', tenant_access_token: 't1', expire: 7200 }), 2500); return }
    if (req.url.includes('/bitable/')) return json({ code: 0, msg: 'ok', data: {} })
    return json({ code: 0, msg: 'success' })
  })
})
await new Promise(r => server.listen(0, '127.0.0.1', r))
const port = server.address().port

const child = spawn(EXE, [], { cwd: base, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, NOVA_HOME: home, NOVA_FEEDBACK_CONFIG_JSON: JSON.stringify({ app_id: 'a', app_secret: 's', bitable_app_token: 't', bitable_table_id: 'tb', group_webhook: `http://127.0.0.1:${port}/webhook`, open_base: `http://127.0.0.1:${port}` }) } })
const rl = readline.createInterface({ input: child.stdout })
const got = new Map()
rl.on('line', l => { try { const v = JSON.parse(l); if (v.id != null) got.set(v.id, v) } catch {} })
child.stdin.write(JSON.stringify({ id: 1, method: '__bootstrap', params: {} }) + '\n')
console.log(`${ts()} → __bootstrap 发出`)
while (!got.has(1)) await sleep(50)
console.log(`${ts()} ← __bootstrap resp ok=${got.get(1).ok}`)
child.stdin.write(JSON.stringify({ id: 2, method: 'feedback_submit', params: { content: '验收测试反馈 1214' } }) + '\n')
console.log(`${ts()} → feedback_submit 发出`)
while (!got.has(2)) await sleep(20)
console.log(`${ts()} ← submit resp ok=${got.get(2).ok}`)
const p = path.join(home, 'feedback-outbox.jsonl')
let last = null
for (let i = 0; i < 40; i++) {
  let s; try { s = fs.readFileSync(p, 'utf8') } catch { s = '(无文件)' }
  const cur = s === '(无文件)' ? s : (s.trim() === '' ? '(空文件)' : `1行 attempts=${JSON.parse(s.trim().split('\n')[0]).attempts}`)
  if (cur !== last) { console.log(`${ts()} outbox: ${cur}`); last = cur }
  if (cur === '(空文件)') break
  await sleep(200)
}
try { child.stdin.end() } catch {}
await sleep(500)
try { child.kill() } catch {}
server.close()
process.exit(0)
