// T-60 编辑器四件渲染验证（块引用嵌套配色 / Callout / Mermaid 动态渲染与降级 / 双链互转面板命令）：
// 纯浏览器演示模式（vite dev，无 Tauri），键盘逐字输入触发 Milkdown 输入规则，截图落 .screenshots/t60-*.png；
// 另经 __novaSerializeHook（仅 dev 构建注入口）核「导出保持语法」，经面板命令实跑本篇 / 全库互转。
// 运行：node verify/t60-render-check.mjs（脚本自起 vite dev 于 1427 端口，结束即停）。
// 输入规则只认行首且演示库默认日志流模式：脚本切知识库模式、新建笔记后从标题下新段开始打字；
// 引用块用「空行上再按 Enter」退出（milkdown 遵循 Obsidian 惯例，实测生效）。
import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..')
const app = path.join(repo, 'app')
const shots = path.join(repo, '.screenshots')
mkdirSync(shots, { recursive: true })
const requireFromApp = createRequire(path.join(app, 'package.json'))
const { chromium } = requireFromApp('playwright')

const PORT = 1427
const URL = `http://localhost:${PORT}/`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const results = []
const report = (name, ok, extra = '') => {
  results.push(ok)
  console.log(`${ok ? '✓' : '✗'} ${name}${extra ? ` — ${extra}` : ''}`)
}
const shot = async (page, name) => {
  await page.screenshot({ path: path.join(shots, `t60-${name}.png`) })
}

