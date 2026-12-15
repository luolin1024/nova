import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { backend, type LocationSuggest } from '../lib/backend'
import type { LocationPick } from '../lib/store'
import { FloatCard } from './FloatCard'

/** 建议卡状态：busy = 正在算；none = 无信号（向量未就绪/相似笔记太少/没有更多推荐）；ok = 有建议 */
export type AiSuggest =
  | { kind: 'busy' }
  | { kind: 'none' }
  | { kind: 'ok'; dir: string; reasons: string[] }

type SuggestParams = { root: string; title?: string; contentHint?: string }

/** 拉一轮建议；exclude = 上次的目录（[换个位置] 换信号重算）。失败按无信号处置（只读建议，无数据风险） */
function fetchSuggest({ root, title, contentHint }: SuggestParams, exclude?: string): Promise<LocationSuggest | null> {
  return backend.recommendLocation(root, title, contentHint, exclude).catch(e => {
    console.warn('recommend_location 失败', e)
    return null
  })
}

/** 建议卡拉取钩子：enabled 变真或参数变化即拉一轮；retry 带 exclude 重算 */
export function useAiSuggest(enabled: boolean, root: string, title?: string, contentHint?: string): [AiSuggest, () => void] {
  const [st, setSt] = useState<AiSuggest>({ kind: 'busy' })
  const last = useRef<string | undefined>(undefined)
  // useMemo 稳住参数对象：调用方传内联字面量也不至于每渲染重拉一轮
  const params = useMemo(() => ({ root, title, contentHint }), [root, title, contentHint])
  const run = useCallback(
    (exclude?: string) => {
      setSt({ kind: 'busy' })
      let alive = true
      fetchSuggest(params, exclude).then(s => {
        if (!alive) return
        if (s) {
          last.current = s.dir
          setSt({ kind: 'ok', dir: s.dir, reasons: s.reasons })
        } else {
          setSt({ kind: 'none' })
        }
      })
      return () => {
        alive = false
      }
    },
    [params],
  )
  useEffect(() => {
    if (enabled) return run()
  }, [enabled, run])
  return [st, () => run(last.current)]
}

/** 建议卡正文（W4Rec）：目标路径 + 两条理由 + [存这里] [换个位置]。MoveDialog 内联与独立卡共用 */
export function AiSuggestBody({ st, onPick, onRetry }: { st: AiSuggest; onPick(dir: string): void; onRetry(): void }) {
  if (st.kind === 'busy') {
    return <p className="py-2 text-small text-faint">正在理解知识库结构…</p>
  }
  if (st.kind === 'none') {
    return <p className="py-2 text-small text-faint">暂时没有足够的推荐信号（向量模型未就绪或相似笔记太少）。</p>
  }
  return (
    <div className="rounded-md border border-line bg-paper px-3 py-2.5">
      <p className="text-caption text-faint">推荐存放位置</p>
      <p className="mt-0.5 flex items-center gap-1.5 text-body font-medium text-ink">
        <svg className="nova-icon nova-icon-sm flex-none text-faint" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M1.5 12.5v-8a1 1 0 0 1 1-1h3.2l1.5 1.8h6.3a1 1 0 0 1 1 1v6.2a1 1 0 0 1-1 1z" />
        </svg>
        <span className="min-w-0 truncate">{st.dir === '' ? '知识库根目录' : st.dir}</span>
      </p>
      <ul className="mt-1 space-y-0.5 text-caption text-muted">
        {st.reasons.map(r => (
          <li key={r}>{r}</li>
        ))}
      </ul>
      <div className="mt-2 flex justify-end gap-2">
        <button type="button" onClick={onRetry} className="rounded-sm border border-line px-2.5 py-1 text-small text-muted hover:text-ink">
          换个位置
        </button>
        <button type="button" onClick={() => onPick(st.dir)} className="rounded-sm bg-accent-solid px-2.5 py-1 text-small font-medium text-inverse">
          存这里
        </button>
      </div>
    </div>
  )
}

/** 新建笔记流程的独立建议卡（store.locationPick，同 TemplatePick 形态）：
 *  只有首轮有建议才开卡；[存这里] = 建到推荐目录，Esc / 原位置 = 回落默认落点（resolve(null)） */
export function LocationPickCard({ pick }: { pick: LocationPick }) {
  const [st, setSt] = useState<AiSuggest>({ kind: 'ok', dir: pick.suggest.dir, reasons: pick.suggest.reasons })
  const last = useRef(pick.suggest.dir)
  const retry = () => {
    setSt({ kind: 'busy' })
    fetchSuggest(pick.params, last.current).then(s => {
      if (s) {
        last.current = s.dir
        setSt({ kind: 'ok', dir: s.dir, reasons: s.reasons })
      } else {
        setSt({ kind: 'none' })
      }
    })
  }
  return (
    <FloatCard labelledBy="nova-loc-title" onClose={() => pick.resolve(null)}>
      <div role="dialog" aria-label="AI 推荐位置" className="flex w-full max-w-90 flex-col rounded-lg border border-line bg-panel shadow-overlay">
        <div className="flex flex-none items-center justify-between border-b border-line-soft px-5 py-3">
          <h2 id="nova-loc-title" className="text-title font-semibold text-ink">AI 推荐位置</h2>
          <button
            type="button"
            aria-label="关闭"
            onClick={() => pick.resolve(null)}
            className="flex h-6 w-6 items-center justify-center rounded-xs text-muted hover:bg-line-soft hover:text-ink"
          >
            <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4 4l8 8M12 4l-8 8" />
            </svg>
          </button>
        </div>
        <div className="px-5 py-4">
          <AiSuggestBody st={st} onPick={dir => pick.resolve(dir)} onRetry={retry} />
        </div>
        {st.kind === 'none' && (
          <div className="flex flex-none justify-end border-t border-line-soft px-5 py-3">
            <button
              type="button"
              onClick={() => pick.resolve(null)}
              className="rounded-sm border border-line px-3 py-1 text-small text-muted hover:text-ink"
            >
              在原位置继续
            </button>
          </div>
        )}
      </div>
    </FloatCard>
  )
}
