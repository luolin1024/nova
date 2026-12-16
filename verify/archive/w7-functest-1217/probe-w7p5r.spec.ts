// 一次性探针（W7-P5 周报诊断②）：直呼 project_save_summary 看原始错误 + 全程 toast 捕获
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, waitMounted, writeHomeConfig, seedAi, sleep, clickButton, startMockAI } from './helpers'

test('probe w7p5 rpc', async () => {
  test.setTimeout(240_000)
  const AI_PORT = 18644
  const { home, userdata, dir } = stage('probe-w7p5r')
  const vault = `${dir}/vault`
  fs.mkdirSync(`${vault}/projects`, { recursive: true })
  fs.writeFileSync(`${vault}/projects/索引重构.md`, ['---', 'type: project', 'status: active', 'priority: high', 'start: ', 'due: ', 'tags: []', 'repo: ', '---', '', '# 索引重构', '', '目标', '', '## 文档', '', '## 任务', '', '- [ ] 任务甲', '', '## 记录', '', '- 2026-12-17 创建项目卡', ''].join('\n'))
  writeHomeConfig(home, vault)
  seedAi(home, { base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat' })
  const { server: aiSrv } = await startMockAI(AI_PORT, { chatAnswer: '## 本周小结\n\n完成了读取链路梳理。' })
  const app = await launchApp(9481, home, userdata, { ELECTRON_RENDERER_URL: 'http://127.0.0.1:1420', NOVA_CORE_CMD: 'D:/Projects/2070/nova/app/src-tauri/target/debug/nova-core.exe' })
  const page = app.page
  try {
    await dismissConsent(page)
    await waitMounted(page)
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="项目"]')?.click()`)
    await until(page, `!!document.querySelector('[aria-label="项目视图"]')`)
    await page.evaluate(`[...document.querySelectorAll('[aria-label="项目视图"] button')].find(b => b.textContent.includes('索引重构'))?.click()`)
    await until(page, `!!document.querySelector('[aria-label="项目详情"] [aria-label="看板"]')`)
    // 捕获全程 toast（MutationObserver 记 body 文本快照变化）
    await page.evaluate(`window.__toasts = []; new MutationObserver(() => { const t = document.body.innerText.match(/[^\\n]*(失败|错误|已关联|无效|保存)[^\\n]*/g); if (t) window.__toasts.push(...t) }).observe(document.body, { childList: true, subtree: true })`)
    const rpc = await page.evaluate(`(async () => { try { return { ok: await window.__TAURI_INTERNALS__.invoke('project_save_summary', { root: ${JSON.stringify(vault)}, path: 'projects/索引重构.md', content: '## 直呼测试\\n\\n内容。' }) } } catch (e) { return { err: String(e) } } })()`)
    console.log('PROBE-RPC >>>', JSON.stringify(rpc))
    await sleep(1500)
    console.log('PROBE-TOASTS >>>', JSON.stringify(await page.evaluate(`window.__toasts`)))
    console.log('PROBE-CARD >>>', JSON.stringify(fs.readFileSync(`${vault}/projects/索引重构.md`, 'utf8')))
  } finally {
    aiSrv.close()
    await stopAll()
  }
})
