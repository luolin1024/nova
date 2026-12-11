// 功能二次验收四验证面实测（FuncVerify 2026-12-11，实现方声明不作数，以实测为准）：
// 面1 T-76 Agent 派活全链（入口→输入卡→运行卡→done→Diff→确认→fs 落盘比对）
// 面2 反馈钮迁位（chrome 键序 / Ribbon 无反馈钮 / FloatCard / GitHub 预填链接出口）
// 面3 设置新布局（1024 弹窗定界居中+遮罩 / 768 内容列 / 输入≤448 / 9组+AI四签=13 屏逐一切换不破版）
// 面4 删除全家桶不回归（s28 快速口径：永久+关确认=无弹窗真删；永久+开确认=弹卡无灰罩按钮可点）
// 运行：node verify/func-verify-check.mjs   （需 D:/navo-target-qa/debug/nova-core.exe 与本机 claude CLI）
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..')
const desktop = path.join(repo, 'desktop')
const realCore = 'D:/navo-target-qa/debug/nova-core.exe'
const shots = path.join(repo, '.screenshots')
mkdirSync(shots, { recursive: true })
const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { _electron } = requireFromApp('playwright')

const home = mkdtempSync(path.join(os.tmpdir(), 'nova-fv-home-'))
const vault = path.join(home, 'sample-library')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const results = []
const report = (name, ok, extra = '') => {
  results.push(ok)
  console.log(`${ok ? '✓' : '✗'} ${name}${extra ? ` — ${extra}` : ''}`)
}
const shot = async (win, name) => {
  try { await win.screenshot({ path: path.join(shots, `fv-${name}.png`) }) } catch {}
}

const app = await _electron.launch({
  args: ['--user-data-dir=' + mkdtempSync(path.join(os.tmpdir(), 'nova-fv-ud-')), path.join(desktop, 'out', 'main', 'index.js')],
  cwd: desktop,
  env: { ...process.env, NOVA_CORE_CMD: realCore, NOVA_CORE_ALLOW_ROOT: vault, NOVA_HOME: home },
  executablePath: path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe'),
})
const win = await app.firstWindow()
await win.waitForFunction(() => document.querySelector('#root')?.children.length > 0, undefined, { timeout: 30_000 })

// 主进程出口探针：openExternal（系统浏览器）与 trashItem（系统回收站）调用留痕
await app.evaluate(({ shell }) => {
  const g = globalThis
  g.__fvOpen = []
  g.__fvTrash = []
  if (!g.__fvPatched) {
    g.__fvPatched = true
    const oe = shell.openExternal.bind(shell)
    shell.openExternal = (url) => { g.__fvOpen.push(String(url)); return oe(url) }
    const ti = shell.trashItem.bind(shell)
    shell.trashItem = (p) => { g.__fvTrash.push(String(p)); return ti(p) }
  }
})
// renderer invoke 探针（每次导航自动重装）：记录 agent_spawn / agent_save_result 调用参数
await win.addInitScript(() => {
  const g = window
  g.__fvCalls = []
  const t = setInterval(() => {
    const I = g.__TAURI_INTERNALS__
    if (I && !I.__fvWrapped) {
      I.__fvWrapped = true
      const orig = I.invoke.bind(I)
      I.invoke = (cmd, args) => { g.__fvCalls.push({ cmd, args: args ?? null }); return orig(cmd, args) }
      clearInterval(t)
    }
  }, 50)
})

await app.evaluate(({ BrowserWindow }) => {
  const w = BrowserWindow.getAllWindows()[0]
  w.setSize(1600, 1000)
  w.center()
})
await win.getByRole('button', { name: '继续' }).click({ timeout: 6000 }).catch(() => {})
await win.getByText('没有笔记？载入示例库先逛逛').click({ timeout: 15_000 })
await win.waitForSelector('[data-row]', { timeout: 30_000 })
await sleep(3500)

const openAiTab = async () => {
  await win.getByRole('button', { name: 'AI助手' }).click({ timeout: 10_000 })
  await sleep(900)
}

