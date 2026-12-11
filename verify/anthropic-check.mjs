// Anthropic 协议接入（api_protocol = "anthropic"）真网关冒烟：隔离实例（NOVA_HOME/WUDF 前缀）+ CDP。
// 链路：ai.json（open.bigmodel.cn + glm-5.3-flash + anthropic）→ Key 经 ai_set_config 进钥匙串
// → chat 走 Pi 通道（anthropic-messages 客户端 → Rust ai_relay 中继 → 网关 /v1/messages，SSE）
// → 划线补全走 Rust chat_stream_anthropic → 引用回跳。真网关、真回复，无 mock。
// 红线：token 从 ANTHROPIC_AUTH_TOKEN 环境变量注入，任何日志/截图/结果文件不得出现明文。
// 用法：ANTHROPIC_AUTH_TOKEN=*** node verify/anthropic-check.mjs（需 debug exe + pnpm dev 于 1420）
import fs from 'node:fs'
import { spawn } from 'node:child_process'

const ROOT = 'D:/Projects/2070/navo'
const EXE = process.env.NOVA_ANTH_EXE ?? 'D:/navo-target-qa/debug/app.exe'
const RUN = `${ROOT}/verify/run-review/anthropic`
const PORT = 9351
const sleep = ms => new Promise(r => setTimeout(r, ms))
const TOKEN = process.env.ANTHROPIC_AUTH_TOKEN ?? ''
if (!TOKEN.trim()) {
  console.error('缺少 ANTHROPIC_AUTH_TOKEN 环境变量')
  process.exit(2)
}

fs.rmSync(RUN, { recursive: true, force: true })
fs.mkdirSync(`${RUN}/home`, { recursive: true })
fs.mkdirSync(`${RUN}/userdata`, { recursive: true })

// ---------- 合成语料（与 pi-check 同构：一篇实体长文 + 方法论短笔记群） ----------
const VAULT = `${RUN}/vault`
const entityBody = [
  '# 2025-10-23-美的公司分析',
  '',
  '今年对美的做了一次完整的基本面研究，记录如下。',
  '',
  ...Array.from({ length: 8 }, (_, i) =>
    `第${i}节。这一节记录当时收集的资料要点与行业背景信息，包括白电市场的规模、渠道结构、原材料价格走势，以及当时的汇率环境。这些内容与估值判断关系不大，但保留了完整的档案。\n`),
  '结论：把美的列入了关注清单，等待合适的投资价格。',
].join('\n')
const methods = [
  ['20-Areas/01-投资/方法论/分析方法笔记.md', '# 分析方法笔记\n\n分析方法三步：拆解、对比、归纳。'],
  ['20-Areas/01-投资/方法论/选股方法论.md', '# 选股方法论\n\n看公司的商业模式，看公司的竞争壁垒，看公司的管理层。'],
  ['20-Areas/01-投资/方法论/护城河笔记.md', '# 护城河笔记\n\n护城河来自品牌、成本与网络效应。'],
]
fs.mkdirSync(`${VAULT}/20-Areas/01-投资/价值投资/投资记录`, { recursive: true })
fs.writeFileSync(`${VAULT}/20-Areas/01-投资/价值投资/投资记录/2025-10-23-美的公司分析.md`, entityBody)
// 开篇笔记排在最前（初始打开的不是被引笔记），引用回跳才有「切换」可言
fs.writeFileSync(`${VAULT}/0-开篇笔记.md`, '# 开篇笔记\n\n这是开篇笔记，与投资记录无关，只用来占住初始文档位。')
for (const [rel, body] of methods) {
  fs.mkdirSync(`${VAULT}/${rel.replace(/\/[^/]+$/, '')}`, { recursive: true })
  fs.writeFileSync(`${VAULT}/${rel}`, body)
}

// ---------- 配置：api_protocol = anthropic（向量模型留空 → 内置本地模型）。
// 智谱的 Anthropic 兼容基址实测带路径前缀 /api/anthropic（根路径 /v1/messages 是 nginx 405），
// 端点契约 POST {base}/v1/messages 不变——base_url 原样使用（ADR-055） ----------
const home = `${RUN}/home`
fs.writeFileSync(`${home}/settings.json`, JSON.stringify({ last_vault: VAULT, recent_vaults: [VAULT], theme: 'light' }))
fs.writeFileSync(`${home}/ai.json`, JSON.stringify({ base_url: 'https://open.bigmodel.cn/api/anthropic', chat_model: 'glm-5.3-flash', embed_model: '', api_protocol: 'anthropic', offline: false }))

