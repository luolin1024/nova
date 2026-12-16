// W7 双批功能全链验收（规则 10，T-162+T-163，2026-12-17）：
// 项目面 ①旧库五表迁移导出（失败可重试）④勾选 @done 记日 ⑤拆解采纳/周报确认后真写（取消零写盘在 projects-redesign AC5）
// ⑥删 .nova 重建零丢失 ⑦日历/依赖/我的任务收敛不可见 ⑧命令面板「项目：<名>」直达。
// 消息面补强：mp+wxpersonal 双遗留灰显 / 水位幂等（同 id 重发不重复转录）/ 删 .nova 重建续档。
// （②主页卡直达、③拖拽落盘、⑤取消零写盘复跑 verify/e2e/projects-redesign.spec.ts；消息面 1/2/5/6/7+时延复跑 s37-msg-p1.spec.ts）
// 真机纪律：CDP 端口先探测再绑定、独立 NOVA_HOME/WEBVIEW2、只杀本套件 pid（helpers 惯例）、零裸凭据（loopback 免 Key）。
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import type { Socket } from 'node:net'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { test, expect, type Page } from '@playwright/test'
import { ROOT, stage, launchApp, stopAll, until, dismissConsent, waitMounted, writeHomeConfig, seedAi, sleep, clickButton, attachOnFailure, shot, startMockAI } from './helpers'

const NAME = '索引重构'
const CARD = `${NAME}.md`
const TODAY = new Date(Date.now() - new Date().getTimezoneOffset() * 0).toLocaleDateString('sv-SE') // 本地 ISO（journal/勾选均本地口径）
const DEV_URL = { ELECTRON_RENDERER_URL: 'http://127.0.0.1:1420' }

/** CDP 端口先探测（被占即换）：9460 起线性找空闲 */
async function freePort(base: number): Promise<number> {
  for (let p = base; p < base + 30; p++) {
    try { await fetch(`http://127.0.0.1:${p}/json/list`); } catch { return p }
  }
  throw new Error(`${base}+ 无空闲端口`)
}

/** 项目卡 md 种子（与 Rust card_markdown 同形状） */
const cardMd = (tasks: string[], records: string[]) =>
  [
    '---',
    'type: project',
    'status: active',
    'priority: high',
    'start: ',
    'due: ',
    'tags: []',
    'repo: ',
    '---',
    '',
    `# ${NAME}`,
    '',
    '把读取路径迁到增量索引上。',
    '',
    '## 文档',
    '',
    '## 任务',
    '',
    ...tasks,
    '',
    '## 记录',
    '',
    ...records.map(r => `- ${r}`),
    '',
  ].join('\n')

function stageVault(name: string, tasks: string[], records: string[]) {
  const { home, userdata, dir } = stage(name)
  const vault = `${dir}/vault`
  fs.mkdirSync(`${vault}/projects`, { recursive: true })
  fs.writeFileSync(`${vault}/projects/${CARD}`, cardMd(tasks, records))
  writeHomeConfig(home, vault)
  return { home, userdata, vault, cardPath: `${vault}/projects/${CARD}` }
}

/** 打开项目视图 → 进卡看板 */
async function openBoard(page: Page) {
  await waitMounted(page)
  await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="项目"]')?.click()`)
  expect(await until(page, `!!document.querySelector('[aria-label="项目视图"]')`), '项目视图打开').toBeTruthy()
  await page.evaluate(`[...document.querySelectorAll('[aria-label="项目视图"] button')].find(b => b.textContent.includes(${JSON.stringify(NAME)}))?.click()`)
  expect(await until(page, `!!document.querySelector('[aria-label="项目详情"] [aria-label="看板"]')`), '看板打开').toBeTruthy()
}

async function untilDisk(cardPath: string, probe: (md: string) => boolean, ms = 10000): Promise<string> {
  for (let t = 0; t < ms; t += 100) {
    const md = fs.readFileSync(cardPath, 'utf8')
    if (probe(md)) return md
    await sleep(100)
  }
  return fs.readFileSync(cardPath, 'utf8')
}

/** 打开命令面板并点中指定选项 */
async function runPalette(page: Page, query: string, option: string) {
  await page.keyboard.press('Control+Shift+P')
  await until(page, `!!document.querySelector('[aria-label="命令面板"]')`, 15000, 300)
  await page.keyboard.type(query)
  expect(await until(page, `[...document.querySelectorAll('[role="option"]')].some(o => o.textContent.trim() === ${JSON.stringify(option)})`, 10000, 300), `面板命中「${option}」`).toBeTruthy()
  await page.evaluate(`[...document.querySelectorAll('[role="option"]')].find(o => o.textContent.trim() === ${JSON.stringify(option)}).click()`)
}

