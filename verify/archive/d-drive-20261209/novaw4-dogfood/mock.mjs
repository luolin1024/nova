// W4 狗粮假端点：OpenAI 兼容 chat/embeddings/models + Tavily 形状搜索（安装版 release 无 CDP，配置走 UIA，端点全假）
import http from 'node:http'

const AI_PORT = 18110
const SEARCH_PORT = 18111
const ANSWER = '狗粮检查：这是一轮完整的对话回答，用于验证安装版 AI 链路。'

const ai = http.createServer((req, res) => {
  let body = ''
  req.on('data', c => (body += c))
  req.on('end', () => {
    if (req.url.endsWith('/embeddings')) {
      const n = (() => { try { return JSON.parse(body).input.length } catch { return 1 } })()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: Array.from({ length: n }, (_, i) => ({ index: i, embedding: [1, 0] })) }))
      return
    }
    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'mock-chat' }, { id: 'mock-embed' }] }))
      return
    }
    const msgs = JSON.parse(body || '{}').messages ?? []
    const user = msgs.filter(m => m.role === 'user').map(m => String(m.content ?? '')).join('\n')
    let answer = ANSWER
    if (user.includes('拆成 3 到 8 条')) answer = JSON.stringify(['示例库里讲了什么', '外部怎么看这些说法', '合成一份简报'])
    else if (user.includes('写一份研究报告')) answer = [
      '结论：双链把笔记连成网络，是本地优先知识库的核心机制 [1]。',
      '',
      '## 展开',
      '',
      '外部资料与示例库口径一致：双链与反链让知识可回溯 [1]。',
      '',
      '相关笔记见 [[AI 问答如何工作]]，其问答四步与本研究互为印证。',
    ].join('\n')
    const log = user.slice(0, 100).replace(/\s+/g, ' ')
    console.log(`[ai] ${req.url} :: ${log}`)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = obj => res.write(`data: ${JSON.stringify(obj)}\n\n`)
    let i = 0
    const timer = setInterval(() => {
      if (i >= answer.length) {
        clearInterval(timer)
        send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      send({ choices: [{ index: 0, delta: { content: answer.slice(i, i + 12) } }] })
      i += 12
    }, 10)
    res.on('close', () => clearInterval(timer))
  })
})
const search = http.createServer((req, res) => {
  let body = ''
  req.on('data', c => (body += c))
  req.on('end', () => {
    console.log(`[search] ${req.url} :: ${body.slice(0, 80)}`)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ results: [{ title: '双链笔记的外部评价', url: 'https://example.com/backlink', content: 'example.com 占位正文：双链把知识连成网络，是本地优先知识库的常见做法。' }] }))
  })
})
ai.listen(AI_PORT, '127.0.0.1', () => console.log(`mock ai on ${AI_PORT}`))
search.listen(SEARCH_PORT, '127.0.0.1', () => console.log(`mock search on ${SEARCH_PORT}`))
