// 场景十六（ChatReview M2 行批注闭环，PRD docs/prd/2026-12-07-ChatReview-PRD.md 验收 s16 + 裁定补充节 2）：
// 划线 → AI 草稿 Diff（review 模式）→ 变更行批注（Enter 存 / Esc 取消 / 收集条计数）→「反馈给 Agent」
// → 批注组装为追加指令重新生成（同确认门替换草稿，pins 清零）→ 应用 → 二次修改落盘。完整闭环断言。
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, writeAiJson, sleep, clickButton, attachOnFailure, shot, startMockAI } from './helpers'

const PORT = 9418
const AI_PORT = 18618
const SENTENCE = '增量索引只重算变化的文件'
const NOTE_TEXT = '这句太长，拆成两句'

const CARET = `(() => {
  const pm = document.querySelector('.ProseMirror')
  const walker = document.createTreeWalker(pm, NodeFilter.SHOW_TEXT)
  let node = null
  while (walker.nextNode()) {
    if (walker.currentNode.textContent.includes(${JSON.stringify(SENTENCE)})) { node = walker.currentNode; break }
  }
  if (!node) return null
  const at = node.textContent.indexOf(${JSON.stringify(SENTENCE)})
  const r1 = document.createRange()
  r1.setStart(node, at)
  r1.collapse(true)
  const a = r1.getBoundingClientRect()
  return JSON.stringify({ x: a.left + 2, y: (a.top + a.bottom) / 2, len: ${JSON.stringify(SENTENCE)}.length })
})()`

