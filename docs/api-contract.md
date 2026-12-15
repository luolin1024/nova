# 客户端↔服务端接口对接契约

> 镜像文档：本文与服务端仓 `D:/Projects/2070/nova-private/nova-server/docs/CLIENT-CONTRACT.md` 内容一致（仅本头部互指不同）。生成日期：2026-12-11。
> 真值口径：服务端以 `nova-server/src/`（axum 0.8 + sqlx/Postgres）为准，客户端以 `nova/app/src`（Tauri 命令 + nova-core sidecar dispatch + 渲染层）为准；`nova-server/README.md` 仅作交叉验证。所有 `file:line` 以生成日时代码为准。

## §1 概览与配置键

- 全部业务端点在 `/v1` 前缀下（公开分享页例外，`/s/{id}`）。统一错误体 `{"code","message","request_id"}`（4xx/5xx 由中间件注入真实 `request_id`，响应头 `x-request-id`；`nova-server/src/error.rs:6`、`nova-server/src/middleware.rs:80-113`）。429 另带 `Retry-After` 头。
- 鉴权：`Authorization: Bearer <access_token>`（JWT HS256，≤15 分钟，含 `sub`/`did`）；每个鉴权端点校验令牌 + 用户存在 + 设备行存在，设备被解绑后最长 15 分钟内失效（`nova-server/src/middleware.rs:27-77`）。
- 客户端 HTTP 全在 Rust 侧执行（WebView 不发跨域请求，tauri.conf.json CSP 不动）：Tauri 壳走 `account::authed_call`（401→刷新一次→重试一次，仍 401 清会话返回 `NEED_RELOGIN`，`nova/app/src-tauri/src/account.rs:393-420`）；Electron 桌面壳走 nova-core sidecar 同一批函数（`nova/app/src-tauri/src/nova-core/dispatch.rs:1487-1568`）。

### 服务端配置键（环境变量，`nova-server/src/config.rs:42-106`、`.env.example`）

| 键 | 默认 | 说明 |
|---|---|---|
| `PORT` / `HOST` | `8787` / `127.0.0.1` | 监听 |
| `DATABASE_URL` | 空（必填） | Postgres 连接串 |
| `JWT_SECRET` | `dev-insecure-secret-change-me`（`config.rs:39`） | dev 默认值启动时告警（`main.rs:18-20`）；生产必须强随机 |
| `ACCESS_TOKEN_MINUTES` | 15（钳制 1..15） | access 有效期 |
| `REFRESH_TOKEN_DAYS` | 30 | refresh 有效期 |
| `DEVICE_LIMIT` | 5 | 设备上限 |
| `DELETION_COOLDOWN_DAYS` | 7 | 注销冷静期 |
| `BASE_URL` | `https://api.navo.example.invalid` | 对外域名占位常量（ADR-051，负责人填真值；找回/验证链接拼接已于 2026-12-11 对接批移除——邮件改「令牌+客户端粘贴指引」文案，本键预留官网/落地页波次使用） |
| `MAIL_SMTP_HOST/PORT/USER/PASS`、`MAIL_FROM` | 空 / 587 / `no-reply@navo.example.invalid` | SMTP 留空 = dev 模式（§5） |
| `SYNC_BLOB_DIR` | `./data/blobs` | LocalDisk blob 根目录 |
| `SYNC_BLOB_MAX_BYTES` | 104857600（钳制 ≤1GiB） | 单对象上限 |
| `SYNC_RETENTION_DAYS` | 30 | 事件/墓碑保留窗口（游标过期阈值） |
| `NOVA_AI_PROVIDER` | `fake` | `fake`（fixtures 回放）\| `openai_compat`（接线前 ready=false 运行期拒服务） |
| `NOVA_AI_UPSTREAM_BASE_URL` / `NOVA_AI_UPSTREAM_API_KEY` | 空 | 真实上游接缝，负责人供真值（禁入库） |
| `NOVA_AI_PROXY_HOLD_CREDITS` | 50 | 托管 AI 预扣额 |

### 客户端配置键（nova 仓）

