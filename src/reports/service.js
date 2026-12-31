// 鲸小汐核心 · 报备中心（DSH 侧栏「小汐报备」的数据层）。
//
// 设计：
//   · 取代原先评论/回复/动态发出去后往 QQ 刷报备消息的做法；推荐主人仍走 QQ，不在这里。
//   · 报备正文追加到 <roleDir>/reports/entries.jsonl（append-only，崩溃/并发追加不互相覆盖）。
//   · 已读状态单独放 reports/read-state.json（只由宿主读写，原子替换）。
//   · 条目字段：{ id, at, kind, title, text, bvid?, rpid?, dynId?, url?, source? }。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const REPORT_GROUPS = Object.freeze({
  comment: '评论',
  reply: '回复',
  ta: '搭话',
  share: '分享评论',
  dynamic: '动态',
  image_dynamic: '图文动态',
  share_dynamic: '分享动态',
  daily_dynamic: '定时动态',
  dm_reply: '私信回复',
  attack_pending: '待审攻击',
  reply_draft: '待审回复',
  other: '其他',
});

export function reportGroup(kind) {
  const k = String(kind || '').trim().toLowerCase();
  if (['comment', 'reply', 'ta', 'share'].includes(k)) return 'comment';
  if (['dynamic', 'image_dynamic', 'share_dynamic', 'daily_dynamic'].includes(k)) return 'dynamic';
  return 'other';
}

export function reportKindLabel(kind) {
  const k = String(kind || '').trim().toLowerCase();
  return REPORT_GROUPS[k] || k || '其他';
}

function clip(s, max) {
  const v = String(s ?? '').replace(/\r\n/g, '\n').trim();
  return v.length > max ? `${v.slice(0, max - 1)}…` : v;
}