/** 盘上 md 路径集合（跳过隐藏目录） */
function mdFiles(vault: string): string[] {
  const walk = (d: string): string[] =>
    fs.readdirSync(d, { withFileTypes: true }).flatMap(e => (e.isDirectory() && !e.name.startsWith('.') ? walk(`${d}/${e.name}`) : e.name.endsWith('.md') ? [`${d}/${e.name}`] : []))
  return walk(vault)
}

// ---------- 旧库五表 DDL（db.rs MIGRATION_V13 + V15 repo_path 原样） ----------
const LEGACY_DDL = `
CREATE TABLE projects (
  id TEXT PRIMARY KEY, vault_root TEXT NOT NULL, name TEXT NOT NULL,
  goal TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'planning', priority TEXT NOT NULL DEFAULT 'medium',
  start_date TEXT NOT NULL DEFAULT '', due_date TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '[]', members TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE tasks (
  id TEXT PRIMARY KEY, vault_root TEXT NOT NULL, project_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'todo',
  priority TEXT NOT NULL DEFAULT 'medium', start_date TEXT NOT NULL DEFAULT '', due_date TEXT NOT NULL DEFAULT '',
  parent_id TEXT NOT NULL DEFAULT '', doc_paths TEXT NOT NULL DEFAULT '[]', agent_status TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE task_deps (task_id TEXT NOT NULL, depends_on TEXT NOT NULL, vault_root TEXT NOT NULL, PRIMARY KEY (task_id, depends_on));
CREATE TABLE project_docs (project_id TEXT NOT NULL, doc_path TEXT NOT NULL, vault_root TEXT NOT NULL, PRIMARY KEY (project_id, doc_path));
CREATE TABLE project_activity (id TEXT PRIMARY KEY, vault_root TEXT NOT NULL, project_id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL);
ALTER TABLE projects ADD COLUMN repo_path TEXT NOT NULL DEFAULT '';
`

function legacyTables(dbPath: string): number {
  const db = new DatabaseSync(dbPath)
  // node:sqlite 的 .get() 返回 unknown：列名 n 是本查询自造的形状，此处一次命名断言
  const row = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('projects','tasks','task_deps','project_docs','project_activity')").get() as { n: number }
  db.close()
  return row.n
}

/** 造旧库（V13 五表 + V15 repo_path，user_version=15 模拟 T-162 之前的老客户端） */
function seedLegacyDb(vault: string) {
  fs.mkdirSync(`${vault}/pages`, { recursive: true })
  fs.writeFileSync(`${vault}/pages/主页.md`, '# 主页\n\n启动默认打开的笔记。\n')
  fs.mkdirSync(`${vault}/.nova`, { recursive: true })
  const db = new DatabaseSync(`${vault}/.nova/index.db`)
  db.exec(LEGACY_DDL)
  db.exec('PRAGMA user_version = 15')
  const day = '2026-12-10'
  const ts = Math.floor(new Date(`${day}T12:00:00`).getTime() / 1000)
  const q = (s: string) => `'${s.replaceAll("'", "''")}'`
  db.exec(`INSERT INTO projects (id, vault_root, name, goal, description, status, priority, start_date, due_date, repo_path, created_at, updated_at)
    VALUES ('pj-1', ${q(vault)}, '旧项目', '把读取路径迁到增量索引上', '覆盖全量扫描的长尾', 'active', 'high', '2026-12-01', '2026-12-31', '', ${ts}, ${ts})`)
  const tasks = [
    ['tk-1', '梳理读取链路', '', 'done', '2026-12-05', ''],
    ['tk-2', '写增量骨架', '', 'doing', '2026-12-20', ''],
    ['tk-3', '补回归测试', '注意 FTS 边界', 'todo', '', ''],
    ['tk-4', '子任务：文档更新', '', 'todo', '', 'tk-3'],
  ]
  for (const [id, title, notes, status, due, parent] of tasks) {
    db.exec(`INSERT INTO tasks (id, vault_root, project_id, title, notes, status, due_date, parent_id, created_at, updated_at)
      VALUES (${q(id)}, ${q(vault)}, 'pj-1', ${q(title)}, ${q(notes)}, ${q(status)}, ${q(due)}, ${q(parent)}, ${ts}, ${ts})`)
  }
  db.exec(`INSERT INTO project_docs (project_id, doc_path, vault_root) VALUES ('pj-1', 'pages/主页.md', ${q(vault)})`)
  db.exec(`INSERT INTO project_activity (id, vault_root, project_id, kind, payload, created_at)
    VALUES ('act-1', ${q(vault)}, 'pj-1', 'decision', ${q(JSON.stringify({ text: '先做增量，再删全量' }))}, ${ts})`)
  db.close()
}

// ---------- 假飞书长连接（s37 同款手写 WS：endpoint 申请 + auth 应答 + 事件推 + 回发捕获） ----------
function wsFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8')
  const len = payload.length
  if (len < 126) return Buffer.concat([Buffer.from([0x81, len]), payload])
  const header = Buffer.alloc(4)
  header[0] = 0x81
  header[1] = 126
  header.writeUInt16BE(len, 2)
  return Buffer.concat([header, payload])
}

