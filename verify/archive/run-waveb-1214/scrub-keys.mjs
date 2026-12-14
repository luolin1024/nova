// 钥匙串孤儿 Key 清理探针：只清本验收各次运行产生的连接 Key（id 清单硬编码在 ORPHANS）。
// 原理：临时 settings.json 携带这些连接 → 启动真壳 → ai_set_config clear_api_key（真链路删钥匙串）→ 恢复原 settings.json。
// 不碰 ai-key:default / refresh-token / research-* （用户真实数据）。
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..', '..')
const desktop = path.join(repo, 'desktop')
const HOME = path.join(here, 'home')
const SETTINGS = path.join(HOME, 'settings.json')
const ORPHANS = ['cmxmw3qua', 'cmxmwttem', 'cmxmwyzbj', 'cmxmxc7ei', 'cmxmxqs9v', 'cmxmwmu1p', 'cmxmwi8bm', 'cmxmxizwv', 'cmxmxt97o', 'cmxmxld4s', 'cmxmxhcb6', 'cmxmxfcjm', 'cmxmwq3ol']
const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { _electron } = requireFromApp('playwright')

const keep = fs.readFileSync(SETTINGS, 'utf8')
try {
  fs.writeFileSync(SETTINGS, JSON.stringify({
    recent_vaults: ['D:/Projects/2070/nova/verify/run-waveb-1214/vault'],
    last_vault: 'D:/Projects/2070/nova/verify/run-waveb-1214/vault',
    ai_connections: ORPHANS.map((id, i) => ({ id, name: `orphan-${i}`, base_url: 'http://127.0.0.1:9/v1', api_protocol: 'openai' })),
    ai_models: [],
    active_chat_model_id: '',
  }))
} catch {}

try {
  const app = await _electron.launch({
    args: ['.'],
    cwd: desktop,
    executablePath: path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe'),
    env: { ...process.env, NOVA_HOME: HOME, NOVA_CORE_CMD: 'D:/navo-target-qa/debug/nova-core.exe', ELECTRON_RENDERER_URL: 'http://localhost:1420' },
  })
  const win = await app.firstWindow()
  await win.locator('nav[aria-label="工作模式"]').waitFor({ state: 'visible', timeout: 60000 })
  for (const id of ORPHANS) {
    const r = await win.evaluate((cid) =>
      window.__TAURI_INTERNALS__.invoke('ai_set_config', { config: { connection_id: cid, clear_api_key: true } }).then(() => 'ok').catch(e => String(e?.message ?? e)), id)
    console.log(`[scrub] ${id}: ${r}`)
  }
  await Promise.race([app.close(), new Promise(r => setTimeout(r, 20000))])
} finally {
  fs.writeFileSync(SETTINGS, keep)
}
console.log('[scrub] done')
process.exit(0)
