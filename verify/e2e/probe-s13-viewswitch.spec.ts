// 归因探针（T-81，2026-12-12 归因批）：s13 前半流程 + 全程状态记录——
// 每 500ms 记 {t, mode-pressed, tabs, activeId, hasLearningView}；console/pageerror 全收；
// 生成学习计划点击前后各一张截图。目的：定位「学习标签 → 知识库空态」的自发切换挂点。
// 只排障，不作验收；复跑验证用正式 s13 spec。
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, writeAiJson, sleep, attachOnFailure, shot, startMockAI, OUT } from './helpers'
import path from 'node:path'

const PORT = 9416
const AI_PORT = 18616
const BOOK = 'sample-book.pdf'


test('probe s13 视图切换挂点：学习计划生成中谁切走了视图', async ({}, testInfo) => {
  test.setTimeout(420_000)
  const { home, userdata, dir } = stage('probe-s13')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/docs`, { recursive: true })
  // 复用正式 s13 上轮落盘的真 PDF（探针自造 PDF 缺书签，pdf.js 读不出大纲——已实证）
  const srcPdf = path.join(OUT, 's13', 'vault', 'docs', BOOK)
  expect(fs.existsSync(srcPdf), `s13 stage 真 PDF 在位：${srcPdf}`).toBeTruthy()
  fs.copyFileSync(srcPdf, `${VAULT}/docs/${BOOK}`)
  writeHomeConfig(home, VAULT)
  writeAiJson(home, { base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false })

  const { server: aiSrv, log } = await startMockAI(AI_PORT, { chatAnswer: '我先问你一个问题：这一章的开头例子说明了什么？说说你的理解。' })
  const app = await launchApp(PORT, home, userdata)
  const page = app.page

  // 全量 console/pageerror/请求失败取证
  page.on('console', m => {
    const t = m.type()
    if (t === 'error' || t === 'warning') console.log(`[console.${t}] ${m.text().slice(0, 240)}`)
  })
  page.on('pageerror', e => console.log(`[pageerror] ${String(e).slice(0, 300)}`))

  try {
    const opened = await until(page, `!!document.querySelector('[aria-label="工作模式"] button[aria-label="学习"]')`, 60000, 500)
    expect(opened, '库已打开').toBeTruthy()
    await dismissConsent(page)

    // 状态采样器：500ms 一拍，记进 window.__probe
    await page.evaluate(`(() => {
      window.__probe = []
      window.__probeTimer = setInterval(() => {
        const pressed = [...document.querySelectorAll('[aria-label="工作模式"] button')].filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.getAttribute('aria-label'))
        const tabs = [...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].map(c => (c.textContent ?? '').trim())
        const active = [...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].find(c => c.getAttribute('aria-selected') === 'true')
        window.__probe.push({
          t: Date.now(),
          pressed,
          tabs,
          active: active ? (active.textContent ?? '').trim() : null,
          learning: !!document.querySelector('[aria-label="学习视图"]'),
          automation: !!document.querySelector('[aria-label="自动化视图"]'),
          boundary: document.body.innerText.includes('界面出了点问题'),
        })
      }, 500)
    })()`)

    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="学习"]').click()`)
    const view = await until(page, `!!document.querySelector('[aria-label="学习视图"]')`, 15000, 300)
    expect(view, '学习视图打开').toBeTruthy()
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '导入资料')?.click()`)
    const cand = await until(page, `document.querySelectorAll('[aria-label="导入候选"] li').length === 1 ? 'ok' : null`, 15000, 300)
    expect(cand, '候选列出示例书').toBe('ok')
    await page.evaluate(`[...document.querySelectorAll('[aria-label="导入候选"] button')].find(b => (b.textContent ?? '').trim() === '导入')?.click()`)
    const material = await until(
      page,
      `window.__TAURI_INTERNALS__.invoke('learning_list', { root: ${JSON.stringify(VAULT)} }).then(ms => ms.find(m => m.toc.length >= 1) ?? null)`,
      60000,
      500,
    )
    expect(material, 'PDF 导入').toBeTruthy()
    await page.evaluate(`[...document.querySelectorAll('[aria-label="资料列表"] button')].find(b => b.textContent.includes(${JSON.stringify(BOOK)}))?.click()`)
    const goalShown = await until(page, `!!document.querySelector('[aria-label="学习目标"]')`, 15000, 300)
    expect(goalShown, '资料面板展开').toBeTruthy()
    await page.evaluate(`(() => {
      const el = document.querySelector('[aria-label="学习目标"]')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(el, '理解增量索引的原理')
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '保存目标')?.click()`)
    await sleep(1500)
    await shot(page, 'probe-s13-before-plan')

    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '生成学习计划')?.click()`)
    console.log('[probe] 计划点击已发，开始 60s 采样')

    // 采样窗口：最长 60s，每 2s 打一拍关键状态；学习视图消失即抓现场
    for (let i = 0; i < 120; i++) {
      await sleep(500)
      const st = await page.evaluate(`(() => {
        const p = window.__probe ?? []
        const last = p[p.length - 1] ?? null
        return JSON.stringify(last)
      })()`)
      if (i % 4 === 0) console.log(`[probe ${i / 2}s] ${st}`)
      const o = JSON.parse(st ?? '{}') as { learning?: boolean; boundary?: boolean }
      if (o.learning === false) {
        console.log(`[probe] 学习视图在第 ${(i / 2).toFixed(1)}s 消失！现场状态：${st}`)
        await shot(page, 'probe-s13-after-switch')
        const recent = await page.evaluate(`JSON.stringify((window.__probe ?? []).slice(-14))`)
        console.log(`[probe] 最近采样：${recent}`)
        break
      }
      if (o.boundary) {
        console.log(`[probe] 错误边界出现：${st}`)
        await shot(page, 'probe-s13-boundary')
        break
      }
    }
    const full = await page.evaluate(`JSON.stringify(window.__probe ?? [])`)
    console.log(`[probe-full] ${full}`)
    // mock AI 收到的调用
    console.log(`[mock-calls] ${JSON.stringify(log.map(c => ({ kind: c.kind })))}`)
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
    aiSrv.close()
  }
})
