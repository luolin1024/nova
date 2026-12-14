# 批3 功能验收报告（T-107 五渠道消息通道 + 信息中心壳回归）

FuncTest subagent · 2026-12-15 · HEAD `9bff3fc`

## 结论：**PASS** — AC-1～AC-8 全部通过（驱动 47/47 断言 + s34/s37 专测 2 passed）。无产品缺陷上报。

## 环境
- 实例 A（9450）/ 实例 B（9451），隔离 NOVA_HOME / userdata / vault；未越 UIUX 的 9460 段。
- sidecar = `app/src-tauri/target/debug/nova-core.exe`（`cargo build` 0.94s 无重编 = 与 HEAD 同源）；desktop `out/` + `app/dist` 03:40 构建（A2 提交 03:38 之后）。
- 假服务全部本机回环，零真网：假飞书（token API + endpoint 申请 + 最小 RFC6455 WS 网关）、假 QQ（token/API/WS 网关）、假企业微信、假公众号、假微信桥（ping/messages/send）、假 OpenAI 端点（SSE 流式）。AI 回复走 `ai.json`→T-109 迁移→假端点。

## AC 逐条

| AC | 结论 | 关键证据 |
|---|---|---|
| AC-1 顶栏入口+五渠道 | **PASS** | `[aria-label="消息通道"]` 打开视图；渠道类型恰 `["feishu","qq","wecom","mp","wxpersonal"]`；wecom/mp 说明卡带「仅发送」徽标（guide 含「仅发送」「48」），wxpersonal 无徽标且有「桥地址/Token（可选）」字段，feishu/qq 无徽标。截图 `b3-ac1-wecom-badge.png` |
| AC-2 飞书全链 | **PASS** | 保存即测连接成功（token 真往返）→ WS 网关 auth 帧 code=0 → status=已连接；推 `im.message.receive_v1` p2p 文本事件 → `msg_peers` 落库（inbound list 见 oc-b3-1）→ 假模型收到原文 → 出站 `POST /im/v1/messages`，载荷 `{receive_id:"oc-b3-1", msg_type:"text", content:{text:回复}}`；会话 `runtime:null`（= Agents 默认，前端 resolve 为内置 pi-sdk），标题 `飞书验收 · ou-sender-b3`。截图 `b3-ac2-feishu-chain.png` |
| AC-2 QQ 长连接 | **PASS** | op10 Hello → op2 Identify → 已连接；推 `C2C_MESSAGE_CREATE` → 出站 `POST /v2/users/qq-u-b3-1/messages`，载荷 `msg_id/msg_seq/msg_type/content` 齐；入站文本到假模型 |
| AC-2 无凭据=零网络 | **PASS** | 预置 `nocred-b3`（feishu，无钥匙串凭据）→ status=`未配置凭据`；整个实例期所有凭据类请求（token/endpoint）body 全部带 `feishu-app-b3`，无凭据通道零请求 |
| AC-3 wecom/mp 仅发送 | **PASS** | 两渠道卡带仅发送徽标；驻留文案=「仅发送：回复可送达；收消息需公网回调服务器（/公众号服务器配置），本应用不引入第三方公网服务」；测试连接真打假服务（gettoken 带 corpid=corp-b3）。截图 `b3-ac3-sendonly.png` |
| AC-3 发送方向载荷 | **PASS** | 桥入站会话 + msg_peers 两行映射 → `msg_reply` 真往返：wecom `POST /message/send` `{touser:member-b3, agentid:1000002, msgtype:text, text.content}` 逐字段相等；mp `POST /message/custom/send` `{touser:openid-b3, msgtype:text, text.content}` 相等 |
| AC-3 无热循环 | **PASS** | 25s 空窗假企微/假公众号请求数 Δ=0；sidecar stderr `MSG-DBG` 0 行（两个实例日志均核） |
| AC-4 假桥往返 | **PASS** | 保存即测 ping 往返成功（`Bearer bridge-tok-b3` 头在位）→ status=已连接微信桥 → 轮询捡到 id=7 入站 → AI 回复 → `POST /send {to:wxid-b3, text}` 载荷+鉴权头断言过。截图 `b3-ac4-bridge.png` |
| AC-4 桥未运行引导 | **PASS** | 死端口保存 → toast/status 均为利他引导：「未连上微信桥…请先在本机运行微信客户端与微信桥服务（WeChatFerry 类开源桥，Windows），再把桥地址…填入凭据」，非裸连接错误。截图 `b3-ac4-bridge-dead.png` |
| AC-5 凭据面 | **PASS** | ①编辑面板输入框全空（零回显），Secret/Token 类均为密码框（App ID 为标识符 text 框属设计）；②`msg_channels` 投影 JSON 无凭据字段（只有 configured 布尔）；③测试连接走 detect：桥 /ping 计数 2→3（无缓存路径每次真打）；④`set_settings` 喂入 `channels:[]`（A1 缺陷形状）→ 返回后 get_settings 3 条、msg_channels 3 条、磁盘 settings.json 3 条——不回抹回归成立。截图 `b3-ac5-creds-blank.png` |
| AC-6 信息中心壳 | **PASS** | s34 专测全绿即本项：两页签 RSS/GitHub、RSS 空态利他文案、fixture feed 经壳 net.fetch 落盘 2 条（`verify/run-review/e2e/s34/vault/收集箱/RSS/fixture.nova-e2e.invalid/`）、二拉去重新增 0、GitHub 页签可达 |
| AC-7 专测直跑 | **PASS** | `playwright test s34-hub-shell s37-msg-a2 --workers=1` → **2 passed (32.9s)**，输出见 `s34-s37-run.log` |
| AC-8 JS 错误/清理 | **PASS** | 两实例 pageerror+console.error 全程 0；sidecar stderr 无 panic/error；本验收实例已 taskkill /T 收清，stage 目录 `b3-a/b3-b` 已删 |

