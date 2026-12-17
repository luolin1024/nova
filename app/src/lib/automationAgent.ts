// T-130① 自动化的 nova-pi 派发驱动（渲染层全局单例）：
// automation 引擎的 agent_execute 节点（runtime=pi-sdk）经 `workflow-agent-request` 事件把
// 任务交给前端 piRuntime 工具环跑一轮（Rust 不代跑 pi；thinking = 任务卡选择的思考强度，
// 随轮映射模型条目），完成后经 automation_agent_complete 带 id 回传（脚本沙箱同构）。
// 模块级 listener 在 App 挂载时登记一次，与自动化视图是否打开无关（调度=应用运行期）。
import { invoke } from '@tauri-apps/api/core'
import { backend, onAutomationAgentRequest } from './backend'
import { relayRuntime, runChatTurn } from './piRuntime'

let pipeStarted = false

/** 思考强度映射：任务卡/模型条目口径（off/low/mid/high）→ piRuntime 思考档（mid=medium） */
function thinkingOf(t: string | undefined): 'off' | 'low' | 'medium' | 'high' {
  return t === 'low' ? 'low' : t === 'mid' ? 'medium' : t === 'high' ? 'high' : 'off'
}

/** 登记全局派发监听（幂等）：事件驱动的 nova-pi 轮次彼此独立并行；失败经回传收口为节点错误 */
export function ensureAutomationAgentPipe(): void {
  if (pipeStarted) return
  pipeStarted = true
  void onAutomationAgentRequest(async req => {
    if (!req.id || typeof req.goal !== 'string') return
    try {
      const st = await backend.aiStatus()
      if (!st.configured) throw new Error('nova-pi 未配置模型：请先在 设置 → 智能体 → 智能体配置 添加连接')
      const relayState = { error: null as string | null }
      const relay = relayRuntime(st.chat_model, st.base_url, st.api_protocol, relayState, thinkingOf(req.thinking), st.active_profile_id)
      const connName = st.profiles.find(p => p.id === st.active_profile_id)?.conn_name ?? '模型服务'
      let output = ''
      let failed: string | null = null
      await runChatTurn(
        {
          root: req.root,
          question: req.goal,
          history: [],
          conversationId: null,
          citeContext: null,
          skillId: null,
          citeTitles: [],
          thinking: thinkingOf(req.thinking),
          connName,
          onEvent: e => {
            if (e.type === 'delta') output += e.text
            else if (e.type === 'error') failed = e.message
          },
        },
        {
          prepare: (root, question) =>
            invoke('ai_chat_prepare_authed', { root, question, citeContext: null, skillId: null, skillParams: null, citeTitles: [] }),
          invokeTool: (server, tool, args) =>
            server === 'nova'
              ? invoke('ai_search_notes_authed', {
                  root: req.root,
                  // args 形状由 Rust 侧工具清单决定：检索工具带 query 参数，缺省按空串处理
                  query: args !== null && typeof args === 'object' && 'query' in args ? String(args.query) : '',
                })
              : invoke('ai_tool_execute', { server, tool, arguments: args }),
          // 派发轮不落对话库（防污染红线）：自动化产物唯一落点是任务卡指定的产物文件
          save: async () => null,
          model: relay.model,
          streamFn: relay.streamFn,
          state: relayState,
        },
      )
      if (failed) throw new Error(failed)
      await backend.automationAgentComplete(req.id, true, output, '')
    } catch (e) {
      await backend.automationAgentComplete(req.id, false, '', e instanceof Error ? e.message : String(e)).catch(() => {})
    }
  })
}
