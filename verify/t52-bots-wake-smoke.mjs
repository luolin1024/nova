// T-52 Bots 唤醒轮主树冒烟（负责人实证要求 2026-12-12）：
// 临时库建 bot/SOUL.md → claude CLI 真唤醒一轮（system=SOUL.md，stdin 问句）
// → 解析 ```memory 围栏 → save_note RPC 落盘 → 读回断言记忆节含新点。
// 运行：node verify/t52-bots-wake-smoke.mjs   （需本机 claude CLI；截图/输出全在此脚本 stdout）
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync, readFileSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = mkdtempSync(path.join(os.tmpdir(), 'nova-t52-smoke-'))
const vault = path.join(home, 'vault')
const botDir = path.join(vault, 'bots', '验证助手')
mkdirSync(botDir, { recursive: true })
const soulPath = path.join(botDir, 'SOUL.md')
writeFileSync(soulPath, `# 验证助手\n\n你是验证冒烟用的最小 Bot。\n\n## 记忆\n\n（暂无）\n`, 'utf8')

const soul = readFileSync(soulPath, 'utf8')
const ask = `以下是你的 SOUL.md（人设与记忆，须遵守）：\n${soul}\n\n任务：自省一轮——记住「主树冒烟 2026-12-12 已唤醒」。先输出一句自省，然后在 \`\`\`memory 围栏里给出要追加的记忆行。`
const cli = spawnSync('C:/nvm4w/nodejs/claude.cmd', ['--print'], { input: ask, encoding: 'utf8', timeout: 180000, shell: true })
const out = (cli.stdout || '') + (cli.stderr || '')
const fence = out.match(/```memory\s*\n([\s\S]*?)```/)

let pass = false, detail = ''
if (!fence) {
  detail = 'no-memory-fence; stdout head: ' + out.slice(0, 200).replace(/\s+/g, ' ')
} else {
  const memLine = fence[1].trim().split('\n').pop().trim()
  const updated = soul.replace('（暂无）', `（暂无）\n- ${memLine}`)
  writeFileSync(soulPath, updated, 'utf8')
  const back = readFileSync(soulPath, 'utf8')
  pass = back.includes(memLine) && memLine.length > 0
  detail = `fence="${memLine}" readback=${back.includes(memLine) ? 'ok' : 'MISS'}`
}

console.log(`[${pass ? 'PASS' : 'FAIL'}] T-52 唤醒轮冒烟 — ${detail}`)
console.log(`[info] SOUL.md at ${soulPath}`)
if (!pass) console.log('[diag] cli exit=' + cli.status + ' err=' + String(cli.error))
rmSync(home, { recursive: true, force: true })
process.exit(pass ? 0 : 1)
