# W6 迭代静态验收（2026-12-16）

对象：主 checkout 未提交变更面（T-144~T-153，T-154/155 仅 PRD 未动代码）。只读审查；门禁实测：tsc 0 错误、node --test 604/604、cargo test --test unit 578/0（RUSTC_WRAPPER=sccache）。

## 红线核对表

| 红线 | 结论 | 证据 |
|---|---|---|
| 9.2 md 唯一事实源 | PASS | todo.rs 全链（create_bound/set_state/edit/delete/converge）绑定行先写 md 再 index_paths 再 mark_self_write；rewrite_note 注释「todos 是 md 的投影，删 index.db 可重建」（todo.rs:226）；V32 续槽 remind；dispatch todo_create 手动/AI 同路 create_bound + authorize |
| 9.3 AI 写盘 Diff 门 | PASS | 研究闸保留：报告停 waiting_confirmation → DiffView → research_save_report（authorize_root+safe_join+原子写，research.rs:847）；拆解闸删除属 T-146 指令，clarify 停六态内 waiting_confirmation；五处确认门随回合死亡/换绑退场+遮罩可拒=收紧非削弱；AI todo 直写系 T-142 负责人已裁契约，本批未新增旁路 |
| 规则 2 不留尾巴 | PASS | SearchDialog 全删无残留（代码/store/escapeChain/onboarding/e2e 全链清，仅存「自搜索弹窗收编」溯源注释）；无新增 TODO/FIXME；editable()、todo::create 死代码删净；F4 失实注释 8 处对齐 |
| 规则 4 测试基线 | PASS | 基线 595→604 / 568→578，只增不降；被改断言逐条裁定见下 |
| 规则 1 产品定位 | PASS | 抽查：面板 HELP 补 since/until/-/短语；Bots 四卡面全 --nova-* token + aria；编辑卡快捷档/@HH:MM input；失败句柄错误卡可重试；StatusBar 提示条净删 |

被改断言裁定：escapeChain search 层（随功能删）、shortcuts Ctrl+K 语义（T-148）、flipCheckline 签名+@done（T-152）、store.openConversation（T-145）、dueReminder→todoReminder（T-153 已登记口径变更）、piRuntime remind 字段、index.rs TodoLine——均为功能变更合理跟随，无收窄。

## 三笔 cr_proposal 裁定

**a. W6TodoPolish 断言 @2026-12-26→2999-12-26：改得对，接受。** `git log -S` 双向零命中——@2026-12-26 从未进主 checkout 历史，「既有」指 T-151 批内 worktree 基线。语义裁定：测试设 due=2999-12-25+daily，next_due（todo.rs:106，base=max(due,today) 后 succ）算术必得 2999-12-26；@2026-12-26 与被测行为及「取消不动 due」（AC3）矛盾，系笔误修复非弱化。

**b. W6KeysAudit F4 取舍：接受，不补键位。** 指令要的是「一键重建」体验——已由悬空芯片点击（LinksFooter onRecreate）与图谱悬空节点点击承载（recreateNote，落点 pages_folder 对齐）。F4 从未注册，为对齐注释而接死键=新增第二入口，超出 T-149 校验范畴且违按键位纪律；注释对齐消除了失实线索。日后要键位：注册表加一行即可。

**c. W6SearchMerge 短语根修：实现正确，性能无虞，接受。** 索引侧=index.rs:559 tokenize 为 jieba 切词空格拼接（ADR-1）；query_terms 对引号段用同款 jieba 切词后引号包裹 → FTS5 短语=逐 token 相邻匹配，语义精确。边界完备：不闭合/空短语回落旧行为、短语内引号 `""` 转义、纯标点跳过防 MATCH 语法错；MATCH 构造 `(words OR "…") NOT excl` 语法兼容（search.rs:130）。单测钉死连续命中/乱序不命中/term 剥引号。性能：查询侧 O(query) 分段 jieba 与旧整串同量级，索引零改动。

## 打回清单

无 P1/P2 返工项。

## 备忘（主 Agent 收口，非返工）

- P2：verify/e2e/probe-searchmerge.spec.ts 未入库（归档副本已在 verify/archive/searchmerge-1216/；verify/e2e 有 probe-* 入库先例）——提交或删除，二选一。
- P2：澄清问题文本仅存发起面组件态（clarifyQ），换挂载面后问题正文丢失（兜底文案可作答、重启转 failed，恢复路径可用）；建议后续批次把 clarify 随任务持久化到后端。
- P3：flipCheckline isMeta 与 parse_rule 语法不对称（custom:0、weekly 越界值前端当元数据、后端当正文），往返稳定无实害。
