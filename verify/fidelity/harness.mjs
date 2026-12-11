// 保真集对比 harness：Playwright _electron 驱动 verify/fidelity/shell/main.cjs（WebContentsView + persist 分区）。
// 逐 URL：embedded browser 打开 → 截图 + 渲染断言 → results.json + report.md。
// 直跑：node harness.mjs --origin http://127.0.0.1:41900 --out run-1210 [--public] [--only <id 正则>]
import { createRequire } from 'node:module'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..', '..')
const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { _electron } = requireFromApp('playwright')
const electronExe = path.join(repo, 'desktop', 'node_modules', 'electron', 'dist', 'electron.exe')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function runHarness({ origin = 'http://127.0.0.1:41900', out = 'run-tmp', only, includePublic = false } = {}) {
  const manifest = JSON.parse(readFileSync(path.join(here, 'manifest.json'), 'utf8')).entries
  const outDir = path.resolve(here, out)
  const shotsDir = path.join(outDir, 'shots')
  mkdirSync(shotsDir, { recursive: true })
  const onlyRe = only ? new RegExp(only) : null
  const results = []
  const LOADER = path.join(repo, 'app', 'node_modules', '.pnpm', 'playwright-core@1.65.2', 'node_modules', 'playwright-core', 'lib', 'server', 'electron', 'loader.js')
  // 两处 Electron 45 + Playwright 1.65 兼容修复（缺一 launch 必超时）：
  // 1) -r loader.js：executablePath 模式下 PW 不注入 __playwright_run，initialize 会挂起；
  // 2) 壳 main.cjs 里 appendSwitch('remote-debugging-port')：PW 前置的该 flag 在 Electron 45 不生效。
  const electronApp = await _electron.launch({
    args: ['-r', LOADER, path.join(here, 'shell', 'main.cjs')],
    executablePath: electronExe,
  })
  const win = await electronApp.firstWindow()
  await win.waitForLoadState('domcontentloaded').catch(() => {})
  // 壳就绪：__fidJob 由 main.cjs 在 app.whenReady 后注册
  for (let i = 0; i < 100; i++) {
    if (await electronApp.evaluate(() => typeof global.__fidJob === 'function')) break
    await sleep(100)
  }

  for (const e of manifest) {
    if (onlyRe && !onlyRe.test(e.id)) continue
    const base = { id: e.id, form: e.form, url: e.url }
    if (e.skip && !includePublic) {
      results.push({ ...base, status: 'skip', skipReason: e.skip, note: e.note || '' })
      console.log(`- skip ${e.id}（${e.skip}）`)
      continue
    }
    const t0 = Date.now()
    try {
      const url = e.local ? origin + e.url : e.url
      const r = await electronApp.evaluate(async (_electron, payload) => global.__fidJob(payload), {
        url,
        steps: e.steps || [],
        expect: e.expect || {},
      })
      const shotPath = path.join('shots', `${e.id}.png`).replaceAll('\\', '/')
      writeFileSync(path.join(outDir, shotPath), Buffer.from(r.shotB64, 'base64'))
      const status = r.fails.length === 0 ? 'pass' : 'fail'
      results.push({ ...base, status, finalUrl: r.finalUrl, title: r.title, check: r.check, fails: r.fails, screenshot: shotPath, ms: Date.now() - t0, note: e.note || '' })
      console.log(`${r.fails.length ? '✗' : '✓'} ${e.id}（${Date.now() - t0}ms）${r.fails.length ? ' — ' + r.fails.join('；') : ''}`)
    } catch (err) {
      results.push({ ...base, status: 'fail', error: String(err.message || err).slice(0, 300), ms: Date.now() - t0, note: e.note || '' })
      console.log(`✗ ${e.id} — ${String(err.message || err).slice(0, 200)}`)
    }
  }

  await electronApp.close()

  // ---------- 汇总 ----------
  const count = (s) => results.filter((r) => r.status === s).length
  const ran = results.filter((r) => r.status !== 'skip')
  const failures = results.filter((r) => r.status === 'fail')
  writeFileSync(path.join(outDir, 'results.json'), JSON.stringify({ generatedAt: new Date().toISOString(), origin, results }, null, 2))

  const rows = results
    .map((r) => {
      const metric =
        r.status === 'skip'
          ? `跳过（${r.skipReason}）`
          : !r.check
            ? String(r.error || '')
            : `正文 ${r.check.textChars} 字 · 图 ${r.check.imagesLoaded}/${r.check.imagesTotal}` + (r.form === '长文' ? ` · ${r.check.chapters} 章` : '')
      return `| ${r.id} | ${r.form} | ${r.status === 'pass' ? '✅' : r.status === 'fail' ? '❌' : '⏭️'} | ${metric} | ${r.screenshot ? `[截图](${r.screenshot})` : '—'} | 待人工 | ${r.status === 'fail' ? (r.fails || []).join('；') + (r.error ? ` · ${r.error}` : '') : ''} |`
    })
    .join('\n')

  const passRate = ran.length ? Math.round((count('pass') / ran.length) * 100) : 0
  const md = `# 阶段 1 · 20 URL 保真集报告

- 生成：${new Date().toISOString()} · fixture 服务：${origin}
- 结果：**${count('pass')}/${ran.length} 通过（${passRate}%）**，跳过 ${count('skip')}（公网条目需带网环境/人工），失败 ${count('fail')}
- 驱动：Playwright \`_electron\` + verify/fidelity/shell（WebContentsView，persist:fidweb 分区）
- 「系统浏览器对照」列：人工口径——同一 URL 在系统 Chrome 打开、目视对比嵌入壳截图（README 有步骤）。

| id | 形态 | 结果 | 关键指标 | 截图 | 系统浏览器对照 | 失败详情 |
|---|---|---|---|---|---|---|
${rows}

## 失败清单

${failures.length ? failures.map((f) => `- **${f.id}**（${f.url}）：${(f.fails || []).join('；')}${f.error ? ` · ${f.error}` : ''}`).join('\n') : '无（本轮）。'}

原始数据：results.json · 截图：shots/
`
  writeFileSync(path.join(outDir, 'report.md'), md)
  console.log(`\n${count('pass')}/${ran.length} 通过，跳过 ${count('skip')}，失败 ${count('fail')} → ${path.join(outDir, 'report.md')}`)
  return failures.length ? 1 : 0
}

// CLI 直跑（不经 run.mjs，服务需已在跑）
const invoked = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (invoked) {
  const args = process.argv.slice(2)
  const opt = (name, dflt) => {
    const i = args.indexOf('--' + name)
    return i >= 0 ? args[i + 1] : dflt
  }
  process.exitCode = await runHarness({
    origin: opt('origin', 'http://127.0.0.1:41900'),
    out: opt('out', 'run-cli'),
    only: opt('only'),
    includePublic: args.includes('--public'),
  })
}
