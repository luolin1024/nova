// 运行：node --test src/lib/blockDnd.test.ts
// T-88 跨文档块拖动：块切分 / 拼接往返 / 追加落点 / 拖拽负载编解码
import test from 'node:test'
import assert from 'node:assert/strict'
import { appendBlock, decodeBlockDrag, encodeBlockDrag, joinBlocks, splitTopBlocks, endsWithOpenFence } from './blockDnd.ts'

test('splitTopBlocks 按空行切开顶层块', () => {
  assert.deepEqual(splitTopBlocks('# 标题\n\n正文一段。\n\n第二段。\n'), ['# 标题', '正文一段。', '第二段。'])
})

test('splitTopBlocks 围栏内空行不分界', () => {
  const src = '```py\na = 1\n\nb = 2\n```\n\n后面\n'
  assert.deepEqual(splitTopBlocks(src), ['```py\na = 1\n\nb = 2\n```', '后面'])
})

test('splitTopBlocks 列表缩进续行跨空行归入本块', () => {
  const src = '- 第一项\n\n  续段说明\n\n- 第二项\n\n普通段落\n'
  assert.deepEqual(splitTopBlocks(src), ['- 第一项\n\n  续段说明', '- 第二项', '普通段落'])
})

test('splitTopBlocks 空文档与纯空白得到空清单', () => {
  assert.deepEqual(splitTopBlocks(''), [])
  assert.deepEqual(splitTopBlocks('\n\n  \n'), [])
})

test('切分-拼接往返：Crepe 规范形文档原样还原', () => {
  const src = '# 标题\n\n段落。\n\n```js\nconst a = 1\n```\n\n- 甲\n- 乙\n'
  assert.equal(joinBlocks(splitTopBlocks(src)), src)
})

test('切分-拼接幂等：怪形文档归一一次后稳定', () => {
  const src = '甲\n\n\n\n乙\n'
  const once = joinBlocks(splitTopBlocks(src))
  assert.equal(joinBlocks(splitTopBlocks(once)), once)
  assert.equal(once, '甲\n\n乙\n')
})

test('appendBlock 到空文档只有块本身', () => {
  assert.equal(appendBlock('', '# 新块\n'), '# 新块\n')
})

test('appendBlock 单空行相接并规整尾部空行', () => {
  assert.equal(appendBlock('已有内容\n\n\n', '新块'), '已有内容\n\n新块\n')
  assert.equal(appendBlock('已有内容', '新块'), '已有内容\n\n新块\n')
})

test('appendBlock 目标尾部未闭合围栏先补收栏，块不被吞进代码块', () => {
  assert.equal(appendBlock('```js\nconst a = 1', '正文块'), '```js\nconst a = 1\n```\n\n正文块\n')
})

test('appendBlock 空块原样返回目标', () => {
  assert.equal(appendBlock('目标\n', '  \n'), '目标\n')
})

test('endsWithOpenFence 只认未收栏的尾部围栏', () => {
  assert.equal(endsWithOpenFence('```js\nx\n```\n\n正文'), false)
  assert.equal(endsWithOpenFence('```js\nx'), true)
  assert.equal(endsWithOpenFence('~~~\nx'), true)
  assert.equal(endsWithOpenFence('正文'), false)
})

test('拖拽负载编解码往返等值', () => {
  const p = { path: 'pages/目标.md', md: '# 块\n\n正文' }
  assert.deepEqual(decodeBlockDrag(encodeBlockDrag(p)), p)
})

test('decodeBlockDrag 拒收垃圾与形状不符', () => {
  assert.equal(decodeBlockDrag(null), null)
  assert.equal(decodeBlockDrag(''), null)
  assert.equal(decodeBlockDrag('不是json'), null)
  assert.equal(decodeBlockDrag('[]'), null)
  assert.equal(decodeBlockDrag('{"md":"块"}'), null, '缺 path')
  assert.equal(decodeBlockDrag('{"path":"a.md"}'), null, '缺 md')
  assert.equal(decodeBlockDrag('{"path":"a.md","md":"  "}'), null, '空白块')
})
