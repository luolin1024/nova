// FuncTest 第八轮（T-142 契约 v2 窄复验）：外删任务消失 / AI 待办当日日志绑定 / 指定文档绑定 / 存量遗留行。
// sidecar = NOVA_E2E_CORE（11:00，V31 drop orphan + create_bound + 源删则删行）。
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import sqlite3 from 'node:sqlite'
import { expect, test, type Page } from '@playwright/test'
import { launchApp, stopAll, until, dismissConsent, writeHomeConfig, seedAi, sleep, typeInChat, chatSend, openDock, killPid, ROOT } from './helpers'

const RUN = path.resolve(ROOT, 'verify/run-functest-w123-1215')
const SHOTS = `${RUN}/shots`
const modeBtn = (label: string) => `document.querySelector('[aria-label="工作模式"] button[aria-label="${label}"]')`

function stageF(name: string) {
  const dir = `${RUN}/stage/${name}`
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(`${dir}/home`, { recursive: true })
  fs.mkdirSync(`${dir}/userdata`, { recursive: true })
  return { dir, home: `${dir}/home`, userdata: `${dir}/userdata` }
}
async function shotF(page: Page, name: string) {
  try {
    fs.mkdirSync(SHOTS, { recursive: true })
    fs.writeFileSync(`${SHOTS}/${name}.png`, await page.screenshot({ timeout: 15000 }))
  } catch {}
}
const setInput = (sel: string, value: string) => `(() => {
  const el = document.querySelector('${sel}')
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  el.focus(); setter.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true }))
  return true
})()`

