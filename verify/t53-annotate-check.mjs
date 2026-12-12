// T-53 文内批注 交互流实测（路线 1，实现方声明不作数，以本脚本实测为准）：
// 划选正文 → 边缘「批注」pin → FloatCard 输入 → 批注架侧条（两条，删一条）→ Ctrl+Shift+M 呼出
// →「发给 AI」→ 右坞收到「关于《批注靶》的批注：」消息（逐条 摘录→批注）。
// 运行：node verify/t53-annotate-check.mjs   （需 desktop/out 与 D:/navo-target-qa/debug/nova-core.exe）
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync, existsSync } from 'node:fs'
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

const home = mkdtempSync(path.join(os.tmpdir(), 'nova-t53-home-'))
const vault = path.join(home, 'sample-library')
mkdirSync(vault, { recursive: true })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const results = []
const report = (name, ok, extra = '') => {
  results.push(ok)
  console.log(`${ok ? '✓' : '✗'} ${name}${extra ? ` — ${extra}` : ''}`)
}
const shot = async (win, name) => {
  try { await win.screenshot({ path: path.join(shots, `t53-${name}.png`) }) } catch {}
}


const app = await _electron.launch({
  args: ['--user-data-dir=' + mkdtempSync(path.join(os.tmpdir(), 'nova-t53-ud-')), path.join(desktop, 'out', 'main', 'index.js')],
  cwd: desktop,
  env: { ...process.env, NOVA_CORE_CMD: realCore, NOVA_CORE_ALLOW_ROOT: vault, NOVA_HOME: home },
  executablePath: path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe'),
})
const win = await app.firstWindow()
await win.waitForFunction(() => document.querySelector('#root')?.children.length > 0, undefined, { timeout: 30_000 })
// 预置回环 AI 档案（usable = chat_model 非空 + loopback 免 Key）：configured 门打开，坞会渲染会话流
writeFileSync(
  path.join(home, 'settings.json'),
  JSON.stringify({ active_profile_id: 'qa', ai_profiles: [{ id: 'qa', name: 'QA', base_url: 'http://127.0.0.1:9', chat_model: 'qa-model', embed_model: 'qa-embed' }] }),
)

await win.getByRole('button', { name: '继续' }).click({ timeout: 6000 }).catch(() => {})
await win.getByText('没有笔记？载入示例库先逛逛').click({ timeout: 15_000 })
await win.waitForSelector('[data-row]', { timeout: 30_000 })
await sleep(3500)
// 示例库载入会整目录复制覆盖 vault：靶笔记在载入后写入，靠库监视器入树
writeFileSync(
  path.join(vault, '批注靶.md'),
  '# 批注靶\n\n这是第一段靶子文字，用来划线做批注验证。\n\n这是第二段靶子文字，交给快捷键 Ctrl+Shift+M 呼出。\n',
)
await win.waitForSelector('[data-row][data-path="批注靶.md"]', { timeout: 20_000 })

// 打开靶笔记
await win.locator('[data-row][data-path="批注靶.md"] [role="treeitem"]').first().click({ timeout: 10_000 })

// 过板卡（三分钟上手）会让选区断言分心：直接跳过
await win.getByRole('button', { name: '跳过' }).click({ timeout: 5000 }).catch(() => {})
await sleep(300)

/** 在 .ProseMirror 里选中含 needle 的片段（DOM Range → PM selectionchange 同步），并保住编辑器焦点 */
const selectText = async (needle, len) => {
  await win.evaluate(
    ([n, l]) => {
      const pm = document.querySelector('.ProseMirror')
      const walker = document.createTreeWalker(pm, NodeFilter.SHOW_TEXT)
      let node
      while ((node = walker.nextNode())) {
        const idx = node.textContent.indexOf(n)
        if (idx >= 0) {
          const range = document.createRange()
          range.setStart(node, idx)
          range.setEnd(node, Math.min(idx + l, node.textContent.length))
          const sel = getSelection()
          sel.removeAllRanges()
          sel.addRange(range)
          pm.focus()
          return
        }
      }
      throw new Error('选区目标未找到: ' + n)
    },
    [needle, len],
  )
}

