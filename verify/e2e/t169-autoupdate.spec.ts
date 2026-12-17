// T-169 自动安装更新（假 feed 真机端到端，NOVA_UPDATE_ENDPOINT 指本地 http 服务 latest.yml+假包）：
// ①每日定时触发：NOVA_UPDATE_DAILY_HOUR 注入近点（开机补跑查一次 + 定时器到点再查一次 → feed 请求数 1→2）
// ②有更新：后台自动下载（exe 请求 1 次，sha512 校验过）+ 完成态可见（toast + 关于行）
// ③重启自动安装：关闭按钮走完整 quit 链 → before-quit installOnQuit → quitAndInstall(静默+拉起) 日志取证
// ④开关：auto_update:false = 零请求零打扰；auto_update_install:false = 只提示不下载不装
// ⑤无更新静默（同版本号 → 无 toast 无徽章）；手动链回归 = s31-update.spec.ts
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import crypto from 'node:crypto'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, writeHomeConfig, sleep, dismissConsent } from './helpers'

const ROOT = path.resolve(__dirname, '../..')
const SHOTS = path.join(ROOT, 'verify/run-autoupdate-1218/shots')
const OUTDIR = path.join(ROOT, 'verify/run-review/e2e')

/** 假 feed 临时端口（1863x 段）与 CDP 端口（9435 段）——本套件专用，收尾即关 */
const FEED_PORT = 18633
const APP_PORT = 9435

/** 假安装包：System32 where.exe（任意参数秒退，无 GUI，不触用户机器——真 NSIS 实包不跑，T-165 先例） */
const FAKE_INSTALLER = 'C:/Windows/System32/where.exe'

/** 假 feed：latest.yml（版本 9.9.9 + 假包 sha512/size）与假包同目录；计数器断言请求次数 */
async function startFeed(port: number): Promise<{ close: () => Promise<void>; ymlCount: () => number; exeCount: () => number }> {
  const pkg = fs.readFileSync(FAKE_INSTALLER)
  const sha512 = crypto.createHash('sha512').update(pkg).digest('base64')
  const yml = [
    'version: 99.99.99',
    'path: fake-installer.exe',
    `sha512: ${sha512}`,
    'releaseDate: \'2026-12-18T00:00:00.000Z\'',
    'files:',
    '  - url: fake-installer.exe',
    `    sha512: ${sha512}`,
    `    size: ${pkg.length}`,
  ].join('\n')
  let ymlHits = 0
  let exeHits = 0
  const srv = http.createServer((req, res) => {
    if (req.url?.includes('latest.yml')) {
      ymlHits++
      res.writeHead(200)
      res.end(yml)
    } else {
      exeHits++
      res.writeHead(200)
      res.end(pkg)
    }
  })
  const { promise: listening, resolve: ready } = Promise.withResolvers<void>()
  srv.listen(port, '127.0.0.1', ready)
  await listening
  return {
    close: () => {
      const { promise, resolve } = Promise.withResolvers<void>()
      srv.close(() => resolve())
      return promise
    },
    ymlCount: () => ymlHits,
    exeCount: () => exeHits,
  }
}

