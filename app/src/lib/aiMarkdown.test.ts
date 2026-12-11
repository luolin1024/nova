// 运行：node --test src/lib/aiMarkdown.test.ts
// AI 消息 Markdown 渲染的纯管线（打磨七波 3/4）：marked.lexer → sanitizeMd 白名单 AST。
// 安全口径：原始 HTML 整块丢弃、非 http/https 链接降级纯文本、全程不产生 HTML 字符串（React 渲染天然转义）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { safeHref, sanitizeMd, splitWiki, wikiLabel } from './aiMarkdown.ts'

const textOf = (inline: { t: string; text?: string }[]): string =>
  inline.map(r => (r.t === 'text' ? r.text : r.t === 'code' ? `\`${r.text}\`` : '')).join('')

test('sanitize：原始 <script>/<img onerror> 整块丢弃，不进 AST', () => {
  const ast = sanitizeMd('前文\n\n<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n后文')
  const dumped = JSON.stringify(ast)
  assert.ok(!dumped.includes('<script'), 'script 标签不存在于输出')
  assert.ok(!dumped.includes('onerror'), '内联事件属性不存在于输出')
  assert.ok(!dumped.includes('html'), '不产生 html 类型节点')
  assert.ok(ast.some(b => b.t === 'p' && textOf(b.children).includes('前文')), '合法文本保留')
})

test('sanitize：javascript: 链接降级为纯文本，http/https 保留为可点链接', () => {
  const ast = sanitizeMd('[坏](javascript:alert(1)) [好](https://example.com/a?b=1)')
  const p = ast.find(b => b.t === 'p')! as { t: 'p'; children: { t: string; url?: string }[] }
  assert.ok(!p.children.some(r => r.t === 'link' && r.url?.startsWith('javascript:')), '危险方案不保留')
  assert.ok(p.children.some(r => r.t === 'link' && r.url === 'https://example.com/a?b=1'), 'https 链接保留')
  const urls = sanitizeMd('[x](ftp://f) [y](data:text/html,x)').flatMap(b => (b.t === 'p' ? b.children : []))
  assert.ok(urls.every(r => r.t !== 'link'), 'ftp/data 一律降级')
})

test('sanitize：图片不外发加载，保留 alt 文本；行内码/代码块内容原样保留（React 转义兜底）', () => {
  const ast = sanitizeMd('![截图](https://evil.com/x.png) 行内 `<script>`')
  const p = ast.find(b => b.t === 'p')! as { t: 'p'; children: { t: string; text?: string }[] }
  assert.ok(p.children.some(r => r.t === 'text' && r.text!.includes('截图')), '图片降级为 alt 文本')
  assert.ok(!JSON.stringify(ast).includes('evil.com'), '图片地址不保留')
  assert.ok(p.children.some(r => r.t === 'code' && r.text === '<script>'), '行内码文本原样（渲染层转义）')
})

test('双链转 pill run：目标 / #段落锚 / 别名各就各位，不成对的 [[ 不误伤', () => {
  const runs = splitWiki('见 [[双链入门]]、[[图谱#局部图|局部]] 与 [[笔记#第二节]]，未闭合 [[abc 是正文')
  assert.deepEqual(
    runs.filter(r => r.t === 'wiki'),
    [
      { t: 'wiki', target: '双链入门', anchor: null, alias: null },
      { t: 'wiki', target: '图谱', anchor: '局部图', alias: '局部' },
      { t: 'wiki', target: '笔记', anchor: '第二节', alias: null },
    ],
  )
  const plain = runs.find(r => r.t === 'text' && r.text.includes('[[abc'))
  assert.ok(plain, '不成对 [[ 保持纯文本')
})

test('段落锚：wiki run 的 anchor 拆出，wikiLabel 别名优先', () => {
  const ast = sanitizeMd('跳到 [[用法#进阶]]')
  const p = ast.find(b => b.t === 'p')! as { t: 'p'; children: { t: string; target?: string; anchor?: string | null }[] }
  const wiki = p.children.find(r => r.t === 'wiki')! as { target: string; anchor: string | null }
  assert.equal(wiki.target, '用法')
  assert.equal(wiki.anchor, '进阶')
  assert.equal(wikiLabel({ target: 'A', anchor: 'B', alias: null }), 'A#B')
  assert.equal(wikiLabel({ target: 'A', anchor: 'B', alias: '别名' }), '别名')
})

test('代码块：语言标签与代码文本进入 AST（供渲染层复制按钮用）', () => {
  const ast = sanitizeMd('```ts\nconst a = 1\n```')
  const code = ast.find(b => b.t === 'code')! as { t: 'code'; lang: string | null; text: string }
  assert.equal(code.lang, 'ts')
  assert.equal(code.text, 'const a = 1')
  const bare = sanitizeMd('```\nplain\n```').find(b => b.t === 'code') as { lang: string | null }
  assert.equal(bare.lang, null)
})

test('结构齐全：标题/粗斜体/列表/表格/引用/分隔线各成对应块', () => {
  const ast = sanitizeMd('## 小节\n\n**粗** *斜* ~~删~~\n\n- 甲\n- 乙\n\n1. 一\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n> 引用一句\n\n---')
  assert.deepEqual(ast.map(b => b.t), ['h', 'p', 'list', 'list', 'table', 'quote', 'hr'])
  const h = ast[0] as { level: number }
  assert.equal(h.level, 2)
  const table = ast.find(b => b.t === 'table') as { head: unknown[][]; rows: unknown[][][] }
  assert.equal(table.head.length, 2)
  assert.equal(table.rows.length, 1)
})

test('任务列表勾选态保留；safeHref 拒绝空白与相对地址', () => {
  const ast = sanitizeMd('- [x] 已办\n- [ ] 待办')
  const list = ast.find(b => b.t === 'list')! as { items: { task: boolean | null }[] }
  assert.deepEqual(list.items.map(i => i.task), [true, false])
  assert.equal(safeHref('https://a.b'), 'https://a.b')
  assert.equal(safeHref('javascript:x'), null)
  assert.equal(safeHref(' /rel'), null)
})

test('缓存：同输入复用同一 AST（MemCrashDiag ⑤ 流式 O(n²) 修复），超上限逐出最早的条目', () => {
  const md = '# 缓存命中\n\n正文一段。'
  const first = sanitizeMd(md)
  assert.strictEqual(sanitizeMd(md), first, '命中缓存：同输入返回同一 AST，未重解析')
  for (let i = 0; i < 300; i++) sanitizeMd(`内容 ${i}`)
  assert.notStrictEqual(sanitizeMd(md), first, '超 256 条上限后旧条目被逐出，重算新 AST（缓存有界）')
  assert.strictEqual(sanitizeMd(md), sanitizeMd(md))
})
