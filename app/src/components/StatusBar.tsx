import { cls, type Mode, type SaveState } from '../lib/store'
import type { CloudStatus } from '../lib/cloudStatus'

interface Props {
  /** 当前文档字数；没有打开的文档时为 null */
  words: number | null
  mode: Mode
  /** 索引进度；null = 就绪 */
  index: { done: number; total: number } | null
  saveState: SaveState
  /** 打开当前文档的版本历史（`23` §3.2：保存 → 版本历史）；没有打开的文档时不给 */
  onVersions?: () => void
  /** 云同步角标（B12）：null = 云同步未启用，不占位（`23` §9 同步三态：同步中 / 已同步 / 失败） */
  cloud?: CloudStatus | null
  /** 点击云同步角标：失败 / 有冲突时进设置的云同步区 */
  onCloudClick?: () => void
  /** 「🎯 专注」按钮已移至 DocBar 路径行右端（冻结草样原型-右栏方案：专注与面包屑同行）；Ctrl+Shift+Enter 同通道不变 */
  className?: string
}

const SAVE_TEXT: Record<SaveState, string> = {
  saved: '已保存',
  dirty: '未保存',
  saving: '保存中',
  conflict: '冲突',
  error: '保存失败',
}

function Sep() {
  return (
    <span aria-hidden="true" className="text-faint">
      ·
    </span>
  )
}

/** 同步角标文案与警点：中性三态（同步中转圈 / 已同步带时间），只有需要处理的失败与冲突升级为警告色 */
function cloudChip(cloud: CloudStatus): { text: string; danger: boolean; warn: boolean; title: string } {
  if (cloud.phase === 'syncing') return { text: '同步中', danger: false, warn: false, title: '云同步进行中' }
  if (cloud.phase === 'error') return { text: '同步失败', danger: true, warn: false, title: '云同步失败；点击查看详情（本地内容不受影响）' }
  const at = cloud.at ? new Date(cloud.at * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''
  if (cloud.conflicts > 0)
    return { text: `已同步 ${at} · 冲突 ${cloud.conflicts}`, danger: false, warn: true, title: '有未处理的同步冲突（双副本都在）；点击去处理' }
  return { text: at ? `已同步 ${at}` : '云同步已开启', danger: false, warn: false, title: '云同步已开启' }
}

/**
 * 状态栏（`23` §3）：只保留字数、组织方式、索引、保存状态、云同步；知识库名称已在文件栏与面包屑里，这里不重复。
 * 一律中性色、不用闪烁图标；只有需要用户处理的冲突 / 保存失败才升级为警告色。
 */
export function StatusBar({ words, mode, index, saveState, onVersions, cloud, onCloudClick, className }: Props) {
  const needsAttention = saveState === 'conflict' || saveState === 'error'
  const cc = cloud && cloud.phase !== 'idle' ? cloudChip(cloud) : null
  return (
    <footer
      role="status"
      className={cls(
        'flex h-statusbar flex-none items-center gap-2.5 overflow-hidden whitespace-nowrap border-t border-line bg-paper-deep px-2.5 text-small text-muted',
        className,
      )}
    >
      {words !== null && (
        <>
          <span className="tabular-nums">{words.toLocaleString()} 字</span>
          <Sep />
        </>
      )}
      <span>{mode === 'journal' ? '日志流' : '知识库'}</span>
      <Sep />
      <span className="tabular-nums">{index ? `索引中 ${index.done}/${index.total}` : '索引就绪'}</span>
      <Sep />
      {onVersions ? (
        <button
          type="button"
          title="版本历史"
          onClick={onVersions}
          className={`rounded-sm px-1 transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-hover hover:text-ink ${
            needsAttention ? 'text-warning' : ''
          }`}
        >
          {SAVE_TEXT[saveState]}
        </button>
      ) : (
        <span className={needsAttention ? 'text-warning' : undefined}>{SAVE_TEXT[saveState]}</span>
      )}
      {cc && (
        <>
          <Sep />
          <button
            type="button"
            title={cc.title}
            onClick={onCloudClick}
            className={cls(
              'flex flex-none items-center gap-1 rounded-sm px-1 transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-hover',
              cc.danger ? 'text-danger' : cc.warn ? 'text-warning' : 'text-muted hover:text-ink',
            )}
          >
            {cc.danger || cc.warn ? (
              <span aria-hidden="true" className={`h-1.5 w-1.5 flex-none rounded-full ${cc.danger ? 'bg-danger' : 'bg-warning'}`} />
            ) : cloud?.phase === 'syncing' ? (
              <svg aria-hidden="true" className="nova-icon animate-spin" viewBox="0 0 16 16" fill="none">
                <path d="M8 2.5a5.5 5.5 0 1 1-5.5 5.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
            ) : null}
            <span className="tabular-nums">{cc.text}</span>
          </button>
        </>
      )}
      <span className="ml-auto hidden truncate text-faint lg:inline">
        Ctrl+K 搜索 · Ctrl+\ 日志/知识库 · Ctrl+Shift+Enter 专注
      </span>
    </footer>
  )
}
