// 记忆数据库备份 / 列表 / 恢复 / JSONL 导出导入（全部本地文件，无第三方依赖）。
// 备份用 SQLite 的 VACUUM INTO（一致性快照）；恢复是离线文件操作，调用前必须先关闭数据库连接。
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { transaction } from '../db.js';

const SQLITE_HEADER = 'SQLite format 3\u0000';

function nowValue(now) {
  if (typeof now === 'function') return Number(now());
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  return Date.now();
}

/** Asia/Shanghai 墙钟时间：YYYYMMDD-HHmm。 */
export function fileStamp(ms = Date.now(), withSeconds = false) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', ...(withSeconds ? { second: '2-digit' } : {}),
      hourCycle: 'h23',
    }).formatToParts(new Date(ms));
    const get = (t) => parts.find((p) => p.type === t)?.value ?? '';
    const base = `${get('year')}${get('month')}${get('day')}-${get('hour')}${get('minute')}`;
    return withSeconds ? `${base}${get('second')}` : base;
  } catch {
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, '0');
    const base = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}`;
    return withSeconds ? `${base}${p(d.getUTCSeconds())}` : base;
  }
}

function safeLabel(label) {
  return String(label || 'memory').replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 40) || 'memory';
}

/**
 * 用 VACUUM INTO 备份记忆数据库。
 * @returns {{ok:boolean, path:string|null, sizeBytes:number, pruned?:number, error?:string}}
 */
export function backupMemoryDatabase(db, { dir, keep = 14, now, label = 'memory', dbPath = null } = {}) {
  if (!db || typeof db.prepare !== 'function') return { ok: false, path: null, sizeBytes: 0, error: 'missing_db' };
  if (!dir) return { ok: false, path: null, sizeBytes: 0, error: 'missing_dir' };
  const tNow = nowValue(now);
  const prefix = safeLabel(label);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const base = `${prefix}-${fileStamp(tNow)}`;
    let file = path.join(dir, `${base}.sqlite`);
    let seq = 1;
    while (fs.existsSync(file)) file = path.join(dir, `${base}-${seq++}.sqlite`);
    try {
      db.prepare('VACUUM INTO ?').run(file);
    } catch (e) {
      // 少数旧版 SQLite 对绑定参数支持不佳时，退回转义字面量
      try { fs.rmSync(file, { force: true }); } catch {}
      const literal = file.replace(/'/g, "''");
      db.exec(`VACUUM INTO '${literal}'`);
    }
    const sizeBytes = Number(fs.statSync(file).size || 0);
    let pruned = 0;
    const keepN = Number(keep);
    if (Number.isFinite(keepN) && keepN > 0) {
      const list = listBackups(dir, { label: prefix });
      for (const item of list.slice(keepN)) {
        try { fs.unlinkSync(item.path); pruned += 1; } catch {}
      }
    }
    return { ok: true, path: file, sizeBytes, pruned };
  } catch (e) {
    // 清理可能留下的半成品
    try {
      const leftovers = fs.readdirSync(dir).filter((f) => f.startsWith(`${prefix}-`) && f.endsWith('.sqlite') && !fs.statSync(path.join(dir, f)).size);
      for (const f of leftovers) { try { fs.unlinkSync(path.join(dir, f)); } catch {} }
    } catch {}
    return { ok: false, path: null, sizeBytes: 0, error: String(e?.message || e) };
  }
}

/** 列出备份（按文件名倒序 = 新的在前）。 */
export function listBackups(dir, { label = 'memory' } = {}) {
  if (!dir) return [];
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const prefix = label ? `${safeLabel(label)}-` : '';
  const items = [];
  for (const name of names) {
    if (!name.toLowerCase().endsWith('.sqlite')) continue;
    if (prefix && !name.startsWith(prefix)) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (!st.isFile()) continue;
      items.push({ name, path: full, sizeBytes: st.size, mtimeMs: st.mtimeMs });
    } catch {}
  }
  // 文件名排序：时间戳新的在前；同分钟按序号大的在前（无序号视为 0，-1、-2 依次更新）
  const sortKey = (name) => {
    const m = /-(\d{8})-(\d{4})(?:-(\d+))?\.sqlite$/i.exec(name);
    if (!m) return { stamp: '', seq: 0 };
    return { stamp: `${m[1]}${m[2]}`, seq: m[3] ? Number(m[3]) : 0 };
  };
  items.sort((a, b) => {
    const ka = sortKey(a.name); const kb = sortKey(b.name);
    if (ka.stamp !== kb.stamp) return ka.stamp < kb.stamp ? 1 : -1;
    if (ka.seq !== kb.seq) return kb.seq - ka.seq;
    return a.name < b.name ? 1 : a.name > b.name ? -1 : 0;
  });
  return items;
}

/** 校验一个 SQLite 文件：头 + integrity_check + 是否含 memories 表。 */
export function verifySqliteFile(file) {
  try {
    if (!fs.existsSync(file)) return { ok: false, error: 'file_not_found' };
    const fd = fs.openSync(file, 'r');
    let header;
    try {
      const buf = Buffer.alloc(16);
      const n = fs.readSync(fd, buf, 0, 16, 0);
      header = n === 16 ? buf.toString('latin1') : '';
    } finally { fs.closeSync(fd); }
    if (header !== SQLITE_HEADER) return { ok: false, error: 'invalid_sqlite_header' };
    let check;
    const probe = new DatabaseSync(file, { readOnly: true });
    try {
      const row = probe.prepare('PRAGMA integrity_check').get();
      check = row ? Object.values(row)[0] : '';
      const tables = probe.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('memories','events','meta')").all().map((r) => r.name);
      probe.close();
      if (String(check).toLowerCase() !== 'ok') return { ok: false, error: `integrity_check_failed:${String(check).slice(0, 80)}` };
      if (!tables.includes('memories')) return { ok: false, error: 'missing_memories_table' };
      return { ok: true, tables };
    } catch (e) {
      try { probe.close(); } catch {}
      return { ok: false, error: `sqlite_open_failed:${String(e?.message || e).slice(0, 120)}` };
    }
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

/**
 * 用备份覆盖当前库文件。调用方必须先关闭当前数据库连接（本函数只做文件级操作）。
 * 覆盖前会校验备份文件，并把当前库（含 -wal/-shm）复制到安全备份目录。
 * @returns {{ok:boolean, restored?:boolean, target?:string, safetyBackup?:string|null, error?:string}}
 */
export function restoreBackup(dbPath, backupPath, { safetyBackupDir } = {}) {
  if (!dbPath || !backupPath) return { ok: false, error: 'missing_path' };
  const target = path.resolve(String(dbPath));
  const source = path.resolve(String(backupPath));
  if (!fs.existsSync(source)) return { ok: false, error: 'backup_not_found' };
  const check = verifySqliteFile(source);
  if (!check.ok) return { ok: false, error: check.error };
  let safetyBackup = null;
  try {
    if (fs.existsSync(target)) {
      const dir = safetyBackupDir || path.join(path.dirname(target), 'backups');
      fs.mkdirSync(dir, { recursive: true });
      let safety = path.join(dir, `pre-restore-${fileStamp(Date.now(), true)}.sqlite`);
      let seq = 1;
      while (fs.existsSync(safety)) safety = path.join(dir, `pre-restore-${fileStamp(Date.now(), true)}-${seq++}.sqlite`);
      fs.copyFileSync(target, safety);
      for (const suffix of ['-wal', '-shm']) {
        if (fs.existsSync(target + suffix)) {
          try { fs.copyFileSync(target + suffix, safety + suffix); } catch {}
        }
      }
      safetyBackup = safety;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.restore-${process.pid}-${Date.now()}.tmp`;
    fs.copyFileSync(source, tmp);
    fs.copyFileSync(tmp, target);
    try { fs.unlinkSync(tmp); } catch {}
    // 旧 WAL/SHM 不能保留，否则 SQLite 会把旧日志重放到恢复后的库上
    for (const suffix of ['-wal', '-shm']) {
      try { fs.rmSync(target + suffix, { force: true }); } catch {}
    }
    return { ok: true, restored: true, target, backupPath: source, safetyBackup };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

