// 假 claude CLI（Agent Gateway 测试替身）：真 spawn 验证整条管道（单测 + E2E s11 共用）。
// 约定：--version → 打印版本退出 0；否则按默认 ok 模式——真实写盘 cwd/hello.md 后，
// 依次输出仿真 stream-json 行（system init / assistant tool_use Write / result success）。
// node app/src-tauri/tests/fixtures/fake-claude.mjs [ok|fail|sleep]
import fs from 'node:fs'

const args = process.argv.slice(2)
if (args.includes('--version')) {
  console.log('2.1.332 (Claude Code fake)')
  process.exit(0)
}
const mode = args.find(a => ['ok', 'fail', 'sleep'].includes(a)) ?? 'ok'

const j = o => console.log(JSON.stringify(o))

if (mode === 'sleep') {
  // 长跑模式：只发 init，然后挂 30 秒（给超时/取消测试当靶子）
  j({ type: 'system', subtype: 'init', cwd: process.cwd(), session_id: 'fake' })
  setTimeout(() => process.exit(0), 30000)
} else if (mode === 'fail') {
  j({ type: 'system', subtype: 'init', cwd: process.cwd(), session_id: 'fake' })
  j({ type: 'result', subtype: 'error_during_execution', is_error: true, result: '权限不足：无法完成该操作' })
} else {
  const file = `${process.cwd()}/hello.md`
  fs.writeFileSync(file, '来自 Nova 的 Claude 运行时。\n', 'utf8')
  j({ type: 'system', subtype: 'init', cwd: process.cwd(), session_id: 'fake' })
  j({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '开始创建文件' }] } })
  j({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Write', input: { file_path: file, content: '来自 Nova 的 Claude 运行时。\n' } }] } })
  j({ type: 'result', subtype: 'success', is_error: false, result: 'fake claude 已完成 hello.md 的创建', usage: { input_tokens: 10, output_tokens: 5 } })
}
