// nova-core 假 sidecar（echo stub）：验证 Electron 壳 ↔ sidecar 桥回环。
// 行协议 = app/src-tauri/src/nova-core/dispatch.rs 合同：
//   请求 {id,method,params} → 响应 {id,ok,result}；流事件 {event,payload} 通知行。
// 用法：NOVA_CORE_CMD="node" NOVA_CORE_ARGS="verify/desktop-echo-stub.mjs" pnpm dev
// 行为：每 1s 推 nova-echo-ready 全局事件；对 ai_relay 请求先推一条 ai-relay 通知
//（模拟流式增量），再回 {ok:true,result:{echo:{method,params}}}。
import { createInterface } from 'node:readline'

const out = (obj) => process.stdout.write(JSON.stringify(obj) + '\n')

const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  if (!line.trim()) return
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  if (msg.id == null || msg.method == null) return
  // get_settings 给契约形状的缺省值（真实 AppSettings 由 nova-core 返回；假数据会让页面进入异常态）
  if (msg.method === 'get_settings') {
    out({ id: msg.id, ok: true, result: JSON.parse(process.env.STUB_SETTINGS) })
    return
  }
  // 流式路径（壳按 ai-relay 通知行路由到在途请求的 Channel 回调）
  if (msg.method === 'ai_relay') {
    out({ event: 'ai-relay', payload: { type: 'chunk', data: `echo-stream:${msg.method}` } })
  }
  out({ id: msg.id, ok: true, result: { echo: { method: msg.method, params: msg.params } } })
})

// 周期推送（1s 间隔）：订阅时序无关，烟测/联调等待不竞速
const timer = setInterval(() => out({ event: 'nova-echo-ready', payload: { pid: process.pid } }), 1000)
timer.unref?.()
