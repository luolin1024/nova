// 阶段 3 段二 ③ 接线冒烟探针（用毕归档 verify/archive/）：
// ① Electron 壳 + 新 dispatch 面（mcp_list_servers / telemetry_set_enabled / ai_local_model_status）
// ② __bootstrap：内置技能补齐 + 官方插件 + MCP autostart 无炸
// ③ loopback MAP：nova-asset.localhost → 127.0.0.1 经 __asset_serve（404 白名单外 + 200 库内）
// ④ crash.ts：js_error 落盘 + 业务日志 ERROR 痕；退出 user_exit 留痕
import { expect, test } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { launchApp, sleep, stage, stopAll, until, writeHomeConfig } from './helpers.ts'

test('probe ③：dispatch 扩面 + bootstrap + loopback + crash 接线', async ({}, testInfo) => {
  test.setTimeout(240_000)
  const { home, userdata, dir } = stage('probe-p3')
  const vault = path.join(dir, 'vault')
  fs.mkdirSync(path.join(vault, 'attachments'), { recursive: true })
  fs.writeFileSync(path.join(vault, 'a.md'), '# 甲\n\n正文\n')
  // 1×1 png
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  const assetName = 'deadbeefdeadbeef.png'
  fs.writeFileSync(path.join(vault, 'attachments', assetName), png)
  writeHomeConfig(home, vault)
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ last_vault: vault, recent_vaults: [vault], theme: 'light', pages_folder: 'pages', mode: 'vault', image_dir: 'attachments' }))

  const app = await launchApp(9457, home, userdata)
  try {
    // ① 工作模式渲染 = shell + sidecar + 新 dispatch 基础面活着
    await until(app.page, `!!document.querySelector('[aria-label="工作模式"]')`, 60000, 500)
    // ② __bootstrap 产物：内置技能补齐进 $NOVA_HOME/skills/（boot 数秒内完成）
    await sleep(2500)
    const skillDirs = fs.readdirSync(path.join(home, 'skills')).filter((d) => d.startsWith('knowledge-'))
    expect(skillDirs.length, `内置技能应补齐（__bootstrap）：${skillDirs.join(',')}`).toBeGreaterThan(0)
    // ③ 新 dispatch 面直调（经 renderer invoke 桥）
    const mcp = await app.page.evaluate(`window.__TAURI_INTERNALS__.invoke('mcp_list_servers', {})`)
    expect(Array.isArray(mcp), 'mcp_list_servers 数组形状').toBe(true)
    await app.page.evaluate(`window.__TAURI_INTERNALS__.invoke('telemetry_set_enabled', { enabled: false })`)
    const model = await app.page.evaluate(`window.__TAURI_INTERNALS__.invoke('ai_local_model_status', {})`)
    expect(model.downloaded !== undefined, 'ai_local_model_status 形状').toBe(true)
    const ledger = await app.page.evaluate(`window.__TAURI_INTERNALS__.invoke('cloud_ledger_get', { root: ${JSON.stringify(vault)} })`)
    expect(ledger === null, '空账本 None').toBe(true)
    // ④ loopback：白名单外 404；库内 1×1 png 200。CSP connect-src 不含 nova-asset（fetch 被拦，
    // 协议期同口径），探测走 <img> 的 img-src 通道（s18 loadOf 同形）
    const loadOf = (src: string) => app.page.evaluate(`new Promise(res => { const i = new Image(); i.onload = () => res(200); i.onerror = () => res(404); i.src = ${JSON.stringify(src)} })`)
    expect(await loadOf('http://nova-asset.localhost/pages/x.md'), '白名单外扩展名 404').toBe(404)
    expect(await loadOf(`http://nova-asset.localhost/attachments/${assetName}`), '库内白名单图片 200').toBe(200)
    expect(await loadOf('http://nova-asset.localhost/%2e%2e/secret.png'), '协议 ../ 越界 404').toBe(404)
    // ⑤ crash：js_error 落盘 + 业务日志 ERROR
    await app.page.evaluate(`setTimeout(() => { void Promise.reject(new Error('probe 拒绝探针')) }, 0)`)
    await sleep(1500)
    const crashLog = fs.readdirSync(path.join(home, 'logs')).find((f) => f.startsWith('nova-crash.'))
    expect(!!crashLog, 'nova-crash.<date>.log 存在').toBe(true)
    const line = fs.readFileSync(path.join(home, 'logs', crashLog ?? ''), 'utf8').split('\n').find((l) => l.includes('\tjs_error\trejection\t'))
    expect(!!line, 'crash 行格式 kind/code').toBe(true)
    const biz = fs.readdirSync(path.join(home, 'logs')).find((f) => f.startsWith('nova.') && !f.startsWith('nova-crash'))
    expect(fs.readFileSync(path.join(home, 'logs', biz ?? ''), 'utf8').includes('ERROR crash:'), '业务日志 ERROR 痕').toBe(true)
  } finally {
    await stopAll(app)
  }
  // ⑥ 退出留痕不在此验：E2E 收尾 taskkill /F 跳过 will-quit（Tauri 期同口径），user_exit 由
  // 正常关窗路径写（index.ts will-quit → recordExit，接线已在）
})

