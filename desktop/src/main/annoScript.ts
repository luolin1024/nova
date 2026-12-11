/**
 * 划线注入脚本（阶段 2）：跑在 isolated world（webContents.executeJavaScriptInIsolatedWorld）——
 * 页面 JS 不可见不可碰（外部站点零 node 暴露，且无法伪造划线通道）；DOM 与主世界共享，
 * overlay 元素对主进程/E2E 的主世界查询可见。
 * 通道：main 每次 onPageLoad 后 arm 一个 take() Promise（sink）；页内事件（创建/删除）经 emit 回传。
 * 重注入幂等：window.__novaAnno 已存在则只 reset（换种子重绘），不重装监听。
 * ponytail: overlay 为画布坐标快照，窗口 resize/页内 reflow 不实时重算——重开还原（重导航重绘）覆盖验收面。
 */

export interface AnnoSeedAnnotation {
  id: string
  selectors: { type: string; start?: number; end?: number; exact?: string; prefix?: string; suffix?: string }[]
  quote: string
}

export interface AnnoSeed {
  mode: boolean
  annotations: AnnoSeedAnnotation[]
}

/** 页内 → main 的事件（隔离世界产出，main 侧 isAnnotation 再校验） */
export interface AnnoPageEvent {
  kind: 'create' | 'delete'
  annotation?: { id: string; selectors: unknown[]; quote: string; color: string; createdAt: string }
  id?: string
}

export interface AnnoRestoreSummary {
  rendered: number
  missed: number
}