const EXPORT_TABLES = Object.freeze([
  'memories', 'memory_entities', 'owner_profile_slots', 'memory_conflicts', 'memory_revisions',
  'entities', 'entity_accounts', 'entity_aliases',
]);

function tableExists(db, table) {
  try {
    return !!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  } catch { return false; }
}

/** 导出记忆相关表为 JSONL（每行 {type:'meta'|'row', table, data}）。 */
export function exportMemoriesJsonl({ db, path: outPath } = {}) {
  if (!db || !outPath) return { ok: false, error: 'missing_args' };
  try {
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    const counts = {};
    let total = 0;
    const lines = [];
    const meta = {
      type: 'meta', app: 'whale-core', kind: 'memories-jsonl', version: 1,
      exportedAt: Date.now(), tables: EXPORT_TABLES,
    };
    lines.push(JSON.stringify(meta));
    for (const table of EXPORT_TABLES) {
      if (!tableExists(db, table)) { counts[table] = 0; continue; }
      const rows = db.prepare(`SELECT * FROM ${table}`).all();
      counts[table] = rows.length;
      for (const row of rows) {
        lines.push(JSON.stringify({ type: 'row', table, data: { ...row } }));
        total += 1;
      }
    }
    fs.writeFileSync(outPath, `${lines.join('\n')}\n`, 'utf8');
    return { ok: true, path: outPath, counts, total, sizeBytes: Number(fs.statSync(outPath).size || 0) };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

/** 导入 JSONL：mode='merge'（INSERT OR REPLACE）或 'replace'（先清空导出涉及的表）。 */
export function importMemoriesJsonl({ db, path: inPath, mode = 'merge' } = {}) {
  if (!db || !inPath) return { ok: false, error: 'missing_args' };
  if (!['merge', 'replace'].includes(mode)) return { ok: false, error: 'invalid_mode' };
  let lines;
  try { lines = fs.readFileSync(inPath, 'utf8').split(/\r?\n/); }
  catch (e) { return { ok: false, error: String(e?.message || e) }; }
  const records = [];
  for (const line of lines) {
    const s = line.trim();
    if (!s) continue;
    let obj;
    try { obj = JSON.parse(s); } catch { continue; }
    if (obj?.type === 'row' && EXPORT_TABLES.includes(obj.table) && obj.data && typeof obj.data === 'object') records.push(obj);
  }
  try {
    const counts = {};
    transaction(db, () => {
      if (mode === 'replace') {
        for (const table of [...EXPORT_TABLES].reverse()) {
          if (tableExists(db, table)) { try { db.prepare(`DELETE FROM ${table}`).run(); } catch {} }
        }
      }
      for (const rec of records) {
        const table = rec.table;
        if (!tableExists(db, table)) continue;
        const cols = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
        const keys = Object.keys(rec.data).filter((k) => cols.has(k));
        if (!keys.length) continue;
        const sql = `INSERT OR REPLACE INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`;
        db.prepare(sql).run(...keys.map((k) => rec.data[k]));
        counts[table] = (counts[table] || 0) + 1;
      }
    });
    return { ok: true, mode, imported: Object.values(counts).reduce((a, b) => a + b, 0), counts };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}
