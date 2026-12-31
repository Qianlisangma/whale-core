// 记忆数据库 schema（memory.sqlite）。所有表一次建好，幂等；schema_version 记在 meta。
// 一个 SQLite 文件：L0 events → L1 memories → L2 FTS/实体/向量 → L3 现场组装。
import { getMeta, setMeta } from '../db.js';

export const MEMORY_SCHEMA_VERSION = 2;

const DDL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- ── L0 原始事件（只追加）─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  ts INTEGER NOT NULL,
  platform TEXT NOT NULL,
  scene_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  actor_id TEXT NOT NULL DEFAULT '',
  actor_name TEXT NOT NULL DEFAULT '',
  actor_entity TEXT,
  actor_role TEXT,
  participants_json TEXT NOT NULL DEFAULT '[]',
  text TEXT NOT NULL DEFAULT '',
  reply_to TEXT,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  sensitive INTEGER NOT NULL DEFAULT 0,
  sensitive_level TEXT NOT NULL DEFAULT 'normal',
  dedupe_hash TEXT,
  do_not_memorize INTEGER NOT NULL DEFAULT 0,
  injection_suspicious INTEGER NOT NULL DEFAULT 0,
  processed_at INTEGER,
  created_at INTEGER NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}'
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_events_dedupe ON events(dedupe_hash) WHERE dedupe_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_events_scene_ts ON events(scene_key, ts DESC);
CREATE INDEX IF NOT EXISTS idx_events_pending ON events(processed_at, ts);

-- ── L1 记忆条目（日常库 daily / 永久库 permanent）─────────────────────
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  bank TEXT NOT NULL CHECK (bank IN ('daily','permanent')),
  kind TEXT NOT NULL CHECK (kind IN ('fact','episode','promise','lexicon','anchor')),
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  topics_json TEXT NOT NULL DEFAULT '[]',
  importance REAL NOT NULL DEFAULT 0.5,
  confidence REAL NOT NULL DEFAULT 0.5,
  visibility TEXT NOT NULL DEFAULT 'local',
  sensitive INTEGER NOT NULL DEFAULT 0,
  sensitive_level TEXT NOT NULL DEFAULT 'normal',
  subject_person TEXT,
  subject_entity TEXT,
  speaker_entity TEXT,
  attribution TEXT,
  owner_confirmed INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  pinned INTEGER NOT NULL DEFAULT 0,
  permanent_reason TEXT,
  quality_flag TEXT,
  occurrences INTEGER NOT NULL DEFAULT 1,
  version INTEGER NOT NULL DEFAULT 1,
  activate_a REAL NOT NULL DEFAULT 1.0,
  last_touched_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  last_injected_at INTEGER,
  last_used_at INTEGER,
  last_confirmed_at INTEGER,
  n_inject INTEGER NOT NULL DEFAULT 0,
  n_use INTEGER NOT NULL DEFAULT 0,
  last_boost_day TEXT,
  boost_today REAL NOT NULL DEFAULT 0,
  event_at INTEGER,
  valid_from INTEGER,
  valid_to INTEGER,
  time_text TEXT,
  recall_count INTEGER NOT NULL DEFAULT 0,
  supersedes TEXT,
  superseded_by TEXT,
  anchor_key TEXT,
  sources_json TEXT NOT NULL DEFAULT '[]',
  evidence_json TEXT NOT NULL DEFAULT '[]',
  prompt_version TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  metadata_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_memories_bank_kind_status ON memories(bank, kind, status);
CREATE INDEX IF NOT EXISTS idx_memories_status ON memories(status);
CREATE INDEX IF NOT EXISTS idx_memories_subject ON memories(subject_entity);
CREATE INDEX IF NOT EXISTS idx_memories_touch ON memories(last_touched_at);
CREATE INDEX IF NOT EXISTS idx_memories_kind ON memories(kind);
CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_anchor_key ON memories(anchor_key) WHERE anchor_key IS NOT NULL;

-- 记忆↔实体（subject / speaker / mentioned / participant）
CREATE TABLE IF NOT EXISTS memory_entities (
  memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'mentioned',
  entity_id TEXT NOT NULL DEFAULT '',
  etype TEXT,
  eid TEXT,
  name TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (memory_id, role, entity_id)
);
CREATE INDEX IF NOT EXISTS idx_memory_entities_entity ON memory_entities(entity_id);
CREATE INDEX IF NOT EXISTS idx_memory_entities_name ON memory_entities(name);

-- ── FTS5 全文索引（可重建）────────────────────────────────────────────
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  id UNINDEXED,
  title,
  terms,
  content,
  tokenize='unicode61'
);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  chunk_id UNINDEXED,
  doc_id UNINDEXED,
  terms,
  text,
  tokenize='unicode61'
);
CREATE VIRTUAL TABLE IF NOT EXISTS self_actions_fts USING fts5(
  id UNINDEXED,
  content,
  terms,
  intent,
  target_name,
  tokenize='unicode61'
);

