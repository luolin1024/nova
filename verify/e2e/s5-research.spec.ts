// 场景五（research 全流程）：假模型+假搜索端点（w1/w4 PROXY 形状）→ /knowledge-research 直发 →
// 拆解确认 → 检索 → 报告预览 → Diff 确认落盘 → 落盘文件含 [n] 与 [[双链]] → 双链 pill 跳转。
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, writeAiJson, sleep, clickButton, typeInDock, attachOnFailure, shot, startMockAI, startSearchMock, sha256 } from './helpers'

const PORT = 9405
const AI_PORT = 18601
const SEARCH_PORT = 18651
const QUESTION = '调研本地优先知识库的增量索引机制'

test('research 全流程：拆解→检索→报告→Diff 落盘→双链跳转', async ({}, testInfo) => {
  test.setTimeout(600_000)
  const { home, userdata, dir } = stage('s5')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/索引原理.md`, '# 索引原理\n\n增量索引只重算变化的文件。\n')
  writeHomeConfig(home, VAULT)
  writeAiJson(home, {
    base_url: `http://127.0.0.1:${AI_PORT}/v1`,
    chat_model: 'mock-chat',
    embed_model: 'mock-embed',
    offline: false,
    research: { provider: 'tavily', max_sub_questions: 5, max_sources: 10, tavily_base_url: `http://127.0.0.1:${SEARCH_PORT}`, brave_base_url: '' },
  })

  const { server: aiSrv, log } = await startMockAI(AI_PORT)
  const { server: searchSrv, queries } = await startSearchMock(SEARCH_PORT)
  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  try {
    const opened = await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    expect(opened, '库已打开').toBeTruthy()
    await dismissConsent(page)
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '').includes('AI 助手（Ctrl+J）'))?.click()`)
    await until(page, `!!document.querySelector('aside textarea')`, 20000, 300)
    // 研究开关必须在坞打开后配 Key 并广播（w4 教训：先于开坞广播会 stale）
    await page.evaluate(`window.__TAURI_INTERNALS__.invoke('research_set_config', { patch: { tavily_key: 'sk-e2e-smoke' } }).then(() => true)`)
    await page.evaluate(`window.dispatchEvent(new Event('nova:ai-config-changed')); true`)
    const swReady = await until(page, `(() => {
      const sw = [...document.querySelectorAll('aside button[role="switch"]')].find(b => b.textContent.trim() === '研究')
      return sw && !sw.className.includes('text-faint') ? 'ok' : null
    })()`, 15000, 400)
    expect(swReady, '研究开关就绪').toBe('ok')
    // /knowledge-research 直发（PRD 裁定：直发=选中生效）
    await typeInDock(page, `/knowledge-research ${QUESTION}`)
    await clickButton(page, '发送')
    // 拆解确认（子问题编辑器）
    const subs = await until(page, `!!document.querySelector('[aria-label="子问题"]')`, 120000, 800)
    expect(subs, '拆解子问题确认页出现').toBeTruthy()
    const subCount = await page.evaluate(`document.querySelectorAll('aside [aria-label^="启用子问题"]').length`)
    expect(Number(subCount)).toBeGreaterThanOrEqual(3)
    await shot(page, 's5-breakdown')
    await clickButton(page, '确认子问题，开始检索')
    // 检索（假 Tavily 端点收到查询）
    let searched = false
    for (let t = 0; t < 120000 && !searched; t += 1000) { searched = queries.length >= 1; if (!searched) await sleep(1000) }
    expect(searched, '检索打到假搜索端点').toBeTruthy()
    await shot(page, 's5-retrieval')
    // 报告预览 → Diff 确认落盘
    const gate = await until(page, `[...document.querySelectorAll('aside button')].some(b => (b.textContent ?? '').trim() === '报告预览，确认落盘') ? 'ok' : null`, 240000, 1000)
    expect(gate, '报告草稿就绪').toBe('ok')
    await clickButton(page, '报告预览，确认落盘')
    const diff = await until(page, `!!document.querySelector('[role="dialog"][aria-label^="研究报告"]')`, 15000, 300)
    expect(diff, 'DiffView 确认页打开').toBeTruthy()
    await shot(page, 's5-diff')
    await page.evaluate(`[...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent ?? '').trim().startsWith('应用'))?.click()`)
    const reportPath = `${VAULT}/pages/${QUESTION}.md`
    let saved = ''
    for (let t = 0; t < 30000 && !saved; t += 500) {
      if (fs.existsSync(reportPath)) saved = fs.readFileSync(reportPath, 'utf8')
      await sleep(500)
    }
    expect(saved, '报告落盘为笔记文件').toContain('研究结论')
    expect(saved, '落盘正文带 [n] 引用').toMatch(/\[\d\]/)
    expect(saved, '落盘正文带 [[双链]]').toContain('[[索引原理]]')
    const savedBtn = await until(page, `[...document.querySelectorAll('aside button')].some(b => (b.textContent ?? '').trim() === '打开报告笔记') ? 'ok' : null`, 30000, 500)
    expect(savedBtn, '报告卡进入已完成态').toBe('ok')
    // 双链 pill 跳转
    await page.evaluate(`(() => { const pill = [...document.querySelectorAll('.wiki-pill')].find(p => p.textContent.includes('索引原理')); pill?.click(); return !!pill })()`)
    const jumped = await until(page, `document.querySelector('.ProseMirror').textContent.includes('增量索引只重算变化的文件') ? 'ok' : null`, 15000, 300)
    expect(jumped, '双链 pill 点击跳到被链笔记').toBe('ok')
    expect(fs.existsSync(reportPath) && sha256(reportPath).length, '落盘文件哈希可核对').toBeTruthy()
    await shot(page, 's5-saved')
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
    aiSrv.close()
    searchSrv.close()
  }
})