| 键 | 当前值 | 位置 | 说明 |
|---|---|---|---|
| `settings.json → account.api_base` | `"http://127.0.0.1:8787"`（`DEFAULT_API_BASE`） | `nova/app/src-tauri/src/account.rs:19`、`nova/app/src-tauri/src/settings.rs:153-170` | 官方云 API base；非法值（非 http/https、空）回落默认；**无设置 UI 入口**，只能改配置文件 |
| `SHARE_BASE`（前端常量） | `https://share.navo.example.invalid` | `nova/app/src/lib/share.ts:11` | 分享页域名占位（T-16）；拼接 `{SHARE_BASE}/s/{id}`（`share.ts:19-21`） |
| `NOVA_TELEMETRY_ENDPOINT` / `NOVA_CRASH_ENDPOINT`（编译期 env） | 空 = 整体 no-op；非空必须 https | `nova/app/src-tauri/src/telemetry.rs:17-28` | 遥测/崩溃上报端点；crash 部署指向服务端 `/v1/telemetry/crash` |
| `settings.json → update_source` | `'github' \| 'gitee'` | `nova/app/src/lib/backend.ts:195`、`nova/app/src/components/SettingsDialog.tsx:719-720` | 应用更新源（D-25），与官方云无关 |

## §2 端点契约表

通用约定：请求/响应均 JSON（blob 与公开页除外）；`?` 后缀 = 可选字段；时间一律 RFC3339；「限流」键 = `kind:客户端IP` 固定窗口（内存版，`nova-server/src/middleware.rs:137-190`、`nova-server/src/rate_limit.rs:13-22`）。

### 2.1 基础

| method path | 鉴权 | 请求 | 成功响应 | 错误码 | 限流 | 两侧代码 |
|---|---|---|---|---|---|---|
| GET /v1/health | 无 | — | `{"status":"ok"}`；DB 故障 503 `{"status":"degraded"}` | — | 不限 | `state.rs:54,118-133`；客户端未接 |

### 2.2 账号域（routes/auth.rs、routes/account.rs）

| method path | 鉴权 | 请求 | 成功响应 | 错误码 | 限流 | 两侧代码 |
|---|---|---|---|---|---|---|
| POST /v1/auth/register | 无 | `{email, password}` | 201 `{user_id, email, email_verified}` | 400 `INVALID_ARGUMENT`/`WEAK_PASSWORD`；409 `EMAIL_ALREADY_EXISTS` | 5/h/IP | 服务端 `auth.rs:106-161`；客户端 `account.rs:328-334`（忽略响应体） |
| POST /v1/auth/login | 无 | `{email, password, device_id(≤256), device_name?, platform?}` | `{access_token, expires_in(秒), refresh_token, user:{id,email}, device_id}` | 400 `INVALID_ARGUMENT`；401 `INVALID_CREDENTIALS`；403 `ACCOUNT_DELETED`/`EMAIL_NOT_VERIFIED`；409 `AUTH_DEVICE_LIMIT`（`details.devices` = 设备列表，引导解绑不踢旧设备） | 20/5min/IP | 服务端 `auth.rs:163-205,207-275`；客户端 `account.rs:336-353`（`platform`=OS 常量；refresh 落钥匙串 service=Nova/account=refresh-token，`account.rs:184-215`） |
| POST /v1/auth/refresh | 无 | `{refresh_token}` | 同登录响应（轮换：旧 refresh 立即吊销） | 401 `AUTH_TOKEN_INVALID`；403 `ACCOUNT_DELETED`/`DEVICE_REVOKED` | 默认 240/min/IP | 服务端 `auth.rs:339-392`；客户端 `account.rs:356-388`（刷新失败非 NETWORK → 清会话 `NEED_RELOGIN`） |
| POST /v1/auth/logout | Bearer | `{refresh_token?}`（缺省=吊销本设备全部） | 204 | 401 系列（同上） | 默认 | 服务端 `auth.rs:395-420`；客户端 `account.rs:422-434`（尽力而为：失败不阻塞本地登出） |
| POST /v1/auth/verify-email | 无 | `{token}` | 204 | 400 `VERIFICATION_TOKEN_INVALID` | 默认 | 服务端 `auth.rs:423-456`；**客户端未接**（dev 不需要） |
| POST /v1/auth/recover/request | 无 | `{email}` | 200 `{message}`（固定文案，不泄露注册状态） | 400 `INVALID_ARGUMENT` | 10/h/IP | 服务端 `auth.rs:493-539`；**客户端未接** |
| POST /v1/auth/recover/confirm | 无 | `{token, new_password}` | 204（改密+吊销全部 refresh） | 400 `WEAK_PASSWORD`/`RECOVERY_TOKEN_INVALID` | 默认 | 服务端 `auth.rs:543-595`；**客户端未接** |
| GET /v1/auth/devices | Bearer | — | `{devices:[{id,name,platform,last_active_at,created_at,current}]}` | 401 系列 | 默认 | 服务端 `auth.rs:277-296,459-468`；客户端 `account.rs:436-440` |
| DELETE /v1/auth/devices/{device_id} | Bearer | — | 204（refresh 随 FK 级联吊销） | 401 系列；404 `DEVICE_NOT_FOUND` | 默认 | 服务端 `auth.rs:471-486`；客户端 `account.rs:442-446`（返回解绑后列表） |
| POST /v1/auth/devices/unbind/request | 无 | `{email, device_id(服务端设备 UUID，来自 409 details.devices)}` | 200 `{message}`（固定文案；6 位码 10 分钟有效） | 400 `INVALID_ARGUMENT` | 10/h/IP | 服务端 `auth.rs:609-668`；**客户端未接 UI**（设备超限死锁出口，见 §4） |
| POST /v1/auth/devices/unbind/confirm | 无 | `{email, device_id, code}` | 204（删设备行） | 400 `INVALID_ARGUMENT`/`UNBIND_CODE_INVALID`；404 `DEVICE_NOT_FOUND` | 10/h/IP | 服务端 `auth.rs:674-740`；**客户端未接 UI** |
| POST /v1/account/delete | Bearer | — | 200 `{status:"pending_deletion", purge_at}`（重复申请幂等） | 401 系列 | 默认 | 服务端 `account.rs:13-47`；客户端 `account.rs:448-452` |
| POST /v1/account/delete/cancel | Bearer | — | 204 | 401 系列；409 `ACCOUNT_DELETE_NOT_PENDING` | 默认 | 服务端 `account.rs:50-66`；客户端 `account.rs:454-458` |

