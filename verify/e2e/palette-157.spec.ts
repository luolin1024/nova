// T-157 命令面板重复触发（UiuxW6 P3-e）：面板已开再按 Ctrl+Shift+P / Ctrl+K →
// 输入重置到该模式前缀（命令 `>` / 搜索空）、面板保持开启；Escape 链回归不破。
// 真机：隔离 Electron 实例（独立 NOVA_HOME/userdata/CDP 端口）+ 常驻 QA sidecar。
// 产物：verify/run-palette-1217/shots/（临时自清）；隔离 stage 收尾即删。
import fs from 'node:fs'
import path from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { launchApp, stopAll, until, dismissConsent, writeHomeConfig, sleep, ROOT } from './helpers'

const RUN = path.resolve(ROOT, 'verify/run-palette-1217')
const SHOTS = `${RUN}/shots`
const shot = async (page: Page, name: string) => {
  fs.mkdirSync(SHOTS, { recursive: true })
  fs.writeFileSync(`${SHOTS}/${name}.png`, await page.screenshot({ timeout: 15000 }))
}
const paletteOpen = `(() => { const i = document.querySelector('input[placeholder^="搜索笔记"]'); return !!i && i.offsetParent !== null })()`
const inputValue = `document.querySelector('input[placeholder^="搜索笔记"]')?.value ?? null`

/** CDP 端口先探测再绑定：能连上即视为占用 */
async function freePort(start: number): Promise<number> {
  for (let p = start; p < start + 10; p++) {
    try { await fetch(`http://127.0.0.1:${p}/json/list`) } catch { return p }
  }
  throw new Error(`${start}-${start + 9} 全占用`)
}

test('T-157 面板已开再触发：输入重置到模式前缀、面板保持开启；Escape 链回归', async () => {
  const dir = `${RUN}/stage`
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(`${dir}/home`, { recursive: true })
  fs.mkdirSync(`${dir}/userdata`, { recursive: true })
  const vault = `${dir}/vault`
  fs.mkdirSync(`${vault}/pages`, { recursive: true })
  fs.writeFileSync(`${vault}/pages/面板靶.md`, '# 面板靶\n\n正文锚点。\n')
  writeHomeConfig(`${dir}/home`, vault)
  const errors: string[] = []
  const port = await freePort(9466)
  const app = await launchApp(port, `${dir}/home`, `${dir}/userdata`)
  app.page.on('pageerror', e => errors.push(String(e)))
  try {
    const page = app.page
    const val = async () => (await page.evaluate(inputValue)) as string | null
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)

    // AC1：Ctrl+Shift+P 开面板（命令模式播种 >）；输入后再按 → 重置为 >、面板保持开
    await page.keyboard.press('Control+Shift+P')
    expect(await until(page, paletteOpen, 6000, 200), '面板开').toBeTruthy()
    expect(await val(), '命令模式播种 >').toBe('>')
    await page.keyboard.type('net')
    expect(await val(), '已接上输入').toBe('>net')
    await page.keyboard.press('Control+Shift+P')
    await sleep(150)
    expect(await val(), 'AC1 已开再触发 → 重置为 >').toBe('>')
    expect(await until(page, paletteOpen, 2000, 100), 'AC1 面板保持开启').toBeTruthy()
    await shot(page, 'p157-ac1-reseed-gt')

    // AC2：Ctrl+K 同口径 → 重置为空（搜索模式）；输入后再 Ctrl+Shift+P → 回 >
    await page.keyboard.press('Control+k')
    await sleep(150)
    expect(await val(), 'AC2 Ctrl+K → 重置为空前缀').toBe('')
    expect(await until(page, paletteOpen, 2000, 100), 'AC2 面板保持开启').toBeTruthy()
    await page.keyboard.type('面板')
    expect(await val(), '搜索模式可输入').toBe('面板')
    await page.keyboard.press('Control+Shift+P')
    await sleep(150)
    expect(await val(), 'AC2 已开再触发 Ctrl+Shift+P → 重置为 >').toBe('>')
    await shot(page, 'p157-ac2-ctrlk-empty')

    // AC3 回归：Escape 收面板；Ctrl+Shift+F 再开为全新空查询；Escape 再收
    await page.keyboard.press('Escape')
    expect(await until(page, `!(${paletteOpen})`, 4000, 100), 'AC3 Escape 收面板').toBeTruthy()
    await page.keyboard.press('Control+Shift+F')
    expect(await until(page, paletteOpen, 6000, 200), 'AC3 Ctrl+Shift+F 再开').toBeTruthy()
    expect(await val(), 'AC3 再开为全新空查询').toBe('')
    await page.keyboard.press('Escape')
    expect(await until(page, `!(${paletteOpen})`, 4000, 100), 'AC3 Escape 再收').toBeTruthy()
    await shot(page, 'p157-ac3-escape-closed')

    expect(errors, '全程零 JS 错误').toEqual([])
  } finally {
    await stopAll()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
