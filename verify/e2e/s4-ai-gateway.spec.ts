// 场景四（AI 真网关）：Anthropic 协议（沿 anthropic-check.mjs 链路）。
// key 从 ANTHROPIC_AUTH_TOKEN 环境变量经本地一次性 http 端点递入页面再 invoke 写钥匙串——
// 表达式/日志/截图/报告全程零明文 key。真网关真流式对话 → [n] 引用 chip 回跳 → 划线 write 通道一轮。
import fs from 'node:fs'
import http from 'node:http'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, writeAiJson, sleep, attachOnFailure, shot, OUT } from './helpers'

const PORT = 9404
const TOKEN_HTTP = 18671

test('AI 真网关：流式回复含引用、chip 回跳、划线补全', async ({}, testInfo) => {
  test.skip(!process.env.ANTHROPIC_AUTH_TOKEN?.trim(), '缺少 ANTHROPIC_AUTH_TOKEN 环境变量（真网关场景）')
  test.setTimeout(960_000)
  const { home, userdata, dir } = stage('s4')
  // 语料与 anthropic-check 同构：一篇实体长文 + 开篇占位 + 方法论群（引用回跳需要语义检索命中）
  const VAULT = `${dir}/vault`
  const entityBody = [
    '# 2025-10-23-美的公司分析',
    '',
    '今年对美的做了一次完整的基本面研究，记录如下。',
    '',
    ...Array.from({ length: 8 }, (_, i) =>
      `第${i}节。这一节记录当时收集的资料要点与行业背景信息，包括白电市场的规模、渠道结构、原材料价格走势，以及当时的汇率环境。这些内容与估值判断关系不大，但保留了完整的档案。\n`),
    '结论：把美的列入了关注清单，等待合适的投资价格。',
  ].join('\n')
  fs.mkdirSync(`${VAULT}/20-Areas/01-投资/价值投资/投资记录`, { recursive: true })
  fs.writeFileSync(`${VAULT}/20-Areas/01-投资/价值投资/投资记录/2025-10-23-美的公司分析.md`, entityBody)
  fs.writeFileSync(`${VAULT}/0-开篇笔记.md`, '# 开篇笔记\n\n这是开篇笔记，与投资记录无关，只用来占住初始文档位。')
  for (const [rel, body] of [
    ['20-Areas/01-投资/方法论/分析方法笔记.md', '# 分析方法笔记\n\n分析方法三步：拆解、对比、归纳。'],
    ['20-Areas/01-投资/方法论/选股方法论.md', '# 选股方法论\n\n看公司的商业模式，看公司的竞争壁垒，看公司的管理层。'],
    ['20-Areas/01-投资/方法论/护城河笔记.md', '# 护城河笔记\n\n护城河来自品牌、成本与网络效应。'],
  ] as const) {
    fs.mkdirSync(`${VAULT}/${rel.replace(/\/[^/]+$/, '')}`, { recursive: true })
    fs.writeFileSync(`${VAULT}/${rel}`, body)
  }
  writeHomeConfig(home, VAULT)
  // ADR-055：base_url 原样使用（智谱 Anthropic 兼容前缀 /api/anthropic）；协议 anthropic
  writeAiJson(home, { base_url: 'https://open.bigmodel.cn/api/anthropic', chat_model: 'glm-5.3-flash', embed_model: '', api_protocol: 'anthropic', offline: false })

  // 一次性本地端点：页面 fetch 拿 token（token 不进任何 evaluate 表达式/trace/日志）
  const token = process.env.ANTHROPIC_AUTH_TOKEN ?? ''
  const tokenSrv = http.createServer((_req, res) => {
    res.writeHead(200, {
      'content-type': 'text/plain',
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET',
      'cache-control': 'no-store',
    })
    res.end(token)
  })
  await new Promise<void>(r => tokenSrv.listen(TOKEN_HTTP, '127.0.0.1', r))

  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  try {
    const opened = await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    expect(opened, '库已打开').toBeTruthy()
    await dismissConsent(page)
    // key 经 ai_set_config 进钥匙串（AiStatus 只回 key_set 布尔，零密钥）
    const keyState = await until<any>(page, `fetch('http://127.0.0.1:${TOKEN_HTTP}/t').then(r => r.text()).then(k =>
      window.__TAURI_INTERNALS__.invoke('ai_set_config', { config: { api_key: k } }).then(st => JSON.stringify({ key_set: st.key_set, api_protocol: st.api_protocol })))`, 30000, 500)
    const ks = typeof keyState === 'string' ? JSON.parse(keyState) : null
    expect(ks?.key_set, 'key 已写入钥匙串（零明文）').toBeTruthy()
    expect(ks?.api_protocol).toBe('anthropic')
    // 内置本地向量模型（约 24MB）+ 索引（引用回跳需要语义检索）
    const dl = await until<any>(page, `window.__TAURI_INTERNALS__.invoke('ai_local_model_download').then(s => JSON.stringify({ downloaded: s.downloaded }))`, 300000, 3000)
    expect(dl && JSON.parse(dl as string).downloaded, '本地向量模型就绪').toBeTruthy()
    await page.evaluate(`window.__TAURI_INTERNALS__.invoke('ai_index_authed', { root: ${JSON.stringify(VAULT)} }).catch(() => {})`)
    const retrieval = await until(page, `window.__TAURI_INTERNALS__.invoke('ai_retrieve_authed', { root: ${JSON.stringify(VAULT)}, query: '美的', k: 3 })
      .then(r => Array.isArray(r) && r.some(h => (h.path ?? '').includes('2025-10-23-美的公司分析')) ? 'ok' : null)`, 600000, 3000)
    expect(retrieval, '语义检索索引就绪').toBe('ok')

    // 真网关流式对话（Pi 通道）
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '').includes('AI 助手（Ctrl+J）'))?.click()`)
    const dock = await until(page, `!!document.querySelector('aside textarea')`, 20000, 300)
    expect(dock, 'AI 坞打开').toBeTruthy()
    const beforeLen = (await page.evaluate(`document.body.innerText.length`)) ?? 0
    await page.evaluate(`(() => {
      const ta = document.querySelector('aside textarea')
      ta.focus()
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      setter.call(ta, '我之前都对哪些公司做过投资分析')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
    await page.evaluate(`[...document.querySelectorAll('aside button')].find(b => (b.textContent ?? '').trim() === '发送')?.click()`)
    const streaming = await until(page, `document.body.innerText.includes('停止') ? 'streaming' : null`, 90000, 500)
    expect(streaming, '网关接受请求并开始流式输出').toBe('streaming')
    const finished = await until(page, `!document.body.innerText.includes('停止') ? 'done' : null`, 300000, 1000)
    expect(finished, '流式结束').toBe('done')
    const dockText = (await page.evaluate(`document.querySelector('aside[aria-label="AI 坞"]')?.innerText ?? ''`)) ?? ''
    expect(dockText.length, '回复内容落进坞').toBeGreaterThan(30)
    expect(dockText, '回复含 [n] 引用标记').toMatch(/\[\d\]/)
    expect(['模型服务返回错误', 'Key 无效', '405', 'nginx'].some(t => dockText.includes(t)), '无网关错误文案').toBeFalsy()
    await shot(page, 's4-real-gateway-chat')
    // 引用 chip 回跳：初始文档是开篇笔记，点击 chip 后编辑器切到被引笔记
    const chip = await until(page, `(() => { const b = document.querySelector('ul[aria-label="引用"] button'); b?.click(); return b ? b.textContent : null })()`, 60000, 500)
    expect(chip, '引用 chip 渲染').toBeTruthy()
    await sleep(1200)
    const jumped = await page.evaluate(`(document.querySelector('.ProseMirror')?.innerText ?? '').includes('今年对美的做了一次完整的基本面研究')`)
    expect(jumped, 'chip 点击回跳被引笔记').toBeTruthy()
    await shot(page, 's4-cite-jump')
    // 划线补全一轮（Rust write 通道 anthropic 变体）
    const write = await until<any>(page, `import('/src/lib/backend.ts').then(async m => {
      let out = ''
      let last = null
      await m.backend.aiStream(${JSON.stringify(VAULT)}, 'write', [{ role: 'user', content: '用一句话总结：Nova 是本地优先的知识库。' }], e => {
        if (e.type === 'delta') out += e.text
        else last = e
      })
      return JSON.stringify({ last: last?.type, len: out.length })
    })`, 300000, 2000)
    const wr = typeof write === 'string' ? JSON.parse(write) : null
    expect(wr?.last, '划线 write 通道 done').toBe('done')
    expect(wr?.len, '划线收到真实回复文本').toBeGreaterThan(5)
    await shot(page, 's4-write-channel')
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
    tokenSrv.close()
  }
})
