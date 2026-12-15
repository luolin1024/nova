// 运行：node --test src/lib/plugins/bridge.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { capabilityFor, deniedText, handleRequest, type PluginDeps, type PluginSession } from './bridge.ts'

const manifest = (permissions: string[]) => ({ name: '测试插件', version: '1.0.0', permissions, entry: 'entry.js' })
const session = (permissions: string[]): PluginSession => ({
  manifest: manifest(permissions),
  id: 'test',
  commands: [],
  post: () => {},
})

const deps = (over: Partial<PluginDeps> = {}): PluginDeps => ({
  readNote: async () => ({ path: 'pages/a.md', title: '甲', content: '# 甲' }),
  writeNote: async () => true,
  storageGet: async () => null,
  storageSet: async () => {},
  storageRemove: async () => {},
  webdavGetConfig: async () => ({ base_url: 'https://dav.example.com/', username: 'u', password_set: false }),
  webdavSetConfig: async () => {},
  webdavSetPassword: async () => {},
  webdavSync: async () => ({ uploaded: 0, downloaded: 0, deletedRemote: 0, deletedLocal: 0, conflicts: [], errors: [] }),
  onDenied: () => {},
  registerCommand: () => {},
  ...over,
})

test('方法映射到能力权限', () => {
  assert.equal(capabilityFor('command.register'), 'commands')
  assert.equal(capabilityFor('note.read'), 'note.read')
  assert.equal(capabilityFor('note.write'), 'note.write')
  assert.equal(capabilityFor('storage.get'), 'settings.storage')
  assert.equal(capabilityFor('storage.set'), 'settings.storage')
  assert.equal(capabilityFor('storage.remove'), 'settings.storage')
  assert.equal(capabilityFor('webdav.getConfig'), 'sync.webdav')
  assert.equal(capabilityFor('webdav.sync'), 'sync.webdav')
  assert.equal(capabilityFor('hub.pull'), 'net.hub', 'T-121：信息中心拉源 = net.hub 权限域')
  assert.equal(capabilityFor('picgo.exec'), 'net.picgo', 'T-121：PicGo 探活/上传 = net.picgo 权限域')
  assert.equal(capabilityFor('totally.unknown'), 'totally.unknown', '白名单外的方法用方法名提示')
})

/** 每能力 × 有/无权限：无权限一律 PRD 文案拒绝，有权限走到宿主实现 */
const MATRIX: [string, string, () => Promise<unknown>, () => void][] = [
  ['command.register', 'commands', () => handleRequest(session([]), 'command.register', { id: 'a', title: '甲' }, deps()), () => {}],
  ['note.read', 'note.read', () => handleRequest(session([]), 'note.read', {}, deps()), () => {}],
  ['note.write', 'note.write', () => handleRequest(session([]), 'note.write', { content: 'x' }, deps()), () => {}],
  ['storage.get', 'settings.storage', () => handleRequest(session([]), 'storage.get', { key: 'k' }, deps()), () => {}],
  ['storage.set', 'settings.storage', () => handleRequest(session([]), 'storage.set', { key: 'k', value: 1 }, deps()), () => {}],
  ['storage.remove', 'settings.storage', () => handleRequest(session([]), 'storage.remove', { key: 'k' }, deps()), () => {}],
  ['webdav.getConfig', 'sync.webdav', () => handleRequest(session([]), 'webdav.getConfig', {}, deps()), () => {}],
  ['webdav.setConfig', 'sync.webdav', () => handleRequest(session([]), 'webdav.setConfig', { base_url: 'https://x/', username: 'u' }, deps()), () => {}],
  ['webdav.setPassword', 'sync.webdav', () => handleRequest(session([]), 'webdav.setPassword', { password: 'p' }, deps()), () => {}],
  ['webdav.sync', 'sync.webdav', () => handleRequest(session([]), 'webdav.sync', {}, deps()), () => {}],
]