## 回归输出（AC-7）
```
Running 2 tests using 1 worker
  ✓  1 s34-hub-shell.spec.ts:30:1 › s34 信息中心壳 + T-113 打磨 (12.4s)
  ✓  2 s37-msg-a2.spec.ts:63:1 › s37 消息通道 A2：三渠道表单/说明卡/测试连接/桥会话真桌面 (16.6s)
  2 passed (32.9s)
```

## 缺陷与打回
无产品缺陷。初跑 47 断言中 2 条 FAIL 均为测试断言口径错误，已修正复跑全绿：
1. 「假飞书无陌生请求」初版把出站回复 POST 也算进凭据类请求——出站载荷只有回复文本+Bearer token（鉴权凭 token，body 无 app_id 属零采集红线本身），修正为只核凭据类请求。
2. 「编辑面板密码框」初版要求 App ID 也是密码框——App ID 是标识符（text 框），凭据明文（Secret/Token）才必须密码框；回显断言（值全空）两版都过。

## 清理
- 实例进程：launchApp 登记 pids 全部 `taskkill /F /T`，9450/9451 无残留监听；`pids.json` 无 b3 残留。
- 隔离目录：`verify/run-review/e2e/b3-a`、`b3-b` 已删除。
- 现存 electron 进程核查：`nova-msg-ui-chr-*`（隔离 worktree `t99587f4a9`）与 `nova-probe-ud-*` 为并行会话实例，非本验收所启，未触碰。

## 截图（verify/run-batch3-1215/）
`b3-ac1-wecom-badge.png` · `b3-ac2-feishu-chain.png` · `b3-ac3-sendonly.png` · `b3-ac4-bridge.png` · `b3-ac4-bridge-dead.png` · `b3-ac5-creds-blank.png` · `b3-ac5-final-state-a.png` · `b3-final-state-b.png`

## 复跑口径
```
node verify/run-batch3-1215/b3.mjs                      # 驱动 47 断言 → b3-results.json / b3-run.log
cd verify/e2e && ./node_modules/.bin/playwright.CMD test s34-hub-shell s37-msg-a2 --workers=1
```
