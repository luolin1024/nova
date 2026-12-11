// 场景八（重启恢复）：对话一轮 + research 任务在途 → 强杀 → 重启（同 NOVA_HOME）→
// 恢复上次打开的文档 → AI 会话历史还在 → research 任务被清扫 failed(interrupted) 且「重新执行」可点。
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, writeAiJson, sleep, clickButton, typeInDock, openDock, attachOnFailure, shot, startMockAI, startSearchMock, killPid } from './helpers'

const PORT_A = 9409
const PORT_B = 9410
const AI_PORT = 18603
const SEARCH_PORT = 18653
const CHAT_ANSWER = '重启恢复检查的回答正文，重启后应当仍能在会话历史里看到这段话。'

test('强杀后重启：文档/会话历史恢复，research 清扫可重执行', async ({}, testInfo) => {
  test.setTimeout(600_000)
  const { home, userdata, userdataB, dir } = stage('s8')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/索引原理.md`, '# 索引原理\n\n增量索引只重算变化的文件。\n')
  // 目标文档最后写入且 mtime 隔秒 = 最新修改 = 启动默认打开那篇（last_doc/latestPath 双通道都指向它）
  await sleep(1300)
  fs.writeFileSync(`${VAULT}/pages/重启后应打开.md`, '# 重启后应打开\n\n强杀重启之后，打开库应当回到这篇文档。\n')
  writeHomeConfig(home, VAULT)
  writeAiJson(home, {
    base_url: `http://127.0.0.1:${AI_PORT}/v1`,
    chat_model: 'mock-chat',
    embed_model: 'mock-embed',
    offline: false,
    research: { provider: 'tavily', max_sub_questions: 5, max_sources: 10, tavily_base_url: `http://127.0.0.1:${SEARCH_PORT}`, brave_base_url: '' },
  })

  const { server: aiSrv, log } = await startMockAI(AI_PORT, { chatAnswer: CHAT_ANSWER })
  const { server: searchSrv } = await startSearchMock(SEARCH_PORT)
  // ---------- 实例 A：对话一轮 + research 任务在途 → 强杀 ----------
  const appA = await launchApp(PORT_A, home, userdata)
  const pageA = appA.page
  try {
    const opened = await until(pageA, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    expect(opened, '库已打开').toBeTruthy()
    await dismissConsent(pageA)
    // 启动默认打开 = 最新修改那篇；等 last_doc 落盘（重启按它恢复）
    const switchedA = await until(pageA, `document.querySelector('.ProseMirror').textContent.includes('强杀重启之后') ? 'ok' : null`, 30000, 300)
    expect(switchedA, 'A 实例默认打开目标文档').toBe('ok')
    let lastDocSet = false
    for (let t = 0; t < 15000 && !lastDocSet; t += 500) {
      try { lastDocSet = JSON.parse(fs.readFileSync(`${home}/settings.json`, 'utf8')).last_doc?.[VAULT] === 'pages/重启后应打开.md' } catch {}
      if (!lastDocSet) await sleep(500)
    }
    expect(lastDocSet, 'last_doc 已落盘（重启按它恢复）').toBeTruthy()
    // 对话一轮（落 ai_messages）
    await openDock(pageA)
    await typeInDock(pageA, '重启恢复检查：请回答一句话')
    await clickButton(pageA, '发送')
    let chatted = false
    for (let t = 0; t < 60000 && !chatted; t += 500) {
      chatted = log.some(c => c.kind === 'chat' && c.user.includes('重启恢复检查')) && (await pageA.evaluate(`(document.querySelector('aside[aria-label="AI 坞"]')?.innerText ?? '').includes('会话历史里看到这段话')`)) === true
      await sleep(500)
    }
    expect(chatted, 'A 实例对话完成且回复可见').toBeTruthy()
    // research 在途
    await pageA.evaluate(`window.__TAURI_INTERNALS__.invoke('research_set_config', { patch: { tavily_key: 'sk-e2e-smoke' } }).then(() => true)`)
    await pageA.evaluate(`window.dispatchEvent(new Event('nova:ai-config-changed')); true`)
    await typeInDock(pageA, '/knowledge-research 调研重启恢复机制')
    await clickButton(pageA, '发送')
    const inFlight = await until(pageA, `window.__TAURI_INTERNALS__.invoke('research_list', { root: ${JSON.stringify(VAULT)} }).then(r => ['pending', 'running', 'waiting_confirmation'].includes(r[0]?.state) ? 'ok' : null)`, 30000, 400)
    expect(inFlight, 'research 任务在途').toBe('ok')
  } catch (e) {
    await attachOnFailure(pageA, testInfo)
    await stopAll()
    aiSrv.close()
    searchSrv.close()
    throw e
  }
  killPid(appA.child.pid) // 强杀（不优雅关闭）
  await sleep(4000)

  // ---------- 实例 B：重启恢复 ----------
  const appB = await launchApp(PORT_B, home, userdataB)
  const pageB = appB.page
  try {
    const opened = await until(pageB, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    expect(opened, '重启后库已打开').toBeTruthy()
    await dismissConsent(pageB)
    const docRestored = await until(pageB, `document.querySelector('.ProseMirror').textContent.includes('强杀重启之后') ? 'ok' : null`, 30000, 500)
    expect(docRestored, '恢复上次打开的文档').toBe('ok')
    // AI 会话历史在：坞重启后开新对话，经「历史对话▾」下拉打开上一段会话（从 ai_messages 重建）
    await openDock(pageB)
    await until(pageB, `(() => {
      const btn = [...document.querySelectorAll('aside[aria-label="AI 坞"] button')].find(b => (b.textContent ?? '').includes('历史对话'))
      if (!btn) return null
      btn.click()
      return 'ok'
    })()`, 15000, 400)
    const convClicked = await until(pageB, `(() => {
      const row = [...document.querySelectorAll('aside[aria-label="AI 坞"] button')].find(b => (b.textContent ?? '').includes('重启恢复检查'))
      if (!row) return null
      row.click()
      return 'ok'
    })()`, 15000, 400)
    expect(String(convClicked), '历史对话里找到上一段会话').toBe('ok')
    const history = await until(pageB, `(document.querySelector('aside[aria-label="AI 坞"]')?.innerText ?? '').includes('会话历史里看到这段话') ? 'ok' : null`, 30000, 500)
    expect(history, '重启后 AI 会话历史可见').toBe('ok')
    await shot(pageB, 's8-restart-history')
    // research 清扫 failed(interrupted) + 重新执行入口
    const swept = await until(pageB, `window.__TAURI_INTERNALS__.invoke('research_list', { root: ${JSON.stringify(VAULT)} }).then(r => r[0]?.state === 'failed' && r[0]?.interrupted === true ? 'ok' : null)`, 30000, 400)
    expect(swept, '在途任务被清扫为 failed(interrupted)').toBe('ok')
    const btn = await until(pageB, `(() => {
      const b = [...document.querySelectorAll('aside button')].find(b => (b.textContent ?? '').trim() === '重新执行')
      return b && !b.disabled ? 'clickable' : null
    })()`, 15000, 300)
    expect(btn, '重新执行入口可点').toBe('clickable')
    await clickButton(pageB, '重新执行')
    const reran = await until(pageB, `window.__TAURI_INTERNALS__.invoke('research_list', { root: ${JSON.stringify(VAULT)} }).then(r => ['pending', 'running', 'waiting_confirmation'].includes(r[0]?.state) ? 'ok' : null)`, 30000, 400)
    expect(reran, '重新执行拉起任务').toBe('ok')
    const t = JSON.parse((await pageB.evaluate(`window.__TAURI_INTERNALS__.invoke('research_list', { root: ${JSON.stringify(VAULT)} }).then(r => JSON.stringify(r[0]))`)) ?? 'null')
    if (t?.id) await pageB.evaluate(`window.__TAURI_INTERNALS__.invoke('research_cancel', { root: ${JSON.stringify(VAULT)}, id: ${JSON.stringify(t.id)} }).then(() => true)`)
    await shot(pageB, 's8-rerun')
  } catch (e) {
    await attachOnFailure(pageB, testInfo)
    throw e
  } finally {
    await stopAll()
    aiSrv.close()
    searchSrv.close()
  }
})
