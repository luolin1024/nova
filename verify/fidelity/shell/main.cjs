const { app, BrowserWindow, WebContentsView } = require('electron')
// Electron 45 + Playwright 1.65：PW 把 --remote-debugging-port=0 放在 app 路径之前，该位置不生效
// （手动对照：flag 在 app 路径后才打印 DevTools listening）。程序化补挂，让 PW 从 stderr 解析 ws 端点。
app.commandLine.appendSwitch('remote-debugging-port', '0')
// 保真集驱动壳：最小 Electron main（仅 verify 工具，非产品代码）。
// 与产品阶段 1 机制同构：WebContentsView + 单一 persist 分区（Cookie/登录态跨条目保持）。
// Playwright _electron.launch 启动本文件，经 electronApp.evaluate 调 global.__fidJob(payload) 逐 URL 驱动。
let win = null
let view = null

function fitBounds() {
  const b = win.getContentBounds()
  view.setBounds({ x: 0, y: 0, width: b.width, height: b.height })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function check(checkSpec) {
  const spec = JSON.stringify(checkSpec || {})
  return view.webContents.executeJavaScript(`(() => {
    const s = ${spec}
    const el = s.waitFor ? document.querySelector(s.waitFor) : document.body
    const visible = !!el && !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length)
    const imgs = [...document.images]
    return {
      visible,
      textChars: (document.body.innerText || '').replace(/\\s+/g, '').length,
      imagesLoaded: imgs.filter((i) => i.complete && i.naturalWidth > 0).length,
      imagesTotal: imgs.length,
      chapters: document.querySelectorAll('.chapter').length,
      absent: s.absentSel ? !!document.querySelector(s.absentSel) : false,
      url: location.href,
      title: document.title,
    }
  })()`, true)
}

function judge(c, spec) {
  const s = spec || {}
  const fails = []
  if (s.waitFor && !c.visible) fails.push(`正文不可见：${s.waitFor}`)
  if (s.minText && c.textChars < s.minText) fails.push(`正文 ${c.textChars} < ${s.minText} 字`)
  if (s.minImages && c.imagesLoaded < s.minImages) fails.push(`图片已加载 ${c.imagesLoaded}/${c.imagesTotal} < ${s.minImages}`)
  if (s.minChapters && c.chapters < s.minChapters) fails.push(`章节 ${c.chapters} < ${s.minChapters}`)
  if (s.absentSel && c.absent) fails.push(`不应出现的选择器仍在：${s.absentSel}`)
  return fails
}

// 逐 URL 作业：loadURL → steps（login/hash/scroll）→ 轮询断言 → 截图
async function job(p) {
  const wc = view.webContents
  await wc.loadURL(p.url)
  for (const st of p.steps || []) {
    if (st.type === 'login') {
      await wc.executeJavaScript(`(() => {
        document.querySelector(${JSON.stringify(st.userSel)}).value = ${JSON.stringify(st.user)}
        document.querySelector(${JSON.stringify(st.passSel)}).value = ${JSON.stringify(st.pass)}
        document.querySelector(${JSON.stringify(st.submitSel)}).click()
      })()`, true)
      await sleep(800)
    } else if (st.type === 'hash') {
      await wc.executeJavaScript(`location.hash = ${JSON.stringify(st.value)}`, true)
      await sleep(300)
    } else if (st.type === 'scroll') {
      // 逐屏步进滚动：瞬时 scrollTo(bottom) 会跳过中段视口，IntersectionObserver 不触发
      await wc.executeJavaScript(`(async () => {
        const step = Math.round(window.innerHeight * 0.8)
        for (let y = 0; y <= document.body.scrollHeight; y += step) {
          window.scrollTo(0, y)
          await new Promise((r) => setTimeout(r, 120))
        }
        window.scrollTo(0, 0)
      })()`, true)
    } else if (st.type === 'waitMs') {
      await sleep(st.ms || 1000)
    }
  }
  const deadline = Date.now() + ((p.expect && p.expect.timeout) || 15000)
  let c = await check(p.expect)
  let fails = judge(c, p.expect)
  while (fails.length && Date.now() < deadline) {
    await sleep(250)
    c = await check(p.expect)
    fails = judge(c, p.expect)
  }
  const shot = (await wc.capturePage()).toPNG().toString('base64')
  return { finalUrl: c.url, title: c.title, check: c, fails, shotB64: shot }
}

app.whenReady().then(() => {
  win = new BrowserWindow({ width: 1360, height: 900, show: true, title: 'fidelity-shell' })
  void win.loadURL('data:text/html,<title>fidelity-shell</title><h1 style="font-family:sans-serif">fixture 驱动壳</h1>')
  view = new WebContentsView({ webPreferences: { partition: 'persist:fidweb' } })
  win.contentView.addChildView(view)
  fitBounds()
  win.on('resize', fitBounds)
  global.__fidJob = job
})