for (const [method, capability, without, _with] of MATRIX) {
  test(`权限矩阵：${method} 无「${capability}」权限被拒并提示`, async () => {
    let denied = ''
    await assert.rejects(handleRequest(session([]), method, method === 'command.register' ? { id: 'a', title: '甲' } : {}, deps({ onDenied: t => (denied = t) })), /已阻止/)
    assert.equal(denied, deniedText('测试插件', capability))
  })

  test(`权限矩阵：${method} 有「${capability}」权限放行到宿主实现`, async () => {
    const s = session([capability])
    let hit = ''
    const d = deps({
      readNote: async () => (hit = 'read', { path: 'p', title: 't', content: 'c' }),
      writeNote: async content => (hit = `write:${content}`, true),
      storageGet: async () => (hit = 'get', { v: 1 }),
      storageSet: async (key, value) => (hit = `set:${key}=${JSON.stringify(value)}`),
      storageRemove: async key => (hit = `remove:${key}`),
      webdavGetConfig: async () => (hit = 'cfg', { base_url: 'b', username: 'u', password_set: true }),
      webdavSetConfig: async cfg => (hit = `cfgset:${cfg.base_url},${cfg.username}`),
      webdavSetPassword: async p => (hit = `pw:${p}`),
      webdavSync: async onProgress => {
        onProgress?.({ done: 1, total: 1 })
        return { uploaded: 2, downloaded: 1, deletedRemote: 0, deletedLocal: 0, conflicts: [], errors: [] }
      },
    })
    let events: unknown[] = []
    s.post = m => events.push(m)
    const params =
      method === 'command.register'
        ? { id: 'a', title: '甲' }
        : method === 'note.write'
          ? { content: '新文' }
          : method === 'storage.set'
            ? { key: 'k', value: { a: 1 } }
            : method === 'storage.remove'
              ? { key: 'k' }
              : method === 'webdav.setConfig'
                ? { base_url: 'https://x/', username: 'u' }
                : method === 'webdav.setPassword'
                  ? { password: 'pw' }
                  : {}
    await handleRequest(s, method, params, d)
    if (method === 'command.register') {
      assert.deepEqual(s.commands, [{ id: 'a', title: '甲' }], '命令登记进会话')
    } else if (method === 'note.read') {
      assert.equal(hit, 'read')
    } else if (method === 'note.write') {
      assert.equal(hit, 'write:新文')
    } else if (method === 'storage.get') {
      assert.deepEqual(await Promise.resolve(hit), 'get')
    } else if (method === 'storage.set') {
      assert.equal(hit, 'set:k={"a":1}')
    } else if (method === 'storage.remove') {
      assert.equal(hit, 'remove:k')
    } else if (method === 'webdav.getConfig') {
      assert.equal(hit, 'cfg')
    } else if (method === 'webdav.setConfig') {
      assert.equal(hit, 'cfgset:https://x/,u')
    } else if (method === 'webdav.setPassword') {
      assert.equal(hit, 'pw:pw')
    } else if (method === 'webdav.sync') {
      assert.deepEqual(events, [{ nova: 'event', event: 'webdav-progress', done: 1, total: 1 }], '进度经会话推回插件')
    }
  })
}

test('重复登记同名命令不重复入列', async () => {
  const s = session(['commands'])
  await handleRequest(s, 'command.register', { id: 'a', title: '甲' }, deps())
  await handleRequest(s, 'command.register', { id: 'a', title: '甲' }, deps())
  assert.equal(s.commands.length, 1)
})

test('参数形状不对时报错而不是静默', async () => {
  const s = session(['note.write', 'settings.storage', 'commands'])
  await assert.rejects(handleRequest(s, 'note.write', {}, deps()), /content/)
  await assert.rejects(handleRequest(s, 'storage.set', {}, deps()), /key/)
  await assert.rejects(handleRequest(s, 'command.register', { id: '', title: '甲' }, deps()), /id/)
})

test('拒绝文案逐字对齐 PRD', () => {
  assert.equal(deniedText('示例', 'note.read'), '插件"示例"请求未授权权限：note.read，已阻止。')
})

/** reviewer 修复①回归锁（仿 B4 源码扫描）：插件 iframe 只许 allow-scripts，禁 same-origin；src 必须是本机插件协议 */
test('插件 iframe 沙箱属性与协议来源', () => {
  const panel = readFileSync(fileURLToPath(new URL('../../components/PluginPanel.tsx', import.meta.url)), 'utf8')
  assert.match(panel, /sandbox="allow-scripts"/, 'iframe 必须带 sandbox=allow-scripts')
  assert.doesNotMatch(panel, /allow-same-origin/, '沙箱绝不允许 same-origin（否则同源互读+IPC 直达）')
  assert.doesNotMatch(panel, /allow-forms|allow-top-navigation|allow-popups/, '不给表单/顶层导航/弹窗')
  assert.match(panel, /nova-plugin\.localhost/, 'iframe 只从本机插件协议加载')
})
