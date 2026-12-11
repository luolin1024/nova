// 运行：node --test src/lib/aiWrite.test.ts
// 打磨轮 3 N2：划线 AI 产出的提示词快照断言（人性化规则 + [[双链]] 禁令），不依赖真实模型
import test from 'node:test'
import assert from 'node:assert/strict'
import { AI_WRITE_RULES, aiWritePrompt } from './aiWrite.ts'

const ORIGINAL = '增量索引只重切变化的文件。向量模型换了要全部重算。'

test('总结模板：要点直说不套话，原文完整带出', () => {
  const p = aiWritePrompt('summarize', ORIGINAL)
  assert.ok(p.includes(ORIGINAL), '原文完整带出')
  assert.ok(p.includes('只列关键要点'), '总结 = 只列关键要点')
  assert.ok(p.includes('不写套话'), '不写套话式的开头结尾')
})

test('润色模板：保留作者声音，不增事实不改确定性', () => {
  const p = aiWritePrompt('rewrite', ORIGINAL)
  assert.ok(p.includes('保留作者原本的语气'), 'humanizer-zh 约束 3：保留作者声音')
  assert.ok(p.includes('限定词都不改'), 'humanizer-zh 约束 1：可能/大约不改成确定')
  assert.ok(p.includes('事实、数字'), '不增事实')
})

test('扩写模板：只基于原意展开不注水', () => {
  const p = aiWritePrompt('expand', ORIGINAL)
  assert.ok(p.includes('只基于原意'), '不跑题')
  assert.ok(p.includes('不注水'), '不注水')
  assert.ok(p.includes('不引入编造的信息'), '不编造')
})

test('自定义模板：用户指令优先，冲突以指令为准', () => {
  const p = aiWritePrompt('custom', ORIGINAL, '改成清单格式')
  assert.ok(p.startsWith('改成清单格式'), '指令在最前')
  assert.ok(p.includes('以这条指令为准'), '指令优先声明')
  assert.ok(p.includes('改成清单格式（对下面的内容生效，不改变事实与含义'), '仍带不改事实的基线')
  assert.equal(aiWritePrompt('custom', ORIGINAL), `（对下面的内容生效，不改变事实与含义；与下面的通用要求冲突时，以这条指令为准）\n\n${ORIGINAL}\n\n${AI_WRITE_RULES}`, '没有指令时不出现 undefined')
})

test('四类模板都带人性化约束与 [[双链]] 禁令（N2 双保险）', () => {
  for (const kind of ['summarize', 'rewrite', 'expand', 'custom'] as const) {
    const p = aiWritePrompt(kind, ORIGINAL, kind === 'custom' ? 'x' : undefined)
    for (const keyword of ['值得注意', '总而言之', '希望这有帮助', '套话', 'emoji']) {
      assert.ok(p.includes(keyword), `${kind} 含禁套话关键词：${keyword}`)
    }
    assert.ok(p.includes('不要输出 [[双链]] 语法'), `${kind} 含双链禁令`)
    assert.ok(p.includes('不要用 [[]] 包起来'), `${kind} 允许提标题但禁包 [[]]`)
    assert.ok(p.includes('不把「可能」改成确定'), `${kind} 确定性不改`)
    assert.ok(p.endsWith(AI_WRITE_RULES), `${kind} 约束在末尾收口`)
  }
})
