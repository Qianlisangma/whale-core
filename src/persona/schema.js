// 鲸小汐核心 · 人设成长与关系层：SQLite 表结构。
// 所有表统一 persona_ 前缀，可安全建在共享的 memory.sqlite 中；ensurePersonaSchema 幂等。
export const PERSONA_SCHEMA_VERSION = 2;

export const PERSONA_TABLES = Object.freeze([
  'persona_meta',
  'persona_growth_traits',
  'persona_growth_evidence',
  'persona_relationships',
  'persona_rel_evidence',
  'persona_rel_signals',
  'persona_rel_traits',
  'persona_rel_trait_evidence',
  'persona_revisions',
]);

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS persona_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 成长特质（全局，只来自全局可见行为证据；不存任何人的私聊细节）
CREATE TABLE IF NOT EXISTS persona_growth_traits (
  id TEXT PRIMARY KEY,
  trait_key TEXT NOT NULL UNIQUE,          -- 规范化值，如 'verbal:好耶'
  category TEXT NOT NULL,                  -- verbal | interest | self
  label TEXT NOT NULL DEFAULT '',          -- 注入用的人话名称
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'candidate',-- candidate | active | dormant | retired | rejected
  locked INTEGER NOT NULL DEFAULT 0,       -- 手动锁死 / 主人明说锁定（生效期间不降级）
  lock_expires_at INTEGER,                 -- 到期时间（ms）；NULL=永久
  owner_approved INTEGER NOT NULL DEFAULT 0,-- 主人在 suggest 模式下确认过
  rejection_reason TEXT,
  source TEXT NOT NULL DEFAULT 'auto',     -- auto | owner | manual
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  activated_at INTEGER,
  last_evidence_at INTEGER,
  heat REAL NOT NULL DEFAULT 0,            -- 最近一次评估缓存（读取时仍按当前参数现算）
  strength REAL NOT NULL DEFAULT 0,
  occurrences INTEGER NOT NULL DEFAULT 0,
  distinct_days INTEGER NOT NULL DEFAULT 0,
  last_evaluated_at INTEGER,
  manual_strength REAL                   -- 主人手改的强度覆盖值（NULL=按证据自动算）
);

-- 成长证据流水（每 trait 最多保留最近 50 条；锁定证据优先保留）
CREATE TABLE IF NOT EXISTS persona_growth_evidence (
  id TEXT PRIMARY KEY,
  trait_id TEXT NOT NULL REFERENCES persona_growth_traits(id) ON DELETE CASCADE,
  at INTEGER NOT NULL,
  day TEXT NOT NULL,
  b REAL NOT NULL,
  sign INTEGER NOT NULL,                   -- +1 正证 / -1 反证
  locked INTEGER NOT NULL DEFAULT 0,       -- 1=不衰减（主人明说）
  source TEXT NOT NULL DEFAULT '',
  source_id TEXT,
  quote TEXT NOT NULL DEFAULT '',
  dedupe_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(trait_id, dedupe_key)
);

-- 关系（只做人，不做群；存储键 platform + person_id，每人一份绝不共用）
CREATE TABLE IF NOT EXISTS persona_relationships (
  id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  person_id TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  is_owner INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  archived_at INTEGER,
  archive_summary TEXT NOT NULL DEFAULT '',
  first_met_at INTEGER NOT NULL,
  last_interaction_at INTEGER NOT NULL,
  interaction_count INTEGER NOT NULL DEFAULT 0,
  closeness REAL NOT NULL DEFAULT 0,       -- 最近一次评估缓存
  warmth REAL NOT NULL DEFAULT 0,
  locked_address TEXT,                     -- 称呼（不衰减，直到改口）
  locked_boundaries_json TEXT NOT NULL DEFAULT '[]',   -- 雷点/禁忌
  locked_preferences_json TEXT NOT NULL DEFAULT '[]',  -- 明确偏好
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_evaluated_at INTEGER,
  manual_closeness REAL,                 -- 主人手改的亲近度覆盖值（NULL=自动）
  manual_warmth REAL,                    -- 主人手改的温度覆盖值（NULL=自动）
  UNIQUE(platform, person_id)
);

-- 亲近度 / 情绪温度的证据流水（每 target 最多保留最近 50 条）
CREATE TABLE IF NOT EXISTS persona_rel_evidence (
  id TEXT PRIMARY KEY,
  rel_id TEXT NOT NULL REFERENCES persona_relationships(id) ON DELETE CASCADE,
  target TEXT NOT NULL,                    -- closeness | warmth
  at INTEGER NOT NULL,
  day TEXT NOT NULL,
  b REAL NOT NULL,
  sign INTEGER NOT NULL,
  locked INTEGER NOT NULL DEFAULT 0,
  category TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT '',
  source_id TEXT,
  quote TEXT NOT NULL DEFAULT '',
  signal_id TEXT,
  dedupe_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(rel_id, target, dedupe_key)
);

