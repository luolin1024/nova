// 场景十八（编辑增强 M2：图片管线，PRD docs/prd/2026-12-08-编辑增强-PRD.md 验收 s18；波 C 修订）：
// ①截图粘贴 → 图片存储目录/<hash>.png 落盘 + 编辑器渲染（nova-asset 协议）；②同图二次粘贴零新增；
// ③既有 ![](img.png) 老文档打开即渲染 + 协议越界/白名单 404；④工具条复制相对路径/删除
// （无他引用删文件、有他引用仅移除本处）；⑤宽度拖拽 → 序列化含 <img width>；⑥重开宽度保留
// （2026-12-09：内联 base64 档已撤除，⑥原 base64 断言随档位退役）。
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, sleep, attachOnFailure, shot, typeInEditor } from './helpers'

const openNote = (path: string) => `document.querySelector('[data-row][data-path="${path}"] [role="treeitem"]').click()`
const PORT = 9421
/** 1x1 红色 PNG */
const PNG_RED = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
const PNG_BLUE = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkj/+/gAABBQFDo/INywAAAABJRU5ErkJggg==', 'base64')
const PNG_GREEN = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgaGAAAAEEAIFw9selAAAAAElFTkSuQmCC', 'base64')

const pasteImage = (b64: string, name = 'image.png') => `(() => {
  const bin = atob(${JSON.stringify(b64)})
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  const dt = new DataTransfer()
  dt.items.add(new File([bytes], ${JSON.stringify(name)}, { type: 'image/png' }))
  const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
  document.querySelector('.ProseMirror').focus()
  document.querySelector('.ProseMirror').dispatchEvent(ev)
  return true
})()`

const attachCount = (vault: string) => (fs.existsSync(`${vault}/attachments`) ? fs.readdirSync(`${vault}/attachments`).length : 0)

