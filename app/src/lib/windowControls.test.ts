// 运行：node --test src/lib/windowControls.test.ts
//
// 标题栏关闭键的防丢稿守卫：mock 三键依赖，验证「主区 flush → 分屏收起 → 才准关窗」的
// 顺序与任一步失败即不关窗（与切库 openVault 同一条红线）。
import assert from 'node:assert/strict'
import test from 'node:test'

const { requestWindowClose } = await import('./windowControls.ts')

/** 记录调用顺序的假依赖：flush/closeSplit 可各自指定成败 */
function fakeDeps({ flushOk = true, splitOk = true } = {}) {
  const calls: string[] = []
  return {
    calls,
    deps: {
      flush: async () => {
        calls.push('flush')
        return flushOk
      },
      closeSplit: async () => {
        calls.push('closeSplit')
        return splitOk
      },
      close: async () => {
        calls.push('close')
      },
    },
  }
}

test('主区 flush 失败：不收分屏也不关窗（防丢稿红线）', async () => {
  const { deps, calls } = fakeDeps({ flushOk: false })
  assert.equal(await requestWindowClose(deps), false)
  assert.deepEqual(calls, ['flush'])
})

test('分屏收不起来（有窗格没保住）：不关窗', async () => {
  const { deps, calls } = fakeDeps({ splitOk: false })
  assert.equal(await requestWindowClose(deps), false)
  assert.deepEqual(calls, ['flush', 'closeSplit'])
})

test('两步都成：关窗，且顺序是 flush → closeSplit → close', async () => {
  const { deps, calls } = fakeDeps()
  assert.equal(await requestWindowClose(deps), true)
  assert.deepEqual(calls, ['flush', 'closeSplit', 'close'])
})
