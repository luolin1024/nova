# Wave B UIUX 独立检查（T-109 / T-110）— UiuxWaveB 2026-12-14

**环境**：dev :1420（vite）+ Electron 壳（electron-vite dev，CDP 9223）+ QA sidecar `D:/navo-target-qa/debug/nova-core.exe`；隔离 `NOVA_HOME=verify/run-waveb-1214/uiux-home`（示例库载入为当前库）。窗口 1280×800。驱动：`run-uiux.mjs` / `run-uiux-2.mjs` / `run-uiux-3.mjs` + 探针 `probe-copy.mjs` / `probe-draft.mjs`；观测 `observations*.json`。

**结论**：**2 打回 / 6 建议 / 其余 PASS**。打回项均为真实交互链路复现（截图+代码定位），非文字推断。

---

## 一、AI 模型配置（AiSection，T-109）

### 打回

- **F1 · 新建连接「测试连接」必报错且暴露内部 id** —— 零连接上手主路径断裂。
  复现：＋连接 → 填名称/地址 → ＋模型填模型名 → 测试连接 → 红字 `没有找到模型连接「cmxmzi7rl」`（证据 `r4-draft-test-fail.png`、`r2-test-conn-feedback` 同报错）。根因：`app/src-tauri/src/ai/mod.rs` `test_target()`（Wave B 工作区新增行 ~339-340）在判断草稿分支**之前**无条件 `settings.connection(id).ok_or_else(...)`——未保存（草稿）连接的 id 不在 settings，草稿直测（Later 注明「按连接的草稿直测」）对新连接恒失败；错误文案还把内部 id 直接抛给用户。
  修复方向：显式 `base_url+chat_model`（草稿）时不做 settings 查找（key 回落改为仅对已存连接查钥匙串）；报错文案用连接名，不用 id。

### 建议

- **S1** 连接头收起态只显名字+地址，不显示「N 个模型/默认模型名」——多连接用户展开才能比较；建议头部加轻量 caption。
- **S2** 条目编辑表单「上下文上限」裸显示 `0`，含义（字符数/0=不限）只在 title tooltip；建议单位后缀或 placeholder（收起态摘要「思考关 · 不限」反而更清楚）。
- **S3** 展开向量模型行内编辑器时，第二行（所属连接 select）被滚动视口下缘裁半，不自动滚入（`r2-embed-open.png`）。
- **S4** 「只用本机模型」单个 checkbox 落在两列 Row 的右列起点，视觉孤立悬中（`r4-dialog-footer.png` 底部）；建议右对齐或紧贴标签。
- **S5** Esc 关设置对话框**无提示丢弃**连接/条目/Key 草稿（实测重开后草稿消失）；技能编辑器同场景有双重确认——防丢稿口径不一致。
- **S6** 收起↔展开为条件渲染即时切换（仅边框色有 transition）：无高度动画、无卡顿、表单宽度稳定——不算缺陷，若求「高级感」可加 120ms 高度过渡；另见 S1 弥补收起态信息。

### PASS

- 两区（对话模型/向量模型）边界清晰：节标题灰阶、间距一致、空态引导文案明确（`r2-ai-empty.png`）。
- 连接头/条目行层级：连接卡 → 嵌套凭据表单（bg-paper-deep）→ 条目子卡 → 动作行，三层嵌套仍可读（`r2-conn-filled.png`）；新连接自动展开凭据表单（端点/Key 第一步），上手路径短。
- 条目行收起态「只显名字」达标：名字 + 思考/上下文摘要 + 默认徽标 + 编辑/删除；默认徽标切换（含「取消默认」「设默认」语义对称）清晰（`r2-entry-collapsed.png`、`r2-two-entries.png`、`r2-embed-default.png`）。
- 内置本地卡：默认徽标/下载按钮/就绪提示完整，未配远端时说明文案到位（`r2-embed-builtin.png`）。
- 测试连接反馈位置与用色正确（动作行右侧红色 role=status）；「编辑凭据」「收起」等次级动作统一 text-caption 灰阶，与既有视觉词汇（border-line/rounded-sm/text-caption/shadow）协调。
- 空态引导（零连接）明确「先加一条连接，再挂对话模型」（`r2-ai-empty.png`）。