function fakeFeishu() {
  type Feishu = { api: string; base: string; push(text: string, msgId: string): number; replies: { at: number; text: string }[]; close(): Promise<void> }
  const { promise, resolve } = Promise.withResolvers<Feishu>()
  const replies: { at: number; text: string }[] = []
  const sockets: Socket[] = []
  const srv = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c: Buffer) => (body += c))
    req.on('end', () => {
      const url = req.url ?? ''
      if (url.includes('/callback/ws/endpoint')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 0, data: { URL: `ws://127.0.0.1:${(srv.address() as { port: number }).port}/ws`, ServiceID: 12 } }))
      } else if (url.includes('/auth/v3/tenant_access_token')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 0, tenant_access_token: 'tok-e2e' }))
      } else if (url.includes('/im/v1/messages')) {
        const payload = JSON.parse(body || '{}')
        replies.push({ at: Date.now(), text: payload.content ? String(JSON.parse(payload.content).text ?? '') : '' })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 0, data: {} }))
      } else {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end('{}')
      }
    })
  })
  srv.on('upgrade', (req, socket: Socket) => {
    const key = String(req.headers['sec-websocket-key'] ?? '')
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
    sockets.push(socket)
    socket.on('close', () => { const i = sockets.indexOf(socket); if (i >= 0) sockets.splice(i, 1) })
    socket.on('error', () => {})
    let buf = Buffer.alloc(0)
    socket.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d])
      for (;;) {
        if (buf.length < 2) return
        const opcode = buf[0] & 0x0f
        const masked = (buf[1] & 0x80) !== 0
        let len = buf[1] & 0x7f
        let off = 2
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4 }
        const maskLen = masked ? 4 : 0
        if (buf.length < off + maskLen + len) return
        let payload = buf.subarray(off + maskLen, off + maskLen + len)
        if (masked) {
          const mask = buf.subarray(off, off + 4)
          payload = Buffer.from(payload)
          for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]
        }
        buf = buf.subarray(off + maskLen + len)
        if (opcode === 0x8) socket.end()
        if (opcode === 0x9) socket.write(Buffer.from([0x8a, 0x00]))
        if (opcode === 0x1) {
          try {
            const v = JSON.parse(payload.toString('utf8'))
            if (v.type === 'auth') socket.write(wsFrame(JSON.stringify({ type: 'auth', code: 0 })))
          } catch { /* 非 JSON 帧忽略 */ }
        }
      }
    })
  })
  srv.listen(0, '127.0.0.1', () => {
    const port = (srv.address() as { port: number }).port
    resolve({
      api: `http://127.0.0.1:${port}`,
      base: `http://127.0.0.1:${port}`,
      push: (text, msgId) => {
        const at = Date.now()
        const sock = sockets[sockets.length - 1]
        const frame = {
          type: 'event',
          headers: { event_type: 'im.message.receive_v1' },
          payload: {
            event: {
              sender: { sender_id: { open_id: 'ou_e2e' } },
              message: { chat_type: 'p2p', chat_id: 'oc_e2e', message_id: msgId, message_type: 'text', content: JSON.stringify({ text }) },
            },
          },
        }
        sock?.write(wsFrame(JSON.stringify(frame)))
        return at
      },
      replies,
      close: () => new Promise(r => srv.close(() => r())),
    })
  })
  return promise
}

const setInput = (label: string, value: string) => `(() => {
  const el = document.querySelector('[aria-label="${label}"]')
  if (!el) return false
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  set.call(el, ${JSON.stringify(value)})
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
  return true
})()`

const clickText = (text: string) => `[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '${text}')?.click()`

test.afterAll(async () => {
  await stopAll()
})

// ================= 项目面 =================

