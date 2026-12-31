// SQLite 连接与事务小工具（Node 内置 node:sqlite，无第三方依赖）。
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** 打开数据库并设置 WAL/外键/忙等。dbPath 可为 ':memory:' 或文件路径。 */
export function openDatabase(dbPath) {
  if (!dbPath) throw new Error('openDatabase 需要 dbPath');
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('PRAGMA busy_timeout = 5000;');
  } catch {
    // 内存库或不支持 WAL 的场景忽略 PRAGMA 失败
  }
  return db;
}

// 同一连接上的嵌套事务用 SAVEPOINT 实现；外层 BEGIN IMMEDIATE / COMMIT / ROLLBACK 不变。
const TRANSACTION_DEPTH = new WeakMap();

export function transaction(db, fn) {
  const depth = TRANSACTION_DEPTH.get(db) || 0;
  if (depth === 0) {
    db.exec('BEGIN IMMEDIATE');
    TRANSACTION_DEPTH.set(db, 1);
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch {}
      throw e;
    } finally {
      TRANSACTION_DEPTH.set(db, 0);
    }
  }
  const savepoint = `sp_${depth}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  db.exec(`SAVEPOINT ${savepoint}`);
  TRANSACTION_DEPTH.set(db, depth + 1);
  try {
    const result = fn();
    db.exec(`RELEASE ${savepoint}`);
    return result;
  } catch (e) {
    try {
      db.exec(`ROLLBACK TO ${savepoint}`);
      db.exec(`RELEASE ${savepoint}`);
    } catch {}
    throw e;
  } finally {
    TRANSACTION_DEPTH.set(db, depth);
  }
}

export function getMeta(db, key, fallback = null) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(String(key));
  return row ? row.value : fallback;
}

export function setMeta(db, key, value) {
  db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(String(key), String(value));
}

/** 取一组列的最小/最大值等安全整数。 */
export function toSqlBool(v) {
  return v ? 1 : 0;
}
