// 场景二（编辑核心）：新建笔记 → 中文段落 → [[ 双链补全 → 保存 → 磁盘内容+哈希核对 →
// 改名（引用方双链被重写）→ 删除进 .trash → 设置·回收站还原。
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, sha256, sleep, typeInEditor, attachOnFailure, OUT } from './helpers'

const PORT = 9402

test('编辑链路：新建/双链补全/落盘哈希/改名重写/回收站还原', async ({}, testInfo) => {
  test.setTimeout(300_000)
  const { home, userdata, dir } = stage('s2')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/双链目标.md`, '# 双链目标\n\n这是双链目标的正文。\n')
  fs.writeFileSync(`${VAULT}/pages/链接页.md`, '# 链接页\n\n参见 [[双链目标]]。\n')
  writeHomeConfig(home, VAULT)
  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    // 新建笔记（vault 模式 → pages/未命名.md）：列2 标签条 ＋（工作模式重构：新建入口在标签条）
    await page.evaluate(`document.querySelector('[aria-label="新建文档"]')?.click()`)
    const created = await until(page, `!!document.querySelector('[data-row][data-path="pages/未命名.md"]')`, 15000, 300)
    expect(created, '新建笔记出现在目录树').toBeTruthy()
    // 中文段落
    await typeInEditor(page, '这是一段中文正文，验证编辑保存链路。')
    // [[ 双链补全：候选面板出现 → Enter 选中「双链目标」
    await typeInEditor(page, '关联：[[双链')
    const sug = await until(page, `[...document.querySelectorAll('.fixed.z-90 button')].map(b => b.textContent).join('|')`, 10000, 300)
    expect(String(sug), '双链候选列出双链目标').toContain('双链目标')
    await page.evaluate(`document.querySelector('.ProseMirror').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`)
    const linked = await until(page, `document.querySelector('.ProseMirror').textContent.includes('[[双链目标]]')`, 8000, 300)
    expect(linked, '补全插入 [[双链目标]]').toBeTruthy()
    // 保存（Ctrl+S = flush）→ 磁盘直读核对内容 + 哈希
    await page.keyboard.press('Control+s')
    const savedPath = `${VAULT}/pages/未命名.md`
    let savedBody = ''
    for (let t = 0; t < 20000 && !(savedBody = fs.existsSync(savedPath) ? fs.readFileSync(savedPath, 'utf8') : ''); t += 500) await sleep(500)
    expect(savedBody, '文件落盘').toContain('这是一段中文正文')
    expect(savedBody).toContain('[[双链目标]]')
    const targetPath = `${VAULT}/pages/双链目标.md`
    const hashBeforeRename = sha256(targetPath)
    // 改名「双链目标」→「双链新名」：引用方（链接页 + 未命名）的 [[双链目标]] 必须被重写
    await page.evaluate(`document.querySelector('[data-row][data-path="pages/双链目标.md"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 300 }))`)
    const menu = await until(page, `!!document.querySelector('[aria-label="文件操作"]')`, 8000, 200)
    expect(menu, '右键菜单出现').toBeTruthy()
    await page.evaluate(`[...document.querySelectorAll('[aria-label="文件操作"] [role="menuitem"]')].find(b => (b.textContent ?? '').trim() === '重命名')?.click()`)
    const renamedPath = `${VAULT}/pages/双链新名.md`
    for (let t = 0; t < 10000 && !fs.existsSync(renamedPath); t += 300) {
      await page.evaluate(`(() => {
        const input = document.querySelector('[aria-label="新名称"]')
        if (!input) return false
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        setter.call(input, '双链新名')
        input.dispatchEvent(new Event('input', { bubbles: true }))
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
        return true
      })()`)
      await sleep(300)
    }
    expect(fs.existsSync(renamedPath), '改名落盘').toBeTruthy()
    expect(fs.existsSync(targetPath), '旧文件名退场').toBeFalsy()
    expect(sha256(renamedPath), '改名不动内容（哈希一致）').toBe(hashBeforeRename)
    expect(fs.readFileSync(`${VAULT}/pages/链接页.md`, 'utf8'), '引用方 1 双链被重写').toContain('[[双链新名]]')
    expect(fs.readFileSync(`${VAULT}/pages/链接页.md`, 'utf8')).not.toContain('[[双链目标]]')
    for (let t = 0; t < 15000 && !fs.readFileSync(savedPath, 'utf8').includes('[[双链新名]]'); t += 500) await sleep(500)
    expect(fs.readFileSync(savedPath, 'utf8'), '新笔记里的双链被重写').toContain('[[双链新名]]')
    // 删除进回收站（右键 → 删除 → 统一删除模态确认；六项打磨 2026-12-06 起行内确认改为 DeleteDialog）
    await page.evaluate(`document.querySelector('[data-row][data-path="pages/双链新名.md"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 300 }))`)
    await until(page, `!!document.querySelector('[aria-label="文件操作"]')`, 8000, 200)
    await page.evaluate(`[...document.querySelectorAll('[aria-label="文件操作"] [role="menuitem"]')].find(b => (b.textContent ?? '').trim() === '删除')?.click()`)
    await until(page, `document.body.innerText.includes('将移入回收站（.trash）')`, 8000, 200)
    await page.evaluate(`[...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent ?? '').trim() === '移入回收站')?.click()`)
    let trashed = ''
    for (let t = 0; t < 15000 && !trashed; t += 500) {
      if (!fs.existsSync(renamedPath)) {
        const walk = (d: string): string => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(`${d}/${e.name}`) : (e.name === '双链新名.md' ? `${d}/${e.name}` : []))[0] ?? ''
        trashed = walk(`${VAULT}/.trash`)
      }
      await sleep(500)
    }
    expect(trashed, '删除移入 .trash').not.toBe('')
    // 回收站还原（设置 → 文件与链接 → 回收站 → 恢复）
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '') === '设置（Ctrl+,）')?.click()`)
    await until(page, `!!document.querySelector('[role="dialog"][aria-modal="true"]')`, 10000, 300)
    await page.evaluate(`[...document.querySelectorAll('[aria-label="设置分组"] button')].find(b => (b.textContent ?? '').trim() === '文件与链接')?.click()`)
    await until(page, `document.body.innerText.includes('回收站')`, 8000, 300)
    // 列表异步装载：等文件行的「恢复」出现再点（回收站同时列 .trash 内的目录条目，不能点第一个）
    let restoredHash = ''
    for (let t = 0; t < 30000 && !restoredHash; t += 500) {
      const hasBtn = await page.evaluate(`(() => {
        const li = [...document.querySelectorAll('[role="dialog"] li')].find(x => x.textContent?.includes('双链新名.md'))
        return li && [...li.querySelectorAll('button')].some(b => (b.textContent ?? '').trim() === '恢复')
      })()`)
      if (hasBtn) await page.evaluate(`(() => {
        const li = [...document.querySelectorAll('[role="dialog"] li')].find(x => x.textContent?.includes('双链新名.md'))
        ;[...li.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '恢复')?.click()
        return true
      })()`)
      if (fs.existsSync(renamedPath)) restoredHash = sha256(renamedPath)
      await sleep(500)
    }
    expect(restoredHash, '回收站还原回原路径').toBe(hashBeforeRename)
    await sleep(1000)
    await page.evaluate(`[...document.querySelectorAll('[role="dialog"] button[aria-label="关闭"]')].forEach(b => b.click())`)
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
  }
})
