import { Plugin, PluginKey, TextSelection } from '@milkdown/kit/prose/state'
import { $prose } from '@milkdown/kit/utils'
import { findFootnoteDefPos } from '../lib/editorFootnote'

/**
 * 脚注（T-49）交互：解析、渲染与序列化由 gfm 预设 + remark-gfm 原生承担
 * （footnote_reference / footnote_definition 节点，样式见 editor.css），这里只加一个
 * 点击跳转——正文角标 → 底部定义（与 TOC / 双链的「点击即跳」同一手感）。
 * 定义处不回跳：gfm 的 dt 由 schema toDOM 生成，没有可挂的 label 数据位，为省一次
 * extendSchema 不做回跳（正文 → 定义是主路径）。
 */

const key = new PluginKey('NOVA_FOOTNOTE_JUMP')

/** mousedown 时刻命中的角标 label（同双链胶囊：按下先记，click 时 DOM 可能已随选区事务重建） */
let pendingLabel: string | null = null

export const footnoteJumpDecorations = $prose(
  () =>
    new Plugin({
      key,
      props: {
        handleDOMEvents: {
          mousedown: (_view, event) => {
            const el = (event.target as HTMLElement | null)?.closest?.('sup[data-type="footnote_reference"]') as HTMLElement | null
            pendingLabel = el?.dataset.label ?? null
            return false
          },
        },
        handleClick: view => {
          const label = pendingLabel
          pendingLabel = null
          if (!label) return false
          // 定义内容起点是块级边界（dl > dd > p），用 near 落到最近的文本位
          const pos = findFootnoteDefPos(view.state.doc, label)
          if (pos === null) return false
          view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(pos))))
          const dom = view.nodeDOM(pos - 1) as HTMLElement | null
          dom?.scrollIntoView({ block: 'center' })
          view.focus()
          return true
        },
      },
    }),
)
