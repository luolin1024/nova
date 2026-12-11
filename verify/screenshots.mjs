// README 截图采集：Playwright _electron 驱动真壳 + 真 nova-core + 示例库（走「载入示例库」UI 正门，
// 复制到 $NOVA_HOME/sample-library 并由渲染层 store 正常开库）。
// 截图落 docs/screenshots/。运行：node verify/screenshots.mjs
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import http from 'node:http'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..')
const desktop = path.join(repo, 'desktop')
const shotDir = path.join(repo, 'docs', 'screenshots')
const realCore = 'D:/navo-target-qa/debug/nova-core.exe'

const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { _electron } = requireFromApp('playwright')

mkdirSync(shotDir, { recursive: true })
const home = mkdtempSync(path.join(os.tmpdir(), 'nova-shots-home-'))
const vault = path.join(home, 'sample-library') // 载入示例库的落位（native.ts load_sample 对等）

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 假 AI（回环免 Key）：固定自然回复，供会话截图
const AI_PORT = 18631 + (process.pid % 400) // 随机化：避免上一轮残留服务占端口
const REPLY =
  '已整理成 3 张卡片：①原子化——一条笔记只说一件事（见《原子化笔记》）；②链接优先——卡片之间用双链连接而非文件夹（见《链接优先于分类》）；③写作即思考——卡片是草稿，成文时重新排列（见《写作即思考》）。要我直接生成一篇 MOC 笔记吗？'
