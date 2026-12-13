/** 全量 DDL。CREATE IF NOT EXISTS 对已有表安全；新增列由 client.ts 的 migrate() 补齐。 */
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS settings (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  base_url    TEXT NOT NULL DEFAULT '',
  api_key     TEXT NOT NULL DEFAULT '',
  model       TEXT NOT NULL DEFAULT '',
  kind        TEXT NOT NULL DEFAULT 'openai-compatible',
  updated_at  TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  id                TEXT PRIMARY KEY,
  title             TEXT NOT NULL,
  agent_config_id   TEXT,
  pinned            INTEGER NOT NULL DEFAULT 0,
  kind              TEXT NOT NULL DEFAULT 'solo',
  team_json         TEXT NOT NULL DEFAULT 'null',
  workspace_dir     TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id                  TEXT PRIMARY KEY,
  session_id          TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  seq                 INTEGER NOT NULL,
  role                TEXT NOT NULL CHECK (role IN ('user','assistant')),
  content             TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'complete'
                        CHECK (status IN ('streaming','complete','interrupted','error')),
  error_code          TEXT,
  file_ids            TEXT NOT NULL DEFAULT '[]',
  client_request_id   TEXT,
  reasoning           TEXT NOT NULL DEFAULT '',
  usage_json          TEXT NOT NULL DEFAULT '{}',
  author_id           TEXT,
  author_name         TEXT,
  author_role         TEXT,
  author_emoji        TEXT,
  created_at          TEXT NOT NULL,
  UNIQUE (session_id, seq),
  UNIQUE (session_id, client_request_id)
);

CREATE TABLE IF NOT EXISTS agent_configs (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  system_prompt  TEXT NOT NULL DEFAULT '',
  model          TEXT,
  temperature    REAL NOT NULL DEFAULT 0.7,
  max_rounds     INTEGER NOT NULL DEFAULT 8,
  enabled_tools  TEXT NOT NULL DEFAULT '["*"]',
  reasoning_effort TEXT NOT NULL DEFAULT 'off'
                     CHECK (reasoning_effort IN ('off','low','medium','high')),
  is_default     INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tool_calls (
  id           TEXT PRIMARY KEY,
  message_id   TEXT NOT NULL,
  session_id   TEXT NOT NULL,
  tool_name    TEXT NOT NULL,
  arguments    TEXT NOT NULL DEFAULT '{}',
  result       TEXT,
  status       TEXT NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending','running','success','error')),
  error        TEXT,
  round        INTEGER NOT NULL,
  duration_ms  INTEGER,
  started_at   TEXT NOT NULL,
  finished_at  TEXT
);

CREATE TABLE IF NOT EXISTS files (
  id              TEXT PRIMARY KEY,
  session_id      TEXT,
  name            TEXT NOT NULL,
  mime_type       TEXT NOT NULL,
  size            INTEGER NOT NULL,
  storage_path    TEXT NOT NULL,
  extracted_text  TEXT,
  status          TEXT NOT NULL DEFAULT 'ready'
                    CHECK (status IN ('ready','failed')),
  created_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS confirmed_facts (
  id              TEXT PRIMARY KEY,
  scope           TEXT NOT NULL DEFAULT 'global'
                    CHECK (scope IN ('global','session')),
  session_id      TEXT,
  question        TEXT NOT NULL,
  answer          TEXT NOT NULL,
  normalized_key  TEXT NOT NULL,
  keywords        TEXT NOT NULL DEFAULT '[]',
  source          TEXT NOT NULL DEFAULT 'manual'
                    CHECK (source IN ('manual','chat','api')),
  expires_at      TEXT,
  hit_count       INTEGER NOT NULL DEFAULT 0,
  revoked_at      TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS fact_hits (
  id                     TEXT PRIMARY KEY,
  fact_id                TEXT NOT NULL,
  session_id             TEXT,
  query                  TEXT NOT NULL,
  score                  REAL NOT NULL,
  match_type             TEXT NOT NULL
                           CHECK (match_type IN ('exact','keyword','fuzzy')),
  saved_tokens_estimate  INTEGER NOT NULL DEFAULT 0,
  created_at             TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_meta (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scheduled_tasks (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  prompt         TEXT NOT NULL,
  kind           TEXT NOT NULL DEFAULT 'interval'
                   CHECK (kind IN ('interval','daily')),
  value          TEXT NOT NULL,
  session_id     TEXT,
  agent_id       TEXT NOT NULL DEFAULT 'auto',
  enabled        INTEGER NOT NULL DEFAULT 1,
  last_run_at    TEXT,
  last_status    TEXT,
  last_error     TEXT,
  next_run_at    TEXT,
  run_count      INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_session_seq ON messages (session_id, seq);
CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions (updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_tool_calls_session ON tool_calls (session_id, round);
CREATE INDEX IF NOT EXISTS idx_files_session ON files (session_id);
CREATE INDEX IF NOT EXISTS idx_facts_scope ON confirmed_facts (scope, revoked_at);
CREATE INDEX IF NOT EXISTS idx_facts_normalized ON confirmed_facts (normalized_key);
CREATE INDEX IF NOT EXISTS idx_fact_hits_fact ON fact_hits (fact_id, created_at);
CREATE INDEX IF NOT EXISTS idx_schedules_due ON scheduled_tasks (enabled, next_run_at);

INSERT OR IGNORE INTO settings (id, base_url, api_key, model, kind, updated_at)
  VALUES (1, '', '', '', 'openai-compatible', NULL);
INSERT OR IGNORE INTO app_meta (key, value) VALUES ('schema_version', '4-plugins-facts');
`;
