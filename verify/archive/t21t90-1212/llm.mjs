// claude CLI 调用与轻量解析（T-21/T-90 共用）
import { spawn } from 'node:child_process'

/// headless 单轮问答：提示词走 stdin，--output-format json 取 usage/耗时/费用
export async function claudeAsk(prompt, { cwd, timeoutMs = 420000, cli = 'C:\\nvm4w\\nodejs\\claude.cmd' } = {}) {
  const t0 = Date.now()
  const child = spawn('cmd.exe', ['/d', '/s', '/c', `${cli} -p --output-format json`], {
    cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  })
  let out = '', err = ''
  const timer = setTimeout(() => child.kill(), timeoutMs)
  child.stdout.on('data', d => (out += d))
  child.stderr.on('data', d => (err += d))
  child.stdin.on('error', () => {})
  child.stdin.write(prompt)
  child.stdin.end()
  const code = await new Promise(res => child.on('close', res))
  clearTimeout(timer)
  const wallMs = Date.now() - t0
  const jsonLines = out.split('\n').filter(l => l.trim().startsWith('{'))
  let parsed = null
  for (const l of jsonLines) { try { parsed = JSON.parse(l) } catch { /* try next */ } }
  // 兼容两种输出形状：单对象（json 格式）与事件数组（verbose json 格式，取 type=result 项）
  if (!parsed && out.trim().startsWith('[')) {
    try { parsed = JSON.parse(out.trim()).find(e => e.type === 'result') ?? null } catch { /* keep null */ }
  }
  if (!parsed) return { ok: false, wallMs, exitCode: code, error: (err || out).slice(0, 500) }
  return {
    ok: true, wallMs, exitCode: code,
    result: parsed.result ?? '',
    usage: parsed.usage ?? null,
    durationApiMs: parsed.duration_api_ms ?? null,
    costUsd: parsed.total_cost_usd ?? null,
    model: Object.keys(parsed.modelUsage ?? {})[0] ?? null,
    contextWindow: Object.values(parsed.modelUsage ?? {})[0]?.contextWindow ?? null,
  }
}

export const extractJson = text => {
  const m = text?.match(/\{[\s\S]*\}/)
  if (!m) return null
  try { return JSON.parse(m[0]) } catch { return null }
}
export const extractJsonArray = text => {
  const m = text?.match(/\[[\s\S]*?\]/)
  if (!m) return null
  try { return JSON.parse(m[0]) } catch { return null }
}
export const containsAll = (text, subs) => subs.every(s => text.includes(s))
