/** 目录树目录行的展开箭头（打磨轮 2 ⑤）：标准语义——收起 = 向右（▸），展开 = 向下（▾）。 */

/** 基础图形是向下箭头（▾，展开态）；收起时整体 -90° 转向右（▸） */
export const DIR_CHEVRON_PATH = 'M4 6l4 4 4-4'

/** Tailwind 旋转类：收起 → -rotate-90（▾ 转 ▸），展开 → 不旋转（▾） */
export function dirArrowClass(collapsed: boolean): string {
  return collapsed ? '-rotate-90' : ''
}
