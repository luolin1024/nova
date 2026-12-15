// T-58 Webhook loopback 服务契约测试：POST 才收（405）、错路径 404、token 头存在性（401）、
// 载荷限长 413、JSON 400、token 不命中（sidecar null）401、命中 202 并把 {root, token, body} 交给 sidecar、
// sidecar 异常 503。运行：node --test src/main/automationWebhook.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { assetVaultRoot, startAutomationWebhook, WEBHOOK_BODY_MAX, WEBHOOK_PATH, type AutomationWebhook, type WebhookSidecar } from './automationWebhook.ts'

const servers: AutomationWebhook[] = []
after(() => {
  for (const s of servers) s.close()
})

function tempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-webhook-'))
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ last_vault: 'D:/v' }))
  return dir
}

async function start(invoke: WebhookSidecar['invoke']): Promise<AutomationWebhook> {
  const w = startAutomationWebhook({ invoke }, tempHome())
  servers.push(w)
  const port = await w.ready
  assert.ok(port > 0, '随机端口已绑定')
  return w
}

test('合法 POST 交 sidecar 并 202；root 取 last_vault；载荷原样透传', async () => {
  const seen: { cmd: string; params: Record<string, unknown> }[] = []
  const w = await start(async (cmd, params) => {
    seen.push({ cmd, params: params as Record<string, unknown> })
    return { started: ['r1', 'r2'] }
  })
  const res = await fetch(`http://127.0.0.1:${w.port}${WEBHOOK_PATH}`, {
    method: 'POST',
    headers: { 'x-nova-token': 'wht-1' },
    body: JSON.stringify({ hello: 'nova' }),
  })
  assert.equal(res.status, 202)
  assert.deepEqual(await res.json(), { started: 2 })
  assert.equal(seen.length, 1)
  assert.equal(seen[0]!.cmd, 'automation_webhook')
  assert.equal(seen[0]!.params.root, 'D:/v')
  assert.equal(seen[0]!.params.token, 'wht-1')
  assert.deepEqual(seen[0]!.params.body, { hello: 'nova' })
})

test('非 POST 405；错路径 404；缺 token 头 401 且不触碰 sidecar', async () => {
  let called = 0
  const w = await start(async () => {
    called += 1
    return { started: [] }
  })
  const get = await fetch(`http://127.0.0.1:${w.port}${WEBHOOK_PATH}`)
  assert.equal(get.status, 405)
  const wrongPath = await fetch(`http://127.0.0.1:${w.port}/elsewhere`, { method: 'POST' })
  assert.equal(wrongPath.status, 404)
  const noToken = await fetch(`http://127.0.0.1:${w.port}${WEBHOOK_PATH}`, { method: 'POST', body: '{}' })
  assert.equal(noToken.status, 401)
  assert.equal(called, 0, 'HTTP 面的拒绝不进 sidecar')
})

test('token 不命中（sidecar null）401；JSON 解析失败 400；sidecar 异常 503', async () => {
  const miss = await start(async () => null)
  const wrong = await fetch(`http://127.0.0.1:${miss.port}${WEBHOOK_PATH}`, { method: 'POST', headers: { 'x-nova-token': 't' }, body: '{}' })
  assert.equal(wrong.status, 401, 'null = Rust 侧 token 比对不命中')

  const down = await start(async () => {
    throw new Error('sidecar 不在')
  })
  const bad = await fetch(`http://127.0.0.1:${down.port}${WEBHOOK_PATH}`, { method: 'POST', headers: { 'x-nova-token': 't' }, body: '{oops' })
  assert.equal(bad.status, 400)
  const err = await fetch(`http://127.0.0.1:${down.port}${WEBHOOK_PATH}`, { method: 'POST', headers: { 'x-nova-token': 't' }, body: '{}' })
  assert.equal(err.status, 503)
})

test('裸数组兜底：旧版 sidecar 返回数组也 202（T-98② 契约 = {started:[...]}，数组是兼容形状）', async () => {
  const legacy = await start(async () => ['r9'])
  const res = await fetch(`http://127.0.0.1:${legacy.port}${WEBHOOK_PATH}`, {
    method: 'POST',
    headers: { 'x-nova-token': 't' },
    body: '{}',
  })
  assert.equal(res.status, 202)
  assert.deepEqual(await res.json(), { started: 1 })
})

test('载荷超过 1MB 上限 413，不进 sidecar', async () => {
  let called = 0
  const w = await start(async () => {
    called += 1
    return { started: [] }
  })
  const big = await fetch(`http://127.0.0.1:${w.port}${WEBHOOK_PATH}`, {
    method: 'POST',
    headers: { 'x-nova-token': 't' },
    body: 'x'.repeat(WEBHOOK_BODY_MAX + 1),
  })
  assert.equal(big.status, 413)
  assert.equal(called, 0)
})

/** T-132③ asset 回源根解析（loopback.ts 用）：窗标命中 → 该窗库根；否则回落 last_vault（单窗行为不变） */
test('assetVaultRoot：窗标命中取该窗库根（多窗口各窗各根）', () => {
  const roots = new Map([[5, 'D:/win5'], [7, 'D:/win7']])
  assert.equal(assetVaultRoot(roots, '5', tempHome()), 'D:/win5')
  assert.equal(assetVaultRoot(roots, '7', tempHome()), 'D:/win7')
})

test('assetVaultRoot：无标记/窗未登记/非法标记 → 回落 last_vault', () => {
  assert.equal(assetVaultRoot(new Map(), null, tempHome()), 'D:/v')
  assert.equal(assetVaultRoot(new Map([[5, 'D:/win5']]), '999', tempHome()), 'D:/v')
  assert.equal(assetVaultRoot(new Map(), 'abc', tempHome()), 'D:/v')
  assert.equal(assetVaultRoot(new Map(), '0', tempHome()), 'D:/v')
})
