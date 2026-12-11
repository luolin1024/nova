// 运行：node --test src/lib/cloudStatus.test.ts
// B12 状态栏角标三态：syncing → ok（时间 + 冲突数）→ error → idle，订阅者随每次转移收到通知
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cloudSyncDone, cloudSyncFailed, cloudSyncIdle, cloudSyncStarted, getCloudStatus, subscribeCloudStatus } from './cloudStatus.ts'

test('三态切换：开始 → 完成（时刻与冲突数）→ 失败 → 静默回 idle；订阅者逐态收到通知', () => {
  const seen: string[] = []
  const stop = subscribeCloudStatus(() => seen.push(getCloudStatus().phase))
  assert.equal(getCloudStatus().phase, 'idle', '初始不占位')

  cloudSyncStarted()
  assert.equal(getCloudStatus().phase, 'syncing')

  cloudSyncDone(1_800_000_000, 2)
  assert.deepEqual(getCloudStatus(), { phase: 'ok', at: 1_800_000_000, conflicts: 2 }, '已同步：记时刻与未处理冲突数')

  cloudSyncFailed()
  assert.equal(getCloudStatus().phase, 'error', '失败态保留最近的时刻与冲突数')

  cloudSyncIdle()
  assert.equal(getCloudStatus().phase, 'idle', '静默放弃（未启用/未登录/断网）不占位')
  stop()

  assert.deepEqual(seen, ['syncing', 'ok', 'error', 'idle'], '每次转移通知订阅者')
})

test('重复 start 不重入；done 后再次 start 保持 at', () => {
  cloudSyncIdle()
  cloudSyncStarted()
  cloudSyncStarted()
  assert.equal(getCloudStatus().phase, 'syncing')
  cloudSyncDone(1_700_000_000, 0)
  cloudSyncStarted()
  const s = getCloudStatus()
  assert.equal(s.phase, 'syncing')
  assert.equal(s.at, 1_700_000_000, '上一次成功的时刻保留，转圈期间角标可提示它')
  cloudSyncIdle()
})
