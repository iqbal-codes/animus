import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { drizzle, type SQLiteBunDatabase } from "drizzle-orm/bun-sqlite";

export type AnimusDrizzle = SQLiteBunDatabase;

export interface AnimusDatabase {
  sqlite: Database;
  db: AnimusDrizzle;
  close: () => void;
}

const SCHEMA_DDL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS factories (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  repo_path TEXT NOT NULL UNIQUE,
  registered_at TEXT NOT NULL,
  last_synced_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  factory_id TEXT NOT NULL REFERENCES factories(id) ON DELETE CASCADE,
  trigger_id TEXT,
  trigger_type TEXT NOT NULL,
  external_ref TEXT,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL,
  selected_playbook TEXT,
  execution_mode TEXT NOT NULL DEFAULT 'direct',
  preferred_workflow TEXT,
  selected_workflow_id TEXT,
  selected_workflow_name TEXT,
  workflow_definition_json TEXT,
  current_stage_id TEXT,
  current_stage_attempt INTEGER NOT NULL DEFAULT 0,
  workflow_state_json TEXT NOT NULL DEFAULT '{}',
  worktree_path TEXT,
  branch_name TEXT,
  pr_url TEXT,
  merged_at TEXT,
  merge_confidence REAL,
  merge_strategy TEXT,
  base_commit TEXT,
  settlement_disposition TEXT,
  delegation_count INTEGER NOT NULL DEFAULT 0,
  fix_loop_count INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd REAL NOT NULL DEFAULT 0,
  summary TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS agent_sessions (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  harness TEXT NOT NULL,
  model TEXT NOT NULL,
  thinking_level TEXT NOT NULL,
  acp_session_id TEXT,
  parent_session_id TEXT,
  resumed_from_session_id TEXT,
  status TEXT NOT NULL,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  thought_tokens INTEGER NOT NULL DEFAULT 0,
  cached_read_tokens INTEGER NOT NULL DEFAULT 0,
  cached_write_tokens INTEGER NOT NULL DEFAULT 0,
  context_used_tokens INTEGER NOT NULL DEFAULT 0,
  context_window_size INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  transcript_text TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS run_turns (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  trigger TEXT NOT NULL,
  prompt TEXT NOT NULL,
  context_mode TEXT NOT NULL DEFAULT 'resume',
  status TEXT NOT NULL,
  output_text TEXT NOT NULL DEFAULT '',
  error_message TEXT,
  tool_call_count INTEGER NOT NULL DEFAULT 0,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  thought_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS run_wake_queue (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  target_agent_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  processed_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS run_turns_run_ordinal_idx ON run_turns(run_id, ordinal);
CREATE INDEX IF NOT EXISTS run_wake_queue_pending_idx ON run_wake_queue(status, run_id, created_at);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  session_id TEXT REFERENCES agent_sessions(id) ON DELETE SET NULL,
  agent_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  is_binary INTEGER NOT NULL DEFAULT 0,
  storage_path TEXT NOT NULL,
  byte_size INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  expires_at TEXT
);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  session_id TEXT REFERENCES agent_sessions(id) ON DELETE SET NULL,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  context_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL,
  operator_response TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE TABLE IF NOT EXISTS run_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  session_id TEXT,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS trigger_cursors (
  id TEXT PRIMARY KEY,
  factory_id TEXT NOT NULL REFERENCES factories(id) ON DELETE CASCADE,
  trigger_id TEXT NOT NULL,
  cursor_value TEXT,
  seen_external_refs_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS trigger_cursors_factory_trigger_idx
  ON trigger_cursors(factory_id, trigger_id);

CREATE TABLE IF NOT EXISTS learnings (
  id TEXT PRIMARY KEY,
  factory_id TEXT NOT NULL REFERENCES factories(id) ON DELETE CASCADE,
  agent_id TEXT,
  source_run_ids_json TEXT NOT NULL DEFAULT '[]',
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active',
  promoted_proposal_id TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS improvement_proposals (
  id TEXT PRIMARY KEY,
  factory_id TEXT NOT NULL REFERENCES factories(id) ON DELETE CASCADE,
  source_run_ids_json TEXT NOT NULL DEFAULT '[]',
  title TEXT NOT NULL,
  rationale TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'agent_env',
  category TEXT NOT NULL DEFAULT 'factory_config',
  target_path TEXT NOT NULL,
  unified_diff TEXT NOT NULL,
  status TEXT NOT NULL,
  applied_run_id TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE TABLE IF NOT EXISTS control_chats (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  factory_id TEXT,
  harness_id TEXT,
  model TEXT,
  thinking_level TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS control_messages (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL REFERENCES control_chats(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  tool_calls_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS run_telemetry (
  run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  factory_id TEXT NOT NULL REFERENCES factories(id) ON DELETE CASCADE,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  delegation_count INTEGER NOT NULL DEFAULT 0,
  fix_loop_count INTEGER NOT NULL DEFAULT 0,
  permission_denials INTEGER NOT NULL DEFAULT 0,
  escalation_count INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd REAL NOT NULL DEFAULT 0,
  is_anomalous INTEGER NOT NULL DEFAULT 0,
  anomaly_reasons_json TEXT NOT NULL DEFAULT '[]',
  breakdown_json TEXT NOT NULL DEFAULT '{}',
  recorded_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workflow_stage_runs (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  stage_id TEXT NOT NULL,
  stage_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  executor_ref TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  parent_stage_run_id TEXT,
  branch_id TEXT NOT NULL DEFAULT 'root',
  upstream_attempts_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL,
  inputs_json TEXT NOT NULL DEFAULT '{}',
  outcome TEXT,
  evidence_json TEXT NOT NULL DEFAULT '{}',
  output_json TEXT NOT NULL DEFAULT '{}',
  selected_transition_json TEXT,
  session_id TEXT REFERENCES agent_sessions(id) ON DELETE SET NULL,
  turn_id TEXT,
  error_message TEXT,
  pre_snapshot_json TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS workflow_stage_runs_run_ordinal_idx
  ON workflow_stage_runs(run_id, ordinal);
CREATE INDEX IF NOT EXISTS workflow_stage_runs_run_idx ON workflow_stage_runs(run_id);

CREATE TABLE IF NOT EXISTS workflow_drafts (
  id TEXT PRIMARY KEY,
  factory_id TEXT NOT NULL REFERENCES factories(id) ON DELETE CASCADE,
  chat_id TEXT,
  workflow_id TEXT NOT NULL,
  yaml TEXT NOT NULL,
  definition_json TEXT NOT NULL,
  validation_json TEXT NOT NULL DEFAULT '{}',
  simulation_json TEXT,
  saved_workflow_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS workflow_drafts_factory_idx ON workflow_drafts(factory_id, updated_at);

CREATE INDEX IF NOT EXISTS runs_factory_status_idx ON runs(factory_id, status);
CREATE INDEX IF NOT EXISTS run_events_run_id_idx ON run_events(run_id, id);
CREATE INDEX IF NOT EXISTS artifacts_run_id_idx ON artifacts(run_id, kind);
CREATE INDEX IF NOT EXISTS approvals_run_status_idx ON approvals(run_id, status);
`;

const SCHEMA_MIGRATIONS = [
  "ALTER TABLE run_turns ADD COLUMN artifact_ids_json TEXT NOT NULL DEFAULT '[]'",
  "ALTER TABLE runs ADD COLUMN pr_number INTEGER",
  "ALTER TABLE runs ADD COLUMN pr_state TEXT",
  "ALTER TABLE runs ADD COLUMN pr_checks_json TEXT NOT NULL DEFAULT '[]'",
  "ALTER TABLE runs ADD COLUMN env_state TEXT NOT NULL DEFAULT 'warm'",
  "ALTER TABLE runs ADD COLUMN last_activity_at TEXT",
  "ALTER TABLE runs ADD COLUMN settled_at TEXT",
  "ALTER TABLE runs ADD COLUMN archived_at TEXT",
  "ALTER TABLE runs ADD COLUMN needs_attention_reason TEXT",
  "ALTER TABLE agent_sessions ADD COLUMN display_title TEXT",
  "ALTER TABLE agent_sessions ADD COLUMN tool_call_count INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE agent_sessions ADD COLUMN context_mode TEXT NOT NULL DEFAULT 'resume'",
  "ALTER TABLE agent_sessions ADD COLUMN last_active_at TEXT",
  "ALTER TABLE agent_sessions ADD COLUMN active_turn_id TEXT",
  "ALTER TABLE artifacts ADD COLUMN version INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE artifacts ADD COLUMN updated_at TEXT",
  "ALTER TABLE artifacts ADD COLUMN remote_url TEXT",
  "ALTER TABLE artifacts ADD COLUMN pr_synced_at TEXT",
  "ALTER TABLE agent_sessions ADD COLUMN thought_tokens INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE agent_sessions ADD COLUMN cached_read_tokens INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE agent_sessions ADD COLUMN cached_write_tokens INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE agent_sessions ADD COLUMN context_used_tokens INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE agent_sessions ADD COLUMN context_window_size INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE runs ADD COLUMN merged_at TEXT",
  "ALTER TABLE runs ADD COLUMN merge_confidence REAL",
  "ALTER TABLE runs ADD COLUMN merge_strategy TEXT",
  "ALTER TABLE runs ADD COLUMN base_commit TEXT",
  "ALTER TABLE runs ADD COLUMN settlement_disposition TEXT",
  "ALTER TABLE learnings ADD COLUMN status TEXT NOT NULL DEFAULT 'active'",
  "ALTER TABLE improvement_proposals ADD COLUMN scope TEXT NOT NULL DEFAULT 'agent_env'",
  "ALTER TABLE improvement_proposals ADD COLUMN category TEXT NOT NULL DEFAULT 'factory_config'",
  "ALTER TABLE improvement_proposals ADD COLUMN applied_run_id TEXT",
  "ALTER TABLE control_chats ADD COLUMN harness_id TEXT",
  "ALTER TABLE control_chats ADD COLUMN model TEXT",
  "ALTER TABLE control_chats ADD COLUMN thinking_level TEXT",
  "ALTER TABLE runs ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'direct'",
  "ALTER TABLE runs ADD COLUMN preferred_workflow TEXT",
  "ALTER TABLE runs ADD COLUMN selected_workflow_id TEXT",
  "ALTER TABLE runs ADD COLUMN selected_workflow_name TEXT",
  "ALTER TABLE runs ADD COLUMN workflow_definition_json TEXT",
  "ALTER TABLE runs ADD COLUMN current_stage_id TEXT",
  "ALTER TABLE runs ADD COLUMN current_stage_attempt INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE runs ADD COLUMN workflow_state_json TEXT NOT NULL DEFAULT '{}'",
  "ALTER TABLE workflow_stage_runs ADD COLUMN parent_stage_run_id TEXT",
  "ALTER TABLE workflow_stage_runs ADD COLUMN branch_id TEXT NOT NULL DEFAULT 'root'",
  "ALTER TABLE workflow_stage_runs ADD COLUMN upstream_attempts_json TEXT NOT NULL DEFAULT '{}'",
];

const MIGRATE_RUN_LIFECYCLE = `
UPDATE runs SET
  status = CASE
    WHEN status = 'completed' THEN 'settled'
    WHEN status IN ('awaiting_input', 'awaiting_approval') THEN 'waiting_human'
    WHEN status = 'cancelled' THEN 'archived'
    ELSE 'open'
  END,
  settled_at = CASE WHEN status = 'completed' THEN coalesce(finished_at, created_at) ELSE settled_at END,
  archived_at = CASE WHEN status = 'cancelled' THEN coalesce(finished_at, created_at) ELSE archived_at END,
  pr_state = CASE WHEN merged_at IS NOT NULL THEN 'merged' ELSE pr_state END,
  env_state = CASE
    WHEN status IN ('completed', 'failed', 'cancelled') THEN 'torn_down'
    ELSE env_state
  END,
  last_activity_at = coalesce(last_activity_at, finished_at, started_at, created_at),
  needs_attention_reason = CASE
    WHEN status = 'failed' THEN coalesce(error_message, 'A previous Turn failed.')
    WHEN status IN ('queued', 'running', 'interrupted') THEN coalesce(error_message, 'Run was interrupted before migration.')
    ELSE needs_attention_reason
  END
WHERE status IN ('queued', 'running', 'interrupted', 'awaiting_input', 'awaiting_approval', 'completed', 'failed', 'cancelled');

INSERT INTO run_turns (
  id, run_id, session_id, agent_id, ordinal, trigger, prompt, status, output_text,
  tool_call_count, tokens_in, tokens_out, thought_tokens, cost_usd, started_at, finished_at
)
SELECT
  'turn_legacy_' || s.id, s.run_id, s.id, s.agent_id,
  row_number() OVER (PARTITION BY s.run_id ORDER BY s.started_at, s.rowid),
  CASE WHEN s.parent_session_id IS NULL THEN 'operator' ELSE 'delegation' END,
  CASE WHEN s.parent_session_id IS NULL THEN r.prompt ELSE 'Delegated to ' || s.agent_id END,
  CASE WHEN s.status = 'cancelled' THEN 'stopped' ELSE s.status END,
  s.transcript_text,
  (SELECT count(*) FROM run_events e WHERE e.session_id = s.id AND e.event_type = 'tool_call'),
  s.tokens_in, s.tokens_out, s.thought_tokens, s.cost_usd, s.started_at, s.finished_at
FROM agent_sessions s
JOIN runs r ON r.id = s.run_id
WHERE NOT EXISTS (SELECT 1 FROM run_turns t WHERE t.run_id = s.run_id);

UPDATE agent_sessions SET tool_call_count = (
  SELECT sum(tool_call_count) FROM run_turns WHERE session_id = agent_sessions.id
)
WHERE EXISTS (SELECT 1 FROM run_turns WHERE id = 'turn_legacy_' || agent_sessions.id);
`;

export function openAnimusDb(dbPath: string): AnimusDatabase {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const sqlite = new Database(dbPath, { create: true });
  sqlite.exec(SCHEMA_DDL);
  for (const sql of SCHEMA_MIGRATIONS) {
    try {
      sqlite.exec(sql);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("duplicate column name")) {
        sqlite.close();
        throw error;
      }
    }
  }
  sqlite.transaction(() => sqlite.exec(MIGRATE_RUN_LIFECYCLE)).immediate();
  const db = drizzle({ client: sqlite });

  return {
    sqlite,
    db,
    close: () => {
      sqlite.close();
    },
  };
}
