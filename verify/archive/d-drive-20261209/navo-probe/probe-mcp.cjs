// nova-mcp 真库探针：握手→tools/list→search_knowledge（只输出命中数与标题样例，零正文）
const { spawn } = require('child_process')
const VAULT = process.argv[2] || 'C:/Users/jasper.luo/Nutstore/1/digital-garden'
const EXE = 'D:/Projects/2070/navo/bin/nova-mcp.exe'
const child = spawn(EXE, ['--vault', VAULT], { stdio: ['pipe', 'pipe', 'pipe'] })
let buf = ''
const pending = new Map()
let nextId = 1
child.stdout.on('data', d => {
  buf += d.toString()
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1)
    if (!line.trim()) continue
    try { const m = JSON.parse(line); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) } } catch {}
  }
})
const rpc = (method, params) => new Promise(res => { const id = nextId++; pending.set(id, res); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n') })
const call = (name, args) => rpc('tools/call', { name, arguments: args })
;(async () => {
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe', version: '0' } })
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  console.log('server:', JSON.stringify(init.result?.serverInfo), 'proto:', init.result?.protocolVersion)
  const tools = await rpc('tools/list', {})
  console.log('tools:', (tools.result?.tools || []).map(t => t.name).join(','))
  const s = await call('search_knowledge', { query: '知识', limit: 5 })
  const text = s.result?.content?.[0]?.text ?? ''
  console.log('search: lines=' + (text ? text.split('\n').length : 0), '| titleSample:', JSON.stringify((text.match(/^#+ .*/gm) || [])[0] ?? null))
  console.log('PROBE_OK vault=' + VAULT)
  child.kill()
  process.exit(0)
})().catch(e => { console.log('PROBE_ERR', e.message); child.kill(); process.exit(1) })
setTimeout(() => { console.log('TIMEOUT(45s)——疑似库被桌面实例锁阻塞'); child.kill(); process.exit(1) }, 45000)
