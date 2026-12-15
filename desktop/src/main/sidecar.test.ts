import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { mapError, Sidecar, type SidecarDeps } from './sidecar.ts'
import { parseSidecarLine } from './protocol.ts'

/**
 * D1 回归锁（T-86 功能测试打回项）：sidecar 业务错误必须结构化透传。
 * Rust to_acct（dispatch.rs）把 Result<_, AccountError> 的 E 序列化进 err.data =
 * {code,message,devices?}——与 Tauri invoke reject 形状对齐，渲染层 classifyAccountError
 * 据 code 分支（409 设备超限解绑面板 / UNBIND_CODE_INVALID 等）。丢了 data 全部退化为 UNKNOWN。
 */
test('mapError: -32000 带 data → 结构化对象原样透传（code/devices 存活，Tauri reject 同形状）', () => {
  const err = { code: -32000, message: '已达设备数量上限，请先在账号设置中解绑一台设备后再登录。', data: { code: 'AUTH_DEVICE_LIMIT', message: '已达设备数量上限，请先在账号设置中解绑一台设备后再登录。', devices: [{ id: 'd-1', name: '办公机', platform: 'windows', last_active_at: '', created_at: '', current: false }] } }
  const out = mapError(err)
  assert.equal(typeof out, 'object')
  const obj = out as { code: string; message: string; devices: { id: string }[] }
  assert.equal(obj.code, 'AUTH_DEVICE_LIMIT')
  assert.equal(obj.message, '已达设备数量上限，请先在账号设置中解绑一台设备后再登录。')
  assert.equal(obj.devices.length, 1)
  assert.equal(obj.devices[0].id, 'd-1')
})

test('mapError: -32000 无 data（纯 Err(String)）→ message 字符串透传（纯文本路径不变）', () => {
  assert.equal(mapError({ code: -32000, message: '未授权：该知识库不在授权名单' }), '未授权：该知识库不在授权名单')
})

test('mapError: -32001 壳依赖 → 「需桌面壳支持」文案（语义不变）', () => {
  const out = mapError({ code: -32001, message: 'pick_folder' })
  assert.equal(out, '需要桌面壳支持（阶段 1 收编）：pick_folder')
})

test('parseSidecarLine: err.data 原样保留（sidecar → mapError 的结构化通道）', () => {
  const line = '{"id":9,"ok":false,"err":{"code":-32000,"message":"如邮箱已注册，找回邮件已发送，请按邮件指引操作。","data":{"code":"INVALID_ARGUMENT","message":"邮箱格式不正确。"}}}'
  const parsed = parseSidecarLine(line)
  if (parsed?.kind !== 'response') throw new Error('应为 response 形状')
  assert.deepEqual(parsed.err?.data, { code: 'INVALID_ARGUMENT', message: '邮箱格式不正确。' })
})

/**
 * T-132 壳加固回归锁（真实子进程走 spawn → stdio → 路由全链路）：
 * ①P0 崩溃竞态——pipe 流写死（EPIPE）无 'error' 监听会击穿主进程（全窗口齐灭）；
 * ②P1 流截断——流式事件命中 routeStream 即滚动续期总时长 timer，慢推理长流不再被硬砍；
 *   非流式/全局事件不续期，停滞流仍收敛，单次超时语义不变。
 * 注：此处必须用真实时钟——被测对象 spawn 独立 OS 子进程经 stdio 发事件，时间由子进程驱动，
 * node:test 的 mock timers 无法拨动另一个进程的钟，续期语义只能对着平台时钟验证。
 */

function deps(cmd: string, args: string[], timeoutMs: number, env: NodeJS.ProcessEnv = { ...process.env }): SidecarDeps {
  return { cmd, args, env, timeoutMs, onEvent() {}, onStatus() {}, channelTarget: () => undefined }
}

/** 断言失败也不漏杀子进程（残留子进程会挂住测试进程） */
const open: Sidecar[] = []
after(() => {
  for (const s of open) s.shutdown()
})
function spawn(d: SidecarDeps): Sidecar {
  const s = new Sidecar(d)
  open.push(s)
  return s
}