test('W7-P1 旧库五表迁移导出为项目卡 md（失败可重试）', async ({}, testInfo) => {
  test.setTimeout(420_000)
  const { home, userdata, dir } = stage('w7-p1-legacy')
  const vault = `${dir}/vault`
  seedLegacyDb(vault)
  // Case A：导出失败——vault 根放同名文件挡住 projects/ 目录创建
  fs.writeFileSync(`${vault}/projects`, 'blocker')
  expect(legacyTables(`${vault}/.nova/index.db`)).toBe(5)
  const portA = await freePort(9460)
  const appA = await launchApp(portA, home, userdata, DEV_URL)
  const pageA = appA.page
  try {
    await dismissConsent(pageA)
    await waitMounted(pageA)
    // PRD §8 报错文案「项目数据迁移失败…」——是否真的展示给用户（实现里 OpenSummary.migration_error 疑似前端无人消费，取证）
    let toastSeen = false
    for (let i = 0; i < 20; i++) {
      if (await pageA.evaluate(`document.body.textContent.includes('项目数据迁移失败')`)) { toastSeen = true; break }
      await sleep(300)
    }
    console.log('W7P1-MIGRATION-TOAST', toastSeen ? 'shown' : 'NOT-shown')
    await shot(pageA, 'w7p1-failed-open.png')
    await pageA.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="项目"]')?.click()`)
    await until(pageA, `!!document.querySelector('[aria-label="项目视图"]')`, 10000, 300)
    expect(await until(pageA, `![...document.querySelectorAll('[aria-label="项目视图"] button')].some(b => b.textContent.includes('旧项目'))`, 4000, 200), '失败态：项目列表无导出卡').toBeTruthy()
  } finally {
    await stopAll()
  }
  // 失败后果：旧表原样保留（只读可重试），没有半成品卡
  expect(legacyTables(`${vault}/.nova/index.db`), '导出失败后五表保留').toBe(5)
  expect(fs.existsSync(`${vault}/projects/旧项目.md`), '失败后无半成品卡').toBe(false)

  // Case B：移除障碍 → 重启自动重试 → 导出成功、五表删除、UI 可见
  fs.unlinkSync(`${vault}/projects`)
  const portB = await freePort(9460)
  const appB = await launchApp(portB, home, userdata, DEV_URL)
  const pageB = appB.page
  try {
    await dismissConsent(pageB)
    await waitMounted(pageB)
    await pageB.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="项目"]')?.click()`)
    expect(await until(pageB, `[...document.querySelectorAll('[aria-label="项目视图"] button')].some(b => b.textContent.includes('旧项目'))`, 20000, 300), '重试后项目卡出现在列表').toBeTruthy()
    const cardPath = `${vault}/projects/旧项目.md`
    expect(fs.existsSync(cardPath), '项目卡 md 已导出').toBeTruthy()
    const md = fs.readFileSync(cardPath, 'utf8')
    // 字段逐一（PRD §7 AC6：字段逐一断言）
    expect(md).toContain('status: active')
    expect(md).toContain('priority: high')
    expect(md).toContain('start: 2026-12-01')
    expect(md).toContain('due: 2026-12-31')
    expect(md).toContain('repo: ')
    expect(md).toContain('# 旧项目')
    expect(md).toContain('把读取路径迁到增量索引上')
    expect(md).toContain('覆盖全量扫描的长尾')
    expect(md).toContain('- [[pages/主页.md]]')
    expect(md).toContain('- [x] 梳理读取链路 @2026-12-05')
    expect(md).toContain('- [ ] 写增量骨架 @2026-12-20 @doing')
    expect(md).toContain('- [ ] 补回归测试（备注：注意 FTS 边界）')
    expect(md).toContain('  - [ ] 子任务：文档更新')
    expect(md).toContain('从旧版项目数据迁移（4 条任务）')
    expect(md).toContain('决策：先做增量，再删全量')
    await pageB.evaluate(`[...document.querySelectorAll('[aria-label="项目视图"] button')].find(b => b.textContent.includes('旧项目'))?.click()`)
    expect(await until(pageB, `!!document.querySelector('[aria-label="项目详情"] [aria-label="看板"]')`, 15000, 300), '迁移卡看板可开').toBeTruthy()
    await shot(pageB, 'w7p1-migrated-board.png')
    // 重试幂等：再开一次不重复导出（无 -2 后缀卡）
    await stopAll()
    const portC = await freePort(9460)
    const appC = await launchApp(portC, home, userdata, DEV_URL)
    await dismissConsent(appC.page)
    await waitMounted(appC.page)
    await sleep(2500)
    expect(fs.existsSync(`${vault}/projects/旧项目-2.md`), '无重复导出后缀卡').toBe(false)
    await shot(appC.page, 'w7p1-retry-idempotent.png')
  } catch (e) {
    await attachOnFailure(pageB, testInfo)
    throw e
  } finally {
    await stopAll()
  }
  expect(legacyTables(`${vault}/.nova/index.db`), '导出成功后五表删除').toBe(0)
})

