// 场景三十（波 C 图片语义，负责人裁定「内联不要了，全部本地目录引用」+ 条 13）：
// ①图片工具条四动作补全断言：定位当前位置（nova:reveal-path 事件）+ 在系统中显示（opener 命令触发，不真开）
// ②修改路径：内联输入改指向 → fs 断言引用更新、旧文件不动、零拷贝
// ③图片存储目录设置行：自定义目录落盘持久化
// ④外部链接缺省 = 应用内浏览器标签（阶段 1 裁定缺省 browser，决策日志 dest=browser）
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, writeAiJson, sleep } from './helpers'

const PORT = 9430
const AI_PORT = 18630
const IMG = '预置图.png'
const openNote = (path: string) => `document.querySelector('[data-row][data-path="${path}"] [role="treeitem"]').click()`
const invoke = (page: import('@playwright/test').Page, expr: string) => page.evaluate(`window.__TAURI_INTERNALS__.invoke(...(${expr}))`)
/** 1×1 PNG（真实魔数，协议通道可渲染） */
const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

test('s30 图片菜单四项 + image_dir 持久化 + 外链缺省浏览器标签', async ({}, testInfo) => {
  test.setTimeout(420_000)
  const { home, userdata, dir } = stage('s30')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.mkdirSync(`${VAULT}/attachments`, { recursive: true })
  fs.writeFileSync(`${VAULT}/attachments/${IMG}`, PNG_1PX)
  fs.writeFileSync(`${VAULT}/pages/图.md`, `# 图\n\n![](attachments/${IMG})\n`)
  fs.writeFileSync(`${VAULT}/pages/链.md`, `# 链\n\n[官网](https://example.com/s30-docs)\n`)
  writeHomeConfig(home, VAULT)
  writeAiJson(home, { base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false })
  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('[data-row][data-path="pages/图.md"]')`, 60000, 500)
    await dismissConsent(page)

    // ---- ① 打开图片工具条（点击正文图片）----
    await page.evaluate(openNote('pages/图.md'))
    await until(page, `!!document.querySelector('.ProseMirror img')`, 15000, 300)
    await page.evaluate(`document.querySelector('.ProseMirror img').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))`)
    const bar = await until(page, `!!document.querySelector('[aria-label="图片工具"]')`, 10000, 300)
    expect(bar, '图片工具条弹出').toBeTruthy()

    // ---- ② 定位当前位置：nova:reveal-path 事件带引用路径（文件树定位通道）----
    await page.evaluate(`(() => {
      window.__revealEvents = []
      const orig = window.dispatchEvent.bind(window)
      window.dispatchEvent = ev => {
        if (ev instanceof CustomEvent && ev.type === 'nova:reveal-path') window.__revealEvents.push(ev.detail)
        return orig(ev)
      }
    })()`)
    await page.evaluate(`[...document.querySelectorAll('[aria-label="图片工具"] button')].find(b => (b.textContent ?? '').trim() === '定位当前位置')?.click()`)
    const revealed = await until(page, `(window.__revealEvents ?? []).length ? JSON.stringify(window.__revealEvents[0]) : null`, 8000, 200)
    expect(JSON.parse(String(revealed)).path, '定位当前位置 → reveal 事件带引用路径').toBe(`attachments/${IMG}`)

    // ---- ②.5 外部链接缺省 = 应用内浏览器标签（阶段 1 裁定缺省 browser）：决策日志断言只看日志，
    //     Tauri QA exe 无 plugin:browser 面，点击后的 openWebTab 落空是阶段 1 已知壳间差异 ----
    await page.evaluate(`(() => {
      window.__novaOpenLinkLogs = []
      const orig = console.info.bind(console)
      console.info = (...args) => {
        const line = args.join(' ')
        if (line.includes('[openLink]')) window.__novaOpenLinkLogs.push(line)
        orig(...args)
      }
    })()`)
    await page.evaluate(openNote('pages/链.md'))
    await until(page, `!!document.querySelector('.ProseMirror a')`, 15000, 300)
    await page.evaluate(`document.querySelector('.ProseMirror a').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))`)
    const log = await until(page, `(window.__novaOpenLinkLogs ?? []).length ? window.__novaOpenLinkLogs.at(-1) : null`, 10000, 300)
    expect(String(log), '外链缺省目的地 = 应用内浏览器标签（browser）').toContain('"dest":"browser"')
    // 回到图.md 再走 ③④⑤（链接点击后 ProseMirror 已是链.md，无图片）
    await page.evaluate(openNote('pages/图.md'))
    await until(page, `!!document.querySelector('.ProseMirror img')`, 15000, 300)

    // ---- ③ 在系统中显示：opener 命令触发（拦截 invoke，不真开资源管理器）----
    await page.evaluate(`document.querySelector('.ProseMirror img').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))`)
    await until(page, `!!document.querySelector('[aria-label="图片工具"]')`, 10000, 300)
    await page.evaluate(`(() => {
      const internals = window.__TAURI_INTERNALS__
      const raw = internals.invoke.bind(internals)
      window.__sysCalls = []
      internals.invoke = (cmd, args, ...rest) => {
        if (String(cmd).includes('reveal_item_in_dir')) window.__sysCalls.push({ cmd: String(cmd), args })
        return raw(cmd, args, ...rest)
      }
    })()`)
    await page.evaluate(`[...document.querySelectorAll('[aria-label="图片工具"] button')].find(b => (b.textContent ?? '').trim() === '在系统中显示')?.click()`)
    const sys = await until(page, `(window.__sysCalls ?? []).length ? JSON.stringify(window.__sysCalls[0]) : null`, 8000, 200)
    expect(String(sys), '在系统中显示 → opener reveal 命令触发').toContain('reveal_item_in_dir')

    // ---- ④ 修改路径：内联输入改指向 → fs 断言（旧文件不动、零拷贝）----
    const filesBefore = fs.readdirSync(`${VAULT}/attachments`).length
    await page.evaluate(`document.querySelector('.ProseMirror img').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))`)
    await until(page, `!!document.querySelector('[aria-label="图片工具"]')`, 10000, 300)
    await page.evaluate(`[...document.querySelectorAll('[aria-label="图片工具"] button')].find(b => (b.textContent ?? '').trim() === '修改路径')?.click()`)
    const input = await until(page, `!!document.querySelector('[aria-label="修改图片引用路径"]')`, 8000, 200)
    expect(input, '修改路径内联输入出现').toBeTruthy()
    await page.evaluate(`(() => {
      const input = document.querySelector('[aria-label="修改图片引用路径"]')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, 'attachments/改指向.png')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })()`)
    await sleep(600)
    const md = fs.readFileSync(`${VAULT}/pages/图.md`, 'utf8')
    expect(md.includes('attachments/改指向.png'), '引用已改指向新路径').toBeTruthy()
    expect(fs.existsSync(`${VAULT}/attachments/${IMG}`), '旧文件原样保留').toBeTruthy()
    expect(fs.readdirSync(`${VAULT}/attachments`).length, '零拷贝：附件目录零新增').toBe(filesBefore)

    // ---- ⑤ 图片存储目录设置行：自定义目录落盘 ----
    await page.evaluate(`document.querySelector('[aria-label="设置（Ctrl+,）"]').click()`)
    await until(page, `!!document.querySelector('[aria-label="设置分组"]')`, 15000, 300)
    await page.evaluate(`[...document.querySelectorAll('[aria-label="设置分组"] button')].find(b => (b.textContent ?? '').trim() === '文件与链接')?.click()`)
    await until(page, `document.body.innerText.includes('图片存储目录')`, 15000, 300)
    await page.evaluate(`(() => {
      const row = [...document.querySelectorAll('div')].find(d => d.children.length === 0 && d.textContent === '图片存储目录')
      const input = row ? row.closest('div[class]')?.parentElement?.querySelector('input') : null
      const target = input ?? [...document.querySelectorAll('[role="dialog"] input')].find(i => (i.getAttribute('aria-labelledby') ?? '').includes('imgdir'))
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(target, 'images')
      target.dispatchEvent(new Event('input', { bubbles: true }))
      target.dispatchEvent(new Event('change', { bubbles: true }))
      target.dispatchEvent(new FocusEvent('blur', { bubbles: true }))
    })()`)
    await sleep(1000)
    const saved = JSON.parse(fs.readFileSync(`${home}/settings.json`, 'utf8'))
    expect(saved.image_dir, 'image_dir 自定义目录落盘').toBe('images')
    await page.evaluate(`document.querySelector('[aria-label="设置分组"]')?.closest('[role="dialog"]')?.querySelector('[aria-label="关闭"]')?.click()`)
    await sleep(500)

  } finally {
    await stopAll(app)
  }
})
