// 运行：node --test src/lib/todos.test.ts
import assert from 'node:assert/strict'
import test from 'node:test'
import { flipCheckline, isIllegalPath, isSourceMissing, recurrenceLabel, weeklyDays, weeklyRule } from './todos.ts'

test('孤儿路径守卫（Rust safe_join 前端镜像）：空串/越界/点段/绝对路径非法，普通相对路径合法', () => {
  assert.equal(isIllegalPath(''), true, '空串：Rust count==0 拒绝')
  assert.equal(isIllegalPath('日记.md'), false)
  assert.equal(isIllegalPath('项目/任务.md'), false)
  assert.equal(isIllegalPath('a//b.md'), false, 'Rust components 跳过空段')
  assert.equal(isIllegalPath('../逃逸.md'), true, '.. 段')
  assert.equal(isIllegalPath('.nova/x.md'), true, '点开头条')
  assert.equal(isIllegalPath('a.md/..'), true, '尾部点段')
  assert.equal(isIllegalPath('/绝对.md'), true, '根段')
  assert.equal(isIllegalPath('a.md/'), false, '尾分隔符 = 空段跳过，Rust 同判合法')
  const win = typeof navigator !== 'undefined' && /win/i.test(String(navigator.platform))
  assert.equal(isIllegalPath('C:/盘符.md'), win, '盘符冒号段仅 Windows 非法（bad_segment 同口径）')
  assert.equal(isIllegalPath('a\\b.md'), !win, '反斜杠仅 Windows 是分隔符')
})

test('勾选回写翻转目标行（PRD s23.4 前置）：未完成 ↔ 完成，其余字节不动', () => {
  const md = '# 甲\n\n- [ ] 给报告补数据\n- [x] 已完成的事\n* [ ] 星号列表同形\n'
  assert.equal(flipCheckline(md, 2, '2026-12-16'), '# 甲\n\n- [x] 给报告补数据 @done:2026-12-16\n- [x] 已完成的事\n* [ ] 星号列表同形\n')
  assert.equal(flipCheckline(md, 3, '2026-12-16'), '# 甲\n\n- [ ] 给报告补数据\n- [ ] 已完成的事\n* [ ] 星号列表同形\n')
  assert.equal(flipCheckline(md, 4, '2026-12-16'), '# 甲\n\n- [ ] 给报告补数据\n- [x] 已完成的事\n* [x] 星号列表同形 @done:2026-12-16\n')
})

test('完成标记 @done 随勾选写入 / 取消摘除（T-152），行尾既有元数据原样保留', () => {
  const md = '- [ ] 交周报 @2026-12-20 @daily @重要\n- [x] 已结 @done:2026-12-10 @09:30\n'
  assert.equal(flipCheckline(md, 0, '2026-12-16'), '- [x] 交周报 @2026-12-20 @daily @重要 @done:2026-12-16\n- [x] 已结 @done:2026-12-10 @09:30\n')
  assert.equal(flipCheckline(md, 1, '2026-12-16'), '- [ ] 交周报 @2026-12-20 @daily @重要\n- [ ] 已结 @09:30\n')
  assert.equal(flipCheckline(flipCheckline(md, 1, '2026-12-16')!, 1, '2026-12-18'), '- [ ] 交周报 @2026-12-20 @daily @重要\n- [x] 已结 @09:30 @done:2026-12-18\n')
})

test('来源缺失（NotFound）识别（AC8 孤儿分支）：中英文案与 os error 3 命中，权限等其他错误不误判', () => {
  assert.equal(isSourceMissing('无法读取文件：系统找不到指定的文件。 (os error 2)'), true)
  assert.equal(isSourceMissing('无法读取文件：The system cannot find the file specified. (os error 2)'), true)
  assert.equal(isSourceMissing('无法读取文件：系统找不到指定的路径。 (os error 3)'), true)
  assert.equal(isSourceMissing('无法读取文件：拒绝访问。 (os error 5)'), false, '删除挂起/权限类不是 NotFound')
  assert.equal(isSourceMissing('回写失败：网络中断'), false)
})

test('目标行不是勾选行 / 越界：返回 null（外部已改动，不盲写）', () => {
  const md = '# 甲\n\n普通行\n'
  assert.equal(flipCheckline(md, 1, '2026-12-16'), null, '空行不是勾选行')
  assert.equal(flipCheckline(md, 2, '2026-12-16'), null, '普通文本行不是勾选行')
  assert.equal(flipCheckline(md, 99, '2026-12-16'), null, '越界')
  assert.equal(flipCheckline('- [无] 非勾选形状\n', 0, '2026-12-16'), null)
})

test('重复规则展示名与周选择互转（T-130③）：四类规则有名有串，非法串原样回显不静默改写', () => {
  assert.equal(recurrenceLabel('daily'), '每天')
  assert.equal(recurrenceLabel('weekdays'), '工作日')
  assert.equal(recurrenceLabel('weekly:1,3'), '每周一、三')
  assert.equal(recurrenceLabel('weekly:7,1'), '每周一、日', '乱序输入升序展示')
  assert.equal(recurrenceLabel('custom:3'), '每 3 天')
  assert.equal(recurrenceLabel('custom:0'), 'custom:0', '非法间隔原样回显')
  assert.equal(recurrenceLabel('nonsense'), 'nonsense')
  assert.equal(recurrenceLabel(''), '')
  const days = weeklyDays('weekly:5,1')
  assert.deepEqual(days, [true, false, false, false, true, false, false])
  assert.equal(weeklyRule(days), 'weekly:1,5', '布尔位 → 升序串')
  assert.deepEqual(weeklyRule(new Array(7).fill(false)), '', '全空 = 空')
  assert.deepEqual(weeklyDays('daily'), new Array(7).fill(false), '非 weekly 串全 false')
  assert.deepEqual(weeklyDays('weekly:0,9,x'), new Array(7).fill(false), '越界/脏词忽略')
})
