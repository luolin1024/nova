// T-76 真冒烟驱动：nova-core sidecar + 真 claude CLI，任务级 spawn→事件→status 全链。
// 用法：node smoke.mjs <nova-core.exe 路径>；120s 超时兜底（超时即 agent_kill）。
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const exe = process.argv[2]
const here = dirname(fileURLToPath(import.meta.url))
const vault = resolve(here, 'vault')
const child = spawn(exe, [], {
  env: { ...process.env, NOVA_HOME: resolve(here, 'home'), NOVA_CORE_ALLOW_ROOT: vault },
  stdio: ['pipe', 'pipe', 'inherit'],
})
const rl = createInterface({ input: child.stdout })
const send = (id, method, params) => child.stdin.write(JSON.stringify({ id, method, params }) + '\n')

let taskId = null
let steps = 0
const timer = setTimeout(() => {
  console.log('SMOKE-TIMEOUT: 120s 未到终态，兜底 agent_kill')
  if (taskId) send(3, 'agent_kill', { root: vault, id: taskId })
  setTimeout(() => process.exit(2), 5000)
}, 120_000)

rl.on('line', line => {
  const msg = JSON.parse(line)
  if (msg.event === 'agent-task') {
    const p = msg.payload
    if (p.type === 'step') {
      steps++
      console.log(`EVENT step#${p.step_id} ${p.step.label} ${String(p.step.detail).slice(0, 80)}`)
    } else {
      console.log(`EVENT ${p.type} state=${p.state ?? ''} output=${JSON.stringify((p.output ?? p.error ?? '').slice(0, 120))}`)
      if (p.type !== 'step') {
        clearTimeout(timer)
        send(4, 'agent_status', { root: vault, id: taskId })
      }
    }
    return
  }
  if (msg.id === 1) {
    if (!msg.ok) { console.log('SPAWN-ERR', msg.err); process.exit(1) }
    taskId = msg.result.id
    console.log(`SPAWN ok id=${taskId} state=${msg.result.state}`)
  }
  if (msg.id === 4) {
    const r = msg.result
    console.log(`STATUS id=${r.id} state=${r.state} tokens=${r.tokens_in}/${r.tokens_out} steps=${r.steps.length} files=${JSON.stringify(r.files)}`)
    console.log(`SMOKE-OUTPUT-BEGIN\n${r.output}\nSMOKE-OUTPUT-END`)
    console.log(steps > 0 || r.output ? 'SMOKE-RESULT: PASS' : 'SMOKE-RESULT: FAIL(无事件无产出)')
    child.kill()
    setTimeout(() => process.exit(r.state === 'done' ? 0 : 1), 500)
  }
})

send(1, 'agent_spawn', { root: vault, task: '只回复两个字：完成', timeout_secs: 120 })
