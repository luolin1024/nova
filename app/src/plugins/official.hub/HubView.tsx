import { useCallback, useEffect, useRef, useState } from 'react'
import { backend, hubFetch } from '../../lib/backend'
import {
  dedupe,
  fileNameFor,
  githubEndpoints,
  knownHashes,
  noteBody,
  parseFeed,
  parseGithubIssues,
  parseGithubReleases,
  parseSources,
  sourceDir,
  type HubItem,
  type HubSource,
} from '../../lib/hub'
import { toast } from '../../lib/store'

/**
 * 信息中心视图（T-27）：RSS / GitHub 源的配置（源 / 频率 / 目标目录）+「立即拉取」+ 定时拉取。
 * 去重 = 条目哈希（guid/link，纯函数 hub.ts）即入库文件名前缀——查目录清单即知已见，
 * 无额外状态文件，Markdown 是唯一事实源。定时挂内部 interval（Automation 定时触发第二批
 * 是 T-28；接上后此 interval 可退役）。
 */

const PLUGIN_ID = 'official.hub'
/** 一源取数（壳命令 hub_fetch）+ JSON 解析守卫（RSS 返回 XML 原文，json 保持 null） */
async function fetchParsed(url: string): Promise<{ status: number; body: string; json: unknown }> {
  const res = await hubFetch(url)
  let json: unknown = null
  try {
    json = JSON.parse(res.body)
  } catch {
    // 非 JSON（RSS XML）保持 null
  }
  return { status: res.status, body: res.body, json }
}

/** 一源的取数与解析（网络在壳命令，解析全是 hub.ts 纯函数） */
async function fetchItems(source: HubSource): Promise<HubItem[]> {
  if (source.kind === 'rss') {
    const r = await fetchParsed(source.url)
    if (r.status !== 200) throw new Error(`HTTP ${r.status}`)
    return parseFeed(r.body)
  }
  const eps = githubEndpoints(source.url)
  if (!eps) throw new Error('仓库格式应为 owner/repo')
  const [rel, iss] = await Promise.all([fetchParsed(eps.releases), fetchParsed(eps.issues)])
  return [
    ...(rel.status === 200 ? parseGithubReleases(rel.json) : []),
    ...(iss.status === 200 ? parseGithubIssues(iss.json) : []),
  ]
}

/** 拉一源：目录清单取已见哈希 → 去重 → 逐条新建落盘；返回新增条数 */
async function pullOne(root: string, source: HubSource): Promise<number> {
  const dir = sourceDir(source)
  const tree = await backend.getTree(root, dir).catch(() => [])
  const known = knownHashes(tree.filter(n => n.kind === 'file').map(n => n.name))
  const items = await fetchItems(source)
  const fresh = dedupe(items, known)
  for (const item of fresh) {
    await backend.saveNote(root, `${dir}/${fileNameFor(item)}`, noteBody(source, item), '')
  }
  return fresh.length
}

const errText = (e: unknown): string => String(e instanceof Error ? e.message : e).replace(/^Error: /, '')

