/**
 * 懒加载目录树的纯逻辑（FileTree 用；node --test 直测）。
 * 数据面 = 树游标（sidecar get_tree {root, dir}，协议铁律无全量端点）：
 * 一次一层，展开目录时再拉 children；本模块只做已载层的组装与摊平，不发请求。
 */

import type { TreeNode } from './backend'

/** 已拉取的目录层：'loading' = 在途；缺键 = 未拉（目录折叠着，还没展开过） */
export type LazyKids = Record<string, TreeNode[] | 'loading'>

/** 可见行（摊平结果）：count = 目录已载子层的文件数（未载层计 0，展开后即真值） */
export interface TreeRow {
  node: TreeNode
  depth: number
  count: number
}

const isSubtree = (path: string, root: string) => path === root || path.startsWith(`${root}/`)

export function countKind(nodes: TreeNode[], kind: TreeNode['kind']): number {
  return nodes.reduce((n, x) => n + (x.kind === kind ? 1 : 0) + countKind(x.children ?? [], kind), 0)
}

/** 已载层组装成展示树：'loading'/未拉层的目录不带 children；sortByName = 列1 纯名称混排 */
export function attachKids(roots: TreeNode[], kids: LazyKids, sortByName = false): TreeNode[] {
  const walk = (nodes: TreeNode[]): TreeNode[] => {
    const list = sortByName ? [...nodes].sort((a, b) => a.name.localeCompare(b.name)) : nodes
    return list.map(n => {
      const loaded = n.kind === 'dir' ? kids[n.path] : undefined
      return Array.isArray(loaded) ? { ...n, children: walk(loaded) } : n
    })
  }
  return walk(roots)
}

/** 把展示树摊平成可见行：未展开（open 无键）的目录不下钻 */
export function flatten(nodes: TreeNode[], open: ReadonlySet<string>, depth = 0, out: TreeRow[] = []): TreeRow[] {
  for (const node of nodes) {
    const children = node.children ?? []
    out.push({ node, depth, count: node.kind === 'dir' ? countKind(children, 'file') : 0 })
    if (node.kind === 'dir' && open.has(node.path)) flatten(children, open, depth + 1, out)
  }
  return out
}

/** 路径的祖先目录链（不含库根与自身）：'a/b/c.md' → ['a', 'a/b']；定位功能展开沿线用 */
export function ancestorDirs(path: string): string[] {
  const parts = path.split('/')
  const dirs: string[] = []
  for (let i = 1; i < parts.length; i++) dirs.push(parts.slice(0, i).join('/'))
  return dirs
}

/** 「移动到…」的目录清单（A1）：已载树里的全部目录，排除被移动对象自己与它的子目录 */
export function moveTargets(tree: TreeNode[], movingPath: string): TreeNode[] {
  const out: TreeNode[] = []
  const walk = (nodes: TreeNode[]) => {
    for (const n of nodes) {
      if (n.kind !== 'dir') continue
      if (!isSubtree(n.path, movingPath)) out.push(n)
      walk(n.children ?? [])
    }
  }
  walk(tree)
  return out
}

/**
 * 全库目录清单（移动对话框数据面）：从已载层出发逐层翻目录游标直到穷尽。
 * 铁律合规 = 客户端翻层（每层一次 get_tree），不是一次全量响应；
 * 被移动子树整支排除（不能移进自己）。返回按 path 排序的扁平清单（父目录紧邻其子目录）。
 */
export async function collectDirs(
  load: (dir: string) => Promise<TreeNode[]>,
  seedDirs: TreeNode[],
  movingPath: string,
): Promise<TreeNode[]> {
  const all = new Map<string, TreeNode>()
  let frontier = seedDirs.filter(n => n.kind === 'dir' && !isSubtree(n.path, movingPath))
  for (const n of frontier) all.set(n.path, n)
  while (frontier.length) {
    const layers = await Promise.all(frontier.map(n => load(n.path)))
    frontier = layers.flat().filter(n => n.kind === 'dir' && !all.has(n.path) && !isSubtree(n.path, movingPath))
    for (const n of frontier) all.set(n.path, n)
  }
  return [...all.values()].sort((a, b) => a.path.localeCompare(b.path))
}
