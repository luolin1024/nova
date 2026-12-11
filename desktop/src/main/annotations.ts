/**
 * 划线锚点存储（REBUILD-PLAN v2 阶段 2，R2Q2 裁定）：一页一文件 `.nova/web-annotations/<url-hash>.json`，
 * Electron main 的 Node fs 直写（零 Rust 改动）。
 * · 结构：{url, title, annotations[]{id, selectors, quote, color, createdAt, note?}}
 * · 损坏/缺失回落为空文档（重建不拖垮页面），下次写回即重建；
 * · 并发口径：单用户桌面，读-改-写整文档，最后写胜。
 * ponytail: 无 live reflow 追踪与多窗口同页合并——重开还原覆盖验收面；同页双窗并发写丢失可接受。
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/** W3C Web Annotation selector（本产品子集：TextPosition + TextQuote 双保险） */
export interface AnnoSelector {
  type: 'TextPositionSelector' | 'TextQuoteSelector'
  start?: number
  end?: number
  exact?: string
  prefix?: string
  suffix?: string
}

export interface WebAnnotation {
  id: string
  selectors: AnnoSelector[]
  quote: string
  color: string
  createdAt: string
  note?: string
}

export interface AnnoDoc {
  url: string
  title: string
  annotations: WebAnnotation[]
}

/** 存储键归一：去 hash 片段（页内锚点不影响正文定位），其余原样 */
export function normalizeUrl(url: string): string {
  try {
    const u = new URL(url)
    u.hash = ''
    return u.toString()
  } catch {
    return url
  }
}

export function urlKey(url: string): string {
  return createHash('sha256').update(normalizeUrl(url)).digest('hex').slice(0, 16)
}

export function annoDir(root: string): string {
  return path.join(root, '.nova', 'web-annotations')
}

export function annoFile(root: string, url: string): string {
  return path.join(annoDir(root), `${urlKey(url)}.json`)
}

/** 读文档：缺失/损坏 → 空文档回落（url/title 以当前导航补齐），绝不抛 */
export function loadDoc(root: string, url: string, title = ''): AnnoDoc {
  try {
    const parsed = JSON.parse(readFileSync(annoFile(root, url), 'utf8')) as Partial<AnnoDoc>
    return {
      url: typeof parsed.url === 'string' ? parsed.url : url,
      title: typeof parsed.title === 'string' ? parsed.title : title,
      annotations: Array.isArray(parsed.annotations) ? parsed.annotations.filter(isAnnotation) : [],
    }
  } catch {
    return { url, title, annotations: [] }
  }
}

/** 写文档：temp + rename 原子落盘，避免半截文件被读坏 */
export function saveDoc(root: string, doc: AnnoDoc): void {
  mkdirSync(annoDir(root), { recursive: true })
  const file = annoFile(root, doc.url)
  const tmp = `${file}.tmp`
  writeFileSync(tmp, JSON.stringify(doc, null, 2))
  renameSync(tmp, file)
}

export function addAnnotation(doc: AnnoDoc, anno: WebAnnotation): void {
  doc.annotations = doc.annotations.filter(a => a.id !== anno.id)
  doc.annotations.push(anno)
}

export function removeAnnotation(doc: AnnoDoc, id: string): boolean {
  const before = doc.annotations.length
  doc.annotations = doc.annotations.filter(a => a.id !== id)
  return doc.annotations.length < before
}

export function setNote(doc: AnnoDoc, id: string, note: string): boolean {
  const a = doc.annotations.find(x => x.id === id)
  if (!a) return false
  if (note) a.note = note
  else delete a.note
  return true
}

/** 页内注入产出的注解形状校验（隔离世界产出仍做上限防御，超限条目落盘时剔除） */
export function isAnnotation(v: unknown): v is WebAnnotation {
  if (!v || typeof v !== 'object') return false
  const a = v as Partial<WebAnnotation>
  return (
    typeof a.id === 'string' &&
    a.id.length > 0 &&
    a.id.length <= 64 &&
    typeof a.quote === 'string' &&
    a.quote.length <= 65536 &&
    typeof a.color === 'string' &&
    typeof a.createdAt === 'string' &&
    Array.isArray(a.selectors) &&
    a.selectors.length > 0 &&
    a.selectors.length <= 16
  )
}
