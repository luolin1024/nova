import { useState, type ReactNode } from 'react'
import { wikiLabel, type Block, type Inline } from '../lib/aiMarkdown'

interface Props {
  blocks: Block[]
  /** wiki 目标 → 已有笔记路径（标题或文件名匹配）；null = 库内还没有这篇（缺失态） */
  resolveWiki(target: string): string | null
  /** 点击已存在的双链：打开该文档；含 #段落 锚时上层用 jumpHeading 定位标题 */
  onOpenWiki(path: string, anchor: string | null): void
  /** 点击缺失双链：提示可创建 */
  onMissingWiki(target: string): void
  /** 网页链接：经 openLink 单口出系统浏览器（仅 http/https，sanitize 已保证）；shift = Shift 点击反转口子 */
  onExternal(url: string, shift: boolean): void
}

/** 代码块：语言标签 + 复制按钮（打磨七波 3） */
function CodeBlock({ lang, text }: { lang: string | null; text: string }) {
  const [copied, setCopied] = useState(false)
  const copy = () => {
    navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopied(true)
        window.setTimeout(() => setCopied(false), 1500)
      })
      .catch(() => {})
  }
  return (
    <div className="nova-md-code">
      <div className="nova-md-code-bar">
        <span>{lang ?? '文本'}</span>
        <button type="button" aria-label="复制代码" onClick={copy}>
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <pre>
        <code>{text}</code>
      </pre>
    </div>
  )
}

/** AI 消息的 Markdown 渲染（打磨七波 3/4）：吃 lib/aiMarkdown 的白名单 AST，
 *  全程 React 子节点（不碰 innerHTML）；双链渲染成可点 pill，网页链接走系统浏览器。 */
export function AiMarkdown({ blocks, resolveWiki, onOpenWiki, onMissingWiki, onExternal }: Props) {
  let seq = 0

  const inline = (runs: Inline[]): ReactNode[] =>
    runs.map(run => {
      const key = `k${seq++}`
      switch (run.t) {
        case 'text':
          return run.text
        case 'br':
          return <br key={key} />
        case 'code':
          return (
            <code key={key} className="nova-md-inline-code">
              {run.text}
            </code>
          )
        case 'em':
          return <em key={key}>{inline(run.children)}</em>
        case 'strong':
          return <strong key={key}>{inline(run.children)}</strong>
        case 'del':
          return <del key={key}>{inline(run.children)}</del>
        case 'link':
          return (
            <a
              key={key}
              href={run.url}
              title={run.url}
              onClick={e => {
                // WebView 里跟随 href 会换掉应用页面：拦截，改走链接路由咽喉点（PRD §0.7）
                e.preventDefault()
                onExternal(run.url, e.shiftKey)
              }}
            >
              {inline(run.children)}
            </a>
          )
        case 'wiki': {
          const path = resolveWiki(run.target)
          return (
            <button
              key={key}
              type="button"
              className={path ? 'wiki-pill' : 'wiki-pill wiki-unresolved'}
              title={path ? `打开「${run.target}」` : `「${run.target}」还未创建`}
              onClick={() => (path ? onOpenWiki(path, run.anchor) : onMissingWiki(run.target))}
            >
              {wikiLabel(run)}
            </button>
          )
        }
      }
    })

  const block = (b: Block): ReactNode => {
    const key = `b${seq++}`
    switch (b.t) {
      case 'p':
        return <p key={key}>{inline(b.children)}</p>
      case 'h': {
        const Tag = `h${b.level}` as 'h1'
        return <Tag key={key}>{inline(b.children)}</Tag>
      }
      case 'code':
        return <CodeBlock key={key} lang={b.lang} text={b.text} />
      case 'quote':
        return (
          <blockquote key={key}>
            {b.blocks.map(block)}
          </blockquote>
        )
      case 'list': {
        const Tag = b.ordered ? 'ol' : 'ul'
        return (
          <Tag key={key}>
            {b.items.map((item, i) => (
              <li key={`${key}-${i}`} className={item.task !== null ? 'nova-md-task' : undefined}>
                {item.task !== null && <input type="checkbox" checked={item.task} disabled readOnly aria-label={item.task ? '已完成' : '未完成'} />}
                {item.blocks.map(block)}
              </li>
            ))}
          </Tag>
        )
      }
      case 'table':
        return (
          <div key={key} className="nova-md-table-wrap">
            <table>
              <thead>
                <tr>
                  {b.head.map((cell, i) => (
                    <th key={i} scope="col">
                      {inline(cell)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {b.rows.map((row, i) => (
                  <tr key={i}>
                    {row.map((cell, j) => (
                      <td key={j}>{inline(cell)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      case 'hr':
        return <hr key={key} />
    }
  }

  return <div className="nova-md">{blocks.map(block)}</div>
}