// ---------- CDP 基础（与 pi-check 同一套） ----------
function evalJs(ws, expression, timeoutMs = 30000) {
  return new Promise(resolve => {
    const id = ws._nextId++
    let done = false
    const onMsg = e2 => {
      const m = JSON.parse(e2.data)
      if (m.id === id) {
        ws.removeEventListener('message', onMsg)
        if (done) return
        done = true
        if (m.error || m.result?.exceptionDetails) resolve(null)
        else resolve(m.result.result?.value)
      }
    }
    ws.addEventListener('message', onMsg)
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }))
    setTimeout(() => { if (!done) { done = true; ws.removeEventListener('message', onMsg); resolve(null) } }, timeoutMs)
  })
}
const until = async (ws, expr, ms = 20000, step = 400) => {
  for (let t = 0; t < ms; t += step) {
    const v = await evalJs(ws, expr)
    if (v) return v
    await sleep(step)
  }
  return null
}
const shot = async (ws, name) => {
  const id = ws._nextId++
  const b64 = await Promise.race([
    new Promise(resolve => {
      const onMsg = e2 => {
        const m = JSON.parse(e2.data)
        if (m.id === id) { ws.removeEventListener('message', onMsg); resolve(m.result?.data ?? m.result?.result?.data) }
      }
      ws.addEventListener('message', onMsg)
      try { ws.send(JSON.stringify({ id, method: 'Page.captureScreenshot', params: { format: 'png' } })) } catch { resolve(null) }
    }),
    new Promise(resolve => setTimeout(() => resolve(null), 15000)),
  ])
  if (b64) fs.writeFileSync(`${RUN}/${name}.png`, Buffer.from(b64, 'base64'))
  console.log(`[shot] ${name} ${b64 ? 'ok' : 'TIMEOUT'}`)
}

const child = spawn(EXE, [], {
  cwd: EXE.replace(/[^/\\]+$/, ''),
  detached: true,
  stdio: 'ignore',
  env: { ...process.env, NOVA_HOME: home, WEBVIEW2_USER_DATA_FOLDER: `${RUN}/userdata`, NOVA_CDP_PORT: String(PORT) },
})
console.log('app pid', child.pid)
let page = null
for (let i = 0; i < 60 && !page; i++) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
    page = list.find(t => t.type === 'page') ?? null
  } catch {}
  if (!page) await sleep(1000)
}
if (!page) { console.error('CDP 未就绪'); process.exit(1) }
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })
ws._nextId = 1