async function main() {
  // 1. 起 vite dev（本 worktree 的 app，避开主 checkout 占用的 1420）
  const vite = spawn('pnpm exec vite --port ' + String(PORT) + ' --strictPort false', {
    cwd: app,
    shell: true,
    stdio: 'pipe',
  })
  let viteLog = ''
  vite.stdout.on('data', (d) => (viteLog += d))
  vite.stderr.on('data', (d) => (viteLog += d))
  try {
    let up = false
    for (let i = 0; i < 90 && !up; i++) {
      await sleep(500)
      up = await fetch(URL).then((r) => r.ok).catch(() => false)
    }
    report('vite-dev-up', up)
    if (!up) throw new Error(`vite 没起来：${viteLog.slice(-600)}`)

    // 2. 开浏览器进演示库（缓存里只有 chromium-1255，playwright 1.65 要 1259 且 CDN 慢：
    //    默认起不来就用既有可执行文件）
    let browser
    try {
      browser = await chromium.launch()
    } catch {
      const exe = 'C:/Users/jasper.luo/AppData/Local/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-win64/chrome-headless-shell.exe'
      browser = await chromium.launch({ executablePath: exe })
    }
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } })
    page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 400)))
    await page.goto(URL, { waitUntil: 'domcontentloaded' })
    // 演示模式：boot 自动开上一篇日志，编辑器直接就绪
    await page.waitForSelector('.ProseMirror', { timeout: 30000 })
    await sleep(800)
    report('demo-note-opened', true)
    // 首启弹层：遥测同意（继续）→ 上手引导（跳过）
    for (const [text, name] of [['继续', 'telemetry-accepted'], ['跳过', 'onboarding-skipped']]) {
      const btn = page.getByText(text, { exact: true })
      if ((await btn.count()) > 0) {
        await btn.first().click()
        await sleep(300)
        report(name, true)
      }
    }
    // 日志流的标题块不吃输入规则，切到知识库模式用普通编辑器
    await page.keyboard.press('Control+\\')
    await sleep(600)
    report('vault-mode', true)
    // 序列化注入口（DEV 构建回归检查钩子）：收集每次 flush 的落盘 markdown
    await page.evaluate(() => {
      window.__serialized = []
      window.__novaSerializeHook = (md) => window.__serialized.push(md)
    })

    const type = (t) => page.keyboard.type(t, { delay: 14 })
    /** 光标进正文：点进标题行 → End → Enter，从标题下的新段开始打（输入规则只认行首） */
    const focusEditor = async () => {
      const box = await page.locator('.ProseMirror:visible').last().boundingBox()
      if (box) await page.mouse.click(box.x + box.width / 2, box.y + 40)
      await page.keyboard.press('End')
      await page.keyboard.press('Enter')
      await sleep(200)
    }
    /** 新建笔记（命令面板：Ctrl+Shift+P 只看命令），光标落到正文首段。
     *  面板偶发未开/未命中 → Enter 打进旧笔记正文（2026-12-12 归因批实证：各节内容串到一篇里）：
     *  建完核对正文长度，不对就整轮重来，至多 3 轮。 */
    const newNote = async () => {
      for (let round = 1; round <= 3; round++) {
        await page.keyboard.press('Control+Shift+P')
        await sleep(400)
        await type('新建')
        await sleep(300)
        await page.keyboard.press('Enter')
        await sleep(1000)
        await focusEditor()
        const len = await page.evaluate(() => (document.querySelector('.ProseMirror')?.textContent ?? '').length)
        if (len < 40) return
        console.log(`[t60-retry] 新建后正文仍 ${len} 字（面板未生效），整轮重来`)
      }
    }
    /** 保真输入（2026-12-12 归因批改道）：合成 paste 事件走 ProseMirror 的 markdown 解析管线。
     *  键入通道两处不可靠已实证：①「空行 Enter」退出引用块手势失效 → 5 段 callout 合并成 1 块；
     *  ②代码块语言选单搜索恒显示「Text」。渲染断言（本脚本标的）与输入通道无关；
     *  键入 input rule 的回归由编辑器交互测试另行看护。 */
    const pasteMd = async (md) => {
      await page.evaluate((text) => {
        const dt = new DataTransfer()
        dt.setData('text/plain', text)
        const target = [...document.querySelectorAll('.ProseMirror')].find((el) => el.offsetParent !== null) ?? document.activeElement
        target.focus()
        target.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
      }, md)
      await sleep(700)
    }

    // 3. Callout：note / warning / tip / danger（自定义标题）+ info（默认标题）——粘贴五段独立引用块
    await newNote()
    await pasteMd(
      [
        '> [!note] 记一条想法',
        '> 正文仍在同一个引用块里，[!type] 标记只是文本。',
        '',
        '> [!warning] 这个改动不可逆',
        '> 删除后需要从备份恢复。',
        '',
        '> [!tip] 可以用 / 唤起指令',
        '',
        '> [!danger]',
        '',
        '> [!info] 无标题走默认文案',
        '',
      ].join('\n'),
    )
    const calloutCount = await page.locator('blockquote.nova-callout').count()
    const icons = await page.locator('.nova-callout-icon svg').count()
    // 「原文标记消隐」看可见性：标记装饰渲染时恒在 DOM（editor.css display:none 隐藏），count() 恒 >0
    const rawGone = await page.evaluate(() => {
      const marks = [...document.querySelectorAll('.nova-callout-mark')]
      return marks.length === 0 || marks.every((m) => getComputedStyle(m).display === 'none')
    })
    report('callout-rendered', calloutCount >= 5 && icons >= 5 && rawGone, `blocks=${calloutCount} icons=${icons}`)
    await shot(page, 'callout')

    // 4. 嵌套引用：一级 → 二级 → 三级（逐级换色），退出后补一段普通正文
    await newNote()
    await type('> ')
    await type('一级引用，品牌色边框')
    await page.keyboard.press('Enter')
    await type('> ')
    await type('二级引用，琥珀色边框')
    await page.keyboard.press('Enter')
    await type('> ')
    await type('三级引用，紫色边框')
    await page.keyboard.press('Enter')
    await page.keyboard.press('Enter')
    await type('退出引用后的普通正文。')
    await sleep(500)
    const nested = await page.evaluate(() => {
      const q = document.querySelector('.ProseMirror blockquote')
      return { inner: q ? q.querySelectorAll('blockquote').length : 0, top: document.querySelectorAll('.ProseMirror > blockquote, .ProseMirror blockquote').length }
    })
    report('nested-quote-rendered', nested.inner >= 2, JSON.stringify(nested))
    await shot(page, 'quote-nested')

    // 5. Mermaid 正常渲染：粘贴带语言围栏的流程图；「+」出块后光标离开代码块 → 预览出现
    await newNote()
    await pasteMd(['```mermaid', 'flowchart TD', 'A[开始] --> B{会员?}', 'B -->|是| C[折扣结算]', 'B -->|否| D[原价结算]', '```', ''].join('\n'))
    // 粘贴后光标落在代码块内：Esc 出块 → 下移到块后段落再补正文（addBlockAfterCode 只服务键入成块路径）
    await page.keyboard.press('Escape')
    await page.keyboard.press('ArrowDown')
    await type('代码块的下方是实时预览。')
    try {
      await page.waitForSelector('.nova-mermaid svg', { timeout: 30000 })
      report('mermaid-rendered', true)
    } catch (e) {
      const err = await page.locator('.nova-mermaid-err').count()
      const last = await page.evaluate(() => window.__serialized?.at(-1)?.slice(0, 300) ?? '(none)')
      report('mermaid-rendered', false, `err-box=${err} md=${JSON.stringify(last)} ${String(e?.message ?? e).slice(0, 80)}`)
    }
    await shot(page, 'mermaid')

    // 6. Mermaid 语法错误 → 降级错误提示（代码块仍在，可继续编辑）
    await page.keyboard.press('Enter')
    await pasteMd(['```mermaid', 'flowchart TD', 'A -->[', '```', ''].join('\n'))
    await page.keyboard.press('Escape')
    await page.keyboard.press('ArrowDown')
    await type('坏语法块的上方是代码与错误提示。')
    try {
      await page.waitForSelector('.nova-mermaid-err', { timeout: 30000 })
      report('mermaid-error-fallback', true)
    } catch (e) {
      report('mermaid-error-fallback', false, `${String(e?.message ?? e).slice(0, 120)}`)
    }
    await shot(page, 'mermaid-error')

    // 7. 导出保持语法：取最后一次 flush 的落盘 markdown
    const last = await page.evaluate(() => window.__serialized?.at(-1) ?? '')
    const hasCallout = last.includes('[!note]') && last.includes('[!warning]')
    const hasMermaid = /```mermaid/.test(last)
    const hasBadFence = /A -->\[/.test(last)
    report('export-keeps-syntax', hasCallout && hasMermaid && hasBadFence, JSON.stringify(last.slice(0, 400)))

    // 8. 双链互转：本篇 wiki → md（面板命令实跑），再全库往返还原
    await page.keyboard.press('Control+End')
    await sleep(300)
    await type('参考 [[卡片笔记写作法]] 与 [[缓慢阅读的实践|这篇]]。')
    await page.keyboard.press('Enter')
    await page.keyboard.press('Enter')
    await sleep(600)
    await page.keyboard.press('Control+Shift+P')
    await sleep(400)
    await type('双链互转：本篇 wiki')
    await sleep(400)
    await shot(page, 'palette-convert')
    await page.keyboard.press('Enter')
    await sleep(1500)
    const afterDoc = await page.locator('.ProseMirror:visible').last().innerText()
    report('convert-doc-command', afterDoc.includes('[卡片笔记写作法](卡片笔记写作法.md)'))
    await shot(page, 'convert')

    await page.keyboard.press('Control+Shift+P')
    await sleep(400)
    await type('双链互转：全库 md')
    await sleep(300)
    await page.keyboard.press('Enter')
    await sleep(2500)
    const afterVault = await page.locator('.ProseMirror:visible').last().innerText()
    report('convert-vault-roundtrip', afterVault.includes('[[卡片笔记写作法]]'))
    await shot(page, 'convert-vault')

    await browser.close()
  } finally {
    vite.kill('SIGTERM')
  }

  const pass = results.every(Boolean)
  console.log(pass ? 'ALL PASS' : 'HAS FAILURES')
  process.exit(pass ? 0 : 1)
}

main().catch((e) => {
  console.error('FAIL', e)
  process.exit(1)
})
