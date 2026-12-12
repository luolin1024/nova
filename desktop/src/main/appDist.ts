import path from 'node:path'

/**
 * nova:// 请求 → app/dist 内的绝对文件路径；越界返回 null（调用方回 403）。
 * 纯函数无 Electron 依赖（appDist.test.ts 直测）。
 *
 * 信任边界（终验非阻断 CR，T-38）：renderer 传入的 URL 先 decode 再归一，「墙内」以
 * `appDist + path.sep` 前缀接界为准——`appDist-evil/` 这类同前缀目录名不算；URL 解析器
 * 折叠不掉的编码穿越（`..%2F`）在 decode 后由 normalize + 前缀判定挡下。
 */
export function resolveDistFile(appDist: string, requestUrl: string): string | null {
  let rel: string
  try {
    rel = decodeURIComponent(new URL(requestUrl).pathname).replace(/^\/+/, '')
  } catch {
    return null
  }
  const target = rel === '' || rel.endsWith('/') ? path.join(rel, 'index.html') : rel
  const file = path.normalize(path.join(appDist, target))
  return file.startsWith(appDist + path.sep) ? file : null
}