const results = []
const record = (name, ok, detail) => { results.push({ name, ok, detail }); console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name} ${JSON.stringify(detail)?.slice(0, 300)}`) }

try {
  const opened = await until(ws, `!!document.querySelector('.ProseMirror')`, 60000)
  record('vault-opened', !!opened, {})
  if (!opened) throw new Error('库未打开')
  await evalJs(ws, `[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '继续')?.click()`)
  await sleep(1500)

  // Key 经 ai_set_config 写钥匙串（AiStatus 只回 key_set 布尔，无密钥；token 不进任何日志）
  const keySet = await evalJs(ws, `window.__TAURI_INTERNALS__.invoke('ai_set_config', { config: { api_key: ${JSON.stringify(TOKEN)} } })
    .then(st => JSON.stringify({ configured: st.configured, key_set: st.key_set, api_protocol: st.api_protocol, base_url: st.base_url, chat_model: st.chat_model }))
    .catch(e => 'ERR:' + String(e))`)
  let keyState = null
  try { keyState = JSON.parse(keySet) } catch { keyState = { err: keySet } }
  record('key-set-via-invoke', !!keyState?.key_set, keyState)
  record('status-says-anthropic', keyState?.api_protocol === 'anthropic', keyState)

  // 内置本地向量模型下载 + 索引（引用回跳需要语义检索命中）
  const dl = await evalJs(ws, `window.__TAURI_INTERNALS__.invoke('ai_local_model_download').then(s => s.downloaded).catch(e => 'ERR:' + String(e))`, 300000)
  record('local-model-downloaded', dl === true, { dl })
  await evalJs(ws, `window.__TAURI_INTERNALS__.invoke('ai_index_authed', { root: ${JSON.stringify(VAULT)} }).catch(() => {})`)
  const ready = await until(
    ws,
    `window.__TAURI_INTERNALS__.invoke('ai_retrieve_authed', { root: ${JSON.stringify(VAULT)}, query: '美的', k: 3 })
      .then(r => Array.isArray(r) && r.some(h => (h.path ?? '').includes('2025-10-23-美的公司分析')))
      .catch(() => false)`,
    600000,
    3000,
  )
  record('retrieval-ready', !!ready, {})
  if (!ready) throw new Error('检索 10 分钟内未就绪')

  // ---------- 用例一：真网关对话一轮（Pi 通道，anthropic-messages 客户端 + ai_relay 中继） ----------
  await evalJs(ws, `[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '').includes('AI 助手（Ctrl+J）'))?.click()`)
  const panel = await until(ws, `!!document.querySelector('textarea[placeholder*="@"]')`)
  record('ai-panel-opened', !!panel, {})
  const beforeLen = (await evalJs(ws, `document.body.innerText.length`)) ?? 0
  await evalJs(ws, `(() => {
    const ta = document.querySelector('textarea[placeholder*="@"]')
    ta.focus()
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    setter.call(ta, '我之前都对哪些公司做过投资分析')
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  await evalJs(ws, `[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '发送')?.click()`)
  const streaming = await until(ws, `document.body.innerText.includes('停止')`, 60000, 300)
  record('stream-started', !!streaming, '请求被网关接受并开始流式输出')
  const finished = await until(ws, `!document.body.innerText.includes('停止')`, 300000, 500)
  const afterText = (await evalJs(ws, `document.body.innerText`)) ?? ''
  const errored = ['模型服务返回错误', 'Key 无效', '模型不存在', '连不上模型服务', '405', 'nginx'].some(t => afterText.includes(t))
  record('chat-streamed-real-reply', !!finished && afterText.length > beforeLen + 30 && !errored, { grew: afterText.length - beforeLen, errored })
  await shot(ws, '01-anthropic-chat')

  // ---------- 用例二：引用回跳（初始文档是 0-开篇笔记；[n] chip 点击后编辑器切到被引笔记） ----------
  const away = await evalJs(ws, `(document.querySelector('.ProseMirror')?.innerText ?? '').includes('这是开篇笔记')`)
  record('doc-starts-elsewhere', !!away, {})
  const chip = await until(ws, `(() => { const b = document.querySelector('ul[aria-label="引用"] button'); b?.click(); return b?.textContent ?? null })()`, 60000, 500)
  record('cite-chip-rendered', !!chip, { chip })
  await sleep(1200)
  const jumped = await evalJs(ws, `(document.querySelector('.ProseMirror')?.innerText ?? '').includes('今年对美的做了一次完整的基本面研究')`)
  record('cite-jump-opens-note', !!away && !!jumped, {})
  await shot(ws, '02-anthropic-cite-jump')

  // ---------- 用例三：划线补全一轮（Rust chat_stream_anthropic，write 通道） ----------
  const write = await evalJs(ws, `import('/src/lib/backend.ts').then(async m => {
    let out = ''
    let last = null
    await m.backend.aiStream(${JSON.stringify(VAULT)}, 'write', [{ role: 'user', content: '用一句话总结：Nova 是本地优先的知识库。' }], e => {
      if (e.type === 'delta') out += e.text
      else last = e
    })
    return JSON.stringify({ last: last?.type, message: last?.message ?? null, text: out.slice(0, 200) })
  })`, 300000)
  let writeResult = null
  try { writeResult = JSON.parse(write) } catch {}
  record('write-channel-anthropic', !!writeResult && writeResult.last === 'done' && writeResult.text.length > 5, writeResult)
  await shot(ws, '03-anthropic-write')
} catch (e) {
  record('crashed', false, String(e))
} finally {
  try { spawn('taskkill', ['/F', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {}
  await sleep(4000)
}

fs.writeFileSync(`${RUN}/results.json`, JSON.stringify(results, null, 2))
const fails = results.filter(r => !r.ok)
console.log(`DONE ${results.length - fails.length}/${results.length} PASS`)
process.exit(fails.length ? 1 : 0)
