// 运行：node --test src/lib/homeWidgets.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { HOME_WIDGETS, defaultWidgetConfig, lastNDates, localDateStr, mergeWidgetConfig, newThisWeek, streakOf } from './homeWidgets.ts'

const ids = HOME_WIDGETS.map(w => w.id)

test('mergeWidgetConfig：非法存档整体回默认（全显全序）', () => {
  const d = ids
  assert.deepEqual(mergeWidgetConfig(d, null), { order: d, hidden: [] })
  assert.deepEqual(mergeWidgetConfig(d, 'garbage'), { order: d, hidden: [] })
  assert.deepEqual(mergeWidgetConfig(d, 42), { order: d, hidden: [] })
  assert.deepEqual(mergeWidgetConfig(d, {}), { order: d, hidden: [] }, '空对象 = 没配置过，回默认')
  assert.deepEqual(mergeWidgetConfig(d, { order: 'x', hidden: 1 }), { order: d, hidden: [] }, '字段类型不对按缺失处理')
})

test('mergeWidgetConfig：未知 id 剔除、缺省 id 按默认序补齐、去重', () => {
  const d = ['a', 'b', 'c']
  assert.deepEqual(mergeWidgetConfig(d, { order: ['c', 'ghost', 'a'], hidden: [] }), { order: ['c', 'a', 'b'], hidden: [] })
  assert.deepEqual(mergeWidgetConfig(d, { order: ['a', 'a', 'b'], hidden: [] }), { order: ['a', 'b', 'c'], hidden: [] }, '重复 id 收敛')
  assert.deepEqual(mergeWidgetConfig(d, { order: [], hidden: [] }), { order: d, hidden: [] }, '空 order 补齐为默认序')
})

test('mergeWidgetConfig：hidden 只留已知 id、去重', () => {
  const d = ['a', 'b', 'c']
  assert.deepEqual(mergeWidgetConfig(d, { order: ['a', 'b', 'c'], hidden: ['b', 'ghost', 'b'] }), { order: d, hidden: ['b'] })
  assert.deepEqual(mergeWidgetConfig(d, { hidden: 'x' }), { order: d, hidden: [] })
})

test('defaultWidgetConfig：8 卡全显，与注册表同序', () => {
  const cfg = defaultWidgetConfig()
  assert.equal(cfg.order.length, 8)
  assert.deepEqual(cfg.hidden, [])
  assert.deepEqual(cfg.order, ids)
})

test('localDateStr：本地日期补零', () => {
  assert.equal(localDateStr(new Date(2026, 0, 5)), '2026-01-05')
  assert.equal(localDateStr(new Date(2026, 11, 14)), '2026-12-14')
})

test('lastNDates：7 天升序、含今天、跨月正确', () => {
  const week = lastNDates(7, new Date(2026, 2, 3))
  assert.deepEqual(week, ['2026-02-25', '2026-02-26', '2026-02-27', '2026-02-28', '2026-03-01', '2026-03-02', '2026-03-03'])
  assert.equal(week[week.length - 1], localDateStr(new Date(2026, 2, 3)))
})

test('streakOf：连日累计；今天没写不打断；断档清零', () => {
  const day = (y: number, m: number, d: number) => localDateStr(new Date(y, m - 1, d))
  const today = new Date(2026, 11, 14)
  assert.equal(streakOf(new Set([day(2026, 12, 12), day(2026, 12, 13), day(2026, 12, 14)]), today), 3)
  assert.equal(streakOf(new Set([day(2026, 12, 12), day(2026, 12, 13)]), today), 2, '今天尚未写不算断')
  assert.equal(streakOf(new Set([day(2026, 12, 10), day(2026, 12, 11), day(2026, 12, 13)]), today), 1, '12 日断档只数到 13')
  assert.equal(streakOf(new Set(), today), 0)
  assert.equal(streakOf(new Set([day(2026, 11, 30), day(2026, 12, 1)]), new Date(2026, 11, 1)), 2, '跨月连击')
})

test('newThisWeek：mtime 秒，7 天窗口边界', () => {
  const now = 1_800_000_000_000
  const sec = now / 1000
  const metas = [
    { mtime: sec - 10 },
    { mtime: sec - 7 * 24 * 3600 }, // 恰好 7 天前：算在内
    { mtime: sec - 7 * 24 * 3600 - 1 }, // 7 天前差 1 秒：不算
    { mtime: sec - 30 * 24 * 3600 },
  ]
  assert.equal(newThisWeek(metas, now), 2)
  assert.equal(newThisWeek([], now), 0)
})
