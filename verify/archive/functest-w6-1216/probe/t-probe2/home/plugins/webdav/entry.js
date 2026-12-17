// WebDAV 同步（Nova 首个官方插件，ADR-052/ADR-050）。
// 全部网络 I/O 由宿主 Rust 侧代执行（sync.webdav 受控桥），这里只有配置表单与进度展示。
// 协议端 CSP：connect-src 'none'，零直连；样式走同协议的 style.css（禁止 inline）。
;(function () {
  var req = function (method, params) { return window.__nova.request(method, params) }

  var link = document.createElement('link')
  link.rel = 'stylesheet'
  link.href = 'style.css'
  document.head.appendChild(link)

  var wrap = document.createElement('div')
  wrap.innerHTML = [
    '<h1>WebDAV 同步</h1>',
    '<p class="sub">把整个知识库同步到你的 WebDAV 网盘（如坚果云）。首次同步只上传、不删除任何本地文件。</p>',
    '<label for="wv-url">服务器地址</label>',
    '<input id="wv-url" spellcheck="false" placeholder="https://dav.jianguoyun.com/dav/">',
    '<label for="wv-user">账号</label>',
    '<input id="wv-user" spellcheck="false" autocomplete="off">',
    '<label for="wv-pass">应用密码（只存系统钥匙串；留空保持不变）</label>',
    '<input id="wv-pass" type="password" autocomplete="off">',
    '<button id="wv-save">保存配置</button>',
    '<button id="wv-sync" class="primary">立即同步</button>',
    '<label class="auto"><input id="wv-auto" type="checkbox"> 自动同步（编辑保存约 10 秒后自动同步一次；关闭后仅手动同步）</label>',
    '<p id="wv-status" class="status" role="status"></p>',
    '<ul id="wv-conflicts" class="conflicts"></ul>',
  ].join('\n')
  document.body.appendChild(wrap)

  var url = document.getElementById('wv-url')
  var user = document.getElementById('wv-user')
  var pass = document.getElementById('wv-pass')
  var status = document.getElementById('wv-status')
  var conflictsEl = document.getElementById('wv-conflicts')
  var saveBtn = document.getElementById('wv-save')
  var syncBtn = document.getElementById('wv-sync')

  var say = function (text, err) {
    status.textContent = text
    status.className = err ? 'status err' : 'status'
  }

  // 自动同步开关（T-121 ①，默认开，plugin_storage 持久化；宿主侧落盘防抖触发，面板只读写开关）
  var auto = document.getElementById('wv-auto')
  req('storage.get', { key: 'auto_sync' }).then(function (v) { auto.checked = v !== false }).catch(function () { auto.checked = true })
  auto.addEventListener('change', function () {
    req('storage.set', { key: 'auto_sync', value: auto.checked })
      .then(function () { say(auto.checked ? '自动同步已开启' : '自动同步已关闭') })
      .catch(function (e) { say(String(e.message || e), true) })
  })

  req('webdav.getConfig', {}).then(function (cfg) {
    url.value = cfg.base_url || ''
    user.value = cfg.username || ''
    if (cfg.password_set) pass.placeholder = '已保存；留空保持不变'
  }).catch(function (e) { say(String(e.message || e), true) })

  saveBtn.addEventListener('click', function () {
    saveBtn.disabled = true
    var done = function () { saveBtn.disabled = false }
    req('webdav.setConfig', { base_url: url.value.trim(), username: user.value.trim() })
      .then(function () {
        var p = pass.value
        return p ? req('webdav.setPassword', { password: p }).then(function () { pass.value = '' }) : null
      })
      .then(function () { say('配置已保存') ; done() })
      .catch(function (e) { say(String(e.message || e), true); done() })
  })

  var syncing = false
  var runSync = function () {
    if (syncing) return
    syncing = true
    syncBtn.disabled = true
    conflictsEl.textContent = ''
    say('同步中…')
    req('webdav.sync', {}).then(function (r) {
      syncing = false
      syncBtn.disabled = false
      var parts = ['上传 ' + r.uploaded + '、下载 ' + r.downloaded + '、删除远端 ' + r.deletedRemote + '、移入回收站 ' + r.deletedLocal]
      if (r.conflicts.length) {
        parts.unshift('检出 ' + r.conflicts.length + ' 处冲突')
        r.conflicts.forEach(function (c) {
          var li = document.createElement('li')
          // PRD 同步冲突文案句式（ADR-050：双副本、禁静默覆盖），适配 WebDAV 语境
          li.textContent = '《' + c.title + '》在本机与网盘上都被修改，已保留两个副本（冲突副本：' + c.conflictPath + '）'
          conflictsEl.appendChild(li)
        })
      }
      say(parts.join('；') + (r.errors.length ? ('；失败 ' + r.errors.length + ' 项：' + r.errors[0]) : '。同步完成'))
    }).catch(function (e) {
      syncing = false
      syncBtn.disabled = false
      say(String(e.message || e), true)
    })
  }
  syncBtn.addEventListener('click', runSync)

  // 宿主推送：进度与命令面板触发的「立即同步」
  window.addEventListener('nova-event', function (e) {
    var m = e.detail || {}
    if (m.event === 'webdav-progress') {
      var msg = m.message || ''
      if (m.total > 0) msg += '（' + m.done + '/' + m.total + '）'
      say(msg || '同步中…')
    } else if (m.event === 'command' && m.id === 'sync-now') {
      runSync()
    }
  })

  req('command.register', { id: 'sync-now', title: 'WebDAV：立即同步' }).catch(function () {})
})()
