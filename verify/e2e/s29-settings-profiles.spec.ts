// 场景二十九（设置中心批 2026-12-09，多模型档案制 / 条 14+15；验收顺延 s29）：
// ①AI 模型对接：档案列表（默认档案在位）→ 新建档案（思考深度/上下文上限）→ 设默认 → 保存 fs 直读
// ②对话内快速切换器：模型下拉 + 思考深度下拉 = 会话级覆盖，切换后 settings.json 零变化（不写回设置）；
// ③Key alias 分存：E2E 不触真实钥匙串（钥匙串是用户级凭据，不随 NOVA_HOME 隔离，沿 research Key
//   同一纪律）——按档案分存/三态/删档清 Key 的纯逻辑由 Rust 单测锁（ai::tests::saving_config_keeps_
//   the_saved_key_unless_told_otherwise / test_target_resolves_*）；这里只断设置文件里永无 Key 字段。
// 假模型端点沿 1863x 纪律：startMockAI 回环假服务，档案指向它只为 configured=true 出切换器，不发真网请求。
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, sleep, attachOnFailure, startMockAI, openDock } from './helpers'

const PORT = 9429
const AI_PORT = 18635

const MOCK_URL = `http://127.0.0.1:${AI_PORT}/v1`

test('s29 多模型档案制：新建/设默认/持久化 + 对话内切换器会话级覆盖 + 设置文件零 Key', async ({}, testInfo) => {
  test.setTimeout(300_000)
  const { home, userdata, dir } = stage('s29')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/档案笔记.md`, '# 档案笔记\n\n正文。\n')
  await startMockAI(AI_PORT)
  // 种两个档案：mock（默认，思考深度 mid、ctx 500）+ mock2；回环假端点 = usable 免 Key
  writeHomeConfig(home, VAULT, {
    ai_profiles: [
      { id: 'mock', name: 'Mock主档', base_url: MOCK_URL, chat_model: 'mock-chat', embed_model: '', api_protocol: 'openai', thinking: 'mid', ctx_limit: 500 },
      { id: 'mock2', name: 'Mock备档', base_url: MOCK_URL, chat_model: 'mock-chat', embed_model: '', api_protocol: 'openai', thinking: 'off', ctx_limit: 0 },
    ],
    active_profile_id: 'mock',
  })
  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)

    // ---- ①设置 → AI → 模型对接：档案列表两条、默认徽标在 mock 上 ----
    await page.evaluate(`document.querySelector('[aria-label="设置（Ctrl+,）"]').click()`)
    await until(page, `!!document.querySelector('[aria-label="设置分组"]')`, 15000, 300)
    await page.evaluate(`[...document.querySelectorAll('[aria-label="设置分组"] button')].find(b => (b.textContent ?? '').trim() === 'AI')?.click()`)
    await until(page, `!!document.querySelector('[role="tab"][aria-selected="true"]')`, 8000, 300)
    const rows = await until(page, `document.querySelectorAll('[aria-label="模型档案"] [role="radio"]').length`, 8000, 300)
    expect(rows, '档案列表两条（mock + mock2）').toBe(2)
    const defaultMarked = await page.evaluate(`[...document.querySelectorAll('[aria-label="模型档案"] [role="radio"]')].find(b => b.textContent?.includes('Mock主档'))?.textContent?.includes('默认')`)
    expect(defaultMarked, '默认徽标落在 Mock主档').toBeTruthy()

    // ---- 新建档案：思考深度=高、ctx_limit=25000 ----
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '＋ 新建档案')?.click()`)
    await until(page, `[...document.querySelectorAll('input')].some(i => i.id.endsWith('-ai-name') && i.value.startsWith('模型 3'))`, 8000, 300)
    const renamed = await page.evaluate(`(() => { const el = document.querySelector('input[id$="-ai-name"]'); const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set; set.call(el, '写作档'); el.dispatchEvent(new Event('input', { bubbles: true })); return el.value })()`)
    expect(renamed, '新档案命名「写作档」').toBe('写作档')
    await page.evaluate(`(() => { const el = document.querySelector('select[id$="-ai-thinking"]'); const set = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set; set.call(el, 'high'); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    await page.evaluate(`(() => { const el = document.querySelector('input[id$="-ai-ctx"]'); const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set; set.call(el, '25000'); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    await page.evaluate(`(() => { const el = document.querySelector('input[id$="-ai-url"]'); const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set; set.call(el, ${JSON.stringify(MOCK_URL)}); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    await page.evaluate(`(() => { const el = document.querySelector('input[id$="-ai-chat"]'); const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set; set.call(el, 'mock-chat'); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    await sleep(300)
    const thinkingVal = await page.evaluate(`document.querySelector('select[id$="-ai-thinking"]').value`)
    expect(thinkingVal, '思考深度下拉已选「高」').toBe('high')

    // ---- 设默认（新档案行上的「设默认」）→ 保存 → fs 直读 ----
    // 设默认（写作档行上的「设默认」，不能点成 mock2 的）
    await page.evaluate(`(() => { const row = [...document.querySelectorAll('[aria-label="模型档案"] > div')].find(d => d.textContent?.includes('写作档')); [...(row?.querySelectorAll('button') ?? [])].find(b => (b.textContent ?? '').trim() === '设默认')?.click() })()`)
    await sleep(200)
    await page.evaluate(`[...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent ?? '').trim() === '保存')?.click()`)
    let persisted: { active_profile_id: string; ai_profiles: { id: string; name: string; thinking: string; ctx_limit: number }[] } | null = null
    for (let t = 0; t < 15000 && !persisted; t += 400) {
      await sleep(400)
      try {
        persisted = JSON.parse(fs.readFileSync(`${home}/settings.json`, 'utf8'))
      } catch {}
    }
    expect(persisted?.active_profile_id, 'fs 直读：新档案已是 active（设默认落盘）').not.toBe('mock')
    const savedNew = persisted?.ai_profiles.find(p => p.name === '写作档')
    expect(savedNew, 'fs 直读：写作档在档案清单里').toBeTruthy()
    expect(savedNew?.thinking, 'fs 直读：思考深度=high 落盘').toBe('high')
    expect(savedNew?.ctx_limit, 'fs 直读：上下文上限=25000 落盘').toBe(25000)
    expect(JSON.stringify(persisted)).not.toContain('api_key', '红线：设置文件零 Key 字段')

    // ---- 重启保持：关实例 → 同 home 重开 → 档案清单与默认/思考深度回显 ----
    await page.evaluate(`document.querySelector('[aria-label="设置分组"]')?.closest('[role="dialog"]')?.querySelector('[aria-label="关闭"]')?.click()`)
    await stopAll()
    const appB = await launchApp(9431, home, userdata)
    const pageB = appB.page
    try {
      await until(pageB, `!!document.querySelector('.ProseMirror')`, 60000, 500)
      await dismissConsent(pageB)
      await pageB.evaluate(`document.querySelector('[aria-label="设置（Ctrl+,）"]').click()`)
      await until(pageB, `!!document.querySelector('[aria-label="设置分组"]')`, 15000, 300)
      await pageB.evaluate(`[...document.querySelectorAll('[aria-label="设置分组"] button')].find(b => (b.textContent ?? '').trim() === 'AI')?.click()`)
      const rowsB = await until(pageB, `document.querySelectorAll('[aria-label="模型档案"] [role="radio"]').length`, 8000, 300)
      expect(rowsB, '重启后档案清单仍三条').toBe(3)
      const stillDefault = await pageB.evaluate(`[...document.querySelectorAll('[aria-label="模型档案"] [role="radio"]')].find(b => b.textContent?.includes('写作档'))?.textContent?.includes('默认')`)
      expect(stillDefault, '重启后默认仍是写作档').toBeTruthy()
      // 选中写作档 → 思考深度下拉回显 high
      await pageB.evaluate(`[...document.querySelectorAll('[aria-label="模型档案"] [role="radio"]')].find(b => b.textContent?.includes('写作档'))?.click()`)
      const thinkingB = await until(pageB, `document.querySelector('select[id$="-ai-thinking"]')?.value`, 8000, 300)
      expect(thinkingB, '重启后思考深度回显 high（持久化）').toBe('high')
      await pageB.evaluate(`document.querySelector('[aria-label="设置分组"]')?.closest('[role="dialog"]')?.querySelector('[aria-label="关闭"]')?.click()`)
      await sleep(500)

      // ---- ②对话内快速切换器：坞头部模型/思考深度下拉 = 会话级覆盖，不写回设置 ----
      const before = fs.readFileSync(`${home}/settings.json`, 'utf8')
      await openDock(pageB)
      const modelSel = await until(pageB, `!!document.querySelector('[aria-label="对话模型"]')`, 10000, 300)
      expect(modelSel, '坞头部模型下拉在位（configured + 档案清单非空）').toBeTruthy()
      // 当前值 = 活跃档案（写作档）；切到 Mock主档
      const cur = await pageB.evaluate(`document.querySelector('[aria-label="对话模型"]').value`)
      expect(cur, '模型下拉缺省跟随活跃档案（写作档 id）').toBe(persisted?.active_profile_id)
      await pageB.evaluate(`(() => { const el = document.querySelector('[aria-label="对话模型"]'); const set = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set; set.call(el, 'mock'); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })) })()`)
      await pageB.evaluate(`(() => { const el = document.querySelector('[aria-label="思考深度"]'); const set = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set; set.call(el, 'high'); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })) })()`)
      await sleep(1200)
      const switched = await pageB.evaluate(`(() => ({ model: document.querySelector('[aria-label="对话模型"]').value, thinking: document.querySelector('[aria-label="思考深度"]').value }))()`)
      expect(switched.model, '切换器已切到 Mock主档（会话级）').toBe('mock')
      expect(switched.thinking, '思考深度已会话级覆盖为 high').toBe('high')
      const after = fs.readFileSync(`${home}/settings.json`, 'utf8')
      expect(after, 'fs 直读：切换器动作后 settings.json 零变化（不写回设置）').toBe(before)
      // 会话级覆盖在会话句柄上存活：切走再切回坞，选择仍在
      await pageB.evaluate(`document.querySelector('[aria-label="全局搜索（Ctrl+K）"]')?.click()`)
      await pageB.keyboard.press('Escape')
      await sleep(400)
      const kept = await pageB.evaluate(`(() => ({ model: document.querySelector('[aria-label="对话模型"]')?.value, thinking: document.querySelector('[aria-label="思考深度"]')?.value }))()`)
      expect(kept.model, '会话级覆盖跨表面切换保持（model=mock）').toBe('mock')
      expect(kept.thinking, '会话级覆盖跨表面切换保持（thinking=high）').toBe('high')
    } finally {
      await stopAll()
    }
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
  }
})
