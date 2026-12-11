// 运行：node --test src/lib/semantic.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { SEMANTIC_MIN_CHARS, createSemanticGate, semanticReady } from './semantic.ts'

// ---------- 输入门槛（S18：至少 2 个字符） ----------

test('semantic input threshold', () => {
  assert.equal(SEMANTIC_MIN_CHARS, 2)
  assert.equal(semanticReady(''), false)
  assert.equal(semanticReady('a'), false)
  assert.equal(semanticReady('  '), false)
  assert.equal(semanticReady('语'), false)
  assert.equal(semanticReady('ab'), true)
  assert.equal(semanticReady('语义'), true, '中日韩字符按字数')
  assert.equal(semanticReady('  rust  '), true)
})

// ---------- 单飞门（快速连打不堆积请求） ----------

/** 排空微任务：门的 fetch 在 chain.then 里触发（微任务），断言调用顺序前先放行一轮 */
const tick = () => new Promise<void>(resolve => setImmediate(resolve))

/** 可手动放行的假 fetch：记录调用顺序 */
function deferredFetch() {
  const calls: string[] = []
  const pending: { q: string; resolve: (v: string[]) => void }[] = []
  const fetch = (q: string) =>
    new Promise<string[]>(resolve => {
      calls.push(q)
      pending.push({ q, resolve })
    })
  return {
    fetch,
    calls,
    settle(q: string, value: string[]) {
      const at = pending.findIndex(p => p.q === q)
      assert.ok(at >= 0, `没有在途的 ${q}`)
      pending.splice(at, 1)[0].resolve(value)
    },
  }
}

test('one request at a time: later queries supersede queued ones', async () => {
  const gate = createSemanticGate()
  const f = deferredFetch()

  const a = gate.run('aa', f.fetch)
  await tick()
  assert.deepEqual(f.calls, ['aa'], '第一个请求立刻发出')
  const b = gate.run('bb', f.fetch)
  assert.deepEqual(f.calls, ['aa'], '在途时新查询排队，不发第二个请求')

  f.settle('aa', ['旧结果'])
  assert.equal(await a, null, '更新的查询已排队：旧查询的结果作废')
  await tick() // 让排队的 b 进入执行
  assert.deepEqual(f.calls, ['aa', 'bb'], '前一个完成后才轮到下一个')
  f.settle('bb', ['新结果'])
  assert.deepEqual(await b, ['新结果'])
})

test('superseded queued queries are skipped without a network call', async () => {
  const gate = createSemanticGate()
  const f = deferredFetch()

  const a = gate.run('aa', f.fetch)
  await tick() // 第一个 fetch 在微任务里触发；之后的连打才是「在途 + 排队」
  const b = gate.run('bb', f.fetch)
  const c = gate.run('cc', f.fetch)
  const d = gate.run('dd', f.fetch)

  f.settle('aa', ['x'])
  assert.equal(await a, null)
  await tick()
  assert.deepEqual(f.calls, ['aa', 'dd'], '被压掉的排队查询（bb、cc）不发请求，只执行最新的 dd')
  assert.equal(await b, null)
  assert.equal(await c, null)
  f.settle('dd', ['z'])
  assert.deepEqual(await d, ['z'], '只有最新的调用拿到结果')
})

test('cancel discards in-flight and queued calls', async () => {
  const gate = createSemanticGate()
  const f = deferredFetch()

  const a = gate.run('aa', f.fetch)
  await tick()
  gate.run('bb', f.fetch)
  gate.cancel()
  f.settle('aa', ['迟到'])
  assert.equal(await a, null, '在途请求的结果被作废')
  await tick()
  assert.deepEqual(f.calls, ['aa'], '排队中的查询不再发请求')

  // cancel 后的新查询照常工作
  const c = gate.run('cc', f.fetch)
  await tick()
  f.settle('cc', ['ok'])
  assert.deepEqual(await c, ['ok'])
})

test('fetch failures resolve to null; the caller keeps its previous results', async () => {
  const gate = createSemanticGate()
  const boom = () => Promise.reject(new Error('down'))
  assert.equal(await gate.run('aa', boom), null, '失败也归一成 null，不打断调用方')
})
