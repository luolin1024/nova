import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { DOMParser, parseHTML } from 'linkedom'

/**
 * T-111 工作流脚本沙箱 worker（Electron utilityProcess 子进程）：
 * · 只暴露 fetch（域名白名单，默认全禁，重定向逐跳校验）/ readArticle（vendor readability+turndown
 *   抓网页正文转 Markdown）/ 超时 / 内存帽（--max-old-space-size=256 由 main 注入）。
 * · 无 require / process / Node API：用户脚本跑在 vm 新语境里（async 函数体，return 值即输出）。
 * · 每次执行 = fork 一个新 worker 进程（main 侧），60s 超时由 main 杀进程；本文件只管跑完回传。
 */

// __dirname（CJS 打包）/ import.meta.url（node --test 直跑）两种语境都成立：路径从本文件定位
const HERE = path.dirname(fileURLToPath(import.meta.url))
const VENDOR_DIR = path.join(HERE, 'vendor')
const READABILITY_SRC = existsSync(path.join(VENDOR_DIR, '@mozilla/readability/Readability.js'))
  ? path.join(VENDOR_DIR, '@mozilla/readability/Readability.js')
  : path.join(HERE, '../../node_modules/@mozilla/readability/Readability.js')
const TURNDOWN_SRC = existsSync(path.join(VENDOR_DIR, 'turndown/dist/turndown.js'))
  ? path.join(VENDOR_DIR, 'turndown/dist/turndown.js')
  : path.join(HERE, '../../node_modules/turndown/dist/turndown.js')

/** URL → 主机名（小写、不含端口——白名单是域名口径）；协议必须 http(s)，非法/其他协议 = null */
export function hostOf(raw: string): string | null {
  try {
    const u = new URL(raw)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    return u.hostname.toLowerCase()
  } catch {
    return null
  }
}

/** 域名白名单命中（与 Rust valid_domain_entry 同口径）：`example.com` 精确 / `*.example.com` 子域通配 */
export function domainAllowed(host: string, domains: readonly string[]): boolean {
  const h = host.toLowerCase()
  return domains.some(d => {
    const e = d.trim().toLowerCase()
    if (e.startsWith('*.')) return h.endsWith(e.slice(1))
    return h === e
  })
}

/** 读取 vendor 包（与 browser.ts 的 vendor 契约同一布局；dev 回落 node_modules）。
 * 两种包装都成立：Readability = CJS（module.exports 赋值）；turndown dist = 裸 IIFE
 * （`var TurndownService = (…)`，没有 module 出口——eval 后按变量名取回构造器） */
function loadCjs(src: string, exportName?: string): unknown {
  const code = readFileSync(src, 'utf8')
  const module = { exports: {} as Record<string, unknown> }
  // eslint-disable-next-line no-new-func -- vendor 包只在受信 vendor 目录里，与 browser.ts 注入同一份文件
  new Function('module', 'exports', code)(module, module.exports)
  // CJS 成功形态 = 构造器函数（Readability）或带键的对象；裸 IIFE 无 module 出口 → 按变量名取回
  if (typeof module.exports === 'function' || Object.keys(module.exports).length > 0) return module.exports
  return new Function(`${code}\n;return ${exportName ?? 'exports'};`)()
}

/** 白名单 fetch：手动跟随重定向并逐跳校验主机（redirect:'auto' 会绕过白名单，必须手动） */
async function gatedFetch(url: string, init: Record<string, unknown> | undefined, domains: readonly string[]): Promise<Response> {
  let target = String(url)
  for (let hop = 0; hop < 5; hop++) {
    const host = hostOf(target)
    if (!host || !domainAllowed(host, domains)) throw new Error(`fetch 域名不在白名单：${host ?? String(url)}`)
    const res = await fetch(target, { ...(init ?? {}), redirect: 'manual' })
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location')
      if (loc) {
        target = new URL(loc, target).toString()
        continue
      }
    }
    return res
  }
  throw new Error('重定向次数超限')
}

/** HTML → readability 正文 → turndown Markdown（结构化条目；导出仅测试回归：linkedom 0.18 的
 *  parseHTML 返回 window 形态、turndown dist 无 module 出口——坑都在这层修，勿再拆散） */
export function parseArticle(html: string): Record<string, unknown> {
  // Readability 构造器要求 document 形态（nodeType 9 + documentElement）：用 linkedom 的 DOMParser；
  // linkedom 的 HTMLDocument 类型面与标准 Document 不交，运行时兼容（W3 实测过）——此处断言收口
  const doc = new DOMParser().parseFromString(html, 'text/html') as unknown as Document
  const globals = globalThis as Record<string, unknown>
  // turndown 载入时取 `window` 为 root 探测原生 DOMParser（缺了就回落
  // document.implementation.createHTMLDocument——linkedom 没有这一面，会炸 doc.open）：
  // window = linkedom parseHTML 的 window 形态（自带 document 与 DOMParser），三样一并兜上
  const win = parseHTML(html) as unknown as Record<string, unknown>
  globals.window = win
  globals.document = doc
  globals.DOMParser = DOMParser
  const Readability = loadCjs(READABILITY_SRC) as { new (doc: Document): { parse(): { title?: string; byline?: string; content?: string; excerpt?: string } | null } }
  const TurndownService = loadCjs(TURNDOWN_SRC, 'TurndownService') as { new (): { turndown(input: string): string } }
  const article = new Readability(doc).parse()
  const markdown = article?.content ? new TurndownService().turndown(article.content) : ''
  return { title: article?.title ?? '', markdown, excerpt: article?.excerpt ?? '', byline: article?.byline ?? '' }
}

/** 抓网页 → readability 正文 → turndown Markdown（结构化条目） */
async function readArticle(url: string, domains: readonly string[]): Promise<Record<string, unknown>> {
  const res = await gatedFetch(url, {}, domains)
  const html = await res.text()
  return { url: res.url || String(url), ...parseArticle(html) }
}

/** 用户脚本回传值归一：跨语境对象过 structured clone 可能失败，统一过一轮 JSON */
function normalize(value: unknown): unknown {
  if (value === undefined) return null
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    return String(value)
  }
}

async function runScript(id: string, script: string, domains: string[]): Promise<void> {
  const sandbox: Record<string, unknown> = {
    fetch: (url: string, init?: Record<string, unknown>) => gatedFetch(url, init, domains),
    readArticle: (url: string) => readArticle(url, domains),
  }
  const context = vm.createContext(sandbox)
  const value = await vm.runInContext(`(async () => {\n${script}\n})()`, context, { timeout: 30_000 })
  process.parentPort?.postMessage({ id, ok: true, output: normalize(value) })
}

// 每次请求跑完/失败都回一条 message；main 侧超时直接杀进程，无需本进程自了断
process.parentPort?.on('message', (e: Electron.MessageEvent) => {
  const { id, script, domains } = (e.data ?? {}) as { id?: string; script?: string; domains?: string[] }
  if (typeof id !== 'string' || typeof script !== 'string' || script.length > 200_000) {
    process.parentPort?.postMessage({ id: String(id ?? ''), ok: false, output: null, error: '脚本请求无效' })
    return
  }
  void runScript(id, script, Array.isArray(domains) ? domains.map(String) : [])
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err)
      process.parentPort?.postMessage({ id, ok: false, output: null, error: message })
    })
})
