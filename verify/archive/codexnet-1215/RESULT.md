# codex 真网两轮验证（T-119a 收尾）— 2026-12-15

## 结论：验证被外部服务死亡阻塞（非产品、非本机）

| 验证项 | 结果 | 证据 |
|---|---|---|
| 事件流形状（解析器假设） | ✅ 通过 | r1-events.jsonl 首行 `{"type":"thread.started","thread_id":"01a27890-…"}`——agent_gateway.rs Codex 解析器依赖的事件形状在真 CLI 上成立 |
| resume 旗标真机支持 | ✅ 通过 | codex-cli 0.167.0-alpha.3.2 `exec resume [SESSION_ID] --json --skip-git-repo-check` 帮助实证（plugin-appserver 二进制） |
| 跨轮记忆（暗号复述） | ⛔ 无法执行 | 端点死亡，对话发不出去 |

## 根因
`~/.codex/config.toml` → `model_providers.custom.base_url = https://coding.xuelangyun.com/v1`。
**域名 NXDOMAIN**：nslookup @223.5.5.5 与 @8.8.8.8 均报 Non-existent domain；公司 DNS(10.66.70.206) 同样解析失败；hosts 无条目；系统代理关闭（ProxyEnable=0）。首轮 exec 事件流 5 次 `Reconnecting... (Connection failed: error sending request)` 后超时。
即：雪浪云该中继域名已下线/更换，本机 codex 当前**任何对话都无法发出**（与 T-119a 沙箱内「DNS 不通 xuelangyun」为同一根因）。

## 复跑方式（端点修复后）
1. 更新 `~/.codex/config.toml` 的 `base_url` 为新地址；
2. `node verify/archive/codexnet-verify.mjs`（约 1-3 分钟）；
3. PASS 判据：round1 含 thread.started.thread_id + 回复「收到」；round2 `exec resume <id>` 复述暗号「菠萝披萨77」且 thread id 一致。

## 附带发现（无关本验证，仅提示）
- codex stderr：`_graveyard` 下多个 skill 加载失败（missing field description）——用户 skill 目录遗留物。
- config.toml 有废弃键告警（`[features].codex_hooks` → `hooks`），codex 自身提示。
