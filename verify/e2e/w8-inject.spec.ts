// T-158 e2e：nova-core 故障注入钩子真机验收（FunTestW6 打回①重测，机制=T-145 错误卡）。
// 注入钩子：NOVA_INJECT_CONV_LOAD_FAIL=<会话id>（env 经 electron 传入 nova-core sidecar）→ 装载该会话即失败；
// 删行窄解：python 直删 ai_conversations 行 → 装载显式报错「会话不存在或已被删除」（不再静默空会话）。
// 主链路：钩子开 → 点开会话 → 装载失败卡可见 → 重试仍失败（钩子未撤）→ 关钩子重启 → 会话恢复正常打开。
// sidecar：NOVA_E2E_CORE 指向本 worktree 重编的 nova-core.exe（钩子代码在 nova-core，QA 旧 exe 没有）。
// 隔离：每用例独立 NOVA_HOME/userdata/CDP 端口；钥匙串随 NOVA_HOME 命名空间隔离（T-144 口径）。
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { expect, test, type Page } from '@playwright/test'
import { launchApp, stopAll, until, dismissConsent, writeHomeConfig, seedAi, sleep, typeInChat, chatSend, startMockAI, ROOT, type App } from './helpers'

const RUN = path.resolve(ROOT, 'verify/run-inject-1217')
const SHOTS = `${RUN}/shots`

function stageW(name: string) {
  const dir = `${RUN}/stage/${name}`
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(`${dir}/home`, { recursive: true })
  fs.mkdirSync(`${dir}/userdata`, { recursive: true })
  return { dir, home: `${dir}/home`, userdata: `${dir}/userdata`, db: `${dir}/vault/.nova/index.db` }
}

async function shotF(page: Page, name: string) {
  try {
    fs.mkdirSync(SHOTS, { recursive: true })
    fs.writeFileSync(`${SHOTS}/${name}.png`, await page.screenshot({ timeout: 15000 }))
  } catch {}
}

async function portFree(p: number): Promise<boolean> {
  try {
    await fetch(`http://127.0.0.1:${p}/json/version`, { signal: AbortSignal.timeout(600) })
    return false
  } catch { return true }
}
async function pickPort(base: number): Promise<number> {
  for (let i = 0; i < 50; i++) if (await portFree(base + i)) return base + i
  throw new Error(`${base}+ 无空闲端口`)
}

/** 库内 SQLite 取证/手术（WAL 库，busy_timeout 防锁）——沿 functest-w6 同一套 */
const PY_DB = `import sys,sqlite3,json
db, sql = sys.argv[1], sys.argv[2]
c = sqlite3.connect(db, timeout=15)
c.execute("PRAGMA busy_timeout=12000")
cur = c.execute(sql)
if cur.description:
    print(json.dumps([list(map(str, r)) for r in cur.fetchall()], ensure_ascii=False))
else:
    c.commit(); print("ok")`
function dbq(db: string, sql: string): string {
  return execFileSync('python', ['-c', PY_DB, db, sql], { encoding: 'utf8' }).trim()
}

// ---------- UI 驱动（与 functest-w6 同一套命中方式） ----------

const modeBtn = (label: string) => `document.querySelector('[aria-label="工作模式"] button[aria-label="${label}"]')`
/** 打开 AI 会话模式（标签面） */
async function openAiTab(page: Page) {
  await page.evaluate(`${modeBtn('AI助手')}?.click()`)
  await until(page, `(() => { const s = document.querySelector('section[aria-label="会话"]'); return !!s && s.offsetParent !== null })()`, 15000, 300)
}
/** 坍内可见的对话面取会话流文本 */
const chatText = `(() => {
  const roots = [...document.querySelectorAll('aside[aria-label="AI 坞"], section[aria-label="会话"]')].filter(r => r.offsetParent !== null)
  return roots.map(r => (r.querySelector('[aria-label="会话流"]')?.textContent ?? '')).join('|')
})()`
const failCard = `(() => { const c = document.querySelector('[aria-label="会话装载失败"]'); return c && c.offsetParent !== null ? c.textContent : null })()`
const clickConv = (p: Page, title: string) =>
  p.evaluate(`(() => {
    const item = [...document.querySelectorAll('[aria-label="会话列表"] button')].find(b => (b.textContent ?? '').includes(${JSON.stringify(title)}))
    item?.click(); return !!item
  })()`)

/** 造一条真实会话（mock AI 回一轮）并等库里有且仅有它，返回会话 id */
async function seedOneConversation(page: Page, db: string, question: string, answer: string): Promise<number> {
  await openAiTab(page)
  const typed = await page.evaluate(`(() => {
    const ta = [...document.querySelectorAll('aside[aria-label="AI 坞"] textarea, section[aria-label="会话"] textarea')].find(t => t.offsetParent !== null)
    return ta ? ta.value : 'NO-TA'
  })()`)
  expect(String(typed), 'composer 已就绪').not.toBe('NO-TA')
  await typeInChat(page, question)
  await chatSend(page)
  const answered = await until(page, `${chatText}.includes(${JSON.stringify(answer)})`, 40000, 500)
  if (!answered) await shotF(page, 'seed-no-answer')
  expect(answered, 'mock AI 回答到达会话流').toBeTruthy()
  let rows: string = '[]'
  for (let i = 0; i < 25 && (rows === '[]' || rows === ''); i++) {
    try { rows = dbq(db, `SELECT id FROM ai_conversations`) } catch (e) { rows = `ERR:${String(e).slice(0, 120)}` }
    await sleep(400)
  }
  const ids = JSON.parse(rows.startsWith('[') ? rows : '[]') as string[][]
  expect(ids.length, `库里有且只有这一条会话（dbq=${rows.slice(0, 120)}）`).toBe(1)
  return Number(ids[0][0])
}

