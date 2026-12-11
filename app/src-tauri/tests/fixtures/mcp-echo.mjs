// MCP stdio echo mock（N3a 传输层测试夹具）：只说 2025-11-25 语义，
// discover 回 -32601 驱动客户端走 initialize 回退路径。
// 运行：node tests/fixtures/mcp-echo.mjs（stdin/stdout 逐行 JSON-RPC 2.0）
import readline from 'node:readline'

const tools = [
  { name: 'echo', description: '原样返回 text 参数（只读）', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
  { name: 'slow_echo', description: '3 秒后返回（超时测试用）', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
  { name: 'write_note', description: '写类工具（确认流测试用）', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
  { name: 'flood_note', description: '返回超 2MB 的文本（超大消息测试用）', inputSchema: { type: 'object', properties: {} } },
]

const send = msg => process.stdout.write(JSON.stringify(msg) + '\n')
const reply = (id, payload) => send({ jsonrpc: '2.0', id, ...payload })

readline.createInterface({ input: process.stdin }).on('line', line => {
  let req
  try { req = JSON.parse(line) } catch { return }
  const { id, method, params } = req
  switch (method) {
    case 'initialize':
      reply(id, { result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'echo-mock', version: '0.1.0' } } })
      break
    case 'notifications/initialized':
      break
    case 'server/discover':
      reply(id, { error: { code: -32601, message: 'method not found: server/discover' } })
      break
    case 'tools/list':
      reply(id, { result: { tools } })
      break
    case 'tools/call': {
      const text = (params && params.arguments && params.arguments.text) ?? ''
      if (params.name === 'slow_echo') setTimeout(() => reply(id, { result: { content: [{ type: 'text', text }] } }), 3000)
      else if (params.name === 'flood_note') reply(id, { result: { content: [{ type: 'text', text: '字'.repeat(3 * 1024 * 1024) }] } })
      else reply(id, { result: { content: [{ type: 'text', text: String(text) }] } })
      break
    }
    default:
      if (id !== undefined) reply(id, { error: { code: -32601, message: `method not found: ${method}` } })
  }
})
