// 探针：复用 w4-check 的基建形状，直查 slash 直发后 research 任务状态与 UI 错误
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'

const ROOT = 'D:/Projects/2070/navo'
const EXE = process.env.NOVA_W4_EXE ?? `${ROOT}/app/src-tauri/target/debug/app.exe`
const RUN = 'D:/navo-probe/run'
const VAULT = `${RUN}/vault`
const HOME = `${RUN}/home`
fs.rmSync(RUN, { recursive: true, force: true })
fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
fs.mkdirSync(HOME, { recursive: true })
fs.writeFileSync(`${VAULT}/pages/a.md`, '# 甲\n甲的内容')
fs.writeFileSync(`${HOME}/ai.json`, JSON.stringify({ base_url: 'http://127.0.0.1:9/v1', chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false, research: { provider: 'tavily', max_sub_questions: 5, max_sources: 10, tavily_base_url: 'http://127.0.0.1:9', brave_base_url: '' } }))
fs.writeFileSync(`${HOME}/settings.json`, JSON.stringify({ last_vault: VAULT }))

const child = spawn(EXE, [], { cwd: EXE.replace(/[^/\\]+$/, ''), detached: true, stdio: 'ignore', env: { ...process.env, NOVA_HOME: HOME, WEBVIEW2_USER_DATA_FOLDER: `${RUN}/ud`, NOVA_CDP_PORT: '9377' } })
const sleep = ms => new Promise(r => setTimeout(r, ms))
let ws
for (let i = 0; i < 60 && !ws; i++) { await sleep(1000); try { ws = new WebSocket('ws://127.0.0.1:9377') ; await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej }) } catch {} }
const evalJs = expr => new Promise(res => { const id = Math.random(); const on = m => { const d = JSON.parse(m.data); if (d.id === id) { ws.removeEventListener('message', on); res(d.result?.result?.value ?? d.result?.result) } }; ws.addEventListener('message', on); ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression: expr, awaitPromise: true, returnByValue: true } })) })
await sleep(6000)
console.log('editor:', await evalJs(`!!document.querySelector('.ProseMirror')`))
console.log('dock:', await evalJs(`[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '').includes('AI 助手'))?.click(); !!document.querySelector('aside textarea')`))
// 配 research key（直调命令，走 dogfood 同款）
console.log('cfg:', await evalJs(`window.__TAURI_INTERNALS__.invoke('research_set_config', { patch: { tavily_key: 'sk-probe' } }).then(() => 'ok').catch(e => 'ERR ' + e)`))
await evalJs(`window.dispatchEvent(new Event('nova:ai-config-changed')); true`)
// 键入 / 触发补全
await evalJs(`(() => { const ta = document.querySelector('aside textarea'); const s = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; s.call(ta, '/'); ta.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
await sleep(1200)
console.log('candidates:', await evalJs(`[...document.querySelectorAll('[aria-label="技能补全"] [role="option"]')].map(b => b.textContent)`))
// 直发
await evalJs(`(() => { const ta = document.querySelector('aside textarea'); const s = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; s.call(ta, '/knowledge-research 调研一下甲'); ta.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
await sleep(500)
console.log('btns:', await evalJs(`[...document.querySelectorAll('aside button')].map(b => b.textContent?.trim()).filter(Boolean)`))
await evalJs(`[...document.querySelectorAll('aside button')].find(b => b.textContent?.trim() === '发送')?.click(); true`)
await sleep(8000)
console.log('research_list:', await evalJs(`window.__TAURI_INTERNALS__.invoke('research_list', { root: ${JSON.stringify(VAULT)} }).then(r => JSON.stringify(r.map(t => [t.state, t.error]).slice(0, 2))).catch(e => 'ERR ' + e)`))
console.log('errline:', await evalJs(`document.querySelector('aside')?.textContent?.slice(0, 400)`))
child.kill()
process.exit(0)
