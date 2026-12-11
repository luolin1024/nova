// nova-core sidecar 的 JSON-RPC over stdio 客户端（verify/bench 专用）
// 协议：newline-delimited JSON；响应按 id 配对，`{"event":..}` 通知行入缓冲并唤醒等待者。
import { spawn } from 'node:child_process'
import readline from 'node:readline'
import { performance } from 'node:perf_hooks'

export function startCore(exe, { home, allowRoot }) {
  const child = spawn(exe, [], {
    env: { ...process.env, NOVA_HOME: home, NOVA_CORE_ALLOW_ROOT: allowRoot },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const pending = new Map()
  const events = []
  const waiters = []
  let nextId = 1
  child.on('exit', () => {
    const pend = [...pending.values()]; pending.clear()
    for (const p of pend) { clearTimeout(p.timer); p.reject(new Error('nova-core 进程提前退出')) }
    for (const w of waiters.splice(0)) { clearTimeout(w.timer); w.reject(new Error(`nova-core 进程提前退出，事件 ${w.name} 不会到来`)) }
  })
  readline.createInterface({ input: child.stdout }).on('line', line => {
    let v
    try { v = JSON.parse(line) } catch { return }
    if (v.event !== undefined) {
      const i = waiters.findIndex(w => w.name === v.event)
      if (i >= 0) { const [w] = waiters.splice(i, 1); clearTimeout(w.timer); w.resolve(v.payload) }
      if (events.length < 20000) events.push(v)
      return
    }
    const p = pending.get(v.id)
    if (p) { pending.delete(v.id); clearTimeout(p.timer); p.resolve(v) }
  })
  const stderr = []
  readline.createInterface({ input: child.stderr }).on('line', l => stderr.push(l))

  return {
    child,
    stderr,
    request(method, params = {}, timeoutMs = 120_000) {
      const id = nextId++
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`RPC 超时 ${method} >${timeoutMs}ms`)) }, timeoutMs)
        pending.set(id, { resolve, timer })
        child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
      })
    },
    timed(method, params = {}, timeoutMs = 120_000) {
      const t0 = performance.now()
      return this.request(method, params, timeoutMs).then(v => ({ v, ms: performance.now() - t0 }))
    },
    waitEvent(name, timeoutMs = 300_000) {
      const i = events.findIndex(e => e.event === name)
      if (i >= 0) return Promise.resolve(events.splice(i, 1)[0].payload)
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`事件等待超时：${name}`)), timeoutMs)
        waiters.push({ name, resolve: p => resolve(p), reject, timer })
      })
    },
    countEvents(name, pred) { return events.filter(e => e.event === name && (!pred || pred(e.payload))).length },
    async close() {
      child.stdin.end()
      await new Promise(r => { child.on('exit', r); setTimeout(r, 5000) })
    },
    kill() { try { child.kill() } catch { /* already gone */ } },
  }
}