-- ── 实体登记表（增强 1）───────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS entities (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL DEFAULT 'person',
  canonical_name TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  is_owner INTEGER NOT NULL DEFAULT 0,
  merged_into TEXT,
  needs_review INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_entities_owner ON entities(is_owner) WHERE is_owner = 1;
CREATE TABLE IF NOT EXISTS entity_accounts (
  platform TEXT NOT NULL,
  account_id TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  is_primary INTEGER NOT NULL DEFAULT 0,
  first_seen_at INTEGER,
  last_seen_at INTEGER,
  PRIMARY KEY (platform, account_id)
);
CREATE TABLE IF NOT EXISTS entity_aliases (
  entity_id TEXT NOT NULL,
  alias TEXT NOT NULL,
  alias_norm TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'nickname',
  scene_key TEXT NOT NULL DEFAULT '',
  weight REAL NOT NULL DEFAULT 1,
  first_seen_at INTEGER,
  last_seen_at INTEGER,
  PRIMARY KEY (entity_id, alias_norm, kind, scene_key)
);
CREATE INDEX IF NOT EXISTS idx_entity_aliases_norm ON entity_aliases(alias_norm);
CREATE TABLE IF NOT EXISTS group_members (
  group_entity_id TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  first_seen_at INTEGER,
  last_seen_at INTEGER,
  source_event TEXT,
  PRIMARY KEY (group_entity_id, entity_id)
);

-- ── 主人档案槽位（增强 2）─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS owner_profile_slots (
  id TEXT PRIMARY KEY,
  slot_key TEXT NOT NULL,
  value TEXT NOT NULL,
  value_norm TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  attribution TEXT,
  owner_confirmed INTEGER NOT NULL DEFAULT 0,
  confidence REAL NOT NULL DEFAULT 0.5,
  sources_json TEXT NOT NULL DEFAULT '[]',
  memory_id TEXT,
  valid_from INTEGER,
  valid_to INTEGER,
  last_confirmed_at INTEGER,
  supersedes TEXT,
  superseded_by TEXT,
  visibility TEXT,
  sensitive_level TEXT NOT NULL DEFAULT 'normal',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_slots_key_status ON owner_profile_slots(slot_key, status);
CREATE INDEX IF NOT EXISTS idx_slots_memory ON owner_profile_slots(memory_id);

-- ── 长内容 / 聊天记录 ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS documents (
  doc_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'note',
  title TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  source TEXT,
  scene_key TEXT,
  entities_json TEXT NOT NULL DEFAULT '[]',
  topics_json TEXT NOT NULL DEFAULT '[]',
  visibility TEXT NOT NULL DEFAULT 'local',
  sensitive INTEGER NOT NULL DEFAULT 0,
  sensitive_level TEXT NOT NULL DEFAULT 'normal',
  permanent INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  time_start INTEGER,
  time_end INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_documents_kind ON documents(kind, archived);
CREATE TABLE IF NOT EXISTS chunks (
  chunk_id TEXT PRIMARY KEY,
  doc_id TEXT NOT NULL REFERENCES documents(doc_id) ON DELETE CASCADE,
  idx INTEGER NOT NULL,
  text TEXT NOT NULL,
  char_len INTEGER NOT NULL DEFAULT 0,
  token_len INTEGER NOT NULL DEFAULT 0,
  time_start INTEGER,
  time_end INTEGER
);
CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks(doc_id, idx);
CREATE TABLE IF NOT EXISTS memory_doc_links (
  memory_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  PRIMARY KEY (memory_id, doc_id)
);
CREATE TABLE IF NOT EXISTS embeddings (
  object_type TEXT NOT NULL,
  object_id TEXT NOT NULL,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vector BLOB,
  text_hash TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (object_type, object_id, model)
);

-- ── 冲突 / 反馈 / 修订 ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS memory_conflicts (
  id TEXT PRIMARY KEY,
  old_id TEXT,
  new_id TEXT,
  field TEXT,
  old_value TEXT,
  new_value TEXT,
  old_sources_json TEXT NOT NULL DEFAULT '[]',
  new_sources_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'open',
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  resolved_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_conflicts_status ON memory_conflicts(status);
CREATE TABLE IF NOT EXISTS memory_feedback (
  id TEXT PRIMARY KEY,
  memory_id TEXT NOT NULL,
  useful INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'model',
  actor TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_feedback_memory ON memory_feedback(memory_id);
CREATE TABLE IF NOT EXISTS memory_revisions (
  id TEXT PRIMARY KEY,
  memory_id TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT,
  reason TEXT,
  evidence_ids_json TEXT NOT NULL DEFAULT '[]',
  model TEXT,
  created_at INTEGER NOT NULL,
  rolled_back_from TEXT
);
CREATE INDEX IF NOT EXISTS idx_revisions_memory ON memory_revisions(memory_id, created_at);

-- ── 运行记录 / 审计 ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS maintenance_runs (
  run_id TEXT PRIMARY KEY,
  started_at INTEGER,
  finished_at INTEGER,
  batch_events INTEGER DEFAULT 0,
  prompt_version TEXT,
  extract_model TEXT,
  verify_model TEXT,
  tokens_in INTEGER DEFAULT 0,
  tokens_out INTEGER DEFAULT 0,
  accepted INTEGER DEFAULT 0,
  rejected INTEGER DEFAULT 0,
  pending INTEGER DEFAULT 0,
  errors INTEGER DEFAULT 0,
  duration_ms INTEGER DEFAULT 0,
  status TEXT DEFAULT 'running',
  summary_json TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS consolidation_runs (
  run_id TEXT PRIMARY KEY,
  started_at INTEGER,
  finished_at INTEGER,
  status TEXT DEFAULT 'running',
  dry_run INTEGER NOT NULL DEFAULT 0,
  model TEXT,
  ops_count INTEGER DEFAULT 0,
  merged INTEGER DEFAULT 0,
  summarized INTEGER DEFAULT 0,
  archived INTEGER DEFAULT 0,
  rolled_back_at INTEGER,
  report_json TEXT NOT NULL DEFAULT '{}',
  error TEXT
);
CREATE TABLE IF NOT EXISTS eval_runs (
  run_id TEXT PRIMARY KEY,
  started_at INTEGER,
  finished_at INTEGER,
  suite TEXT,
  model TEXT,
  metrics_json TEXT NOT NULL DEFAULT '{}',
  details_json TEXT NOT NULL DEFAULT '{}',
  status TEXT DEFAULT 'running'
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  scene_key TEXT,
  actor TEXT,
  action TEXT NOT NULL,
  query TEXT,
  memory_ids_json TEXT NOT NULL DEFAULT '[]',
  detail_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(at);
CREATE TABLE IF NOT EXISTS tombstones (
  id TEXT PRIMARY KEY,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  deleted_at INTEGER NOT NULL,
  reason TEXT,
  actor TEXT
);

-- ── 待确认队列 ──────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS review_queue (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  ref_id TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending',
  reason TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  resolved_by TEXT,
  expires_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_review_status ON review_queue(status, created_at);

-- ── 自我行为账本（append-only）───────────────────────────────────────
CREATE TABLE IF NOT EXISTS self_actions (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  platform TEXT NOT NULL DEFAULT 'system',
  scene_key TEXT NOT NULL DEFAULT '',
  action_type TEXT NOT NULL,
  actor_entity TEXT NOT NULL DEFAULT 'ent_self',
  target_entity TEXT,
  target_ref TEXT,
  target_name TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  content_kind TEXT NOT NULL DEFAULT 'text',
  payload_json TEXT NOT NULL DEFAULT '{}',
  attachments_json TEXT NOT NULL DEFAULT '[]',
  cause_kind TEXT NOT NULL DEFAULT 'system',
  cause_ref TEXT,
  intent TEXT,
  outcome TEXT NOT NULL DEFAULT 'unknown',
  result_ref TEXT,
  error TEXT,
  reflexion TEXT,
  promise_id TEXT,
  linked_inbound_json TEXT NOT NULL DEFAULT '[]',
  linked_memories_json TEXT NOT NULL DEFAULT '[]',
  conversation_turn TEXT,
  visibility TEXT NOT NULL DEFAULT 'local',
  sensitive INTEGER NOT NULL DEFAULT 0,
  dedupe_key TEXT,
  resolved_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_self_actions_dedupe ON self_actions(dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_self_actions_scene_at ON self_actions(scene_key, at DESC);
CREATE INDEX IF NOT EXISTS idx_self_actions_at ON self_actions(at DESC);

-- ── 主动回忆与定时提醒（5）──────────────────────────────────────────
CREATE TABLE IF NOT EXISTS reminders (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  source_type TEXT,
  source_id TEXT,
  target_entity TEXT,
  title TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL DEFAULT '',
  due_at INTEGER,
  recurrence TEXT NOT NULL DEFAULT 'none',
  fire_time TEXT NOT NULL DEFAULT '09:00',
  advance_days_json TEXT NOT NULL DEFAULT '[0]',
  deliver_scope TEXT NOT NULL DEFAULT 'owner_private',
  status TEXT NOT NULL DEFAULT 'active',
  created_by TEXT NOT NULL DEFAULT 'system',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_fired_at INTEGER,
  snooze_until INTEGER,
  expire_at INTEGER,
  sensitive INTEGER NOT NULL DEFAULT 0,
  visibility TEXT NOT NULL DEFAULT 'owner'
);
CREATE TABLE IF NOT EXISTS reminder_deliveries (
  id TEXT PRIMARY KEY,
  reminder_id TEXT NOT NULL,
  occurrence_key TEXT NOT NULL,
  due_at INTEGER,
  delivered_at INTEGER NOT NULL,
  scene_key TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT 'inline',
  outcome TEXT NOT NULL DEFAULT 'shown',
  UNIQUE(reminder_id, occurrence_key, mode)
);

-- ── 记忆缺口（7）────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS memory_gaps (
  id TEXT PRIMARY KEY,
  gap_key TEXT NOT NULL UNIQUE,
  gap_type TEXT NOT NULL,
  question TEXT NOT NULL,
  slot_key TEXT,
  target_entity TEXT,
  scene_key TEXT NOT NULL DEFAULT '',
  asked_by_entity TEXT,
  context_event_ids_json TEXT NOT NULL DEFAULT '[]',
  occurrences INTEGER NOT NULL DEFAULT 1,
  importance REAL NOT NULL DEFAULT 0.3,
  status TEXT NOT NULL DEFAULT 'open',
  resolution_memory_id TEXT,
  resolution_note TEXT,
  first_seen_at INTEGER,
  last_seen_at INTEGER,
  last_asked_at INTEGER,
  sensitive INTEGER NOT NULL DEFAULT 0,
  visibility TEXT NOT NULL DEFAULT 'local',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gaps_status ON memory_gaps(status, importance DESC);

-- ── 工作记忆（3）────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS working_states (
  scene_key TEXT PRIMARY KEY,
  platform TEXT NOT NULL DEFAULT '',
  scene_kind TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  topics_json TEXT NOT NULL DEFAULT '[]',
  open_threads_json TEXT NOT NULL DEFAULT '[]',
  recent_exchanges_json TEXT NOT NULL DEFAULT '[]',
  ambient_json TEXT NOT NULL DEFAULT '{}',
  events_since_summary INTEGER NOT NULL DEFAULT 0,
  last_event_id TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  last_activity_at INTEGER,
  last_summarized_at INTEGER,
  last_injected_at INTEGER,
  archived INTEGER NOT NULL DEFAULT 0,
  source_event_ids_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);
`;

/** 建全部记忆表，幂等；返回 schema_version。 */
export function ensureMemorySchema(db) {
  db.exec(DDL);
  const existing = Number(getMeta(db, 'schema_version', '0'));
  // v2：events 增加 actor_role 列（self / owner / other）。旧库幂等补列 + 回填。
  let cols = new Set();
  try { cols = new Set(db.prepare('PRAGMA table_info(events)').all().map((r) => String(r.name))); } catch {}
  if (!cols.has('actor_role')) {
    try { db.exec('ALTER TABLE events ADD COLUMN actor_role TEXT'); } catch { /* 已存在/并发补列 */ }
  }
  try {
    // 回填：QQ 自发消息、QQ空间 isSelf 事件、B 站自发回执（watch/comment 等）。
    db.exec(`UPDATE events SET actor_role = 'self' WHERE actor_role IS NULL AND (
      kind = 'self_message'
      OR (platform = 'qzone' AND json_extract(metadata_json, '$.isSelf') IN (1, 'true'))
      OR (platform = 'bili' AND json_extract(metadata_json, '$.source') = 'bili'
          AND substr(COALESCE(json_extract(metadata_json, '$.actionType'), ''), 1, 5) = 'bili_'
          AND actor_name IN ('我', '鲸小汐'))
    )`);
  } catch { /* 旧库 metadata 异常时跳过回填，读取时仍有 eventActorRole 兜底 */ }
  if (!existing || existing < MEMORY_SCHEMA_VERSION) setMeta(db, 'schema_version', String(MEMORY_SCHEMA_VERSION));
  // 未来的版本迁移在此按 existing < N 分支执行（每个版本一个事务）。
  return Number(getMeta(db, 'schema_version', String(MEMORY_SCHEMA_VERSION)));
}

export const MEMORY_TABLES = Object.freeze([
  'events', 'memories', 'memory_entities', 'memories_fts', 'chunks_fts', 'self_actions_fts',
  'entities', 'entity_accounts', 'entity_aliases', 'group_members', 'owner_profile_slots',
  'documents', 'chunks', 'memory_doc_links', 'embeddings', 'memory_conflicts', 'memory_feedback',
  'memory_revisions', 'maintenance_runs', 'consolidation_runs', 'eval_runs', 'audit_log',
  'tombstones', 'review_queue', 'self_actions', 'reminders', 'reminder_deliveries',
  'memory_gaps', 'working_states',
]);
