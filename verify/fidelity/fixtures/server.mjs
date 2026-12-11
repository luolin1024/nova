// 阶段 1 保真集本地 fixture 服务：node:http，零依赖、零外网。
// 四形态：SPA（客户端路由+懒加载壳）/ 登录墙（session cookie）/ 图片密集（50+ 懒加载）/ 长文（~5 万字多章节）。
// 运行：node verify/fidelity/fixtures/server.mjs   端口：FIDELITY_PORT（默认 41900）
import http from 'node:http'
import zlib from 'node:zlib'

const PORT = Number(process.env.FIDELITY_PORT || 41900)

// ---------- 最小 PNG 生成（CRC32 + deflate，程序化生成，不手搓 base64） ----------
const CRC_T = (() => {
  const t = []
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()
const crc32 = (buf) => {
  let c = 0xffffffff
  for (const b of buf) c = CRC_T[(c ^ b) & 255] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
const chunk = (type, data) => {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(td))
  return Buffer.concat([len, td, crc])
}
const png = (w, h, [r, g, b]) => {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // truecolor
  const row = Buffer.alloc(1 + w * 3)
  for (let x = 0; x < w; x++) {
    row[1 + x * 3] = r
    row[2 + x * 3] = g
    row[3 + x * 3] = b
  }
  const raw = Buffer.concat(Array.from({ length: h }, () => row))
  const idat = zlib.deflateSync(raw)
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ])
}
const PALETTE = [
  [192, 87, 70], [96, 150, 90], [70, 110, 180], [200, 170, 60], [140, 80, 160], [80, 170, 170],
].map((c) => png(24, 18, c))

// ---------- 长文（确定性生成，~5 万字 / 12 章） ----------
const SENT = [
  '知识管理的核心不是收集，而是把分散的片段组织成未来可检索、可连接的结构。',
  '摘要卡片与全文并存时，系统必须保留原始语境，否则六个月后无法判断当初为何收藏。',
  '双向链接的价值在于让旧笔记在新问题面前重新出场，而不是躺在文件夹里等待检索命中。',
  '每一次剪藏都应当回答三个问题：来源是否可信、正文是否完整、日后会以什么问题找回它。',
  '长文阅读最大的成本不是时间，而是读完之后没有任何一句被固定下来成为可引用的锚点。',
  '数据库承诺原子性与持久性，编辑器承诺所见即所得，两者之间的协议就是整个产品的地基。',
  '当库的规模到达十万篇量级，任何全量扫描式的设计都会在用户感知层面退化为不可用。',
  '检索的相关性排序比精确匹配更重要，因为用户记住的往往是要点而非原文措辞。',
  '版本历史不是备份的同义词：备份应对灾难，版本历史应对「我昨天的判断更好」这类遗憾。',
  '本地优先架构把网络当作加速器而非依赖，断网时核心读写路径必须原速可用。',
  '冲突处理的下限是数据永不丢失：本地与远端各存一份副本，决不静默合并覆盖。',
  '性能预算是产品决策的一部分，每个常驻模块都要为自己占用的每一兆内存给出理由。',
]
function chapter(i) {
  let body = ''
  while (body.length < 4300) body += SENT[(i + body.length) % SENT.length]
  return body
}
const CHAPTERS = Array.from({ length: 12 }, (_, i) => ({ h: `第 ${i + 1} 章：${SENT[i % SENT.length].slice(0, 12)}`, body: chapter(i) }))
const LONG_CHARS = CHAPTERS.reduce((n, c) => n + c.body.length + c.h.length, 0)

const page = (title, body) =>
  `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><title>${title}</title></head><body>${body}</body></html>`