test('W7-P4 任务勾选 → @done 记日（任务清单勾选回写项目卡行）', async ({}, testInfo) => {
  test.setTimeout(300_000)
  const { home, userdata, cardPath } = stageVault('w7-p4-check', ['- [ ] 任务甲 @2026-12-20'], ['2026-12-17 创建项目卡'])
  const port = await freePort(9460)
  const app = await launchApp(port, home, userdata, DEV_URL)
  const page = app.page
  try {
    await dismissConsent(page)
    await waitMounted(page)
    // 任务清单视图（Ribbon 钮）
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="任务清单"]')?.click()`)
    expect(await until(page, `!!document.querySelector('[aria-label="任务清单"]')`, 15000, 300), '任务清单打开').toBeTruthy()
    expect(await until(page, `(document.querySelector('[aria-label="任务清单"]')?.textContent ?? '').includes('任务甲')`, 15000, 300), '项目卡任务出现在任务清单').toBeTruthy()
    // 勾选：该行的「标记完成」checkbox
    await page.evaluate(`(() => {
      const box = [...document.querySelectorAll('[aria-label="任务清单"] input[type="checkbox"][aria-label="标记完成"]')]
        .find(c => c.closest('div')?.textContent?.includes('任务甲') || c.parentElement?.textContent?.includes('任务甲'))
      box?.click()
      return !!box
    })()`)
    const md1 = await untilDisk(cardPath, m => m.includes('@done:'), 15000)
    expect(md1, `勾选落盘 @done:${TODAY}`).toContain(`- [x] 任务甲 @2026-12-20 @done:${TODAY}`)
    await shot(page, 'w7p4-checked-done.png')
    // 取消勾选：@done 摘除、截止保留、回 todo
    await page.evaluate(`(() => {
      const box = [...document.querySelectorAll('[aria-label="任务清单"] input[type="checkbox"][aria-label="标记未完成"]')]
        .find(c => (c.parentElement?.textContent ?? '').includes('任务甲'))
      box?.click()
      return !!box
    })()`)
    const md2 = await untilDisk(cardPath, m => !m.includes('@done:'), 15000)
    expect(md2, '取消勾选回写 - [ ] 且无 @done').toContain('- [ ] 任务甲 @2026-12-20')
    await shot(page, 'w7p4-unchecked.png')
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
  }
})

test('W7-P6 删 .nova 重建 → 项目/任务零丢失（字段/状态/嵌套全还原）', async ({}, testInfo) => {
  test.setTimeout(360_000)
  const tasks = ['- [x] 已完成任务 @2026-12-10 @done:2026-12-11', '- [ ] 进行中任务 @doing @2026-12-20 @重要', '  - [ ] 嵌套子任务', '- [x] 已取消任务 @取消']
  const { home, userdata, vault, cardPath } = stageVault('w7-p6-rebuild', tasks, ['2026-12-17 创建项目卡', '2026-12-17 里程碑：索引切换完成'])
  const before = fs.readFileSync(cardPath, 'utf8')
  const port1 = await freePort(9460)
  const app1 = await launchApp(port1, home, userdata, DEV_URL)
  const page1 = app1.page
  try {
    await dismissConsent(page1)
    await openBoard(page1)
    const col = (s: string) => `[...document.querySelectorAll('[aria-label="看板"] [data-status="${s}"] [data-task]')].map(e => e.getAttribute('data-task'))`
    const cols1 = await page1.evaluate(`({ todo: ${col('todo')}, doing: ${col('doing')}, done: ${col('done')}, cancelled: ${col('cancelled')} })`)
    expect(cols1.doing).toContain('进行中任务')
    expect(cols1.todo).toContain('嵌套子任务')
    expect(cols1.done).toContain('已完成任务')
    expect(cols1.cancelled).toContain('已取消任务')
    await shot(page1, 'w7p6-before-rebuild.png')
  } finally {
    await stopAll()
  }
  // 删 .nova（真实重建口径）
  fs.rmSync(`${vault}/.nova`, { recursive: true, force: true })
  const port2 = await freePort(9460)
  const app2 = await launchApp(port2, home, userdata, DEV_URL)
  const page2 = app2.page
  try {
    await dismissConsent(page2)
    await waitMounted(page2)
    await page2.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="项目"]')?.click()`)
    expect(await until(page2, `[...document.querySelectorAll('[aria-label="项目视图"] button')].some(b => b.textContent.includes('${NAME}'))`, 20000, 300), '重建后项目仍在列表').toBeTruthy()
    // 卡片 md 不被重建改写
    expect(fs.readFileSync(cardPath, 'utf8'), '盘上卡 md 逐字节不变').toBe(before)
    await page2.evaluate(`[...document.querySelectorAll('[aria-label="项目视图"] button')].find(b => b.textContent.includes('${NAME}'))?.click()`)
    expect(await until(page2, `!!document.querySelector('[aria-label="项目详情"] [aria-label="看板"]')`, 15000, 300), '看板打开').toBeTruthy()
    const col = (s: string) => `[...document.querySelectorAll('[aria-label="看板"] [data-status="${s}"] [data-task]')].map(e => e.getAttribute('data-task'))`
    const cols = await page2.evaluate(`({ todo: ${col('todo')}, doing: ${col('doing')}, done: ${col('done')}, cancelled: ${col('cancelled')} })`)
    expect(cols.doing, 'doing 列还原').toContain('进行中任务')
    expect(cols.todo, 'todo/嵌套还原').toContain('嵌套子任务')
    expect(cols.done, 'done 还原').toContain('已完成任务')
    expect(cols.cancelled, 'cancelled 还原').toContain('已取消任务')
    // 主页项目卡也有投影（重建后入口不哑）
    await page2.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="主页"]')?.click()`)
    expect(await until(page2, `!!document.querySelector('[aria-label="打开项目${NAME}"]')`, 15000, 300), '主页项目卡投影还原').toBeTruthy()
    expect(await page2.textContent(`[aria-label="打开项目${NAME}"]`), '进度行').toContain('任务 2/4')
    await shot(page2, 'w7p6-after-rebuild.png')
  } catch (e) {
    await attachOnFailure(page2, testInfo)
    throw e
  } finally {
    await stopAll()
  }
})