test('s18 图片：粘贴落盘去重/协议渲染与 404/工具条/宽度拖拽/base64 档', async ({}, testInfo) => {
  test.setTimeout(420_000)
  const { home, userdata, dir } = stage('s18')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/笔记.md`, '# 笔记\n\n正文开始。\n')
  // 老文档：库根相对图（协议通道回归）
  fs.writeFileSync(`${VAULT}/pages/老文档.md`, '# 老文档\n\n![老图](img.png)\n')
  fs.writeFileSync(`${VAULT}/img.png`, PNG_RED)
  writeHomeConfig(home, VAULT)
  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)

    // ---- ① 粘贴截图 → attachments/<hash>.png 落盘，编辑器立见图片 ----
    await page.evaluate(openNote('pages/笔记.md'))
    await until(page, `document.querySelector('.ProseMirror')?.textContent.includes('正文开始')`, 15000, 300)
    await page.evaluate(pasteImage(PNG_RED.toString('base64')))
    let attached = ''
    for (let t = 0; t < 15000 && !attached; t += 300) {
      const files = fs.existsSync(`${VAULT}/attachments`) ? fs.readdirSync(`${VAULT}/attachments`) : []
      attached = files.find(f => /^[0-9a-f]{16}\.png$/.test(f)) ?? ''
      await sleep(300)
    }
    expect(attached, '粘贴落盘 attachments/<hash>.png').toBeTruthy()
    expect(fs.readFileSync(`${VAULT}/attachments/${attached}`).equals(PNG_RED), '落盘字节与原图一致').toBeTruthy()
    const rendered = await until(page, `document.querySelector('.ProseMirror img')?.src.includes('nova-asset')`, 15000, 300)
    expect(rendered, '编辑器内立见图片（nova-asset 协议源）').toBeTruthy()
    // 序列化回相对路径（Markdown 是事实来源）
    await page.keyboard.press('Control+s')
    let disk = ''
    for (let t = 0; t < 15000; t += 500) {
      disk = fs.readFileSync(`${VAULT}/pages/笔记.md`, 'utf8')
      if (disk.includes('![](attachments/')) break
      await sleep(500)
    }
    expect(disk, '落盘 md 是相对路径，无协议 URL 残留').toContain(`![](attachments/${attached})`)
    expect(disk).not.toContain('nova-asset')

    // ---- ② 同图二次粘贴：零新增文件、复用同链接 ----
    await typeInEditor(page, '再贴一次：')
    await page.evaluate(pasteImage(PNG_RED.toString('base64')))
    await until(page, `document.querySelectorAll('.ProseMirror img').length >= 2`, 15000, 300)
    await sleep(1000)
    expect(attachCount(VAULT), '同图复用：attachments 文件数不变').toBe(1)

    // ---- ③ 老文档回归：既有 ![](img.png) 打开即渲染（协议通道）----
    await page.evaluate(openNote('pages/老文档.md'))
    const oldRender = await until(page, `document.querySelector('.ProseMirror img')?.src.includes('nova-asset')`, 15000, 300)
    expect(oldRender, '老文档相对图经协议渲染').toBeTruthy()
    // 协议安全面：库内白名单文件可加载；越界与白名单外 404（PRD s18-6）。
    // CSP connect-src 不含 nova-asset（fetch 被拦），协议加载走 <img> 的 img-src 通道探测
    const loadOf = (src: string) => page.evaluate(`new Promise(res => { const i = new Image(); i.onload = () => res(200); i.onerror = () => res(404); i.src = ${JSON.stringify(src)} })`)
    expect(await loadOf('http://nova-asset.localhost/img.png'), '协议读取库内白名单图片可加载').toBe(200)
    expect(await loadOf('http://nova-asset.localhost/%2e%2e/%2e%2e/secret.png'), '协议 ../ 越界 404').toBe(404)
    expect(await loadOf('http://nova-asset.localhost/%2enova/index.db'), '协议点目录 404').toBe(404)
    expect(await loadOf('http://nova-asset.localhost/pages/笔记.md'), '协议白名单外扩展名 404').toBe(404)

    // ---- ④ 工具条：复制相对路径（拦截剪贴板断言）→ 替换（同路径覆盖）→ 在系统中显示按钮在位 ----
    await page.evaluate(openNote('pages/笔记.md'))
    await until(page, `document.querySelector('.ProseMirror')?.textContent.includes('再贴一次')`, 15000, 300)
    await page.evaluate(`document.querySelector('.ProseMirror img').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))`)
    const bar = await until(page, `!!document.querySelector('[aria-label="图片工具"]')`, 10000, 300)
    expect(bar, '点击图片弹出工具条').toBeTruthy()
    await page.evaluate(`(() => { let got = null; navigator.clipboard.writeText = t => { window.__copiedRel = t; return Promise.resolve() }; return true })()`)
    const buttons = await page.evaluate(`[...document.querySelectorAll('[aria-label="图片工具"] button')].map(b => (b.textContent ?? '').trim())`)
    expect(buttons, '工具条四动作在位').toEqual(expect.arrayContaining(['替换', '复制相对路径', '在系统中显示', '删除']))
    await page.evaluate(`[...document.querySelectorAll('[aria-label="图片工具"] button')].find(b => (b.textContent ?? '').trim() === '复制相对路径')?.click()`)
    const copied = await until(page, `window.__copiedRel`, 8000, 200)
    expect(String(copied), '复制相对路径').toBe(`attachments/${attached}`)
    await page.evaluate(`document.body.click()`)
    await sleep(300)

    // 工具条删除：他篇仍引用 → 仅移除本处引用并保留文件（先造引用并等索引入库，引用计数才查得到）
    fs.writeFileSync(`${VAULT}/pages/引用页.md`, `# 引用页\n\n![](attachments/${attached})\n`)
    const refRow = await until(page, `!!document.querySelector('[data-row][data-path="pages/引用页.md"]')`, 20000, 300)
    expect(refRow, '引用页已同步入树（索引完成，引用计数可查）').toBeTruthy()
    await page.evaluate(openNote('pages/笔记.md'))
    await until(page, `document.querySelector('.ProseMirror')?.textContent.includes('再贴一次')`, 15000, 300)
    await page.evaluate(`document.querySelector('.ProseMirror img').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))`)
    await until(page, `!!document.querySelector('[aria-label="图片工具"]')`, 10000, 300)
    await page.evaluate(`[...document.querySelectorAll('[aria-label="图片工具"] button')].find(b => (b.textContent ?? '').trim() === '删除')?.click()`)
    const sharedToast = await until(page, `document.body.innerText.includes('该图片仍被其他笔记引用，已仅移除本处引用并保留文件。')`, 15000, 300)
    expect(sharedToast, '他篇仍引用：提示仅移除本处引用').toBeTruthy()
    expect(fs.existsSync(`${VAULT}/attachments/${attached}`), '引用中的文件保留').toBeTruthy()
    // 笔记.md 里同图贴了两次（内容哈希复用同一文件）：两处引用逐个移除
    for (let n = 0; n < 3; n++) {
      if (await page.evaluate(`!document.querySelector('.ProseMirror img')`)) break
      await page.evaluate(`document.querySelector('.ProseMirror img').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))`)
      await until(page, `!!document.querySelector('[aria-label="图片工具"]')`, 10000, 300)
      await page.evaluate(`[...document.querySelectorAll('[aria-label="图片工具"] button')].find(b => (b.textContent ?? '').trim() === '删除')?.click()`)
      await until(page, `document.body.innerText.includes('该图片仍被其他笔记引用') || !document.querySelector('.ProseMirror img')`, 15000, 300)
      await sleep(600)
    }
    await until(page, `!document.querySelector('.ProseMirror img')`, 15000, 300)
    // 等笔记.md 自动落盘（节点移除写回），引用计数才降为 0
    for (let t = 0; t < 15000; t += 300) {
      if (!fs.readFileSync(`${VAULT}/pages/笔记.md`, 'utf8').includes(`attachments/${attached}`)) break
      await sleep(300)
    }

    // 删除无他引用：引用页里的那张删掉 → 按 delete_mode 进 .trash
    await page.evaluate(openNote('pages/引用页.md'))
    await until(page, `document.querySelector('.ProseMirror img')`, 15000, 300)
    await page.evaluate(`document.querySelector('.ProseMirror img').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))`)
    await until(page, `!!document.querySelector('[aria-label="图片工具"]')`, 10000, 300)
    await page.evaluate(`[...document.querySelectorAll('[aria-label="图片工具"] button')].find(b => (b.textContent ?? '').trim() === '删除')?.click()`)
    for (let t = 0; t < 15000 && fs.existsSync(`${VAULT}/attachments/${attached}`); t += 300) await sleep(300)
    expect(fs.existsSync(`${VAULT}/attachments/${attached}`), '无他引用：文件按删除方式退场').toBeFalsy()

    // ---- 替换（波 C 语义）：写图片存储目录新文件 + 本处引用改指向；旧文件与他篇引用不动 ----
    await page.evaluate(openNote('pages/笔记.md'))
    await until(page, `document.querySelector('.ProseMirror')?.textContent.includes('再贴一次')`, 15000, 300)
    await page.evaluate(pasteImage(PNG_RED.toString('base64')))
    let oldTarget = ''
    for (let t = 0; t < 15000 && !oldTarget; t += 300) {
      // 只认内容哈希产物（原子写的 .nova-tmp 中间文件不算）
      oldTarget = fs.readdirSync(`${VAULT}/attachments`).find(f => /^[0-9a-f]{16}\.png$/.test(f)) ?? ''
      await sleep(300)
    }
    await page.evaluate(`document.querySelector('.ProseMirror img').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))`)
    await until(page, `!!document.querySelector('[aria-label="图片工具"]')`, 10000, 300)
    const bluePath = `${dir}/blue.png`
    fs.writeFileSync(bluePath, PNG_BLUE)
    // 点「替换」真实走工具条入口，文件经 filechooser 事件注入
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.evaluate(`[...document.querySelectorAll('[aria-label="图片工具"] button')].find(b => (b.textContent ?? '').trim() === '替换')?.click()`),
    ])
    await chooser.setFiles(bluePath)
    // 新内容哈希文件落盘，旧文件原样保留
    let newTarget = ''
    for (let t = 0; t < 15000 && !newTarget; t += 300) {
      newTarget = fs.readdirSync(`${VAULT}/attachments`).find(f => /^[0-9a-f]{16}\.png$/.test(f) && f !== oldTarget) ?? ''
      await sleep(300)
    }
    expect(newTarget, '替换=图片存储目录落新文件（内容哈希命名）').toBeTruthy()
    expect(fs.readFileSync(`${VAULT}/attachments/${newTarget}`).equals(PNG_BLUE), '新文件字节与所选图一致').toBeTruthy()
    expect(fs.readFileSync(`${VAULT}/attachments/${oldTarget}`).equals(PNG_RED), '旧文件不动（内容寻址不可变）').toBeTruthy()
    // 正文引用改指向：磁盘 md 引用新 hash，不再引旧 hash
    let repointed = ''
    for (let t = 0; t < 15000; t += 500) {
      repointed = fs.readFileSync(`${VAULT}/pages/笔记.md`, 'utf8')
      if (repointed.includes(`attachments/${newTarget}`)) break
      await sleep(500)
    }
    expect(repointed, '落盘 md 引用改指新文件').toContain(`attachments/${newTarget}`)
    const stillRendered = await until(page, `document.querySelector('.ProseMirror img')?.src.includes('nova-asset')`, 15000, 300)
    expect(stillRendered, '改指向后仍渲染新图').toBeTruthy()

    // ---- ⑤ 宽度拖拽 → 序列化含 <img src width>，重开保留 ----
    await page.evaluate(`document.querySelector('.ProseMirror img').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))`)
    const handle = await until(page, `!!document.querySelector('[aria-label="拖拽调整图片宽度"]')`, 10000, 300)
    expect(handle, '宽度拖拽手柄在位').toBeTruthy()
    const box = (await page.locator('[aria-label="拖拽调整图片宽度"]').boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2 + 120, box.y + box.height / 2, { steps: 6 })
    await page.mouse.up()
    await page.keyboard.press('Control+s')
    let wide = ''
    for (let t = 0; t < 20000; t += 500) {
      wide = fs.readFileSync(`${VAULT}/pages/笔记.md`, 'utf8')
      if (/<img\s+src="attachments\//.test(wide) && /width="\d+"/.test(wide)) break
      await sleep(500)
    }
    expect(wide, '序列化含内联 <img src width>').toMatch(/<img\s+src="attachments\/[^"]+"\s+width="\d+">/)
    await shot(page, 's18-width')

    await stopAll()

    // ---- ⑥ 重开文档：宽度保留（2026-12-09 波 C：base64 档随内联撤除退役，粘贴一律本地目录） ----
    writeHomeConfig(home, VAULT)
    const app2 = await launchApp(9423, home, `${dir}/userdata-b`)
    const page2 = app2.page
    try {
      await until(page2, `!!document.querySelector('.ProseMirror')`, 60000, 500)
      await dismissConsent(page2)
      await page2.evaluate(openNote('pages/笔记.md'))
      const reopenWide = await until(page2, `document.querySelector('.ProseMirror img[width]')?.getAttribute('width')`, 15000, 300)
      expect(reopenWide, '重开文档宽度保留（内联 HTML img width 属性）').toBeTruthy()
      // 重开后粘贴仍走本地目录（内联档撤除；贴第三种新内容图（绿图，本场景此前未落盘）→ 文件数 +1，内容哈希语义不变：
      // 不能贴 PNG_BLUE——④替换已把蓝图写入 attachments/，内容哈希去重零落盘（attachments.rs save 同名复用））
      const countBefore = attachCount(VAULT)
      await page2.evaluate(pasteImage(PNG_GREEN.toString('base64')))
      await until(page2, `document.querySelectorAll('.ProseMirror img').length >= 2`, 15000, 300)
      await sleep(1000)
      expect(attachCount(VAULT), '内联撤除：重开实例粘贴同样落盘内容哈希文件').toBe(countBefore + 1)
      await shot(page2, 's18-reopen')
    } catch (e) {
      await attachOnFailure(page2, testInfo)
      throw e
    } finally {
      await stopAll()
    }
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
  }
})
