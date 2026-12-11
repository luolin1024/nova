/**
 * 文件列表右键菜单（FileTree 用）的纯逻辑：菜单项按对象类型生成、跟随鼠标的视口内定位。
 */

export type FileMenuAction =
  /** 文件 */
  | 'open'
  | 'rename'
  | 'trash'
  | 'copylink'
  | 'cite'
  | 'move'
  | 'favorite'
  | 'unfavorite'
  | 'reveal'
  | 'versions'
  | 'share'
  /** 文件夹（rename/trash/cite 与文件共用动作，语义不同） */
  | 'createDoc'
  | 'createDir'

export interface FileMenuItem {
  action: FileMenuAction
  label: string
}

/** 菜单生成的情境参数：favorited = 该文件已在收藏区；shareable = 可走分享（登录态，账本细节在面板内软提示） */
export interface MenuContext {
  favorited: boolean
  shareable?: boolean
}

/**
 * 菜单项按对象类型生成（打磨 4 A1 扩展：移动到… / 收藏 / 在资源管理器中显示 / 打开历史版本）。
 * 收藏与历史版本只对文件（收藏区点击即打开、版本按文档记）；分享只对文件且登录态可见（T-84 回归；未同步的软提示在面板内）。
 */
export function menuItemsFor(kind: 'file' | 'dir', ctx: MenuContext): FileMenuItem[] {
  return kind === 'file'
    ? [
        { action: 'open', label: '打开' },
        { action: 'rename', label: '重命名' },
        { action: 'move', label: '移动到…' },
        { action: 'trash', label: '删除' },
        { action: 'copylink', label: '复制双链' },
        { action: ctx.favorited ? 'unfavorite' : 'favorite', label: ctx.favorited ? '取消收藏' : '收藏' },
        { action: 'versions', label: '打开历史版本' },
        { action: 'reveal', label: '在资源管理器中显示' },
        { action: 'cite', label: '加入 AI 对话引用' },
        ...(ctx.shareable ? [{ action: 'share' as const, label: '分享…' }] : []),
      ]
    : [
        { action: 'createDoc', label: '新建文档' },
        { action: 'createDir', label: '新建子文件夹' },
        { action: 'rename', label: '重命名' },
        { action: 'move', label: '移动到…' },
        { action: 'trash', label: '删除' },
        { action: 'reveal', label: '在资源管理器中显示' },
        { action: 'cite', label: '加入 AI 对话引用' },
      ]
}

/**
 * 右键菜单定位：跟随鼠标，但要夹回视口内（给菜单预留 w×h），贴边时不偏出屏幕。
 * 纯函数：视口尺寸由调用方传（node 测试可测）。
 */
export function clampMenuPos(x: number, y: number, vw: number, vh: number, w = 190, h = 320): { x: number; y: number } {
  return { x: Math.max(4, Math.min(x, vw - w - 4)), y: Math.max(4, Math.min(y, vh - h - 4)) }
}
