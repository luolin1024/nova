// 一次性清理探针：启动真壳，经真链路清掉上次运行留在系统钥匙串的连接 Key，然后退出
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..', '..')
const desktop = path.join(repo, 'desktop')
const HOME = path.join(here, 'home')
const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { _electron } = requireFromApp('playwright')

const s = JSON.parse(fs.readFileSync(path.join(HOME, 'settings.json'), 'utf8'))
const ids = (s.ai_connections ?? []).map(c => c.id)
console.log(`[cleanup] connections: ${JSON.stringify(ids)}`)

const app = await _electron.launch({
  args: ['.'],
  cwd: desktop,
  executablePath: path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe'),
  env: { ...process.env, NOVA_HOME: HOME, NOVA_CORE_CMD: 'D:/navo-target-qa/debug/nova-core.exe', ELECTRON_RENDERER_URL: 'http://localhost:1420' },
})
const win = await app.firstWindow()
await win.locator('nav[aria-label="工作模式"]').waitFor({ state: 'visible', timeout: 60000 })
for (const id of ids) {
  const r = await win.evaluate((cid) =>
    window.__TAURI_INTERNALS__.invoke('ai_set_config', { config: { connection_id: cid, clear_api_key: true } }).then(() => 'ok').catch(e => String(e?.message ?? e)), id)
  console.log(`[cleanup] clear ${id}: ${r}`)
}
await app.close()
console.log('[cleanup] done')
process.exit(0)
