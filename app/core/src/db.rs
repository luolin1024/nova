//! 索引库 `.nova/index.db`：打开、升级前备份、迁移、跨线程共享访问。

use std::collections::HashMap;
use std::fmt::Display;
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};

use rusqlite::{params, Connection, OpenFlags};

use crate::util::{lock, root_key, Res};

const MIGRATION_V1: &str = r#"
CREATE TABLE notes (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  mtime INTEGER NOT NULL,
  size INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE links (
  src_note INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  dst_note INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  target TEXT NOT NULL,
  anchor TEXT NOT NULL
);
CREATE INDEX idx_links_src ON links(src_note);
CREATE INDEX idx_links_dst ON links(dst_note);
CREATE INDEX idx_links_target ON links(target);
CREATE TABLE tags (
  note_id INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  tag TEXT NOT NULL
);
CREATE INDEX idx_tags_note ON tags(note_id);
CREATE INDEX idx_tags_tag ON tags(tag);
"#;

const MIGRATION_V2: &str = r#"
ALTER TABLE notes ADD COLUMN body TEXT NOT NULL DEFAULT '';
ALTER TABLE notes ADD COLUMN tokens TEXT NOT NULL DEFAULT '';
CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(tokens, title);
"#;

const MIGRATION_V3: &str = r#"
CREATE TABLE versions (
  id INTEGER PRIMARY KEY,
  note_path TEXT NOT NULL,
  content TEXT NOT NULL,
  kind TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_versions_note ON versions(note_path, created_at);
"#;

/// `links.dst_note` 改为可空：尚未解析到目标的链接以 NULL 暂存（原实现写 -1，违反外键）；
/// 目标笔记被删时链接也退回 NULL 而不是跟着删（V8 起 `ON DELETE SET NULL`），笔记恢复后能重新接上；
/// `notes.indexed` 标记该行已写入完整正文与 FTS（原型版留下的行没有，会重新索引一次）；
/// 全文索引改为「rowid = 笔记 id」：原型版按 `note_id` 列删除只能全表扫描，每存一篇都要扫过全库词元。
/// 旧行反正要重新索引，这里直接重建成空表。
const MIGRATION_V4: &str = r#"
CREATE TABLE links_new (
  src_note INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  dst_note INTEGER REFERENCES notes(id) ON DELETE CASCADE,
  target TEXT NOT NULL,
  anchor TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (src_note, target)
);
INSERT INTO links_new (src_note, dst_note, target, anchor)
SELECT l.src_note,
       CASE WHEN EXISTS (SELECT 1 FROM notes n WHERE n.id = l.dst_note) THEN l.dst_note END,
       l.target, l.anchor
  FROM links l
 WHERE EXISTS (SELECT 1 FROM notes n WHERE n.id = l.src_note);
DROP TABLE links;
ALTER TABLE links_new RENAME TO links;
CREATE INDEX idx_links_dst ON links(dst_note);
CREATE INDEX idx_links_pending ON links(target) WHERE dst_note IS NULL;
ALTER TABLE notes ADD COLUMN indexed INTEGER NOT NULL DEFAULT 0;
DROP TABLE IF EXISTS notes_fts;
CREATE VIRTUAL TABLE notes_fts USING fts5(tokens, title);
"#;

/// AI（M1b）的表：切片与其全文索引、每篇文档的切片进度、切片向量、会话。
/// 全部可以从 Markdown 重建（会话除外）；向量按模型分开存，`chunk_docs.content_hash` 记着每篇切到哪一版正文。
const MIGRATION_V5: &str = r#"
CREATE TABLE chunks (
  id INTEGER PRIMARY KEY,
  chunk_id TEXT NOT NULL UNIQUE,
  doc_path TEXT NOT NULL,
  heading_path TEXT NOT NULL DEFAULT '',
  ordinal INTEGER NOT NULL,
  text TEXT NOT NULL,
  content_hash TEXT NOT NULL
);
CREATE INDEX idx_chunks_doc ON chunks(doc_path);
CREATE TABLE chunk_docs (
  doc_path TEXT PRIMARY KEY,
  content_hash TEXT NOT NULL
);
CREATE VIRTUAL TABLE chunk_fts USING fts5(tokens, heading);
CREATE TABLE chunk_vectors (
  chunk_id TEXT NOT NULL REFERENCES chunks(chunk_id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vec BLOB NOT NULL,
  PRIMARY KEY (chunk_id, model)
) WITHOUT ROWID;
CREATE INDEX idx_vectors_model ON chunk_vectors(model);
CREATE TABLE ai_conversations (
  id INTEGER PRIMARY KEY,
  vault_root TEXT NOT NULL,
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_conversations_vault ON ai_conversations(vault_root, updated_at);
CREATE TABLE ai_messages (
  id INTEGER PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES ai_conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  cites TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_messages_conversation ON ai_messages(conversation_id, id);
"#;

/// 解析语义收紧（ADR-045：frontmatter / 代码块 / 行内代码里的双链与标签不再识别，纯数字不算标签），
/// 老库全部置为未解析，下次同步按新语义重建链接与标签。正文没变的文件在 AI 侧仍按 content_hash 保留向量。
const MIGRATION_V6: &str = "UPDATE notes SET indexed = 0;";

/// 第二轮解析语义修订（2026-11-27）：标题改为文件名去扩展名，标签要求 `#` 前有空白——
/// 与 ADR-045 的初次口径都不同，全量置为未解析，下次同步重建链接与标签。
const MIGRATION_V7: &str = "UPDATE notes SET indexed = 0;";

/// B3 修复（2026-11-30）：删除目标笔记时，指向它的链接退回「待解析」（`ON DELETE SET NULL`），
/// 笔记恢复（.trash 移回、git 分支、同步盘）后 `resolve_links` 自动接回，不再连链接行一起删掉。
/// V7 及之前被误删的行无从恢复，只能重新解析：`indexed` 置 0，下次同步全量重建链接，表清空重建即可。
const MIGRATION_V8: &str = r#"
DROP TABLE links;
CREATE TABLE links (
  src_note INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  dst_note INTEGER REFERENCES notes(id) ON DELETE SET NULL,
  target TEXT NOT NULL,
  anchor TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (src_note, target)
);
CREATE INDEX idx_links_dst ON links(dst_note);
CREATE INDEX idx_links_pending ON links(target) WHERE dst_note IS NULL;
UPDATE notes SET indexed = 0;
"#;

/// frontmatter 属性计入索引（ADR-047）：`tags:` 计入标签、属性可检索，解析语义再次变化，
/// 全部置为未解析，下次同步按新语义重建链接、标签与全文词元。
const MIGRATION_V9: &str = "UPDATE notes SET indexed = 0;";

/// S7①/②（热路径线性增长）：链接目标解析不再读全库正文找 H1——H1 索引时存成列；
/// AI 侧切片改为「待切片」表驱动：索引时登记待办，检索只处理待办，不再每次全库扫正文。
/// 旧行没有 H1 且待切片表为空，全部置为未解析，下次同步重建（补齐 h1 列并登记待切片）。
const MIGRATION_V10: &str = r#"
ALTER TABLE notes ADD COLUMN h1 TEXT NOT NULL DEFAULT '';
CREATE INDEX idx_notes_title ON notes(title);
CREATE INDEX idx_notes_h1 ON notes(h1);
CREATE TABLE chunk_pending (doc_path TEXT PRIMARY KEY);
UPDATE notes SET indexed = 0;
"#;

/// S12：chunk_id 改内容寻址。旧 id 含 doc_path，改名/移动后这篇笔记的全部切片都变成新的，
/// 向量全部重新生成（云向量模型意味着重新付费）。新 id = blake3(标题路径‖序号‖正文)，与路径无关，
/// doc_path 降级为普通列。迁移保向量：行与向量先原样搬到新表（id / rowid 不变，chunk_fts 跟着成立），
/// 再由 Rust 段（`ai::store::remap_content_addressed_ids`，SQL 算不了 blake3）逐行重算 id、
/// 按映射搬取向量，全部在同一迁移事务里。
const MIGRATION_V11: &str = r#"
CREATE TABLE chunks_new (
  id INTEGER PRIMARY KEY,
  chunk_id TEXT NOT NULL,
  doc_path TEXT NOT NULL,
  heading_path TEXT NOT NULL DEFAULT '',
  ordinal INTEGER NOT NULL,
  text TEXT NOT NULL,
  content_hash TEXT NOT NULL
);
INSERT INTO chunks_new SELECT id, chunk_id, doc_path, heading_path, ordinal, text, content_hash FROM chunks;
CREATE TABLE chunk_vectors_new (
  chunk_id TEXT NOT NULL,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vec BLOB NOT NULL,
  PRIMARY KEY (chunk_id, model)
) WITHOUT ROWID;
INSERT INTO chunk_vectors_new SELECT chunk_id, model, dim, vec FROM chunk_vectors;
CREATE TABLE chunk_vectors_final (
  chunk_id TEXT NOT NULL,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vec BLOB NOT NULL,
  PRIMARY KEY (chunk_id, model)
) WITHOUT ROWID;
CREATE TABLE chunk_remap (old TEXT PRIMARY KEY, new TEXT NOT NULL);
DROP TABLE chunk_vectors;
DROP TABLE chunks;
ALTER TABLE chunks_new RENAME TO chunks;
CREATE INDEX idx_chunks_doc ON chunks(doc_path);
CREATE INDEX idx_chunks_cid ON chunks(chunk_id);
"#;

/// W1 AI Research（PRD `docs/prd/2026-12-04-AI-Research-MVP-PRD.md` 字段表）：研究任务与六态状态机。
/// 子问题、来源卡（含抓取正文，断点续跑报告阶段不必重新抓取）与报告草稿都随任务落库；
/// 全部字段可整行删除，不参与知识库索引。
const MIGRATION_V12: &str = r#"
CREATE TABLE research_tasks (
  id TEXT PRIMARY KEY,
  vault_root TEXT NOT NULL,
  question TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  stage TEXT NOT NULL DEFAULT 'breakdown',
  provider TEXT NOT NULL DEFAULT 'tavily',
  sub_questions TEXT NOT NULL DEFAULT '[]',
  sources TEXT NOT NULL DEFAULT '[]',
  report_draft TEXT NOT NULL DEFAULT '',
  saved_path TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  interrupted INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_research_vault ON research_tasks(vault_root, updated_at);
"#;

/// Projects/Tasks 原生核心 MVP（PRD `docs/prd/2026-12-06-Projects-Tasks-MVP-PRD.md` 五表）：
/// 项目与任务（含一层父子）、任务依赖（防环在应用层）、项目-文档关联（不复制文件，实体仍在知识库）、
/// 项目活动时间线（Rust 命令层在状态变更时写入）。表结构与 PRD 字段表一致，JSON 列默认空数组。
const MIGRATION_V13: &str = r#"
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  vault_root TEXT NOT NULL,
  name TEXT NOT NULL,
  goal TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'planning',
  priority TEXT NOT NULL DEFAULT 'medium',
  start_date TEXT NOT NULL DEFAULT '',
  due_date TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '[]',
  members TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_projects_vault ON projects(vault_root, updated_at);
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  vault_root TEXT NOT NULL,
  project_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'todo',
  priority TEXT NOT NULL DEFAULT 'medium',
  start_date TEXT NOT NULL DEFAULT '',
  due_date TEXT NOT NULL DEFAULT '',
  parent_id TEXT NOT NULL DEFAULT '',
  doc_paths TEXT NOT NULL DEFAULT '[]',
  agent_status TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_tasks_project ON tasks(vault_root, project_id, status);
CREATE INDEX idx_tasks_due ON tasks(vault_root, due_date);
CREATE TABLE task_deps (
  task_id TEXT NOT NULL,
  depends_on TEXT NOT NULL,
  vault_root TEXT NOT NULL,
  PRIMARY KEY (task_id, depends_on)
);
CREATE TABLE project_docs (
  project_id TEXT NOT NULL,
  doc_path TEXT NOT NULL,
  vault_root TEXT NOT NULL,
  PRIMARY KEY (project_id, doc_path)
);
CREATE TABLE project_activity (
  id TEXT PRIMARY KEY,
  vault_root TEXT NOT NULL,
  project_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_activity_project ON project_activity(project_id, created_at);
"#;

/// Work OS 第一闭环（`docs/architecture/work-os.md` §F）：Agent Orchestrator MVP 的三张表。
/// Plan 不独立建表（plan_json 挂 agent_runs，任务书 Plan 字段全含）；artifacts / memories 都是
/// 「知识库 md 文件为事实源 + 登记行」——不建第二事实源。状态变更由 orchestrator.rs 写
/// project_activity（kind='run'）。结构与 §F 字段表一致，JSON 列默认空。
/// 【历史遗留】T-162 五表收缩后此表只读：仅在存量导出（projects::migrate_legacy）中读取，不再写入。

const MIGRATION_V14: &str = r#"
CREATE TABLE agent_runs (
  id TEXT PRIMARY KEY,
  vault_root TEXT NOT NULL,
  project_id TEXT NOT NULL DEFAULT '',
  task_id TEXT NOT NULL DEFAULT '',
  goal TEXT NOT NULL,
  runtime TEXT NOT NULL DEFAULT 'pi',
  model TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'created',
  plan_json TEXT NOT NULL DEFAULT '',
  context_refs_json TEXT NOT NULL DEFAULT '[]',
  steps_json TEXT NOT NULL DEFAULT '[]',
  output_text TEXT NOT NULL DEFAULT '',
  artifact_paths_json TEXT NOT NULL DEFAULT '[]',
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  review_json TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_runs_vault ON agent_runs(vault_root, updated_at);
CREATE INDEX idx_runs_task ON agent_runs(vault_root, task_id);
CREATE TABLE artifacts (
  id TEXT PRIMARY KEY,
  vault_root TEXT NOT NULL,
  run_id TEXT NOT NULL DEFAULT '',
  task_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'md',
  path TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_artifacts_run ON artifacts(vault_root, run_id, created_at);
CREATE TABLE memories (
  id TEXT PRIMARY KEY,
  vault_root TEXT NOT NULL,
  run_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'experience',
  title TEXT NOT NULL,
  body_path TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  confidence REAL NOT NULL DEFAULT 0.5,
  source_refs_json TEXT NOT NULL DEFAULT '[]',
  confirmed_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_memories_vault ON memories(vault_root, updated_at);
"#;

/// Agent Gateway + Claude Code CLI 适配器（PRD docs/prd/2026-12-06-AgentGateway-PRD.md §1）：
/// projects 加仓库关联列。V14 已随 NSIS 安装包发布（HANDOFF §0u），按编号纪律走 V15 新迁移。
const MIGRATION_V15: &str = "ALTER TABLE projects ADD COLUMN repo_path TEXT NOT NULL DEFAULT '';";

/// Automation MVP（PRD `docs/prd/2026-12-07-Automation-MVP-PRD.md` §1 四表）：
/// events（NovaEvent 持久化；vault_root 按 §1 的两条索引设计补列——索引以它为首列）、
/// workflows（定义整体存 definition_json，保存时应用层校验）、workflow_runs（沿 agent_runs 形态，
/// 部分唯一索引 idx_runs_dedup 做同一事件不重复触发同一工作流）、workflow_node_logs
/// （重试每次 attempt 落一行，索引 (run_id, node_id, attempt)）。
const MIGRATION_V16: &str = r#"
CREATE TABLE events (
  id TEXT PRIMARY KEY,
  vault_root TEXT NOT NULL,
  type TEXT NOT NULL,
  source TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  correlation_id TEXT NOT NULL DEFAULT ''
);
CREATE INDEX idx_events_vault ON events(vault_root, timestamp DESC);
CREATE INDEX idx_events_type ON events(vault_root, type, timestamp);
CREATE TABLE workflows (
  id TEXT PRIMARY KEY,
  vault_root TEXT NOT NULL,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  definition_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_workflows_vault ON workflows(vault_root, updated_at);
CREATE TABLE workflow_runs (
  id TEXT PRIMARY KEY,
  vault_root TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  trigger_kind TEXT NOT NULL,
  event_id TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'created',
  current_node TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_wruns_vault ON workflow_runs(vault_root, updated_at);
CREATE UNIQUE INDEX idx_runs_dedup ON workflow_runs(workflow_id, event_id) WHERE event_id <> '';
CREATE TABLE workflow_node_logs (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  node_type TEXT NOT NULL,
  state TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  input_json TEXT NOT NULL DEFAULT '{}',
  output_json TEXT NOT NULL DEFAULT '{}',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_nodelogs_run ON workflow_node_logs(run_id, node_id, attempt);
"#;

/// T-105 学习插件移除（drop_tables 裁定 2026-12-14）：本版本槽原建的资料/掌握度两表已随插件
/// 撤除——建表语句不再下发给任何库（版本槽保留：user_version 已推进，历史迁移不可重排）；
/// 存量两表由 V24 落库清除。
const MIGRATION_V17: &str = "SELECT 1;";

/// Codex 式对话改造（PRD `docs/prd/2026-12-07-ChatReview-PRD.md` §1 V18）：
/// ai_messages.steps（assistant 回答的工具环步骤 JSON，历史消息同样可展开）、
/// agent_runs.conversation_id（对话↔Run 关联；后续批次的 CLI 转交 / 导入 Run 回写）。
const MIGRATION_V18: &str = r#"
ALTER TABLE ai_messages ADD COLUMN steps TEXT NOT NULL DEFAULT '[]';
ALTER TABLE agent_runs ADD COLUMN conversation_id TEXT NOT NULL DEFAULT '';
"#;

/// 任务清单（PRD `docs/prd/2026-12-08-工作模式重构-PRD.md` §0.6 V19）：
/// 库内待办聚合表。source='note' 的行由索引器随该笔记重索引整行重写（note_path+line 定位）；
/// source='ai' 的行（AI 会话创建 / 手动新建）落库即独立存在，索引器不碰。
const MIGRATION_V19: &str = r#"
CREATE TABLE todos (
  id INTEGER PRIMARY KEY,
  note_path TEXT NOT NULL DEFAULT '',
  line INTEGER NOT NULL DEFAULT -1,
  text TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'note',
  due TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_todos_note ON todos(note_path);
"#;

/// 双向链接覆盖索引（FixGraphStream 收口）：度数 top-K 触碰扫描、DISTINCT 边对、候选度数
/// 精算全部走覆盖索引序流式，千万边档图谱冷调从全表扫描档降到亚秒（bench REPORT 登记实测）。
const MIGRATION_V20: &str = r#"
CREATE INDEX IF NOT EXISTS idx_links_pair ON links(src_note, dst_note);
CREATE INDEX IF NOT EXISTS idx_links_pair_rev ON links(dst_note, src_note);
"#;

/// 冷启动③残量：`COUNT(*) WHERE indexed=1` 无索引 = 全表扫描（300k 库 ~1.4s，行含正文与词元），
/// 暖开的对账要跑它。部分索引让对账计数走 2.4MB 的索引序扫描（~20ms）
const MIGRATION_V21: &str = r#"
CREATE INDEX IF NOT EXISTS idx_notes_indexed ON notes(indexed) WHERE indexed=1;
"#;

/// tf-index 早停（容量门⑤收尾，PerfSearch2 交接设计）：term_tf 存「词元 → (文档, tf, dl)」
/// 倒排账目，检索按 (term, tf DESC) 直接取 qualifying 候选、对候选精确打分，替代 FTS
/// 逐行 bm25 的全量展开（300k 内层 170ms / 1M ~1.8s 的根因）。doc_len / term_stats 维护
/// bm25 公式需要的 D 与 avgdl、dl_min/dl_max（做早停界）。df 不建表：查询期 FTS count
/// 即真值（12ms@300k、~40ms@1M），免去每存一篇的 per-term 计数维护。
/// 词键只收「纯 ASCII 字母数字（小写折叠）或 CJK」的词元——其余词形与 unicode61 折叠
/// （去变音符、非 ASCII 大小写）有分歧空间，不建账；查询期遇到即回退原 FTS walk。
const MIGRATION_V22: &str = r#"
CREATE TABLE IF NOT EXISTS term_tf (
  term TEXT NOT NULL,
  tf INTEGER NOT NULL,
  dl INTEGER NOT NULL,
  docid INTEGER NOT NULL,
  PRIMARY KEY (term, tf DESC, docid)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS doc_len (
  docid INTEGER PRIMARY KEY,
  dl INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS term_stats (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  n_row INTEGER NOT NULL,
  total_dl INTEGER NOT NULL,
  dl_min INTEGER NOT NULL,
  dl_max INTEGER NOT NULL
);
"#;

/// T-57 看板列内排序：列内顺位字段（(vault_root, project_id, status) 一列内 0..n 重排）。
/// 存量行按 -rowid 回填 = 最新在前，与原 updated_at DESC 展示序一致；新任务从 0 起追加列尾。
const MIGRATION_V23: &str = r#"
ALTER TABLE tasks ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;
UPDATE tasks SET sort_order = -rowid;
"#;

/// T-105 学习插件移除（drop_tables 裁定 2026-12-14）：存量库里的资料/掌握度两表落库清除；
/// 用户已建学习记录随表删除（负责人裁定接受，插件撤除后无任何读写方）。
const MIGRATION_V24: &str = r#"
DROP TABLE IF EXISTS learning_mastery;
DROP TABLE IF EXISTS learning_materials;
"#;

/// T-111 工作流统一引擎（V_NEXT 占位，合并时主 Agent 统一重编号）：skill_step / mcp_tool / script
/// 三类新节点都存在 workflows.definition_json 里，无 schema 变更——版本槽仅保编号纪律。
const MIGRATION_V_NEXT: &str = "SELECT 1;";
/// T-114 对话级 Agent 模式（V_NEXT 占位，合并时主 Agent 统一重编号——现槽 25 为 T-111 占用）：
/// 会话级运行时；NULL = 跟随设置默认（agent_default_runtime），值域 'pi-sdk' | 系统 agent id
const MIGRATION_V26: &str = "ALTER TABLE ai_conversations ADD COLUMN runtime TEXT;";
/// T-107 A1 消息通道：渠道 peer → 会话映射与回复定位（可重建索引缓存：会话本体在 ai_conversations）
const MIGRATION_V27: &str = r#"
CREATE TABLE msg_peers (
    channel_id TEXT NOT NULL,
    peer TEXT NOT NULL,
    conversation_id INTEGER NOT NULL,
    sender TEXT NOT NULL DEFAULT '',
    reply_json TEXT NOT NULL DEFAULT '',
    last_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (channel_id, peer)
);
CREATE INDEX idx_msg_peers_conv ON msg_peers (channel_id, conversation_id);
"#;
/// T-119 外部智能体连续会话：CLI 会话恢复锚（claude --resume 等）；NULL = 尚未落（首轮）。
/// /fork 的新会话天然 NULL = 新外部会话（不复制 CLI 侧会话）
const MIGRATION_V28: &str = "ALTER TABLE ai_conversations ADD COLUMN agent_session_id TEXT;";
/// T-128 任务回写契约：来源失效的笔记行（路径空/形状非法、来源文件已删除）落 `orphan` 标记——
/// 勾选不再回写 .md、仅更新状态；索引器整行重写自然清零（文件回来了）。
/// 槽位 29 与其他批次并行落地，合并时主 Agent 统一重编号（沿 V_NEXT 占位口径）
const MIGRATION_V29: &str = "ALTER TABLE todos ADD COLUMN orphan INTEGER NOT NULL DEFAULT 0;";
/// T-130③ 任务清单升级：recurrence 重复规则（'' / `daily` / `weekdays` / `weekly:1,3` / `custom:N`，
/// 语法与推进见 todo.rs）、important / urgent 四象限双标记。仅落库项（ai/manual）与孤儿行维护——
/// 笔记行随 .md 重索引整行重写（rewrite_note INSERT 不带这些列 = 恒默认值）。
/// 槽位 30 与其他批次并行落地，合并时主 Agent 统一重编号（沿 V_NEXT 占位口径）
const MIGRATION_V30: &str = r#"
ALTER TABLE todos ADD COLUMN recurrence TEXT NOT NULL DEFAULT '';
ALTER TABLE todos ADD COLUMN important INTEGER NOT NULL DEFAULT 0;
ALTER TABLE todos ADD COLUMN urgent INTEGER NOT NULL DEFAULT 0;
"#;
/// T-142 任务来源契约 v2（负责人 2026-12-16 裁定）：孤儿语义退役——drop V29 的 orphan 列；
/// 存量悬空行（来源笔记已不在 notes 表：外部删除留下的孤儿候选 / 空路径损坏行）一次性收敛
/// 删行（源删则任务删，不靠用户交互触发）。
/// 槽位 31 与其他批次并行落地，合并时主 Agent 统一重编号（沿 V_NEXT 占位口径）
const MIGRATION_V31: &str = r#"
ALTER TABLE todos DROP COLUMN orphan;
DELETE FROM todos WHERE source='note' AND note_path NOT IN (SELECT path FROM notes);
"#;
/// T-153 任务提醒：提醒时刻 `@HH:MM`（md 行尾元数据，缺省 09:00；语义见 todo.rs / projects.ts
/// todoReminderText）。笔记行随 .md 重索引整行重写（rewrite_note 带 remind）。
/// 槽位 32 与其他批次并行落地，合并时主 Agent 统一重编号（沿 V_NEXT 占位口径）
const MIGRATION_V32: &str = "ALTER TABLE todos ADD COLUMN remind TEXT NOT NULL DEFAULT '';";
/// T-152 完成日（md 行尾 `@done:yyyy-mm-dd`，勾选写入/取消摘除）随行落盘的缓存列（UiuxW6 P2-C）
const MIGRATION_V33: &str = "ALTER TABLE todos ADD COLUMN done_at TEXT NOT NULL DEFAULT '';";
/// T-163 消息归档水位：peer 档已转录到的 ai_messages id（append 只进不改；PRD §4——
/// 水位与会话同生共死于 .nova，删库重建后归零，旧 md 档天然保留、新轮继续 append）
const MIGRATION_V34: &str = "ALTER TABLE msg_peers ADD COLUMN last_archived_msg_id INTEGER NOT NULL DEFAULT 0;";
/// T-162 项目卡批：在途派活状态缓存列（'' | '<state>:<agent_task_id>'，按 (note_path, 文本)
/// 重连；投影列——rewrite_note 整行重写时随行搬移，删 .nova 重建即丢 = PRD 可接受损失）。
/// 五表收缩不走这里：存量导出在 Rust 启动段（projects::migrate_legacy）成功后才 DROP（AC6：
/// 导出失败保留旧表只读可重试；新库的五表为空，首启直接清）
/// 槽位 35：与 T-163 并行落地，合并时统一重编号（V34 已被消息批占用）
const MIGRATION_V35: &str = "ALTER TABLE todos ADD COLUMN agent_status TEXT NOT NULL DEFAULT '';";
/// T-156 澄清问题持久化：clarify 问题与回答随研究任务落库（会话域瞬态，沿研究状态通道，
/// 不落 vault md）。发起澄清落 question 并清空 answer，作答落 answer——换挂载面/重启后
/// 问题卡回放（问题+已答状态）。槽位 36：与其他批次并行落地，合并时主 Agent 统一重编号
/// （沿 V_NEXT 占位口径）
const MIGRATION_V36: &str = r#"
ALTER TABLE research_tasks ADD COLUMN clarify_question TEXT NOT NULL DEFAULT '';
ALTER TABLE research_tasks ADD COLUMN clarify_answer TEXT NOT NULL DEFAULT '';
"#;
// T-182 研究任务会话归属：conversation_id = 已落库会话（跨会话隔离渲染的锚），
// session_key = 未落库句柄（首条消息落库后由 research_rebind 收编为 conversation_id）。
// 两列皆空的存量行 = 归属未知（会话流不再渲染；可重新发起研究替代）
const MIGRATION_V37: &str = r#"
ALTER TABLE research_tasks ADD COLUMN conversation_id INTEGER;
ALTER TABLE research_tasks ADD COLUMN session_key TEXT NOT NULL DEFAULT '';
"#;
const MIGRATIONS: &[(i64, &str)] = &[
    (1, MIGRATION_V1),
    (2, MIGRATION_V2),
    (3, MIGRATION_V3),
    (4, MIGRATION_V4),
    (5, MIGRATION_V5),
    (6, MIGRATION_V6),
    (7, MIGRATION_V7),
    (8, MIGRATION_V8),
    (9, MIGRATION_V9),
    (10, MIGRATION_V10),
    (11, MIGRATION_V11),
    (12, MIGRATION_V12),
    (13, MIGRATION_V13),
    (14, MIGRATION_V14),
    (15, MIGRATION_V15),
    (16, MIGRATION_V16),
    (17, MIGRATION_V17),
    (18, MIGRATION_V18),
    (19, MIGRATION_V19),
    (20, MIGRATION_V20),
    (21, MIGRATION_V21),
    (22, MIGRATION_V22),
    (23, MIGRATION_V23),
    (24, MIGRATION_V24),
    (25, MIGRATION_V_NEXT),
    (26, MIGRATION_V26),
    (27, MIGRATION_V27),
    // T-119 槽位 28：与其他批次并行落地，合并时主 Agent 统一重编号（沿 V_NEXT 占位口径）
    (28, MIGRATION_V28),
    (29, MIGRATION_V29),
    (30, MIGRATION_V30),
    // T-142 槽位 31：与其他批次并行落地，合并时主 Agent 统一重编号（沿 V_NEXT 占位口径）
    (31, MIGRATION_V31),
    // T-153 槽位 32：与其他批次并行落地，合并时主 Agent 统一重编号（沿 V_NEXT 占位口径）
    (32, MIGRATION_V32),
    (33, MIGRATION_V33),
    (34, MIGRATION_V34),
    (35, MIGRATION_V35),
    // T-156 槽位 36：与其他批次并行落地，合并时主 Agent 统一重编号（沿 V_NEXT 占位口径）
    (36, MIGRATION_V36),
    // T-182 槽位 37：研究任务会话归属（负责人报障「研究失败卡跨会话泄漏」）
    (37, MIGRATION_V37),
];
const LATEST: i64 = 37;

struct DbHandle {
    root: String,
    conn: Connection,
}

/// 只读连接池上限：检索分片并行需要与分片数一致的读者常驻（短事务复用）；多开的用完即弃
const READ_POOL: usize = 16;

/// 当前知识库的连接。写走 `Arc<Mutex<..>>` 一把锁（写仍串行，调用方按批调用 `with`，批间不持锁）；
/// 读走按库分池的只读连接（S8 读写分离）：库已是 WAL 模式，读不阻塞写——
/// 后台索引 / 保存持有写连接时，搜索、清单、图谱照常返回。查询命令用 `with_read`。
#[derive(Clone, Default)]
pub struct Db {
    write: Arc<Mutex<Option<DbHandle>>>,
    reads: Arc<Mutex<HashMap<String, Vec<Connection>>>>,
    /// 严格只读（nova-mcp 默认）：`with` 一律拒绝，`with_read` 不经写连接引导、直接开只读连接——
    /// 一个「只读」服务不能悄悄建目录、做迁移或备份。
    strict: bool,
}

impl Db {
    pub fn new() -> Self {
        Self::default()
    }

    /// nova-mcp --readonly（默认）：写被拒，读只认「已存在且已是最新版本」的库
    pub fn new_strict() -> Self {
        Self { strict: true, ..Self::default() }
    }

    pub fn is_strict(&self) -> bool {
        self.strict
    }

    /// 在 `root` 的写连接上执行 `f`。连接属于别的库时换成 `root` 的。
    pub fn with<T, E: Display>(&self, root: &str, f: impl FnOnce(&Connection) -> Result<T, E>) -> Res<T> {
        if self.strict {
            return Err("索引库以只读模式打开（nova-mcp 默认）；写入需以 --allow-write 启动 nova-mcp".into());
        }
        let mut slot = lock(&self.write);
        if slot.as_ref().is_none_or(|h| root_key(&h.root) != root_key(root)) {
            *slot = Some(open(root)?);
        }
        let Some(handle) = slot.as_ref() else {
            return Err("索引库不可用".into());
        };
        f(&handle.conn).map_err(|e| e.to_string())
    }

    /// 在 `root` 的只读连接上执行 `f`（S8）。连接按库分池复用（上限 `READ_POOL`）；
    /// 池里没有时先经写连接确保库已建好（迁移与 WAL 就位），再开只读连接。
    /// 严格只读模式跳过引导：直接开只读连接（[`open_read_only_strict`]）。
    pub fn with_read<T, E: Display>(&self, root: &str, f: impl FnOnce(&Connection) -> Result<T, E>) -> Res<T> {
        let mut pooled = lock(&self.reads).get_mut(&root_key(root)).and_then(Vec::pop);
        if pooled.is_none() {
            pooled = Some(if self.strict {
                open_read_only_strict(root)?
            } else {
                self.with(root, |_: &Connection| -> Result<(), String> { Ok(()) })?;
                let path = Path::new(root).join(".nova").join("index.db");
                Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(|e| e.to_string())?
            });
        }
        let conn = pooled.unwrap();
        let out = f(&conn).map_err(|e| e.to_string());
        let mut reads = lock(&self.reads);
        let pool = reads.entry(root_key(root)).or_default();
        if pool.len() < READ_POOL {
            pool.push(conn);
        }
        out
    }

    /// 关掉某库的全部连接（删 .nova 重建等测试场景；Windows 打开中的文件删不掉）。
    /// 下次访问自动重开并迁移
    pub fn close_vault(&self, root: &str) {
        let mut slot = lock(&self.write);
        if slot.as_ref().is_some_and(|h| root_key(&h.root) == root_key(root)) {
            *slot = None;
        }
        lock(&self.reads).remove(&root_key(root));
    }

    /// 并行只读：借出至多 `k` 个只读连接（拥有权交给 `f`，`Connection` 非 Sync 不能共享引用），
    /// `f` 返回后把留在 Vec 里的连接统一归还池。检索分片并行打分用。
    /// 非严格模式先经写连接引导（库已建好、迁移与 WAL 就位），与 [`with_read`] 一致；
    /// 严格只读模式直接逐个开只读连接（[`open_read_only_strict`]）。
    pub fn with_read_par<T, E: Display>(
        &self,
        root: &str,
        k: usize,
        f: impl FnOnce(&mut Vec<Connection>) -> Result<T, E>,
    ) -> Res<T> {
        if !self.strict {
            self.with(root, |_: &Connection| -> Result<(), String> { Ok(()) })?;
        }
        let k = k.min(READ_POOL);
        let mut conns: Vec<Connection> = {
            let mut reads = lock(&self.reads);
            match reads.get_mut(&root_key(root)) {
                Some(pool) => pool.drain(..).collect(),
                None => Vec::new(),
            }
        };
        let path = Path::new(root).join(".nova").join("index.db");
        while conns.len() < k {
            let conn = if self.strict {
                open_read_only_strict(root)?
            } else {
                Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(|e| e.to_string())?
            };
            // 分片内的 top-K 排序走内存临时表，不落盘
            let _ = conn.pragma_update(None, "temp_store", "MEMORY");
            conns.push(conn);
        }
        let out = f(&mut conns);
        let mut reads = lock(&self.reads);
        let pool = reads.entry(root_key(root)).or_default();
        for conn in conns.drain(..) {
            if pool.len() < READ_POOL {
                pool.push(conn);
            }
        }
        out.map_err(|e| e.to_string())
    }
}

/// 只读打开「已存在且已是最新版本」的索引库（nova-mcp --readonly）：
/// 不建目录、不迁移、不备份——库缺失或版本旧时拒绝并提示先用桌面端打开。
pub fn open_read_only_strict(root: &str) -> Res<Connection> {
    let path = Path::new(root).join(".nova").join("index.db");
    if !path.is_file() {
        return Err(format!("索引库不存在：{}。请先用 Nova 桌面端打开该知识库完成首次索引", path.display()));
    }
    if db_version(&path).is_none_or(|v| v < LATEST) {
        return Err(format!("索引库版本过旧：{}。请先用 Nova 桌面端打开该知识库完成升级", path.display()));
    }
    Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(|e| format!("无法只读打开索引库：{e}"))
}

fn open(root: &str) -> Res<DbHandle> {
    config_sqlite();
    let dir = Path::new(root).join(".nova");
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建索引目录：{e}"))?;
    // 改名与迁移都要动原库：之前先留备份。原库已是最新版本时不留。
    let existing = [dir.join("index.db"), dir.join("nova.db")].into_iter().find(|p| p.is_file());
    if let Some(src) = &existing {
        if db_version(src).is_none_or(|v| v < LATEST) {
            backup(src, &dir.join("index.db.bak"))?;
        }
    }
    promote_legacy_db(&dir)?;
    let conn = Connection::open(dir.join("index.db")).map_err(|e| e.to_string())?;
    init(&conn)?;
    Ok(DbHandle { root: root.to_string(), conn })
}

/// SQLite 全局内存记账（memstatus 默认开）把所有分配串在一把全局 mutex 上：多读者并行
/// （检索分片 16 线程）被它完全串行化，16 分片 ≈ 单线程 × 16。关掉后分配不再过全局锁，
/// 仅失去 sqlite3_memory_* 统计（无人使用）。必须在首个连接打开前执行一次；
/// 已初始化过（返回 1=MISUSE）则静默跳过，行为退回单线程当量，不损正确性。
fn config_sqlite() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let rc = unsafe { rusqlite::ffi::sqlite3_config(rusqlite::ffi::SQLITE_CONFIG_MEMSTATUS, 0) };
        if rc != 0 && rc != 1 {
            tracing::warn!("sqlite3_config memstatus off 失败：rc={rc}");
        }
    });
}

/// 数据库当前的 schema 版本；打不开（损坏）时为 None
fn db_version(path: &Path) -> Option<i64> {
    config_sqlite();
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    conn.query_row("PRAGMA user_version", [], |r| r.get(0)).ok()
}

// ---------- ai_conversations 的外部 agent 会话锚（T-119；SQL 独立于 ai 模块，供 agent_task 调用） ----------

/// 会话的外部 agent 会话恢复锚（T-119）：None = 尚未落（首轮 / 内置 pi）
pub fn conversation_agent_session(conn: &Connection, id: i64) -> Res<Option<String>> {
    conn.query_row("SELECT agent_session_id FROM ai_conversations WHERE id = ?1", [id], |r| r.get::<_, Option<String>>(0))
        .or_else(|e| match e {
            rusqlite::Error::QueryReturnedNoRows => Ok(None),
            e => Err(e.to_string()),
        })
}

/// 回写外部 agent 会话恢复锚（T-119）：每轮成功后由 agent_task 执行线程调用；None 清空
pub fn conversation_set_agent_session(conn: &Connection, id: i64, session_id: Option<&str>) -> Res<()> {
    conn.execute("UPDATE ai_conversations SET agent_session_id = ?2 WHERE id = ?1", params![id, session_id])
        .map_err(|e| e.to_string())?;
    Ok(())
}


/// 升级前备份，只保留最近一份（ADR-029 的 `index.db.bak`）。优先 `VACUUM INTO`：副本一致，
/// 且带上 WAL 里尚未落盘的事务；原库在此之后才被改动。迁移各自在一个事务里，失败即回滚。
fn backup(src: &Path, dst: &Path) -> Res<()> {
    let _ = fs::remove_file(dst);
    let name = dst.to_string_lossy().replace('\'', "''");
    let snapshot = |src: &Path| -> rusqlite::Result<()> {
        let conn = Connection::open_with_flags(src, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        conn.execute_batch(&format!("VACUUM INTO '{name}'"))
    };
    if snapshot(src).is_err() {
        let _ = fs::remove_file(dst);
        fs::copy(src, dst).map_err(|e| format!("备份索引库失败：{e}"))?;
    }
    Ok(())
}

/// PRAGMA 与迁移
pub(crate) fn init(conn: &Connection) -> Res<()> {
    for (name, value) in [
        ("foreign_keys", "ON"),
        ("journal_mode", "WAL"),
        ("synchronous", "NORMAL"),
        ("temp_store", "MEMORY"),
    ] {
        conn.pragma_update(None, name, value).map_err(|e| e.to_string())?;
    }
    let mut version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    for (target, sql) in MIGRATIONS {
        if version < *target {
            // V22 的 tf-index 回填按批提交（1M 库亿级 posting 放一个事务会把 WAL 撑到几十 GB，
            // 事务内 WAL 也无法 checkpoint）。整体幂等：建表 IF NOT EXISTS、回填先清后填；
            // user_version 留在旧值，全部填完才落 22——中途被杀，下次 open 自动重走。
            // 代价：重走会再做一次迁移前备份（open 里的 VACUUM INTO），中断场景可接受。
            if *target == 22 {
                let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
                conn.execute_batch(sql).map_err(|e| format!("索引库迁移 {target} 失败：{e}"))?;
                tx.commit().map_err(|e| e.to_string())?;
                crate::index::backfill_tf(conn).map_err(|e| format!("索引库迁移 22 的 tf-index 回填失败：{e}"))?;
                conn.pragma_update(None, "user_version", target).map_err(|e| e.to_string())?;
                version = *target;
                continue;
            }
            let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
            conn.execute_batch(sql).map_err(|e| format!("索引库迁移 {target} 失败：{e}"))?;
            // V11 的切片 id 重算要在同一事务里做（S12 保向量；SQL 算不了 blake3）
            if *target == 11 {
                crate::ai::store::remap_content_addressed_ids(conn)
                    .map_err(|e| format!("索引库迁移 11 的切片重编失败：{e}"))?;
            }
            conn.pragma_update(None, "user_version", target).map_err(|e| e.to_string())?;
            tx.commit().map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// 首次打开：原型版留下的 `nova.db` 换名为 `index.db`（连同 WAL / SHM），历史版本数据得以保留
fn promote_legacy_db(dir: &Path) -> Res<()> {
    let old = dir.join("nova.db");
    let new = dir.join("index.db");
    if !old.exists() || new.exists() {
        return Ok(());
    }
    fs::rename(&old, &new).map_err(|e| format!("无法迁移旧索引库 nova.db：{e}"))?;
    for suffix in ["-wal", "-shm"] {
        let from = dir.join(format!("nova.db{suffix}"));
        if from.exists() {
            let _ = fs::rename(&from, dir.join(format!("index.db{suffix}")));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// T-119：agent_session_id 列随迁移就位，读写回环 + 会话缺席时读 None（不报错）
    #[test]
    fn agent_session_anchor_roundtrips() {
        let dir = crate::util::test_dir("db-agent-session");
        let root = dir.to_string_lossy().into_owned();
        let db = Db::new();
        let (cid, none): (i64, Option<String>) = db
            .with(&root, |c| {
                let now = crate::util::now_secs();
                c.execute(
                    "INSERT INTO ai_conversations (vault_root, title, created_at, updated_at) VALUES (?1, '会话', ?2, ?2)",
                    params![root, now],
                )
                .map_err(|e| e.to_string())?;
                let id = c.last_insert_rowid();
                Ok::<(i64, Option<String>), String>((id, crate::db::conversation_agent_session(c, id)?))
            })
            .unwrap();
        assert_eq!(none, None, "首轮无锚");
        db.with(&root, |c| crate::db::conversation_set_agent_session(c, cid, Some("abc-123"))).unwrap();
        let anchor = db.with(&root, |c| crate::db::conversation_agent_session(c, cid)).unwrap();
        assert_eq!(anchor.as_deref(), Some("abc-123"), "轮末回写的锚可读回");
        // /fork 语义（新行天然 NULL）与清空路径
        let fresh: Option<String> = db
            .with(&root, |c| {
                c.execute(
                    "INSERT INTO ai_conversations (vault_root, title, created_at, updated_at) VALUES (?1, 'Fork', 1, 1)",
                    params![root],
                )
                .map_err(|e| e.to_string())?;
                crate::db::conversation_agent_session(c, c.last_insert_rowid())
            })
            .unwrap();
        assert_eq!(fresh, None, "新会话天然无锚 = 新外部会话");
        db.with(&root, |c| crate::db::conversation_set_agent_session(c, cid, None)).unwrap();
        assert_eq!(db.with(&root, |c| crate::db::conversation_agent_session(c, cid)).unwrap(), None, "置空 = 解绑");
    }

    fn scalar(path: &Path, sql: &str) -> i64 {
        let conn = Connection::open(path).unwrap();
        conn.query_row(sql, [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn legacy_db_is_backed_up_promoted_and_migrated() {
        let dir = crate::util::test_dir("db-legacy");
        let nova = dir.join(".nova");
        fs::create_dir_all(&nova).unwrap();
        {
            // 原型版留下的库：user_version = 3，未解析的链接写成 -1
            let conn = Connection::open(nova.join("nova.db")).unwrap();
            for (_, sql) in &MIGRATIONS[..3] {
                conn.execute_batch(sql).unwrap();
            }
            conn.pragma_update(None, "user_version", 3).unwrap();
            conn.pragma_update(None, "foreign_keys", "OFF").unwrap();
            let note = "INSERT INTO notes (id, path, title, mtime, size, content_hash, created_at, updated_at) VALUES (?1, ?2, ?3, 1, 2, 'h', 1, 1)";
            conn.execute(note, ["1", "a.md", "A"]).unwrap();
            conn.execute(note, ["2", "b.md", "B"]).unwrap();
            conn.execute("INSERT INTO links (src_note, dst_note, target, anchor) VALUES (1, -1, 'B', 'B')", []).unwrap();
            conn.execute("INSERT INTO versions (note_path, content, kind, created_at) VALUES ('a.md', 'old body', '手动', 1)", []).unwrap();
        }

        let root = dir.to_string_lossy().into_owned();
        let db = Db::new();
        let version: i64 = db.with(&root, |c| c.query_row("PRAGMA user_version", [], |r| r.get(0))).unwrap();
        assert_eq!(version, LATEST);
        assert!(nova.join("index.db").exists() && !nova.join("nova.db").exists());

        // 备份是升级前的原样
        let bak = nova.join("index.db.bak");
        assert!(bak.exists());
        assert_eq!(scalar(&bak, "PRAGMA user_version"), 3);
        assert_eq!(scalar(&bak, "SELECT COUNT(*) FROM versions"), 1);
        assert_eq!(scalar(&bak, "SELECT dst_note FROM links"), -1);

        // 历史版本保留；旧库的行要重新索引一次
        let versions: i64 = db.with(&root, |c| c.query_row("SELECT COUNT(*) FROM versions", [], |r| r.get(0))).unwrap();
        assert_eq!(versions, 1);
        let indexed: i64 = db.with(&root, |c| c.query_row("SELECT indexed FROM notes WHERE id = 1", [], |r| r.get(0))).unwrap();
        assert_eq!(indexed, 0);

        // -1 的旧链接随 V8 清空重建（V8 起删目标退回 NULL，误删过的行只能随全量重新索引找回来）
        let links: i64 = db.with(&root, |c| c.query_row("SELECT COUNT(*) FROM links", [], |r| r.get(0))).unwrap();
        assert_eq!(links, 0);

        // 全文索引重建为 rowid 版：不再有 note_id 列
        let cols: Vec<String> = db
            .with(&root, |c| {
                let mut stmt = c.prepare("PRAGMA table_info(notes_fts)")?;
                let rows = stmt.query_map([], |r| r.get::<_, String>(1))?;
                rows.collect()
            })
            .unwrap();
        assert_eq!(cols, ["tokens", "title"]);

        // 已是最新版本：再次打开不重复备份
        fs::remove_file(&bak).unwrap();
        let again = Db::new().with(&root, |c| c.query_row("SELECT COUNT(*) FROM notes", [], |r| r.get::<_, i64>(0))).unwrap();
        assert_eq!(again, 2);
        assert!(!bak.exists());
    }

    /// B3 回归：升级到 V8 后，`links.dst_note` 的外键动作是 SET NULL（删目标笔记时链接退回待解析，不再跟着删）
    #[test]
    fn v8_rebuilds_links_with_set_null_on_target_delete() {
        let dir = crate::util::test_dir("db-v8");
        let nova = dir.join(".nova");
        fs::create_dir_all(&nova).unwrap();
        {
            // 一个 V7 的库：a.md 里有一条已解析的链接指向 b.md
            let conn = Connection::open(nova.join("index.db")).unwrap();
            for (_, sql) in &MIGRATIONS[..7] {
                conn.execute_batch(sql).unwrap();
            }
            conn.pragma_update(None, "user_version", 7).unwrap();
            let note_row =
                "INSERT INTO notes (id, path, title, mtime, size, content_hash, created_at, updated_at, indexed) VALUES (?1, ?2, ?3, 1, 2, 'h', 1, 1, 1)";
            conn.execute(note_row, ["1", "b.md", "B"]).unwrap();
            conn.execute(note_row, ["2", "a.md", "A"]).unwrap();
            conn.execute("INSERT INTO links (src_note, dst_note, target, anchor) VALUES (2, 1, 'B', '')", []).unwrap();
        }

        let root = dir.to_string_lossy().into_owned();
        let db = Db::new();
        let version: i64 = db.with(&root, |c| c.query_row("PRAGMA user_version", [], |r| r.get(0))).unwrap();
        assert_eq!(version, LATEST, "V7 的库升到最新；V9 只重置 indexed，links 表结构沿 V8");
        let on_delete: String = db
            .with(&root, |c| {
                c.query_row("SELECT on_delete FROM pragma_foreign_key_list('links') WHERE \"from\" = 'dst_note'", [], |r| r.get(0))
            })
            .unwrap();
        assert_eq!(on_delete, "SET NULL", "dst_note 删目标时退回 NULL");
        // 表结构沿用 V4 的主键与索引
        let indexes: Vec<String> = db
            .with(&root, |c| {
                let mut stmt = c.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'links' ORDER BY name")?;
                let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
                rows.collect()
            })
            .unwrap();
        assert!(indexes.iter().any(|n| n == "idx_links_dst") && indexes.iter().any(|n| n == "idx_links_pending"), "{indexes:?}");
    }

    /// ADR-047：升级到 V9 后全量置为未解析，下次同步按新语义重建标签与属性索引
    #[test]
    fn v9_marks_all_notes_for_reindex() {
        let dir = crate::util::test_dir("db-v9");
        let nova = dir.join(".nova");
        fs::create_dir_all(&nova).unwrap();
        {
            // 一个 V8 的库：两行都已索引
            let conn = Connection::open(nova.join("index.db")).unwrap();
            for (_, sql) in &MIGRATIONS[..8] {
                conn.execute_batch(sql).unwrap();
            }
            conn.pragma_update(None, "user_version", 8).unwrap();
            let note_row =
                "INSERT INTO notes (id, path, title, mtime, size, content_hash, created_at, updated_at, indexed) VALUES (?1, ?2, ?3, 1, 2, 'h', 1, 1, 1)";
            conn.execute(note_row, ["1", "a.md", "A"]).unwrap();
            conn.execute(note_row, ["2", "b.md", "B"]).unwrap();
        }

        let root = dir.to_string_lossy().into_owned();
        let db = Db::new();
        let version: i64 = db.with(&root, |c| c.query_row("PRAGMA user_version", [], |r| r.get(0))).unwrap();
        assert_eq!(version, LATEST, "V7 的库一路升到最新（V8 结构、V9/V10 只重置 indexed）");
        let (count, indexed): (i64, i64) =
            db.with(&root, |c| c.query_row("SELECT COUNT(*), SUM(indexed) FROM notes", [], |r| Ok((r.get(0)?, r.get(1)?)))).unwrap();
        assert_eq!((count, indexed), (2, 0), "V9/V10 后全部待重建");
    }

    /// S7①/②：升级到 V10 后有 h1 列（带索引）与待切片表，全部笔记置为未解析以补齐 H1
    #[test]
    fn v10_adds_h1_column_and_chunk_pending() {
        let dir = crate::util::test_dir("db-v10");
        let nova = dir.join(".nova");
        fs::create_dir_all(&nova).unwrap();
        {
            let conn = Connection::open(nova.join("index.db")).unwrap();
            for (_, sql) in &MIGRATIONS[..9] {
                conn.execute_batch(sql).unwrap();
            }
            conn.pragma_update(None, "user_version", 9).unwrap();
            let note_row =
                "INSERT INTO notes (id, path, title, mtime, size, content_hash, created_at, updated_at, indexed) VALUES (?1, ?2, ?3, 1, 2, 'h', 1, 1, 1)";
            conn.execute(note_row, ["1", "a.md", "A"]).unwrap();
        }
        let root = dir.to_string_lossy().into_owned();
        let db = Db::new();
        let version: i64 = db.with(&root, |c| c.query_row("PRAGMA user_version", [], |r| r.get(0))).unwrap();
        assert_eq!(version, LATEST);
        let (h1, pending): (i64, i64) = db
            .with(&root, |c| {
                c.query_row(
                    "SELECT (SELECT COUNT(*) FROM pragma_index_info('idx_notes_h1')), (SELECT COUNT(*) FROM chunk_pending)",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
            })
            .unwrap();
        assert_eq!((h1, pending), (1, 0), "h1 列带索引；待切片表为空");
        let indexed: i64 = db.with(&root, |c| c.query_row("SELECT SUM(indexed) FROM notes", [], |r| r.get(0))).unwrap();
        assert_eq!(indexed, 0, "旧行没有 H1：全部待重建一次以补齐");
    }

    /// S8 读写分离：写事务进行中，只读连接照常返回（读不阻塞写）；提交后读到新状态
    #[test]
    fn reads_do_not_block_on_an_open_write_transaction() {
        let dir = crate::util::test_dir("db-read-split");
        let root = dir.to_string_lossy().into_owned();
        let db = Db::new();
        db.with(&root, |c| {
            c.execute(
                "INSERT INTO notes (path, title, mtime, size, content_hash, created_at, updated_at) VALUES ('a.md', 'a', 0, 0, '', 0, 0)",
                [],
            )
        })
        .unwrap();
        // 预热读池：读取不再经写连接
        let warm: i64 = db.with_read(&root, |c| c.query_row("SELECT COUNT(*) FROM notes", [], |r| r.get(0))).unwrap();
        assert_eq!(warm, 1);

        let db2 = db.clone();
        let root2 = root.clone();
        let writer = std::thread::spawn(move || {
            db2.with(&root2, |c| {
                let tx = c.unchecked_transaction()?;
                tx.execute(
                    "INSERT INTO notes (path, title, mtime, size, content_hash, created_at, updated_at) VALUES ('b.md', 'b', 0, 0, '', 0, 0)",
                    [],
                )?;
                // 模拟后台索引持锁的窗口
                std::thread::sleep(std::time::Duration::from_millis(400));
                tx.commit()
            })
        });
        std::thread::sleep(std::time::Duration::from_millis(120));
        let started = std::time::Instant::now();
        let during: i64 = db.with_read(&root, |c| c.query_row("SELECT COUNT(*) FROM notes", [], |r| r.get(0))).unwrap();
        assert!(
            started.elapsed() < std::time::Duration::from_millis(360),
            "写事务进行中读取不应等写锁（实际 {:?}）",
            started.elapsed()
        );
        assert_eq!(during, 1, "读到的是提交前的快照");
        writer.join().unwrap().unwrap();
        let after: i64 = db.with_read(&root, |c| c.query_row("SELECT COUNT(*) FROM notes", [], |r| r.get(0))).unwrap();
        assert_eq!(after, 2, "提交后的读取看到新行");

        // 只读连接写不进去：两面在连接层隔离
        let ro = db.with_read(&root, |c| c.execute("DELETE FROM notes WHERE path = 'a.md'", []).map_err(|e| e.to_string()));
        assert!(ro.is_err(), "with_read 的连接是只读的");
    }

    /// S12：升级到 V11 后切片 id 重算为内容寻址（不含 doc_path），向量按内容映射保留，rowid（FTS 依赖）不变
    #[test]
    fn v11_recomputes_chunk_ids_as_content_addressed_and_keeps_vectors() {
        let dir = crate::util::test_dir("db-v11");
        let nova = dir.join(".nova");
        fs::create_dir_all(&nova).unwrap();
        {
            // 一个 V10 的库：一篇文档两个切片（旧 id 含 doc_path），两个模型各有向量
            let conn = Connection::open(nova.join("index.db")).unwrap();
            for (_, sql) in &MIGRATIONS[..10] {
                conn.execute_batch(sql).unwrap();
            }
            conn.pragma_update(None, "user_version", 10).unwrap();
            conn.execute(
                "INSERT INTO notes (path, title, mtime, size, content_hash, created_at, updated_at, indexed) VALUES ('a.md', 'a', 0, 0, 'h', 0, 0, 1)",
                [],
            )
            .unwrap();
            let chunk_row =
                "INSERT INTO chunks (chunk_id, doc_path, heading_path, ordinal, text, content_hash) VALUES (?1, 'a.md', ?2, ?3, ?4, 'c')";
            conn.execute(chunk_row, rusqlite::params!["旧id-0", "甲", 0, "第一段正文"]).unwrap();
            conn.execute(chunk_row, rusqlite::params!["旧id-1", "甲 > 小节", 1, "第二段正文"]).unwrap();
            let blob = |xs: [f32; 2]| -> Vec<u8> { xs.iter().flat_map(|x| x.to_le_bytes()).collect() };
            for model in ["m1", "m2"] {
                conn.execute(
                    "INSERT INTO chunk_vectors (chunk_id, model, dim, vec) VALUES ('旧id-0', ?1, 2, ?2)",
                    rusqlite::params![model, blob([1.0, 0.5])],
                )
                .unwrap();
                conn.execute(
                    "INSERT INTO chunk_vectors (chunk_id, model, dim, vec) VALUES ('旧id-1', ?1, 2, ?2)",
                    rusqlite::params![model, blob([0.25, 2.0])],
                )
                .unwrap();
            }
            conn.execute("INSERT INTO chunk_fts (rowid, tokens, heading) VALUES (1, 'token', '甲')", []).unwrap();
        }
        let root = dir.to_string_lossy().into_owned();
        let db = Db::new();
        let version: i64 = db.with(&root, |c| c.query_row("PRAGMA user_version", [], |r| r.get(0))).unwrap();
        assert_eq!(version, LATEST);

        // id 已按内容重算；行 id（rowid）不变
        let rows: Vec<(i64, String, String, i64)> = db
            .with(&root, |c| {
                let mut stmt = c.prepare("SELECT id, chunk_id, heading_path, ordinal FROM chunks ORDER BY id")?;
                let rows =
                    stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, i64>(3)?)))?;
                rows.collect::<rusqlite::Result<Vec<_>>>()
            })
            .unwrap();
        let expected: Vec<(i64, String, String, i64)> = [0usize, 1]
            .iter()
            .map(|&i| {
                let (heading, ordinal, text) = [("甲", 0, "第一段正文"), ("甲 > 小节", 1, "第二段正文")][i];
                (i as i64 + 1, crate::ai::chunk::chunk_id(heading, ordinal, text), heading.to_string(), ordinal as i64)
            })
            .collect();
        assert_eq!(rows, expected, "chunk_id 已是内容寻址，行 id 不变");

        // 向量按映射保留：内容、模型与条数都与迁移前一致（条目相同，顺序按内容 id 排）
        let mut vectors: Vec<(String, String)> = db
            .with(&root, |c| {
                let mut stmt = c.prepare("SELECT chunk_id, model FROM chunk_vectors ORDER BY model, chunk_id")?;
                let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
                rows.collect::<rusqlite::Result<Vec<_>>>()
            })
            .unwrap();
        vectors.sort();
        let new0 = expected[0].1.clone();
        let new1 = expected[1].1.clone();
        let mut want = vec![
            (new0.clone(), "m1".to_string()),
            (new1.clone(), "m1".to_string()),
            (new0, "m2".to_string()),
            (new1, "m2".to_string()),
        ];
        want.sort();
        assert_eq!(vectors, want, "两个模型的向量都在，旧的 id 已换成内容 id");
        let dims: (i64, i64) =
            db.with(&root, |c| c.query_row("SELECT COUNT(*), SUM(dim) FROM chunk_vectors", [], |r| Ok((r.get(0)?, r.get(1)?)))).unwrap();
        assert_eq!(dims, (4, 8));

        // FTS 的 rowid 仍对得上切片行 id；行内正文原样
        let fts: (i64, i64) = db
            .with(&root, |c| c.query_row("SELECT COUNT(*), (SELECT COUNT(*) FROM chunk_fts f JOIN chunks c ON c.id = f.rowid)", [], |r| Ok((r.get(0)?, r.get(1)?))))
            .unwrap();
        assert_eq!(fts, (1, 1), "chunk_fts 不动，rowid 仍连得上");
        let text: String = db.with(&root, |c| c.query_row("SELECT text FROM chunks WHERE id = 1", [], |r| r.get(0))).unwrap();
        assert_eq!(text, "第一段正文", "正文原样保留");
    }

    /// W1：升级到 V12 后有研究任务表（六态状态机），行按库索引；旧库数据不受影响
    #[test]
    fn v12_adds_research_tasks_table() {
        let dir = crate::util::test_dir("db-v12");
        let nova = dir.join(".nova");
        fs::create_dir_all(&nova).unwrap();
        {
            let conn = Connection::open(nova.join("index.db")).unwrap();
            for (_, sql) in &MIGRATIONS[..11] {
                conn.execute_batch(sql).unwrap();
            }
            conn.pragma_update(None, "user_version", 11).unwrap();
            conn.execute("INSERT INTO notes (path, title, mtime, size, content_hash, created_at, updated_at) VALUES ('a.md', 'a', 0, 0, 'h', 0, 0)", []).unwrap();
        }
        let root = dir.to_string_lossy().into_owned();
        let db = Db::new();
        let version: i64 = db.with(&root, |c| c.query_row("PRAGMA user_version", [], |r| r.get(0))).unwrap();
        assert_eq!(version, LATEST);
        let (cols, notes): (i64, i64) = db
            .with(&root, |c| {
                c.query_row(
                    "SELECT (SELECT COUNT(*) FROM pragma_table_info('research_tasks')), (SELECT COUNT(*) FROM notes)",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
            })
            .unwrap();
        assert_eq!(cols, 18, "research_tasks 全字段就位（含 T-156 澄清两列 + T-182 会话归属两列）：{cols}");
        assert_eq!(notes, 1, "既有数据不动");
        // 状态列只存六态：插入非法状态由应用层挡，表层只管字段齐
        db.with(&root, |c| {
            c.execute(
                "INSERT INTO research_tasks (id, vault_root, question, created_at, updated_at) VALUES ('r1', ?1, '问', 1, 1)",
                [&root],
            )
        })
        .unwrap();
        let (state, stage): (String, String) =
            db.with(&root, |c| c.query_row("SELECT state, stage FROM research_tasks WHERE id = 'r1'", [], |r| Ok((r.get(0)?, r.get(1)?)))).unwrap();
        assert_eq!((state.as_str(), stage.as_str()), ("pending", "breakdown"), "默认 pending / breakdown");
    }

    /// PRD 验收 1：升级到 V13 后五表 + 三索引就位，升级前留了 .bak，旧数据不动
    #[test]
    fn v13_adds_project_tables_with_backup() {
        let dir = crate::util::test_dir("db-v13");
        let nova = dir.join(".nova");
        fs::create_dir_all(&nova).unwrap();
        {
            let conn = Connection::open(nova.join("index.db")).unwrap();
            for (_, sql) in &MIGRATIONS[..12] {
                conn.execute_batch(sql).unwrap();
            }
            conn.pragma_update(None, "user_version", 12).unwrap();
            conn.execute("INSERT INTO notes (path, title, mtime, size, content_hash, created_at, updated_at) VALUES ('a.md', 'a', 0, 0, 'h', 0, 0)", []).unwrap();
        }
        let root = dir.to_string_lossy().into_owned();
        let db = Db::new();
        let version: i64 = db.with(&root, |c| c.query_row("PRAGMA user_version", [], |r| r.get(0))).unwrap();
        assert_eq!(version, LATEST, "旧库升级到 V13");
        let bak = nova.join("index.db.bak");
        assert!(bak.exists(), "升级前生成 .bak");
        assert_eq!(scalar(&bak, "PRAGMA user_version"), 12, "备份是升级前的 V12 原样");
        // 五表 + 三索引（项目表、任务表两张、依赖/关联/活动各一）
        let tables: Vec<String> = db
            .with(&root, |c| {
                let mut stmt = c.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('projects','tasks','task_deps','project_docs','project_activity') ORDER BY name")?;
                let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
                rows.collect()
            })
            .unwrap();
        assert_eq!(tables, ["project_activity", "project_docs", "projects", "task_deps", "tasks"]);
        for index in ["idx_projects_vault", "idx_tasks_project", "idx_tasks_due", "idx_activity_project"] {
            let hit: i64 = db.with(&root, |c| c.query_row("SELECT COUNT(*) FROM sqlite_schema WHERE type = 'index' AND name = ?1", [index], |r| r.get(0))).unwrap();
            assert_eq!(hit, 1, "索引 {index} 就位");
        }
        // 任务/项目表的默认值按 PRD 字段表生效
        db.with(&root, |c| {
            c.execute("INSERT INTO projects (id, vault_root, name, created_at, updated_at) VALUES ('p1', ?1, '甲', 1, 1)", [&root])
        })
        .unwrap();
        let (status, priority): (String, String) =
            db.with(&root, |c| c.query_row("SELECT status, priority FROM projects WHERE id = 'p1'", [], |r| Ok((r.get(0)?, r.get(1)?)))).unwrap();
        assert_eq!((status.as_str(), priority.as_str()), ("planning", "medium"), "项目默认 planning / medium");
        db.with(&root, |c| {
            c.execute("INSERT INTO tasks (id, vault_root, title, created_at, updated_at) VALUES ('t1', ?1, '乙', 1, 1)", [&root])
        })
        .unwrap();
        let (status, parent, docs): (String, String, String) =
            db.with(&root, |c| c.query_row("SELECT status, parent_id, doc_paths FROM tasks WHERE id = 't1'", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))).unwrap();
        assert_eq!((status.as_str(), parent.as_str(), docs.as_str()), ("todo", "", "[]"), "任务默认 todo / 无父 / 空文档表");
        let notes: i64 = db.with(&root, |c| c.query_row("SELECT COUNT(*) FROM notes", [], |r| r.get(0))).unwrap();
        assert_eq!(notes, 1, "既有知识数据不动");
    }

    /// work-os.md §F：升级到 V14 后 Orchestrator 三表就位，升级前留 .bak，旧数据不动
    #[test]
    fn v14_adds_orchestrator_tables() {
        let dir = crate::util::test_dir("db-v14");
        let nova = dir.join(".nova");
        fs::create_dir_all(&nova).unwrap();
        {
            let conn = Connection::open(nova.join("index.db")).unwrap();
            for (_, sql) in &MIGRATIONS[..13] {
                conn.execute_batch(sql).unwrap();
            }
            conn.pragma_update(None, "user_version", 13).unwrap();
            conn.execute("INSERT INTO projects (id, vault_root, name, created_at, updated_at) VALUES ('p1', ?1, '甲', 1, 1)", [&dir.to_string_lossy()]).unwrap();
        }
        let root = dir.to_string_lossy().into_owned();
        let db = Db::new();
        let version: i64 = db.with(&root, |c| c.query_row("PRAGMA user_version", [], |r| r.get(0))).unwrap();
        assert_eq!(version, LATEST, "旧库升级到 V14");
        let bak = nova.join("index.db.bak");
        assert!(bak.exists(), "升级前生成 .bak");
        assert_eq!(scalar(&bak, "PRAGMA user_version"), 13, "备份是升级前的 V13 原样");
        let tables: Vec<String> = db
            .with(&root, |c| {
                let mut stmt = c.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('agent_runs','artifacts','memories') ORDER BY name")?;
                let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
                rows.collect()
            })
            .unwrap();
        assert_eq!(tables, ["agent_runs", "artifacts", "memories"]);
        let (run_cols, artifact_cols, memory_cols): (i64, i64, i64) = db
            .with(&root, |c| {
                c.query_row(
                    "SELECT (SELECT COUNT(*) FROM pragma_table_info('agent_runs')), (SELECT COUNT(*) FROM pragma_table_info('artifacts')), (SELECT COUNT(*) FROM pragma_table_info('memories'))",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
            })
            .unwrap();
        assert_eq!((run_cols, artifact_cols, memory_cols), (20, 8, 12), "三表字段按 §F 全齐（V18 补 conversation_id）");
        // 默认值按字段表生效
        db.with(&root, |c| {
            c.execute("INSERT INTO agent_runs (id, vault_root, goal, created_at, updated_at) VALUES ('r1', ?1, '目标', 1, 1)", [&root])
        })
        .unwrap();
        let (runtime, state, refs): (String, String, String) = db
            .with(&root, |c| c.query_row("SELECT runtime, state, context_refs_json FROM agent_runs WHERE id = 'r1'", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))))
            .unwrap();
        assert_eq!((runtime.as_str(), state.as_str(), refs.as_str()), ("pi", "created", "[]"), "运行默认 pi / created / 空引用表");
        db.with(&root, |c| {
            c.execute("INSERT INTO memories (id, vault_root, title, body_path, created_at, updated_at) VALUES ('m1', ?1, '标题', 'pages/经验.md', 1, 1)", [&root])
        })
        .unwrap();
        let (kind, confirmed): (String, i64) = db
            .with(&root, |c| c.query_row("SELECT kind, confirmed_at FROM memories WHERE id = 'm1'", [], |r| Ok((r.get(0)?, r.get(1)?))))
            .unwrap();
        assert_eq!((kind.as_str(), confirmed), ("experience", 0), "记忆默认 experience，未确认");
        let projects: i64 = db.with(&root, |c| c.query_row("SELECT COUNT(*) FROM projects", [], |r| r.get(0))).unwrap();
        assert_eq!(projects, 1, "既有数据不动");
    }

    /// Automation MVP（PRD 2026-12-07）：升级到 V16 后四表就位，事件去重部分唯一索引在，
    /// 默认值按 §1 字段表生效，旧数据不动
    #[test]
    fn v16_adds_automation_tables_with_partial_dedup_index() {
        let dir = crate::util::test_dir("db-v16");
        let nova = dir.join(".nova");
        fs::create_dir_all(&nova).unwrap();
        {
            let conn = Connection::open(nova.join("index.db")).unwrap();
            for (_, sql) in &MIGRATIONS[..15] {
                conn.execute_batch(sql).unwrap();
            }
            conn.pragma_update(None, "user_version", 15).unwrap();
            conn.execute("INSERT INTO projects (id, vault_root, name, created_at, updated_at) VALUES ('p1', ?1, '甲', 1, 1)", [&dir.to_string_lossy()]).unwrap();
        }
        let root = dir.to_string_lossy().into_owned();
        let db = Db::new();
        let version: i64 = db.with(&root, |c| c.query_row("PRAGMA user_version", [], |r| r.get(0))).unwrap();
        assert_eq!(version, LATEST, "旧库升级到 V16");
        let bak = nova.join("index.db.bak");
        assert!(bak.exists(), "升级前生成 .bak");
        assert_eq!(scalar(&bak, "PRAGMA user_version"), 15, "备份是升级前的 V15 原样");
        let tables: Vec<String> = db
            .with(&root, |c| {
                let mut stmt = c.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('events','workflows','workflow_runs','workflow_node_logs') ORDER BY name")?;
                let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
                rows.collect()
            })
            .unwrap();
        assert_eq!(tables, ["events", "workflow_node_logs", "workflow_runs", "workflows"]);
        // 去重部分唯一索引（同事件不重复触发同一工作流；手动运行 event_id='' 不受限）
        let dup = db.with(&root, |c| {
            c.execute("INSERT INTO workflow_runs (id, vault_root, workflow_id, trigger_kind, event_id, created_at, updated_at) VALUES ('r1', ?1, 'w1', 'event', 'e1', 1, 1)", [&root])
        });
        assert!(dup.is_ok());
        let replay = db.with(&root, |c| {
            c.execute("INSERT INTO workflow_runs (id, vault_root, workflow_id, trigger_kind, event_id, created_at, updated_at) VALUES ('r2', ?1, 'w1', 'event', 'e1', 2, 2)", [&root])
        });
        assert!(replay.is_err(), "同一事件二次触发被唯一索引挡下");
        let manual = db.with(&root, |c| {
            c.execute("INSERT INTO workflow_runs (id, vault_root, workflow_id, trigger_kind, event_id, created_at, updated_at) VALUES ('r3', ?1, 'w1', 'manual', '', 3, 3)", [&root])
        });
        assert!(manual.is_ok(), "手动运行（event_id=''）不受去重索引限制");
        // 字段默认值按 §1 生效
        db.with(&root, |c| c.execute("INSERT INTO workflows (id, vault_root, name, definition_json, created_at, updated_at) VALUES ('w1', ?1, '甲', '{}', 1, 1)", [&root])).unwrap();
        let (enabled, state, node, ev_payload): (i64, String, String, String) = db
            .with(&root, |c| {
                c.query_row(
                    "SELECT (SELECT enabled FROM workflows WHERE id = 'w1'), (SELECT state FROM workflow_runs WHERE id = 'r1'), (SELECT current_node FROM workflow_runs WHERE id = 'r1'), (SELECT payload_json FROM events LIMIT 1)",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get::<_, Option<String>>(3)?.unwrap_or_default())),
                )
            })
            .unwrap();
        assert_eq!((enabled, state.as_str(), node.as_str(), ev_payload.as_str()), (1, "created", "", ""), "默认 enabled=1 / created / 空节点 / 空 payload");
        let projects: i64 = db.with(&root, |c| c.query_row("SELECT COUNT(*) FROM projects", [], |r| r.get(0))).unwrap();
        assert_eq!(projects, 1, "既有数据不动");
    }

    /// T-105 学习插件移除（drop_tables 裁定 2026-12-14）：存量库（旧 V17 建过两表，按旧形状手工补建）
    /// 升级到 V24 后两表落库清除、既有数据不动；升级前留 .bak，备份是升级前原样
    #[test]
    fn v24_drops_learning_tables_with_backup() {
        let dir = crate::util::test_dir("db-v24");
        let nova = dir.join(".nova");
        fs::create_dir_all(&nova).unwrap();
        {
            let conn = Connection::open(nova.join("index.db")).unwrap();
            for (_, sql) in &MIGRATIONS[..23] {
                conn.execute_batch(sql).unwrap();
            }
            // 存量库仿真：旧 V17 建的两表还在（新库不再建，这里按旧形状补建并塞一行资料）
            conn.execute_batch(
                "CREATE TABLE learning_materials (id TEXT PRIMARY KEY, vault_root TEXT NOT NULL, doc_path TEXT NOT NULL, title TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'knowledge', goal TEXT NOT NULL DEFAULT '', toc_json TEXT NOT NULL DEFAULT '[]', project_id TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
                 CREATE TABLE learning_mastery (material_id TEXT NOT NULL, chapter_idx INTEGER NOT NULL, vault_root TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'none', quiz_json TEXT NOT NULL DEFAULT '[]', PRIMARY KEY (material_id, chapter_idx));
                 INSERT INTO learning_materials (id, vault_root, doc_path, title, created_at, updated_at) VALUES ('m1', '/v', 'attachments/learning/a.pdf', '甲', 1, 1);",
            )
            .unwrap();
            conn.execute("INSERT INTO projects (id, vault_root, name, created_at, updated_at) VALUES ('p1', ?1, '甲', 1, 1)", [&dir.to_string_lossy()]).unwrap();
            conn.pragma_update(None, "user_version", 23).unwrap();
        }
        let root = dir.to_string_lossy().into_owned();
        let db = Db::new();
        let version: i64 = db.with(&root, |c| c.query_row("PRAGMA user_version", [], |r| r.get(0))).unwrap();
        assert_eq!(version, LATEST, "旧库升级到 V24");
        let bak = nova.join("index.db.bak");
        assert!(bak.exists(), "升级前生成 .bak");
        assert_eq!(scalar(&bak, "PRAGMA user_version"), 23, "备份是升级前的 V23 原样");
        let left: i64 = db
            .with(&root, |c| {
                c.query_row("SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table' AND name IN ('learning_materials','learning_mastery')", [], |r| r.get(0))
            })
            .unwrap();
        assert_eq!(left, 0, "两表随 V24 落库清除");
        let projects: i64 = db.with(&root, |c| c.query_row("SELECT COUNT(*) FROM projects", [], |r| r.get(0))).unwrap();
        assert_eq!(projects, 1, "既有数据不动");
    }

    /// ChatReview PRD（2026-12-07 验收 s15.3）：升级到 V18 后 ai_messages.steps 与
    /// agent_runs.conversation_id 就位；旧消息 steps 默认 '[]'（历史消息无步骤），旧 Run 未关联
    #[test]
    fn v18_adds_chat_steps_and_run_conversation_columns() {
        let dir = crate::util::test_dir("db-v18");
        let nova = dir.join(".nova");
        fs::create_dir_all(&nova).unwrap();
        {
            let conn = Connection::open(nova.join("index.db")).unwrap();
            for (_, sql) in &MIGRATIONS[..17] {
                conn.execute_batch(sql).unwrap();
            }
            conn.pragma_update(None, "user_version", 17).unwrap();
            conn.execute("INSERT INTO notes (path, title, mtime, size, content_hash, created_at, updated_at) VALUES ('a.md', 'a', 0, 0, 'h', 0, 0)", []).unwrap();
            conn.execute("INSERT INTO agent_runs (id, vault_root, goal, created_at, updated_at) VALUES ('r1', ?1, '目标', 1, 1)", [&dir.to_string_lossy()]).unwrap();
        }
        let root = dir.to_string_lossy().into_owned();
        let db = Db::new();
        let version: i64 = db.with(&root, |c| c.query_row("PRAGMA user_version", [], |r| r.get(0))).unwrap();
        assert_eq!(version, LATEST, "旧库升级到 V18");
        db.with(&root, |c| {
            c.execute(
                "INSERT INTO ai_conversations (vault_root, title, created_at, updated_at) VALUES (?1, '旧会话', 1, 1)",
                [&root],
            )
        })
        .unwrap();
        db.with(&root, |c| {
            c.execute("INSERT INTO ai_messages (conversation_id, role, content, cites, created_at) VALUES (1, 'user', '旧问题', '[]', 1)", [])
        })
        .unwrap();
        let (steps, run_conv): (String, String) = db
            .with(&root, |c| {
                c.query_row(
                    "SELECT (SELECT steps FROM ai_messages WHERE id = 1), (SELECT conversation_id FROM agent_runs WHERE id = 'r1')",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
            })
            .unwrap();
        assert_eq!((steps.as_str(), run_conv.as_str()), ("[]", ""), "旧消息 steps 默认空数组；旧 Run conversation_id 默认空");
        // 新写入两条列可用
        db.with(&root, |c| {
            c.execute(
                "INSERT INTO ai_messages (conversation_id, role, content, cites, steps, created_at) VALUES (1, 'assistant', '答', '[]', '[{\"tool\":\"search_notes\"}]', 2)",
                [],
            )
        })
        .unwrap();
        let steps: String = db.with(&root, |c| c.query_row("SELECT steps FROM ai_messages WHERE id = 2", [], |r| r.get(0))).unwrap();
        assert!(steps.contains("search_notes"), "steps 列可写入步骤 JSON：{steps}");
    }

    /// PRD 验收 2：把 index.db.bak 恢复回 index.db 后 user_version=12，应用照常打开并再次升到最新，知识功能不回退
    #[test]
    fn restoring_the_backup_rolls_back_and_reopens() {
        let dir = crate::util::test_dir("db-v13-rollback");
        let nova = dir.join(".nova");
        fs::create_dir_all(&nova).unwrap();
        {
            let conn = Connection::open(nova.join("index.db")).unwrap();
            for (_, sql) in &MIGRATIONS[..12] {
                conn.execute_batch(sql).unwrap();
            }
            conn.pragma_update(None, "user_version", 12).unwrap();
            conn.execute("INSERT INTO notes (path, title, mtime, size, content_hash, created_at, updated_at) VALUES ('a.md', 'a', 0, 0, 'h', 0, 0)", []).unwrap();
            conn.execute("INSERT INTO versions (note_path, content, kind, created_at) VALUES ('a.md', '正文', '手动', 1)", []).unwrap();
        }
        let root = dir.to_string_lossy().into_owned();
        let db = Db::new();
        let first: i64 = db.with(&root, |c| c.query_row("PRAGMA user_version", [], |r| r.get(0))).unwrap();
        assert_eq!(first, LATEST);
        db.with(&root, |c| {
            c.execute("INSERT INTO projects (id, vault_root, name, created_at, updated_at) VALUES ('p1', ?1, '甲', 1, 1)", [&root])
        })
        .unwrap();

        // 回滚：关掉连接前先落一份 .bak 副本，用 V12 备份盖掉现库
        let bak = nova.join("index.db.bak");
        drop(db);
        let saved_bak = nova.join("index.db.bak.kept");
        fs::copy(&bak, &saved_bak).unwrap();
        let _ = fs::remove_file(nova.join("index.db-wal"));
        let _ = fs::remove_file(nova.join("index.db-shm"));
        fs::copy(&bak, nova.join("index.db")).unwrap();

        // 重新打开：库回到 V12，应用照常打开（迁移重新执行），知识数据完好
        let db2 = Db::new();
        let version: i64 = db2.with(&root, |c| c.query_row("PRAGMA user_version", [], |r| r.get(0))).unwrap();
        assert_eq!(version, LATEST, "V12 备份重新升到最新");
        let (notes, versions): (i64, i64) =
            db2.with(&root, |c| c.query_row("SELECT (SELECT COUNT(*) FROM notes), (SELECT COUNT(*) FROM versions)", [], |r| Ok((r.get(0)?, r.get(1)?)))).unwrap();
        assert_eq!((notes, versions), (1, 1), "知识功能不回退：笔记与版本都在");
        let projects: i64 = db2.with(&root, |c| c.query_row("SELECT COUNT(*) FROM projects", [], |r| r.get(0))).unwrap();
        assert_eq!(projects, 0, "回滚丢掉的只有项目数据（升级前的备份里还没有）");
        // 再走一遍升级路径：已有最新版本时不重复备份（ bak 保持可用的回滚点）
        assert!(saved_bak.exists() && bak.exists());
    }

    /// nova-mcp --readonly（Db::new_strict）：写一律被拒；读只认已存在且最新版本的库，
    /// 且绝不悄悄建库 / 迁移（缺 .nova 的目录连库都不建）
    #[test]
    fn strict_db_refuses_writes_and_never_bootstraps() {
        let dir = crate::util::test_dir("db-strict-missing");
        let missing = dir.join("empty").to_string_lossy().into_owned();
        let strict = Db::new_strict();
        let e = strict.with_read(&missing, |c| c.query_row("SELECT 1", [], |r| r.get::<_, i64>(0))).unwrap_err();
        assert!(e.contains("索引库不存在"), "{e}");
        assert!(!dir.join("empty").join(".nova").exists(), "只读模式不建库");

        // 正常库建好后：strict 读得到，写被拒，桌面端不感知
        let root = dir.to_string_lossy().into_owned();
        let app_db = Db::new();
        app_db.with(&root, |c| c.execute("INSERT INTO notes (path, title, mtime, size, content_hash, created_at, updated_at) VALUES ('a.md', 'a', 0, 0, 'h', 0, 0)", [])).unwrap();
        let count: i64 = strict.with_read(&root, |c| c.query_row("SELECT COUNT(*) FROM notes", [], |r| r.get(0))).unwrap();
        assert_eq!(count, 1, "最新版本的库只读照常读");
        let e = strict.with(&root, |c| c.execute("DELETE FROM notes", [])).unwrap_err();
        assert!(e.contains("只读模式"), "{e}");
        assert_eq!(strict.is_strict(), true);
        assert_eq!(Db::new().is_strict(), false);
    }

    /// 严格只读对旧版本库拒绝：提示先用桌面端升级，不代替桌面端做迁移
    #[test]
    fn strict_db_refuses_an_outdated_index() {
        let dir = crate::util::test_dir("db-strict-old");
        let nova = dir.join(".nova");
        fs::create_dir_all(&nova).unwrap();
        {
            let conn = Connection::open(nova.join("index.db")).unwrap();
            for (_, sql) in &MIGRATIONS[..MIGRATIONS.len() - 1] {
                conn.execute_batch(sql).unwrap();
            }
            conn.pragma_update(None, "user_version", MIGRATIONS.len() as i64 - 1).unwrap();
        }
        let root = dir.to_string_lossy().into_owned();
        let e = Db::new_strict().with_read(&root, |c| c.query_row("SELECT 1", [], |r| r.get::<_, i64>(0))).unwrap_err();
        assert!(e.contains("版本过旧"), "{e}");
        assert_eq!(db_version(&nova.join("index.db")), Some(MIGRATIONS.len() as i64 - 1), "strict 读不做迁移");
    }
    /// V22（tf-index 回填）：存量 V21 库首开自动回填三表账目，回填后 stats 行就位。
    /// 中断安全性由「user_version 留旧值、先清后填」保证（回填非零退出即重走，幂等）。
    #[test]
    fn v22_backfills_tf_index_from_existing_rows() {
        let dir = crate::util::test_dir("db-v22");
        let nova = dir.join(".nova");
        fs::create_dir_all(&nova).unwrap();
        {
            let conn = Connection::open(nova.join("index.db")).unwrap();
            for (_, sql) in MIGRATIONS.iter().filter(|(v, _)| *v <= 21) {
                conn.execute_batch(sql).unwrap();
            }
            conn.pragma_update(None, "user_version", 21).unwrap();
            conn.execute(
                "INSERT INTO notes (path, title, mtime, size, content_hash, created_at, updated_at, body, tokens, h1, indexed) \
                 VALUES ('a.md', '甲', 1, 2, 'h', 1, 1, '正文', '热点 热点 数据', '', 1)",
                [],
            )
            .unwrap();
            conn.execute("INSERT INTO notes (path, title, mtime, size, content_hash, created_at, updated_at, body, tokens, h1, indexed) \
                 VALUES ('b.md', '乙', 1, 2, 'h', 1, 1, '正文', '热点 数据', '', 1)", []).unwrap();
            conn.execute("INSERT INTO notes_fts (rowid, tokens, title) VALUES (1, '热点 热点 数据', '甲')", []).unwrap();
            conn.execute("INSERT INTO notes_fts (rowid, tokens, title) VALUES (2, '热点 数据', '乙')", []).unwrap();
        }
        let root = dir.to_string_lossy().into_owned();
        let db = Db::new();
        let version: i64 = db.with(&root, |c| c.query_row("PRAGMA user_version", [], |r| r.get(0))).unwrap();
        assert_eq!(version, LATEST, "存量库升到最新（含回填完成）");
        let (n, stat): (i64, i64) =
            db.with_read(&root, |c| c.query_row("SELECT (SELECT n_row FROM term_stats), (SELECT total_dl FROM term_stats)", [], |r| Ok((r.get(0)?, r.get(1)?)))).unwrap();
        assert_eq!(n, 2, "回填覆盖全部 notes 行");
        assert_eq!(stat, 7, "dl = tokens 列词元数（3+2）+ title 列词元数（甲/乙各 1，unicode61 同口径）");
        let hot: i64 = db.with_read(&root, |c| c.query_row("SELECT COUNT(*) FROM term_tf WHERE term='热点'", [], |r| r.get(0))).unwrap();
        assert_eq!(hot, 2, "热点 的 posting 覆盖两篇（df 账目与 FTS 真值一致）");
    }
}
