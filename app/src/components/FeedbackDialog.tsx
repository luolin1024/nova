import { useEffect, useRef, useState } from 'react'
import pkg from '../../package.json'
import { feishuFormUrl, githubIssueUrl } from '../lib/feedback'
import { openLink } from '../lib/openLink'
import { getState, toast } from '../lib/store'
import { FloatCard } from './FloatCard'
import { Segmented } from './settings/shared'

const TYPES = [
  { key: '缺陷', text: '缺陷' },
  { key: '建议', text: '建议' },
  { key: '其他', text: '其他' },
]

/**
 * 快速反馈浮层（FloatCard 原语，点外 / Esc 关）：类型 + 描述（必填非空，未填时双钮禁用），
 * 双出口均经 openLink 单口分流（应用内浏览器 / 系统浏览器）：GitHub issues/new 预填
 * （URL 组装纯函数见 lib/feedback.ts）；飞书表单为占位常量。提交即关浮层 + toast 回执。
 */
export function FeedbackDialog({ onClose }: { onClose(): void }) {
  const [type, setType] = useState('缺陷')
  const [desc, setDesc] = useState('')
  const ta = useRef<HTMLTextAreaElement>(null)
  // FloatCard 挂载时把焦点交给卡片容器（父组件 effect 晚于它执行）：这里再夺还给输入框，打字直达
  useEffect(() => ta.current?.focus(), [])
  const ready = desc.trim().length > 0
  const env = { version: pkg.version, platform: navigator.platform, time: new Date().toLocaleString() }
  const submit = (url: string) => {
    onClose()
    toast('已打开提交页面')
    void openLink(url, getState().settings)
  }
  return (
    <FloatCard labelledBy="nova-feedback-title" onClose={onClose}>
      <div className="px-5 pb-1 pt-4">
        <h2 id="nova-feedback-title" className="text-title font-semibold text-ink">
          快速反馈
        </h2>
        <p id="nova-feedback-type" className="mt-3 text-small text-muted">
          类型
        </p>
        <div className="mt-1.5">
          <Segmented labelledBy="nova-feedback-type" options={TYPES} value={type} onChange={setType} />
        </div>
        <p id="nova-feedback-desc" className="mt-3 text-small text-muted">
          描述
        </p>
        <textarea
          ref={ta}
          aria-labelledby="nova-feedback-desc"
          rows={4}
          value={desc}
          onChange={e => setDesc(e.target.value)}
          placeholder="遇到了什么问题，或想改进什么（必填）"
          spellCheck={false}
          className="mt-1.5 w-full resize-y rounded-sm border border-line bg-panel px-2 py-1.5 text-body text-ink outline-none transition-colors duration-(--nova-duration-fast) ease-standard hover:border-faint placeholder:text-faint focus:border-accent"
        />
      </div>
      <div className="flex flex-none justify-end gap-2 px-5 py-3">
        <button
          type="button"
          disabled={!ready}
          onClick={() => submit(feishuFormUrl(type, desc.trim()))}
          className="rounded-sm border border-line px-3 py-1 text-small text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:text-ink disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:text-muted"
        >
          提交飞书表格
        </button>
        <button
          type="button"
          disabled={!ready}
          onClick={() => submit(githubIssueUrl(type, desc.trim(), env))}
          className="rounded-sm bg-accent-solid px-3 py-1 text-small font-medium text-inverse transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-accent-solid"
        >
          提交 GitHub Issue
        </button>
      </div>
    </FloatCard>
  )
}