test('W8 T-142 v2：外删删行 / AI 待办日志与文档绑定 / 存量遗留行 / 烟测', async ({}, testInfo) => {
  test.setTimeout(600_000)
  const { dir, home, userdata } = stageF('w8')
  const VAULT = `${dir}/演示库`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/主页.md`, '# 主页\n\n启动默认笔记。\n')
  fs.writeFileSync(`${VAULT}/pages/烟测.md`, '# 烟测\n\n- [ ] 烟测项\n')
  fs.writeFileSync(`${VAULT}/pages/指定文档.md`, '# 指定文档\n\n绑定目标正文。\n')
  writeHomeConfig(home, VAULT)
  seedAi(home, { base_url: 'http://127.0.0.1:18660/v1', chat_model: 'mock-chat', embed_model: 'mock-embed' })

  // ---------- 实例 A：外删删行 + todo_edit 烟测 ----------
  const appA = await launchApp(9490, home, userdata)
  const pageA = appA.page
  try {
    await until(pageA, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(pageA)
    // 回归烟测：todo_edit 行内编辑保存
    await pageA.evaluate(setInput('[aria-label="任务内容"]', '编辑烟测任务'))
    await pageA.evaluate(`[...document.querySelectorAll('[aria-label="任务清单"] button, [aria-label="新建任务"] button')].find(b => (b.textContent ?? '').trim() === '新建任务')?.click()`)
    expect(await until(pageA, `[...document.querySelectorAll('[aria-label="任务清单"] li')].some(li => li.textContent.includes('编辑烟测任务'))`, 20000, 400), '快建入列').toBeTruthy()
    await pageA.evaluate(`(() => { const li = [...document.querySelectorAll('[aria-label="任务清单"] li')].find(l => l.textContent.includes('编辑烟测任务')); li?.querySelector('[aria-label="编辑 编辑烟测任务"]')?.click(); return true })()`)
    expect(await until(pageA, `!!document.querySelector('[aria-label="编辑任务"]')`, 10000, 300), '编辑卡打开').toBeTruthy()
    await pageA.evaluate(setInput('[aria-label="编辑任务"] [aria-label="任务内容"]', '编辑烟测任务改'))
    await pageA.evaluate(`(() => { const card = document.querySelector('[aria-label="编辑任务"]'); [...card.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '保存')?.click(); return true })()`)
    expect(await until(pageA, `(() => { return [...document.querySelectorAll('[aria-label="任务清单"] li')].some(li => li.textContent.includes('编辑烟测任务改')) && !document.querySelector('[aria-label="编辑任务"]') ? 'ok' : null })()`, 10000, 300), 'todo_edit 保存落库').toBe('ok')
    await shotF(pageA, 'w8-edit-smoke')

    // 回归烟测：todo_edit 行内编辑保存
    await pageA.evaluate(setInput('[aria-label="任务内容"]', '编辑烟测任务'))
    await pageA.evaluate(`[...document.querySelectorAll('[aria-label="任务清单"] button, [aria-label="新建任务"] button')].find(b => (b.textContent ?? '').trim() === '新建任务')?.click()`)
    expect(await until(pageA, `[...document.querySelectorAll('[aria-label="任务清单"] li')].some(li => li.textContent.includes('编辑烟测任务'))`, 20000, 400), '快建入列').toBeTruthy()
    await pageA.evaluate(`(() => { const li = [...document.querySelectorAll('[aria-label="任务清单"] li')].find(l => l.textContent.includes('编辑烟测任务')); li?.querySelector('[aria-label="编辑 编辑烟测任务"]')?.click(); return true })()`)
    expect(await until(pageA, `!!document.querySelector('[aria-label="编辑任务"]')`, 10000, 300), '编辑卡打开').toBeTruthy()
    await pageA.evaluate(setInput('[aria-label="编辑任务"] [aria-label="任务内容"]', '编辑烟测任务改'))
    await pageA.evaluate(`(() => { const card = document.querySelector('[aria-label="编辑任务"]'); [...card.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '保存')?.click(); return true })()`)
    expect(await until(pageA, `(() => { return [...document.querySelectorAll('[aria-label="任务清单"] li')].some(li => li.textContent.includes('编辑烟测任务改')) && !document.querySelector('[aria-label="编辑任务"]') ? 'ok' : null })()`, 10000, 300), 'todo_edit 保存落库').toBe('ok')
    await shotF(pageA, 'w8-edit-smoke')

    // 1) 外删→任务消失（V31：源删则删行，无孤儿 UI）
    await pageA.evaluate(`${modeBtn('任务清单')}.click()`)
    expect(await until(pageA, `(() => { const ok = [...document.querySelectorAll('[aria-label="任务清单"] li')].some(li => li.textContent.includes('烟测项')); if (!ok) { document.querySelector('[aria-label="工作模式"] button[aria-label="知识库"]')?.click(); setTimeout(() => document.querySelector('[aria-label="工作模式"] button[aria-label="任务清单"]')?.click(), 600) } return ok ? 'ok' : null })()`, 60000, 1000), '笔记勾选任务入列').toBe('ok')
    fs.rmSync(`${VAULT}/pages/烟测.md`)
    await pageA.evaluate(`${modeBtn('知识库')}.click()`)
    await until(pageA, `!!document.querySelector('.ProseMirror')`, 15000, 300)
    await pageA.evaluate(`${modeBtn('任务清单')}.click()`)
    const gone = await until(pageA, `(() => { const gone = ![...document.querySelectorAll('[aria-label="任务清单"] li')].some(li => li.textContent.includes('烟测项')); const noOrphan = !document.body.innerText.includes('孤儿'); return gone && noOrphan ? 'ok' : null })()`, 60000, 1000)
    expect(gone, '外删源文件 → 任务行消失且全程无孤儿 UI').toBe('ok')
    await shotF(pageA, 'w8-external-delete')

  } catch (e) { await shotF(pageA, 'w8a-fail'); throw e } finally { await stopAll() }

  // ---------- 存量遗留行：升级前 source='ai' 无来源旧行（直插 V31 schema） ----------
  const db = new sqlite3.DatabaseSync(`${VAULT}/.nova/index.db`)
  db.prepare(`INSERT INTO todos (note_path, line, text, done, source, due, created_at, recurrence, important, urgent) VALUES ('', -1, '遗留AI待办壬', 0, 'ai', '', strftime('%s','now'), '', 0, 0)`).run()
  db.close()
})

// ---------- W8b：AI 待办两条绑定链 + 存量遗留行（独立 stage） ----------
test('W8b AI 待办绑定链 + 存量遗留行', async ({}, testInfo) => {
  test.setTimeout(600_000)
  const { dir, home, userdata } = stageF('w8b')
  const VAULT = `${dir}/演示库`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/主页.md`, '# 主页\n\n启动默认笔记。\n')
  fs.writeFileSync(`${VAULT}/pages/指定文档.md`, '# 指定文档\n\n绑定目标正文。\n')
  writeHomeConfig(home, VAULT)
  seedAi(home, { base_url: 'http://127.0.0.1:18660/v1', chat_model: 'mock-chat', embed_model: 'mock-embed' })

  // 存量遗留行：V31 schema 直插（无来源 source='ai' 旧行）
  const appSeed = await launchApp(9492, home, userdata)
  await until(appSeed.page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
  await dismissConsent(appSeed.page)
  await sleep(800)
  killPid(appSeed.child.pid)
  await sleep(2500)
  const dbw = new sqlite3.DatabaseSync(`${VAULT}/.nova/index.db`)
  dbw.prepare(`INSERT INTO todos (note_path, line, text, done, source, due, created_at, recurrence, important, urgent) VALUES ('', -1, '遗留AI待办壬', 0, 'ai', '', strftime('%s','now'), '', 0, 0)`).run()
  dbw.close()

  const toolCalls: { text: string; args: string }[] = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => (body += c))
    req.on('end', () => {
      if (req.url!.endsWith('/embeddings')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] })); return }
      const msgs = JSON.parse(body || '{}').messages ?? []
      const hasTool = msgs.some((m: { role: string }) => m.role === 'tool')
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`)
      if (!hasTool) {
        const q = msgs.filter((m: { role: string }) => m.role === 'user').map((m: { content: unknown }) => (Array.isArray(m.content) ? m.content.map((c: { text?: string }) => c?.text ?? '').join('') : String(m.content ?? ''))).join(' ')
        const args = q.includes('指定文档')
          ? '{"text":"绑定待办己","due":"","note_path":"pages/指定文档.md"}'
          : '{"text":"日志待办庚","due":""}'
        toolCalls.push({ text: q.slice(0, 40), args })
        send({ choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_w8', type: 'function', function: { name: 'nova__create_todo', arguments: args } }] } }] })
        send({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
        res.write('data: [DONE]\n\n'); res.end(); return
      }
      send({ choices: [{ index: 0, delta: { content: '待办已创建。' } }] })
      send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
      res.write('data: [DONE]\n\n'); res.end()
    })
  })
  await new Promise<void>(r => server.listen(18660, '127.0.0.1', r))

  const appB = await launchApp(9491, home, userdata)
  const pageB = appB.page
  const ask = async (q: string, doneText: string) => {
    await openDock(pageB)
    // 面板 status 异步加载：引导条消失（发送门解锁）后才发，否则 send 静默吞没
    expect(await until(pageB, `!document.body.innerText.includes('还没连接模型服务')`, 20000, 300), '模型状态就绪（引导条消失）').toBeTruthy()
    await typeInChat(pageB, q)
    await pageB.evaluate(`(() => { const ta = document.querySelector('aside[aria-label="AI 坞"] textarea'); if (ta) { ta.focus(); ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return 'enter' } return 'no-ta' })()`)
    await sleep(800)
    expect(await until(pageB, `!document.body.innerText.includes('停止') && document.body.innerText.includes(${JSON.stringify(doneText)})`, 60000, 500), `对话完成：${q}`).toBeTruthy()
    await pageB.evaluate(`${modeBtn('任务清单')}.click()`)
    await sleep(400)
  }
  try {
    await until(pageB, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(pageB)

    // 3) 指定文档绑定：AI 建 → 来源=该文档 + 文档出现 - [ ] 行；勾选 → 文档 [x]
    await ask('把待办加到 pages/指定文档.md 里：绑定待办己', '待办已创建。')
    expect(await until(pageB, `[...document.querySelectorAll('[aria-label="任务清单"] li')].some(li => li.textContent.includes('绑定待办己') && li.textContent.includes('指定文档'))`, 20000, 400), '任务来源=指定文档').toBeTruthy()
    let docLine = ''
    for (let i = 0; i < 15 && !docLine; i++) { await sleep(500); docLine = fs.readFileSync(`${VAULT}/pages/指定文档.md`, 'utf8').includes('- [ ] 绑定待办己') ? 'ok' : '' }
    expect(docLine, '文档出现 - [ ] 物理行').toBe('ok')
    await pageB.evaluate(`(() => { const li = [...document.querySelectorAll('[aria-label="任务清单"] li')].find(l => l.textContent.includes('绑定待办己')); li.querySelector('input[type="checkbox"]').click() })()`)
    let docDone = ''
    for (let i = 0; i < 15 && !docDone; i++) { await sleep(500); docDone = fs.readFileSync(`${VAULT}/pages/指定文档.md`, 'utf8').includes('- [x] 绑定待办己') ? 'ok' : '' }
    expect(docDone, '勾选任务 → 文档复选框 [x]').toBe('ok')
    await shotF(pageB, 'w8-bound-doc')

    // 2) AI 待办 → 当日日志（不给目标）
    await ask('帮我建一个待办：日志待办庚', '待办已创建。')
    const today = new Date().toISOString().slice(0, 10)
    const journalPath = `${VAULT}/journal/${today}.md`
    let journalCreated = fs.existsSync(journalPath)
    for (let i = 0; i < 15 && !journalCreated; i++) { await sleep(500); journalCreated = fs.existsSync(journalPath) }
    expect(journalCreated, '(c) 当日日志文件被创建（journal/2026-12-16.md）').toBeTruthy()
    expect(await until(pageB, `[...document.querySelectorAll('[aria-label="任务清单"] li')].some(li => li.textContent.includes('日志待办庚') && li.textContent.includes('${today}.md'))`, 20000, 400), '(a) 任务来源=当日日志').toBeTruthy()
    expect(fs.readFileSync(journalPath, 'utf8'), '(b) 日志文末 - [ ] 物理行').toContain(`- [ ] 日志待办庚`)
    await shotF(pageB, 'w8-journal-bound')

    // 4) 存量遗留行：可见 / 可勾选（仅状态）/ 可删除
    expect(await pageB.evaluate(`[...document.querySelectorAll('[aria-label="任务清单"] li')].some(li => li.textContent.includes('遗留AI待办壬'))`), '存量 AI 旧行可见').toBeTruthy()
    await pageB.evaluate(`(() => { const li = [...document.querySelectorAll('[aria-label="任务清单"] li')].find(l => l.textContent.includes('遗留AI待办壬')); li.querySelector('input[type="checkbox"]').click() })()`)
    expect(await until(pageB, `[...document.querySelectorAll('[aria-label="任务清单"] li')].find(l => l.textContent.includes('遗留AI待办壬'))?.querySelector('input[type="checkbox"]')?.checked`, 20000, 400), '存量行可勾选（仅状态）').toBeTruthy()
    const delBtn = await pageB.evaluate(`(() => { const li = [...document.querySelectorAll('[aria-label="任务清单"] li')].find(l => l.textContent.includes('遗留AI待办壬')); const b = li && [...li.querySelectorAll('button')].find(x => (x.textContent ?? '').trim() === '删除'); b?.click(); return !!b })()`)
    if (delBtn) {
      expect(await until(pageB, `![...document.querySelectorAll('[aria-label="任务清单"] li')].some(li => li.textContent.includes('遗留AI待办壬'))`, 15000, 400), '存量行 UI 删除').toBeTruthy()
    } else {
      await pageB.evaluate(`window.__TAURI_INTERNALS__.invoke('todo_list', { root: ${JSON.stringify(VAULT)} }).then(ts => { const r = ts.find(t => t.text === '遗留AI待办壬'); return r ? window.__TAURI_INTERNALS__.invoke('todo_delete', { root: ${JSON.stringify(VAULT)}, id: r.id }) : null })`)
      await sleep(1000)
      expect(await pageB.evaluate(`window.__TAURI_INTERNALS__.invoke('todo_list', { root: ${JSON.stringify(VAULT)} }).then(ts => !ts.some(t => t.text.includes('遗留AI待办壬')) ? 'ok' : null)`), '存量行删除（行内无删除钮，经 todo_delete 口径）').toBe('ok')
      console.log('[W8] 存量行 UI 无删除钮：删除经 todo_delete 验证（UI 缺口已记 REPORT）')
    }
    await shotF(pageB, 'w8-legacy-row')
  } catch (e) { await shotF(pageB, 'w8b-fail'); throw e } finally { server.close(); await stopAll() }
})
