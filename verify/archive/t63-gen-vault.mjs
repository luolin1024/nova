// T-63 冒烟库生成器：~1200 篇笔记、6 个目录、行内标签、双链、mtime 摊在最近 120 天
// 用法：node verify/run-t63/gen-vault.mjs <目标目录>
import fs from 'node:fs'
import path from 'node:path'

const root = process.argv[2]
if (!root) throw new Error('用法: node gen-vault.mjs <目录>')
fs.rmSync(root, { recursive: true, force: true })

const DIRS = ['projects', 'journal', 'reading', 'research', 'people', 'archive']
const TAGS = ['项目', '阅读方法', '卡片笔记', '会议', '灵感', '复盘', 'AI', '写作']
const now = Date.now()
const DAY = 86_400_000
const N = 1200
let i = 0
for (const dir of DIRS) {
  fs.mkdirSync(path.join(root, dir), { recursive: true })
  const per = Math.ceil(N / DIRS.length)
  for (let j = 0; j < per; j++, i++) {
    const tag = TAGS[i % TAGS.length]
    const linkTo = DIRS[(i * 7 + 3) % DIRS.length] + '/' + ((i * 13 + 5) % (N / DIRS.length)) + '.md'
    const body = [
      `# ${dir} 笔记 ${j}`,
      '',
      `#${tag} 主题笔记，标签在行首保证被索引。`,
      '',
      `相关：[[${linkTo.replace(/\.md$/, '')}]]`,
      j % 3 === 0 ? `另见：[[${DIRS[(i + 2) % DIRS.length]}/${(i * 5 + 1) % (N / DIRS.length)}]]` : '',
      '',
      '正文段落，包含一些文字用于标题与列表视图展示。',
    ].join('\n')
    const p = path.join(root, dir, `${j}.md`)
    fs.writeFileSync(p, body)
    // mtime 摊在最近 120 天：让时间轴亮度梯度与生长滑杆有真实形态
    const t = new Date(now - Math.floor((i * 120 * DAY) / N) - Math.floor(Math.random() * DAY))
    fs.utimesSync(p, t, t)
  }
}
console.log(`vault ready: ${root} (${i} notes)`)