### 2.3 同步域（routes/sync.rs，全部 Bearer）

游标语义：`c{epoch}:{seq016}`（当前 epoch=1，`sync.rs:19,29-31`）；客户端账本存 `cursor` 字符串、只接受非空串推进，410 时转 `/v1/sync/state` 全量对账（`nova/app/src/lib/sync/cloud.ts:160-163,386`）。

| method path | 请求 | 成功响应 | 错误码 | 限流 | 两侧代码 |
|---|---|---|---|---|---|
| POST /v1/sync/push | 头 `Idempotency-Key`（1..200 字节，必带）；体 `{revisions:[{path, op:"put"\|"delete", base_revision, content_hash, size_bytes, blob_id}]}`，批 1..100 | 200 `{status:200, results:[{path,op,status:"accepted",revision}]}`；**批内任一 CAS 冲突 → 整体 409** `{code:"SYNC_REVISION_CONFLICT", message, status:409, results:[…{status:"conflict", current_revision}]}`（已受理项不回滚）；同键重推原样重放已存结果（含当时 200/409） | 400 `INVALID_ARGUMENT`（缺键/键长/批量/op 非法/put 缺 content_hash）、`SYNC_PATH_INVALID`（长度 1..512、绝对路径、反斜杠、`.`/`..`/空段/冒号/控制字符/`.nova` 保留）；409 `SYNC_REVISION_CONFLICT`（不存在路径仅接受 base=0 新建，base>0 冲突 `current_revision:0`） | 默认 240/min/IP | 服务端 `sync.rs:105-152,159-261,278-373`；客户端 `cloud_sync.rs:18-34,54-76`（409 按业务结果解析不走错误路径）；键派生 `cloud.ts:339-349` |
| GET /v1/sync/pull | query `cursor?`（`c{epoch}:{seq}`）、`limit?`（1..500，默认 500） | `{cursor, more:boolean, events:[{seq, device_id, path, op, revision, content_hash, size_bytes, blob_id, created_at}]}`；游标连续性破坏（首条 seq > cursor+1 或日志被 GC 清空且 cursor>0）→ 410 | 400 `SYNC_CURSOR_INVALID`/`INVALID_ARGUMENT`；410 `SYNC_CURSOR_EXPIRED`（转 state 对账） | 默认 | 服务端 `sync.rs:377-461`；客户端 `cloud_sync.rs:79-86`（不传 limit；410 透传 code 由前端转对账 `cloud.ts:386,471-479`） |
| GET /v1/sync/state | — | `{cursor(当前水位), documents:[{path, revision, content_hash, size_bytes, blob_id, tombstone}]}`（全量，无分页） | 401 系列 | 默认 | 服务端 `sync.rs:466-494`；客户端 `cloud_sync.rs:89-92`；对账计划 `cloud.ts:226-255` |
| PUT /v1/sync/blobs/{blob_id} | 原始字节体（客户端以 UTF-8 文本直传，Content-Type application/json 不影响服务端） | 201 `{blob_id, size_bytes, status:"created"}`；同账号已有 → 200 `status:"exists"`（幂等去重） | 400 `INVALID_ARGUMENT`（blob_id 需 8..128 位 `[A-Za-z0-9._:-]` 且无连续点）；413 `BLOB_TOO_LARGE`（content-length 预检 + 流式兜底双闸，`middleware.rs:118-135`） | 默认 | 服务端 `sync.rs:499-561`；客户端 `cloud_sync.rs:95-101`（本地同规则预检 `cloud_sync.rs:37-41`；**未预检大小上限**，见 §4） |
| GET /v1/sync/blobs/{blob_id} | — | 200 原始字节（`application/octet-stream`） | 400 `INVALID_ARGUMENT`；404 `BLOB_NOT_FOUND` | 默认 | 服务端 `sync.rs:564-585`；客户端 `cloud_sync.rs:104-110`（响应体即正文） |

