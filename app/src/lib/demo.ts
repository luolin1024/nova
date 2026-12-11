export interface DemoNote {
  path: string
  title: string
  mtime: number
  content: string
}

const day = 86400000
const now = Date.now()

/** 浏览器预览（无 Tauri 运行时）时的演示库，接口与 Rust 命令对齐 */
export const DEMO_NOTES: DemoNote[] = [
  {
    path: 'journal/2026-11-25.md',
    title: '2026-11-25',
    mtime: now,
    content: `# 2026-11-25\n\n- 09:30 开始把 Nova 从原型推进到真实工程\n- 10:00 [[技术选型]] 已锁定：Tauri + React + SQLite\n`,
  },
  {
    path: 'pages/缓慢阅读的实践.md',
    title: '缓慢阅读的实践',
    mtime: now - 3 * day,
    content: `# 缓慢阅读的实践\n\n阅读的速度不是勤奋的刻度，而是理解的呼吸。\n\n## 为什么慢下来\n\n快速阅读把书变成了信息流，[[卡片笔记写作法]] 里称之为「收集的幻觉」。\n\n> 一段话读三遍，好过十段话读一遍。\n\n## 我的做法\n\n1. 第一遍不划线，只记录页码\n2. 第二遍只读划线处，问「这句话解决了什么问题」\n3. 第三遍写成卡片，链接到已有笔记\n\n#阅读方法\n`,
  },
  {
    path: 'pages/卡片笔记写作法.md',
    title: '卡片笔记写作法',
    mtime: now - 5 * day,
    content: `# 卡片笔记写作法\n\n核心不是卡片数量，而是索引习惯：每张卡片都必须放进至少一条已有的脉络里。\n\n- 文献笔记要短，用自己的话\n- 永久卡片是「为发表而写」\n- 链接优先于分类\n\n#阅读方法\n`,
  },
]

const store = new Map<string, string>(DEMO_NOTES.map(n => [n.path, n.content]))

export const demo = {
  root: '演示库（浏览器预览）',
  list(): DemoNote[] {
    return DEMO_NOTES.map(n => ({
      ...n,
      content: store.get(n.path) ?? n.content,
    })).sort((a, b) => b.mtime - a.mtime)
  },
  read(path: string): string {
    return store.get(path) ?? ''
  },
  save(path: string, content: string): void {
    store.set(path, content)
  },
  /** 新建演示笔记（内存态） */
  create(path: string, content: string): DemoNote {
    const note: DemoNote = {
      path,
      title: path.split('/').pop()?.replace(/\.md$/, '') ?? path,
      mtime: Date.now(),
      content,
    }
    DEMO_NOTES.push(note)
    store.set(path, content)
    return note
  },
  /** 重命名 / 移动（内存态）：清单与正文一起挪 */
  rename(path: string, next: string): void {
    const i = DEMO_NOTES.findIndex(n => n.path === path)
    if (i < 0) return
    DEMO_NOTES[i] = { ...DEMO_NOTES[i], path: next, title: next.split('/').pop()?.replace(/\.md$/, '') ?? next }
    const content = store.get(path)
    if (content !== undefined) {
      store.delete(path)
      store.set(next, content)
    }
  },
  /** 删除演示笔记（内存态） */
  trash(path: string): void {
    const i = DEMO_NOTES.findIndex(n => n.path === path)
    if (i >= 0) DEMO_NOTES.splice(i, 1)
    store.delete(path)
  },
}
