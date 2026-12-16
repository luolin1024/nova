import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  CHANNEL_PREFIX,
  collectChannelIds,
  parseSidecarLine,
  pickStreamTarget,
  resolveMethod,
  serializeRequest,
  snakeKey,
  STREAM_EVENT_METHODS,
  streamKeyOfParams,
  streamKeyOfPayload,
} from './protocol.ts'

test('parseSidecarLine: 成功/失败响应（dispatch.rs 合同形状）', () => {
  assert.deepEqual(parseSidecarLine('{"id":1,"ok":true,"result":{"a":1}}'), {
    kind: 'response',
    id: 1,
    ok: true,
    result: { a: 1 },
    err: undefined,
  })
  assert.deepEqual(parseSidecarLine('{"id":2,"ok":false,"err":{"code":-32000,"message":"库不存在"}}'), {
    kind: 'response',
    id: 2,
    ok: false,
    result: undefined,
    err: { code: -32000, message: '库不存在' },
  })
})

test('parseSidecarLine: 全局事件 / 垃圾行 / 空行', () => {
  assert.deepEqual(parseSidecarLine('{"event":"vault-index-progress","payload":{"done":0,"total":2}}'), {
    kind: 'event',
    event: 'vault-index-progress',
    payload: { done: 0, total: 2 },
  })
  assert.equal(parseSidecarLine('{"event":"ai-relay"}')?.kind, 'event')
  assert.equal(parseSidecarLine('not json')?.kind, 'unknown')
  assert.equal(parseSidecarLine('   '), null)
  assert.equal(parseSidecarLine('')?.kind ?? null, null)
})

test('snakeKey: 顶层参数键 camel → snake（嵌套由各自 serde 管）', () => {
  assert.equal(snakeKey('streamKey'), 'stream_key')
  assert.equal(snakeKey('journalDate'), 'journal_date')
  assert.equal(snakeKey('root'), 'root')
  assert.equal(snakeKey('citeTitles'), 'cite_titles')
})

test('T-142 缺陷 B：ai_create_todo_authed 的 note_path 键原样过线（snake 直通）；camel 形态也归一为 note_path', () => {
  // dispatch todo_create 读 p.get("note_path")：线格式丢/改键 = 指定文档静默落当日日志（丢参即红）
  const line = serializeRequest(1, 'ai_create_todo_authed', {
    root: '/v',
    text: '绑定待办己',
    due: '',
    note_path: 'pages/指定文档.md',
    source: 'ai',
  })
  const params = JSON.parse(line).params
  assert.equal(params.note_path, 'pages/指定文档.md')
  const camel = JSON.parse(serializeRequest(2, 'ai_create_todo_authed', { notePath: 'pages/x.md' })).params
  assert.equal(camel.note_path, 'pages/x.md', 'camelCase 键经壳归一后同样命中 dispatch 的读取键')
})

test('resolveMethod: 壳零翻译（*_authed 别名已下沉 dispatch.rs 注册表）', () => {
  assert.equal(resolveMethod('ai_stream_authed'), 'ai_stream_authed')
  assert.equal(resolveMethod('ai_search_notes_authed'), 'ai_search_notes_authed')
  assert.equal(resolveMethod('ai_relay'), 'ai_relay')
  assert.equal(resolveMethod('get_settings'), 'get_settings')
  assert.deepEqual(STREAM_EVENT_METHODS['ai-relay'], ['ai_relay'])
})

test('serializeRequest: id/method/params 线格式 + 顶层键转 snake（嵌套原样）', () => {
  assert.equal(
    serializeRequest(3, 'create_note', { root: 'D:/lib', kind: 'journal', journalDate: '2026-12-09' }),
    '{"id":3,"method":"create_note","params":{"root":"D:/lib","kind":"journal","journal_date":"2026-12-09"}}',
  )
  assert.equal(serializeRequest(4, 'get_settings'), '{"id":4,"method":"get_settings","params":null}')
  assert.equal(
    serializeRequest(5, 'ai_relay', { streamKey: 1, onEvent: `${CHANNEL_PREFIX}9`, save: { sessionId: 'x' } }),
    '{"id":5,"method":"ai_relay","params":{"stream_key":1,"on_event":"__CHANNEL__:9","save":{"sessionId":"x"}}}',
  )
})

test('collectChannelIds: 深层标记收集去重，无关值跳过', () => {
  const ids = collectChannelIds({
    profile: 'p',
    onEvent: `${CHANNEL_PREFIX}12`,
    nested: { arr: ['x', `${CHANNEL_PREFIX}7`, `${CHANNEL_PREFIX}12`], deep: { onEvent: `${CHANNEL_PREFIX}7` } },
  })
  assert.deepEqual(ids, [12, 7])
  assert.deepEqual(collectChannelIds({ a: 1, b: 'text' }), [])
  assert.deepEqual(collectChannelIds(`${CHANNEL_PREFIX}x`), []) // 非数字 id 不收
})

test('streamKeyOfParams / streamKeyOfPayload: 顶层流键读取，缺失回缺省', () => {
  assert.equal(streamKeyOfParams({ streamKey: 7, onEvent: `${CHANNEL_PREFIX}9` }), 7)
  assert.equal(streamKeyOfParams({ stream_key: 9 }), 9)
  assert.equal(streamKeyOfParams({ root: 'D:/lib' }), 0)
  assert.equal(streamKeyOfParams(null), 0)
  assert.equal(streamKeyOfPayload({ type: 'delta', text: 'x', stream_key: 7 }), 7)
  assert.equal(streamKeyOfPayload({ type: 'done' }), undefined)
  assert.equal(streamKeyOfPayload('garbage'), undefined)
})

test('pickStreamTarget: 并发双流按键路由互不串行，无键/无匹配丢弃', () => {
  const pending = [
    { method: 'ai_stream_authed', streamKey: 1, cbids: [11] },
    { method: 'ai_stream_authed', streamKey: 2, cbids: [22] },
    { method: 'ai_relay', streamKey: 3, cbids: [33] },
  ]
  // 同名方法双流：各回各的键（FIFO 旧语义会把两条都投给第一个）
  assert.deepEqual(pickStreamTarget(pending, 'ai-stream', { type: 'delta', text: 'A', stream_key: 1 }), pending[0])
  assert.deepEqual(pickStreamTarget(pending, 'ai-stream', { type: 'delta', text: 'B', stream_key: 2 }), pending[1])
  assert.deepEqual(pickStreamTarget(pending, 'ai-relay', { type: 'chunk', data: 'C', stream_key: 3 }), pending[2])
  // 基名在途（ai_stream 直调）同样可路由
  const mixed = [{ method: 'ai_stream', streamKey: 9, cbids: [9] }]
  assert.deepEqual(pickStreamTarget(mixed, 'ai-stream', { type: 'delta', stream_key: 9 }), mixed[0])
  // ai-stream 键 3 只在 ai_relay 请求上：事件流不同 = 不命中
  assert.equal(pickStreamTarget(pending, 'ai-stream', { type: 'delta', stream_key: 3 }), undefined)
  // 旧版 payload（无 stream_key）不可路由：丢弃而非 FIFO 兜底
  assert.equal(pickStreamTarget(pending, 'ai-stream', { type: 'delta', text: 'x' }), undefined)
  // 非流事件不路由
  assert.equal(pickStreamTarget(pending, 'vault-index-done', { id: 1 }), undefined)
})