### 2.4 分享域（routes/share.rs）

| method path | 鉴权 | 请求 | 成功响应 | 错误码 | 限流 | 两侧代码 |
|---|---|---|---|---|---|---|
| POST /v1/shares | Bearer | `{path}`（须已同步、非墓碑、blob 非空；路径规则同 push） | 201 `{id(32位hex), path, status:"active"}`；同 path 已有 active → 200 幂等返回既有 id | 400 `INVALID_ARGUMENT`/`SYNC_PATH_INVALID`；404 `NOTE_NOT_SYNCED` | 默认 | 服务端 `share.rs:149-199`；客户端 `share.rs(do_create):36-43`——**UI 入口已撤（T-76），命令保留** |
| GET /v1/shares?path=… | Bearer | query `path` | `{id: string\|null}` | 401 系列 | 默认 | 服务端 `share.rs:208-223`；客户端 `share.rs(do_status):62-72`（前端形状 `lib/share.ts:23-26`） |
| POST /v1/shares/{share_id}/revoke | Bearer+属主 | — | 200 `{id, status:"revoked"}`（active→revoked 终态；重复撤销幂等） | 403 `SHARE_FORBIDDEN`；404 `SHARE_NOT_FOUND`（非法 id 形状同按 404） | 默认 | 服务端 `share.rs:228-256`；客户端 `share.rs(do_revoke):46-59` |
| GET /s/{share_id} | 无（公开页） | — | 200 HTML（ammonia 白名单净化 + CSP `default-src 'none'` + nosniff；只含标题与正文，无用户信息；渲染当前已同步内容）；revoked → 410；不存在/内容已删 → 404 | 404 `SHARE_NOT_FOUND`/`SHARE_CONTENT_GONE`；410 `SHARE_REVOKED`（文案「该分享链接已撤销。」） | 60/min/IP | 服务端 `share.rs:262-310,32-39,103-115`；客户端只拼 URL（`lib/share.ts:11,19-21`），WebView 不打开外链 |

### 2.5 商业化适配层（routes/commerce.rs，全部 Bearer）

客户端权益判定唯一来源 = `GET /v1/entitlements`；展示映射只在 `nova/app/src/lib/account.ts:99-158`（字段直译，任何失败静默 `--`，零付费逻辑散落）。

