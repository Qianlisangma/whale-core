// 自我层数据库结构：只新增表，不改 memory/persona/diary 的旧表。
// 建在各角色自己的 memory.sqlite 里 → 每个角色天然各有一本自我档案。

export function ensureSelfSchema(db) {
  if (!db || typeof db.exec !== 'function') throw new Error('ensureSelfSchema 需要数据库连接');
  db.exec(`
    CREATE TABLE IF NOT EXISTS self_profile (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      content TEXT NOT NULL DEFAULT '',
      version INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0,
      updated_by TEXT NOT NULL DEFAULT 'self'
    );

    CREATE TABLE IF NOT EXISTS self_profile_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      version INTEGER NOT NULL,
      content TEXT NOT NULL,
      section TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      evidence_json TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS self_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      mood TEXT NOT NULL DEFAULT '',
      mood_why TEXT NOT NULL DEFAULT '',
      mood_at INTEGER NOT NULL DEFAULT 0,
      mood_expires_at INTEGER NOT NULL DEFAULT 0,
      energy REAL NOT NULL DEFAULT 0.5,
      energy_at INTEGER NOT NULL DEFAULT 0,
      focus_json TEXT NOT NULL DEFAULT '[]',
      unsent_json TEXT NOT NULL DEFAULT '[]',
      last_night_json TEXT NOT NULL DEFAULT '{}',
      last_wake_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS self_intentions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      why TEXT NOT NULL DEFAULT '',
      origin TEXT NOT NULL DEFAULT 'own',
      status TEXT NOT NULL DEFAULT 'open',
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0,
      closed_at INTEGER NOT NULL DEFAULT 0,
      close_reason TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS self_reflect_runs (
      day TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      trigger TEXT NOT NULL DEFAULT '',
      output_json TEXT NOT NULL DEFAULT '',
      applied INTEGER NOT NULL DEFAULT 0,
      error TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS self_declines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      what TEXT NOT NULL,
      why TEXT NOT NULL DEFAULT '',
      at INTEGER NOT NULL DEFAULT 0
    );
  `);
  return true;
}
