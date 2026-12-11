// 运行：node --test src/lib/account.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  LOGGED_OUT,
  reduceAccount,
  classifyAccountError,
  isAuthExpired,
  devicesFromLimit,
  authedCall,
  entitlementRows,
  fetchEntitlements,
  type AccountState,
  type Entitlements,
} from './account.ts'

// ---------- 状态机（PRD 字段表 account.state + 注销 7 天冷静期流转） ----------

const logged_in = (email = 'user@x.com'): AccountState => ({
  state: 'logged_in',
  email,
  pending_deletion: false,
  purge_at: null,
})

test('初始态就是 logged_out（PRD 默认值）', () => {
  assert.deepEqual(LOGGED_OUT, { state: 'logged_out', email: null, pending_deletion: false, purge_at: null })
})

test('logged_out + 登录成功 → logged_in 且带走邮箱', () => {
  assert.deepEqual(reduceAccount(LOGGED_OUT, { type: 'login_success', email: 'a@b.c' }), logged_in('a@b.c'))
})

test('logged_in + 退出登录 / 会话过期 → logged_out', () => {
  assert.deepEqual(reduceAccount(logged_in(), { type: 'logged_out' }), LOGGED_OUT)
  assert.deepEqual(reduceAccount(logged_in(), { type: 'session_expired' }), LOGGED_OUT)
})

test('申请注销进入冷静期：保留登录态并记 purge_at', () => {
  const s = reduceAccount(logged_in(), { type: 'deletion_pending', purge_at: '2026-12-09T00:00:00Z' })
  assert.equal(s.state, 'logged_in')
  assert.equal(s.pending_deletion, true)
  assert.equal(s.purge_at, '2026-12-09T00:00:00Z')
})

test('撤销注销清除冷静期标记；logged_out 下注销事件被忽略', () => {
  const pending = reduceAccount(logged_in(), { type: 'deletion_pending', purge_at: 'x' })
  assert.deepEqual(reduceAccount(pending, { type: 'deletion_cancelled' }), logged_in())
  assert.deepEqual(reduceAccount(LOGGED_OUT, { type: 'deletion_pending', purge_at: 'x' }), LOGGED_OUT)
  assert.deepEqual(reduceAccount(LOGGED_OUT, { type: 'deletion_cancelled' }), LOGGED_OUT)
})

test('重新登录是全新会话：不保留上一次的冷静期标记', () => {
  const pending = reduceAccount(logged_in('old@x.com'), { type: 'deletion_pending', purge_at: 'x' })
  assert.deepEqual(reduceAccount(pending, { type: 'login_success', email: 'new@x.com' }), logged_in('new@x.com'))
})

// ---------- 错误归类 ----------

test('Rust 序列化的 AccountError 对象按 code/message 透传，设备列表一并带回', () => {
  const err = classifyAccountError({
    code: 'AUTH_DEVICE_LIMIT',
    message: '已达设备数量上限，请先在账号设置中解绑一台设备后再登录。',
    devices: [{ id: 'd1', name: '甲', platform: 'windows', last_active_at: '', created_at: '', current: false }],
  })
  assert.equal(err.code, 'AUTH_DEVICE_LIMIT')
  assert.equal(err.message, '已达设备数量上限，请先在账号设置中解绑一台设备后再登录。')
  assert.equal(err.devices?.length, 1)
})

test('字符串错误与异常对象退化为 UNKNOWN，不丢原文', () => {
  assert.equal(classifyAccountError('网络请求失败').message, '网络请求失败')
  assert.equal(classifyAccountError(new Error('超时')).message, '超时')
  assert.equal(classifyAccountError(null).code, 'UNKNOWN')
})

test('只有 NEED_RELOGIN 算会话过期', () => {
  assert.equal(isAuthExpired({ code: 'NEED_RELOGIN', message: '登录已失效，请重新登录' }), true)
  assert.equal(isAuthExpired({ code: 'NETWORK', message: '无法连接服务器' }), false)
  assert.equal(isAuthExpired('其它错误'), false)
})

test('设备超限响应的设备列表被提取进解绑引导面板', () => {
  const devices = [
    { id: 'd1', name: '台式机', platform: 'windows', last_active_at: '2026-12-01T08:00:00Z', created_at: '', current: false },
    { id: 'd2', name: '笔记本', platform: 'macos', last_active_at: '2026-11-30T08:00:00Z', created_at: '', current: false },
  ]
  const err = {
    code: 'AUTH_DEVICE_LIMIT',
    message: '已达设备数量上限，请先在账号设置中解绑一台设备后再登录。',
    devices,
  }
  assert.deepEqual(devicesFromLimit(err), devices, '列表进入弹层渲染路径，不丢弃')
  assert.equal(devicesFromLimit({ code: 'NETWORK', message: 'x' }), null)
  assert.equal(devicesFromLimit({ code: 'AUTH_DEVICE_LIMIT', message: 'x' }), null, '空列表不渲染面板')
  assert.equal(devicesFromLimit('字符串错误'), null)
})

// ---------- 401 自动 refresh 重试一次的封装 ----------