| method path | 请求 | 成功响应 | 错误码 | 限流 | 两侧代码 |
|---|---|---|---|---|---|
| GET /v1/entitlements | — | `{plan, subscription_status:null\|string, current_period_end:null\|RFC3339, hosted_ai:{enabled, reason:null\|文案}, credits:{balance, period_key("YYYY-MM"), granted, used}}`；pro 到期查询时即时回写 `expired`；pro 惰性月度 grant（2000）在此触发 | 401 系列 | 默认 | 服务端 `commerce.rs:100-165`；客户端 `account.rs:302-324,462-465`、入口 `AccountSection.tsx:65-81` |
| GET /v1/ai/models | — | 裸数组 `[{model, multiplier(float)}]`（服务端下发，客户端不得硬编码） | 401 系列 | 默认 | 服务端 `commerce.rs:204-223`；**客户端未接** |
| POST /v1/ai/proxy | `{model, messages:[…], stream?, request_id}`（`stream` 仅透传，SSE 未接） | 200 上游 JSON 原样透传；计费两段式：锁订阅行→权益门（free/非 active 即 403 不落行）→惰性 grant→余额检查→hold（预扣 50，同 request_id 唯一）→provider→settle 回差入账（公式 `ceil(input/1000 + output×multiplier/1000)`）或 refund 全额返还 | 400 `INVALID_ARGUMENT`/`UNKNOWN_MODEL`；403 `ENTITLEMENT_REQUIRED`、`QUOTA_INSUFFICIENT`（`details:{required,balance}`）；409 `REQUEST_ID_CONFLICT`；502 `UPSTREAM_ERROR`（已 refund 不消耗积分） | 30/min/IP | 服务端 `commerce.rs:227-363,38-40`；**客户端未接**（telemetry 的 `hosted` 取值为 M4+ 占位，`telemetry.rs:77-80`） |

### 2.6 遥测（routes/telemetry.rs）

| method path | 鉴权 | 请求 | 成功响应 | 错误码 | 限流 | 两侧代码 |
|---|---|---|---|---|---|---|
| POST /v1/telemetry/crash | 无 | `{events:[{install_id(UUID形状), ts("YYYY-MM-DDTHH:MM:00Z"), kind, code}]}`，1..=50 条；枚举 `kind∈{rust_panic,js_error,exit}`、`code∈{panic,error,rejection,user_exit,code_exit}`；任一不合规整批拒绝 | 202 `{"accepted": n}`（只落结构化日志，不落库） | 400 `INVALID_ARGUMENT` | 10/min/IP | 服务端 `telemetry.rs:15-18,34-87`；客户端 `telemetry.rs:89-90,249-272`（单条包 events 数组发送；同意门+https 门+事件表校验层层 fail-closed，失败丢弃不重试） |

### 2.7 采样核验（本表 ↔ 代码自抽 3 端点证据）

1. `POST /v1/auth/login` 的 409 设备超限：`nova-server/src/routes/auth.rs:255-258`（`count >= device_limit` → `ApiError::device_limit(devices)`）↔ 错误构造 `nova-server/src/error.rs:101-109`（409 + `details.devices`）↔ 客户端解析 `nova/app/src-tauri/src/account.rs:126-132`。
2. `POST /v1/sync/push` 的幂等重放：`nova-server/src/routes/sync.rs:193-212`（占位行冲突 → 读回 `response` 原样重放）↔ 客户端同键派生 `nova/app/src/lib/sync/cloud.ts:333-349`。
3. `GET /v1/sync/pull` 的 410 语义：`nova-server/src/routes/sync.rs:427-442`（连续性判定 → `sync_cursor_expired`）↔ 错误定义 `nova-server/src/error.rs:184-191` ↔ 客户端转对账 `nova/app/src/lib/sync/cloud.ts:386` + `cloud_sync.rs:78-86`。

## §3 客户端调用面清单

调用分三层：**A = Tauri 命令层（Rust，WebView 经 `invoke`）**；**B = nova-core sidecar RPC 层（Electron 桌面壳，`dispatch.rs` 复用同一实现）**；**C = 渲染层 TS（只编排，不发网络）**。HTTP 实现全部在 `account.rs`/`cloud_sync.rs`/`share.rs`/`telemetry.rs`（层 A/B 共用）。

