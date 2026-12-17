// AI 会话模式的左栏会话列表：复用 ai_conversations 历史 + 尚未落库的活动会话（T-171），
// 可新建；点击打开该会话的标签（已在就呈现）。与文件栏同位同宽，Ribbon 的文件栏开合同一只管它。
// 行内状态图标两模式通用（T-171）：running = 三点呼吸动画；unread = 完成后未读绿点，点开即熄。
import type { CSSProperties } from 'react'
import { cls, getState, refreshAiConversations, useStore, type AiConvRow } from '../lib/store'
import { BrandMark } from './BrandMark'

interface Props {
  /** 会话列表行（store.aiConvRows：落库镜像 + 未落库活动会话，近更新在前） */
  rows: AiConvRow[]
  /** 当前活跃会话的标签对应会话 id（高亮行）；null = 无活跃会话 */
  activeConversationId: number | null
  style?: CSSProperties
  className?: string
  onOpen(id: number): void
  /** 点开未落库的活动会话（首轮在跑的新对话）：按句柄呈现 */
  onOpenLive(key: number): void
  onNew(): void
  onDelete(id: number): void
}

/** 一条会话行：标题 + 相对时间；悬停出删除。标题超长截断（3 秒看懂：字就是标题，整行可点） */
function relativeTime(ts: number, now: number): string {
  const diff = Math.max(0, now - ts)
  if (diff < 60) return '刚刚'
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`
  return `${Math.floor(diff / 86400)} 天前`
}

/** 行内状态图标（T-171 两模式通用）：运行中三点呼吸 / 完成未读绿点；null = 不占位 */
export function ConvRowStatus({ status }: { status: AiConvRow['status'] }) {
  if (status === 'running') {
    return (
      <span className="flex flex-none items-center gap-0.5" aria-label="运行中" title="正在回复">
        {[0, 1, 2].map(i => (
          <span key={i} className="nova-dot-breathe h-1 w-1 rounded-full bg-accent" style={{ animationDelay: `${i * 0.2}s` }} />
        ))}
      </span>
    )
  }
  if (status === 'unread') {
    return <span className="h-1.5 w-1.5 flex-none rounded-full bg-success" aria-label="未读" title="有未看过的新回复" />
  }
  // UiuxT171 P2：错误会话列表可见表达（danger 小点，与完成绿点 6px 同规格红绿区分）
  if (status === 'error') {
    return <span className="h-1.5 w-1.5 flex-none rounded-full bg-danger" aria-label="出错" title="会话出错，点开查看" />
  }
  return null
}

export function ConversationList({ rows, activeConversationId, style, className, onOpen, onOpenLive, onNew, onDelete }: Props) {
  const now = Math.floor(Date.now() / 1000)
  const aiConvsError = useStore().aiConvsError
  return (
    <aside aria-label="会话列表" className={cls('flex flex-none flex-col overflow-hidden border-r border-line bg-paper-deep', className)} style={style}>
      <div className="flex flex-none items-center gap-1.5 px-2.5 pt-3 pb-1.5">
        <span className="text-label font-medium text-muted">会话</span>
        <button
          type="button"
          onClick={onNew}
          title="新建会话"
          aria-label="新建会话"
          className="ml-auto rounded-sm p-1 text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-hover hover:text-ink"
        >
          <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 3v10M3 8h10" />
          </svg>
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
        {rows.length === 0 ? (
          aiConvsError ? (
            /* T-145：清单装载失败可见可操作——原因 + 重试，不再恒空没说法 */
            <div className="flex flex-col items-center gap-2 px-3 py-8 text-center">
              <p role="alert" className="text-small leading-relaxed text-danger">{aiConvsError}</p>
              <button
                type="button"
                onClick={() => void refreshAiConversations(getState().root)}
                className="rounded-sm border border-line bg-panel px-2.5 py-1 text-small font-medium text-ink transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
              >
                重试
              </button>
            </div>
          ) : (
            <div className="flex flex-col items-center gap-2 px-3 py-8 text-center">
              <BrandMark size={24} className="text-faint" />
              <p className="text-small leading-relaxed text-faint">还没有会话</p>
              <button
                type="button"
                onClick={onNew}
                className="rounded-sm border border-line bg-panel px-2.5 py-1 text-small font-medium text-ink transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
              >
                新建会话
              </button>
            </div>
          )
        ) : (
          rows.map(r => {
            const on = r.id !== null && r.id === activeConversationId
            return (
              <div key={r.id !== null ? `c${r.id}` : `k${r.key}`} className={cls('group flex items-center rounded-md', on ? 'bg-accent-soft' : 'hover:bg-hover')}>
                <button
                  type="button"
                  title={r.title}
                  onClick={() => (r.id !== null ? onOpen(r.id) : onOpenLive(r.key!))}
                  className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 text-left text-body text-ink"
                >
                  <svg className={cls('nova-icon nova-icon-sm flex-none', on ? 'text-accent' : 'text-faint')} viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M3 4.5A1.5 1.5 0 0 1 4.5 3h7A1.5 1.5 0 0 1 13 4.5v5a1.5 1.5 0 0 1-1.5 1.5H8l-3.2 2.4A.5.5 0 0 1 4 13V4.5z" />
                  </svg>
                  <span className="min-w-0 flex-1 truncate">{r.title}</span>
                  <ConvRowStatus status={r.status} />
                </button>
                {r.id !== null && (
                  <>
                    <span className="flex-none pr-1.5 text-caption text-faint tabular-nums group-hover:hidden">{relativeTime(r.updatedAt, now)}</span>
                    <button
                      type="button"
                      aria-label={`删除会话 ${r.title}`}
                      title="删除会话"
                      onClick={() => onDelete(r.id!)}
                      className="mr-1.5 hidden rounded-sm p-1 text-faint transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-line hover:text-danger group-hover:block"
                    >
                      <svg className="nova-icon nova-icon-sm" viewBox="0 0 16 16" aria-hidden="true">
                        <path d="M4 4l8 8M12 4l-8 8" />
                      </svg>
                    </button>
                  </>
                )}
                {r.id === null && <span className="flex-none pr-1.5 text-caption text-faint tabular-nums">刚刚</span>}
              </div>
            )
          })
        )}
      </div>
    </aside>
  )
}