function cleanKind(kind) {
  const k = String(kind ?? '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, 40);
  return k || 'other';
}

export function createReportService({
  roleDir, dataDir = '', now = () => Date.now(), logger = null,
} = {}) {
  const baseDir = path.resolve(String(roleDir || path.join(String(dataDir || process.cwd()), 'roles', 'default')));
  const dir = path.join(baseDir, 'reports');
  const entriesFile = path.join(dir, 'entries.jsonl');
  const stateFile = path.join(dir, 'read-state.json');
  const logWarn = (msg) => { try { logger?.warn?.(msg); } catch {} };

  function ensureDir() {
    fs.mkdirSync(dir, { recursive: true });
  }

  function readEntries() {
    let raw;
    try { raw = fs.readFileSync(entriesFile, 'utf8'); } catch (e) {
      if (e?.code !== 'ENOENT') logWarn(`读取报备文件失败：${e?.message || e}`);
      return [];
    }
    const out = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const o = JSON.parse(line);
        if (!o || typeof o !== 'object') continue;
        const id = String(o.id || '').trim();
        const text = String(o.text || '');
        if (!id || !text) continue;
        out.push({
          id,
          at: Number.isFinite(Number(o.at)) ? Number(o.at) : 0,
          kind: cleanKind(o.kind),
          title: String(o.title || '小汐报备').slice(0, 160),
          text: text.slice(0, 8000),
          ...(o.bvid ? { bvid: String(o.bvid).slice(0, 40) } : {}),
          ...(o.rpid ? { rpid: String(o.rpid).slice(0, 80) } : {}),
          ...(o.dynId ? { dynId: String(o.dynId).slice(0, 80) } : {}),
          ...(o.url ? { url: String(o.url).slice(0, 600) } : {}),
          ...(o.source ? { source: String(o.source).slice(0, 40) } : {}),
          ...(o.migrated ? { migrated: true } : {}),
        });
      } catch {
        // 单行损坏跳过，不影响其他条目
      }
    }
    // 统一按时间倒序；同毫秒的用文件内后写入的靠前（稳定排序后 reverse 不可靠，直接附加顺序）
    return out
      .map((e, i) => ({ e, i }))
      .sort((a, b) => (b.e.at - a.e.at) || (b.i - a.i))
      .map(({ e }) => e);
  }

  function readState() {
    try {
      const j = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      const read = j && typeof j === 'object' && j.read && typeof j.read === 'object' && !Array.isArray(j.read) ? j.read : {};
      const out = {};
      for (const [id, at] of Object.entries(read)) {
        const n = Number(at);
        if (id && Number.isFinite(n) && n > 0) out[id] = n;
      }
      return out;
    } catch (e) {
      if (e?.code !== 'ENOENT') logWarn(`读取报备已读状态失败：${e?.message || e}`);
      return {};
    }
  }

  function writeState(read) {
    ensureDir();
    const body = JSON.stringify({ version: 1, read }, null, 2);
    const tmp = `${stateFile}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.writeFileSync(tmp, body, 'utf8');
      fs.renameSync(tmp, stateFile);
    } catch (e) {
      try { fs.rmSync(tmp, { force: true }); } catch {}
      fs.writeFileSync(stateFile, body, 'utf8');
    }
  }

  /** 追加一条报备。传入 id 时可幂等（历史迁移用）；普通写入生成唯一 id。 */
  function add(input = {}) {
    const text = clip(input.text, 8000);
    if (!text) throw Object.assign(new Error('报备正文不能为空'), { code: 'empty_report' });
    const at = Number.isFinite(Number(input.at)) && Number(input.at) > 0 ? Number(input.at) : Number(now());
    const id = input.id
      ? String(input.id).trim().replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 160)
      : `rep_${at.toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
    if (!id) throw Object.assign(new Error('报备 id 不能为空'), { code: 'bad_report_id' });
    if (input.id) {
      const existing = readEntries().find((e) => e.id === id);
      if (existing) return { ...existing, deduped: true };
    }
    const entry = {
      id,
      at,
      kind: cleanKind(input.kind),
      title: clip(input.title || '小鲸鱼在 B 站的新报备', 160) || '小鲸鱼在 B 站的新报备',
      text,
      ...(input.bvid ? { bvid: String(input.bvid).slice(0, 40) } : {}),
      ...(input.rpid ? { rpid: String(input.rpid).slice(0, 80) } : {}),
      ...(input.dynId ? { dynId: String(input.dynId).slice(0, 80) } : {}),
      ...(input.url ? { url: String(input.url).slice(0, 600) } : {}),
      source: String(input.source || 'bili').slice(0, 40),
      ...(input.migrated ? { migrated: true } : {}),
    };
    ensureDir();
    fs.appendFileSync(entriesFile, `${JSON.stringify(entry)}\n`, 'utf8');
    return entry;
  }

  function stats() {
    const entries = readEntries();
    const read = readState();
    const groups = { comment: 0, dynamic: 0, other: 0 };
    const kinds = {};
    let unread = 0;
    for (const e of entries) {
      groups[reportGroup(e.kind)] += 1;
      kinds[e.kind] = (kinds[e.kind] || 0) + 1;
      if (!read[e.id]) unread += 1;
    }
    return { total: entries.length, unread, groups, kinds };
  }

  function list({ limit = 100, offset = 0, kind = '', group = '', unread = false, q = '' } = {}) {
    const entries = readEntries();
    const read = readState();
    const lim = Math.max(1, Math.min(200, Number(limit) || 100));
    const off = Math.max(0, Number(offset) || 0);
    const kf = String(kind || '').trim().toLowerCase();
    const gf = String(group || '').trim().toLowerCase();
    const unreadOnly = unread === true || unread === 1 || unread === '1' || unread === 'true';
    const query = String(q || '').trim().toLowerCase();
    const all = entries.map((e) => ({ ...e, read: Boolean(read[e.id]), readAt: read[e.id] || null }));
    const counts = { total: all.length, unread: all.filter((e) => !e.read).length, groups: { comment: 0, dynamic: 0, other: 0 } };
    for (const e of all) counts.groups[reportGroup(e.kind)] += 1;
    const filtered = all.filter((e) => {
      if (kf && e.kind !== kf) return false;
      if (gf && ['comment', 'dynamic', 'other'].includes(gf) && reportGroup(e.kind) !== gf) return false;
      if (unreadOnly && e.read) return false;
      if (query) {
        const hay = `${e.title} ${e.text} ${e.bvid || ''} ${e.rpid || ''} ${e.dynId || ''} ${e.kind}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });
    const items = filtered.slice(off, off + lim);
    return {
      items, total: filtered.length, limit: lim, offset: off,
      stats: { total: counts.total, unread: counts.unread, groups: counts.groups },
      unread: counts.unread,
    };
  }

  function markRead({ id, ids, all } = {}) {
    const entries = readEntries();
    const known = new Set(entries.map((e) => e.id));
    const read = readState();
    const targets = [];
    if (all === true) targets.push(...entries.map((e) => e.id));
    else {
      if (id) targets.push(String(id));
      if (Array.isArray(ids)) targets.push(...ids.map((x) => String(x)));
    }
    const at = Number(now());
    let changed = 0;
    for (const target of new Set(targets)) {
      if (!known.has(target) || read[target]) continue;
      read[target] = at;
      changed += 1;
    }
    // 清理已经不存在的条目的已读记录，保持状态文件小巧
    for (const key of Object.keys(read)) if (!known.has(key)) delete read[key];
    if (changed > 0 || Object.keys(read).length !== Object.keys(readState()).length) writeState(read);
    const unread = entries.reduce((n, e) => n + (read[e.id] ? 0 : 1), 0);
    return { changed, unread, total: entries.length };
  }

  return { add, list, stats, markRead, files: { dir, entriesFile, stateFile } };
}

export default createReportService;