| # | 调用点（file:line） | 端点 | 归属 | 可达状态 |
|---|---|---|---|---|
| 1 | `nova/app/src-tauri/src/account.rs:328-334`；命令 `account.rs:516-523`；桥 `nova/app/src/lib/backend.ts:1943`；sidecar `nova/app/src-tauri/src/nova-core/dispatch.rs:1489-1493` | POST /v1/auth/register | A+B，UI=`AccountSection.tsx` | ✅ 可达（设置→账号） |
| 2 | `account.rs:336-353`；`backend.ts:1948`；`dispatch.rs:1495-1500` | POST /v1/auth/login | A+B，UI=`AccountSection.tsx` | ✅ 可达；409 超限渲染解绑引导（`lib/account.ts:74-83`） |
| 3 | `account.rs:356-388`；`backend.ts:1958`；`dispatch.rs:1507-1511` | POST /v1/auth/refresh | A+B | ✅ 可达（authed_call 内建 + 设置页显式刷新 + 冷启动静默恢复） |
| 4 | `account.rs:422-434`；`backend.ts:1953`；`dispatch.rs:1502-1505` | POST /v1/auth/logout | A+B | ✅ 可达 |
| 5 | `account.rs:436-446`；`backend.ts:1962,1967`；`dispatch.rs:1513-1522` | GET /v1/auth/devices、DELETE /v1/auth/devices/{id} | A+B，UI=`AccountSection.tsx` | ✅ 可达 |
| 6 | `account.rs:448-458`；`backend.ts:1972,1976`；`dispatch.rs:1524-1532` | POST /v1/account/delete(+/cancel) | A+B，UI=`AccountSection.tsx` | ✅ 可达 |
| 7 | `account.rs:462-465`；`backend.ts:1983-1986`；`dispatch.rs:1539-1542`；接线 `nova/app/src/store.ts:2263` 附近、展示 `lib/account.ts:99-158` | GET /v1/entitlements | A+B，UI=`AccountSection.tsx` | ✅ 可达（设置打开时拉一次，失败静默 `--`） |
| 8 | `nova/app/src-tauri/src/cloud_sync.rs:54-110`；命令 `cloud_sync.rs:175-252`；桥 `backend.ts:2001-2026`；sidecar `dispatch.rs:1546-1568` | POST /v1/sync/push、GET /v1/sync/pull、GET /v1/sync/state、PUT/GET /v1/sync/blobs/{id} | A+B，编排 C=`lib/sync/cloud.ts:405-469` | ✅ 可达（设置→云同步开启后：保存防抖 10s 自动 + 手动同步，`lib/sync/cloudIo.ts:35-73`；账本 `<root>/.nova/cloud-sync.json`） |
| 9 | `nova/app/src-tauri/src/share.rs:36-72`；命令 `share.rs:76-107`；桥 `backend.ts:2034-2044`；前端逻辑 `lib/share.ts`（含测试 `share.test.ts`） | POST /v1/shares、GET /v1/shares?path、POST /v1/shares/{id}/revoke | A+B，UI 入口已撤 | ⛔ **UI 不可达**：DocBar 分享入口已撤（`nova/app/src/components/contextMenu.ts:33`，T-76 条件回归；`share.ts:3` 所指 SharePanel 组件不存在），命令与逻辑保留 |
| 10 | `nova/app/src-tauri/src/telemetry.rs:252-272`（crash）、`:311-325`（常规事件）；渲染侧 `nova/app/src/lib/telemetry.ts` → IPC `telemetry_send`/`telemetry_set_enabled` | POST /v1/telemetry/crash（及遥测事件端点） | A（Rust 直发，不经 IPC 出网） | ⚠️ 缺省 no-op：端点编译期注入，未注入 = 不发送；同意静默默认开（2026-12-15 国内口径；崩溃上报=下次启动弹窗确认） |
| 11 | 未接 | POST /v1/auth/recover/request+confirm、POST /v1/auth/verify-email、POST /v1/auth/devices/unbind/request+confirm、GET /v1/ai/models、POST /v1/ai/proxy、GET /v1/health | — | ❌ 服务端有、客户端无调用（见 §4） |

边界注记：`relayPath`/`piRuntime`（`nova/app/src/lib/piRuntime.ts:78`、`piRuntime.test.ts:308-341`，D-03 已修）属于 **BYOK AI 网关**（用户自配 provider 的 base path 剥离，防双 `/v1`），与官方云 `/v1` 契约无关，勿混入本契约范围。

## §4 差异与缺口清单

