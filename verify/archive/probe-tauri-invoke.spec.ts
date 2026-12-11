// 探针（verify/archive 归档位）：s30「在系统中显示」invoke 拦截手法取证——
// __TAURI_INTERNALS__ 是否 frozen / invoke 属性描述符 / 运行期重挂是否生效。
// 运行：cd app && node node_modules/playwright/cli.js test --config ../verify/e2e/playwright.config.ts ../verify/archive/probe-tauri-invoke.spec.ts
import fs from 'node:fs'
import { test } from '@playwright/test'
import { stage, launchApp, stopAll, writeHomeConfig, until } from '../e2e/helpers'

test('probe __TAURI_INTERNALS__ invoke patchability', async ({}, testInfo) => {
  const { home, userdata, dir } = stage('probe-invoke')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/a.md`, '# 甲\n')
  writeHomeConfig(home, VAULT)
  const app = await launchApp(9461, home, userdata)
  try {
    await until(app.page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    const r = await app.page.evaluate(`(() => {
      const i = window.__TAURI_INTERNALS__
      const desc = Object.getOwnPropertyDescriptor(i, 'invoke')
      const orig = i.invoke
      let writeErr = null
      try {
        i.invoke = function (cmd, args) { return orig.call(i, cmd, args) }
      } catch (e) {
        writeErr = String(e)
      }
      return JSON.stringify({
        frozen: Object.isFrozen(i),
        winSwap: (() => { try { const o = window.__TAURI_INTERNALS__; const p2 = new Proxy(o, { get: (t, k) => (k === 'invoke' ? (c2, a2) => t.invoke(c2, a2) : t[k]) }); Object.defineProperty(window, '__TAURI_INTERNALS__', { value: p2, configurable: true }); const ok = window.__TAURI_INTERNALS__ === p2; Object.defineProperty(window, '__TAURI_INTERNALS__', { value: o, configurable: true }); return ok ? 'swap-ok' : 'swap-failed' } catch (e) { return String(e) } })(),
        desc: desc ? { writable: desc.writable, configurable: desc.configurable, hasGet: !!desc.get, hasSet: !!desc.set } : null,
        writeErr,
        swapped: i.invoke !== orig,
      })
    })()`)
    console.log('PROBE-RESULT:', r)
  } finally {
    await stopAll(app)
  }
})