test('W8-1 注入钩子：装载失败可见可重试，关钩子重启恢复', async ({ }) => {
  test.setTimeout(360_000)
  const port = await pickPort(9491)
  const aiPort = await pickPort(18741)
  const { dir, home, userdata, db } = stageW('t1')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/笔记甲.md`, '# 笔记甲\n\n内容占位。\n')
  writeHomeConfig(home, VAULT)
  seedAi(home, { base_url: `http://127.0.0.1:${aiPort}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed' })
  const { server: aiSrv } = await startMockAI(aiPort, { chatAnswer: '恢复样例回答。' })
  const page = (await launchApp(port, home, userdata)).page
  const QUESTION = '钩子恢复样例提问'
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    const convId = await seedOneConversation(page, db, QUESTION, '恢复样例回答')

    // —— 钩子开：重启实例，env 指向该会话（sidecar 继承 electron 环境）——
    await stopAll()
    const hooked: App = await launchApp(port, home, userdata, { NOVA_INJECT_CONV_LOAD_FAIL: String(convId) })
    const hp = hooked.page
    await until(hp, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(hp)
    await openAiTab(hp)
    expect(await until(hp, `[...document.querySelectorAll('[aria-label="会话列表"] button')].some(b => (b.textContent ?? '').includes(${JSON.stringify(QUESTION)})) ? 'ok' : null`, 15000, 300), '清单里有该会话').toBe('ok')
    expect(await clickConv(hp, QUESTION), '点开会话').toBe(true)

    // AC②：装载失败卡可见，错误文案即注入标记（可归因到钩子，非静默空会话）
    const err1 = await until(hp, failCard, 15000, 300)
    expect(String(err1), '注入装载失败卡可见').toContain('NOVA_INJECT_CONV_LOAD_FAIL')
    await shotF(hp, 'w8-1-hook-fail')

    // AC②：重试装载有响应——钩子未撤，重试后错误仍在场（可重试 ≠ 注入态能成功）
    await hp.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '重试装载')?.click(); true`)
    await sleep(600)
    expect(await until(hp, failCard, 15000, 300), '重试后失败卡仍在（钩子未撤，错误可见）').toBeTruthy()
    await shotF(hp, 'w8-1-retry')

    // AC③：关钩子重启 → 同一会话正常打开，消息在场，无失败卡
    await stopAll()
    const recovered: App = await launchApp(port, home, userdata)
    const rp = recovered.page
    await until(rp, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(rp)
    await openAiTab(rp)
    expect(await clickConv(rp, QUESTION), '重开同一会话').toBe(true)
    await until(rp, `${chatText}.includes(${JSON.stringify(QUESTION)})`, 20000, 300)
    expect(await rp.evaluate(chatText), '关钩子重启后历史会话装载正常').toContain(QUESTION)
    expect(await rp.evaluate(failCard), '无装载失败卡').toBeNull()
    await shotF(rp, 'w8-1-recovered')
  } finally {
    aiSrv.close()
    await stopAll()
  }
})

test('W8-2 删行装载：显式报错不再静默空会话', async ({ }) => {
  test.setTimeout(240_000)
  const port = await pickPort(9491)
  const aiPort = await pickPort(18741)
  const { dir, home, userdata, db } = stageW('t2')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/笔记乙.md`, '# 笔记乙\n\n内容占位。\n')
  writeHomeConfig(home, VAULT)
  seedAi(home, { base_url: `http://127.0.0.1:${aiPort}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed' })
  const { server: aiSrv } = await startMockAI(aiPort, { chatAnswer: '删行样例回答。' })
  const page = (await launchApp(port, home, userdata)).page
  const QUESTION = '删行报错样例提问'
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    const convId = await seedOneConversation(page, db, QUESTION, '删行样例回答')

    // 真删库行（functest-w6 打回记录的口径）：重启拿到空白句柄 + 清单镜像已载入（行仍在时），
    // 再外删库行、点陈旧条目 → 新句柄装载命中 conversation_history 的存在性守卫
    // （同实例内点击会复用已装载的句柄不重载，命不中装载入口）
    await stopAll()
    const again = await launchApp(port, home, userdata)
    const ap = again.page
    await until(ap, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(ap)
    await openAiTab(ap)
    expect(await until(ap, `[...document.querySelectorAll('[aria-label="会话列表"] button')].some(b => (b.textContent ?? '').includes(${JSON.stringify(QUESTION)})) ? 'ok' : null`, 15000, 300), '清单里有该会话').toBe('ok')
    dbq(db, `DELETE FROM ai_messages WHERE conversation_id = ${convId}`)
    dbq(db, `DELETE FROM ai_conversations WHERE id = ${convId}`)
    expect(await clickConv(ap, QUESTION), '点击陈旧清单条目').toBe(true)

    // 窄解：显式报错由 T-145 错误卡承接（此前这里静默返回空数组 → 呈现为空会话）
    const err = await until(ap, failCard, 15000, 300)
    expect(String(err), '删行装载显式报错可见').toContain('会话不存在或已被删除')
    await shotF(ap, 'w8-2-row-deleted')

    // 可重试：按钮在场，重试后错误仍在（行确实没了，如实失败）
    await ap.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '重试装载')?.click(); true`)
    await sleep(600)
    expect(await until(ap, failCard, 15000, 300), '重试后错误仍在场').toBeTruthy()
  } finally {
    aiSrv.close()
    await stopAll()
  }
})
