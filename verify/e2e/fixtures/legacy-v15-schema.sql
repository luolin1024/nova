-- V1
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

-- V2
ALTER TABLE notes ADD COLUMN body TEXT NOT NULL DEFAULT '';
ALTER TABLE notes ADD COLUMN tokens TEXT NOT NULL DEFAULT '';
CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(tokens, title);

-- V3
CREATE TABLE versions (
  id INTEGER PRIMARY KEY,
  note_path TEXT NOT NULL,
  content TEXT NOT NULL,
  kind TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_versions_note ON versions(note_path, created_at);

-- V4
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

-- V5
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

-- V6
UPDATE notes SET indexed = 0;

-- V7
UPDATE notes SET indexed = 0;

-- V8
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

-- V9
UPDATE notes SET indexed = 0;

-- V10
ALTER TABLE notes ADD COLUMN h1 TEXT NOT NULL DEFAULT '';
CREATE INDEX idx_notes_title ON notes(title);
CREATE INDEX idx_notes_h1 ON notes(h1);
CREATE TABLE chunk_pending (doc_path TEXT PRIMARY KEY);
UPDATE notes SET indexed = 0;

-- V11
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

-- V12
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

-- V13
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

-- V14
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

-- V15
ALTER TABLE projects ADD COLUMN repo_path TEXT NOT NULL DEFAULT '';

PRAGMA user_version = 15;