-- 关系信号原始记录（冲突跨天规则等审计依据）
CREATE TABLE IF NOT EXISTS persona_rel_signals (
  id TEXT PRIMARY KEY,
  rel_id TEXT NOT NULL REFERENCES persona_relationships(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  person_id TEXT NOT NULL,
  category TEXT NOT NULL,
  quality TEXT,
  at INTEGER NOT NULL,
  day TEXT NOT NULL,
  b REAL,
  sign INTEGER,
  source TEXT NOT NULL DEFAULT '',
  source_id TEXT,
  text TEXT NOT NULL DEFAULT '',
  dedupe_key TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  UNIQUE(rel_id, dedupe_key)
);

-- 关系特质（按人存：共同话题 / 相处方式 / 软敏感话题）
CREATE TABLE IF NOT EXISTS persona_rel_traits (
  id TEXT PRIMARY KEY,
  rel_id TEXT NOT NULL REFERENCES persona_relationships(id) ON DELETE CASCADE,
  trait_key TEXT NOT NULL,                 -- 如 'topic:游戏'
  kind TEXT NOT NULL,                      -- topic | style | sensitivity
  value TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'candidate',-- candidate | active | dormant | retired | rejected
  locked INTEGER NOT NULL DEFAULT 0,
  owner_approved INTEGER NOT NULL DEFAULT 0,
  rejection_reason TEXT,
  source TEXT NOT NULL DEFAULT 'auto',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  activated_at INTEGER,
  last_evidence_at INTEGER,
  heat REAL NOT NULL DEFAULT 0,
  strength REAL NOT NULL DEFAULT 0,
  occurrences INTEGER NOT NULL DEFAULT 0,
  distinct_days INTEGER NOT NULL DEFAULT 0,
  last_evaluated_at INTEGER,
  manual_strength REAL,                  -- 主人手改的强度覆盖值（NULL=按证据自动算）
  UNIQUE(rel_id, trait_key)
);

-- 关系特质证据流水（每 trait 最多保留最近 50 条）
CREATE TABLE IF NOT EXISTS persona_rel_trait_evidence (
  id TEXT PRIMARY KEY,
  trait_id TEXT NOT NULL REFERENCES persona_rel_traits(id) ON DELETE CASCADE,
  at INTEGER NOT NULL,
  day TEXT NOT NULL,
  b REAL NOT NULL,
  sign INTEGER NOT NULL,
  locked INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT '',
  source_id TEXT,
  quote TEXT NOT NULL DEFAULT '',
  dedupe_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(trait_id, dedupe_key)
);

-- 变化版本记录（前后状态、原因、证据 id，可审计 / 回滚）
CREATE TABLE IF NOT EXISTS persona_revisions (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,                     -- growth | relationship | config
  target_type TEXT NOT NULL,               -- growth_trait | rel_trait | relationship | config | collection
  target_id TEXT NOT NULL,
  entity_id TEXT NOT NULL,                 -- 成长 trait id / 关系 id / 'persona'
  action TEXT NOT NULL,
  actor TEXT NOT NULL DEFAULT 'auto',      -- auto | owner | system
  reason TEXT NOT NULL DEFAULT '',
  before_json TEXT,
  after_json TEXT,
  evidence_ids_json TEXT NOT NULL DEFAULT '[]',
  day TEXT NOT NULL,                       -- 每日自动转正计数用（按配置时区）
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_persona_growth_evidence_trait ON persona_growth_evidence(trait_id, at);
CREATE INDEX IF NOT EXISTS idx_persona_growth_evidence_day ON persona_growth_evidence(trait_id, day);
CREATE INDEX IF NOT EXISTS idx_persona_rel_evidence_rel ON persona_rel_evidence(rel_id, target, at);
CREATE INDEX IF NOT EXISTS idx_persona_rel_signals_rel ON persona_rel_signals(rel_id, category, at);
CREATE INDEX IF NOT EXISTS idx_persona_rel_traits_rel ON persona_rel_traits(rel_id, status);
CREATE INDEX IF NOT EXISTS idx_persona_rel_trait_evidence_trait ON persona_rel_trait_evidence(trait_id, at);
CREATE INDEX IF NOT EXISTS idx_persona_revisions_scope_day ON persona_revisions(scope, action, day);
CREATE INDEX IF NOT EXISTS idx_persona_revisions_target ON persona_revisions(scope, target_type, target_id, created_at);
`;

// 旧库增量列（幂等）：CREATE TABLE IF NOT EXISTS 不会给已有表加列，这里补。
const PERSONA_COLUMN_MIGRATIONS = Object.freeze([
  ['persona_growth_traits', 'manual_strength', 'REAL'],
  ['persona_relationships', 'manual_closeness', 'REAL'],
  ['persona_relationships', 'manual_warmth', 'REAL'],
  ['persona_rel_traits', 'manual_strength', 'REAL'],
]);

function ensureColumn(db, table, column, decl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
}

/**
 * 建表（幂等）。只创建 / 索引 persona_ 前缀的表，不改动共享库中其它模块的表。
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function ensurePersonaSchema(db) {
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') {
    throw new TypeError('ensurePersonaSchema 需要一个 node:sqlite DatabaseSync 实例');
  }
  db.exec(SCHEMA_SQL);
  for (const [table, column, decl] of PERSONA_COLUMN_MIGRATIONS) ensureColumn(db, table, column, decl);
  db.prepare('INSERT INTO persona_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run('schema_version', String(PERSONA_SCHEMA_VERSION));
  return { version: PERSONA_SCHEMA_VERSION, tables: [...PERSONA_TABLES] };
}
