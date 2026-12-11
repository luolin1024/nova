// nova-mcp 真连冒烟（任务书第九部分验收 2）：
// 1) 合成 20 篇笔记（含双链 / 标签 / frontmatter）的临时库
// 2) --allow-write 会话：完整握手 + tools/list + tools/call 全工具真结果（含写路径回归）
// 3) 默认只读会话：tools/list 只 7 个读工具；search 命中合成内容；save_knowledge 被拒 -32601
// 证据 = 调用输出摘录（打印到 stdout，落 verify/run-review/ 供验收引用）。
// 用法：node verify/nova-mcp-smoke.mjs
import { spawnSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const EXE = process.env.NOVA_MCP_EXE ?? 'D:/navo-target-qa-mcp/debug/nova-mcp.exe'
const RUN = 'D:/Projects/2070/navo/verify/run-review/nova-mcp'
const VAULT = path.join(os.tmpdir(), 'nova-mcp-smoke', 'vault')
const HOME = path.join(os.tmpdir(), 'nova-mcp-smoke', 'home')

fs.rmSync(path.join(os.tmpdir(), 'nova-mcp-smoke'), { recursive: true, force: true })
fs.mkdirSync(path.join(VAULT, 'notes'), { recursive: true })
fs.mkdirSync(HOME, { recursive: true })
fs.mkdirSync(RUN, { recursive: true })

// ---- 合成库：20 篇，含双链、行内标签、frontmatter 属性 ----
const topics = ['增量索引', '混合检索', '向量语义', '知识图谱', '标签体系', '双向链接', '全文分词', '引用快照', '回收站', '历史版本',
  '项目看板', '任务依赖', '活动时间线', '文档关联', '阅读布局', '快捷键', '分屏编辑', '主题配色', '同步引擎', '分享链接']
for (let i = 0; i < 20; i++) {
  const t = topics[i]
  const links = i < 19 ? ' 相关阅读：[[' + topics[i + 1] + ']]' : ' 相关阅读：[[增量索引]]'
  const tags = i % 3 === 0 ? '\n\n#smoke/检索 #smoke/工具' : i % 3 === 1 ? '\n\n#smoke/编辑' : '\n\n#smoke/平台'
  const front = i % 5 === 0 ? '---\nstatus: published\nowner: smoke\n---\n\n' : ''
  fs.writeFileSync(path.join(VAULT, 'notes/' + String(i + 1).padStart(2, '0') + '-' + t + '.md'),
    front + '# ' + t + '\n\n第 ' + (i + 1) + ' 篇冒烟笔记：' + t + ' 是本次真连验收的关键词。' + links + tags + '\n')
}
fs.writeFileSync(path.join(VAULT, 'notes/检索总览.md'), '# 检索总览\n\n汇总 [[增量索引]] 与 [[混合检索]] 的要点。 #smoke/检索\n')

// 项目/任务行：等写模式会话建好索引库后，用 Python 的 sqlite3 直接补种（只读会话再读出来）
function seedProjects() {
  const code = [
    'import sqlite3, time, json',
    'db = @DB@',
    'vault = @VAULT@',
    'conn = sqlite3.connect(db)',
    'now = int(time.time())',
    'pid = "pj-smoke0001"',
    "conn.execute(\"INSERT OR IGNORE INTO projects (id, vault_root, name, goal, status, priority, created_at, updated_at) VALUES (?,?,?,?,'active','high',?,?)\", (pid, vault, '冒烟项目', '验证 nova-mcp 项目工具', now, now))",
    "conn.execute(\"INSERT OR IGNORE INTO tasks (id, vault_root, project_id, title, status, priority, created_at, updated_at) VALUES (?,?,?,?, 'doing','high',?,?)\", ('tk-smoke0001', vault, pid, '真连验收', now, now))",
    'conn.commit()',
    'print("seeded")',
  ].join('\n').replaceAll('@DB@', JSON.stringify(path.join(VAULT, '.nova/index.db'))).replaceAll('@VAULT@', JSON.stringify(VAULT))
  const r = spawnSync('python', ['-c', code], { encoding: 'utf8' })
  if (r.status !== 0 || !r.stdout.includes('seeded')) {
    console.log('[WARN] 项目补种跳过（python 不可用或表结构有变）：' + String(r.stderr || '').slice(0, 200))
    return false
  }
  return true
}

// ---- MCP stdio 客户端：按行发 JSON-RPC，按行收响应 ----
let seq = 0
function session(config) {
  const args = ['--vault', config.vault]
  if (config.allowWrite) args.push('--allow-write')
  const child = spawn(EXE, args, { env: { ...process.env, NOVA_HOME: HOME }, stdio: ['pipe', 'pipe', 'pipe'] })
  const pending = new Map()
  let buffer = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let idx
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim()
      buffer = buffer.slice(idx + 1)
      if (!line) continue
      try {
        const msg = JSON.parse(line)
        if (msg.id !== undefined && pending.has(msg.id)) pending.get(msg.id)(msg)
      } catch { /* 非法行忽略 */ }
    }
  })
  child.stderr.on('data', (d) => process.stderr.write('[' + config.label + ' stderr] ' + d))
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq
    pending.set(id, resolve)
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error(method + ' 超时')) } }, 30000)
  })
  const notify = (method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
  const close = () => child.kill()
  return { child, call, notify, close, label: config.label }
}

