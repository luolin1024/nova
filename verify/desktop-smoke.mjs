// Nova Electron 壳烟测（阶段 0 切片二）——真 nova-core.exe 联调预演：
//   A 真 sidecar（D:/navo-target-qa/debug/nova-core.exe）：协议联通 + 事件推送 + 原生窗口命令 + 截图
//   B 无 sidecar：页面壳 + 显式错误面 + 截图
//   C dev 模式：ELECTRON_RENDERER_URL → app/ vite + 截图
// 前置：desktop 构建（desktop/out）+ app/dist。node verify/desktop-smoke.mjs
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..')
const desktop = path.join(repo, 'desktop')
const shotDir = path.join(repo, '.screenshots')
const realCore = 'D:/navo-target-qa/debug/nova-core.exe'
const sampleLib = path.join(repo, 'app', 'src-tauri', 'resources', 'sample-library')

const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { _electron } = requireFromApp('playwright')

const isWin = process.platform === 'win32'
const killTree = (child) => {
  if (!child.pid || child.exitCode !== null) return
  if (isWin) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  else child.kill('SIGTERM')
}
const sh = (command, opts = {}) => spawn(command, { shell: true, stdio: ['ignore', 'pipe', 'inherit'], ...opts })

const waitPort = async (port, timeoutMs = 30_000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      await fetch(`http://localhost:${port}/`)
      return
    } catch {
      await new Promise((r) => setTimeout(r, 300))
    }
  }
  throw new Error(`vite :${port} 未在 ${timeoutMs}ms 内就绪`)
}

const launch = async (env) => {
  const app = await _electron.launch({
    // 每次启动独立 userData：并发烟测实例互不锁 Chromium 缓存
    args: ['--user-data-dir=' + path.join(os.tmpdir(), `nova-desktop-smoke-${Math.random().toString(36).slice(2, 8)}`), path.join(desktop, 'out', 'main', 'index.js')],
    cwd: desktop,
    env: { ...process.env, ...env },
    executablePath: path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe'),
  })
  const win = await app.firstWindow()
  await win.waitForLoadState('domcontentloaded')
  return { app, win }
}

const cases = []
const report = (name, err) => {
  cases.push({ name, ok: !err })
  console.log(`${err ? '✗' : '✓'} ${name}${err ? ` — ${err.message}` : ''}`)
}