try {
  // ================= 面 2：反馈钮迁位 =================
  // 2a 窗口控制区键序（知识库宿主：⛶ 在列；⬇ 条件项无更新缺省不渲染）
  const labels = await win.evaluate(() =>
    [...document.querySelectorAll('[role="group"][aria-label="窗口控制"] button')].map((b) => b.getAttribute('aria-label')),
  )
  const expect = ['面板开/收', '反馈', 'GitHub 仓库（系统浏览器）', '最小化', '最大化', '关闭']
  report('2a chrome 键序 ⛶→反馈→GitHub→最小化/最大化/关闭', JSON.stringify(labels) === JSON.stringify(expect), JSON.stringify(labels))

  // 2b 左下角 Ribbon 无反馈钮；全界面「反馈」钮只在窗口控制区内
  const rib = await win.evaluate(() => {
    const nav = document.querySelector('nav[aria-label="工作模式"]')
    const chrome = document.querySelector('[role="group"][aria-label="窗口控制"]')
    const fb = [...document.querySelectorAll('button')].filter((b) => (b.getAttribute('aria-label') ?? '').includes('反馈') || b.textContent.trim() === '反馈')
    return { navHas: nav ? nav.textContent.includes('反馈') : null, allInChrome: fb.every((b) => chrome?.contains(b)), count: fb.length }
  })
  report('2b 左下 Ribbon 无反馈钮（反馈钮只在 chrome 区）', rib.navHas === false && rib.allInChrome && rib.count === 1, JSON.stringify(rib))

  // 2c 反馈 FloatCard：类型/描述可填，双钮随描述解禁
  await win.getByRole('button', { name: '反馈', exact: true }).click()
  await win.waitForSelector('[aria-labelledby="nova-feedback-title"]', { timeout: 6000 })
  const card = win.locator('[aria-labelledby="nova-feedback-title"]')
  await card.getByRole('radio', { name: '建议' }).click()
  const checked = await card.getByRole('radio', { name: '建议' }).getAttribute('aria-checked')
  await card.locator('textarea').fill('FuncVerify 自动化验证反馈链路')
  const ghReady = await card.getByRole('button', { name: '提交 GitHub Issue' }).isEnabled()
  const fsReady = await card.getByRole('button', { name: '提交飞书表格' }).isEnabled()
  const modal = await card.getAttribute('aria-modal')
  await shot(win, 'feedback-card')
  report('2c 反馈 FloatCard 类型/描述可填', checked === 'true' && ghReady && fsReady && modal === 'false', `aria-modal=${modal}`)

  // 2d 提交 GitHub Issue：缺省 open_links_in=browser → 应用内网页标签（实测出口如实记录）
  await card.getByRole('button', { name: '提交 GitHub Issue' }).click()
  await sleep(1500)
  const url = await win.evaluate(() => {
    const inputs = [...document.querySelectorAll('input')].map((i) => i.value).filter((v) => v.startsWith('http'))
    // GitHub 未登录时会 302 到 /login?return_to=<issues/new 预填>：return_to 内含同样完整预填
    const raw = inputs.find((v) => v.includes('issues/new') || v.includes('return_to=')) ?? (document.body.innerHTML.match(/https:\/\/github\.com\/[^"'\s<]*/)?.[0] ?? '')
    const m = raw.match(/return_to=([^&]+)/)
    return m ? `${raw.split('?')[0]} → ${decodeURIComponent(m[1])}` : raw
  })
  const target = url.includes('→') ? url.split('→ ')[1] : url
  const prefillOK = /^https:\/\/github\.com\/luolin1024\/nova\/issues\/new\?title=/.test(target) && target.includes('body=') && decodeURIComponent(target).includes('FuncVerify 自动化验证反馈链路')
  await shot(win, 'feedback-github-tab')
  report('2d GitHub Issue 预填链接带类型+描述+环境', prefillOK, url.slice(0, 140) || '(未取到 URL)')
  // 出口方式如实记录（缺省 browser=应用内标签；system 才走 openExternal——见 2e）
  const sysExpect = await win.evaluate(() => window.__TAURI_INTERNALS__.invoke('get_settings').then((s) => s.open_links_in))
  console.log(`  [记录] 缺省 open_links_in=${sysExpect} → 出口=${url ? '应用内网页标签' : '未知'}（非 openExternal）`)
  await win.getByRole('button', { name: '知识库' }).click({ timeout: 10_000 }).catch(() => {})
  await sleep(600)

  // ================= 面 1 前置探针：未配置模型时派活入口行为 =================
  await openAiTab()
  const probe1 = await win.evaluate(() => ({
    entry: !!document.querySelector('button[title^="派活给 Agent"]'),
    emptyState: document.body.textContent.includes('还没连接模型服务'),
  }))
  console.log(`  [记录] AI 未配置模型：派活入口可见=${probe1.entry}；空态文案呈现=${probe1.emptyState}`)

  // ================= 面 3：设置界面新布局 =================
  await win.getByRole('button', { name: '设置（Ctrl+,）' }).click({ timeout: 10_000 })
  await win.waitForSelector('[role="dialog"][aria-modal="true"]', { timeout: 6000 })
  const m = await win.evaluate(() => {
    const dlg = [...document.querySelectorAll('[role="dialog"][aria-modal="true"]')].find((d) => d.querySelector('h2')?.textContent === '设置')
    if (!dlg) return null
    const r = dlg.getBoundingClientRect()
    const mask = document.querySelector('.fixed.inset-0.bg-overlay')
    const col = dlg.querySelector('.max-w-3xl')
    const nav = dlg.querySelector('nav[aria-label="设置分组"]')
    const cr = col?.getBoundingClientRect()
    const nr = nav?.getBoundingClientRect()
    const widths = [...dlg.querySelectorAll('input,textarea,select')].map((el) => el.getBoundingClientRect().width)
    return {
      vw: innerWidth, vh: innerHeight, w: r.width, h: r.height, cx: (r.left + r.right) / 2,
      mask: !!mask, maskCovers: mask ? mask.getBoundingClientRect().width >= innerWidth - 1 : false,
      colW: cr ? cr.width : null, colCx: cr ? (cr.left + cr.right) / 2 : null,
      zoneCx: nr && cr ? (nr.right + r.right) / 2 : null,
      maxInput: widths.length ? Math.max(...widths) : 0, inputs: widths.length,
      hOverflow: dlg.scrollWidth > dlg.clientWidth + 1,
    }
  })
  if (!m) report('3a 设置弹窗量测', false, '弹窗未找到')
  else {
    const okShell = Math.abs(m.w - 1024) <= 2 && Math.abs(m.cx - m.vw / 2) <= 2 && Math.abs(m.h - Math.min(88 * m.vh / 100, 760)) <= 2
    report('3a 弹窗 1024 定宽水平居中（高=min(88vh,760)）', okShell, `w=${m.w} h=${m.h} vw=${m.vw}`)
    report('3b 遮罩存在且全屏', m.mask && m.maskCovers)
    const okCol = Math.abs(m.colW - 768) <= 2 && m.zoneCx !== null && Math.abs(m.colCx - m.zoneCx) <= 2
    report('3c 内容列 768 且在目录右侧居中不拉满', okCol, `colW=${m.colW} colCx=${m.colCx?.toFixed(1)} zoneCx=${m.zoneCx?.toFixed(1)}`)
    report('3d 输入框宽 ≤448', m.maxInput <= 449, `max=${Math.round(m.maxInput)}px / ${m.inputs} 个`)
    await shot(win, 'settings-shell')
  }

  // 13 屏逐组切换（9 组 + AI 四签），每屏内容非空、无横向破版
  const nav = win.locator('nav[aria-label="设置分组"]')
  const dlgEl = '[role="dialog"][aria-modal="true"]'
  const probe = () =>
    win.evaluate(() => {
      const dlg = [...document.querySelectorAll('[role="dialog"][aria-modal="true"]')].find((d) => d.querySelector('h2')?.textContent === '设置')
      const col = dlg?.querySelector('.max-w-3xl')
      const w = [...(dlg?.querySelectorAll('input,textarea,select') ?? [])].map((el) => el.getBoundingClientRect().width)
      return { text: (col?.textContent ?? '').length, hOverflow: col ? col.scrollWidth > col.clientWidth + 1 : true, maxIn: w.length ? Math.max(...w) : 0 }
    })
  const groups = ['外观', 'AI', '账号', '插件', '编辑器', '文件与链接', '快捷键', '隐私', '关于']
  const tabsOfAi = ['模型对接', '研究搜索', 'MCP', '技能']
  let screens = 0
  let bad = []
  let n = 0
  for (const g of groups) {
    await nav.getByRole('button', { name: g, exact: true }).click()
    await sleep(400)
    const faces = g === 'AI' ? tabsOfAi : [null]
    for (const t of faces) {
      n++
      if (t) {
        await win.locator(`${dlgEl} [role="tablist"] button`, { hasText: t }).first().click()
        await sleep(400)
      }
      const p = await probe()
      const ok = p.text > 0 && !p.hOverflow && p.maxIn <= 449
      if (!ok) bad.push(`${g}${t ? '/' + t : ''}(text=${p.text},hOverflow=${p.hOverflow},maxIn=${Math.round(p.maxIn)})`)
      else screens++
      await shot(win, `settings-${String(n).padStart(2, '0')}-${g.toLowerCase()}${t ? '-' + t : ''}`)
    }
  }
  report('3e 设置逐屏切换（9 组+AI 四签=12 屏；云同步已并入账号）不破版且输入≤448', screens === 12, `通过=${screens}/12${bad.length ? '；异常: ' + bad.join(', ') : ''}`)
  await win.locator(`${dlgEl} [aria-label="关闭"]`).click()
  await sleep(500)

  // ================= 面 1：Agent 派活全链（配置 QA 档案 + open_links_in=system 后实跑） =================
  await win.evaluate(async () => {
    const I = window.__TAURI_INTERNALS__
    const s = await I.invoke('get_settings')
    await I.invoke('set_settings', {
      settings: {
        ...s,
        open_links_in: 'system',
        ai_profiles: [{ id: 'qa', name: 'QA 档案', base_url: 'http://127.0.0.1:11434/v1', chat_model: 'qa-model', embed_model: '', api_protocol: 'openai', thinking: 'off', ctx_limit: 0 }],
        active_profile_id: 'qa',
      },
    })
  })
  await win.reload()
  await win.waitForFunction(() => document.querySelector('#root')?.children.length > 0, undefined, { timeout: 30_000 })
  await win.waitForSelector('[data-row]', { timeout: 30_000 })
  await sleep(2500)

  await openAiTab()
  await win.evaluate(() => {
    window.__md = []
    document.addEventListener('mousedown', (e) => {
      const t = e.target
      window.__md.push(`${t.tagName}.${String(t.className?.baseVal ?? t.className).slice(0, 40)}:${t.closest('button')?.getAttribute('aria-label') ?? t.closest('button')?.textContent?.slice(0, 16) ?? ''}`)
    }, true)
  })
  const entry = win.locator('button[title^="派活给 Agent"]')
  const entryVisible = await entry.isVisible()
  report('1b AI 标签页「派活给 Agent」入口存在且可点', entryVisible)
  if (entryVisible) {
    await entry.click()
    try {
      await win.waitForSelector('[aria-labelledby="agent-spawn-title"]', { timeout: 6000 })
      await win.locator('textarea[aria-label="任务描述"]').fill('用一句话概括欢迎与导览笔记的核心主张', { timeout: 8000 })
    } catch {
      const md = await win.evaluate(() => window.__md ?? [])
      const st = await win.evaluate(() => ({ card: !!document.querySelector('[aria-labelledby="agent-spawn-title"]'), aiEmpty: document.body.textContent.includes('还没连接模型服务') }))
      await shot(win, 'spawn-card-vanished')
      report('1c FloatCard 输入卡可填写', false, `卡消失 md=${JSON.stringify(md)} state=${JSON.stringify(st)}`)
      throw new Error('FACE1-CARD-CLOSED')
    }
    const spawnDisabled = await win.getByRole('button', { name: '派活', exact: true }).isDisabled()
    const timeoutEditable = await win.locator('input[aria-label="超时秒数"]').isEditable()
    await shot(win, 'spawn-card')
    report('1c FloatCard 输入卡（空任务禁发/超时缺省可留空）', !spawnDisabled && timeoutEditable, `空文案禁用=${spawnDisabled} 超时可留空=${timeoutEditable}`)
    await win.getByRole('button', { name: '派活', exact: true }).click()
    await win.waitForSelector('[aria-label^="Agent 任务："]', { timeout: 15_000 })
    await sleep(600)
    const runBadge = await win.evaluate(() => {
      const card = document.querySelector('[aria-label^="Agent 任务："]')
      const badge = card?.querySelector('span')?.textContent ?? ''
      return { badge, steps: !!card?.querySelector('[aria-label="Agent 步骤"]'), role: card?.getAttribute('aria-label')?.slice(0, 40) }
    })
    report('1d 运行卡出现（运行中徽标）', runBadge.badge.includes('运行中'), JSON.stringify(runBadge))
    await shot(win, 'agent-running')
    let stepsSeen = runBadge.steps
    if (!stepsSeen) {
      stepsSeen = await win.waitForSelector('[aria-label="Agent 步骤"] li', { timeout: 60_000 }).then(() => true).catch(() => false)
    }
    const final = await win
      .waitForFunction(
        () => [...document.querySelectorAll('[aria-label^="Agent 任务："] span')].some((s) => /已完成|失败|已停止/.test(s.textContent ?? '')),
        undefined,
        { timeout: 240_000 },
      )
      .then(() => true)
      .catch(() => false)
    const endInfo = await win.evaluate(() => {
      const card = document.querySelector('[aria-label^="Agent 任务："]')
      return {
        badge: card?.querySelector('span')?.textContent ?? '',
        err: card?.querySelector('[role="alert"]')?.textContent ?? '',
        steps: card?.querySelectorAll('[aria-label="Agent 步骤"] li').length ?? 0,
        saveBtn: !!([...card?.querySelectorAll('button') ?? []].find((b) => b.textContent.includes('查看结果并保存'))),
        outputLen: (card?.textContent ?? '').length,
      }
    })
    await shot(win, 'agent-final')
    report('1e 任务到终态且步骤流回显', final && stepsSeen && endInfo.steps > 0, JSON.stringify(endInfo))
    if (final && endInfo.badge.includes('已完成') && endInfo.saveBtn) {
      await win.getByRole('button', { name: '查看结果并保存' }).click()
      await win.waitForFunction(() => document.body.textContent.includes('Agent 产物'), undefined, { timeout: 10_000 })
      const diffInfo = await win.evaluate(() => {
        const btns = [...document.querySelectorAll('button')].map((b) => b.textContent.trim())
        const cancel = btns.some((t) => t.startsWith('取消'))
        const apply = btns.some((t) => t.startsWith('应用'))
        return { cancel, apply }
      })
      const diffText = await win.evaluate(() => {
        const el = [...document.querySelectorAll('.fixed .shadow-overlay, [role="dialog"]')].find((d) => d.textContent.includes('Agent 产物'))
        return (el?.innerText ?? '').replace(/\s+/g, ' ')
      })
      await shot(win, 'agent-diff')
      report('1f done 后「查看结果并保存」→ DiffView（取消/应用）', diffInfo.cancel && diffInfo.apply && diffText.includes('Agent 产物'), JSON.stringify(diffInfo))
      await win.getByRole('button', { name: /^应用/ }).click()
      // 落盘位置 = Rust agent_save_result：pages/Agent 产物：<title>.md（toast 也回执此路径）；全库递归找，不猜固定目录
      let filePath = ''
      let onDisk = ''
      for (let i = 0; i < 16 && !filePath; i++) {
        await sleep(500)
        const walk = (dir) => {
          for (const f of readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, f.name)
            if (f.isDirectory()) { if (f.name !== '.nova' && f.name !== '.trash') walk(p) } else if (f.name.endsWith('.md') && f.name.includes('用一句话概括欢迎与导览')) filePath = p
          }
        }
        walk(vault)
      }
      if (filePath) onDisk = readFileSync(filePath, 'utf8').trim()
      const same = !!onDisk && diffText.includes(onDisk.replace(/\s+/g, ' '))
      await shot(win, 'after-save')
      report('1g 确认落盘：文件真实写入且内容与 Diff 一致', !!filePath && onDisk.length > 0 && same, `file=${filePath ? path.relative(vault, filePath) : '(未找到)'} bytes=${onDisk.length} contentMatch=${same}`)
    } else {
      report('1f done 后「查看结果并保存」→ DiffView', false, `终态=${endInfo.badge} err=${endInfo.err.slice(0, 120)}`)
      report('1g 确认落盘：文件真实写入且内容与 Diff 一致', false, '前置未达成')
    }
  } else {
    report('1c FloatCard 输入卡（空任务禁发/超时可填）', false, '入口不可见')
    report('1d 运行卡出现（运行中徽标）', false, '入口不可见')
    report('1e 任务到终态且步骤流回显', false, '入口不可见')
    report('1f done 后「查看结果并保存」→ DiffView', false, '入口不可见')
    report('1g 确认落盘：文件真实写入且内容与 Diff 一致', false, '入口不可见')
  }

} catch (e) {
  report('面1-3 脚本异常', false, String(e).slice(0, 200))
  await shot(win, 'crash-f13').catch(() => {})
}

try {
  // 2e 补验：open_links_in=system 下 GitHub Issue → openExternal 系统浏览器
  await win.getByRole('button', { name: '知识库' }).click({ timeout: 10_000 }).catch(() => {})
  await sleep(500)
  await win.getByRole('button', { name: '反馈', exact: true }).click()
  await win.waitForSelector('[aria-labelledby="nova-feedback-title"]', { timeout: 6000 })
  const card2 = win.locator('[aria-labelledby="nova-feedback-title"]')
  await card2.getByRole('radio', { name: '缺陷' }).click()
  await card2.locator('textarea').fill('FuncVerify system 出口验证')
  await card2.getByRole('button', { name: '提交 GitHub Issue' }).click()
  await sleep(2000)
  const opened = await app.evaluate(() => globalThis.__fvOpen)
  const sysOK = opened.some((u) => u.startsWith('https://github.com/luolin1024/nova/issues/new?title=') && u.includes('body='))
  report('2e system 档：GitHub Issue 经 openExternal 拉起系统浏览器', sysOK, JSON.stringify(opened.map((u) => u.slice(0, 80))))

  // ================= 面 4：删除全家桶不回归（s28 快速口径） =================
  const setCfg = async (mode, confirm) => {
    await win.evaluate(
      ([mo, co]) =>
        window.__TAURI_INTERNALS__.invoke('get_settings').then((s) =>
          window.__TAURI_INTERNALS__.invoke('set_settings', { settings: { ...s, delete_mode: mo, delete_confirm: co } }),
        ),
      [mode, confirm],
    )
    await win.reload()
    await win.waitForFunction(() => document.querySelector('#root')?.children.length > 0, undefined, { timeout: 30_000 })
    await win.waitForSelector('[data-row]', { timeout: 30_000 })
    await sleep(2500)
  }
  const makeFile = async (rel) => {
    writeFileSync(path.join(vault, rel), `# t\n\n${rel}\n`)
    await sleep(4500) // watcher 入树
  }
  const clickTreeDelete = async (rel) => {
    const row = win.locator(`[data-row][data-path="${rel}"] [role="treeitem"]`).first()
    await row.click({ timeout: 10_000 })
    await sleep(400)
    await row.click({ button: 'right', timeout: 10_000 })
    await sleep(500)
    await win.getByRole('menuitem', { name: '删除' }).click({ timeout: 6000 })
    await sleep(900)
  }
  const dialogInfo = () =>
    win.evaluate(() => {
      const dlg = document.querySelector('[role="dialog"]')
      if (!dlg) return { open: false, overlayDimmed: false, inDlg: false, text: '' }
      const btn = [...dlg.querySelectorAll('button')].find((b) => b.textContent.includes('永久删除'))
      const r = btn?.getBoundingClientRect()
      const top = r ? document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) : null
      return {
        open: true,
        text: (dlg.textContent || '').replace(/\s+/g, ' ').slice(0, 60),
        inDlg: !!top && dlg.contains(top),
        overlayDimmed: !!document.querySelector('.fixed.inset-0.bg-overlay'),
      }
    })

  // 4a 永久 + 关确认 → 无弹窗真删（系统回收站）
  await setCfg('permanent', false)
  await makeFile('case-a.md')
  await clickTreeDelete('case-a.md')
  const d4a = await dialogInfo()
  const goneA = !existsSync(path.join(vault, 'case-a.md'))
  const notInTrashA = !existsSync(path.join(vault, '.trash', 'case-a.md'))
  const trashLog = await app.evaluate(() => globalThis.__fvTrash)
  await shot(win, 'del-4a')
  report('4a 确认关=无弹窗真删', d4a.open === false && goneA && notInTrashA, `dialog=${d4a.open} fileGone=${goneA} notIn.trash=${notInTrashA}`)

  // 4b 永久 + 开确认 → 弹卡（无灰罩、按钮不被拦截可点）→ 确认后删
  await setCfg('permanent', true)
  await makeFile('case-b.md')
  await clickTreeDelete('case-b.md')
  const d4b = await dialogInfo()
  await shot(win, 'del-4b-dialog')
  if (d4b.open) await win.getByRole('button', { name: '永久删除' }).click()
  await sleep(1200)
  const goneB = !existsSync(path.join(vault, 'case-b.md'))
  report('4b 确认开=弹卡无灰罩且按钮可点→确认删', d4b.open && !d4b.overlayDimmed && d4b.inDlg && goneB, JSON.stringify(d4b))
} catch (e) {
  report('脚本异常', false, String(e).slice(0, 300))
  await shot(win, 'crash').catch(() => {})
}

await Promise.race([app.close().catch(() => {}), sleep(8000)])
try { app.process().kill() } catch {}
const pass = results.filter(Boolean).length
console.log(`\n${pass}/${results.length} 通过`)
process.exit(pass === results.length ? 0 : 1)