test('W7-P7 收敛落盘：日历/依赖/我的任务入口不可见', async ({}, testInfo) => {
  test.setTimeout(240_000)
  const { home, userdata } = stageVault('w7-p7-converge', ['- [ ] 任务甲'], ['2026-12-17 创建项目卡'])
  const port = await freePort(9460)
  const app = await launchApp(port, home, userdata, DEV_URL)
  const page = app.page
  try {
    await dismissConsent(page)
    await waitMounted(page)
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="项目"]')?.click()`)
    expect(await until(page, `!!document.querySelector('[aria-label="项目视图"]')`, 15000, 300), '项目视图打开').toBeTruthy()
    // 列表层：无「我的任务」聚合入口
    const listText = await page.evaluate(`document.querySelector('[aria-label="项目视图"]').textContent`)
    expect(listText, '项目列表无「我的任务」').not.toContain('我的任务')
    // 详情层：分区 tab 恰为六项，无日历/依赖
    await page.evaluate(`[...document.querySelectorAll('[aria-label="项目视图"] button')].find(b => b.textContent.includes('${NAME}'))?.click()`)
    expect(await until(page, `!!document.querySelector('[aria-label="项目分区"]')`, 15000, 300), '详情分区打开').toBeTruthy()
    const tabs = await page.evaluate(`[...document.querySelectorAll('[aria-label="项目分区"] [role="tab"]')].map(b => b.textContent.trim())`)
    expect(tabs, `分区恰为六项（实得 ${JSON.stringify(tabs)}）`).toEqual(['看板', '甘特', '时间线', '文档', 'AI 助手', '运行'])
    const detailText = await page.evaluate(`document.querySelector('[aria-label="项目详情"]').textContent`)
    expect(detailText, '详情无「日历」').not.toContain('日历')
    expect(detailText, '详情无「依赖」').not.toContain('依赖')
    expect(detailText, '详情无「我的任务」').not.toContain('我的任务')
    await shot(page, 'w7p7-detail-tabs.png')
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
  }
})

test('W7-P8 命令面板「项目：<名>」直达看板', async ({}, testInfo) => {
  test.setTimeout(240_000)
  const { home, userdata } = stageVault('w7-p8-palette', ['- [ ] 任务甲'], ['2026-12-17 创建项目卡'])
  const port = await freePort(9460)
  const app = await launchApp(port, home, userdata, DEV_URL)
  const page = app.page
  try {
    await dismissConsent(page)
    await waitMounted(page)
    await runPalette(page, `项目：${NAME}`, `项目：${NAME}`)
    const t0 = Date.now()
    expect(await until(page, `!!document.querySelector('[aria-label="项目详情"] [aria-label="看板"]')`, 8000, 50), '面板 run 直达看板').toBeTruthy()
    console.log(`W7P8-TIMING palette-to-board=${Date.now() - t0}ms`)
    await shot(page, 'w7p8-palette-landing.png')
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
  }
})