/** 批注输入填写（受控 textarea 的 fill 与渲染存在窗口竞争）：填到「存入批注架」可用为止 */
const fillAnno = async (text) => {
  const save = win.getByRole('button', { name: '存入批注架' })
  for (let i = 0; i < 5; i++) {
    await win.locator('[aria-label="批注内容"]').fill(text)
    await sleep(150)
    if (!(await save.isDisabled())) return
  }
  throw new Error('批注输入未能进入受控状态')
}

// ① 选中第一段 → pin 浮现
await selectText('第一段靶子文字', 6)
const pin = win.locator('[aria-label="批注选中文字"]')
report('选中正文后边缘浮现批注 pin', await pin.waitFor({ state: 'visible', timeout: 5_000 }).then(() => true).catch(() => false))
await shot(win, '1-pin')

// ② 点 pin → FloatCard 输入 → 存入批注架
await pin.click()
const card = win.locator('[aria-labelledby="nova-anno-title"]')
report('点击 pin 弹出批注输入浮卡', await card.waitFor({ state: 'visible', timeout: 5_000 }).then(() => true).catch(() => false))
await fillAnno('这一段要扩写，补个例子')
await win.getByRole('button', { name: '存入批注架' }).click()
const shelf = win.locator('[aria-label="批注架"]')
report('批注架侧条出现且含摘录与批注', await shelf.isVisible({ timeout: 5_000 }).catch(() => false), (await shelf.textContent().catch(() => '') ?? '').slice(0, 60))
await shot(win, '2-shelf')

// ③ 选中第二段（真实三击选段，PM 选区随真实输入同步）→ Ctrl+Shift+M 呼出（快捷键通道）
const para2 = win.locator('.ProseMirror p', { hasText: '第二段靶子文字' })
await para2.click({ clickCount: 3 })
await win.waitForTimeout(400)
await win.keyboard.press('Control+Shift+KeyM')
report('Ctrl+Shift+M 呼出批注浮卡', await card.waitFor({ state: 'visible', timeout: 5_000 }).then(() => true).catch(() => false))
report('呼出的批注锚定当前选中段（摘录=第二段）', ((await card.textContent().catch(() => '')) ?? '').includes('第二段靶子文字'))
await fillAnno('解释这段和上段的关系')
await win.getByRole('button', { name: '存入批注架' }).click()
await win.waitForTimeout(300)
const shelfText = (await shelf.textContent().catch(() => '')) ?? ''
report('第二条批注入架（共 2 条）', shelfText.includes('批注（2）'))

// ④ 删除一条 → 架上剩 1 条
await win.locator('[aria-label="删除批注"]').first().click()
await win.waitForTimeout(300)
report('删除后架上剩 1 条', ((await shelf.textContent().catch(() => '')) ?? '').includes('批注（1）'))
await shot(win, '3-after-delete')

// ⑤ 补回一条再「发给 AI」→ 右坞收到批注消息
await para2.click({ clickCount: 3 })
await win.waitForTimeout(400)
await win.keyboard.press('Control+Shift+KeyM')
await card.waitFor({ state: 'visible', timeout: 5_000 }).catch(() => {})
await fillAnno('解释这段和上段的关系')
await win.getByRole('button', { name: '存入批注架' }).click()
await win.waitForTimeout(300)
await win.getByRole('button', { name: /发给 AI/ }).click()
// 首轮 RAG 一次性确认门（ADR-048，全角逗号文案）先弹：选「暂不，继续纯对话」，之后批注消息进会话流
// 开机时坞表面对 ai_status 的读取可能早于 sidecar 就绪（status 恒 null → configured 门恒关）：
// 与设置对话框同通道补一次刷新，让本次会话流可见
await win.evaluate(() => window.dispatchEvent(new Event('nova:ai-config-changed')))
await sleep(500)
await win.getByRole('button', { name: '暂不，继续纯对话' }).click({ timeout: 8_000 }).catch(() => {})
const okMsg = await win
  .getByText('关于《批注靶》的批注：', { exact: false })
  .first()
  .waitFor({ state: 'visible', timeout: 12_000 })
  .then(() => true)
  .catch(() => false)
await sleep(600)
const dockText = (await win.locator('body').textContent().catch(() => '')) ?? ''
const okSend = okMsg && dockText.includes('这一段要扩写，补个例子')
report('发给 AI：右坞出现批注消息（逐条摘录→批注）', okSend)
await shot(win, '4-sent-to-ai')

await app.close()
console.log(`\n${results.filter(Boolean).length}/${results.length} 通过`)
process.exit(results.every(Boolean) ? 0 : 1)
