// 验证用 mock AI provider：OpenAI 兼容三端点，仅用于真实窗口验证（不属于产品代码）
import http from 'node:http'

const PORT = 18081
const DIM = 16

function vec(text) {
  const v = new Array(DIM).fill(0)
  for (let i = 0; i < text.length; i++) v[(text.charCodeAt(i) + i) % DIM] += 1
  const n = Math.hypot(...v) || 1
  return v.map(x => x / n)
}

const server = http.createServer((req, res) => {
  const url = req.url
  let body = ''
  req.on('data', c => (body += c))
  req.on('end', () => {
    if (url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'mock-chat' }, { id: 'mock-embed' }] }))
      return
    }
    if (url.endsWith('/embeddings')) {
      const input = JSON.parse(body || '{}').input || ['']
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: input.map((t, i) => ({ index: i, embedding: vec(String(t)) })) }))
      return
    }
    if (url.endsWith('/chat/completions')) {
      const msgs = JSON.parse(body || '{}').messages || []
      const q = msgs.filter(m => m.role === 'user').at(-1)?.content ?? ''
      // 从提示词里取检索块的标题：「[n] 标题 › 小节」
      const titles = [...q.matchAll(/^\[(\d+)\] (.+)$/gm)].map(m => [m[1], m[2].split(' › ')[0]])
      const c1 = titles[0] ?? ['1', '库中笔记']
      const c2 = titles[1] ?? ['2', '库中笔记']
      // ui10（打磨七波）：问题带 md演示 → 回一段覆盖全部渲染形态的 Markdown（含双链/外链/危险链接）
      const answer = q.includes('md演示')
        ? `## Markdown 渲染示例\n\n这是 **加粗**、*斜体*、~~删除线~~、\`行内代码\` 与网页链接 [示例站点](https://example.com)。\n\n- 第一点\n- 第二点\n\n> 引用一句：先链接，后成形\n\n| 功能 | 状态 |\n|---|---|\n| 表格 | 可用 |\n\n\`\`\`ts\nconst answer = 42\n\`\`\`\n\n相关笔记见 [[三分钟体验指南#第 1 分钟：双链与反链|跳到第 1 分钟]]；这篇还没有：[[间歇日记]]。\n\n危险链接 [坏孩子](javascript:alert(1)) 不应成为链接。`
        : `根据库中笔记：《${c1[1]}》讨论了这个问题，核心是每篇笔记只主张一件事、用自己的话改写后接入已有脉络 [1]。` +
          `相关做法在《${c2[1]}》里也有呼应：先做最小加工，再按需加深 [2]。建议从「三分钟体验指南」开始动手试一遍。`
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      let i = 0
      const chunkLen = 12
      const timer = setInterval(() => {
        if (i >= answer.length) {
          clearInterval(timer)
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }
        const piece = answer.slice(i, i + chunkLen)
        i += chunkLen
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`)
      }, 15)
      // 连接断开时停表：挂在 res 上（req 的 close 在收到完请求体后就会触发，Node ≥15）
      res.on('close', () => clearInterval(timer))
      return
    }
    res.writeHead(404).end('nope')
  })
})

server.listen(PORT, '127.0.0.1', () => console.log(`mock-ai listening ${PORT}`))