// 假 AI 端点（沿 E2E 1863x 口径）：OpenAI 兼容 /chat/completions SSE。
// 回答 = ANSWER:<最后一条用户消息>——并发双流各问各的，回答不串即是 stream_key 路由的证据
const AI_PORT = 18630
const fakeAi = (port) => {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      if (!req.url.endsWith('/chat/completions')) {
        res.writeHead(404).end('nope')
        return
      }
      const q = (JSON.parse(body || '{}').messages ?? []).filter((m) => m.role === 'user').at(-1)?.content ?? ''
      const answer = `ANSWER:${q}`
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      let i = 0
      const timer = setInterval(() => {
        if (i >= answer.length) {
          clearInterval(timer)
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: answer.slice(i, i + 10) } }] })}\n\n`)
        i += 10
      }, 10)
      res.on('close', () => clearInterval(timer))
    })
  })
  server.listen(port)
  return server
}

// ---------- Case A：真 nova-core.exe（协议联通预演） ----------
if ((await import('node:fs')).existsSync(realCore)) {
  const aiServer = fakeAi(AI_PORT)
  try {
    console.log('[A] launching with real nova-core...')
    const { app, win } = await launch({
      NOVA_CORE_CMD: realCore,
      NOVA_CORE_ALLOW_ROOT: sampleLib,
      // 隔离 NOVA_HOME：AI 配置写临时目录，不碰真实 %APPDATA%（钥匙串不动：回环端点免 Key）
      NOVA_HOME: path.join(os.tmpdir(), `nova-smoke-home-${Math.random().toString(36).slice(2, 8)}`),
    })
    await win.waitForFunction(() => document.querySelector('#root')?.children.length > 0, undefined, { timeout: 30_000 })
    console.log('[A] shell rendered')

    const hasInternals = await win.evaluate(() => '__TAURI_INTERNALS__' in window)
    assert.equal(hasInternals, true, '__TAURI_INTERNALS__ 未注入')

    // 真协议：get_settings 返回真实 AppSettings
    const settings = await win.evaluate(() => window.__TAURI_INTERNALS__.invoke('get_settings', {}))
    assert.ok(settings && Array.isArray(settings.recent_vaults) && 'mode' in settings, `get_settings 形状不符：${JSON.stringify(settings)?.slice(0, 120)}`)
    console.log('[A] get_settings ok')

    // 事件推送：开库 → sidecar 推 vault-index-progress / vault-index-done 通知行 → 壳广播 → renderer 收
    await win.evaluate(() => {
      const cb = window.__TAURI_INTERNALS__.transformCallback((e) => {
        if (String(e.event).startsWith('vault-index')) window.__eventSeen = e
      }, false)
      return window.__TAURI_INTERNALS__.invoke('plugin:event|listen', {
        event: 'vault-index-progress',
        target: { kind: 'Any' },
        handler: cb,
      })
    })
    await win.evaluate((vault) => window.__TAURI_INTERNALS__.invoke('open_vault', { root: vault }), sampleLib)
    await win.waitForFunction(() => window.__eventSeen?.event === 'vault-index-progress', undefined, { timeout: 30_000 })
    const evt = await win.evaluate(() => window.__eventSeen)
    assert.equal(evt.event, 'vault-index-progress', '事件名不符')
    assert.equal(typeof evt.id, 'number', '事件 id 缺失')
    console.log('[A] vault-index 事件推送 ok')

    // AI 配置指向假端点（回环免 Key：usable() 对 loopback base_url 放行）；NOVA_HOME 已隔离
    await win.evaluate(
      (port) =>
        window.__TAURI_INTERNALS__.invoke('get_settings').then((s) =>
          window.__TAURI_INTERNALS__.invoke('set_settings', {
            settings: {
              ...s,
              ai_profiles: [
                {
                  id: 'default',
                  name: 'Smoke',
                  base_url: `http://127.0.0.1:${port}/v1`,
                  chat_model: 'mock-chat',
                  embed_model: 'mock-embed',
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

    // 树游标懒加载：get_tree 单层 {root, dir}——目录层 children 不下发
    const tree = await win.evaluate((v) => window.__TAURI_INTERNALS__.invoke('get_tree', { root: v }), sampleLib)
    const sub = tree.find((n) => n.kind === 'dir')
    assert.ok(sub, `根层应含目录：${JSON.stringify(tree).slice(0, 200)}`)
    assert.ok(sub.children == null, '单层游标：目录不递归（children 恒空）')
    const layer = await win.evaluate(([v, d]) => window.__TAURI_INTERNALS__.invoke('get_tree', { root: v, dir: d }), [sampleLib, sub.path])
    assert.ok(Array.isArray(layer) && layer.length > 0 && layer.every((n) => n.kind === 'file'), '子层应返回该目录的文件')
    console.log(`[A] get_tree 单层游标 ok（根层 ${tree.length} 项 / ${sub.path} 层 ${layer.length} 项）`)

    // 搜索（显式 limit，铁律无全量）
    const hits = await win.evaluate((v) => window.__TAURI_INTERNALS__.invoke('search', { root: v, query: '双链', limit: 50 }), sampleLib)
    assert.ok(Array.isArray(hits) && hits.length > 0, 'search 应有命中')
    console.log(`[A] search ok（${hits.length} 命中）`)

    // AI 流（假端点）：并发双流 stream_key 路由互不串行；payload 必带 stream_key（缺口①合同）
    const [streamA, streamB] = await win.evaluate((v) => {
      const start = (key, question) =>
        new Promise((resolve) => {
          let acc = ''
          let keysOk = true
          let settled = false
          const finish = (extra) => {
            if (!settled) {
              settled = true
              resolve({ acc, keysOk, ...extra })
            }
          }
          const cb = window.__TAURI_INTERNALS__.transformCallback((m) => {
            if (m?.stream_key !== key) keysOk = false
            if (m?.type === 'delta') acc += m.text
            if (m?.type === 'done') finish({})
            if (m?.type === 'error') finish({ error: m.message })
          })
          // 兜底：invoke 失败或事件不落地都限时收口，烟测不悬挂
          window.__TAURI_INTERNALS__
            .invoke('ai_stream_authed', {
              root: v,
              kind: 'write',
              messages: [{ role: 'user', content: question }],
              onEvent: { id: cb },
              streamKey: key,
            })
            .catch((e) => finish({ error: String(e) }))
          setTimeout(() => finish({ error: '15s 内没有 done/error 事件' }), 15_000)
        })
      return Promise.all([start(7, '甲流的问题'), start(8, '乙流的问题')])
    }, sampleLib)
    assert.ok(!streamA.error && !streamB.error, `流不应报错：${streamA.error ?? ''}${streamB.error ?? ''}`)
    assert.ok(streamA.keysOk && streamB.keysOk, '每个流的所有事件都只带自己的 stream_key')
    assert.ok(streamA.acc.includes('ANSWER:甲流的问题'), `流 A 收到自己的回答：${streamA.acc.slice(0, 120)}`)
    assert.ok(!streamA.acc.includes('乙流'), '流 A 无串扰')
    assert.ok(streamB.acc.includes('ANSWER:乙流的问题'), `流 B 收到自己的回答：${streamB.acc.slice(0, 120)}`)
    assert.ok(!streamB.acc.includes('甲流'), '流 B 无串扰')
    console.log('[A] AI 双流 stream_key 路由 ok（互不串行）')

    await win.screenshot({ path: path.join(shotDir, 'desktop-smoke-fullchain.png'), timeout: 15_000 })

    // 原生窗口命令面
    const maximized = await win.evaluate(() => window.__TAURI_INTERNALS__.invoke('plugin:window|is_maximized', { label: 'main' }))
    assert.equal(typeof maximized, 'boolean', 'is_maximized 原生命令不符')

    // 未实现窗口命令 = 显式错误面（缺口清单）
    const winErr = await win.evaluate(() =>
      window.__TAURI_INTERNALS__.invoke('plugin:window|set_title', { label: 'main', title: 'x' }).then(
        () => null,
        (e) => String(e),
      ),
    )
    assert.ok(winErr?.includes('未实现窗口命令'), `未知窗口命令错误面不符：${winErr}`)

    await win.screenshot({ path: path.join(shotDir, 'desktop-shell-realcore.png'), timeout: 15_000 })
    await app.close()
    report('A 真 nova-core：协议联通 + 事件推送 + 树游标 + 搜索 + AI 双流按键路由 + 窗口命令', null)
  } catch (e) {
    report('A 真 nova-core', e)
  } finally {
    aiServer.close()
  }
} else {
  console.log('— A 真 nova-core 跳过（QA 产物不存在）')
}
// ---------- Case B：无 sidecar（页面壳 + 显式错误面） ----------
try {
  const { app, win } = await launch({})
  await win.waitForFunction(() => document.querySelector('#root')?.children.length > 0, undefined, { timeout: 30_000 })
  const err = await win.evaluate(() =>
    window.__TAURI_INTERNALS__.invoke('get_settings', {}).then(() => null, (e) => String(e)),
  )
  assert.ok(err?.includes('NOVA_CORE_CMD'), `无 sidecar 错误面不符：${err}`)
  const shellText = await win.evaluate(() => document.body.innerText.length)
  assert.ok(shellText > 0, '页面壳未渲染')
  await win.screenshot({ path: path.join(shotDir, 'desktop-shell-nosidecar.png'), timeout: 15_000 })
  await app.close()
  report('B 无 sidecar：页面壳 + 显式错误面', null)
} catch (e) {
  report('B 无 sidecar', e)
}

// ---------- Case C：dev 模式（ELECTRON_RENDERER_URL → app vite） ----------
{
  const vite = sh(`pnpm --dir "${path.join(repo, 'app')}" exec vite`)
  try {
    await waitPort(1420)
    const { app, win } = await launch({ ELECTRON_RENDERER_URL: 'http://localhost:1420' })
    await win.waitForFunction(() => document.querySelector('#root')?.children.length > 0, undefined, { timeout: 30_000 })
    const devMarker = await win.evaluate(() => location.origin)
    assert.equal(devMarker, 'http://localhost:1420', `dev 未走 vite：${devMarker}`)
    await win.screenshot({ path: path.join(shotDir, 'desktop-shell-dev.png'), timeout: 15_000 })
    await app.close()
    report('C dev 模式：renderer 经 app vite 热更新服务', null)
  } catch (e) {
    report('C dev 模式', e)
  } finally {
    killTree(vite)
  }
}

const failed = cases.filter((c) => !c.ok)
console.log(`\n${cases.length - failed.length}/${cases.length} 通过${failed.length ? ' —— 存在失败项' : ''}`)
process.exit(failed.length ? 1 : 0)