// ---------- SPA：静态壳为空，路由与正文全在客户端（fetch /api/doc/:id 懒加载） ----------
const SPA_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><title>SPA 保真壳</title></head>
<body><div id="app"></div><script>
const routes = () => {
  const h = location.hash || '#/'
  const m = h.match(/^#\\/doc\\/(\\d+)$/)
  if (m) return { kind: 'doc', id: m[1] }
  return { kind: 'home' }
}
async function render() {
  const r = routes()
  const app = document.getElementById('app')
  if (r.kind === 'home') {
    app.innerHTML = '<h1>SPA 首页</h1><p>本页由 JavaScript 在运行时渲染，静态抓取拿到的是空壳。</p><ul><li><a href="#/doc/1">文档 1</a></li><li><a href="#/doc/3">文档 3</a></li></ul>'
    return
  }
  app.innerHTML = '<p class="loading">加载中……</p>'
  const res = await fetch('/api/doc/' + r.id)
  const d = await res.json()
  app.innerHTML = '<article class="doc"><h1>' + d.title + '</h1><div class="doc-body">' + d.body + '</div></article>'
}
window.addEventListener('hashchange', render)
render()
</script></body></html>`

const DOCS = {
  1: { title: 'SPA 文档一：懒加载正文', body: '<p>这段正文由客户端 fetch 从 /api/doc/1 拉取后注入 DOM——HTTP 抓取器在任意时点拿到的 HTML 都不含它。' + SENT.slice(0, 8).join('') + '</p>' },
  3: { title: 'SPA 文档三：深链路由', body: '<p>深链直达 #/doc/3 时同样走客户端 fetch 管线，用于验证嵌入式浏览器对 SPA 深链的渲染能力。' + SENT.slice(4, 12).join('') + '</p>' },
}

// ---------- 图片密集：data-src + IntersectionObserver 懒加载 ----------
const IMAGES_HTML = (n, cols) => `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><title>图片密集页（${n} 张懒加载）</title>
<style>.grid{display:grid;grid-template-columns:repeat(${cols},1fr);gap:8px;padding:12px}.grid img{width:100%;height:auto;background:#eee}</style></head>
<body><h1>图片密集页</h1><p>共 ${n} 张图，进入视口附近才开始加载（IntersectionObserver + data-src）。</p>
<div class="grid">${Array.from({ length: n }, (_, i) => `<img class="lazy" data-src="/img/${i}" width="160" height="120" alt="img ${i}">`).join('')}</div>
<script>
const io = new IntersectionObserver((es) => {
  for (const e of es) if (e.isIntersecting) { e.target.src = e.target.dataset.src; io.unobserve(e.target) }
}, { rootMargin: '1600px' })
document.querySelectorAll('img.lazy').forEach((im) => io.observe(im))
</script></body></html>`

// ---------- 登录墙：POST 表单 → Set-Cookie(sid) → 302 next ----------
const SESSIONS = new Set()
const sid = () => 'fid-' + Math.random().toString(36).slice(2, 12)
const loginPage = (next, err = '') => page('登录 · 保真集', `
<form id="f-login" method="POST" action="/login" style="max-width:360px;margin:60px auto;font-family:sans-serif">
  <h1>登录</h1>${err ? `<p style="color:#b00">${err}</p>` : ''}
  <input type="hidden" name="next" value="${next}">
  <p><label>用户名 <input id="f-user" name="user" autocomplete="username"></label></p>
  <p><label>密码 <input id="f-pass" name="pass" type="password" autocomplete="current-password"></label></p>
  <p><button id="f-submit" type="submit">登录</button></p>
</form>`)
const privatePage = (which) => page(`登录后内容 · ${which}`, `
<div id="private" style="font-family:sans-serif;padding:24px">
  <h1>${which}：登录后可见正文</h1>
  <p>会话 Cookie 已建立。这段正文只有带有效 sid Cookie 的请求才能拿到；未登录请求被 302 到 /login。</p>
  ${SENT.slice(0, 6).map((s) => `<p>${s}</p>`).join('')}
  <p><a href="/logout">退出登录</a></p>
</div>`)

// ---------- HTTP 路由 ----------
const server = http.createServer((req, res) => {
  const u = new URL(req.url, `http://${req.headers.host}`)
  const p = u.pathname
  const send = (code, body, headers = {}) => {
    res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers })
    res.end(body)
  }
  if (p === '/img/') return send(400, 'bad')
  if (p.startsWith('/img/')) {
    const i = Number(p.slice(5)) % PALETTE.length
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' })
    return res.end(PALETTE[i])
  }
  if (p === '/spa') return send(200, SPA_HTML)
  if (p === '/api/doc/') return send(400, 'bad')
  if (p.startsWith('/api/doc/')) {
    const d = DOCS[p.slice(9)]
    if (!d) return send(404, 'not found')
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    return res.end(JSON.stringify(d))
  }
  if (p === '/images') {
    const n = Math.min(Number(u.searchParams.get('n') || 60), 200)
    const cols = Number(u.searchParams.get('cols') || 5)
    return send(200, IMAGES_HTML(n, cols))
  }
  if (p === '/long') {
    const secs = CHAPTERS.map((c, i) => `<section class="chapter" id="ch-${i + 1}"><h2>${c.h}</h2><p>${c.body}</p></section>`).join('')
    return send(200, page(`长文保真样本（${CHAPTERS.length} 章 · 正文 ${LONG_CHARS} 字）`, `<article id="long">${secs}</article>`))
  }
  // 登录墙
  if (p === '/login' && req.method === 'POST') {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const q = new URLSearchParams(raw)
      const next = q.get('next') || '/private'
      if (q.get('user') === 'tester' && q.get('pass') === 'hunter2') {
        const id = sid()
        SESSIONS.add(id)
        res.writeHead(302, { location: next, 'set-cookie': `fid_sid=${id}; Path=/; HttpOnly` })
        return res.end()
      }
      send(200, loginPage(next, '用户名或密码错误'))
    })
    return
  }
  if (p === '/login') {
    const next = u.searchParams.get('next') || '/private'
    return send(200, loginPage(next))
  }
  if (p === '/logout') {
    res.writeHead(302, { location: '/login', 'set-cookie': 'fid_sid=; Path=/; Max-Age=0' })
    return res.end()
  }
  if (p === '/private' || p === '/private/remembered') {
    const m = /(?:^|;\s*)fid_sid=([\w-]+)/.exec(req.headers.cookie || '')
    if (!m || !SESSIONS.has(m[1])) return send(302, '', { location: `/login?next=${p}` })
    return send(200, privatePage(p === '/private' ? '私区域' : '私区域·记忆会话'))
  }
  if (p === '/') return send(200, page('保真集 fixture 服务', '<h1>保真集 fixture 服务</h1><ul><li><a href="/spa">/spa</a></li><li><a href="/login">/login</a></li><li><a href="/images?n=50">/images?n=50</a></li><li><a href="/long">/long</a></li></ul>'))
  send(404, 'not found')
})

export function startFidelityServer(port = PORT) {
  return new Promise((resolve, reject) => {
    const s = server.listen(port, '127.0.0.1', () => resolve({ server: s, origin: `http://127.0.0.1:${port}`, longChars: LONG_CHARS }))
    s.on('error', reject)
  })
}

// 直跑：node fixtures/server.mjs（自测用）
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replaceAll('\\', '/').split('/').pop())) {
  const { origin, longChars } = await startFidelityServer()
  console.log(`[fixtures] listening ${origin} · 长文正文 ${longChars} 字 · 8 变体就绪`)
}
