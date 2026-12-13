/**
 * 平台探测（shared）：navigator.platform 惯例（shortcuts.ts 原 isMac 提取共享）。
 * WindowChrome（macOS 原生红绿灯 vs Windows 自绘三键）、App 顶条避让等按此分支。
 */
export const isMac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform)
