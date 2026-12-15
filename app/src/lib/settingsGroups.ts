/**
 * 设置目录（设计波 2026-12-03 双栏设置；打磨五波 2026-12-04 重组）：
 * 左列分组目录 + 右列内容。分组清单是纯数据：SettingsDialog 渲染目录与内容区，单测锁定完整性。
 * 重组口径：AI = 一个目录项内含 模型对接 / 研究搜索 / MCP / 技能（六项打磨 2026-12-06 起为顶栏页签）；
 * 「网页与链接」并入「文件与链接」；云同步组撤销，入口与说明并入「账号」；插件独立成项。
 * 「隐私」并入「关于」（T-116）→「数据与隐私」开关整体移除（2026-12-15 国内口径，T-124）：遥测静默默认开，崩溃上报=下次启动弹窗确认。
 * 「界面」组撤销（设置中心批 2026-12-09）：唯一的「默认组织模式」行删除——首装恒为日志流，
 * Ctrl+\ 切换知识库仍可持久化（settings.mode 字段保留，只是不再有设置行）。
 */
export const SETTINGS_GROUPS = [
  // T-129①（2026-12-15 负责人指定顺序）：账号、智能体、快捷键、文件与链接、外观、编辑器、插件、关于——纯数组重排，组 key 不变
  { key: 'account', label: '账号' },
  { key: 'ai', label: '智能体' },
  { key: 'shortcuts', label: '快捷键' },
  { key: 'files', label: '文件与链接' },
  { key: 'appearance', label: '外观' },
  { key: 'editor', label: '编辑器' },
  { key: 'plugins', label: '插件' },
  { key: 'about', label: '关于' },
] as const

export type GroupKey = (typeof SETTINGS_GROUPS)[number]['key']

/** AI 组的顶栏页签（六项打磨 2026-12-06）：四子节原样挂载，页签态不持久化（每次打开默认第一签） */
export const AI_TABS = [
  // T-129②：显示名「模型对接」→「智能体配置」；key 'models' 与深链契约不变（openSettings('ai','models')）
  { key: 'models', label: '智能体配置' },
  { key: 'research', label: '研究搜索' },
  { key: 'mcp', label: 'MCP' },
  { key: 'skills', label: '技能' },
] as const

export type AiTabKey = (typeof AI_TABS)[number]['key']
