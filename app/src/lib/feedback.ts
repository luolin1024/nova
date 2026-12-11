/**
 * 快速反馈出口组装（纯函数，node --test 见 feedback.test.ts）：
 * - GitHub：issues/new 预填 title（[类型] + 描述前 20 字）与 body（描述 + 分隔线 + 环境信息）；
 * - 飞书：FEEDBACK_FORM_URL 现为占位常量，等负责人替换成飞书表单分享链接；
 *   占位期间直接跳常量，替换后自动把「类型 + 描述」拼进 attempt 参数。
 */

/** 飞书表单入口（占位：等负责人替换为飞书表单分享链接） */
export const FEEDBACK_FORM_URL = 'https://gitee.com/link#todo-feishu-form'

/** 环境信息（随描述附上，帮助定位问题） */
export interface FeedbackEnv {
  /** 应用版本（app/package.json version） */
  version: string
  /** 平台标识（navigator.platform） */
  platform: string
  /** 提交时刻的本地可读时间 */
  time: string
}

/** GitHub Issue 标题：[类型] + 描述前 20 字 */
export function githubIssueTitle(type: string, desc: string): string {
  return `[${type}] ${desc.slice(0, 20)}`
}

/** GitHub Issue 正文：描述原文 + 分隔线 + 环境信息三行 */
export function githubIssueBody(desc: string, env: FeedbackEnv): string {
  return `${desc}\n\n---\n\n- 版本：v${env.version}\n- 平台：${env.platform}\n- 时间：${env.time}`
}

/** issues/new 预填链接（title/body 各自 encodeURIComponent） */
export function githubIssueUrl(type: string, desc: string, env: FeedbackEnv): string {
  return `https://github.com/luolin1024/nova/issues/new?title=${encodeURIComponent(githubIssueTitle(type, desc))}&body=${encodeURIComponent(githubIssueBody(desc, env))}`
}

/** 飞书表单链接：占位常量原样返回；真实表单则把「类型 + 描述」拼进 attempt */
export function feishuFormUrl(type: string, desc: string, formUrl = FEEDBACK_FORM_URL): string {
  if (formUrl === FEEDBACK_FORM_URL) return formUrl
  const u = new URL(formUrl)
  u.searchParams.set('attempt', `${type} ${desc}`)
  return u.toString()
}