/** 假 sidecar：收到请求立即发首条流事件（续期不与子进程冷启动赛跑），再每 120ms 一条至 FAKE_STOP 条；
 * FAKE_RESPOND=1 时收敛（响应落在首窗之外，续期是收敛的必要条件），否则停滞 */
const FAKE_STREAM =
  `const ev=process.env.FAKE_EVENT||'ai-stream';const stop=+(process.env.FAKE_STOP||7);const resp=process.env.FAKE_RESPOND==='1';` +
  `let buf='';let n=0;let t=null;const emit=()=>process.stdout.write(JSON.stringify({event:ev,payload:{stream_key:7,delta:'x'}})+'\\n');` +
  `process.stdin.on('data',d=>{buf+=d;let i;while((i=buf.indexOf('\\n'))>=0){` +
  `const id=JSON.parse(buf.slice(0,i)).id;buf=buf.slice(i+1);n=1;emit();` +
  `t=setInterval(()=>{n++;if(n<=stop)return emit();clearInterval(t);` +
  `if(resp)process.stdout.write(JSON.stringify({id,ok:true,result:{done:stop}})+'\\n');` +
  `setInterval(()=>{},60000)},120)}})`

test('①P0 崩溃竞态：写已销毁管道收 EPIPE 落 error 兜底（记日志不抛，壳不炸）', async () => {
  // 子进程启动即销毁自己的 stdin 读端并常驻：第 1 次 invoke 写进缓冲走超时；第 2 次写必中已销毁管道
  const s = spawn(deps(process.execPath, ['-e', 'process.stdin.destroy();setInterval(()=>{},60000)'], 600))
  await assert.rejects(s.invoke('ping', {}), /超时/)
  await assert.rejects(s.invoke('ping', {}), /超时/)
  await delay(100) // EPIPE 异步落地；无兜底 = 未捕获异常炸掉测试进程，走不到这里
  s.shutdown()
})

test('② 流式滚动续期：ai-stream（authed 别名+流键 7+Channel）事件推进总时长 ~600ms 不被 timeoutMs=600 砍', async () => {
  const s = spawn(deps(process.execPath, ['-e', FAKE_STREAM], 600, { ...process.env, FAKE_EVENT: 'ai-stream', FAKE_RESPOND: '1' }))
  assert.deepEqual(await s.invoke('ai_stream_authed', { streamKey: 7, on_event: '__CHANNEL__:9' }), { done: 7 })
  s.shutdown()
})

test('② 滚动续期覆盖 ai-relay 命中路径（第二类流式事件）', async () => {
  const s = spawn(deps(process.execPath, ['-e', FAKE_STREAM], 600, { ...process.env, FAKE_EVENT: 'ai-relay', FAKE_RESPOND: '1' }))
  assert.deepEqual(await s.invoke('ai_relay', { streamKey: 7, on_event: '__CHANNEL__:9' }), { done: 7 })
  s.shutdown()
})

test('② 非流事件不续期：vault-index-progress 只进事件总线，单次超时语义不变', async () => {
  const s = spawn(deps(process.execPath, ['-e', FAKE_STREAM], 600, { ...process.env, FAKE_EVENT: 'vault-index-progress' }))
  await assert.rejects(s.invoke('ping', {}), /超时/)
  s.shutdown()
})

test('② 流停滞仍超时：事件停止推进后续期不延续（总时长以最后一次推进起算）', async () => {
  const s = spawn(deps(process.execPath, ['-e', FAKE_STREAM], 600, { ...process.env, FAKE_STOP: '2' }))
  await assert.rejects(s.invoke('ai_stream', { streamKey: 7, on_event: '__CHANNEL__:9' }), /超时/)
  s.shutdown()
})

test('② 非流式单次超时回归：无流事件 invoke 照旧 timeoutMs 收敛', async () => {
  const s = spawn(deps(process.execPath, ['-e', 'setInterval(()=>{},60000)'], 200))
  await assert.rejects(s.invoke('ping', {}), /超时/)
  s.shutdown()
})