async function handshake(s) {
  const init = await s.call('initialize', {
    protocolVersion: '2025-06-18', capabilities: {},
    clientInfo: { name: 'nova-mcp-smoke', version: '0.0.1' },
  })
  s.notify('notifications/initialized', {})
  return init
}

const excerpt = (msg, max = 220) => JSON.stringify(msg).slice(0, max)
const evidence = []
const log = (line) => { console.log(line); evidence.push(line) }

// ===== 会话 A：--allow-write（建索引 + 全工具真结果） =====
const a = session({ vault: VAULT, allowWrite: true, label: 'write' })
try {
  const init = await handshake(a)
  log('A1 initialize → protocolVersion=' + init.result?.protocolVersion + ' server=' + JSON.stringify(init.result?.serverInfo))

  const tools = await a.call('tools/list', {})
  const names = tools.result?.tools?.map((t) => t.name) ?? []
  log('A2 tools/list (' + names.length + ') → ' + names.join(', '))

  const search = await a.call('tools/call', { name: 'search_knowledge', arguments: { query: '混合检索', limit: 5 } })
  log('A3 search_knowledge(混合检索) → ' + excerpt(search))

  const retrieve = await a.call('tools/call', { name: 'retrieve_context', arguments: { query: '语义检索 的 要点', max_chunks: 4 } })
  log('A4 retrieve_context → ' + excerpt(retrieve))

  const doc = await a.call('tools/call', { name: 'get_document', arguments: { path: 'notes/01-增量索引.md' } })
  log('A5 get_document → ' + excerpt(doc, 260))

  const related = await a.call('tools/call', { name: 'find_related', arguments: { path: 'notes/01-增量索引.md' } })
  log('A6 find_related → ' + excerpt(related, 260))

  const created = await a.call('tools/call', {
    name: 'create_knowledge',
    arguments: { path: 'notes/91-写回验证.md', content: '# 写回验证\n\n真连验收写入的内容，关键词：回写探针。\n' },
  })
  log('A7 create_knowledge → ' + excerpt(created, 160))
  const searchAfter = await a.call('tools/call', { name: 'search_knowledge', arguments: { query: '回写探针' } })
  log('A8 search_knowledge(回写探针) → ' + excerpt(searchAfter, 200))

  const saved = await a.call('tools/call', {
    name: 'save_knowledge',
    arguments: { path: 'notes/91-写回验证.md', content: '# 写回验证\n\n覆盖后的内容。\n' },
  })
  log('A9 save_knowledge(覆盖) → ' + excerpt(saved, 160))
} finally {
  a.close()
  await new Promise((r) => setTimeout(r, 800))
}

// 项目补种后进只读会话验证项目两件
const seeded = seedProjects()

// ===== 会话 B：默认只读 =====
const b = session({ vault: VAULT, allowWrite: false, label: 'readonly' })
try {
  const init = await handshake(b)
  log('B1 initialize → protocolVersion=' + init.result?.protocolVersion)

  const tools = await b.call('tools/list', {})
  const names = tools.result?.tools?.map((t) => t.name) ?? []
  log('B2 tools/list (' + names.length + ') → ' + names.join(', '))
  log('B3 写类工具不在只读清单 → save=' + names.includes('save_knowledge') + ' create=' + names.includes('create_knowledge'))

  const search = await b.call('tools/call', { name: 'search_knowledge', arguments: { query: '冒烟笔记', limit: 3 } })
  log('B4 search_knowledge(冒烟笔记) → ' + excerpt(search, 240))

  const denied = await b.call('tools/call', { name: 'save_knowledge', arguments: { path: 'x.md', content: 'y' } })
  log('B5 save_knowledge(只读拒绝) → ' + excerpt(denied, 200))

  const unknown = await b.call('tools/call', { name: '不存在的工具', arguments: {} })
  log('B6 未知工具 → ' + excerpt(unknown, 160))

  if (seeded) {
    const projects = await b.call('tools/call', { name: 'list_projects', arguments: {} })
    log('B7 list_projects → ' + excerpt(projects, 240))
    const ctx = await b.call('tools/call', { name: 'get_project_context', arguments: { project_id: 'pj-smoke0001' } })
    log('B8 get_project_context → ' + excerpt(ctx, 300))
  }
  const kbs = await b.call('tools/call', { name: 'list_knowledge_bases', arguments: {} })
  log('B9 list_knowledge_bases → ' + excerpt(kbs, 200))
} finally {
  b.close()
  await new Promise((r) => setTimeout(r, 800))
}

fs.writeFileSync(path.join(RUN, 'smoke-evidence.log'), evidence.join('\n'))
console.log('\nSMOKE_DONE')