/** 当前时刻 +delayMs 的 HH:MM:SS（NOVA_UPDATE_DAILY_HOUR 注入值，恒 > now → 定时器 ~delayMs 后到点） */
function nearFuture(delayMs: number): string {
  const t = new Date(Date.now() + delayMs)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${p(t.getHours())}:${p(t.getMinutes())}:${p(t.getSeconds())}`
}

/** stderr 取证：electron-updater 的安装链日志（launchApp 按 port 落 electron-stderr-<port>.log） */
function stderrText(port: number): string {
  return fs.readFileSync(path.join(OUTDIR, `electron-stderr-${port}.log`), 'utf8')
}

/** 轮询条件成立（feed 计数等进程侧信号；page 断言走 helpers.until） */
async function untilCond(ms: number, fn: () => boolean): Promise<boolean> {
  for (let t = 0; t < ms; t += 500) {
    if (fn()) return true
    await sleep(500)
  }
  return fn()
}

async function launch(port: number, home: string, userdata: string, dir: string, feedUrl: string, extraEnv: Record<string, string> = {}) {
  writeHomeConfig(home, `${dir}/vault`)
  const app = await launchApp(port, home, userdata, { NOVA_UPDATE_ENDPOINT: feedUrl, ...extraEnv })
  await until(app.page, `!!document.querySelector('[aria-label="工作模式"]')`, 60000, 500)
  await dismissConsent(app.page)
  return app
}

test('t169 ①定时触发 ②后台下载完成态可见 ③退出静默安装链', async () => {
  test.setTimeout(300_000)
  fs.mkdirSync(SHOTS, { recursive: true })
  // electron-updater 下载缓存（%LOCALAPPDATA%/nova-updater/pending，sha512 命中即复用）清掉，
  // ② 才能数到真实 exe 拉取；缓存复用本身也是有效链路（本套件反复跑时 sha512 校验后秒回）
  fs.rmSync(path.join(process.env.LOCALAPPDATA ?? '', 'nova-updater'), { recursive: true, force: true })
  const feed = await startFeed(FEED_PORT)
    const { dir, home, userdata } = stage('t169-main')
    try {
      // 开机补跑：startAutoUpdate 启动即查（此刻 nearFuture 定时器尚未到点，请求数应为 1）
    const app1 = await launch(APP_PORT, home, userdata, dir, `http://127.0.0.1:${FEED_PORT}/latest.yml`, { NOVA_UPDATE_DAILY_HOUR: nearFuture(30000) })
    try {
      // ① 开机补跑一次 + 发现新版徽章
      await until(app1.page, `document.body.innerText.includes('发现新版本 v99.99.99')`, 30000, 500)
      // 开机补跑至少 1 次检查（慢启动时渲染层挂载可能晚于定时器到点，精确计数不作为断言面）
      expect(feed.ymlCount(), '开机补跑检查发生').toBeGreaterThanOrEqual(1)
      // ① 定时器到点（NOVA_UPDATE_DAILY_HOUR=now+30s）：第二次检查请求到 feed
      expect(await untilCond(45000, () => feed.ymlCount() >= 2), '每日定时到点触发第二次检查').toBe(true)
      expect(await until(app1.page, `!!document.querySelector('[aria-label="下载更新 v99.99.99"]') ? 'y' : null`, 20000, 300), 'chrome 下载钮徽章出现').toBe('y')

      // ② 自动下载（默认开）：exe 拉取（差量探测+全量回退可能 >1 次）+ 完成态 toast + 关于行就绪文案
      await until(app1.page, `document.body.innerText.includes('已下载完成，重启 Nova 时自动安装')`, 60000, 500)
      expect(feed.exeCount(), '后台自动下载发生（sha512 校验过才算完成）').toBeGreaterThanOrEqual(1)
      await app1.page.screenshot({ path: path.join(SHOTS, '01-downloaded-toast.png') })
      // 设置 → 关于：就绪行 + 自动安装开关可见
      await app1.page.evaluate(`document.querySelector('[aria-label="设置（Ctrl+,）"]').click()`)
      await until(app1.page, `!!document.querySelector('[aria-label="设置分组"]')`, 15000, 300)
      await app1.page.evaluate(`[...document.querySelectorAll('[aria-label="设置分组"] button')].find(b => (b.textContent ?? '').trim() === '关于')?.click()`)
      expect(await until(app1.page, `document.body.innerText.includes('已下载完成，退出 Nova 时自动安装') ? 'y' : null`, 15000, 300), '关于行就绪态可见').toBe('y')
      expect(await until(app1.page, `!!document.querySelector('[aria-labelledby$="-updinst"] button') ? 'y' : null`, 15000, 300), '「自动安装」开关行在位').toBe('y')
      await app1.page.screenshot({ path: path.join(SHOTS, '02-downloaded-about.png') })
    } finally {
      // ③ 退出静默安装链：chrome 关闭键 → requestWindowClose → win.close → before-quit installOnQuit
      await app1.page.evaluate(`document.querySelector('[aria-label="关闭"]')?.click()`)
    }
    // 进程应随 quit 链自行退出（安装器 = where.exe 秒退，不滞留）
    const { promise: exited, resolve: exitResolve } = Promise.withResolvers<void>()
    app1.child.once('exit', () => exitResolve())
    await Promise.race([exited, sleep(15000)])
    expect(app1.child.exitCode !== null, '退出链干净收尾（≤15s，无滞留）').toBe(true)
    const log = stderrText(APP_PORT)
    expect(log.includes('Install on explicit quitAndInstall'), 'quitAndInstall 链进入（electron-updater 日志）').toBe(true)
    expect(log.includes('Install: isSilent: true, isForceRunAfter: true'), '静默 + 装完拉起参数在证').toBe(true)
    expect(log.includes('Cannot run installer'), '安装器 spawn 无失败').toBe(false)
    expect(log.includes('Object has been destroyed'), 'T-167 退出链零 destroyed 弹错').toBe(false)
  } finally {
    await stopAll()
    await feed.close()
  }

  // ---- ④a auto_update:false：完全不检查（零请求零打扰） ----
  {
    const feed2 = await startFeed(FEED_PORT + 1)
    const s2 = stage('t169-checkoff')
    writeHomeConfig(s2.home, `${s2.dir}/vault`, { auto_update: false })
    const app2 = await launchApp(APP_PORT + 1, s2.home, s2.userdata, { NOVA_UPDATE_ENDPOINT: `http://127.0.0.1:${FEED_PORT + 1}/latest.yml`, NOVA_UPDATE_DAILY_HOUR: nearFuture(8000) })
    try {
      await until(app2.page, `!!document.querySelector('[aria-label="工作模式"]')`, 60000, 500)
      await dismissConsent(app2.page)
      await sleep(15000) // 覆盖开机补跑窗口 + 定时器到点窗口
      expect(feed2.ymlCount(), '检查开关关 = 零检查请求').toBe(0)
      expect(await until(app2.page, `document.body.innerText.includes('v99.99.99') ? 'leak' : null`, 3000, 300), '零打扰（无版本提示）').toBeNull()
    } finally {
      await stopAll()
      await feed2.close()
    }
  }

  // ---- ④b auto_update_install:false：只提示不下载不装 ----
  {
    const feed3 = await startFeed(FEED_PORT + 2)
    const s3 = stage('t169-installoff')
    writeHomeConfig(s3.home, `${s3.dir}/vault`, { auto_update_install: false })
    const app3 = await launchApp(APP_PORT + 2, s3.home, s3.userdata, { NOVA_UPDATE_ENDPOINT: `http://127.0.0.1:${FEED_PORT + 2}/latest.yml`, NOVA_UPDATE_DAILY_HOUR: nearFuture(8000) })
    try {
      await until(app3.page, `!!document.querySelector('[aria-label="工作模式"]')`, 60000, 500)
      await dismissConsent(app3.page)
      await until(app3.page, `document.body.innerText.includes('发现新版本 v99.99.99')`, 30000, 500)
      expect(feed3.ymlCount(), '检查发生（开机补跑）').toBeGreaterThanOrEqual(1)
      expect(feed3.exeCount(), '安装开关关 = 不自动下载').toBe(0)
      expect(await untilCond(40000, () => feed3.ymlCount() >= 2), '定时器照常触发（第二次检查）').toBe(true)
      expect(feed3.exeCount(), '定时器到点仍不下载').toBe(0)
    } finally {
      await stopAll()
      await feed3.close()
    }
  }

  // ---- ⑤ 无更新静默：feed 版本不高于当前版本（dev 壳 = electron 版本号）→ 无 toast 无徽章无下载 ----
  {
    const pkg = fs.readFileSync(FAKE_INSTALLER)
    const sha512 = crypto.createHash('sha512').update(pkg).digest('base64')
    const ymlSame = `version: 0.1.0\npath: fake-installer.exe\nsha512: ${sha512}\nfiles:\n  - url: fake-installer.exe\n    sha512: ${sha512}\n    size: ${pkg.length}`
    let hits = 0
    const srv5 = http.createServer((_q, res) => {
      hits++
      res.writeHead(200)
      res.end(ymlSame)
    })
    const { promise: listening5, resolve: ready5 } = Promise.withResolvers<void>()
    srv5.listen(FEED_PORT + 3, '127.0.0.1', ready5)
    await listening5
    const s5 = stage('t169-silent')
    const app5 = await launchApp(APP_PORT + 3, s5.home, s5.userdata, { NOVA_UPDATE_ENDPOINT: `http://127.0.0.1:${FEED_PORT + 3}/latest.yml`, NOVA_UPDATE_DAILY_HOUR: nearFuture(8000) })
    try {
      await until(app5.page, `!!document.querySelector('[aria-label="工作模式"]')`, 60000, 500)
      await dismissConsent(app5.page)
      await sleep(15000)
      expect(hits, '检查发生（开机补跑，静默）').toBeGreaterThanOrEqual(1)
      expect(await until(app5.page, `document.body.innerText.includes('发现新版本') ? 'leak' : null`, 3000, 300), '同版本 = 零提示').toBeNull()
      expect(await until(app5.page, `!!document.querySelector('[aria-label^="下载更新 v"]') ? 'leak' : null`, 1000, 300), '无徽章').toBeNull()
    } finally {
      await stopAll()
      const { promise, resolve } = Promise.withResolvers<void>()
      srv5.close(() => resolve())
      await promise
    }
  }
})
