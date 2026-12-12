import { Row, inputClass } from './shared'

interface Props {
  base: string
  /** 直接写回设置（这些开关不进主对话框的草稿，与既有行为一致） */
  showPropsTop: boolean
  onShowPropsTop(checked: boolean): void
  /** 对话框内实时预览（T-42，设置 editor_dialog_preview） */
  dialogPreview: boolean
  onDialogPreview(checked: boolean): void
  fontSize: number
  onFontSize(px: number): void
  lineHeight: number
  onLineHeight(x: number): void
  fontFamily: string
  onFontFamily(v: string): void
}

/** 常用字体栈（下拉候选；自定义输入任意 CSS font-family，空 = 内置栈） */
const FONT_PRESETS = [
  { value: '', label: '默认（系统 UI 栈）' },
  { value: 'Georgia, "Times New Roman", "Noto Serif SC", serif', label: '衬线（Georgia / 思源宋体）' },
  { value: 'Consolas, "Courier New", "Noto Sans Mono CJK SC", monospace', label: '等宽' },
]

/** 编辑器分组（设置中心批 2026-12-09）：属性呈现位置 + 字号 / 行高 / 字体族，改动即存即生效。
 *  「保存时格式化」已删（条 12）；「编辑器偏好后续提供」的 Later 占位由本组真设置接替 */
export function EditorSection({ base, showPropsTop, onShowPropsTop, dialogPreview, onDialogPreview, fontSize, onFontSize, lineHeight, onLineHeight, fontFamily, onFontFamily }: Props) {
  return (
    <>
      <Row
        label="在文档顶部显示属性"
        labelledBy={`${base}-props-top`}
        hint="开启后 frontmatter 以字段条呈现在正文最上方（tags 显示为 #chip、日期人性化）；右侧「属性」组件仍可编辑。默认关闭。"
      >
        <input
          id={`${base}-props-top`}
          type="checkbox"
          checked={showPropsTop}
          onChange={e => onShowPropsTop(e.target.checked)}
          className="accent-(--nova-color-accent-default)"
        />
      </Row>
      <Row
        label="对话框内实时预览"
        labelledBy={`${base}-dialog-preview`}
        hint="开启后，插入链接 / 图片的对话框里输入地址时，下方实时渲染预览效果（防抖 300ms）。默认关闭。"
      >
        <input
          id={`${base}-dialog-preview`}
          type="checkbox"
          checked={dialogPreview}
          onChange={e => onDialogPreview(e.target.checked)}
          className="accent-(--nova-color-accent-default)"
        />
      </Row>
      <Row label="字号（px）" labelledBy={`${base}-font-size`} hint="正文与标题基准字号；12–28，默认 17">
        <input
          id={`${base}-font-size`}
          type="number"
          min={12}
          max={28}
          step={1}
          value={fontSize}
          onChange={e => onFontSize(Math.min(28, Math.max(12, Number(e.target.value) || 17)))}
          className={inputClass}
        />
      </Row>
      <Row label="行高（倍数）" labelledBy={`${base}-line-height`} hint="段落行高 = 字号 × 倍数；1.2–3.0，默认 1.85">
        <input
          id={`${base}-line-height`}
          type="number"
          min={1.2}
          max={3}
          step={0.05}
          value={lineHeight}
          onChange={e => onLineHeight(Math.min(3, Math.max(1.2, Number(e.target.value) || 1.85)))}
          className={inputClass}
        />
      </Row>
      <Row label="字体族" labelledBy={`${base}-font-family`} hint="下拉选预设或直接输入任意 CSS font-family；留空 = 内置系统栈。实时应用到编辑器正文">
        <input
          id={`${base}-font-family`}
          list={`${base}-font-presets`}
          spellCheck={false}
          value={fontFamily}
          placeholder="默认（系统 UI 栈）"
          onChange={e => onFontFamily(e.target.value)}
          className={inputClass}
        />
        <datalist id={`${base}-font-presets`}>
          {FONT_PRESETS.filter(p => p.value).map(p => (
            <option key={p.value} value={p.value}>
              {p.label}
            </option>
          ))}
        </datalist>
      </Row>
    </>
  )
}
