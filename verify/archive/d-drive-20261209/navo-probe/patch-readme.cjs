// README 定位与状态刷新（2026-12-06）
const fs = require('fs')
let t = fs.readFileSync('D:/Projects/2070/navo/README.md', 'utf8')

t = t.replace(
  'AI 原生、本地优先、Markdown 驱动、以双链与知识图谱为核心的个人知识库桌面应用。',
  '**AI Personal Work OS**——本地优先的个人知识与工作操作系统：Markdown 知识库（双链/图谱/混合检索）+ 项目任务管理 + AI Agent 执行与编排（Pi 内嵌 / Claude Code CLI 适配）+ 经验记忆飞轮，全部落在你自己的文件夹里。'
)

const s1 = '## 当前状态（2026-12-02）'
const s2 = '完整功能进度见'
const a = t.indexOf(s1)
const b = t.indexOf(s2)
if (a < 0 || b < 0) { console.log('ANCHOR MISSING', a, b); process.exit(1) }
const status = `## 当前状态（2026-12-06）

- **知识库**：编辑/双链/图谱/全文+语义混合搜索/版本/标签/回收站/非 md 文件预览（图片/pdf/txt/docx/xlsx 惰性加载）——5 万篇实测打开<1s、FTS 50ms。
- **AI**：OpenAI 兼容与 Anthropic 双协议（BYOK/本地模型）、Pi Agent 工具环（search_notes/MCP 工具/技能 \`/\` 唤起）、Research 研究全流程（搜索链降级/交叉验证/Diff 落盘）、划线写作、经验记忆飞轮（Orchestrator：任务→Context→Plan 确认→执行→成果→反馈→经验沉淀召回）。
- **Projects/Tasks**：原生核心——项目/任务/依赖/活动时间线/文档关联，列表/看板/日历视图，AI 拆解助手。
- **平台**：账号+官方云同步（免费）/分享链接/插件 v0（iframe 沙箱）/WebDAV 插件；**nova-mcp**（Nova 作为 MCP Server，Claude Code 等外部 AI 直读知识库）。
- **交付**：Windows NSIS 安装包（未签名可发布）；测试金字塔全绿（node 369+ / cargo 336+ / Playwright E2E 10 场景 / CDP 六套件）。
- `
t = t.slice(0, a) + status + t.slice(b)
fs.writeFileSync('D:/Projects/2070/navo/README.md', t)
console.log('README patched')
