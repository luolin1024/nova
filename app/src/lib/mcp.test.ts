// 运行：node --test src/lib/mcp.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  STATE_LABEL,
  argsToText,
  emptyServer,
  envToText,
  grantLabel,
  parseArgLines,
  parseEnvLines,
  stateBadgeClass,
  stateLabel,
  summarizeArgs,
  urlError,
} from './mcp.ts'

test('状态机映射（14 号 §4 六态）：全路径有中文文案与配色', () => {
  for (const [state, label] of Object.entries(STATE_LABEL)) {
    assert.equal(stateLabel(state), label)
    assert.equal(stateBadgeClass(state), stateBadgeClass(state))
  }
  assert.equal(stateLabel('stopped'), '未连接')
  assert.equal(stateLabel('ready'), '已连接')
  assert.equal(stateLabel('degraded'), '不稳定', '连续失败降级有提示')
  assert.equal(stateLabel('failed'), '失败')
  assert.equal(stateBadgeClass('ready'), 'text-accent-ink')
  assert.equal(stateBadgeClass('degraded'), 'text-warning')
  assert.equal(stateBadgeClass('failed'), 'text-danger')
  assert.equal(stateBadgeClass('starting'), 'text-faint')
  assert.equal(stateLabel('未知态'), '未知态', '未知状态原样展示不猜')
})

test('地址校验与 Rust 同规则：https 任意，http 仅回环', () => {
  for (const good of ['https://mcp.example.com', 'http://localhost:8321', 'http://127.0.0.1:9000/mcp', 'http://[::1]:8080', 'http://127.8.8.8']) {
    assert.equal(urlError(good), null, good)
  }
  for (const bad of ['', 'ftp://x', 'http://mcp.example.com', 'http://localhost.example.com:1', 'mcp.example.com']) {
    assert.notEqual(urlError(bad), null, bad)
  }
  assert.match(urlError('http://10.0.0.1')!, /回环/)
})

test('env 编辑框：KEY=VALUE 逐行往返，坏行忽略', () => {
  assert.deepEqual(parseEnvLines('MCP_TOKEN=secret\n\nBADLINE\nEMPTY=\n  A_B = c '), { MCP_TOKEN: 'secret', A_B: 'c' })
  assert.equal(envToText({ A: '1', B: '2' }), 'A=1\nB=2')
  assert.deepEqual(parseEnvLines(''), {})
})

test('args 编辑框：空白拆分，引号包段', () => {
  assert.deepEqual(parseArgLines('-y  @modelcontextprotocol/server-everything'), ['-y', '@modelcontextprotocol/server-everything'])
  assert.deepEqual(parseArgLines('--name "My Server" --flag'), ['--name', 'My Server', '--flag'])
  assert.deepEqual(parseArgLines("a 'b c' d"), ['a', 'b c', 'd'])
  assert.equal(argsToText(['--name', 'My Server']), '--name "My Server"')
  assert.equal(argsToText([]), '')
})

test('授权三态文案与默认拒绝', () => {
  assert.equal(grantLabel(''), '未授权', '缺失 = 默认拒绝')
  assert.equal(grantLabel('read'), '允许（读）')
  assert.equal(grantLabel('write'), '允许（写·每次确认）')
  assert.equal(grantLabel('deny'), '拒绝')
  assert.deepEqual(emptyServer().allowed_tools, {}, '新 Server 不预授权')
})

test('确认弹窗参数摘要：JSON 截断到 600 字符', () => {
  assert.equal(summarizeArgs({ text: 'hi' }), '{\n  "text": "hi"\n}')
  const big = { blob: '字'.repeat(2000) }
  const summary = summarizeArgs(big)
  assert.ok(summary.length < 700, `截断后 ${summary.length}`)
  assert.match(summary, /已截断/)
  assert.equal(summarizeArgs(undefined), 'undefined')
})