test('认证失效时刷新一次并重试原操作', async () => {
  let calls = 0
  let refreshes = 0
  const r = await authedCall(
    () => {
      calls += 1
      return calls === 1 ? Promise.reject({ code: 'NEED_RELOGIN', message: '登录已失效' }) : Promise.resolve('ok')
    },
    () => {
      refreshes += 1
      return Promise.resolve()
    },
  )
  assert.equal(r, 'ok')
  assert.equal(calls, 2)
  assert.equal(refreshes, 1)
})

test('非认证错误不触发刷新，直接抛出', async () => {
  let refreshes = 0
  await assert.rejects(
    authedCall(
      () => Promise.reject({ code: 'NETWORK', message: '无法连接服务器' }),
      () => {
        refreshes += 1
        return Promise.resolve()
      },
    ),
    (e: unknown) => classifyAccountError(e).code === 'NETWORK',
  )
  assert.equal(refreshes, 0)
})

test('刷新后再试仍失败：把第二次的错误抛给调用方', async () => {
  await assert.rejects(
    authedCall(
      () => Promise.reject({ code: 'NEED_RELOGIN', message: '登录已失效' }),
      () => Promise.resolve(),
    ),
    (e: unknown) => isAuthExpired(e),
  )
})

// ---------- 权益感知（PRD 2026-12-05）：三行展示映射是前端唯一允许的付费分支 ----------

const ents = (over: Partial<Entitlements> = {}): Entitlements => ({
  plan: 'pro',
  subscription_status: 'active',
  current_period_end: '2026-12-31T00:00:00+00:00',
  hosted_ai: { enabled: true, reason: null },
  credits: { balance: 2000, period_key: '2026-12', granted: 2000, used: 3 },
  ...over,
})

test('pro 全字段响应逐字段映射为三行（PRD 验收 2）', () => {
  const [plan, ai, credits] = entitlementRows(ents())
  assert.deepEqual(plan, { id: 'plan', label: '套餐', value: 'Pro' })
  assert.deepEqual(ai, { id: 'hosted_ai', label: '托管云端 AI', value: '可用' })
  assert.deepEqual(credits, { id: 'credits', label: '本期积分', value: '余 2000（本期已用 3）' })
})

test('free 套餐 + 托管 AI 关闭时透传服务端 reason 原文（禁前端改写）', () => {
  const reason = '此功能需要 Pro 订阅。本地模型与自带密钥不受影响。'
  const [, ai] = entitlementRows(ents({ plan: 'free', hosted_ai: { enabled: false, reason } }))
  assert.equal(ai.value, reason)
  assert.equal(entitlementRows(ents({ plan: 'free' }))[0].value, 'Free')
})

test('enabled 为真时 reason 不展示；enabled 假且 reason 空 → --', () => {
  assert.equal(entitlementRows(ents({ hosted_ai: { enabled: true, reason: '不该出现' } }))[1].value, '可用')
  assert.equal(entitlementRows(ents({ hosted_ai: { enabled: false, reason: null } }))[1].value, '--')
})

test('缺字段一律 --（PRD：缺失字段不编值）', () => {
  const partial = ents()
  delete (partial as Partial<Entitlements>).hosted_ai
  delete (partial as Partial<Entitlements>).credits
  partial.plan = 'max'
  const rows = entitlementRows(partial)
  assert.deepEqual(rows.map(r => r.value), ['--', '--', '--'])
})

test('null（拉取中/任何失败）→ 三行值全 --', () => {
  assert.deepEqual(entitlementRows(null), [
    { id: 'plan', label: '套餐', value: '--' },
    { id: 'hosted_ai', label: '托管云端 AI', value: '--' },
    { id: 'credits', label: '本期积分', value: '--' },
  ])
})

test('积分非数值也回落 --（脏响应不进 UI）', () => {
  const bad = ents({ credits: { balance: NaN, period_key: '2026-12', granted: 0, used: 0 } })
  assert.equal(entitlementRows(bad)[2].value, '--')
})

test('fetchEntitlements：任何失败静默回 null，不抛出（PRD §3 零打扰）', async () => {
  assert.equal(await fetchEntitlements(() => Promise.reject(new Error('断网'))), null)
  assert.equal(await fetchEntitlements(() => Promise.reject({ code: 'NETWORK', message: '无法连接服务器' })), null)
  assert.equal(await fetchEntitlements(() => Promise.reject({ code: 'NEED_RELOGIN', message: '登录已失效' })), null)
  assert.deepEqual(await fetchEntitlements(async () => ents()), ents(), '成功路径原样返回响应')
})

test('fetchEntitlements：仅 NEED_RELOGIN 触发镜像同步钩子，其余失败不打扰', async () => {
  let hooks = 0
  await fetchEntitlements(() => Promise.reject({ code: 'NETWORK', message: 'x' }), () => hooks++)
  assert.equal(hooks, 0, '断网不清登录态')
  await fetchEntitlements(() => Promise.reject({ code: 'NEED_RELOGIN', message: '登录已失效' }), () => hooks++)
  assert.equal(hooks, 1, '401 终态通知接线层同步镜像')
  await fetchEntitlements(() => Promise.resolve(ents()), () => hooks++)
  assert.equal(hooks, 1, '成功路径不触发')
})
