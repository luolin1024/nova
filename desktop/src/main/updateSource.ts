/**
 * 更新源（2026-12-11）：settings.json 的 update_source（github 默认 / gitee 国内镜像）→
 * electron-updater generic feed 的目录 URL。两源契约 = 安装包与 latest.yml 同 tag 目录上传
 * （release 流程保证同名），tag 经各自 releases/latest API 现解析。纯函数无 Electron 依赖
 * （updateSource.test.ts 直测，protocol.ts 同款切分）。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'

export type UpdateSource = 'github' | 'gitee'

/** 更新源 → latest release 查询与下载目录（latest.yml 与安装包同 tag 目录）。
 *  redirect：API 不可达时的兜底解析页——github 的 releases/latest 302 到 /releases/tag/<tag>
 *  （下载域未被企业出口拦时的实测可用路径）；gitee 的 latest 页不 302（平铺页），无兜底 */
const SOURCES: Record<UpdateSource, { api: string; base: string; redirect?: string }> = {
  github: {
    api: 'https://api.github.com/repos/luolin1024/nova/releases/latest',
    base: 'https://github.com/luolin1024/nova/releases/download/',
    redirect: 'https://github.com/luolin1024/nova/releases/latest',
  },
  gitee: {
    api: 'https://gitee.com/api/v5/repos/mumuzero/nova/releases/latest',
    base: 'https://gitee.com/mumuzero/nova/releases/download/',
  },
}

/** 未知/缺省值回落 github（Rust sanitize 的 serde default 同口径） */
export function normalizeSource(v: unknown): UpdateSource {
  return v === 'gitee' ? 'gitee' : 'github'
}

/** feed 目录 URL：tag 段收尾斜杠（generic provider 取 `${url}latest.yml`，安装包相对同目录解析） */
export function feedUrlFor(source: UpdateSource, tag: string): string {
  return `${SOURCES[source].base}${tag}/`
}

/** latest release 的 tag：API 优先（{tag_name}），失败/不可达回落 redirect 页 302 终点解析
 *  （/tag/<tag>）；两路皆败 null → 调用方按已是最新静默 */
export async function latestTag(source: UpdateSource): Promise<string | null> {
  const s = SOURCES[source]
  try {
    const res = await fetch(s.api)
    if (res.ok) {
      const tag = (await res.json() as { tag_name?: unknown }).tag_name
      if (typeof tag === 'string' && tag !== '') return tag
    }
  } catch { /* 落到 redirect 兜底 */ }
  if (!s.redirect) return null
  try {
    const res = await fetch(s.redirect, { redirect: 'follow' })
    return /\/tag\/(v[\w.-]+)/.exec(res.url)?.[1] ?? null
  } catch {
    return null
  }
}

/** settings.json 的 update_source（缺文件/坏 JSON/缺字段 = 默认 github；与 Rust config_dir 同目录语义） */
export function readSourceFrom(dir: string): UpdateSource {
  try {
    return normalizeSource(JSON.parse(readFileSync(path.join(dir, 'settings.json'), 'utf8')).update_source)
  } catch {
    return 'github'
  }
}

/** 自动更新两档开关（T-169）：check = 每日检查/开机补跑，install = 自动下载+退出静默安装。
 * 缺字段 = 默认开（遥测同口径）；坏 JSON/缺文件 = 全开。每次检查触发现读，开关改动即时生效 */
export function readUpdateFlags(dir: string): { check: boolean; install: boolean } {
  try {
    const s = JSON.parse(readFileSync(path.join(dir, 'settings.json'), 'utf8')) as { auto_update?: unknown; auto_update_install?: unknown }
    return { check: s.auto_update !== false, install: s.auto_update_install !== false }
  } catch {
    return { check: true, install: true }
  }
}
