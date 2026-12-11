// 场景六（skills /）：`/` 唤起补全面板 → 过滤 → 选中知识总结技能一轮（SKILL.md 正文注入 + @引用 chips）
// → 触发词轮（triggers 命中再注入）。假模型断言 system 注入形状（skills-slash-check 同构）。
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, writeAiJson, sleep, clickButton, typeInDock, openDock, attachOnFailure, shot, startMockAI } from './helpers'

const PORT = 9406
const AI_PORT = 18602

test('skills `/` 补全、选中注入与触发词', async ({}, testInfo) => {
  test.setTimeout(300_000)
  const { home, userdata, dir } = stage('s6')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/每周回顾.md`, '# 每周回顾\n\n本周把周报流程跑通了一遍。\n')
  // 库级目录发现技能：正文即模板，触发词「周报」
  fs.mkdirSync(`${VAULT}/.pi/skills/summarize-demo`, { recursive: true })
  fs.writeFileSync(
    `${VAULT}/.pi/skills/summarize-demo/SKILL.md`,
    '---\nname: Summarize Demo\ndescription: 知识总结演示技能\ntriggers:\n  - 周报\n---\n\n【SUMMARY_DEMO】问={{query}} 引用={{citations}}',
  )
  writeHomeConfig(home, VAULT)
  writeAiJson(home, { base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false })

  const { server: aiSrv, log } = await startMockAI(AI_PORT)
  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  try {
    const opened = await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    expect(opened, '库已打开').toBeTruthy()
    await dismissConsent(page)
    await openDock(page)
    // `/` 唤起补全面板，候选含目录发现技能与内置知识技能
    await typeInDock(page, '/')
    const all = await until(page, `[...document.querySelectorAll('[aria-label="技能补全"] [role="option"]')].map(b => b.textContent).join('|')`, 15000, 300)
    expect(String(all), '面板列出库级与内置技能').toContain('summarize-demo')
    expect(String(all)).toContain('knowledge-research')
    // 过滤
    await typeInDock(page, '/sum')
    const filtered = await until(page, `(() => {
      const opts = [...document.querySelectorAll('[aria-label="技能补全"] [role="option"]')]
      return opts.length > 0 && opts.every(o => o.textContent.includes('sum')) ? 'ok' : null
    })()`, 10000, 300)
    expect(filtered, '子串过滤生效').toBe('ok')
    await shot(page, 's6-slash-panel')
    // Enter 选中：剥掉 /词，chip 出现
    await page.evaluate(`document.querySelector('aside textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`)
    const picked = await until(page, `(() => {
      const chip = [...document.querySelectorAll('aside span')].some(s => s.textContent === '/Summarize Demo')
      return document.querySelector('aside textarea').value === '' && chip ? 'ok' : null
    })()`, 8000, 200)
    expect(picked, 'Enter 选中并剥前缀').toBe('ok')
    // @ 引用 chip
    await typeInDock(page, '@每周')
    await until(page, `[...document.querySelectorAll('[role="option"]')].map(b => b.textContent).join('|')`, 10000, 300)
    await page.evaluate(`[...document.querySelectorAll('[role="option"]')].find(b => b.textContent.includes('每周回顾'))?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))`)
    const chip = await until(page, `[...document.querySelectorAll('[aria-label="引用文档"] span')].some(s => s.textContent.includes('每周回顾')) ? 'ok' : null`, 8000, 200)
    expect(chip, '@引用 chip 挂上').toBe('ok')
    // 发送：SKILL.md 正文注入 + 变量替换
    await typeInDock(page, '请总结这一周的进展')
    await clickButton(page, '发送')
    let round1: { system: string; user: string } | null = null
    for (let t = 0; t < 60000 && !round1; t += 500) {
      round1 = log.find(c => c.kind === 'chat' && c.user.includes('请总结这一周的进展')) ?? null
      await sleep(500)
    }
    expect(round1, '第一轮打到假模型').toBeTruthy()
    expect(round1!.system, 'SKILL.md 正文注入').toContain('【SUMMARY_DEMO】')
    expect(round1!.system, '变量替换（query/citations）').toContain('问=请总结这一周的进展 引用=每周回顾')
    // 一轮生效即失效：第二轮零注入
    await typeInDock(page, '今天天气怎么样')
    await clickButton(page, '发送')
    let round2: { system: string; user: string } | null = null
    for (let t = 0; t < 60000 && !round2; t += 500) {
      const chats = log.filter(c => c.kind === 'chat')
      round2 = chats.length >= 2 ? chats[chats.length - 1] : null
      await sleep(500)
    }
    expect(round2 && !round2.system.includes('【SUMMARY_DEMO】'), '第二轮技能已失效').toBeTruthy()
    // 触发词轮：正文含「周报」→ 再注入
    await typeInDock(page, '帮我写一下本周周报')
    await clickButton(page, '发送')
    let round3: { system: string; user: string } | null = null
    for (let t = 0; t < 60000 && !round3; t += 500) {
      round3 = log.find(c => c.kind === 'chat' && c.user.includes('帮我写一下本周周报')) ?? null
      await sleep(500)
    }
    expect(round3, '触发词轮打到假模型').toBeTruthy()
    expect(round3!.system, '触发词命中再次注入技能').toContain('【SUMMARY_DEMO】')
    await shot(page, 's6-trigger-round')
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
    aiSrv.close()
  }
})