export function HubView({ root }: { root: string }) {
  const [sources, setSources] = useState<HubSource[] | null>(null)
  const [pulling, setPulling] = useState(false)
  const [summary, setSummary] = useState('')
  const [draft, setDraft] = useState<{ kind: HubSource['kind']; url: string; folder: string; minutes: number }>({
    kind: 'rss',
    url: '',
    folder: '收集箱',
    minutes: 30,
  })

  useEffect(() => {
    void backend.pluginStorageGet(PLUGIN_ID, 'sources').then(v => setSources(parseSources(v)))
  }, [])

  const persist = useCallback((next: HubSource[]) => {
    setSources(next)
    void backend.pluginStorageSet(PLUGIN_ID, 'sources', next)
  }, [])

  const pullAll = useCallback(async () => {
    if (!root || pulling || !sources?.length) return
    setPulling(true)
    let added = 0
    const failed: string[] = []
    for (const s of sources.filter(x => x.enabled)) {
      try {
        added += await pullOne(root, s)
      } catch {
        failed.push(s.name)
      }
    }
    setPulling(false)
    const msg = `拉取完成：新增 ${added} 条${failed.length ? `，失败 ${failed.length} 个源（${failed.join('、')}）` : ''}`
    setSummary(`${new Date().toLocaleTimeString()} · ${msg}`)
    toast(msg)
  }, [root, sources, pulling])

  // 定时拉取：启用源里最短频率作为统一 tick（配置变更即重排；MVP 内部 interval）
  const minMinutes = Math.min(...(sources ?? []).filter(s => s.enabled).map(s => s.minutes), Infinity)
  useEffect(() => {
    if (!root || minMinutes === Infinity) return
    const t = setInterval(() => void pullAll(), minMinutes * 60_000)
    return () => clearInterval(t)
  }, [root, minMinutes, pullAll])

  // 载入完成后自动拉一次（bootRef 防重复：pullAll 身份随 sources 变，只认每 root 首次）
  const bootedRoot = useRef('')
  useEffect(() => {
    if (!root || !sources?.length || bootedRoot.current === root) return
    bootedRoot.current = root
    void pullAll()
  }, [root, sources, pullAll])

  const addSource = () => {
    const url = draft.url.trim()
    if (!url) {
      toast(draft.kind === 'rss' ? '请填写 RSS 订阅地址' : '请填写仓库（owner/repo）')
      return
    }
    if (draft.kind === 'rss' && !/^https:\/\//i.test(url)) {
      toast('RSS 源需以 https:// 开头')
      return
    }
    const [src] = parseSources([
      { id: Date.now().toString(36), kind: draft.kind, url, folder: draft.folder, minutes: draft.minutes },
    ])
    if (!src) {
      toast('订阅源格式不对：检查地址后重试')
      return
    }
    if ((sources ?? []).some(s => s.url === src.url)) {
      toast('该订阅源已在列表里')
      return
    }
    persist([...(sources ?? []), src])
    setDraft(d => ({ ...d, url: '' }))
  }

  const toggle = (id: string) => persist((sources ?? []).map(s => (s.id === id ? { ...s, enabled: !s.enabled } : s)))
  const remove = (id: string) => persist((sources ?? []).filter(s => s.id !== id))

  const pullSingle = async (s: HubSource) => {
    try {
      const n = await pullOne(root, s)
      toast(`「${s.name}」新增 ${n} 条`)
      setSummary(`${new Date().toLocaleTimeString()} · 「${s.name}」新增 ${n} 条`)
    } catch (e) {
      toast(`「${s.name}」拉取失败：${errText(e)}`)
    }
  }

  return (
    <div className="mx-auto max-w-measure px-7.5 pb-30 pt-8.5" aria-label="信息中心视图">
      <div className="mb-4 flex items-baseline gap-3">
        <h2 className="text-headline font-semibold text-ink">信息中心</h2>
        {sources && <span className="text-small text-faint">{sources.length} 个订阅源</span>}
        <span className="flex-1" />
        <button
          type="button"
          onClick={() => void pullAll()}
          disabled={pulling || !sources?.length}
          className="rounded-sm border border-accent px-2.5 py-1 text-small font-medium text-accent-ink hover:bg-accent-soft disabled:opacity-50"
        >
          {pulling ? '拉取中…' : '立即拉取'}
        </button>
      </div>
      <p className="mb-4 text-caption text-faint">
        订阅条目按 guid/链接去重后收进知识库（&lt;目标目录&gt;/RSS|GitHub/&lt;源名&gt;/）。启用源按各自频率定时拉取。
      </p>
      {summary && <p className="mb-4 text-caption text-muted">{summary}</p>}

      {/* 新建源表单 */}
      <div className="mb-4 rounded-md border border-line bg-panel p-3" aria-label="添加订阅源">
        <div className="mb-2 flex flex-wrap gap-2">
          <select
            value={draft.kind}
            aria-label="源类型"
            onChange={e => setDraft(d => ({ ...d, kind: e.target.value as HubSource['kind'] }))}
            className="rounded-sm border border-line bg-paper px-2 py-1 text-small text-ink outline-none focus:border-accent"
          >
            <option value="rss">RSS</option>
            <option value="github">GitHub</option>
          </select>
          <input
            value={draft.url}
            aria-label="订阅地址"
            placeholder={draft.kind === 'rss' ? 'https://example.com/feed.xml' : 'owner/repo（公开仓库）'}
            onChange={e => setDraft(d => ({ ...d, url: e.target.value }))}
            className="min-w-40 flex-1 rounded-sm border border-line bg-paper px-2.5 py-1 text-small text-ink outline-none focus:border-accent"
          />
          <button
            type="button"
            onClick={addSource}
            className="rounded-sm border border-accent px-2.5 py-1 text-small font-medium text-accent-ink hover:bg-accent-soft"
          >
            添加
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-3 text-caption text-faint">
          <label className="flex items-center gap-1">
            目标目录
            <input
              value={draft.folder}
              aria-label="目标目录"
              onChange={e => setDraft(d => ({ ...d, folder: e.target.value }))}
              className="w-24 rounded-sm border border-line bg-paper px-2 py-0.5 text-caption text-ink outline-none focus:border-accent"
            />
          </label>
          <label className="flex items-center gap-1">
            每
            <input
              type="number"
              min={5}
              max={1440}
              value={draft.minutes}
              aria-label="拉取频率（分钟）"
              onChange={e => setDraft(d => ({ ...d, minutes: Number(e.target.value) || 30 }))}
              className="w-16 rounded-sm border border-line bg-paper px-2 py-0.5 text-caption text-ink outline-none focus:border-accent"
            />
            分钟拉取
          </label>
        </div>
      </div>

      {/* 源清单 */}
      <h3 className="mb-2 text-small font-medium text-muted">订阅源</h3>
      {sources === null ? (
        <p className="text-small text-faint">加载中…</p>
      ) : sources.length === 0 ? (
        <p className="text-small text-faint">还没有订阅源。加一个 RSS 或 GitHub 公开仓库，新内容会自动收进知识库。</p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {sources.map(s => (
            <li key={s.id} className="flex flex-wrap items-center gap-2 rounded-sm border border-line bg-panel px-3 py-2">
              <span className="rounded-full border border-line bg-paper px-2 py-0.5 text-caption text-muted">{s.kind === 'rss' ? 'RSS' : 'GitHub'}</span>
              <span className="min-w-0 flex-1 truncate text-small font-medium text-ink" title={s.url}>{s.name}</span>
              <span className="text-caption text-faint">
                {s.folder}/{s.kind === 'rss' ? 'RSS' : 'GitHub'}/{s.name} · 每 {s.minutes} 分钟
              </span>
              <label className="flex items-center gap-1 text-caption text-muted">
                <input type="checkbox" checked={s.enabled} onChange={() => toggle(s.id)} aria-label={`启用-${s.name}`} />
                启用
              </label>
              <button type="button" onClick={() => void pullSingle(s)} className="text-caption text-muted hover:text-accent-ink" aria-label={`拉取-${s.name}`}>
                拉取
              </button>
              <button type="button" onClick={() => remove(s.id)} className="text-caption text-muted hover:text-danger" aria-label={`删除-${s.name}`}>
                删除
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
