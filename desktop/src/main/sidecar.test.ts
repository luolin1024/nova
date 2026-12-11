import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mapError } from './sidecar.ts'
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
