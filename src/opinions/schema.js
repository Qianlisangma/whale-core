// 意见箱 SQLite 表结构（与记忆库共用 memory.sqlite 句柄，但表独立，不进入记忆检索）。

export const OPINION_STATUSES = Object.freeze(['new', 'read', 'accepted', 'resolved', 'declined', 'archived']);
/** 未关闭状态：同指纹命中这些状态才合并 occurrences。 */
export const OPEN_STATUSES = Object.freeze(['new', 'read', 'accepted']);
/** 已关闭状态：不再合并、不再自动通知。 */
export const CLOSED_STATUSES = Object.freeze(['resolved', 'declined', 'archived']);
export const NOTIFY_STATUSES = Object.freeze(['none', 'pending', 'sent', 'failed', 'rate_limited']);
export const OPINION_CATEGORIES = Object.freeze(['suggestion', 'complaint', 'wish', 'bug_minor', 'bug_critical', 'other']);
export const OPINION_SOURCES = Object.freeze(['agent', 'owner', 'monitor', 'agent_reflection']);
export const REFLECT_RUN_STATUSES = Object.freeze(['ok', 'failed', 'skipped_idle', 'skipped_hours']);
export const REFLECT_TRIGGERS = Object.freeze(['schedule', 'manual']);

/**
 * 建表（幂等）：opinions / opinion_events / opinion_reflect_runs / opinion_reflect_state。
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function ensureOpinionSchema(db) {
  if (!db || typeof db.exec !== 'function') throw new Error('ensureOpinionSchema 需要 db 句柄');

  db.exec(`
    CREATE TABLE IF NOT EXISTS opinions (
      id TEXT PRIMARY KEY,
      tier INTEGER NOT NULL CHECK (tier IN (1, 2, 3)),
      category TEXT NOT NULL DEFAULT 'other',
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      evidence TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'agent',
      fingerprint TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'new'
        CHECK (status IN ('new', 'read', 'accepted', 'resolved', 'declined', 'archived')),
      occurrences INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      owner_reply TEXT NOT NULL DEFAULT '',
      owner_reply_at INTEGER,
      notify_status TEXT NOT NULL DEFAULT 'none'
        CHECK (notify_status IN ('none', 'pending', 'sent', 'failed', 'rate_limited')),
      notify_attempts INTEGER NOT NULL DEFAULT 0,
      notified_at INTEGER,
      last_notify_at INTEGER,
      next_notify_at INTEGER,
      last_notify_error TEXT,
      resolved_at INTEGER,
      reflection_run_id TEXT,
      cause_kind TEXT NOT NULL DEFAULT 'event',
      memory_id TEXT,
      memory_write_status TEXT NOT NULL DEFAULT 'not_written',
      memory_write_attempts INTEGER NOT NULL DEFAULT 0,
      memory_last_error TEXT,
      self_action_status TEXT NOT NULL DEFAULT 'not_written',
      self_action_id TEXT,
      self_action_attempts INTEGER NOT NULL DEFAULT 0,
      self_action_last_error TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_opinions_status_tier ON opinions(status, tier);
    CREATE INDEX IF NOT EXISTS idx_opinions_fingerprint ON opinions(fingerprint, status);
    CREATE INDEX IF NOT EXISTS idx_opinions_created_at ON opinions(created_at);
    CREATE INDEX IF NOT EXISTS idx_opinions_last_seen ON opinions(last_seen_at);
    CREATE INDEX IF NOT EXISTS idx_opinions_notify ON opinions(notify_status, next_notify_at);
    CREATE INDEX IF NOT EXISTS idx_opinions_memory ON opinions(memory_write_status, self_action_status);
    CREATE INDEX IF NOT EXISTS idx_opinions_reflection_run ON opinions(reflection_run_id);

    CREATE TABLE IF NOT EXISTS opinion_events (
      id TEXT PRIMARY KEY,
      opinion_id TEXT NOT NULL,
      at INTEGER NOT NULL,
      actor TEXT NOT NULL DEFAULT 'system',
      event TEXT NOT NULL,
      detail_json TEXT NOT NULL DEFAULT '{}'
    );

    CREATE INDEX IF NOT EXISTS idx_opinion_events_opinion ON opinion_events(opinion_id, at);
    CREATE INDEX IF NOT EXISTS idx_opinion_events_event_at ON opinion_events(event, at);

    CREATE TABLE IF NOT EXISTS opinion_reflect_runs (
      id TEXT PRIMARY KEY,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      trigger TEXT NOT NULL DEFAULT 'schedule',
      status TEXT NOT NULL,
      model TEXT,
      prompt_version TEXT,
      session_id TEXT,
      tokens_in INTEGER NOT NULL DEFAULT 0,
      tokens_out INTEGER NOT NULL DEFAULT 0,
      items_submitted INTEGER NOT NULL DEFAULT 0,
      tiers_json TEXT NOT NULL DEFAULT '{}',
      summary TEXT,
      error TEXT,
      prompt_chars INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_opinion_reflect_runs_started ON opinion_reflect_runs(started_at DESC);

    CREATE TABLE IF NOT EXISTS opinion_reflect_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      last_run_at INTEGER,
      last_ok_at INTEGER,
      next_run_at INTEGER,
      last_trigger TEXT,
      last_status TEXT,
      watermark_event_id TEXT,
      watermark_memory_at INTEGER,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      session_id TEXT,
      session_started_date TEXT,
      session_wake_count INTEGER NOT NULL DEFAULT 0,
      daily_count INTEGER NOT NULL DEFAULT 0,
      daily_date TEXT,
      total_runs INTEGER NOT NULL DEFAULT 0,
      total_items INTEGER NOT NULL DEFAULT 0,
      scheduled_interval_minutes INTEGER,
      updated_at INTEGER
    );
  `);

  // 单行状态表：确保 id=1 的行存在
  db.prepare('INSERT OR IGNORE INTO opinion_reflect_state(id) VALUES (1)').run();
}