字段/形状/错误码逐端点核对结论：**两侧已接端点的字段名、错误码语义、游标与幂等语义全部一致**（§2 表逐列核对）；以下为行为级差异与未接缺口。

### 客户端待办

1. **免登录解绑无 UI**（P1）：服务端 `unbind/request+confirm` 是设备超限 409 的唯一死锁出口（登录被拒后无法进入设备列表页），客户端 `AUTH_DEVICE_LIMIT` 面板只有「登录后解绑」路径。待接 `share.rs` 同款命令 + 账号组 UI。
2. **密码找回无 UI**（P1，随 SMTP 接入必须）：`recover/request+confirm` 未接；SMTP 留空 dev 态用户无法自助找回。
3. **verify-email 无 UI**（P2，随 SMTP 接入必须）：dev 态注册即已验证，生产态注册返回 `email_verified:false` 后客户端无验证路径。
4. **托管 AI 未接**（P3，依赖负责人上游真值）：`/v1/ai/models`、`/v1/ai/proxy` 零调用；权益面板只有展示（D-05 已办），无 AI 调用、无积分消耗反馈。
5. **分享入口回归**（T-76，条件性）：命令/逻辑/URL 拼接齐全，UI 入口随账号功能上线恢复。
6. **blob 上传未预检 100MiB**（P3）：`cloud_blob_put` 以整串文本发送，超限靠服务端 413；`.md` 场景影响小，接大附件/分片时一并处理（同时改 octet-stream 直传字节）。
7. **429 `Retry-After` 头未读**（P3）：客户端只透传错误体文案，无退避重试（现状可接受：不自动重试）。
8. **T-14 三 P3 残留**（台账在案）：异容文件首同步无引导 / 解绑无本地提示 / 钥匙串单条目跨账号串恢复。
9. **`account.api_base` 无设置 UI**：只能手改 `settings.json`（当前定位为配置常量注入，T-16 填真值时确认是否需要入口）。

### 服务端待办（README「待接入」清单照录 + 核对补充）

1. SMTP 发信客户端（lettre）：配置 `MAIL_*` 后当前仅告警不投递（`auth.rs:528-537,655-666`）；dev 态经 console Mailer 发信。
2. 注销到期定时器（`account.rs:72-78` `purge_due_accounts` 已实现，无调度）与同步 GC 定时器（`sync.rs:610-655` `gc_sync` 已实现，无调度）。
3. S3/MinIO/R2 `BlobStore` 实现 + 4MiB 分片上传会话；注销时追加该用户 blob 删除。
4. 多实例共享限流存储、反代真实 IP 透传（现取 ConnectInfo，不信任 XFF，`middleware.rs:172-190`）；同步每设备 60 req/min 限流（暂走全站默认 240/min/IP）。
5. `OpenAiCompatProvider` 真实接线（`ready=false` 运行期 502 不预扣，`state.rs:35-39`、`commerce.rs:257-259`）、SSE 流式透传、hold 崩溃残留对账回收。
6. 订阅 `manual_grant` 管理脚本（现直接改库，SQL 见 README W3 节）。
7. [核对补充] `/v1/sync/state` 全量无分页：大库首同步单响应体偏大，客户端 `reconcileState` 全量载入；接分片前双方注意内存峰值。

### 负责人输入

1. API 域名与分享域名真值（T-16）：回填服务端 `BASE_URL` + 客户端 `account.api_base`/`SHARE_BASE`。
2. 发信通道（SMTP 供值 or 三方 API），决定注册/找回/解绑验证码三条邮件链路何时启用。
3. 托管 AI 真实上游 `NOVA_AI_UPSTREAM_*`（T-68），启用 `/v1/ai/*` 客户端接线波次。
4. 官网形态与官网话术（nova-market 侧资产）。
5. 注册策略确认：现网代码为开放注册 + IP 限流（5/h），如需邀请制/关闭注册需服务端加开关。

## §5 开发态行为