/** 页面注入脚本：装运行时（幂等）→ 按 seed 重绘 → 返回 {rendered, missed} */
export function annoRuntime(seed: AnnoSeed): string {
  return String.raw`(() => {
  const seed = ${JSON.stringify(seed)}
  if (!window.__novaAnno) window.__novaAnno = install()
  const NS = window.__novaAnno
  const go = () => NS.reset(seed)
  return (document.readyState === 'loading'
    ? new Promise(r => document.addEventListener('DOMContentLoaded', r, { once: true }))
    : Promise.resolve()).then(go)

  function install() {
    const YELLOW = 'rgba(255,235,59,0.45)'
    const rects = new Map()
    const queue = []
    let sink = null
    let mode = false
    // SPA 异步水合：首次 reset 常早于正文渲染（bodyText 空 → 全部 missed）——有界重试待内容到达
    let restoreTimer = null
    let restoreTries = 0
    const userDrawn = () => { const l = byId('nova-anno-layer'); return !!l && !!l.querySelector('[data-anno]') }
    const emit = ev => { if (sink) { const s = sink; sink = null; s(ev) } else queue.push(ev) }
    const css = (el, s) => { el.style.cssText = s; return el }
    const byId = id => document.getElementById(id)

    function overlay() {
      let l = byId('nova-anno-layer')
      if (!l) {
        l = css(document.createElement('div'), 'position:absolute;top:0;left:0;width:0;height:0;pointer-events:none;z-index:2147483646')
        l.id = 'nova-anno-layer'
        ;(document.documentElement || document.body).appendChild(l)
      }
      return l
    }
    function pillBtn(id, label) {
      let b = byId(id)
      if (!b) {
        b = css(document.createElement('button'), 'position:absolute;display:none;z-index:2147483647;padding:1px 8px;font:12px system-ui,sans-serif;border:1px solid #b5b5b5;border-radius:3px;background:#fafafa;color:#555;box-shadow:0 1px 4px rgba(0,0,0,.18);cursor:pointer')
        b.id = id
        b.type = 'button'
        b.textContent = label
        document.documentElement.appendChild(b)
      }
      return b
    }

    const norm = s => s.replace(/\s+/g, ' ').toLowerCase()
    const bodyText = () => (document.body ? document.body.textContent : '')

    /** (container, offset) 在 body.textContent 里的字符序号（Range.toString 与 textContent 同口径） */
    function charOffset(container, offset) {
      if (!document.body) return null
      const r = document.createRange()
      r.setStart(document.body, 0)
      try { r.setEnd(container, offset) } catch { return null }
      return r.toString().length
    }

    function serialize(range) {
      const start = charOffset(range.startContainer, range.startOffset)
      const end = charOffset(range.endContainer, range.endOffset)
      if (start === null || end === null || end <= start) return null
      const text = bodyText()
      const exact = text.slice(start, end)
      if (!exact.trim()) return null
      return {
        selectors: [
          { type: 'TextPositionSelector', start: start, end: end },
          { type: 'TextQuoteSelector', exact: exact, prefix: text.slice(Math.max(0, start - 32), start), suffix: text.slice(end, end + 32) },
        ],
        quote: exact,
      }
    }

    /** 全文偏移 → Range（跨节点 TreeWalker 累计） */
    function rangeFor(start, end) {
      const body = document.body
      if (!body || end > body.textContent.length) return null
      const w = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
      let acc = 0, sn = null, so = 0, en = null, eo = 0, n
      while ((n = w.nextNode())) {
        const len = n.textContent.length
        if (!sn && start < acc + len) { sn = n; so = start - acc }
        if (!en && end <= acc + len) { en = n; eo = end - acc }
        if (sn && en) break
        acc += len
      }
      if (!sn || !en) return null
      const r = document.createRange()
      try { r.setStart(sn, so); r.setEnd(en, eo) } catch { return null }
      return r
    }

    /** 归一化索引映射：空白折叠 + 小写，map[i] = 归一字符在原文的下标 */
    function normMap(text) {
      const out = []
      const map = []
      let space = false
      for (let i = 0; i < text.length; i++) {
        const c = text[i]
        if (/\s/.test(c)) {
          if (space) continue
          space = true
          out.push(' ')
        } else {
          space = false
          out.push(c.toLowerCase())
        }
        map.push(i)
      }
      return { s: out.join(''), map }
    }

    /** TextQuote 模糊回退：全文精确定位 → 空白归一定位；多处命中按 prefix/suffix 打分消歧 */
    function findQuote(anno) {
      const q = (anno.selectors || []).find(s => s.type === 'TextQuoteSelector')
      const exact = q && typeof q.exact === 'string' ? q.exact : anno.quote
      if (!exact || !exact.trim()) return null
      const text = bodyText()
      if (!text) return null
      let hits = []
      let i = text.indexOf(exact)
      while (i >= 0) { hits.push([i, i + exact.length]); i = text.indexOf(exact, i + 1) }
      if (!hits.length) {
        const nm = normMap(text)
        const nq = norm(exact)
        let m = nm.s.indexOf(nq)
        while (m >= 0 && m + nq.length <= nm.s.length) { hits.push([nm.map[m], nm.map[m + nq.length - 1] + 1]); m = nm.s.indexOf(nq, m + 1) }
      }
      if (!hits.length) return null
      if (hits.length === 1) return { start: hits[0][0], end: hits[0][1] }
      const pre = q && typeof q.prefix === 'string' ? norm(q.prefix) : ''
      const suf = q && typeof q.suffix === 'string' ? norm(q.suffix) : ''
      let best = hits[0]
      let top = -1
      for (const h of hits) {
        let sc = 0
        if (pre && norm(text.slice(Math.max(0, h[0] - q.prefix.length), h[0])) === pre) sc++
        if (suf && norm(text.slice(h[1], h[1] + q.suffix.length)) === suf) sc++
        if (sc > top) { top = sc; best = h }
      }
      return { start: best[0], end: best[1] }
    }

    function draw(id, range) {
      const sx = window.scrollX, sy = window.scrollY
      const list = []
      for (const r of range.getClientRects()) {
        if (r.width <= 0 || r.height <= 0) continue
        const d = css(document.createElement('div'), 'position:absolute;background:' + YELLOW + ';border-radius:2px;pointer-events:none')
        d.setAttribute('data-anno', id)
        d.style.left = r.left + sx + 'px'
        d.style.top = r.top + sy + 'px'
        d.style.width = r.width + 'px'
        d.style.height = r.height + 'px'
        overlay().appendChild(d)
        list.push([r.left + sx, r.top + sy, r.width, r.height])
      }
      if (list.length) rects.set(id, list)
      return list.length > 0
    }

    function undraw(id) {
      const l = byId('nova-anno-layer')
      if (l) l.querySelectorAll('[data-anno]').forEach(d => { if (d.getAttribute('data-anno') === id) d.remove() })
      rects.delete(id)
    }

    function hideBtns() {
      const b = byId('nova-anno-btn')
      const d = byId('nova-anno-del')
      if (b) b.style.display = 'none'
      if (d) d.style.display = 'none'
    }

    function createFromSelection() {
      const btn = byId('nova-anno-btn')
      if (btn) btn.style.display = 'none'
      const sel = document.getSelection()
      if (!sel || sel.rangeCount === 0) return
      const range = sel.getRangeAt(0)
      const data = serialize(range)
      sel.removeAllRanges()
      if (!data) return
      const id = 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
      draw(id, range)
      emit({ kind: 'create', annotation: { id: id, selectors: data.selectors, quote: data.quote, color: 'yellow', createdAt: new Date().toISOString() } })
    }

    const onSelect = () => {
      const b = pillBtn('nova-anno-btn', '划线')
      if (!mode) { b.style.display = 'none'; return }
      const sel = document.getSelection()
      if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !sel.toString().trim()) { b.style.display = 'none'; return }
      const r = sel.getRangeAt(0).getBoundingClientRect()
      if (!r || (r.width <= 0 && r.height <= 0)) { b.style.display = 'none'; return }
      b.style.display = 'block'
      b.style.left = Math.min(r.right + window.scrollX + 4, window.scrollX + window.innerWidth - 64) + 'px'
      b.style.top = r.bottom + window.scrollY + 4 + 'px'
    }

    const inEl = (el, e) => {
      const r = el.getBoundingClientRect()
      return e.pageX >= r.left + window.scrollX && e.pageX <= r.right + window.scrollX && e.pageY >= r.top + window.scrollY && e.pageY <= r.bottom + window.scrollY
    }

    /** 悬停命中 → 浮出「删除」微钮（overlay pointer-events:none，不挡页面交互） */
    const onMove = e => {
      const d = pillBtn('nova-anno-del', '删除')
      if (d.style.display === 'block' && inEl(d, e)) return
      let hit = null
      for (const [id, rs] of rects) {
        for (const g of rs) {
          if (e.pageX >= g[0] && e.pageX <= g[0] + g[2] && e.pageY >= g[1] && e.pageY <= g[1] + g[3]) { hit = id; break }
        }
        if (hit) break
      }
      if (!hit) { d.style.display = 'none'; return }
      const rs = rects.get(hit)
      const last = rs[rs.length - 1]
      d.style.display = 'block'
      d.style.left = Math.min(last[0] + last[2] + 4, window.scrollX + window.innerWidth - 64) + 'px'
      d.style.top = last[1] + 'px'
      d.onclick = () => { undraw(hit); emit({ kind: 'delete', id: hit }); d.style.display = 'none' }
    }

    document.addEventListener('selectionchange', onSelect)
    document.addEventListener('mousemove', onMove)
    pillBtn('nova-anno-btn', '划线').addEventListener('click', createFromSelection)
    pillBtn('nova-anno-del', '删除')

    return {
      setMode(on) {
        mode = !!on
        hideBtns()
      },
      remove(id) {
        undraw(id)
        return true
      },
      jump(id) {
        const rs = rects.get(id)
        if (!rs || !rs.length) return false
        window.scrollTo(0, Math.max(0, rs[0][1] - window.innerHeight / 2))
        return true
      },
      reset,
      take() {
        const { promise, resolve } = Promise.withResolvers()
        if (queue.length) resolve(queue.shift())
        else sink = resolve
        return promise
      },
    }

    function reset(s) {
      if (restoreTimer) { clearTimeout(restoreTimer); restoreTimer = null }
      mode = !!s.mode
      overlay().textContent = ''
      rects.clear()
      hideBtns()
      let rendered = 0
      let missed = 0
      const text = bodyText()
      for (const a of s.annotations || []) {
        let range = null
        const pos = (a.selectors || []).find(x => x.type === 'TextPositionSelector')
        // TextPosition 主路：偏移可解且切片与 quote 归一相等才直接用（DOM 变化漂移在此判废）
        if (pos && Number.isFinite(pos.start) && Number.isFinite(pos.end) && pos.start >= 0 && pos.end > pos.start && pos.end <= text.length) {
          if (norm(text.slice(pos.start, pos.end)) === norm(a.quote || '')) range = rangeFor(pos.start, pos.end)
        }
        // TextQuote 模糊回退：DOM 变化致偏移漂移后按引文重定位
        if (!range) {
          const hit = findQuote(a)
          if (hit) range = rangeFor(hit.start, hit.end)
        }
        if (range && draw(a.id, range)) rendered++
        else missed++
      }
      // ponytail: 有界重试 6×700ms 覆盖典型水合窗口；用户已画（userDrawn）即弃重试防抹新划线
      if (missed > 0 && rendered === 0 && !userDrawn() && restoreTries < 6) {
        restoreTries++
        restoreTimer = setTimeout(() => { if (!userDrawn()) reset(s) }, 700)
      } else if (rendered > 0 || missed === 0) {
        restoreTries = 0
      }
      return { rendered: rendered, missed: missed }
    }
  }
})()`
}
