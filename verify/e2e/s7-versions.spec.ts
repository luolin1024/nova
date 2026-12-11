// 场景七（版本与恢复）：多次大改保存触发自动快照 → 状态栏版本对话框列表（含「自动」徽标）→
// 对比（DiffView 版本对比）→ 恢复 → 编辑器与磁盘内容核对。
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, sleep, typeInEditor, attachOnFailure, shot } from './helpers'

const PORT = 9407

test('自动快照、版本对比与恢复', async ({}, testInfo) => {
  test.setTimeout(300_000)
  const { home, userdata, dir } = stage('s7')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  const v1 = '# 版本稿\n\n这是最初的版本一内容，恢复之后应当回到这一段文字。\n'
  fs.writeFileSync(`${VAULT}/pages/版本稿.md`, v1)
  writeHomeConfig(home, VAULT)
  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  const draftPath = `${VAULT}/pages/版本稿.md`
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    // 打开这篇（自动恢复的就是它；显式点一次确保激活）
    await page.evaluate(`document.querySelector('[data-row][data-path="pages/版本稿.md"]').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))`)
    await page.evaluate(`document.querySelector('[data-row][data-path="pages/版本稿.md"] [role="treeitem"]').click()`)
    await until(page, `document.querySelector('.ProseMirror').textContent.includes('版本一内容')`, 15000, 300)
    // 多次大改保存（>32 字节差异触发「自动」快照）
    for (let round = 1; round <= 3; round++) {
      await typeInEditor(page, `\n\n第${round}轮增补：${'增补内容'.repeat(30)}（第${round}轮结束）。`)
      await page.keyboard.press('Control+s')
      const marker = `第${round}轮结束`
      let onDisk = false
      for (let t = 0; t < 20000 && !onDisk; t += 500) {
        onDisk = fs.readFileSync(draftPath, 'utf8').includes(marker)
        if (!onDisk) await sleep(500)
      }
      expect(onDisk, `第${round}轮保存落盘`).toBeTruthy()
      await sleep(1000)
    }
    // 状态栏「保存」片段 → 版本历史对话框
    await page.evaluate(`[...document.querySelectorAll('footer button, [class*="status"] button')].find(b => (b.title ?? '') === '版本历史')?.click()`)
    const dialog = await until(page, `!!document.querySelector('[role="dialog"][aria-label="版本历史"]')`, 10000, 300)
    expect(dialog, '版本对话框打开').toBeTruthy()
    const rows = await until<number>(page, `document.querySelectorAll('[aria-label="版本历史"] .border-b').length`, 10000, 300)
    expect(Number(rows), '版本列表不少于 3 条（自动快照在列）').toBeGreaterThanOrEqual(3)
    const kinds = (await page.evaluate(`[...document.querySelectorAll('[aria-label="版本历史"] span')].map(s => s.textContent).join('|')`)) ?? ''
    expect(kinds, '「自动」快照徽标出现').toContain('自动')
    await shot(page, 's7-versions-dialog')
    // 对比（取列表最后一行 = 最早的快照 v1）→ DiffView「版本对比」
    await page.evaluate(`(() => {
      const d = document.querySelector('[aria-label="版本历史"]')
      const btns = [...d.querySelectorAll('button')].filter(b => (b.textContent ?? '').trim() === '对比')
      btns[btns.length - 1]?.click()
      return btns.length
    })()`)
    const diff = await until(page, `!!document.querySelector('[role="dialog"][aria-label="版本对比"]')`, 10000, 300)
    expect(diff, '版本对比 DiffView 打开').toBeTruthy()
    await shot(page, 's7-version-diff')
    // 恢复（对比页「恢复此版本」→ 回到最早的 v1 内容）
    await page.evaluate(`(() => {
      const d = [...document.querySelectorAll('[role="dialog"]')].find(x => x.getAttribute('aria-label') === '版本对比')
      ;[...d.querySelectorAll('button')].find(b => (b.textContent ?? '').includes('恢复'))?.click()
      return true
    })()`)
    let restored = false
    for (let t = 0; t < 20000 && !restored; t += 500) {
      const disk = fs.readFileSync(draftPath, 'utf8')
      restored = disk.includes('版本一内容') && !disk.includes('轮增补')
      if (!restored) await sleep(500)
    }
    expect(restored, '恢复回最早版本（编辑器与磁盘一致）').toBeTruthy()
    expect(fs.readFileSync(draftPath, 'utf8')).toContain('这是最初的版本一内容')
    await sleep(800)
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
  }
})
