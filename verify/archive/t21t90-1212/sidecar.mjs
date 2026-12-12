// nova-core sidecar JSON-RPC 客户端：spawn → 请求/事件 → 收尾
// 协议：newline-delimited JSON（app/src-tauri/src/nova-core/dispatch.rs 头注合同）
import { spawn } from 'node:child_process'
import readline from 'node:readline'

export const CORE_EXE = 'D:/navo-target-qa/debug/nova-core.exe'

export function startSidecar({ novaHome, allowRoots, onEvent }) {
  const child = spawn(CORE_EXE, [], {
    env: { ...process.env, NOVA_HOME: novaHome, NOVA_CORE_ALLOW_ROOT: allowRoots.join(';') },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  child.stderr.on('data', d => process.stderr.write(`[core:err] ${d}`))
  const rl = readline.createInterface({ input: child.stdout })
  let nextId = 1
  const pending = new Map()
  rl.on('line', line => {
    if (!line.trim()) return
    let msg
    try { msg = JSON.parse(line) } catch { return }
    if (msg.event !== undefined) { onEvent?.(msg); return }
    const entry = pending.get(msg.id)
    if (!entry) return
    pending.delete(msg.id)
    if (msg.ok) entry.resolve(msg.result)
    else entry.reject(new Error(`core ${msg.err?.code ?? ''}: ${msg.err?.message ?? 'unknown'}`))
  })
  const req = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, { resolve, reject })
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
  })
  const stop = () => {
    try { child.stdin.end() } catch { /* already closed */ }
    const t = setTimeout(() => child.kill(), 3000)
    child.once('exit', () => clearTimeout(t))
  }
  return { req, stop, child }
}

/// 事件 hub：on(name, handler) 订阅（返回退订函数）；wait(name, ms) 等一次（含已到达缓存）
export function makeEventHub() {
  const handlers = new Map()
  const seen = []
  const hub = ev => {
    seen.push(ev)
    handlers.get(ev.event)?.(ev)
  }
  hub.on = (name, handler) => {
    handlers.set(name, handler)
    return () => handlers.delete(name)
  }
  hub.wait = (name, timeoutMs = 120000) => {
    const got = seen.find(e => e.event === name)
    if (got) return Promise.resolve(got)
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`等待事件 ${name} 超时（${timeoutMs}ms）`)), timeoutMs)
      handlers.set(name, ev => { clearTimeout(t); resolve(ev) })
    })
  }
  return hub
}
