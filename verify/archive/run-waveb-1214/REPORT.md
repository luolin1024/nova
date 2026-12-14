# Wave B 功能验收 REPORT（T-109 模型配置 + T-110 Skills 编辑）

- 日期：2026-12-14；执行：FuncTestWaveB（规则10 独立功能测试 subagent）
- 链路：vite :1420 renderer + Electron 壳（desktop out/main 真构建）+ nova-core QA sidecar（NOVA_CORE_CMD=D:/navo-target-qa/debug/nova-core.exe，Wave B Rust 改动重建）
- 隔离：NOVA_HOME=本目录 home/（settings.json 换档演练）；库=本目录 vault/；对话请求打到本地假 OpenAI 端点 :18130（/models + /chat/completions SSE）
- 结果：29/29 PASS

- PASS | AC-M1 上下两区（对话模型/向量模型）+ 只用本机模型开关在位 | 对话模型区=true 向量模型区=true 开关=true
- PASS | AC-M1b 只用本机模型 开关闭环（开→保存→重开保持开） | 重开后=true
- PASS | AC-M1c 只用本机模型 再关回原态（重开=未勾选） | 再关重开=false
- PASS | AC-M2a 连接+模型落 settings.json（含活跃条目） | conn={"id":"cmxmxxjtg","name":"wb-conn-1","base_url":"http://127.0.0.1:18130/v1","api_protocol":"openai"} model=wb-model-a active=mmxmxxk89
- PASS | AC-M2b 重开连接头在位 + 钥匙串 Key 已保存（不要求重填） | header=「wb-conn-1http://127.0.0.1:18130/v1」 key占位=「已保存；留空保持不变」
- PASS | AC-M2c 测试连接走假端点真 HTTP 成功（发现 2 个模型） | msg=「连接成功，服务上有 2 个模型」
- PASS | AC-M3a 第二条模型条目出现并激活（默认徽标） | 默认徽标=true
- PASS | AC-M3b 激活写入 settings.json（active_chat_model_id 指向新条目） | active=mmxmxxmp8 target=mmxmxxmp8
- PASS | AC-M3c 对话真请求走新条目（body.model=wb-target-model，SSE 回包上屏） | path=/v1/chat/completions model_ok=true 上屏=true
- PASS | AC-M3d 请求打到新条目连接的地址（127.0.0.1:18130 + /v1 前缀；回环按 S17③ 免鉴权头） | url=/v1/chat/completions auth=（回环免头）
- PASS | AC-M4a 收起态只显名字+摘要（无行内表单） | row=「wb-model-a思考关 · 不限 设默认 编辑 删除」无表单=true
- PASS | AC-M4b 行内改 thinking/ctx_limit → 收起态摘要更新（思考低 · 16,000字） | row=「wb-model-a思考低 · 16,000字 设默认 编辑 删除」
- PASS | AC-M4c 改动落 settings.json（thinking=low, ctx_limit=16000） | thinking=low ctx=16000
- PASS | AC-M4d 跨刷新保持（重开设置摘要仍 思考低 · 16,000字） | row=「wb-model-a思考低 · 16,000字 设默认 编辑 删除」
- PASS | AC-M6a 内置本地向量卡在位 + 点击进入下载状态机 | 按钮=true 点击后=「内置本地模型  正在下载 14%  默认 下载（约 24 MB）」
- PASS | AC-M6b 远端向量条目可建且绑连接（下拉含 wb-conn-1） | embed={"id":"emxmxxuss","connection_id":"cmxmxxjtg","kind":"embed","model":"bge-m3","thinking":"off","ctx_limit":0} 下拉=["wb-conn-1"]
- PASS | AC-M6c 内置本地卡默认徽标 + 状态文案在位 | card=「内置本地模型  正在下载 31%  默认 下载（约 24 MB）」
- PASS | AC-S1 编辑器打开（文件页签 SKILL.md 等）+ textarea 可改 + 保存成功 | tabs=["SKILL.md","manifest.json","prompts/main.md"] 已保存=true
- PASS | AC-S1b 副本落地（库 .nova/skills/knowledge-link/SKILL.md 含新描述） | copy=true 新描述=true
- PASS | AC-S1c 首次改前快照在位（.snapshots/knowledge-link-<ts>） | snapshots=["knowledge-link-1797232693"]
- PASS | AC-S1d 重开编辑器内容保持 | 保持=true
- PASS | AC-S2 删 name 行保存被拒（toast + 不落盘） | toast=「SKILL.md 校验失败：缺少 frontmatter 或 name，未保存」 盘上仍含name=true
- PASS | AC-S3 新建技能：模板骨架直达编辑 + 改描述保存 + 列表出现新条目 | 模板=true 列表含新描述=true 目录=["wb-test-skill"]
- PASS | AC-S4 弃用副本跟新版：有新版徽标 → 两次确认 → 列表回落内置描述 + 副本删除 | 徽标=true 回落=true 副本已删=true
- PASS | AC-S5 路径注入 ../../etc/passwd 被拒绝 | result=「非法路径：../../etc/passwd」 skills目录=[".snapshots","wb-test-skill"]
- PASS | AC-M5a 旧档案迁移：ai_connections/ai_models 出现（连接+条目） | header=「旧档案迁移http://127.0.0.1:18130/v1」 row=「wb-legacy-chat思考中 · 8,000字 默认 编辑 删除」
- PASS | AC-M5b 钥匙串 Key 仍在（占位=已保存，不要求重填） | 占位=「已保存；留空保持不变」
- PASS | AC-M5c 迁移条目可编辑保存：新结构落盘 + ai_profiles 清空 | conn={"id":"cmxmxxjtg","name":"旧档案迁移","base_url":"http://127.0.0.1:18130/v1","api_protocol":"openai"} chat={"id":"cmxmxxjtg-chat","connection_id":"cmxmxxjtg","kind":"chat","model":"wb-legacy-chat","thinking":"mid","ctx_limit":9000} profiles=[]
- PASS | AC-M5d 原 settings.json 已恢复（ai_connections 在位） | 恢复后 conn0=wb-conn-1

## 证据截图
- 0-boot.png
- m1-toggle-on.png
- m1-zones.png
- m2-fill.png
- m2-reopen.png
- m2-test-conn.png
- m3-dock-chat.png
- m3-entry-active.png
- m4-inline-edit.png
- m4-reopen.png
- m5-migrated.png
- m5-saved.png
- m6-embed-entry.png
- m6-local-download.png
- m6-local-status.png
- s1-editor.png
- s1-reopen.png
- s1-saved.png
- s2-toast.png
- s3-list.png
- s3-new-form.png
- s4-badge.png
- s4-discarded.png
- s5-after-inject.png

## 备注
- 钥匙串为系统级（Windows 凭据管理器，service=Nova）：测试 Key 已在收尾经 UI「清除已保存的 Key」删除；settings.json 已恢复 Phase1 备份。
- 多轮调试运行残留的 13 个测试连接 Key（ai-key:cmxm*）已经真链路探针（scrub-keys.mjs，ai_set_config clear_api_key）全部清除；用户自有凭据（ai-key:default / refresh-token / research-tavily-key）未触碰。
- 内置本地向量模型点击下载后进入状态机（下载中/错误视网络）；验收只要求卡与状态在位，未等待 24MB 全量下载。