## 二、技能编辑器（SkillsSection，T-110）

### 打回

- **F2 · 用户新建技能成为「只增不减」的死资产**。
  复现：新建技能 → 「UIUX测试技能」出现在列表顶部（证据 `r3-new-skill-row.png`）——该行**只有「编辑」**：无删除、无启停 checkbox（vault_nova 分支仅渲染 编辑+有新版组）。对照：内置行有 删除+已启用（但删除恒被后端拒，见 S6），installed 行齐全；唯独用户新建/副本行无任何移除或停用入口（「弃用副本跟新版」仅在内置有新版时出现）。用户误建/废弃技能无法通过 UI 移除。
  修复方向：vault_nova 行补「删除副本」（两步确认，复用 confirmDiscard 交互）或至少接入启停 checkbox。

### 建议

- **S7** 内置技能行渲染「删除」按钮，但后端恒拒（`内置技能不可卸载，可在设置里停用`，skills.rs ensure_uninstallable）——点了必报错的按钮建议对 builtin 隐藏或改为「停用」直达；代码注释自认「删了会随下次启动原样回来，不如明说」，但 UI 既没明说也不能删。

### PASS

- 行态信息密度与可读性：名称/v 版本/类型徽标/描述/触发词/拼音别名分行清晰，分隔线节奏一致；「被同名覆盖」遮蔽说明到位（`14-skills-list.png`、`r3-newer-badge.png`）。
- 「有新版」徽标（amber outline pill）+「弃用副本跟新版」两步确认（红字「再点一次确认弃用」）→ 副本删除、行回内置，全程反馈明确（`r3-newer-badge.png` → `r3-discard-confirm.png` → `r3-discarded.png`，磁盘核验副本已删）。
- 编辑器直开（copy-on-edit 幂等）：点「编辑」副本落 `<库>/.nova/skills/<id>` 并直开；页签 SKILL.md / manifest.json / prompts/main.md 切换正常，dirty 页签橙点 + 底部「有未保存的修改」（`r2-editor-open.png`、`r2-editor-tab-main.png`、`r2-editor-dirty.png`）。
- 双重关闭拦截：dirty 点「关闭」出现 amber 提示「未保存的修改将丢弃：再点一次…或保存落盘」（`r2-close-hint.png`）。
- 保存反馈：成功底部状态翻「已保存」；校验失败（清空 frontmatter 保存）toast `SKILL.md 校验失败：缺少 frontmatter 或 name，未保存`，内容未落盘、dirty 态保持（`r2-editor-saved.png`、`r2-save-invalid.png`）。
- 新建直达路径：新建技能 → 表单（名称/描述/创建并编辑）→ 直开编辑器带骨架 frontmatter + `{{query}}/{{citations}}` 占位引导，2 步到位（`r3-new-skill-form.png`、`r3-new-skill-editor.png`）。
- 技能/工作流页签切换正常（WorkflowSection 深审不在本批范围）。

## 三、全局视觉/交互

- PASS 设置双栏体系：左目录（活动项 accent-soft 高亮）+ 右内容 + AI 组顶栏页签 + footer 取消/保存；accent 用色克制（默认徽标/活动页签/焦点环），层级、对齐、间距与全仓视觉词汇一致（`2-settings-open.png`、`r4-dialog-footer.png`）。
- PASS 首启链路：EmptyState 三选一 → 载入示例库（免原生对话框、自动授权）→ 即可用；遥测同意卡默认关闭、显式继续（`0-boot-empty.png`、`1-vault-loaded.png`）。

## 测试数据清理

已清：示例库 `.nova/skills/` 已空（新建技能目录与 knowledge-link 副本已删，脚本内核验）；连接/条目草稿未落盘（保存从未点击，Esc 丢弃实测核验）。`uiux-home/` 整目录为本次隔离产物，dev 杀掉后随批次清除；FuncTest 的同级 `home/`、`vault/` 未触碰。
