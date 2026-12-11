import { useEffect, useRef, useState } from 'react'
import { backend } from '../lib/backend'
import { createGraphEngine } from './graphEngine'

interface Props {
  root: string | null
  path: string
  onOpen: (path: string) => void
  /** 悬空邻居节点点击时重建（F4） */
  onRecreate: (target: string) => void
}

const HEIGHT = 220
/** 邻居超过这个数只画度数最高的这些，其余在提示里说明（后端裁剪，S7⑤） */
const MAX_NEIGHBORS = 24
/** 子图深度：当前笔记 + 两跳邻居（PRD P1-4，能力对齐全局图谱） */
const DEPTH = 2

/**
 * 局部图谱（PRD P1-4）：弃静态椭圆轨道，复用全局图谱的力导向引擎（graphEngine.ts）——
 * 当前笔记聚焦居中并常驻高亮，两跳邻居构成子图，支持缩放、平移、拖拽固定，点击节点跳转。
 * 数据来自后端 `get_local_graph`（S7⑤）：就地裁剪，不再拉全库节点与边。
 *
 * 一次渲染（2026-12-10）：只在进入笔记（path 变）或点「刷新」时重建；编辑/保存不重刷。
 * 之前 App 每次渲染都传新的 onOpen/onRecreate 内联引用，进了重建条件导致持续重渲染——
 * 现改为经 ref 透传（GraphView 同款），不再参与重建。
 */
export function LocalGraph({ root, path, onOpen, onRecreate }: Props) {
  const hostRef = useRef<HTMLDivElement>(null)
  const [state, setState] = useState<'loading' | 'missing' | 'empty' | 'ready'>('loading')
  const [error, setError] = useState('')
  const [omitted, setOmitted] = useState(0)
  /** 手动刷新计数：点「刷新」才重建布局 */
  const [tick, setTick] = useState(0)
  // 回调经 ref 透传：父组件每次渲染的新函数引用不进重建条件
  const onOpenRef = useRef(onOpen)
  onOpenRef.current = onOpen
  const onRecreateRef = useRef(onRecreate)
  onRecreateRef.current = onRecreate

  useEffect(() => {
    const host = hostRef.current
    if (!host || !root) return
    let cancelled = false
    let dispose = () => {}
    setState('loading')
    setError('')
    backend
      .getLocalGraph(root, path, DEPTH, MAX_NEIGHBORS)
      .then(local => {
        if (cancelled) return
        if (!local) {
          setState('missing')
          return
        }
        if (local.nodes.length <= 1) {
          setOmitted(0)
          setState('empty')
          return
        }
        setOmitted(local.omitted)
        host.style.height = `${HEIGHT}px`
        const engine = createGraphEngine(host, {
          data: local,
          focusPath: path,
          onOpen: p => onOpenRef.current(p),
          onRecreate: p => onRecreateRef.current(p),
        })
        setState('ready')
        dispose = () => engine.destroy()
      })
      .catch(e => {
        if (!cancelled) setError(String(e))
      })
    return () => {
      cancelled = true
      dispose()
    }
  }, [root, path, tick])

  return (
    <div>
      <div ref={hostRef} className={`nova-local-graph overflow-hidden ${state === 'ready' ? '' : 'hidden'}`} />
      {state === 'loading' && !error && <p className="py-2 text-small leading-5 text-faint">加载中…</p>}
      {state === 'missing' && <p className="py-2 text-small leading-5 text-faint">该笔记不在当前知识库中</p>}
      {state === 'empty' && (
        <p className="py-2 text-small leading-5 text-faint">
          还没有相邻笔记。在其他笔记里写下 [[双链]]，图谱会从这里生长。
        </p>
      )}
      {error && <p className="py-2 text-small leading-5 text-danger">{error}</p>}
      {state === 'ready' && (
        <p className="mt-2 text-caption leading-4 text-faint">
          中心为当前笔记，高亮圈即聚焦；滚轮缩放、空白处拖拽平移、节点拖拽固定，点击跳转。
          {omitted > 0 && ` 另有 ${omitted} 篇未显示。`}{' '}
          <button
            type="button"
            onClick={() => setTick(t => t + 1)}
            className="text-caption text-faint underline decoration-dotted underline-offset-2 transition-colors duration-(--nova-duration-fast) ease-standard hover:text-ink"
          >
            刷新
          </button>
        </p>
      )}
    </div>
  )
}
