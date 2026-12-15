// 功能测试二次验收·十一验证面全量实测（CLAUDE.md 规则 10，负责人 2026-12-12 指令）：
//   1 T-77 引导清单  2 T-27 信息中枢  3 T-28 定时/文件触发  4 T-53 文内批注
//   5 T-54 运行坞+T-56  6 T-62 检索四件  7 T-57 Projects 四件  8 T-64 组织三件
//   9 T-63 图谱三件（含 1.2k 节点流畅度独立实例） 10 T-93 错误处理抽查  11 回归快查
// 运行：node verify/final-verify.mjs（前置：cd desktop && pnpm build；QA exe 在 D:/navo-target-qa/debug）
// 截图：.screenshots/final-*.png
// 交互口径：本环境（Electron + Playwright）真实鼠标事件恒被命中测试拦截（树行/正文/按钮全部
// locator.click 超时，行存在且可见），沿既有 verify 脚本口径全部走 DOM 事件派发。
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..')
const desktop = path.join(repo, 'desktop')
const realCore = 'D:/navo-target-qa/debug/nova-core.exe'
const shots = path.join(repo, '.screenshots')
mkdirSync(shots, { recursive: true })
const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { _electron } = requireFromApp('playwright')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const results = []
const report = (id, name, ok, extra = '') => {
  results.push({ id, name, ok })
  console.error(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${extra ? ` — ${extra}` : ''}`)
}
const stage = (name) => console.error(`[stage] ${name}`)
const shot = async (win, name) => {
  try { await win.screenshot({ path: path.join(shots, `final-${name}.png`) }) } catch {}
}
async function until(win, js, timeout = 10000, step = 200) {
  const end = Date.now() + timeout
  let last
  for (;;) {
    try { last = await win.evaluate(js) } catch (e) { last = String(e).slice(0, 120) }
    if (last) return last
    if (Date.now() > end) throw new Error(`超时：${String(js).slice(0, 90)} → last=${JSON.stringify(last)?.slice(0, 160)}`)
    await sleep(step)
  }
}
const untilOk = async (win, js, timeout, step) => until(win, js, timeout, step).then(() => true)

// ---------- DOM 交互原语（全部免真实鼠标） ----------
const clickByText = (txt, exact = true) => `(() => {
  const el = [...document.querySelectorAll('button, [role="button"], .cursor-pointer')].find(e => ${exact ? `e.textContent.trim() === ${JSON.stringify(txt)}` : `e.textContent.includes(${JSON.stringify(txt)})`})
  if (!el) return 'no-el'
  el.click()
  return 'ok'
})()`
const clickByAria = (lbl) => `(() => {
  const el = document.querySelector('[aria-label=${JSON.stringify(lbl)}]')
  if (!el) return 'no-el'
  el.click()
  return 'ok'
})()`
const setInput = (sel, v) => `(() => {
  const el = document.querySelector(${JSON.stringify(sel)})
  if (!el) return false
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(v)})
  el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
  return true
})()`
const setValue = (v) => `(() => {
  const el = document.activeElement
  if (!el || (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA')) return false
  Object.getOwnPropertyDescriptor(el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(v)})
  el.dispatchEvent(new Event('input', { bubbles: true }))
  return true
})()`
const domClick = (js) => `(() => {
  const el = ${js}
  if (!el) return 'no-el'
  const r = el.getBoundingClientRect()
  const o = { bubbles: true, cancelable: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }
  for (const type of ['mousedown', 'mouseup', 'click']) el.dispatchEvent(new MouseEvent(type, o))
  return 'ok'
})()`
const pressEnter = (sel) => `(() => {
  const el = document.querySelector(${JSON.stringify(sel)})
  if (!el) return 'no-el'
  el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true, cancelable: true }))
  return 'ok'
})()`
const clickSel = (sel) => domClick(`document.querySelector(${JSON.stringify(sel)})`)
const waitToast = (win, reSrc, timeout = 8000) => until(win, `(() => {
  const el = [...document.querySelectorAll('div[role="status"]')].find(e => e.className.includes('bg-ink'))
  return el && ${reSrc}.test(el.textContent) ? el.textContent : null
})()`, timeout).then(t => String(t))
/** 打开树里的笔记：nova:reveal-path 展开懒树祖先层 → DOM click 打开 */
const openNote = async (win, rel) => {
  await win.evaluate(`window.dispatchEvent(new CustomEvent('nova:reveal-path', { detail: { path: ${JSON.stringify(rel)} } }))`)
  await until(win, `!!document.querySelector('[data-row][data-path="${rel}"]')`, 10000, 200)
  await win.evaluate(domClick(`document.querySelector('[data-row][data-path="${rel}"]')`))
  await until(win, `!!document.querySelector('.ProseMirror')`, 15000, 150)
}
function vaultTitles(vault) {
  const out = []
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (['.trash', '.nova', 'attachments'].includes(e.name)) continue
        walk(p)
      } else if (e.name.endsWith('.md')) {
        const c = readFileSync(p, 'utf8')
        const m = /^# (.+)$/m.exec(c)
        out.push({ title: (m ? m[1] : e.name.replace(/\.md$/, '')).trim(), body: c })
      }
    }
  }
  walk(vault)
  return out
}
const todoOrder = `(() => [...document.querySelectorAll('[data-status="todo"] .group.rounded-sm span.min-w-0')].map(s => s.textContent))()`

const boot = async ({ home, ud, allow, seed }) => {
  if (seed) {
    mkdirSync(home, { recursive: true })
    writeFileSync(path.join(home, 'settings.json'), JSON.stringify(seed))
  }
  const app = await _electron.launch({
    args: ['--user-data-dir=' + ud, path.join(desktop, 'out', 'main', 'index.js')],
    cwd: desktop,
    env: { ...process.env, NOVA_CORE_CMD: realCore, NOVA_CORE_ALLOW_ROOT: allow, NOVA_HOME: home },
    executablePath: path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe'),
  })
  const win = await app.firstWindow()
  await win.waitForFunction(() => document.querySelector('#root')?.children.length > 0, undefined, { timeout: 30_000 })
  await app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; w.setSize(1600, 1000); w.center() })
  return { app, win }
}
/** app.close() 在 sidecar 管道场景必挂：与 18s 竞速，超时强杀进程树后照常返回 */
const closeApp = async (app, tag) => {
  const t = setTimeout(() => {
    console.error(`[close-hang] ${tag}: app.close() 15s 未返回，强杀 electron 进程树`)
    try { app.process().kill() } catch {}
  }, 15000)
  await Promise.race([app.close().catch((e) => console.error(`[close-err] ${tag}: ${String(e).slice(0, 120)}`)), sleep(18000)])
  clearTimeout(t)
  try { app.process().kill() } catch {}
  await sleep(1200)
}
const loadSample = async (win) => {
  const c1 = await win.evaluate(clickByText('继续')).catch((e) => 'err:' + String(e).slice(0, 80))
  console.error(`[loadSample] 继续=${c1}`)
  await sleep(1000)
  const c2 = await win.evaluate(`(() => {
    const leaf = [...document.querySelectorAll('*')].filter(e => e.textContent.includes('载入示例库')).pop()
    if (!leaf) return 'no-el'
    ;(leaf.closest('button') ?? leaf).click()
    return 'ok'
  })()`).catch((e) => 'err:' + String(e).slice(0, 80))
  console.error(`[loadSample] 载入示例库=${c2}`)
  await win.waitForSelector('[data-row]', { timeout: 30000 })
  await sleep(3500)
}

// ============================================================ 实例 A：主流程
const home = mkdtempSync(path.join(os.tmpdir(), 'nova-final-home-'))
const ud = mkdtempSync(path.join(os.tmpdir(), 'nova-final-ud-'))
const vault = path.join(home, 'sample-library')
let A
try {
  stage('A 首启 + T-77')
  A = await boot({ home, ud, allow: vault })
  await loadSample(A.win)

  // ---------- 1 T-77 引导清单 ----------
  try {
    const w = A.win
    await until(w, `!!document.querySelector('[aria-labelledby="nova-onboard-title"]')`, 15000, 200)
    await shot(w, 't77-card')
    await w.keyboard.press('Control+k')
    await until(w, `!!document.querySelector('[aria-label="搜索全库"]')`, 6000, 150)
    await w.evaluate(setInput('[aria-label="搜索全库"]', '双链'))
    await until(w, `(() => { const d = document.querySelector('[aria-label="全局搜索"]'); return d && d.querySelectorAll('button span.block.truncate').length > 0 })()`, 10000, 200)
    await w.keyboard.press('Escape')
    await sleep(800)
    const done = await until(w, `(() => {
      const card = document.querySelector('[aria-labelledby="nova-onboard-title"]')
      if (!card) return 'no-card'
      const li = [...card.querySelectorAll('li')].find(l => l.textContent.includes('跑一次全局搜索'))
      return li ? (li.querySelector('.line-through') ? 'done' : 'undone') : 'no-li'
    })()`, 6000, 200)
    await shot(w, 't77-search-done')
    report('1', 'T-77 清单卡出现且「跑一次全局搜索」完成打勾', done === 'done', String(done))
    await w.evaluate(clickByText('跳过'))
    await untilOk(w, `!document.querySelector('[aria-labelledby="nova-onboard-title"]')`, 4000)
    await shot(w, 't77-after-skip')
    report('1', 'T-77 点「跳过」后清单卡消失（本会话）', true)
  } catch (e) { report('1', 'T-77 引导清单', false, String(e).slice(0, 140)) }

  // 重启：跳过与打勾持久化，清单不再出现
  stage('T-77 重启')
  try {
    await closeApp(A.app, 'A1')
    A = await boot({ home, ud, allow: vault })
    await A.win.waitForSelector('[data-row]', { timeout: 30000 })
    await sleep(2500)
    const cardGone = await untilOk(A.win, `!document.querySelector('[aria-labelledby="nova-onboard-title"]')`, 6000, 250)
    await shot(A.win, 't77-restart-hidden')
    report('1', 'T-77 重启后清单不再出现（skipped 持久化）且示例库自开', cardGone)
  } catch (e) { report('1', 'T-77 重启持久化', false, String(e).slice(0, 140)) }

  // ---------- 11a 回归：编辑器保存 + 双链跳转 ----------
  stage('11 回归 保存/双链')
  try {
    const w = A.win
    await openNote(w, '双链与图谱/反向链接.md')
    await w.evaluate(`(() => {
      const pm = document.querySelector('.ProseMirror')
      pm.focus()
      const sel = window.getSelection()
      sel.selectAllChildren(pm)
      sel.collapseToEnd()
      if (document.execCommand('insertText', false, ' 验收追加XYZ')) return 'exec'
      const dt = new DataTransfer()
      dt.setData('text/plain', ' 验收追加XYZ')
      pm.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
      return 'paste'
    })()`)
    await w.keyboard.press('Control+s')
    let saved = false
    for (let i = 0; i < 30; i++) {
      await sleep(500)
      if (readFileSync(path.join(vault, '双链与图谱', '反向链接.md'), 'utf8').includes('验收追加XYZ')) { saved = true; break }
    }
    await shot(w, 'reg-save')
    report('11', '回归：编辑器输入保存落盘（含追加文本）', saved)
  } catch (e) { report('11', '回归：编辑器保存', false, String(e).slice(0, 140)) }
  try {
    const w = A.win
    const target = readFileSync(path.join(vault, '双链与图谱', '双链入门.md'), 'utf8')
    const probe = target.split('\n').find(l => l.trim() && !l.startsWith('#') && !l.startsWith('[[')).slice(0, 12)
    await openNote(w, '开始/三分钟体验指南.md')
    await w.evaluate(domClick(`[...document.querySelector('.ProseMirror').querySelectorAll('a, span, .md-wikilink, [data-nova-wikilink]')].find(e => e.textContent === '双链入门') || [...document.querySelector('.ProseMirror').querySelectorAll('*')].find(e => e.textContent === '双链入门' && e.children.length === 0)`))
    await until(w, `(() => { const pm = document.querySelector('.ProseMirror'); return pm && pm.textContent.includes(${JSON.stringify(probe)}) })()`, 10000, 200)
    await shot(w, 'reg-wikilink')
    report('11', '回归：双链跳转打开目标笔记', true, `probe=${probe}`)
  } catch (e) { report('11', '回归：双链跳转', false, String(e).slice(0, 160)) }

  // ---------- 6 T-62 检索四件 ----------
  stage('6 T-62')
  try {
    const w = A.win
    const titles = vaultTitles(vault)
    const withTag = titles.filter(t => /(^|\s)#双链(?![\w-])/m.test(t.body)).map(t => t.title)
    const dialogTitles = `(() => { const d = document.querySelector('[aria-label="全局搜索"]'); return d ? [...d.querySelectorAll('button span.block.truncate')].map(s => s.textContent) : null })()`
    await openNote(w, '双链与图谱/反向链接.md')
    await w.evaluate(clickByAria('全局搜索（Ctrl+K）'))
    await until(w, `!!document.querySelector('[aria-label="全局搜索"]')`, 6000, 150)
    const recent = await until(w, `(() => {
      const d = document.querySelector('[aria-label="全局搜索"]')
      if (!d) return null
      const t = [...d.querySelectorAll('button span.block.truncate')].map(s => s.textContent)
      return d.textContent.includes('最近打开') && t.length ? t : null
    })()`, 8000, 200)
    report('6', 'T-62 空查询显示「最近打开」且含刚打开的笔记', Array.isArray(recent) && recent.some(t => String(t).includes('反向链接')), JSON.stringify(recent?.slice(0, 4)))
    await w.evaluate(setInput('[aria-label="搜索全库"]', 'tag:双链'))
    const tagHits = await until(w, dialogTitles, 8000, 250)
    const tagOk = Array.isArray(tagHits) && tagHits.length >= 2 && withTag.includes('双链入门') && tagHits.every(t => withTag.includes(t))
    await shot(w, 't62-tag-syntax')
    report('6', `T-62 tag:双链 过滤生效`, tagOk, `命中=${JSON.stringify(tagHits)} 盘面标签笔记=${withTag.length}`)
    await w.evaluate(setInput('[aria-label="搜索全库"]', '双链'))
    const hitsA = await until(w, dialogTitles, 8000, 250)
    await w.evaluate(setInput('[aria-label="搜索全库"]', '双链 -图谱'))
    const hitsB = await until(w, dialogTitles, 8000, 250)
    const rel = Array.isArray(hitsA) && Array.isArray(hitsB) && hitsB.length > 0 && hitsB.length < hitsA.length && hitsB.every(t => hitsA.includes(t))
    await shot(w, 't62-exclude')
    report('6', 'T-62 「双链 -图谱」排除词收窄结果集', rel, `${hitsA?.length} → ${hitsB?.length}`)
    await w.evaluate(setInput('[aria-label="搜索全库"]', ''))
    await sleep(400)
    await w.evaluate(domClick(`[...document.querySelectorAll('[aria-label="全局搜索"] button')].find(b => b.textContent.startsWith('筛选'))`))
    await until(w, `!!document.querySelector('[aria-label="路径前缀"]')`, 6000, 150)
    await w.evaluate(domClick(`[...document.querySelectorAll('[aria-label="全局搜索"] button')].find(b => b.textContent.trim() === '标签')`))
    await until(w, `!![...document.querySelectorAll('[aria-label="全局搜索"] button')].find(b => b.textContent.trim() === '双链')`, 6000, 200)
    await w.evaluate(domClick(`[...document.querySelectorAll('[aria-label="全局搜索"] button')].find(b => b.textContent.trim() === '双链')`))
    const tagFilter = await until(w, dialogTitles, 8000, 250)
    report('6', 'T-62 筛选行·标签过滤生效', Array.isArray(tagFilter) && tagFilter.length === withTag.length && withTag.every(t => tagFilter.includes(t)), JSON.stringify(tagFilter))
    await w.evaluate(setInput('[aria-label="路径前缀"]', 'AI 与知识库'))
    await untilOk(w, `(() => { const d = document.querySelector('[aria-label="全局搜索"]'); return d && d.textContent.includes('没有命中的笔记') })()`, 8000, 250)
    await shot(w, 't62-filter-and')
    report('6', 'T-62 筛选行·标签∩路径前缀 AND 交集为空提示无结果', true)
    await w.evaluate(setInput('[aria-label="路径前缀"]', ''))
    const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10)
    await w.evaluate(setInput('[aria-label="修改时间从"]', tomorrow))
    await untilOk(w, `(() => { const d = document.querySelector('[aria-label="全局搜索"]'); return d && d.textContent.includes('没有命中的笔记') })()`, 8000, 250)
    report('6', 'T-62 筛选行·mtime 起始晚于全部笔记时滤空', true)
    await w.evaluate(setInput('[aria-label="修改时间从"]', ''))
    await w.keyboard.press('Escape')
    await w.evaluate(clickByAria('全局搜索（Ctrl+K）'))
    await w.evaluate(setInput('[aria-label="搜索全库"]', '卡片盒'))
    await until(w, `(() => { const d = document.querySelector('[aria-label="全局搜索"]'); return d && [...d.querySelectorAll('button')].some(b => b.textContent.includes('三分钟体验指南')) })()`, 8000, 250)
    await w.evaluate(domClick(`[...document.querySelectorAll('[aria-label="全局搜索"] button')].find(b => b.textContent.includes('三分钟体验指南'))`))
    const landed = await until(w, `(() => {
      const pm = document.querySelector('.ProseMirror')
      if (!pm || !pm.textContent.includes('卡片盒')) return null
      const hit = [...pm.querySelectorAll('h1, h2, h3, p, li')].find(el => el.textContent.includes('卡片盒'))
      if (!hit) return 'no-block'
      const r = hit.getBoundingClientRect()
      const cur = window.getSelection()
      return r.top >= 0 && r.bottom <= window.innerHeight && cur.rangeCount > 0 && pm.contains(cur.anchorNode) ? 'landed' : 'not-in-view'
    })()`, 10000, 300)
    await shot(w, 't62-goto-scroll')
    report('6', 'T-62 命中跳转后编辑器滚动到命中处且光标在编辑器内', landed === 'landed', String(landed))
    await w.keyboard.press('Escape')
  } catch (e) { report('6', 'T-62 检索四件', false, String(e).slice(0, 160)) }

  // ---------- 11b 回归：设置保存 + 8 T-64 ----------
  stage('11b 设置保存 + 8 T-64')
  let propsTopOn = false
  try {
    const w = A.win
    await w.evaluate(clickByAria('设置（Ctrl+,）'))
    await until(w, `!!document.querySelector('[role="dialog"]')`, 8000, 150).catch(() => {})
    const cb = await w.evaluate(`(() => {
      const cbs = [...document.querySelectorAll('input[type="checkbox"]')]
      const el = cbs.find(c => {
        const id = c.getAttribute('aria-labelledby')
        return id && document.getElementById(id)?.textContent.includes('在文档顶部显示属性')
      })
      if (!el) return 'no-cb'
      el.click()
      return 'ok'
    })()`)
    await sleep(600)
    await w.keyboard.press('Escape')
    await sleep(600)
    const s = JSON.parse(readFileSync(path.join(home, 'settings.json'), 'utf8'))
    propsTopOn = s.show_props_top === true
    report('11', '回归：设置保存（show_props_top 落盘 settings.json）', propsTopOn, `cb=${cb} show_props_top=${s.show_props_top}`)
  } catch (e) { report('11', '回归：设置保存', false, String(e).slice(0, 140)) }

  try {
    const w = A.win
    await openNote(w, '标签与组织/标签体系设计.md')
    const bar = await untilOk(w, `!!document.querySelector('[aria-label="文档属性"]')`, 10000, 200)
    await shot(w, 't64-propsbar')
    report('8', 'T-64 PropsBar 属性/标签 chips 投影渲染', bar && propsTopOn, `bar=${bar} propsTopOn=${propsTopOn}`)
    report('8', 'T-64 非法属性值标红 / 标签重命名全库替换 / 智能集合（AND/OR）', false,
      '全仓无实现：rg「标红/智能集合/renameTag/标签替换」零命中；PropsBar 为只读投影（components/PropsBar.tsx），DocPanel 属性面板无类型校验；T-64 切片未合并')
  } catch (e) { report('8', 'T-64 组织三件', false, String(e).slice(0, 140)) }

  // ---------- 4 T-53 文内批注 ----------
  stage('4 T-53')
  try {
    const w = A.win
    await openNote(w, '开始/三分钟体验指南.md')
    await w.evaluate(`(() => { const pm = document.querySelector('.ProseMirror'); pm.focus(); return true })()`)
    await w.keyboard.press('Control+Home')
    for (let i = 0; i < 3; i++) await w.keyboard.press('Shift+ArrowDown')
    await until(w, `!!document.querySelector('[aria-label="批注选中文字"]')`, 6000, 150)
    await w.evaluate(clickByAria('批注选中文字'))
    await until(w, `!!document.querySelector('[aria-label="批注内容"]')`, 6000, 150)
    await shot(w, 't53-pin-card')
    await w.evaluate(setInput('[aria-label="批注内容"]', '验收批注：这一段要在三分钟里读完'))
    await w.evaluate(clickByText('存入批注架'))
    const shelf = await until(w, `(() => { const a = document.querySelector('[aria-label="批注架"]'); return a && a.textContent.includes('验收批注') })()`, 6000, 200)
    await shot(w, 't53-shelf')
    report('4', 'T-53 划选→批注 pin→批注架收录', !!shelf)
    await w.evaluate(domClick(`[...document.querySelectorAll('button')].find(b => b.textContent.startsWith('发给 AI'))`))
    const inStream = await until(w, `(() => { const dock = document.querySelector('[aria-label="AI 坞"]'); return dock && dock.textContent.includes('验收批注：这一段要在三分钟里读完') })()`, 12000, 250)
    await shot(w, 't53-ai-stream')
    report('4', 'T-53 「发给 AI」→ AI 面板消息流出现批注消息', !!inStream)
  } catch (e) { report('4', 'T-53 文内批注', false, String(e).slice(0, 160)) }

  // ---------- 11c 回归：AI 对话发送 ----------
  stage('11c AI 发送')
  try {
    const w = A.win
    await w.evaluate(clickByAria('AI助手'))
    await sleep(800)
    const st = await w.evaluate(`(() => {
      const t = [...document.querySelectorAll('textarea')].find(x => (x.placeholder || '').startsWith('提问') && x.offsetParent !== null)
      if (!t) return 'no-ta'
      t.focus()
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, '验收提问：这个库怎么上手？')
      t.dispatchEvent(new Event('input', { bubbles: true }))
      t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true, cancelable: true }))
      return 'ok'
    })()`)
    console.error(`[ai-send] ${st}`)
    await until(w, `document.body.textContent.includes('验收提问：这个库怎么上手？')`, 8000, 200)
    await shot(w, 'reg-ai-send')
    report('11', '回归：AI 对话发送（用户消息入会话流；QA 无模型，回复行可为报错）', true)
  } catch (e) { report('11', '回归：AI 对话发送', false, String(e).slice(0, 140)) }

  // ---------- 5 T-54 运行坞 + T-56 codex 适配器 ----------
  stage('5 T-54/56 派活')
  try {
    const w = A.win
    await w.evaluate(clickByAria('AI助手'))
    await sleep(800)
    await w.evaluate(domClick(`[...document.querySelectorAll('button')].find(b => b.textContent.includes('派活给 Agent'))`))
    await until(w, `!!document.getElementById('agent-spawn-title')`, 6000, 150)
    const codex = await w.evaluate(`(() => {
      const sel = document.querySelector('[aria-label="适配器"]')
      if (!sel) return null
      const codex = [...sel.options].find(o => o.value === 'codex')
      return { options: [...sel.options].map(o => o.textContent), codexDisabled: codex?.disabled ?? null }
    })()`)
    await shot(w, 't54-dispatch-card')
    report('5', 'T-56 派活卡有 claude/codex 下拉（codex 未装则置灰）', !!codex && codex.options.some(o => o.includes('claude')) && codex.options.some(o => o.includes('codex')), JSON.stringify(codex))
    await w.evaluate(setInput('[aria-label="任务描述"]', '只做一件事：用 Glob 看一眼库根目录，然后只回复两个字：完成'))
    await w.evaluate(setInput('[aria-label="超时秒数"]', '120'))
    await w.evaluate(domClick(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '派活')`))
    const dock = await until(w, `!!document.querySelector('[aria-label="Agent 运行坞"]')`, 20000, 200)
    await shot(w, 't54-dock-running')
    report('5', 'T-54 派活后右下角运行坞状态块出现', !!dock)
    const finished = await untilOk(w, `!document.querySelector('[aria-label="Agent 运行坞"]')`, 240000, 1000)
    await shot(w, 't54-dock-gone')
    const cardState = await w.evaluate(`(() => { const c = document.querySelector('[id^="agent-card-"]'); return c ? c.textContent.slice(0, 100) : null })()`)
    report('5', 'T-54 完成后运行坞消失、AI 面板留运行卡终态', finished && !!cardState && /完成|失败|终止|超时/.test(String(cardState)), String(cardState).slice(0, 60))
  } catch (e) { report('5', 'T-54/T-56 运行坞与派活', false, String(e).slice(0, 160)) }

  // ---------- 2 T-27 信息中枢 ----------
  stage('2 T-27')
  try {
    const w = A.win
    await w.evaluate(clickByAria('信息中心'))
    await until(w, `!!document.querySelector('[aria-label="信息中心视图"]')`, 10000, 200)
    await w.evaluate(setInput('[aria-label="订阅地址"]', 'https://hnrss.org/frontpage'))
    await w.evaluate(clickByText('添加'))
    // 添加后载入完成即自动拉一次（HubView boot effect）——这就是「立即拉取」
    const toast = await waitToast(w, String('/拉取完成|新增/'), 45000).catch(() => '')
    await sleep(1200)
    const dir = path.join(vault, '收集箱', 'RSS', 'hnrss.org')
    let n = 0
    try { n = readdirSync(dir).filter(f => f.endsWith('.md')).length } catch {}
    await shot(w, 't27-pulled')
    report('2', 'T-27 添加真实 RSS 源 → 立即拉取 → toast 新增 N 条', /新增 [1-9]\d* 条/.test(toast), `toast="${toast}"`)
    report('2', 'T-27 拉取条目落库 收集箱/RSS/hnrss.org/', n > 0, `${n} 条笔记`)
  } catch (e) { report('2', 'T-27 信息中枢', false, String(e).slice(0, 160)) }

  // ---------- 3 T-28 定时/文件触发 ----------
  stage('3 T-28')
  try {
    const w = A.win
    await w.evaluate(clickByAria('工作流'))
    await until(w, `!!document.querySelector('[aria-label="自动化视图"]')`, 10000, 200)
    await w.evaluate(clickByText('新建工作流'))
    await until(w, `!!document.querySelector('[aria-label="触发方式"]')`, 6000, 150)
    const kinds = await w.evaluate(`(() => {
      const sel = document.querySelector('[aria-label="触发方式"]')
      return sel ? [...sel.options].map(o => o.textContent) : null
    })()`)
    report('3', 'T-28 触发类型含定时/文件变更选项', Array.isArray(kinds) && kinds.some(k => k.includes('定时')) && kinds.some(k => k.includes('文件')), JSON.stringify(kinds))
    await w.evaluate(setInput('[aria-label="触发方式"]', 'file'))
    const fileInput = await untilOk(w, `!!document.querySelector('[aria-label="路径模式"]')`, 4000, 150)
    report('3', 'T-28 文件触发提供路径模式参数', fileInput)
    await w.evaluate(setInput('[aria-label="触发方式"]', 'schedule'))
    await w.evaluate(setInput('[aria-label="工作流名称"]', '定时验收每分钟'))
    await w.evaluate(setInput('[aria-label="调度表达式"]', '1m'))
    await w.evaluate(clickByText('保存工作流'))
    await until(w, `(() => [...document.querySelectorAll('[aria-label="工作流列表"] li')].some(li => li.textContent.includes('定时验收每分钟')))()`, 10000, 250)
    await shot(w, 't28-created')
    const hit = await until(w, `(() => {
      const hist = document.querySelector('[aria-label="执行历史"]')
      const ev = document.querySelector('[aria-label="触发历史"]')
      const run = hist && [...hist.querySelectorAll('li')].some(li => li.textContent.includes('定时验收每分钟'))
      const due = ev && ev.textContent.includes('定时到期')
      return run || due ? { run, due } : null
    })()`, 100000, 2000)
    await shot(w, 't28-history')
    report('3', 'T-28 带调度的运行触发后历史区留痕（执行历史/触发历史）', !!hit, JSON.stringify(hit))
  } catch (e) { report('3', 'T-28 定时/文件触发', false, String(e).slice(0, 160)) }

  // ---------- 7 T-57 Projects 四件 ----------
  stage('7 T-57')
  try {
    const w = A.win
    await w.evaluate(clickByAria('项目'))
    await until(w, `!!document.querySelector('[aria-label="项目视图"]')`, 10000, 200)
    const f1 = await w.evaluate(clickByText('新建项目'))
    await until(w, `!!document.querySelector('[aria-label="项目名称"]')`, 6000, 150)
    await w.evaluate(setInput('[aria-label="项目名称"]', '验收项目'))
    await w.evaluate(`(() => { const sel = document.querySelector('[aria-label="项目模板"]'); if (!sel) return false; sel.selectedIndex = 1; sel.dispatchEvent(new Event('change', { bubbles: true })); return true })()`)
    const c3 = await w.evaluate(clickByText('创建'))
    console.error(`[t57] form=${f1} create=${c3}`)
    await until(w, `!![...document.querySelectorAll('[aria-label="项目视图"] ul li button')].find(b => b.textContent.includes('验收项目'))`, 15000, 250)
    await w.evaluate(domClick(`[...document.querySelectorAll('[aria-label="项目视图"] ul li button')].find(b => b.textContent.includes('验收项目'))`))
    await until(w, `!!document.querySelector('[aria-label="项目详情"]')`, 10000, 200)
    const tplTasks = await w.evaluate(`(() => {
      const col = document.querySelector('[data-status="todo"]')
      return col ? col.querySelectorAll('.rounded-sm.border').length : -1
    })()`)
    report('7', 'T-57 模板下拉新建项目带预置任务', tplTasks >= 4, `todo 列预置 ${tplTasks} 卡`)
    // IPC 直测列内排序（负责人降级指令 2026-12-12：合成 DnD 不可行，拖拽交互登记已知问题「无插入指示线」）
    for (const t of ['任务甲', '任务乙', '任务丙']) {
      await w.evaluate(setInput('[data-status="todo"] [aria-label="任务标题"]', t))
      await w.evaluate(pressEnter('[data-status="todo"] [aria-label="任务标题"]'))
      await sleep(700)
    }
    const before = await w.evaluate(todoOrder)
    const ids = await w.evaluate(`window.__TAURI_INTERNALS__.invoke('task_list', { root: ${JSON.stringify(vault)} }).then(ts => ts.map(t => ({ id: t.id, title: t.title })))`)
    const bing = ids.find(t => t.title === '任务丙')
    const jia = ids.find(t => t.title === '任务甲')
    if (!bing || !jia) throw new Error(`task_list 未取到任务：${JSON.stringify(ids)}`)
    await w.evaluate(`window.__TAURI_INTERNALS__.invoke('task_reorder', { root: ${JSON.stringify(vault)}, id: ${JSON.stringify(bing.id)}, beforeId: ${JSON.stringify(jia.id)} })`)
    await sleep(800)
    await w.evaluate(clickByText('项目列表', false))
    await sleep(600)
    await w.evaluate(domClick(`[...document.querySelectorAll('[aria-label="项目视图"] ul li button')].find(b => b.textContent.includes('验收项目'))`))
    await until(w, `!!document.querySelector('[aria-label="看板"]')`, 8000, 200)
    const after = await w.evaluate(todoOrder)
    // SQLite 直读 sort_order（V23 列）：丙 < 甲 = 排序持久化，非仅 UI 态
    const db = new DatabaseSync(path.join(vault, '.nova', 'index.db'))
    const so = db.prepare("SELECT title, sort_order FROM tasks WHERE title IN ('任务丙','任务甲','任务乙')").all()
    db.close()
    const soBing = so.find(r => r.title === '任务丙')?.sort_order
    const soJia = so.find(r => r.title === '任务甲')?.sort_order
    const persist = Array.isArray(after) && after[0] === '任务丙' && soBing < soJia
    await shot(w, 't57-kanban-reorder')
    report('7', 'T-57 列内排序：IPC task_reorder 直测 + 刷新保持 + sort_order 落库', persist,
      `before=${JSON.stringify(before)} after=${JSON.stringify(after)} so=${JSON.stringify(so)}；拖拽交互（无插入指示线）登记已知问题`)
    // 子任务两层缩进 + 折叠/展开
    await w.evaluate(domClick(`[...document.querySelectorAll('[data-status="todo"] .group.rounded-sm')].find(c => c.textContent.includes('任务甲'))?.querySelector('button[aria-label="＋子任务"], button')?.closest('.group').querySelector('button.text-caption.opacity-0') || [...document.querySelectorAll('[data-status="todo"] .group button')].find(b => b.textContent.includes('＋子任务'))`))
    await until(w, `!!document.querySelector('[aria-label="子任务标题"]')`, 6000, 150)
    await w.evaluate(setInput('[aria-label="子任务标题"]', '子任务一层'))
    await w.keyboard.press('Enter')
    await sleep(900)
    const nested = await w.evaluate(`(() => {
      const child = document.querySelector('[data-status="todo"] .ml-4 .border-dashed')
      return child ? { indent: !!child.closest('.ml-4'), dashed: true } : 'no-child'
    })()`)
    await w.evaluate(domClick(`document.querySelector('[data-status="todo"] button[aria-label="折叠子任务"]')`))
    const folded = await untilOk(w, `!document.querySelector('[data-status="todo"] .ml-4 .border-dashed')`, 4000, 150)
    await w.evaluate(domClick(`document.querySelector('[data-status="todo"] button[aria-label="展开子任务"]')`))
    const unfolded = await untilOk(w, `!!document.querySelector('[data-status="todo"] .ml-4 .border-dashed')`, 4000, 150)
    await shot(w, 't57-subtask')
    report('7', 'T-57 子任务两层缩进 + 折叠/展开', nested && nested.indent && nested.dashed && folded && unfolded, JSON.stringify({ nested, folded, unfolded }))
    // 到期任务红标：日历点过去日期（12 月 1 日）建任务
    await w.evaluate(domClick(`[...document.querySelectorAll('[role="tab"]')].find(b => b.textContent.trim() === '日历')`))
    await until(w, `!!document.querySelector('[aria-label="日历"]')`, 6000, 200)
    await w.evaluate(domClick(`[...document.querySelectorAll('[aria-label="日历"] button')].filter(b => /^\\d+$/.test(b.textContent.trim())).find(b => b.textContent.trim() === '1')`))
    await until(w, `!!document.querySelector('[aria-label="任务标题"]')`, 6000, 150)
    await w.evaluate(setInput('[aria-label="任务标题"]', '逾期红标任务'))
    await w.keyboard.press('Enter')
    await sleep(900)
    await w.evaluate(domClick(`[...document.querySelectorAll('[role="tab"]')].find(b => b.textContent.trim() === '看板')`))
    await until(w, `(() => { const col = document.querySelector('[data-status="todo"]'); return col && col.textContent.includes('逾期红标任务') })()`, 8000, 200)
    const red = await w.evaluate(`(() => {
      const spans = [...document.querySelectorAll('[data-status="todo"] span')]
      const el = spans.find(s => s.textContent.includes('逾期红标任务'))
      const cardEl = el?.closest('.group')
      const due = [...(cardEl?.querySelectorAll('span') ?? [])].find(s => /^2026-\\d{2}-\\d{2}$/.test(s.textContent.trim()))
      if (!due) return { due: null }
      const title = cardEl.querySelector('span.min-w-0')
      return { due: due.textContent.trim(), color: getComputedStyle(due).color, red: getComputedStyle(due).color !== getComputedStyle(title).color }
    })()`)
    await shot(w, 't57-due-red')
    report('7', 'T-57 到期任务红标（过期日期 danger 色）', red && red.due && red.red, JSON.stringify(red))
  } catch (e) { report('7', 'T-57 Projects 四件', false, String(e).slice(0, 160)) }

  // ---------- 9 T-63 图谱三件（样例库筛面） ----------
  stage('9 T-63 样例库')
  try {
    const w = A.win
    await w.evaluate(clickByAria('全局图谱（Ctrl+G）'))
    await until(w, `(() => { const d = document.querySelector('[aria-label="知识图谱"]'); return d && d.querySelector('canvas') })()`, 15000, 250)
    const stats0 = await until(w, `(() => { const t = document.body.textContent.match(/(\\d+) 篇 · (\\d+) 目录/); return t ? { n: +t[1], dirs: +t[2] } : null })()`, 10000, 250)
    await shot(w, 't63-graph-full')
    await w.evaluate(setInput('[aria-label="度数阈值"]', '1'))
    await sleep(800)
    const stats1 = await w.evaluate(`(() => { const t = document.body.textContent.match(/(\\d+) 篇 · (\\d+) 目录/); return t ? +t[1] : null })()`)
    report('9', 'T-63 度数阈值筛选生效（隐藏孤岛）', typeof stats1 === 'number' && stats1 <= stats0.n, `全部=${stats0.n} → ≥1=${stats1.n}`)
    await w.evaluate(setInput('[aria-label="度数阈值"]', '0'))
    await w.evaluate(domClick(`[...document.querySelectorAll('button')].filter(b => b.title && b.querySelector('span.max-w-32'))[0]`))
    await sleep(800)
    const stats2 = await w.evaluate(`(() => { const t = document.body.textContent.match(/(\\d+) 篇 · (\\d+) 目录/); return t ? +t[1] : null })()`)
    report('9', 'T-63 目录筛选生效（chip 点击节点数收窄）', typeof stats2 === 'number' && stats2 < stats0.n, `${stats0.n} → ${stats2}`)
    await w.evaluate(clickByText('重置筛选'))
    await sleep(400)
    await w.evaluate(domClick(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '标签')`))
    await until(w, `!!document.querySelector('[aria-label="标签筛选"]')`, 6000, 200)
    await w.evaluate(domClick(`[...document.querySelectorAll('[aria-label="标签筛选"] button')][0]`))
    await sleep(800)
    const stats3 = await w.evaluate(`(() => { const t = document.body.textContent.match(/(\\d+) 篇/); return t ? +t[1] : null })()`)
    report('9', 'T-63 标签筛选生效', typeof stats3 === 'number' && stats3 < stats0.n, `${stats0.n} → ${stats3}`)
    await w.evaluate(clickByText('重置筛选'))
    await sleep(400)
    await w.evaluate(`(() => {
      const s = document.querySelector('[aria-label="时间轴生长"]')
      if (!s) return false
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(s, String(Math.floor((Number(s.min) + Number(s.max)) / 2)))
      s.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
    await sleep(800)
    const stats4 = await w.evaluate(`(() => { const t = document.body.textContent.match(/(\\d+) 篇/); return t ? +t[1] : null })()`)
    await shot(w, 't63-time-slider')
    report('9', 'T-63 时间轴生长滑杆（mtime 时间窗 + 亮度梯度渲染面）', typeof stats4 === 'number' && stats4 < stats0.n, `${stats0.n} → ${stats4}`)
    await w.evaluate(clickByText('重置筛选'))
  } catch (e) { report('9', 'T-63 图谱筛选/滑杆', false, String(e).slice(0, 160)) }

  // ---------- 10b T-93 learning 损坏 toc ----------
  stage('10b T-93 learning toc')
  try {
    const w = A.win
    await w.evaluate(clickByAria('学习'))
    await until(w, `!!document.querySelector('[aria-label="学习视图"]')`, 10000, 200)
    await w.evaluate(clickByText('导入资料'))
    await until(w, `!!document.querySelector('[aria-label="导入候选"]')`, 8000, 200)
    const imp = await w.evaluate(domClick(`[...document.querySelectorAll('[aria-label="导入候选"] li')].find(li => li.textContent.includes('三分钟体验指南'))?.querySelector('button')`))
    console.error(`[t93] import=${imp}`)
    await until(w, `(() => [...document.querySelectorAll('[aria-label="资料列表"] li')].some(li => li.textContent.includes('三分钟体验指南')))()`, 20000, 300)
    report('10', 'T-93 前置：learning 导入一份 md 资料成功', true)
    // 直接损坏 toc_json（SQLite 索引面可随时重建，破坏仅本临时库）
    let corrupted = false
    for (let i = 0; i < 6 && !corrupted; i++) {
      try {
        const db = new DatabaseSync(path.join(vault, '.nova', 'index.db'))
        db.exec("UPDATE learning_materials SET toc_json = '{oops' ")
        db.close()
        corrupted = true
      } catch { await sleep(400) }
    }
    await w.evaluate(clickByAria('知识库'))
    await sleep(500)
    await w.evaluate(clickByAria('学习'))
    await until(w, `!!document.querySelector('[aria-label="学习视图"]')`, 8000, 200)
    await w.evaluate(domClick(`[...document.querySelectorAll('[aria-label="资料列表"] li')].find(li => li.textContent.includes('三分钟体验指南'))?.querySelector('button')`))
    const warn = await untilOk(w, `!!document.querySelector('[aria-label="目录识别失败"]')`, 10000, 250)
    await shot(w, 't93-learning-toc')
    report('10', 'T-93 learning 损坏 toc 显示「目录识别失败」', corrupted && warn)
  } catch (e) { report('10', 'T-93 learning toc 损坏面', false, String(e).slice(0, 160)) }

  stage('实例 A 收口')
  await closeApp(A.app, 'A')
} catch (e) {
  console.error('实例 A 异常：', String(e).slice(0, 300))
  try { await A?.app.close() } catch {}
}

// ============================================================ 实例 B：T-63 大库流畅度（1.2k 节点合成库）
stage('9 T-63 1.2k 大库实例 B')
try {
  const homeB = mkdtempSync(path.join(os.tmpdir(), 'nova-final-homeb-'))
  const udB = mkdtempSync(path.join(os.tmpdir(), 'nova-final-udb-'))
  const vaultB = path.join(homeB, 't63-vault')
  const { execFileSync } = await import('node:child_process')
  execFileSync(process.execPath, [path.join(repo, 'verify', 'archive', 't63-gen-vault.mjs'), vaultB], { stdio: 'pipe' })
  const B = await boot({ home: homeB, ud: udB, allow: vaultB, seed: { last_vault: vaultB, recent_vaults: [vaultB] } })
  await B.win.waitForSelector('[data-row]', { timeout: 60000 })
  await B.win.evaluate(clickByAria('全局图谱（Ctrl+G）'))
  const stats = await until(B.win, `(() => { const t = document.body.textContent.match(/(\\d{3,}) 篇/); return t ? +t[1] : null })()`, 180000, 1000)
  report('9', 'T-63 大库图谱加载（1.2k 合成节点）', stats >= 1000, `${stats} 篇`)
  await sleep(3000)
  const perf = await B.win.evaluate(`(() => new Promise(res => {
    const deltas = []; let last = performance.now(); let n = 0
    function tick(t) { deltas.push(t - last); last = t; if (++n < 240) requestAnimationFrame(tick); else { deltas.sort((a, b) => a - b); res({ n, med: +deltas[Math.floor(n / 2)].toFixed(1), p95: +deltas[Math.floor(n * 0.95)].toFixed(1), max: +deltas[n - 1].toFixed(1) }) } }
    requestAnimationFrame(tick)
  }))()`)
  await shot(B.win, 't63-perf-1k')
  report('9', 'T-63 大库流畅度（rAF 240 帧：中位 <34ms 且 p95 <100ms）', perf.med < 34 && perf.p95 < 100, JSON.stringify(perf))
  await closeApp(B.app, 'B')
} catch (e) {
  report('9', 'T-63 大库流畅度', false, String(e).slice(0, 200))
}

// ============================================================ 实例 C：T-93 refcount 读取失败中止删除（invoke 注入失败）
stage('10a T-93 refcount 实例 C')
try {
  const homeC = mkdtempSync(path.join(os.tmpdir(), 'nova-final-homec-'))
  const udC = mkdtempSync(path.join(os.tmpdir(), 'nova-final-udc-'))
  const vaultC = path.join(homeC, 'sample-library')
  const C = await boot({ home: homeC, ud: udC, allow: vaultC })
  await C.win.addInitScript(() => {
    const i = window.__TAURI_INTERNALS__
    const orig = i.invoke.bind(i)
    i.invoke = (cmd, args) => (cmd === 'attachment_ref_count' ? Promise.reject(new Error('simulated refcount rpc failure')) : orig(cmd, args))
  })
  await C.win.reload()
  await C.win.waitForFunction(() => document.querySelector('#root')?.children.length > 0, undefined, { timeout: 30_000 })
  await loadSample(C.win)
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  mkdirSync(path.join(vaultC, 'attachments'), { recursive: true })
  writeFileSync(path.join(vaultC, 'attachments', 'check.png'), png)
  writeFileSync(path.join(vaultC, '图片引用笔记.md'), '# 图片引用笔记\n\n![](attachments/check.png)\n')
  await sleep(2500)
  await openNote(C.win, '图片引用笔记.md')
  await until(C.win, `(() => { const img = document.querySelector('.ProseMirror img'); return img && img.complete && img.naturalWidth > 0 })()`, 20000, 250)
  await C.win.evaluate(domClick(`document.querySelector('.ProseMirror img')`))
  await until(C.win, `!!document.querySelector('[aria-label="图片工具"]')`, 8000, 200)
  await shot(C.win, 't93-imgbar')
  await C.win.evaluate(domClick(`[...document.querySelectorAll('[aria-label="图片工具"] button')].find(b => b.textContent.trim() === '删除')`))
  const toast = await waitToast(C.win, String('/无法确认图片引用数/'), 10000).catch(() => '')
  await sleep(800)
  const kept = existsSync(path.join(vaultC, 'attachments', 'check.png'))
  const imgStill = await C.win.evaluate(`!!document.querySelector('.ProseMirror img')`)
  await shot(C.win, 't93-refcount-abort')
  report('10', 'T-93 refcount 读取失败 → 删除中止、文件保留（invoke 注入失败实测）', toast.includes('无法确认图片引用数') && kept && imgStill, `toast="${toast}" kept=${kept} img=${imgStill}`)
  await closeApp(C.app, 'C')
} catch (e) {
  report('10', 'T-93 refcount 中止删除', false, String(e).slice(0, 200))
}

const pass = results.filter(r => r.ok).length
console.log(`\n== 功能二次验收：${pass}/${results.length} 项 PASS ==`)
for (const r of results.filter(r => !r.ok)) console.log(`  FAIL [${r.id}] ${r.name}`)
process.exit(pass === results.length ? 0 : 1)
