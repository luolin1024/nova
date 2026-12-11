# 错误处理规范（2026-12-12，源自静默失败全仓排查）

> 排查报告：`docs/review/2026-12-12-静默失败排查.md`（11 高危/9 中危/低危留档）。
> 本规范治「一类病」而非逐个修。所有新代码与改动必须遵守。

## 病类 B：危险默认值——读失败用假数据继续决策

**规则**：凡默认值会**触发删除/写入/跳过防线**的调用点，禁止 `catch(() => <默认>)`。失败必须中止 + 可见错误。

- refcount/引用数读取失败 → **中止删除**并提示「无法确认引用数，已保留」
- 去重比对读取失败 → 跳过该条比对 + `tracing::warn`（宁重复不静默污染）
- 目录/TOC 解析失败 → 返回 `Option`/错误态让 UI 显示「识别失败」，不显示成「没有目录」

**fail-closed 正例（照这个写）**：`attachments.rs:54` canonicalize 失败即拒绝；`vault.rs:349` 快照行坏整份作废回落全量；`cloud_sync.rs:124` 账本损坏 `.bak` 留档。

## 病类 C：Promise.all 无容错聚合

**规则**：并列拉取的列表类请求，禁止裸 `Promise.all().then(setX)`（一项失败全页空白假象）。统一用 per-item `.catch(() => null)` + 失败项收缩/标错（FileTree 已修口径），或 `Promise.allSettled`。不要为此建 useAsyncData 框架——现有 catch-to-empty 大多工作正常，只治无容错处。

## 病类 D：用户决定的持久化 best-effort

**规则**：丢的不是数据而是**用户的意志**（deny/禁用/token 轮换）——这类写盘失败必须可见：返回 `Res`，失败 `tracing::error!` 并在能力范围内给 UI 反馈。禁止 `let _ = save_user_decision(...)`。
**例外**：清理类 `let _ = remove_file(...)`、遥测发射、best-effort 覆盖层——天然无害，允许（清单见排查报告低危段）。

## 中风险口径

- 列表/详情读取失败与「没有数据」不可区分的 UI（右栏关联/标签条/AI 历史），失败态给「读取失败，点击重试」或至少 console error 可见——失败 ≠ 空状态。
- 僵尸状态机（run 卡 created/running 永不推进）：失败路径的失败必须兜底落库终态。
- 损坏配置回落默认：留档做对了（`.corrupt-*`），补一行 toast 告知用户「设置已重置」。

## 验收

改动错误处理后：跑 `tsc` + 相关 spec（前端-only 免 cargo 全量）；涉及 Rust 决策持久化的跑对应 unit 过滤。
