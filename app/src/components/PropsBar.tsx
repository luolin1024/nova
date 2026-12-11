import type { NoteInfo } from '../lib/backend'

/** 日期类字段（人性化显示） */
const DATE_KEY = /^(date|日期|due|deadline|created|updated|created_at|updated_at)$/i

/** 日期值人性化：yyyy-mm-dd 前缀 → 2026年1月5日；其他写法原样保留（不吞用户的格式） */
export function humanizePropValue(key: string, value: string): string {
  if (!DATE_KEY.test(key.trim())) return value
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value.trim())
  return m ? `${m[1]}年${Number(m[2])}月${Number(m[3])}日` : value
}

/**
 * 文章顶部的属性条（打磨轮 2 ②）：开启「在文档顶部显示属性」后，frontmatter 以字段 chips
 * 呈现在正文最上方——tags 类字段以 #chip 呈现（取索引器的 info.tags，frontmatter 解析侧
 * 不把 tags 归入 props），日期字段人性化显示；只读投影，编辑仍在 DocPanel 属性面板。
 * 非标准 YAML（哨兵行 frontmatter）且无标签时不渲染。
 */
export function PropsBar({ info }: { info: NoteInfo }) {
  const props = info.props.filter(([key]) => key !== 'frontmatter')
  if (props.length === 0 && info.tags.length === 0) return null
  return (
    <div aria-label="文档属性" className="mb-5 flex flex-wrap items-center gap-x-3 gap-y-1.5">
      {info.tags.length > 0 && (
        <span className="flex flex-wrap items-center gap-1.5">
          {info.tags.map(t => (
            <span
              key={t}
              className="rounded-full bg-accent-soft px-2 py-0.5 text-caption leading-4 text-accent-ink transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-soft-2"
            >
              #{t}
            </span>
          ))}
        </span>
      )}
      {props.map(([key, value]) => (
        <span
          key={key}
          className="flex items-baseline gap-1.5 rounded-xs px-1 py-0.5 transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-hover"
        >
          <span className="text-caption lowercase text-faint">{key}</span>
          <span className="text-caption text-muted">{humanizePropValue(key, value)}</span>
        </span>
      ))}
    </div>
  )
}
