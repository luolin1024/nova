// T-105 验收探针（AC-L1/AC-L2）：新 sidecar 起动 + 打开含旧 learning 表的 vault 不炸；
// dispatch 面无 learning 命令（真 invoke 验证）。运行：node verify/run-wavea-1214/probe-learning.mjs
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'

const EXE = 'D:/navo-target-qa/debug/nova-core.exe'
const base = path.resolve(import.meta.dirname)
const home = path.join(base, 'lt-home')
const vault = path.join(base, 'lt-vault')
fs.mkdirSync(path.join(vault, 'pages'), { recursive: true })
fs.mkdirSync(home, { recursive: true })
fs.writeFileSync(path.join(vault, 'pages', '主页.md'), '# 主页\n\n旧库仿真\n')

const out = []
const say = (...a) => { console.log(...a); out.push(a.join(' ')) }

// 行协议客户端：NDJSON 请求 → 按 id 收响应（事件行旁路）
function rpc(env, calls, timeoutMs = 30000) {
  return new Promise(resolve => {
    const child = spawn(EXE, [], { cwd: base, env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stderr = ''
    const rl = readline.createInterface({ input: child.stdout })
    const pending = new Set(calls.map(c => c.id))
    const events = []
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      try { child.stdin.end() } catch {}
      const t = setTimeout(() => { try { child.kill() } catch {} }, 8000)
      child.once('exit', () => { clearTimeout(t); resolve({ calls, stderr, events, exit: child.exitCode }) })
    }
    rl.on('line', l => {
      let v; try { v = JSON.parse(l) } catch { return }
      if (v.event != null) { events.push(v); return }
      const c = calls.find(x => x.id === v.id && !x.resp)
      if (c) { c.resp = v; pending.delete(v.id); if (pending.size === 0) done() }
    })
    child.stderr.on('data', d => { stderr += d })
    for (const c of calls) child.stdin.write(JSON.stringify({ id: c.id, method: c.method, params: c.params ?? {} }) + '\n')
    setTimeout(() => {
      if (pending.size > 0 && !settled) {
        say(`[timeout] 未收到响应: ${calls.filter(c => !c.resp).map(c => c.method).join(',')}`)
        try { child.kill() } catch {}
        settled = true
        child.once('exit', () => resolve({ calls, stderr, events, exit: child.exitCode, timeout: true }))
      }
    }, timeoutMs)
  })
}

const envOf = extra => ({ ...process.env, NOVA_HOME: home, NOVA_CORE_ALLOW_ROOT: vault, ...extra })
const respOf = (r, id) => r.calls.find(c => c.id === id)?.resp

// ---- 阶段一：fresh vault 正常打开（V24 新库）----
const r1 = await rpc(envOf(), [
  { id: 1, method: '__bootstrap' },
  { id: 2, method: 'open_vault', params: { root: vault } },
  { id: 3, method: 'list_notes', params: { root: vault } },
])
for (const [id, name] of [[1, '__bootstrap'], [2, 'open_vault'], [3, 'list_notes']]) say(`阶段一 ${name}: ok=${respOf(r1, id)?.ok}`)
say(`阶段一 stderr: ${JSON.stringify((r1.stderr || '').slice(0, 300))}, exit=${r1.exit}`)
if ([1, 2, 3].some(id => respOf(r1, id)?.ok !== true)) { say('RESULT: PHASE1_FAIL'); process.exit(1) }

// ---- 阶段二：把库改回「旧库仿真」——V24 schema + 旧形状 learning 两表 + user_version=23 ----
const py = spawnSync('python', ['-c', `
import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
c.execute("CREATE TABLE learning_materials (id TEXT PRIMARY KEY, vault_root TEXT NOT NULL, doc_path TEXT NOT NULL, title TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'knowledge', goal TEXT NOT NULL DEFAULT '', toc_json TEXT NOT NULL DEFAULT '[]', project_id TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)")
c.execute("CREATE TABLE learning_mastery (material_id TEXT NOT NULL, chapter_idx INTEGER NOT NULL, vault_root TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'none', quiz_json TEXT NOT NULL DEFAULT '[]', PRIMARY KEY (material_id, chapter_idx))")
c.execute("INSERT INTO learning_materials (id,vault_root,doc_path,title,created_at,updated_at) VALUES ('m1','/v','attachments/learning/a.pdf','甲',1,1)")
c.execute("PRAGMA user_version=23")
c.commit()
print('learning_tables=', c.execute("SELECT count(*) FROM sqlite_master WHERE type='table' AND name LIKE 'learning%'").fetchone()[0], 'user_version_set=23')
`, path.join(vault, '.nova', 'index.db')])
say(`夹具改造: ${(py.stdout.toString() + py.stderr.toString()).trim()}`)
if (py.status !== 0) { say('RESULT: FIXTURE_FAIL'); process.exit(1) }

// ---- 阶段三：新 sidecar 打开旧库 → V24 drop 迁移应无 panic；learning_xxx 应未知命令 ----
const r2 = await rpc(envOf(), [
  { id: 1, method: '__bootstrap' },
  { id: 2, method: 'open_vault', params: { root: vault } },
  { id: 3, method: 'list_notes', params: { root: vault } },
  { id: 4, method: 'learning_candidates', params: { root: vault } },
  { id: 5, method: 'vault_list', params: {} },
], 40000)
say(`AC-L1 __bootstrap: ok=${respOf(r2, 1)?.ok} open_vault: ok=${respOf(r2, 2)?.ok} result=${JSON.stringify(respOf(r2, 2)?.result)?.slice(0, 120)} list_notes: ok=${respOf(r2, 3)?.ok}`)
say(`AC-L1 stderr(panic 面): ${JSON.stringify((r2.stderr || '').slice(0, 300))}, exit=${r2.exit}`)
say(`AC-L2 learning_candidates: ok=${respOf(r2, 4)?.ok} err=${JSON.stringify(respOf(r2, 4)?.err)}`)
say(`AC-L2 vault_list(点名验证): ok=${respOf(r2, 5)?.ok} err=${JSON.stringify(respOf(r2, 5)?.err)}`)

// ---- 阶段四：迁移结果落库核验 ----
const pv = spawnSync('python', ['-c', `
import sqlite3, os, sys
p = sys.argv[1]
c = sqlite3.connect(p)
uv = c.execute('PRAGMA user_version').fetchone()[0]
lt = c.execute("SELECT count(*) FROM sqlite_master WHERE type='table' AND name LIKE 'learning%'").fetchone()[0]
bak = p + '.bak'
buv = sqlite3.connect(bak).execute('PRAGMA user_version').fetchone()[0] if os.path.exists(bak) else None
print(f'user_version={uv} learning_tables_left={lt} bak_exists={os.path.exists(bak)} bak_user_version={buv}')
`, path.join(vault, '.nova', 'index.db')])
const mig = (pv.stdout.toString() + pv.stderr.toString()).trim()
say(`迁移核验: ${mig}`)

// ---- 汇总 ----
const acL1 = respOf(r2, 1)?.ok === true && respOf(r2, 2)?.ok === true && respOf(r2, 3)?.ok === true
  && !(r2.stderr || '').includes('panic')
  && mig.includes('user_version=24') && mig.includes('learning_tables_left=0') && mig.includes('bak_exists=True')
const acL2a = respOf(r2, 4)?.ok === false && respOf(r2, 4)?.err?.code === -32601
const acL2b = respOf(r2, 5)?.ok === false && respOf(r2, 5)?.err?.code === -32601
say(`VERDICT: AC-L1=${acL1 ? 'PASS' : 'FAIL'} AC-L2(runtime, learning_candidates)=${acL2a ? 'PASS' : 'FAIL'} vault_list 未知命令=${acL2b}`)
fs.writeFileSync(path.join(base, 'learning-evidence.log'), out.join('\n'))
