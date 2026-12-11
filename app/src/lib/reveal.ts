/**
 * 「在资源管理器中显示」（打磨 4 A1）的路径拼装：库根 + 库内相对路径 → 绝对路径。
 * rel 只能来自目录树/清单（后端扫描产物），但这里仍按信任边界校验：`..` 段、盘符、
 * 绝对路径一律拒绝（返回 null），防止 reveal 越出库根。
 */

export function revealTarget(root: string, rel: string): string | null {
  if (!root || !rel) return null
  // 双分隔符归一后再校验（复核打回②）：只按 '/' 切会让 `a\..\..\b` 整段溜过 '.'/'..' 检查
  const parts = rel.split(/[\\/]/)
  if (parts.some(p => p === '' || p === '.' || p === '..')) return null
  if (/^[a-zA-Z]:/.test(rel) || rel.startsWith('/') || rel.startsWith('\\')) return null
  const sep = root.includes('\\') ? '\\' : '/'
  return `${root.replace(/[\\/]+$/, '')}${sep}${parts.join(sep)}`
}
