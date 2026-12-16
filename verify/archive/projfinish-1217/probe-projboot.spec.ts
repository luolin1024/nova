// 一次性诊断探针（projects-redesign 首步扑空定位）：冷启动 dump 页面状态；定位后即删
import fs from 'node:fs'
import { test } from '@playwright/test'
import { stage, launchApp, stopAll, sleep } from './helpers'

const PORT = 9418

test('probe: 冷启动页面状态', async () => {
  test.setTimeout(120_000)
  const { home, userdata, dir } = stage('probe-projboot')
  const vault = `${dir}/vault`
  fs.mkdirSync(`${vault}/projects`, { recursive: true })
  fs.writeFileSync(
    `${vault}/projects/索引重构.md`,
    ['---', 'type: project', 'status: active', 'priority: high', 'start: ', 'due: ', 'tags: []', 'repo: ', '---', '', '# 索引重构', '', '把读取路径迁到增量索引上。', '', '## 文档', '', '## 任务', '', '- [ ] 任务甲', '', '## 记录', '', '- 2026-12-17 创建项目卡', ''].join('\n'),
  )
  writeHomeConfigSync(home, vault)
  const app = await launchApp(PORT, home, userdata, { ELECTRON_RENDERER_URL: 'http://127.0.0.1:1420' })
  try {
    for (const t of [2, 5, 9]) {
      await sleep(t === 2 ? 2000 : 3000)
      const s = await app.page.evaluate(`(() => ({
        ready: document.readyState,
        url: location.href,
        text: (document.body.innerText || '').slice(0, 300).replace(/\\n/g, '|'),
        consent: !!document.querySelector('[aria-labelledby="nova-consent-title"]'),
        home: !!document.querySelector('[aria-label="主页视图"]'),
        card: !!document.querySelector('[aria-label="打开项目索引重构"]'),
        rail: [...document.querySelectorAll('[aria-label="工作模式"] button')].map(b => b.getAttribute('aria-label')),
      }))()`)
      console.log(`PROBE t+${t}s: ${JSON.stringify(s)}`)
    }
    await app.page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="主页"]')?.click()`)
    await sleep(2500)
    const home = await app.page.evaluate(`(() => ({
      homeView: !!document.querySelector('[aria-label="主页视图"]'),
      card: !!document.querySelector('[aria-label="打开项目索引重构"]'),
      text: (document.querySelector('[aria-label="主页视图"]')?.innerText || '').slice(0, 400).replace(/\\n/g, '|'),
      grid: [...document.querySelectorAll('[aria-label="主页视图"] h3')].map(h => h.textContent),
    }))()`)
    console.log(`PROBE home: ${JSON.stringify(home)}`)
  } finally {
    await stopAll()
  }
})

function writeHomeConfigSync(home: string, vault: string) {
  fs.writeFileSync(`${home}/settings.json`, JSON.stringify({ last_vault: vault, recent_vaults: [vault], theme: 'light', pages_folder: 'pages', mode: 'vault' }))
}