test('W7-P5 拆解采纳与周报：Diff 确认后真落盘（取消零写盘见 projects-redesign AC5）', async ({}, testInfo) => {
  test.setTimeout(300_000)
  const AI_PORT = 18640
  const { home, userdata, vault, cardPath } = stageVault('w7-p5-adopt', ['- [ ] 任务甲'], ['2026-12-17 创建项目卡'])
  seedAi(home, { base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat' })
  const { server: aiSrv } = await startMockAI(AI_PORT, { chatAnswer: '## 本周小结\n\n完成了读取链路梳理，切换到增量索引。' })
  const port = await freePort(9460)
  const app = await launchApp(port, home, userdata, DEV_URL)
  const page = app.page
  try {
    await dismissConsent(page)
    await openBoard(page)
    await page.evaluate(`[...document.querySelectorAll('[role="tab"]')].find(b => b.textContent.trim() === 'AI 助手')?.click()`)
    // ① 拆解采纳：建议 → 勾选 → 预览写入 → Diff → 应用 → 卡上真出现勾选行
    await clickButton(page, 'AI 拆解目标')
    expect(await until(page, `!!document.querySelector('input[aria-label^="建议任务"]')`), '拆解建议已返回').toBeTruthy()
    await page.evaluate(`document.querySelector('input[aria-label^="建议任务"]').click()`)
    const picked = await page.evaluate(`document.querySelector('input[aria-label^="建议任务"]').getAttribute('aria-label').replace('建议任务 ', '')`)
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent.includes('预览写入'))?.click()`)
    expect(await until(page, `!!document.querySelector('[role="dialog"][aria-label="AI 拆解采纳 · ${NAME}"]')`), '拆解 DiffView 弹出').toBeTruthy()
    await shot(page, 'w7p5-breakdown-diff.png')
    await page.evaluate(`[...document.querySelectorAll('[role="dialog"] button')].find(b => b.textContent.trim() === '应用')?.click()`)
    const md1 = await untilDisk(cardPath, m => m.includes(`- [ ] ${picked}`), 15000)
    expect(md1, '采纳后任务行落在卡上').toContain(`## 任务`)
    expect(md1).toContain(`- [ ] ${picked}`)
    // ② 周报：产出 → Diff → 应用 → 总结 md 落盘 + 卡文档节关联 + 记录行
    await clickButton(page, '生成本周总结')
    expect(await until(page, `!!document.querySelector('[role="dialog"][aria-label="AI 周报落盘 · ${NAME}"]')`, 30000, 300), '周报 DiffView 弹出').toBeTruthy()
    await shot(page, 'w7p5-summary-diff.png')
    await page.evaluate(`[...document.querySelectorAll('[role="dialog"] button')].find(b => b.textContent.trim() === '应用')?.click()`)
    const md2 = await untilDisk(cardPath, m => m.includes('进度总结归档：'), 20000)
    expect(md2, '记录行追加').toContain('进度总结归档：')
    expect(md2, '文档节新增关联').toContain('- [[')
    const rel = md2.split('进度总结归档：')[1]?.split('\n')[0]?.trim() ?? ''
    expect(fs.existsSync(path.join(vault, rel)), `总结 md 落盘：${rel}`).toBeTruthy()
    expect(fs.readFileSync(path.join(vault, rel), 'utf8'), '总结内容来自模型产出').toContain('本周小结')
    await shot(page, 'w7p5-summary-landed.png')
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    aiSrv.close()
    await stopAll()
  }
})

// ================= 消息面补强 =================

test('W7-M 双遗留渠道灰显 + 水位幂等（同 id 重发不重复转录）+ 删 .nova 重建续档', async ({}, testInfo) => {
  test.setTimeout(600_000)
  const AI_PORT = 18641
  const { home, userdata, dir } = stage('w7-msg')
  const vault = `${dir}/vault`
  fs.mkdirSync(`${vault}/pages`, { recursive: true })
  fs.writeFileSync(`${vault}/pages/主页.md`, '# 主页\n\n启动默认打开的笔记。\n')
  await sleep(1200)
  // 存量残留：mp + wxpersonal 双渠道（灰显「已停止支持」，仅可删）
  writeHomeConfig(home, vault, { messaging_archive_enabled: true, channels: [
    { id: 'ch-mp', kind: 'mp', name: '旧公众号', enabled: true, created_at: 1, last_active_at: null },
    { id: 'ch-wxp', kind: 'wxpersonal', name: '旧个人微信', enabled: true, created_at: 1, last_active_at: null },
  ] })
  seedAi(home, { base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat' })
  const { server: aiSrv } = await startMockAI(AI_PORT, { chatAnswers: ['回答一', '回答二', '回答三'], streamDelay: 5 })
  const feishu = await fakeFeishu()
  const port1 = await freePort(9460)
  const app = await launchApp(port1, home, userdata, { NOVA_CORE_CMD: path.join(ROOT, 'app', 'src-tauri', 'target', 'debug', 'nova-core.exe'), NOVA_MSG_FEISHU_API: feishu.api, NOVA_MSG_FEISHU_WS: feishu.base })
  const page = app.page
  const archiveFile = path.join(vault, '消息', '飞书机器人-ou_e2e.md')
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    // 配置飞书（凭据假服务）→ 长连接
    await page.evaluate(`document.querySelector('[aria-label="消息通道"]')?.click()`)
    await until(page, `!!document.querySelector('[aria-label="消息通道视图"]')`, 15000, 300)
    // ① 支持面恰好三渠道 + 双遗留灰显行
    const rows = await page.evaluate(`[...document.querySelectorAll('[aria-label^="健康条 "]')].map(b => b.getAttribute('aria-label'))`)
    expect(rows.filter(r => r && !r.includes('公众号') && !r.includes('个人微信')), `支持渠道三行（${JSON.stringify(rows)}）`).toHaveLength(3)
    expect(rows.join()).toContain('公众号')
    expect(rows.join()).toContain('个人微信')
    const wxRow = await page.evaluate(`document.querySelector('[aria-label="健康条 个人微信"]')?.textContent ?? ''`)
    expect(wxRow, 'wxpersonal 灰显已停止支持').toContain('已停止支持')
    await shot(page, 'w7m-legacy-rows.png')

    await page.evaluate(`document.querySelector('[aria-label="健康条 飞书机器人"]').click()`)
    await until(page, `!!document.querySelector('[aria-label="App ID"]')`, 10000, 300)
    await page.evaluate(setInput('App ID', 'cli_a'))
    await page.evaluate(setInput('App Secret', 's3cret'))
    await page.evaluate(clickText('保存并连接'))
    expect(await until(page, `document.body.textContent.includes('已连接')`, 30000, 500), '飞书长连接建立').toBeTruthy()

    // ② 第一轮：入站 → 回发 → 归档一节
    feishu.push('重发幂等问题一', 'om_w7_1')
    const deadline1 = Date.now() + 30000
    while (feishu.replies.length < 1 && Date.now() < deadline1) await sleep(200)
    expect(feishu.replies.length, '第一轮收到回发').toBe(1)
    let md = ''
    for (let i = 0; i < 150; i++) {
      if (fs.existsSync(archiveFile)) {
        md = fs.readFileSync(archiveFile, 'utf8')
        if (md.split(/^### /gm).length - 1 >= 1 && md.includes('> 重发幂等问题一')) break
      }
      await sleep(200)
    }
    expect(md.includes('> 重发幂等问题一'), '归档含第一轮原文').toBeTruthy()
    expect((md.match(/^### /gm) ?? []).length, '归档恰一节').toBe(1)
    // ③ 水位幂等：同 message_id 重发 → 不重复转录（无第二次回发、归档逐字节不变）
    feishu.push('重发幂等问题一', 'om_w7_1')
    await sleep(6000)
    expect(feishu.replies.length, '重发不产生第二次回发').toBe(1)
    expect(fs.readFileSync(archiveFile, 'utf8'), '重发后归档逐字节不变').toBe(md)
    await shot(page, 'w7m-watermark-idempotent.png')
    // ④ 第二轮（新 id）：新节追加、水位递增
    feishu.push('重发幂等问题二', 'om_w7_2')
    const deadline2 = Date.now() + 30000
    while (feishu.replies.length < 2 && Date.now() < deadline2) await sleep(200)
    expect(feishu.replies.length, '第二轮收到回发').toBe(2)
    for (let i = 0; i < 150; i++) {
      md = fs.readFileSync(archiveFile, 'utf8')
      if ((md.match(/^### /gm) ?? []).length >= 2 && md.includes('> 重发幂等问题二')) break
      await sleep(200)
    }
    expect((md.match(/^### /gm) ?? []).length, '两轮两节无重复').toBe(2)
    expect(md.match(/^---$/gm)?.length, 'frontmatter 仅一份').toBe(2)

    // ⑤ 删 .nova 重建 → 续档：旧节保留，新轮 append 进同一档
    await stopAll()
    fs.rmSync(path.join(vault, '.nova'), { recursive: true, force: true })
    const beforeRebuild = md
    const port2 = await freePort(9460)
    const app2 = await launchApp(port2, home, userdata, { NOVA_CORE_CMD: path.join(ROOT, 'app', 'src-tauri', 'target', 'debug', 'nova-core.exe'), NOVA_MSG_FEISHU_API: feishu.api, NOVA_MSG_FEISHU_WS: feishu.base })
    const page2 = app2.page
    try {
      await until(page2, `!!document.querySelector('.ProseMirror')`, 60000, 500)
      await dismissConsent(page2)
      // 渠道档案在 settings（不在 .nova）：重启自动重连
      expect(await until(page2, `document.body.textContent.includes('已连接')`, 60000, 1000), '重建后长连接自动恢复').toBeTruthy()
      feishu.push('重发幂等问题三', 'om_w7_3')
      const deadline3 = Date.now() + 30000
      while (feishu.replies.length < 3 && Date.now() < deadline3) await sleep(200)
      expect(feishu.replies.length, '重建后第三轮回发').toBe(3)
      let md3 = ''
      for (let i = 0; i < 150; i++) {
        md3 = fs.readFileSync(archiveFile, 'utf8')
        if ((md3.match(/^### /gm) ?? []).length >= 3 && md3.includes('> 重发幂等问题三')) break
        await sleep(200)
      }
      expect(md3.includes('> 重发幂等问题一') && md3.includes('> 重发幂等问题二'), '旧节保留（历史不丢）').toBeTruthy()
      expect((md3.match(/^### /gm) ?? []).length, '续档三节').toBe(3)
      expect(md3.startsWith(beforeRebuild.slice(0, beforeRebuild.indexOf('\n### ', 10))), '旧字节未被改写（append-only）').toBeTruthy()
      await shot(page2, 'w7m-rebuild-continue.png')
    } finally {
      await stopAll()
    }
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await feishu.close()
    aiSrv.close()
    await stopAll()
  }
})