const ai = http.createServer((req, res) => {
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    if (!req.url.endsWith('/chat/completions')) return res.writeHead(404).end('nope')
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (let i = 0; i < REPLY.length; i += 10) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: REPLY.slice(i, i + 10) } }] })}\n\n`)
    }
    res.write('data: [DONE]\n\n')
    res.end()
  })
})
ai.listen(AI_PORT)

const results = []
const report = (name, err) => {
  results.push({ name, ok: !err })
  console.log(`${err ? '✗' : '✓'} ${name}${err ? ` — ${String(err).slice(0, 160)}` : ''}`)
}



let app = null
try {
  app = await _electron.launch({
    args: ['--user-data-dir=' + mkdtempSync(path.join(os.tmpdir(), 'nova-shots-ud-')), path.join(desktop, 'out', 'main', 'index.js')],
    cwd: desktop,
    env: { ...process.env, NOVA_CORE_CMD: realCore, NOVA_CORE_ALLOW_ROOT: vault, NOVA_HOME: home },
    executablePath: path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe'),
  })
  const win = await app.firstWindow()
  await win.waitForLoadState('domcontentloaded')
  await win.waitForFunction(() => document.querySelector('#root')?.children.length > 0, undefined, { timeout: 30_000 })
  await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0]
    w.setSize(1600, 1000)
    w.center()
  })
  console.log('[shots] 壳已渲染，窗口 1600x1000')

  // 首启遥测同意弹窗（盖全屏，拦一切点击）：有则点「继续」
  await win.getByRole('button', { name: '继续' }).click({ timeout: 6000 }).catch(() => {})
  await sleep(400)

  // UI 正门：载入示例库（store.loadSampleLibrary → 后端复制包内资源 → 正常开库）
  await win.getByText('没有笔记？载入示例库先逛逛').click({ timeout: 15_000 })
  await win.waitForSelector('[data-row]', { timeout: 30_000 })
  await sleep(3500) // 索引 + 树稳定
  report('载入示例库开库', null)

  // AI 配置：回环假端点（usable() 对 loopback 放行）
  await win.evaluate(
    (port) =>
      window.__TAURI_INTERNALS__.invoke('get_settings').then((s) =>
        window.__TAURI_INTERNALS__.invoke('set_settings', {
          settings: {
            ...s,
            ai_profiles: [
              {
                id: 'default',
                name: 'Demo',
                base_url: `http://127.0.0.1:${port}/v1`,
                chat_model: 'demo-chat',
                embed_model: 'demo-embed',
                api_protocol: 'openai',
                thinking: 'off',
                ctx_limit: 0,
              },
            ],
            active_profile_id: 'default',
          },
        }),
      ),
    AI_PORT,
  )

  // 1) overview：打开导览笔记，编辑器主界面
  try {
    const dirRow = win.locator('[data-row][data-path="开始"] [role="treeitem"]').first()
    await dirRow.waitFor({ state: 'visible', timeout: 15_000 })
    await dirRow.click({ timeout: 10_000 })
    await win.locator('[data-row][data-path="开始/欢迎与导览.md"] [role="treeitem"]').first().click({ timeout: 10_000 })
    await win.waitForSelector('.ProseMirror', { timeout: 20_000 })
    await sleep(1500)
    await win.screenshot({ path: path.join(shotDir, 'overview.png'), timeout: 15_000 })
    report('overview.png', null)
  } catch (e) {
    report('overview.png', e)
  }

  // 2) graph：全局图谱
  try {
    await win.keyboard.press('Control+KeyG')
    await sleep(4500)
    await win.screenshot({ path: path.join(shotDir, 'graph.png'), timeout: 15_000 })
    report('graph.png', null)
  } catch (e) {
    report('graph.png', e)
  }

  // 3) ai-chat：AI 助手会话（时序对齐实证可用的 v2：点开标签 → 设 AI 配置 → 新建会话 → 发问）
  try {
    await win.getByRole('button', { name: 'AI助手' }).click({ timeout: 10_000 })
    await sleep(1500)
    await win.evaluate(
      (port) =>
        window.__TAURI_INTERNALS__.invoke('get_settings').then((s) =>
          window.__TAURI_INTERNALS__.invoke('set_settings', {
            settings: {
              ...s,
              ai_profiles: [
                {
                  id: 'default',
                  name: 'Demo',
                  base_url: `http://127.0.0.1:${port}/v1`,
                  chat_model: 'demo-chat',
                  embed_model: 'demo-embed',
                  api_protocol: 'openai',
                  thinking: 'off',
                  ctx_limit: 0,
                },
              ],
              active_profile_id: 'default',
            },
          }),
        ),
      AI_PORT,
    )
    await sleep(800)
    // 新建会话偶发点击被重渲染吃掉：重试循环直到 composer 出现
    let made = false
    for (let i = 0; i < 4 && !made; i++) {
      await win.locator('button[title="新建会话"] >> visible=true').first().click({ timeout: 8000 }).catch(() => {})
      await sleep(1800)
      made = await win.locator('textarea[placeholder^="提问"]').first().isVisible().catch(() => false)
    }
    const box = win.locator('textarea[placeholder^="提问"]').first()
    await box.waitFor({ timeout: 12_000 })
    // 首条消息可能触发「启用语义检索」下载弹窗：暂不，继续纯对话
    await win.getByRole('button', { name: '暂不，继续纯对话' }).click({ timeout: 4000 }).catch(() => {})
    await sleep(3200)
    await win.screenshot({ path: path.join(shotDir, 'ai-chat.png'), timeout: 15_000 })
    report('ai-chat.png', null)
  } catch (e) {
    await win.screenshot({ path: path.join(repo, '.screenshots', 'debug-ai3.png'), timeout: 10_000 }).catch(() => {})
    report('ai-chat.png', e)
  }

  // 4) tasks：任务清单 + 两条示例任务
  try {
    await win.getByRole('button', { name: '任务清单' }).click({ timeout: 10_000 })
    const task = win.locator('input[placeholder="新建任务…"]').first()
    await task.waitFor({ timeout: 12_000 })
    await task.fill('整理 GitHub issue 反馈')
    await task.press('Enter')
    await sleep(400)
    await task.fill('写 v0.2 发布说明')
    await task.press('Enter')
    await sleep(1200)
    await win.screenshot({ path: path.join(shotDir, 'tasks.png'), timeout: 15_000 })
    report('tasks.png', null)
  } catch (e) {
    report('tasks.png', e)
  }

  // 5) browser-clip：浏览器标签 + 划线胶囊（OS 级合成截图）
  try {
    // 回知识库视图（工具标签页下文件树不在 DOM）
    await win.getByRole('button', { name: '知识库', exact: true }).first().click({ timeout: 10_000 })
    await sleep(600)
    // 注入一篇带外链的笔记，等 watcher 入树
    writeFileSync(path.join(vault, '网页收藏测试.md'), '# 网页收藏测试\n\n去仓库看看：[Nova on GitHub](https://github.com/luolin1024/nova#readme)\n\n#测试\n')
    await sleep(4500) // watcher 入树（实测 4.5s 稳定）
    await win.locator('[data-row][data-path="网页收藏测试.md"] [role="treeitem"]').first().click({ timeout: 12_000 })
    await sleep(1200)
    const link = win.locator('a[href^="http"]').first()
    await link.click({ timeout: 12_000 })
    await sleep(5500) // 页面加载 + 视图落位
    // 在 WebContentsView 里造一段选区 → 划线胶囊出现
    const picked = await app.evaluate(({ webContents }) => {
      const wc = webContents.getAllWebContents().filter((w) => w.getURL().startsWith('http')).at(-1)
      if (!wc) return null
      return wc
        .executeJavaScript(
          `(() => {
            const scope = document.querySelector('article') || document
            const els = [...scope.querySelectorAll('p, h1, h2, li')].filter(e => e.textContent.trim().length > 60)
            const el = els[Math.min(2, els.length - 1)] || document.body
            const range = document.createRange(); range.selectNodeContents(el)
            const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range)
            el.scrollIntoView({ block: 'center' })
            document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
            return el.textContent.trim().slice(0, 40)
          })()`,
        )
        .catch(() => null)
    })
    // 进程内安全截图：只截浏览器视图自身（capturePage），绝不截用户屏幕
    const png = await app.evaluate(({ webContents }) => {
      const wc = webContents.getAllWebContents().filter((w) => w.getURL().startsWith('http')).at(-1)
      if (!wc) return null
      return wc.capturePage().then((img) => (img.isEmpty() ? null : img.toPNG()))
    })
    if (!png) throw new Error('浏览器视图 capturePage 为空')
    writeFileSync(path.join(shotDir, 'browser-clip.png'), Buffer.from(png))
    const kb = Math.round(png.length / 1024)
    report(`browser-clip.png（选区: ${picked ?? '无'}；${kb}KB）`, null)
  } catch (e) {
    report('browser-clip.png', e)
  }

  await app.close()
} catch (e) {
  report('驱动失败', e)
} finally {
  ai.close()
}
const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} 截图完成${failed.length ? ' —— 有失败项' : ''}`)
process.exit(failed.length ? 1 : 0)
