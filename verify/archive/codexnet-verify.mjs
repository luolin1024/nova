// codex 真网两轮连续会话验证（T-119a 收尾）
// 复刻 agent_gateway.rs codex_args() 的两个 argv 形状打真 CLI：
//   首轮: codex exec --json --sandbox read-only --skip-git-repo-check -
//   续轮: codex exec resume <thread_id> --json --skip-git-repo-check -
// 断言：①首轮事件流含 thread.started.thread_id（解析器依赖的事件形状）
//       ②续轮最终消息复述首轮暗号（跨轮记忆=resume 生效）
import { spawn } from 'node:child_process'
import fs from 'node:fs'
const CX = 'C:/Users/jasper.luo/.codex/plugins/.plugin-appserver/codex.exe'
const SECRET = '菠萝披萨77'
const here = 'D:/Projects/2070/nova/verify/run-codexnet-1215'

function run(args, prompt, tag) {
  return new Promise(resolve => {
    const t0 = Date.now()
    const p = spawn(CX, args, { cwd: here, shell: false })
    let out = '', err = ''
    const killer = setTimeout(() => { p.kill('SIGKILL'); resolve({ code: 'TIMEOUT', out, err }) }, 120000)
    p.stdout.on('data', d => (out += d))
    p.stderr.on('data', d => (err += d))
    p.on('close', code => { clearTimeout(killer); resolve({ code, out, err, ms: Date.now() - t0 }) })
    p.stdin.write(prompt)
    p.stdin.end()
  })
}

const lines = out => out.split('\n').filter(l => l.trim().startsWith('{'))
const j = l => { try { return JSON.parse(l) } catch { return null } }

// ── 首轮 ──
console.log('== round1: exec --json（记忆暗号）==')
const r1 = await run(['exec', '--json', '--sandbox', 'read-only', '--skip-git-repo-check', '-'],
  `请记住这个暗号：${SECRET}。不要做任何其他事，只回复两个字：收到。`, 'r1')
fs.writeFileSync(`${here}/r1-events.jsonl`, r1.out)
console.log(`exit=${r1.code} ms=${r1.ms} lines=${lines(r1.out).length}`)
if (r1.code !== 0) { console.log('STDERR:', r1.err.slice(0, 500)); process.exit(1) }

let threadId = null, r1Final = ''
for (const l of lines(r1.out)) {
  const e = j(l)
  if (!e) continue
  if (e.type === 'thread.started' && e.thread_id) threadId = e.thread_id
  if (e.type === 'item.completed' && e.item?.item_type === 'agent_message') r1Final = e.item.text ?? ''
  if (e.type === 'error') console.log('ERROR event:', JSON.stringify(e).slice(0, 300))
}
console.log('thread_id =', threadId)
console.log('round1 final =', r1Final.slice(0, 120))
if (!threadId) { console.log('FATAL: 无 thread.started.thread_id —— 事件形状与解析器假设不符'); process.exit(1) }
const ok1 = r1Final.includes('收到')

// ── 续轮 ──
console.log('== round2: exec resume <id>（跨轮复述暗号）==')
const r2 = await run(['exec', 'resume', threadId, '--json', '--skip-git-repo-check', '-'],
  '我们这轮对话开始时我给你的暗号是什么？只回复暗号本身，不要任何其他文字。', 'r2')
fs.writeFileSync(`${here}/r2-events.jsonl`, r2.out)
console.log(`exit=${r2.code} ms=${r2.ms} lines=${lines(r2.out).length}`)
if (r2.code !== 0) { console.log('STDERR:', r2.err.slice(0, 500)); process.exit(1) }

let r2Final = '', r2Thread = null
for (const l of lines(r2.out)) {
  const e = j(l)
  if (!e) continue
  if (e.type === 'thread.started' && e.thread_id) r2Thread = e.thread_id
  if (e.type === 'item.completed' && e.item?.item_type === 'agent_message') r2Final = e.item.text ?? ''
}
console.log('round2 thread =', r2Thread, '(应与首轮同 id:', r2Thread === threadId, ')')
console.log('round2 final =', r2Final.slice(0, 120))
const ok2 = r2Final.includes(SECRET)
console.log('')
console.log(ok1 && ok2 && r2Thread === threadId
  ? `PASS: 真网两轮连续会话 ✅（首轮确认=${ok1}；跨轮暗号复述=${ok2}；thread 一致=${r2Thread === threadId}）`
  : `FAIL: ok1=${ok1} ok2=${ok2} threadEq=${r2Thread === threadId}`)
process.exit(ok1 && ok2 && r2Thread === threadId ? 0 : 1)
