// 信息中心（T-121 ④b 沙箱包，迁自 official.hub/HubView）：
// RSS / GitHub 源配置 + 立即拉取。抓取/解析/去重/入库全在宿主（hub.pull 桥：hub_exec 受控抓取 +
// lib/hub 纯函数 + saveNote），这里只有源清单表单与进度展示。源配置存 plugin_storage（`sources`）。
// 协议端 CSP：connect-src 'none'，零直连；样式走同协议的 style.css（禁止 inline）。
;(function () {
  var req = function (method, params) { return window.__nova.request(method, params) }

  var link = document.createElement('link')
  link.rel = 'stylesheet'
  link.href = 'style.css'
  document.head.appendChild(link)

  var wrap = document.createElement('div')
  wrap.innerHTML = [
    '<h1>信息中心</h1>',
    '<p class="sub">订阅条目按 guid/链接去重后收进知识库（目标目录/RSS|GitHub/源名/）。启用源在面板打开期间按各自频率定时拉取。</p>',
    '<div class="tabs" role="tablist">',
    '  <button id="tab-rss" role="tab">RSS</button>',
    '  <button id="tab-github" role="tab">GitHub</button>',
    '</div>',
    '<label for="hb-url" id="hb-url-label">订阅地址</label>',
    '<div class="row"><input id="hb-url" spellcheck="false" placeholder="https://example.com/feed.xml"><button id="hb-add" class="primary">添加</button></div>',
    '<label for="hb-folder">目标目录</label>',
    '<div class="row"><input id="hb-folder" spellcheck="false" value="收集箱"></div>',
    '<label for="hb-minutes">拉取频率（分钟，5-1440）</label>',
    '<div class="row"><input id="hb-minutes" type="number" min="5" max="1440" value="30"></div>',
    '<div class="row"><button id="hb-pull">立即拉取</button></div>',
    '<ul id="hb-list" class="list"></ul>',
    '<p id="hb-status" class="status" role="status"></p>',
  ].join('\n')
  document.body.appendChild(wrap)

  var tab = 'rss'
  var sources = []
  var url = document.getElementById('hb-url')
  var folder = document.getElementById('hb-folder')
  var minutes = document.getElementById('hb-minutes')
  var status = document.getElementById('hb-status')
  var list = document.getElementById('hb-list')
  var pulling = false
  var tick = 0

  var say = function (text, err) {
    status.textContent = text
    status.className = err ? 'status err' : 'status'
  }

  var renderTabs = function () {
    document.getElementById('tab-rss').className = tab === 'rss' ? 'on' : ''
    document.getElementById('tab-github').className = tab === 'github' ? 'on' : ''
    url.placeholder = tab === 'rss' ? 'https://example.com/feed.xml' : 'owner/repo（公开仓库）'
  }

  var renderList = function () {
    list.textContent = ''
    var mine = sources.filter(function (s) { return s.kind === tab })
    if (!mine.length) {
      var empty = document.createElement('li')
      empty.className = 'empty'
      empty.textContent = tab === 'rss' ? '还没有 RSS 订阅。贴上订阅地址，新文章会自动收进知识库。' : '还没有 GitHub 仓库订阅。填 owner/repo，Release 与 Issue 有动静就送进知识库。'
      list.appendChild(empty)
      return
    }
    mine.forEach(function (s) {
      var li = document.createElement('li')
      li.className = 'src'
      var head = document.createElement('div')
      head.className = 'row'
      var name = document.createElement('span')
      name.className = 'name'
      name.textContent = s.name
      name.title = s.url
      var on = document.createElement('label')
      var box = document.createElement('input')
      box.type = 'checkbox'
      box.checked = s.enabled !== false
      box.addEventListener('change', function () {
        s.enabled = box.checked
        persist()
      })
      on.appendChild(box)
      on.appendChild(document.createTextNode('启用'))
      head.appendChild(name)
      head.appendChild(on)
      var meta = document.createElement('div')
      meta.className = 'meta'
      meta.textContent = s.folder + '/' + (s.kind === 'rss' ? 'RSS' : 'GitHub') + '/' + s.name + ' · 每 ' + s.minutes + ' 分钟'
      var actions = document.createElement('div')
      actions.className = 'row'
      var pullBtn = document.createElement('button')
      pullBtn.textContent = '拉取'
      pullBtn.addEventListener('click', function () { pullOne(s) })
      var del = document.createElement('button')
      del.textContent = '删除'
      del.addEventListener('click', function () {
        sources = sources.filter(function (x) { return x.id !== s.id })
        persist()
      })
      actions.appendChild(pullBtn)
      actions.appendChild(del)
      li.appendChild(head)
      li.appendChild(meta)
      li.appendChild(actions)
      list.appendChild(li)
    })
  }

  var persist = function () {
    renderList()
    req('storage.set', { key: 'sources', value: sources }).catch(function (e) { say(String(e.message || e), true) })
  }

  var pullOne = function (s) {
    if (pulling) return Promise.resolve()
    pulling = true
    say('「' + s.name + '」拉取中…')
    return req('hub.pull', { source: s })
      .then(function (added) {
        pulling = false
        say('「' + s.name + '」新增 ' + added + ' 条')
      })
      .catch(function (e) {
        pulling = false
        say('「' + s.name + '」拉取失败：' + String(e.message || e), true)
      })
  }

  var pullAll = function () {
    if (pulling) return
    var enabled = sources.filter(function (s) { return s.enabled !== false })
    if (!enabled.length) { say('没有启用的订阅源'); return }
    var i = 0
    var added = 0
    var failed = []
    pulling = true
    var next = function () {
      if (i >= enabled.length) {
        pulling = false
        var msg = '拉取完成：新增 ' + added + ' 条' + (failed.length ? '，失败 ' + failed.length + ' 个源（' + failed.join('、') + '）' : '')
        say(msg)
        return
      }
      var s = enabled[i++]
      say('「' + s.name + '」拉取中…')
      req('hub.pull', { source: s })
        .then(function (n) { added += n })
        .catch(function () { failed.push(s.name) })
        .then(next)
    }
    next()
  }

  document.getElementById('tab-rss').addEventListener('click', function () { tab = 'rss'; renderTabs(); renderList() })
  document.getElementById('tab-github').addEventListener('click', function () { tab = 'github'; renderTabs(); renderList() })

  document.getElementById('hb-add').addEventListener('click', function () {
    var u = url.value.trim()
    if (!u) { say(tab === 'rss' ? '请填写 RSS 订阅地址' : '请填写仓库（owner/repo）', true); return }
    if (tab === 'rss' && !/^https:\/\//i.test(u)) { say('RSS 源需以 https:// 开头', true); return }
    if (tab === 'github' && !/^[\w.-]+\/[\w.-]+$/.test(u)) { say('仓库格式应为 owner/repo（如 octocat/Hello-World）', true); return }
    var m = Math.min(1440, Math.max(5, Math.round(Number(minutes.value) || 30)))
    var src = {
      id: Date.now().toString(36),
      kind: tab,
      url: u,
      name: tab === 'github' ? u.replace(/\//g, '-') : u.replace(/^https?:\/\//, ''),
      folder: folder.value.trim() || '收集箱',
      minutes: m,
      enabled: true,
    }
    if (sources.some(function (s) { return s.url === src.url })) { say('该订阅源已在列表里', true); return }
    sources.push(src)
    url.value = ''
    persist()
    say('已添加「' + src.name + '」')
  })

  document.getElementById('hb-pull').addEventListener('click', pullAll)

  req('storage.get', { key: 'sources' })
    .then(function (v) {
      sources = Array.isArray(v) ? v.filter(function (s) { return s && typeof s.url === 'string' }) : []
      renderTabs()
      renderList()
      // 面板打开即拉一次；之后按启用源的最短频率定时（面板关闭即随 iframe 停）
      if (sources.some(function (s) { return s.enabled !== false })) pullAll()
      var mins = Math.min.apply(null, sources.filter(function (s) { return s.enabled !== false }).map(function (s) { return s.minutes }).concat([Infinity]))
      if (Number.isFinite(mins)) tick = setInterval(pullAll, mins * 60000)
    })
    .catch(function (e) { say(String(e.message || e), true) })
})()
