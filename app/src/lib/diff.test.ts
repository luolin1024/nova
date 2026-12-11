// 运行：node --test src/lib/diff.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyPieces, diffPieces, type Piece } from './diff.ts'

const shape = (pieces: Piece[]) => pieces.map(p => (p.kind === 'same' ? `=${p.text}` : `#${p.index}[${p.before}→${p.after}]`))
const decide = (...accepted: number[]) => (i: number) => accepted.includes(i)
const all = () => true
const none = () => false

test('完全相同的文本只有一段 unchanged', () => {
  const pieces = diffPieces('第一句。第二句。', '第一句。第二句。')
  assert.deepEqual(pieces, [{ kind: 'same', text: '第一句。第二句。' }])
  assert.equal(applyPieces(pieces, all), '第一句。第二句。')
  assert.equal(applyPieces(pieces, none), '第一句。第二句。')
})

test('中间改了一句：前后保留，中间是一个可单独接受或拒绝的修改块', () => {
  const before = '索引要快。保存要稳。界面要轻。'
  const after = '索引要快。保存要可靠。界面要轻。'
  const pieces = diffPieces(before, after)
  assert.deepEqual(shape(pieces), ['=索引要快。', '#0[保存要稳。→保存要可靠。]', '=界面要轻。'])
  assert.equal(applyPieces(pieces, none), before, '全部拒绝 = 原文一字不差')
  assert.equal(applyPieces(pieces, all), after, '全部接受 = 新文一字不差')
})

test('两处独立的修改可以各选各的', () => {
  const before = '甲。乙。丙。丁。'
  const after = '甲一。乙。丙三。丁。'
  const pieces = diffPieces(before, after)
  assert.deepEqual(shape(pieces), ['#0[甲。→甲一。]', '=乙。', '#1[丙。→丙三。]', '=丁。'])
  assert.equal(applyPieces(pieces, decide(0)), '甲一。乙。丙。丁。')
  assert.equal(applyPieces(pieces, decide(1)), '甲。乙。丙三。丁。')
  assert.equal(applyPieces(pieces, decide(0, 1)), after)
})

test('纯插入与纯删除', () => {
  const ins = diffPieces('一句话。\n', '一句话。\n又一句。\n')
  assert.deepEqual(shape(ins), ['=一句话。\n', '#0[→又一句。\n]'])
  assert.equal(applyPieces(ins, decide(0)), '一句话。\n又一句。\n')
  const del = diffPieces('保留。\n删掉。\n', '保留。\n')
  assert.deepEqual(shape(del), ['=保留。\n', '#0[删掉。\n→]'])
  assert.equal(applyPieces(del, none), '保留。\n删掉。\n')
})

test('相邻的一删一增合成同一个修改块，先原文后新文', () => {
  const pieces = diffPieces('开头。\n旧的一段。\n结尾。', '开头。\n新的一段。\n还有补充。\n结尾。')
  assert.deepEqual(shape(pieces), ['=开头。\n', '#0[旧的一段。\n→新的一段。\n还有补充。\n]', '=结尾。'])
})

test('切分不丢字符：换行、空格、英文、代码都原样保留', () => {
  const text = 'Title\n\n```js\nconst a = 1;\nconsole.log(a)\n```\n\nIt is 3.5 times faster, yes.\n'
  const pieces = diffPieces(text, text + '尾注。')
  assert.equal(applyPieces(pieces, none), text)
  assert.equal(applyPieces(pieces, all), text + '尾注。')
  assert.equal(pieces[0].kind, 'same')
})

test('多段改写的常见情形：一段扩成两段', () => {
  const before = '增量索引只处理变化的文件。'
  const after = '增量索引只处理变化的文件。具体做法是比较 mtime 与大小。\n没有变化的文件不会重新分词。'
  const pieces = diffPieces(before, after)
  assert.equal(pieces.length, 2)
  assert.equal(pieces[0].kind, 'same')
  assert.equal(pieces[1].kind, 'change')
  assert.equal(applyPieces(pieces, all), after)
})

test('文本很长时不卡死：整段当作一个修改块', () => {
  const before = '旧'.repeat(6000) + '。' + '字'.repeat(6000)
  const after = '新'.repeat(6000) + '。' + '字'.repeat(6000)
  const started = Date.now()
  const pieces = diffPieces(before, after)
  assert.ok(Date.now() - started < 1500, '长文本也要很快给出结果')
  assert.equal(applyPieces(pieces, none), before)
  assert.equal(applyPieces(pieces, all), after)
})

test('空文本', () => {
  assert.deepEqual(diffPieces('', ''), [])
  assert.deepEqual(shape(diffPieces('', '新')), ['#0[→新]'])
  assert.equal(applyPieces(diffPieces('旧', ''), all), '')
})