- **SMTP 留空 = dev**：注册直接 `email_verified=true`、不发验证邮件（`auth.rs:116-117`）；找回/解绑验证码经 console Mailer 打印。配置 `MAIL_*` 后经 lettre SMTP 实际投递（`mail.rs` `Mailer::from_config`，465 隐式 TLS/587 STARTTLS/25 明文按端口推导；投递失败仅记 error 不失败请求，2026-12-11 对接批接入）。
- **fake AI provider**：`NOVA_AI_PROVIDER=fake`（默认）编译期内嵌 `fixtures/ai/*.json` 回放，请求头 `x-fake-case` 选 case、status≥500 注入故障测 refund（README W3 节）；`openai_compat` 未接线时 `/v1/ai/proxy` 一律 502 且不预扣。
- **dev JWT_SECRET 告警**：未设 `JWT_SECRET` 时用 `dev-insecure-secret-change-me` 并 warn（`main.rs:18-20`、`config.rs:39`）。
- **本机联调 Postgres**：Windows 服务 `navo-pg`@**54329**（trust 本地认证，集成测试标准入口 `DATABASE_URL=postgres://postgres@127.0.0.1:54329/navo cargo test -- --ignored`，README §测试）；无该服务时 `docker-compose.dev.yml` 映射 **5433**（navo/navo）。客户端默认 `http://127.0.0.1:8787` 直连本机服务端即成闭环。
- **客户端 dev**：服务端 `cargo run` 起在 127.0.0.1:8787 后客户端零配置可用；遥测/crash 端点未注入 = 全静默；分享 UI 无入口。

## §6 验收方式

**服务端**（`nova-server/`，README §测试）：

```bash
cargo test                                   # 单元（无 DB）
DATABASE_URL=postgres://postgres@127.0.0.1:54329/navo cargo test -- --ignored   # 集成（navo-pg@54329）
# 或 Docker：docker compose -f docker-compose.dev.yml up -d 后用 postgres://navo:navo@localhost:5433/navo
```

覆盖：账号全链路（`tests/account_flow.rs`）、同步（幂等/翻页/CAS 409/墓碑 GC 410/blob 上限越权，`tests/sync_flow.rs`）、商业化（权益门/惰性 grant/扣费 refund/重放，`tests/commerce_flow.rs`）、分享（XSS 净化 fixture，`tests/share_flow.rs`）、免登录解绑（`tests/device_unbind_flow.rs`）。

**客户端**（`nova/`，按仓规门禁分级，`nova/CLAUDE.md` §4）：`tsc` ×2 + `node --test`（含 `share.test.ts`、`sync/cloud.test.ts`、`piRuntime.test.ts`）+ Rust 批 `cargo test --test unit <过滤>`（`account`/`cloud_sync`/`share`/`settings` 模块）；批次收官全量；功能批另走独立功能测试 + UIUX 检查 subagent（CLAUDE.md §10/§11）。

**真机全链路**（注册→登录→双设备同步→分享页公开访问）：

1. 起 Postgres（54329 或 5433）→ `cd nova-server && cargo run`（.env 按 `.env.example`）。
2. 客户端 dev 运行 → 设置→账号：注册新邮箱（dev 直接已验证）→ 登录成功。
3. 第二环境（同仓另一份用户目录，产生不同 `device_id`）登录同一账号；在账号 A 开启云同步并编辑保存 → 防抖后自动同步；账号 B 手动「立即同步」→ 双向内容一致、冲突改双端各一处验证 `.conflict-` 双副本。
4. 设备超限：第 6 台登录预期 409 + 解绑引导列表；解绑一台后可登录。
5. 分享：当前 UI 入口已撤（§3#9），以命令/集成测试验证——`share_create`（或 `tests/share_flow.rs`）取得 32 位 id → 浏览器开 `{SHARE_BASE}/s/{id}`（dev 域名占位不解析，本地验证直开 `http://127.0.0.1:8787/s/{id}`）→ 200 渲染正文；服务端撤销后同 URL → 410。
6. 回归底线：全程断网/未登录时本地编辑、AI(BYOK/本地) 全部可用（ADR-042）。

## §7 待负责人裁定（仅列条目）

1. 官网形态：静态页 or 带后端，域名归属。
2. 部署环境：单实例 VPS / 容器平台 / Serverless，决定限流共享存储与 BlobStore 选型。
3. 发信通道：SMTP 供应商 or 三方邮件 API（决定 lettre vs 适配层）。
4. 官网话术：商业化文案口径（nova-market 侧承接）。
5. 注册策略：开放注册（现状） vs 邀请码/审批制。
