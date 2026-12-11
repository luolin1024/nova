# MCP 客户端核心（N3a）

实现范围：14 号《MCP 与 AI 扩展生态架构》§2（协议基线 2026-07-28 主 + 2025-11-25 兼容）、§4（Client 架构）、§6（权限 P5）的客户端一侧。MCP Server（对外暴露 Nova 能力）不在本期。

## 模块地图

- `transport.rs`：`McpTransport`（stdio + Streamable HTTP）与 JSON-RPC 2.0 帧；`negotiate` 做版本协商（discover 失败按 14 号 §2.2 回退 initialize，超时不猜、直接 failed）。
- `mod.rs`：`Hub`（每 Server 状态机 stopped→starting→discovering→ready→degraded→failed、并发上限 4、P5 网关、写确认流）、配置持久化、`mcp_*` 命令；AI 侧经 `ai_tool_execute` 桥入 Pi 工具环（授权/确认/审计仍在 Rust）。
- `tests.rs`：状态机全迁移路径、权限默认拒绝/写确认、重试/超时/并发；stdio 端到端用 `tests/fixtures/mcp-echo.mjs`（node 夹具，缺 node 自动跳过）。

## 安全边界（本期已实现）

- stdio：argv 数组启动、禁 shell；子进程环境变量白名单（`whitelisted_env`：PATH/SystemRoot 等系统基础项 + 配置项，不继承父进程全量环境）；固定工作目录（应用配置目录）。
- HTTP：仅 https 与回环 http；禁 HTTP+SSE；`redirects(0)`；响应体 ≤2MB（超限报错，不截断 JSON）。
- 权限（P5 默认拒绝）：每工具授权 `read` / `write` / `deny`，缺失 = 未授权；write 是单独授权且每次调用本地确认（`mcp-confirm` 事件弹窗，120s 超时视为拒绝；「永远拒绝」落盘为 deny）。
- 审计（tracing，target `mcp::audit`）：server / tool / duration_ms / result_bytes / outcome，不含参数正文。
- 工具结果对模型是不可信资料：作为工具输出回传 Pi 工具环（不进 system）。

## 已登记的技术债

- **env 与密钥类字段本地明文落盘**：`mcp.servers[].env`（stdio 子进程环境变量，常见是给 server 传的 token）存在 `settings.json` 明文里。本期接受（本地单用户文件），后续迁移方案与 `ai` 的 API Key 一致：系统钥匙串（keyring）注入，配置文件只留键名不留值。传输若引入 OAuth（14 号 §4），令牌同样只进钥匙串。
- **>2MB 工具结果是报错不是截断**：14 号 §12 MCP-11 要求「截断并标记」；当前 JSON 无法安全截断，先整单拒绝（HTTP 响应体与 stdio 单条消息同口径 2MB 上限，stdio 超限即断连）。工具文本结果注入 prompt 前有 2 万字符截断（带标记）。
- **工具 description/schema 未做哈希固定**：14 号 §7 Tool poisoning 缓解与 §12 MCP-06（描述被篡改 → 哈希不匹配、暂停调用并重新审批）本轮未实现——已发现工具的描述/schema 变更不会触发重审批，CR 已登记后续做。
- **写确认事件只发给主窗口**：`mcp-confirm` 由 AI 面板消费；面板关闭时确认等待会超时拒绝（视为用户未批准，语义安全）。

## 已知上限（ponytail 备注）

- 未做 tools/list 的 `ttlMs` 缓存失效重拉（每次连接拉一次，会话内复用）；`subscriptions/listen`、resources/prompts 不在本期。
