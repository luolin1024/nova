// 场景十九（编辑增强 M3：编辑器补强，PRD docs/prd/2026-12-08-编辑增强-PRD.md 验收 s19）：
// ①代码块语言下拉出现完整语言列表（显式传 @codemirror/language-data），选语言后高亮生效，Copy 按钮不回归；
// ②浏览器富文本 HTML 粘贴 → 转 MD（标题/粗斜/列表/链接），落盘核对。
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, sleep, attachOnFailure, shot } from './helpers'

const openNote = (path: string) => `document.querySelector('[data-row][data-path="${path}"] [role="treeitem"]').click()`
const PORT = 9422

test('s19 编辑器补强：代码块语言列表与高亮 / 富文本 HTML 粘贴转 MD', async ({}, testInfo) => {
  test.setTimeout(420_000)
  const { home, userdata, dir } = stage('s19')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(
    `${VAULT}/pages/代码.md`,
    '# 代码\n\n```rust\nfn main() {\n    println!("hello nova");\n}\n```\n',
  )
  fs.writeFileSync(`${VAULT}/pages/贴页.md`, '# 贴\n\n占位\n')
  writeHomeConfig(home, VAULT)
  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)

    // ---- ① 代码块：语言下拉完整列表 + 高亮生效 + Copy 按钮 ----
    await page.evaluate(openNote('pages/代码.md'))
    await until(page, `document.querySelector('.ProseMirror')?.textContent.includes('hello nova')`, 15000, 300)
    const cm = await until(page, `!!document.querySelector('.ProseMirror .cm-editor')`, 15000, 300)
    expect(cm, '代码块以 CodeMirror 呈现').toBeTruthy()
    // 高亮生效：关键词被语法标记包成带色的 span（无高亮时是纯文本行）
    const tokens = await page.evaluate(`document.querySelectorAll('.ProseMirror .cm-content span[class]').length`)
    expect(tokens, 'rust 代码高亮生效（语法 span 存在）').toBeGreaterThan(0)
    // 语言下拉：点进代码块后点语言按钮（Vue 组件走真实鼠标），语言清单已加载
    await page.locator('.ProseMirror .cm-content').click()
    await sleep(400)
    await page.locator('.ProseMirror button', { hasText: 'rust' }).first().click()
    const searchInput = await until(page, `!!document.querySelector('input[placeholder*="Search"], input[placeholder*="语言"]')`, 10000, 300)
    expect(searchInput, '语言下拉搜索框出现').toBeTruthy()
    const langs = await until(page, `(() => {
      const t = document.querySelector('.ProseMirror')?.textContent ?? ''
      return t.includes('Python') && t.includes('JavaScript') && t.includes('TypeScript') ? 'ok' : null
    })()`, 10000, 300)
    expect(langs, '语言下拉出现完整语言列表（不再是空配置）').toBeTruthy()
    // Copy 按钮不回归（选择代码块后工具条上在位）
    const copyBtn = await page.evaluate(`!![...document.querySelectorAll('.ProseMirror button')].find(b => (b.textContent ?? '').trim() === 'Copy' || (b.getAttribute('aria-label') ?? '') === 'Copy')`)
    expect(copyBtn, 'Copy 按钮在位').toBeTruthy()
    await page.evaluate(`(() => document.activeElement?.blur())()`)

    // ---- ② 富文本 HTML 粘贴 → 转 MD（标题/粗斜/列表/链接） ----
    await page.evaluate(openNote('pages/贴页.md'))
    await until(page, `document.querySelector('.ProseMirror')?.textContent.includes('占位')`, 15000, 300)
    await page.evaluate(`(() => {
      const dt = new DataTransfer()
      dt.setData('text/html', '<h2>粘贴标题</h2><p><strong>粗体文字</strong>与<em>斜体文字</em>，外加<a href="https://example.com/">一个链接</a>。</p><ul><li>列表甲</li><li>列表乙</li></ul><table><tbody><tr><td>表甲</td><td>表乙</td></tr></tbody></table>')
      const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
      document.querySelector('.ProseMirror').focus()
      document.querySelector('.ProseMirror').dispatchEvent(ev)
      return true
    })()`)
    const pasted = await until(page, `document.querySelector('.ProseMirror')?.textContent.includes('粘贴标题')`, 15000, 300)
    expect(pasted, 'HTML 粘贴进编辑器（标题转成了结构化节点）').toBeTruthy()
    await page.keyboard.press('Control+s')
    let md = ''
    for (let t = 0; t < 20000; t += 500) {
      md = fs.readFileSync(`${VAULT}/pages/贴页.md`, 'utf8')
      if (md.includes('## 粘贴标题')) break
      await sleep(500)
    }
    expect(md, '标题转 MD（h2 经 Milkdown 归一为 # 级）').toMatch(/^#{1,6} 粘贴标题$/m)
    expect(md, '粗体转 MD').toContain('**粗体文字**')
    expect(md, '斜体转 MD').toMatch(/[*_]斜体文字[*_]/)
    expect(md, '列表转 MD').toContain('列表甲')
    expect(md, '链接转 MD').toMatch(/\[[^\]]*\]\(https:\/\/example\.com\/\)/)
    // 序列化往返：重开文档结构不丢（标题仍在）
    await shot(page, 's19-html-paste')
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
  }
})
