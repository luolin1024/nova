// 运行：node --test src/lib/picgo.test.ts
// PicGo 上传内核（T-48）纯逻辑：配置清洗、粘贴路由（禁用态回归）、响应解析、上传与探活（fetch 替身）。
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PICGO_DEFAULT_SERVER,
  pasteImageRoute,
  parseUploadResult,
  picgoHeartbeat,
  picgoUploader,
  registerPicgoUploader,
  imageUrlMarkdown,
  normalizePicgoConfig,
  uploadToPicgo,
} from './picgo.ts'

const jsonOf = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

test('配置清洗：缺省回落、裸 host:port 补协议、去尾斜杠、坏形状不炸', () => {
  assert.equal(normalizePicgoConfig(null).server, PICGO_DEFAULT_SERVER)
  assert.equal(normalizePicgoConfig({ server: ' 127.0.0.1:36677 ' }).server, 'http://127.0.0.1:36677')
  assert.equal(normalizePicgoConfig({ server: 'https://picgo.local///' }).server, 'https://picgo.local')
  assert.equal(normalizePicgoConfig({ server: 42 }).server, PICGO_DEFAULT_SERVER, '非字符串回落缺省')
  assert.equal(normalizePicgoConfig({ server: '' }).server, PICGO_DEFAULT_SERVER)
})

test('粘贴路由（T-48 禁用态回归）：local 恒本地；picgo 未启用 = 仅提示不落盘不上传；就绪才上传', () => {
  assert.deepEqual(pasteImageRoute('local', 'off'), { kind: 'local' }, '策略本地时插件状态无关')
  const off = pasteImageRoute('picgo', 'off')
  assert.equal(off.kind, 'notice', '禁用态 = 提示路由，与历史行为一致（无上传无落盘）')
  if (off.kind === 'notice') assert.match(off.message, /设置 → 插件/)
  assert.deepEqual(pasteImageRoute('picgo', 'ready'), { kind: 'picgo' })
})

test('回链 markdown：普通 URL 直插；含空格/圆括号用角括号形防截断', () => {
  assert.equal(imageUrlMarkdown('https://cdn.example.com/a.png'), '![](https://cdn.example.com/a.png)')
  assert.equal(imageUrlMarkdown('https://cdn.example.com/a (1).png'), '![](<https://cdn.example.com/a (1).png>)')
})

test('响应解析：picgo-core 数组形、旧版字符串形、success=false 带 message、空结果全走中文报错', () => {
  assert.equal(parseUploadResult({ success: true, result: ['https://cdn/a.png'] }), 'https://cdn/a.png')
  assert.equal(parseUploadResult({ success: true, result: 'https://cdn/b.png' }), 'https://cdn/b.png')
  assert.throws(() => parseUploadResult({ success: false, message: ' bed 404 ' }), /bed 404/)
  assert.throws(() => parseUploadResult({ success: false }), /服务返回失败/)
  assert.throws(() => parseUploadResult({ success: true, result: [] }), /未返回图片链接/)
  assert.throws(() => parseUploadResult('oops'), /未返回图片链接/)
})

test('上传成功路径：POST 到 {server}/upload，body 携带 list，返回首个链接', async () => {
  let hit: { url: string; body: string } | null = null
  const url = await uploadToPicgo(
    { server: 'http://127.0.0.1:36677' },
    'data:image/png;base64,QUJD',
    async (u, init) => {
      hit = { url: String(u), body: String(init?.body) }
      return jsonOf({ success: true, result: ['https://cdn/x.png'] })
    },
    1000,
  )
  assert.equal(hit?.url, 'http://127.0.0.1:36677/upload')
  assert.equal(hit?.body, JSON.stringify({ list: ['data:image/png;base64,QUJD'] }))
  assert.equal(url, 'https://cdn/x.png')
})

test('上传失败路径：HTTP 500 带 message；服务不可达与超时各自报因', async () => {
  await assert.rejects(uploadToPicgo({ server: 'http://x' }, 'd', async () => jsonOf({ success: false, message: 'bed down' }, 500)), /PicGo 上传失败：bed down/)
  await assert.rejects(
    uploadToPicgo({ server: 'http://x' }, 'd', async () => { throw new TypeError('fetch failed') }, 1000),
    /无法连接 PicGo 服务/,
  )
  const hang = (_u: unknown, init: RequestInit | undefined) =>
    new Promise<Response>((_, reject) => { init?.signal?.addEventListener('abort', () => reject(new TypeError('aborted'))) })
  await assert.rejects(uploadToPicgo({ server: 'http://x' }, 'd', hang, 20), /PicGo 上传超时（0s）/)
})

test('探活：/heartbeat 2xx 为活；网络异常为未运行（不抛）', async () => {
  assert.equal(await picgoHeartbeat({ server: 'http://x' }, async () => jsonOf({ success: true })), true)
  assert.equal(await picgoHeartbeat({ server: 'http://x' }, async () => new Response('', { status: 500 })), false)
  assert.equal(await picgoHeartbeat({ server: 'http://x' }, async () => { throw new TypeError('fetch failed') }), false)
})

test('上传器注册槽：未装配为 null；注册后可取回（宿主不反向依赖插件目录）', () => {
  assert.equal(picgoUploader(), null)
  const fn = async () => 'u'
  registerPicgoUploader(fn)
  assert.equal(picgoUploader(), fn)
  registerPicgoUploader(async () => 'v')
  assert.notEqual(picgoUploader(), fn)
})