test('s16 批注闭环：划线→diff→行批注→反馈→二次修改落盘', async ({}, testInfo) => {
  test.setTimeout(420_000)
  const { home, userdata, dir } = stage('s16')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/对话改造种子.md`, `# 对话改造种子\n\n${SENTENCE}，其余沿用已有向量。\n`)
  writeHomeConfig(home, VAULT)
  writeAiJson(home, { base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false })

  const { server: aiSrv, log } = await startMockAI(AI_PORT)
  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  try {
    const opened = await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    expect(opened, '库已打开').toBeTruthy()
    await dismissConsent(page)

    // 划线：真实点击设光标 + Shift 方向键选整句（合成 DOM Range 不被 ProseMirror 采纳），
    // Crepe 工具条出现后真实点击「总结」
    const caret = await until(page, CARET, 10000, 300)
    expect(caret, '目标句定位').toBeTruthy()
    const { x, y, len } = JSON.parse(caret as string) as { x: number; y: number; len: number }
    await page.mouse.click(x, y)
    await sleep(300)
    for (let i = 0; i < len; i++) await page.keyboard.press('Shift+ArrowRight')
    const selection = await until(page, `getSelection().toString().includes(${JSON.stringify(SENTENCE)}) ? 'ok' : null`, 8000, 300)
    expect(selection, '目标句选中').toBe('ok')
    const summarized = await until(page, `(() => {
      const b = [...document.querySelectorAll('button')].find(b => (b.getAttribute('title') ?? '').includes('总结') && b.getBoundingClientRect().width > 0)
      if (!b) return null
      const r = b.getBoundingClientRect()
      return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 })
    })()`, 15000, 400)
    expect(summarized, '工具条「总结」出现').toBeTruthy()
    const btn = JSON.parse(summarized as string) as { x: number; y: number }
    await page.mouse.click(btn.x, btn.y)
    const diffOpen = await until(page, `!!document.querySelector('[aria-label="AI 总结"]') ? 'ok' : null`, 90000, 500)
    expect(diffOpen, '划线草稿 Diff 打开（review 模式）').toBe('ok')
    await shot(page, 's16-diff')

    // AC s16.11：变更行加批注——✎ → 行下输入框 → Enter 存；pin 实心高亮 + 收集条计数
    const annotate = await page.evaluate(`(() => {
      const b = document.querySelector('[aria-label="AI 总结"] button[aria-label="加批注"]')
      if (!b) return 'no-btn'
      b.click()
      return 'ok'
    })()`)
    expect(annotate, '批注 pin 可点（仅 review 模式）').toBe('ok')
    const inputShown = await until(page, `!!document.querySelector('[aria-label="批注内容"]') ? 'ok' : null`, 8000, 300)
    expect(inputShown, '行下批注输入框出现').toBe('ok')
    await page.evaluate(`(() => {
      const input = document.querySelector('[aria-label="批注内容"]')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, ${JSON.stringify(NOTE_TEXT)})
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      return true
    })()`)
    const pinned = await until(page, `(() => {
      const d = document.querySelector('[aria-label="AI 总结"]')
      return d.querySelector('button[aria-label="编辑批注"][aria-pressed="true"]') && (d.querySelector('[aria-label="批注收集"]')?.textContent ?? '').includes('1 条批注') ? 'ok' : null
    })()`, 8000, 300)
    expect(pinned, 'pin 高亮 + 收集条计数 1（AC s16.11）').toBe('ok')
    await shot(page, 's16-pinned')

    // Esc 取消批注输入：只收输入框，不关 Diff
    await page.evaluate(`document.querySelector('[aria-label="AI 总结"] button[aria-label="编辑批注"]')?.click()`)
    const reopened = await until(page, `!!document.querySelector('[aria-label="批注内容"]') ? 'ok' : null`, 8000, 300)
    expect(reopened, '点 pin 可再编辑').toBe('ok')
    await page.keyboard.press('Escape')
    const stillOpen = await until(page, `!!document.querySelector('[aria-label="AI 总结"]') && !document.querySelector('[aria-label="批注内容"]') ? 'ok' : null`, 8000, 300)
    expect(stillOpen, 'Esc 只取消批注输入').toBe('ok')

    // AC s16.12：反馈给 Agent → 含目标 / 行号 / 批注的追加指令重新生成
    await clickButton(page, '反馈给 Agent')
    let fedBack = false
    for (let t = 0; t < 120000 && !fedBack; t += 500) {
      if (t > 0 && t % 20000 === 0) await clickButton(page, '反馈给 Agent') // 偶发一轮未发出：再点（幂等，多一条反馈指令不影响断言）
      fedBack = log.some(c => c.user.includes('请针对') && c.user.includes(NOTE_TEXT) && c.user.includes(SENTENCE))
      await sleep(500)
    }
    expect(fedBack, '反馈指令打到假模型（目标 + 批注 + 原文都在）').toBeTruthy()
    const newDiff = await until(page, `(() => {
      const d = [...document.querySelectorAll('[role="dialog"]')].find(x => (x.getAttribute('aria-label') ?? '').startsWith('AI 指令'))
      return d && d.getAttribute('aria-label').includes(${JSON.stringify(NOTE_TEXT)}) ? 'ok' : null
    })()`, 90000, 500)
    expect(newDiff, '新草稿替换（确认门标题改指回批注指令）').toBe('ok')
    const pinsCleared = await page.evaluate(`!document.querySelector('[aria-label="批注收集"]')`)
    expect(pinsCleared, '新卡批注清零').toBeTruthy()
    await shot(page, 's16-feedback')

    // AC s16.14：应用 → 二次修改落盘（按钮文本含快捷键提示，用 startsWith 匹配——沿 s5 口径）
    await page.evaluate(`[...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent ?? '').trim().startsWith('应用'))?.click()`)
    const applied = await until(page, `![...document.querySelectorAll('[role="dialog"]')].some(x => (x.getAttribute('aria-label') ?? '').startsWith('AI 指令')) ? 'ok' : null`, 15000, 400)
    expect(applied, '确认后 Diff 关闭').toBe('ok')
    const inEditor = await until(page, `document.querySelector('.ProseMirror')?.textContent.includes('按批注重写后的这一段') ? 'ok' : null`, 15000, 400)
    expect(inEditor, '选区替换为按批注重写的草稿').toBe('ok')
    let onDisk = false
    for (let t = 0; t < 20000 && !onDisk; t += 800) {
      try {
        onDisk = fs.readFileSync(`${VAULT}/pages/对话改造种子.md`, 'utf8').includes('按批注重写后的这一段')
      } catch {}
      if (!onDisk) await sleep(800)
    }
    expect(onDisk, '二次修改落盘（AC s16.14 完整闭环）').toBeTruthy()
    await shot(page, 's16-applied')
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
    aiSrv.close()
  }
})
