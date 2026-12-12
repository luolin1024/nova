// 运行：node --test src/lib/linkConvert.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { convertLinks, countLinks } from './linkConvert.ts'

test('wiki → md：目标链接、别名、锚点与空格编码', () => {
  assert.equal(convertLinks('看 [[卡片笔记]] 这一节', 'md'), '看 [卡片笔记](卡片笔记.md) 这一节')
  assert.equal(convertLinks('[[我的 笔记#第二节|跳转]]', 'md'), '[跳转](我的%20笔记.md#第二节)')
  assert.equal(convertLinks('[[甲|别名]]', 'md'), '[别名](甲.md)')
})

test('md → wiki：纯路径省别名，别名保留，锚点带回', () => {
  assert.equal(convertLinks('[笔记](笔记.md)', 'wiki'), '[[笔记]]')
  assert.equal(convertLinks('[别名](笔记.md)', 'wiki'), '[[笔记|别名]]')
  assert.equal(convertLinks('[跳转](我的%20笔记.md#第二节)', 'wiki'), '[[我的 笔记#第二节|跳转]]')
  assert.equal(convertLinks('[笔记#第二节](笔记.md#第二节)', 'wiki'), '[[笔记#第二节]]')
})

test('md → wiki：http、图片、非 .md、绝对路径一律不动', () => {
  const doc = '[官网](https://a.com/x.md) 与 ![](图.png) 与 [文档](readme.txt) 与 [根](/etc/a.md)'
  assert.equal(convertLinks(doc, 'wiki'), doc)
})

test('双向转换往返稳定', () => {
  for (const src of [
    '[[卡片笔记]]',
    '[[我的 笔记#第二节|跳转]]',
    '[[子目录/深层笔记|别名]]',
    '正文前后 [[甲]] 与 [[乙|丙]] 混排',
  ]) {
    assert.equal(convertLinks(convertLinks(src, 'md'), 'wiki'), src)
  }
})

test('frontmatter、围栏代码块、行内代码不参与转换', () => {
  const doc = '---\ntags:\n  - "[[源码甲]]"\n---\n\n正文 [[甲]] 与 `[[乙]]` 同行。\n\n```md\n[[丙]]\n```\n\n尾段 [[丁]]。'
  const out = convertLinks(doc, 'md')
  assert.ok(out.includes('[甲](甲.md)'), `正文已转：${out}`)
  assert.ok(out.includes('[丁](丁.md)'), `尾段已转：${out}`)
  assert.ok(out.includes('[[源码甲]]'), `frontmatter 不动：${out}`)
  assert.ok(out.includes('`[[乙]]`'), `行内代码不动：${out}`)
  assert.ok(out.includes('[[丙]]'), `围栏代码不动：${out}`)
})

test('不可表达项跳过：空目标、锚点-only、别名带 | 或 []、波浪号围栏', () => {
  const doc = '[[|别名]] 与 [[#锚点]] 与 [[ ]] 与 [a|b](c.md) 与 [含]括号](d.md)'
  assert.equal(convertLinks(doc, 'md'), doc)
  const doc2 = '正文\n\n~~~\n[[围栏]]\n~~~\n'
  assert.equal(convertLinks(doc2, 'md'), doc2)
})

test('countLinks 统计将改动的处数；无项时为 0', () => {
  assert.equal(countLinks('[[甲]] 与 [[乙|丙]] 与 [官网](https://x.com)', 'md'), 2)
  assert.equal(countLinks('[别名](笔记.md)', 'wiki'), 1)
  assert.equal(countLinks('没有链接的正文', 'wiki'), 0)
  assert.equal(countLinks('`[[甲]]` 只有行内码', 'md'), 0)
})

test('同名不同处互不影响；标题语法与标题链接不误伤', () => {
  const doc = '# [[甲]]\n\n[甲](甲.md) 两个方向各自成对转换'
  const w2m = convertLinks(doc, 'md')
  assert.ok(w2m.includes('[甲](甲.md)'))
  assert.equal(convertLinks(w2m, 'wiki'), '# [[甲]]\n\n[[甲]] 两个方向各自成对转换')
})
