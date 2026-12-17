// PicGo 图床（T-121 ④b 沙箱包，迁自 official.picgo/PicGoPanel）：
// 服务地址配置 + 探活。上传由宿主粘贴管线经 picgo.exec 受控桥代执行（仅 127.0.0.1，ADR-062），
// 这里只读写 plugin_storage（`config` 键）与探活展示。
// 协议端 CSP：connect-src 'none'，零直连；样式走同协议的 style.css（禁止 inline）。
;(function () {
  var req = function (method, params) { return window.__nova.request(method, params) }

  var link = document.createElement('link')
  link.rel = 'stylesheet'
  link.href = 'style.css'
  document.head.appendChild(link)

  var wrap = document.createElement('div')
  wrap.innerHTML = [
    '<h1>PicGo 图床</h1>',
    '<p class="sub">在宿主 设置 → 粘贴图片策略 切到「PicGo 图床」后，粘贴的图片经本机 PicGo 上传到你配置的图床并回链。床端与上传参数在 PicGo 侧配置，这里只填 nova 对接的服务地址。</p>',
    '<label for="pg-server">PicGo 服务地址（仅 127.0.0.1）</label>',
    '<input id="pg-server" spellcheck="false" placeholder="http://127.0.0.1:36677" autocomplete="off">',
    '<button id="pg-save" class="primary">保存</button>',
    '<button id="pg-probe">重新检测</button>',
    '<p id="pg-status" class="status" role="status"></p>',
  ].join('\n')
  document.body.appendChild(wrap)

  var server = document.getElementById('pg-server')
  var status = document.getElementById('pg-status')

  var say = function (text, err) {
    status.textContent = text
    status.className = err ? 'status err' : 'status'
  }

  var probe = function () {
    say('检测中…')
    req('picgo.exec', { op: 'heartbeat' })
      .then(function (r) {
        say(r && r.live ? '已连接 PicGo 服务' : '未检测到 PicGo 服务')
        if (!(r && r.live)) say('未检测到服务：启动 PicGo 应用（设置里打开「Server」）或在终端运行 picgo server，然后重新检测。', true)
      })
      .catch(function (e) { say(String(e.message || e), true) })
  }

  req('storage.get', { key: 'config' })
    .then(function (v) {
      var s = v && typeof v.server === 'string' && v.server.trim() ? v.server.trim() : ''
      if (s && !/:\/\//.test(s)) s = 'http://' + s
      if (s) server.value = s.replace(/\/+$/, '')
    })
    .catch(function () {
      // 读不到就用缺省地址，不阻断面板
    })

  document.getElementById('pg-save').addEventListener('click', function () {
    var s = server.value.trim()
    if (s && !/:\/\//.test(s)) s = 'http://' + s
    s = s.replace(/\/+$/, '')
    req('storage.set', { key: 'config', value: { server: s } })
      .then(function () { say('已保存' + (s ? '：' + s : '（空 = 使用缺省地址）')) })
      .catch(function (e) { say(String(e.message || e), true) })
  })

  document.getElementById('pg-probe').addEventListener('click', probe)
  probe()
})()
