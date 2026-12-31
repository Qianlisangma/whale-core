// 主动回忆与定时提醒：生日 / 重要纪念日 / 约定到期与逾期 / 里程碑周年 / 自定义提醒
// + 故人简报（reunion）+ 约定轻提示（promise hint）。
// 原则：只读来源表生成提醒；只把提示交给调用方的 compose，不主动发消息。
import { memoryConfig } from './defaults.js';
import { newId, hashText, toJson, truncateText, dayString, safeJsonParse, normalizeAlias } from '../util.js';
import { transaction } from '../db.js';
import { isOwnerPrivateScene, platformFromScene, visibilityAllows, parseMemoryRow } from './core-utils.js';

const DAY = 86400000;
const DATE_KINDS = new Set(['birthday', 'important_date', 'anchor_anniversary']);
const PRIORITY = { promise_overdue: 0, promise_due: 0, birthday: 1, important_date: 2, anchor_anniversary: 3, custom: 4 };
const VALID_RECURRENCE = new Set(['none', 'yearly', 'monthly', 'weekly', 'daily']);
const REMINDER_SOURCE_TYPES = ['owner_slot', 'promise', 'anchor'];

// ── 时区与日期小工具（零依赖，仅用 Intl）──────────────────────────────────
const DTF_CACHE = new Map();
function dtfFor(tz) {
  let f = DTF_CACHE.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    DTF_CACHE.set(tz, f);
  }
  return f;
}

function localParts(ms, tz) {
  const parts = dtfFor(tz).formatToParts(new Date(Number(ms)));
  const o = {};
  for (const p of parts) if (p.type !== 'literal') o[p.type] = p.value;
  return { y: Number(o.year), mo: Number(o.month), d: Number(o.day), hh: Number(o.hour), mi: Number(o.minute) };
}

function tzOffsetMs(ms, tz) {
  const parts = dtfFor(tz).formatToParts(new Date(ms));
  const o = {};
  for (const p of parts) if (p.type !== 'literal') o[p.type] = p.value;
  const asUtc = Date.UTC(Number(o.year), Number(o.month) - 1, Number(o.day), Number(o.hour), Number(o.minute), Number(o.second));
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** 指定时区的本地日期时间 → epoch ms。 */
function zonedToMs(y, mo, d, hh, mi, tz) {
  const guess = Date.UTC(y, mo - 1, d, hh, mi, 0);
  let ms = guess - tzOffsetMs(guess, tz);
  ms = guess - tzOffsetMs(ms, tz);
  return ms;
}

function ymdToUtcMs(y, mo, d) { return Date.UTC(y, mo - 1, d); }
function addDaysYmd(y, mo, d, n) {
  const dt = new Date(ymdToUtcMs(y, mo, d) + n * DAY);
  return { y: dt.getUTCFullYear(), mo: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}
function ymdStr(ymd) {
  return `${String(ymd.y).padStart(4, '0')}-${String(ymd.mo).padStart(2, '0')}-${String(ymd.d).padStart(2, '0')}`;
}
function parseYmd(str) {
  const m = String(str || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  return { y: Number(m[1]), mo: Number(m[2]), d: Number(m[3]) };
}
function daysInMonth(y, mo) { return new Date(Date.UTC(y, mo, 0)).getUTCDate(); }
function validYmd(y, mo, d) { return Number.isInteger(y) && mo >= 1 && mo <= 12 && d >= 1 && d <= daysInMonth(y, mo); }
function ymdFromMs(ms, tz) { const p = localParts(ms, tz); return { y: p.y, mo: p.mo, d: p.d }; }
function formatMD(mo, d) { return `${mo} 月 ${d} 日`; }

function parseFireTime(s) {
  const m = String(s || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return { hh: 9, mi: 0 };
  const hh = Math.min(23, Math.max(0, Number(m[1])));
  const mi = Math.min(59, Math.max(0, Number(m[2])));
  return { hh, mi };
}
function fireTimeFromMs(ms, tz) {
  const p = localParts(ms, tz);
  return `${String(p.hh).padStart(2, '0')}:${String(p.mi).padStart(2, '0')}`;
}

function normalizeAdvance(days) {
  let arr = Array.isArray(days) ? days : safeJsonParse(days, [0]);
  if (!Array.isArray(arr)) arr = [0];
  arr = [...new Set(arr.map(Number).filter((n) => Number.isFinite(n) && n >= 0 && n <= 366).map(Math.trunc))];
  if (!arr.length) arr = [0];
  return arr.sort((a, b) => b - a);
}
function advanceList(r) {
  return normalizeAdvance(safeJsonParse(r?.advance_days_json, [0]));
}

/** 从文本/日期值解析出年月日（支持 1995-05-03、5月3日、05-03、1995.5.3、20260503）。 */
function parseDateValue(value) {
  if (value == null) return null;
  const s = String(value).trim();
  if (!s) return null;
  let m = s.match(/(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?/);
  if (m) {
    const year = Number(m[1]); const month = Number(m[2]); const day = Number(m[3]);
    return validYmd(year, month, day) ? { year, month, day } : null;
  }
  m = s.match(/(?:^|[^\d])(\d{4})(\d{2})(\d{2})(?:[^\d]|$)/);
  if (m) {
    const year = Number(m[1]); const month = Number(m[2]); const day = Number(m[3]);
    return validYmd(year, month, day) ? { year, month, day } : null;
  }
  m = s.match(/(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?/);
  if (m) {
    const month = Number(m[1]); const day = Number(m[2]);
    return validYmd(2000, month, day) ? { year: null, month, day } : null;
  }
  return null;
}

function stripDateText(s) {
  return String(s)
    .replace(/(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?/g, ' ')
    .replace(/(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?/g, ' ')
    .replace(/^[\s:：\-—,，、;；|]+|[\s:：\-—,，、;；|]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseSlotRow(row) {
  if (!row) return null;
  return { ...row, sensitive: row.sensitive_level === 'high' || row.sensitive_level === 'private' };
}

export function createRemindersService({ db, config = {}, logger = null, now = () => Date.now(), memory = null } = {}) {
  if (!db) throw new Error('createRemindersService 需要 db（DatabaseSync）');
  const nowMs = () => (typeof now === 'function' ? Number(now()) : Number(now));
  const mc = () => (memory && typeof memory.memoryConfig === 'function' ? memory.memoryConfig() : memoryConfig(config));
  const resolveNow = (input) => {
    const n = input && typeof input === 'object' ? input.now : input;
    if (n === undefined || n === null) return nowMs();
    if (typeof n === 'function') return Number(n());
    return Number(n);
  };
  const numNow = (v) => {
    if (v && typeof v === 'object') {
      const n = v.now;
      if (typeof n === 'function') return Number(n());
      if (n !== undefined && n !== null) return Number(n);
      return nowMs();
    }
    if (typeof v === 'function') return Number(v());
    if (v !== undefined && v !== null && Number.isFinite(Number(v))) return Number(v);
    return nowMs();
  };
  const emptyBlock = () => ({ text: '', chars: 0, items: [], deliveries: [] });

  function parseReminder(row) {
    if (!row) return null;
    return {
      ...row,
      sensitive: !!row.sensitive,
      advanceDays: normalizeAdvance(safeJsonParse(row.advance_days_json, [0])),
    };
  }

  function insertRow(table, obj) {
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined);
    const sql = `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`;
    return db.prepare(sql).run(...keys.map((k) => obj[k]));
  }

  function updateRow(table, obj, whereSql, params = []) {
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined);
    if (!keys.length) return { changes: 0 };
    const sql = `UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE ${whereSql}`;
    return db.prepare(sql).run(...keys.map((k) => obj[k]), ...params);
  }

  function delReminderRow(id) {
    db.prepare('DELETE FROM reminder_deliveries WHERE reminder_id = ?').run(String(id));
    db.prepare('DELETE FROM reminders WHERE id = ?').run(String(id));
  }

  // ── occurrence 计算 ────────────────────────────────────────────────────
  function buildOccurrence(r, eventYmd, advance, tz, fire, catchUp) {
    const occDay = addDaysYmd(eventYmd.y, eventYmd.mo, eventYmd.d, -advance);
    const fireMs = zonedToMs(occDay.y, occDay.mo, occDay.d, fire.hh, fire.mi, tz);
    const next = addDaysYmd(occDay.y, occDay.mo, occDay.d, 1);
    const windowEnd = zonedToMs(next.y, next.mo, next.d, 0, 0, tz) + (catchUp ? DAY : 0);
    const occDayStr = ymdStr(occDay);
    return {
      occDay, occDayStr, fireMs, windowEnd, advance, eventYmd, snooze: false,
      occurrenceKey: `${r.kind}:${r.source_id || r.id}:${occDayStr}`,
    };
  }

  /** 枚举某个提醒在 now 附近的自然 occurrence（不做已投递过滤）。 */
  function collectNaturalOccurrences(r, nowV, cfg, tz) {
    const out = [];
    const fire = parseFireTime(r.fire_time || '09:00');
    const catchUp = cfg.catchUpNextDay === true;
    const today = localParts(nowV, tz);

    if (r.kind === 'promise_overdue') {
      const rep = Math.max(1, Number(cfg.promiseOverdue?.repeatEveryDays ?? 7));
      const anchor = Number(r.due_at);
      if (!Number.isFinite(anchor)) return out;
      const step = rep * DAY;
      let k0 = 0;
      if (nowV >= anchor) k0 = Math.floor((nowV - anchor) / step);
      for (let j = Math.max(0, k0 - 1); j <= k0 + 2; j++) {
        const fireMs = anchor + j * step;
        const dayStr = dayString(fireMs, tz);
        out.push({
          occDay: parseYmd(dayStr), occDayStr: dayStr, fireMs, windowEnd: fireMs + step, advance: 0,
          eventYmd: parseYmd(dayStr), snooze: false,
          occurrenceKey: `${r.kind}:${r.source_id || r.id}:${dayStr}`,
        });
      }
      return out;
    }

    const advance = advanceList(r);
    const pushEvent = (eventYmd) => {
      for (const a of advance) {
        const o = buildOccurrence(r, eventYmd, a, tz, fire, catchUp);
        if (o.windowEnd > nowV - 2 * DAY) out.push(o);
      }
    };

    if (r.due_at == null) return out;
    const base = localParts(Number(r.due_at), tz);
    const rec = DATE_KINDS.has(r.kind) ? 'yearly' : (VALID_RECURRENCE.has(r.recurrence) ? r.recurrence : 'none');

    if (rec === 'yearly') {
      for (let y = today.y - 3; y <= today.y + 2; y++) {
        const d = Math.min(base.d, daysInMonth(y, base.mo));
        pushEvent({ y, mo: base.mo, d });
      }
    } else if (rec === 'monthly') {
      for (let off = -2; off <= 3; off++) {
        const total = today.y * 12 + (today.mo - 1) + off;
        const y = Math.floor(total / 12); const mo = (total % 12) + 1;
        if (base.d <= daysInMonth(y, mo)) pushEvent({ y, mo, d: base.d });
      }
    } else if (rec === 'weekly') {
      const baseUtc = ymdToUtcMs(base.y, base.mo, base.d);
      const todayUtc = ymdToUtcMs(today.y, today.mo, today.d);
      const k0 = Math.floor((todayUtc - baseUtc) / (7 * DAY));
      for (let k = k0 - 2; k <= k0 + 2; k++) {
        const dt = new Date(baseUtc + k * 7 * DAY);
        pushEvent({ y: dt.getUTCFullYear(), mo: dt.getUTCMonth() + 1, d: dt.getUTCDate() });
      }
    } else if (rec === 'daily') {
      for (let off = -2; off <= 2; off++) pushEvent(addDaysYmd(today.y, today.mo, today.d, off));
    } else {
      pushEvent({ y: base.y, mo: base.mo, d: base.d });
    }
    return out;
  }

  /** 未被投递、且此刻处于有效期内的自然 occurrence。 */
  function eligibleNatural(r, nowV, cfg, tz, deliveredKeys = null) {
    const list = collectNaturalOccurrences(r, nowV, cfg, tz)
      .filter((o) => o.fireMs <= nowV && nowV < o.windowEnd)
      .filter((o) => !(deliveredKeys && deliveredKeys.has(o.occurrenceKey)));
    return list;
  }

  /** snooze 到点后的补投 occurrence（在 snooze_until 当天内有效；一天只一次）。 */
  function snoozeOccurrence(r, nowV, cfg, tz) {
    if (!r.snooze_until) return null;
    const su = Number(r.snooze_until);
    if (!Number.isFinite(su) || su > nowV) return null;
    const ymd = localParts(su, tz);
    const next = addDaysYmd(ymd.y, ymd.mo, ymd.d, 1);
    const end = zonedToMs(next.y, next.mo, next.d, 0, 0, tz) + (cfg.catchUpNextDay === true ? DAY : 0);
    if (nowV >= end) return null;
    const dayStr = ymdStr(ymd);
    return {
      occDay: ymd, occDayStr: dayStr, fireMs: su, windowEnd: end, advance: 0, eventYmd: ymd, snooze: true,
      occurrenceKey: `${r.kind}:${r.source_id || r.id}:${dayStr}`,
    };
  }

  /** 下一次（或当前窗口）的 fire 时间，用于维护 due_at。 */
  function nextDueAt(r, nowV, cfg, tz) {
    const occs = collectNaturalOccurrences(r, nowV, cfg, tz).filter((o) => o.windowEnd > nowV);
    const active = occs.filter((o) => o.fireMs <= nowV);
    if (active.length) return active.sort((a, b) => b.fireMs - a.fireMs)[0].fireMs;
    const future = occs.filter((o) => o.fireMs > nowV).sort((a, b) => a.fireMs - b.fireMs);
    return future.length ? future[0].fireMs : null;
  }

  // ── 投递记录 ──────────────────────────────────────────────────────────
  function insertDelivery({ reminderId, occurrenceKey, dueAt, at, sceneKey = '', mode = 'inline', outcome = 'shown' }) {
    const id = newId('rd');
    const res = db.prepare(`INSERT OR IGNORE INTO reminder_deliveries
      (id, reminder_id, occurrence_key, due_at, delivered_at, scene_key, mode, outcome) VALUES (?,?,?,?,?,?,?,?)`)
      .run(id, String(reminderId), String(occurrenceKey), dueAt ?? null, at, String(sceneKey || ''), String(mode), String(outcome));
    if (!Number(res.changes || 0)) return null;
    return { id, reminderId: String(reminderId), occurrenceKey: String(occurrenceKey), dueAt: dueAt ?? null, deliveredAt: at, sceneKey: String(sceneKey || ''), mode, outcome };
  }

  function deliveredKeysFor(reminderId) {
    const set = new Set();
    for (const r of db.prepare('SELECT occurrence_key FROM reminder_deliveries WHERE reminder_id = ?').all(String(reminderId))) set.add(r.occurrence_key);
    return set;
  }

  function scopeMatches(scopeRaw, sceneKey, full) {
    const scope = String(scopeRaw || 'owner_private');
    const sc = String(sceneKey || '');
    if (!sc) return false;
    if (scope === 'current') return true;
    if (scope === 'owner_private') return isOwnerPrivateScene(sc, full);
    if (scope === 'any_with_owner') {
      if (isOwnerPrivateScene(sc, full)) return true;
      const parts = sc.split(':');
      // 他人私聊（没有主人在场）不给；群聊/空间等视为有主人在场
      if (parts[1] === 'private') return false;
      return true;
    }
    if (scope.startsWith('specific:')) return sc === scope.slice('specific:'.length);
    return false;
  }

  function defaultScope(cfg) { return String(cfg.deliverScope || 'owner_private'); }

  // ── 文案 ──────────────────────────────────────────────────────────────
  function whenPrefix(advance) {
    if (advance <= 0) return '今天是';
    if (advance === 1) return '明天是';
    return `还有 ${advance} 天就是`;
  }

  function renderReminderText(r, occ, nowV, cfg, tz) {
    if (occ && occ.snooze) return String(r.text || r.title || '');
    const adv = Number(occ?.advance ?? 0);
    const ev = occ?.eventYmd || (r.due_at != null ? localParts(Number(r.due_at), tz) : null);
    const md = ev ? formatMD(ev.mo, ev.d) : '';
    const title = truncateText(String(r.title || ''), 40);
    switch (r.kind) {
      case 'birthday':
        return `${whenPrefix(adv)}主人的生日（${md}）。想祝福就自然地说，不想也别勉强。`;
      case 'important_date':
        return `${whenPrefix(adv)}${title}（${md}）。想提就自然地说一句，不想也别勉强。`;
      case 'anchor_anniversary':
        return `${whenPrefix(adv)}「${title}」的周年纪念日（${md}）。`;
      case 'promise_due':
        return adv <= 0
          ? `今天是约定「${title}」到期的日子。做到了就自然说一声，没做到也别硬撑。`
          : `${whenPrefix(adv)}约定「${title}」到期的日子。`;
      case 'promise_overdue': {
        let n = null;
        try {
          const row = db.prepare('SELECT details_json FROM memories WHERE id = ?').get(String(r.source_id || ''));
          const due = Number(safeJsonParse(row?.details_json, {})?.dueAt);
          if (Number.isFinite(due)) {
            // 按自然日计算逾期天数（与“逾期 N 天”的触发日口径一致）
            const a = ymdFromMs(due, tz); const b = ymdFromMs(nowV, tz);
            n = Math.max(0, Math.round((ymdToUtcMs(b.y, b.mo, b.d) - ymdToUtcMs(a.y, a.mo, a.d)) / DAY));
          }
        } catch {}
        return `约定「${title}」已经逾期${n != null ? ` ${n} 天` : ''}了，还没了结。方便时问问主人，别让它一直悬着。`;
      }
      case 'custom':
      default:
        return String(r.text || r.title || '');
    }
  }

  function baseTextFor({ kind, title, month, day, lead }) {
    const md = formatMD(month, day);
    switch (kind) {
      case 'birthday': return `主人的生日（${md}）。想祝福就自然地说，不想也别勉强。`;
      case 'important_date': return `${title}（${md}）。想提就自然地说一句，不想也别勉强。`;
      case 'anchor_anniversary': return `「${title}」的周年纪念日（${md}）。`;
      case 'promise_due': return `约定「${title}」${md}到期。做到了就自然说一声，没做到也别硬撑。`;
      case 'promise_overdue': return `约定「${title}」${lead ? `（${lead}）` : ''}已经逾期了，还没了结。方便时问问主人，别让它一直悬着。`;
      default: return String(title || '');
    }
  }

  // ── 同步来源（幂等）──────────────────────────────────────────────────
  function slotIsCurrent(slot, nowV) {
    if (!slot || slot.status !== 'active') return false;
    const from = slot.valid_from == null ? null : Number(slot.valid_from);
    const to = slot.valid_to == null ? null : Number(slot.valid_to);
    if (from != null && Number.isFinite(from) && from > nowV) return false;
    if (to != null && Number.isFinite(to) && to <= nowV) return false;
    return true;
  }

  function parseImportantDates(slot, tz) {
    const out = [];
    const raw = String(slot.value ?? '').trim();
    const pushObj = (p, title, recurring) => {
      out.push({ title: String(title || '重要纪念日').trim().slice(0, 60) || '重要纪念日', ...p, recurring: recurring !== false });
    };
    let arr = null;
    if (raw.startsWith('[') || raw.startsWith('{')) {
      try {
        const j = JSON.parse(raw);
        arr = Array.isArray(j) ? j : (Array.isArray(j.items) ? j.items : [j]);
      } catch { arr = null; }
    }
    if (arr) {
      for (const it of arr) {
        if (it == null) continue;
        if (typeof it === 'string') {
          const p = parseDateValue(it);
          if (p) pushObj(p, stripDateText(it) || '重要纪念日', !/(一次性|仅此一次|不再重复)/.test(it));
          continue;
        }
        if (typeof it !== 'object') continue;
        let p = null;
        const dateSource = [it.date, it.at, it.value, it.when, it.day].find((v) => v !== undefined && v !== null && v !== '');
        if (dateSource !== undefined) {
          p = parseDateValue(dateSource);
          if (!p && Number.isFinite(Number(dateSource)) && Number(dateSource) > 1e11) p = { ...ymdFromMs(Number(dateSource), tz), year: ymdFromMs(Number(dateSource), tz).y };
        }
        if (!p && it.month != null && it.day != null) {
          const y = it.year != null ? Number(it.year) : 2000;
          const mo = Number(it.month); const d = Number(it.day);
          if (validYmd(y, mo, d)) p = { year: it.year != null ? y : null, month: mo, day: d };
        }
        if (!p) continue;
        const title = it.title ?? it.name ?? it.label ?? it.desc ?? it.description ?? it.note ?? '重要纪念日';
        pushObj(p, title, it.recurring !== false && it.yearly !== false && it.once !== true);
      }
      if (out.length) return out;
    }
    const segments = raw.split(/[\n;；|]+/).map((s) => s.trim()).filter(Boolean);
    for (const seg of segments) {
      const p = parseDateValue(seg);
      if (p) pushObj(p, stripDateText(seg) || '重要纪念日', !/(一次性|仅此一次|不再重复)/.test(seg));
    }
    if (!out.length && raw) {
      // 没有日期文本：用槽位的有效起始日期兜底
      const vf = slot.valid_from == null ? null : Number(slot.valid_from);
      if (Number.isFinite(vf)) pushObj({ year: ymdFromMs(vf, tz).y, month: ymdFromMs(vf, tz).mo, day: ymdFromMs(vf, tz).d }, raw, true);
    }
    return out;
  }

  function scanAnchors(tz) {
    const map = new Map();
    try {
      const rows = db.prepare("SELECT * FROM memories WHERE kind = 'anchor' AND status = 'active' AND deleted_at IS NULL AND anchor_key IS NOT NULL").all();
      for (const raw of rows) {
        const m = parseMemoryRow(raw);
        const at = Number(m.event_at ?? m.valid_from ?? m.created_at);
        if (!Number.isFinite(at)) continue;
        const ymd = ymdFromMs(at, tz);
        map.set(String(m.id), { id: String(m.id), title: m.title || m.anchor_key, ymd, sensitive: !!m.sensitive });
      }
    } catch (e) { logger?.warn?.(`扫描 anchor 失败：${e?.message || e}`); }
    try {
      const has = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'anchors'").get();
      if (has) {
        const rows = db.prepare('SELECT * FROM anchors').all();
        for (const r of rows) {
          const key = r.anchor_key ?? r.key ?? r.id;
          const at = Number(r.at ?? r.event_at ?? r.created_at);
          if (!key || !Number.isFinite(at)) continue;
          const id = String(r.id ?? key);
          if (map.has(id)) continue;
          if (r.status && ['deleted', 'archived', 'inactive'].includes(String(r.status))) continue;
          map.set(id, { id, title: String(r.title ?? r.label ?? key), ymd: ymdFromMs(at, tz), sensitive: !!r.sensitive });
        }
      }
    } catch {}
    return [...map.values()];
  }

  function sameVal(a, b) {
    if (a === b) return true;
    if (a == null && b == null) return true;
    if (typeof a === 'number' || typeof b === 'number') return Number(a) === Number(b);
    return String(a ?? '') === String(b ?? '');
  }

  function syncFromSources({ now } = {}) {
    const full = mc();
    const cfg = full.reminders;
    const nowV = resolveNow({ now });
    const tz = cfg.timeZone || 'Asia/Shanghai';
    const stats = { ok: true, created: 0, updated: 0, unchanged: 0, removed: 0 };
    if (!cfg.enabled) return { ...stats, disabled: true };

    const ownerId = full.entities?.ownerEntityId || 'ent_owner';
    const scope = defaultScope(cfg);
    const used = new Set();
    const map = new Map();
    const existingRows = db.prepare(`SELECT * FROM reminders WHERE source_type IN (${REMINDER_SOURCE_TYPES.map(() => '?').join(',')})`).all(...REMINDER_SOURCE_TYPES);
    // 只认仍有用的来源记录（终态也保留，避免复活）
    for (const row of existingRows) {
      const key = `${row.source_type}|${row.source_id}|${row.kind}`;
      if (!map.has(key)) map.set(key, row);
      else { /* 重复行：不放进 map → 稍后按孤儿删除 */ }
    }

    const upsert = (desired) => {
      const key = `${desired.source_type}|${desired.source_id}|${desired.kind}`;
      const existing = map.get(key) || null;
      if (existing) used.add(existing.id);
      if (!existing) {
        const id = newId('rem');
        insertRow('reminders', {
          ...desired, id, status: 'active', created_by: 'system',
          created_at: nowV, updated_at: nowV, last_fired_at: null, snooze_until: null,
        });
        used.add(id); // 新插入的提醒也算“已使用”，否则会被后面的孤儿清理误删
        stats.created++;
        return id;
      }
      const terminal = existing.status === 'done' || existing.status === 'dismissed';
      const cols = ['target_entity', 'title', 'text', 'due_at', 'recurrence', 'fire_time', 'advance_days_json', 'deliver_scope', 'expire_at', 'sensitive', 'visibility'];
      const upd = {};
      for (const c of cols) upd[c] = desired[c];
      if (terminal) {
        // 终态不复活：只同步展示内容
        delete upd.due_at; delete upd.expire_at; delete upd.advance_days_json; delete upd.fire_time; delete upd.recurrence;
        upd.updated_at = nowV;
      } else if (existing.status === 'expired') {
        const pastOneShot = upd.expire_at != null && Number(upd.expire_at) <= nowV;
        upd.status = pastOneShot ? 'expired' : 'active';
        upd.updated_at = nowV;
      } else if (existing.status === 'snoozed') {
        upd.status = 'snoozed';
        upd.updated_at = nowV;
      } else {
        upd.status = 'active';
        upd.updated_at = nowV;
      }
      const changed = Object.keys(upd).some((k) => !sameVal(existing[k], upd[k]));
      if (!changed) { stats.unchanged++; return existing.id; }
      updateRow('reminders', upd, 'id = ?', [existing.id]);
      stats.updated++;
      return existing.id;
    };

    transaction(db, () => {
      // 1) 主人档案槽位：生日 + 重要纪念日
      const slots = db.prepare("SELECT * FROM owner_profile_slots WHERE status = 'active' AND slot_key IN ('identity.birthday', 'important_dates')").all();
      for (const rawSlot of slots) {
        const slot = parseSlotRow(rawSlot);
        if (!slotIsCurrent(slot, nowV)) continue;
        if (slot.slot_key === 'identity.birthday' && cfg.birthday?.enabled !== false) {
          let p = parseDateValue(slot.value);
          if (!p && slot.valid_from != null) {
            const ymd = ymdFromMs(Number(slot.valid_from), tz);
            p = { year: ymd.y, month: ymd.mo, day: ymd.d };
          }
          if (!p) continue;
          const fireTime = String(cfg.birthday?.time || '09:00');
          const fire = parseFireTime(fireTime);
          const advance = normalizeAdvance(cfg.birthday?.advanceDays ?? [1, 0]);
          const seedMs = zonedToMs(localParts(nowV, tz).y, p.month, p.day, fire.hh, fire.mi, tz);
          // due_at 存“事件基准日”（不是提前后的触发日），occurrence 计算时再减 advanceDays
          upsert({
            kind: 'birthday', source_type: 'owner_slot', source_id: slot.id, target_entity: ownerId,
            title: '主人的生日',
            text: baseTextFor({ kind: 'birthday', month: p.month, day: p.day }),
            due_at: seedMs, recurrence: 'yearly', fire_time: fireTime, advance_days_json: toJson(advance),
            deliver_scope: scope, expire_at: null, sensitive: slot.sensitive ? 1 : 0, visibility: 'owner',
          });
        } else if (slot.slot_key === 'important_dates' && cfg.importantDates?.enabled !== false) {
          const entries = parseImportantDates(slot, tz);
          const fireTime = String(cfg.importantDates?.time || '09:00');
          const fire = parseFireTime(fireTime);
          const advance = normalizeAdvance(cfg.importantDates?.advanceDays ?? [1, 0]);
          const today = localParts(nowV, tz);
          for (const ent of entries) {
            const key = `${slot.id}#${hashText(`${ent.title}|${ent.month}|${ent.day}|${ent.recurring ? 'y' : 'o'}`, 8)}`;
            const year = ent.year || today.y;
            let seedMs = zonedToMs(year, ent.month, ent.day, fire.hh, fire.mi, tz);
            let recurrence = 'yearly';
            let expireAt = null;
            if (!ent.recurring) {
              recurrence = 'none';
              // 一次性：没写年份且今年已过 → 取明年
              const endThis = zonedToMs(addDaysYmd(year, ent.month, ent.day, 1).y, addDaysYmd(year, ent.month, ent.day, 1).mo, addDaysYmd(year, ent.month, ent.day, 1).d, 0, 0, tz);
              if (!ent.year && endThis <= nowV) seedMs = zonedToMs(year + 1, ent.month, ent.day, fire.hh, fire.mi, tz);
              const evYmd = ymdFromMs(seedMs, tz);
              const nextD = addDaysYmd(evYmd.y, evYmd.mo, evYmd.d, 1);
              expireAt = zonedToMs(nextD.y, nextD.mo, nextD.d, 0, 0, tz) - 1 + (cfg.catchUpNextDay === true ? DAY : 0);
            }
            if (recurrence === 'none' && expireAt != null && expireAt <= nowV && map.get(`owner_slot|${key}|important_date`) == null) continue;
            upsert({
              kind: 'important_date', source_type: 'owner_slot', source_id: key, target_entity: ownerId,
              title: ent.title,
              text: baseTextFor({ kind: 'important_date', title: ent.title, month: ent.month, day: ent.day }),
              due_at: seedMs, recurrence, fire_time: fireTime, advance_days_json: toJson(advance),
              deliver_scope: scope, expire_at: expireAt, sensitive: slot.sensitive ? 1 : 0, visibility: 'owner',
            });
          }
        }
      }

      // 2) 约定（promises）
      const promises = db.prepare("SELECT * FROM memories WHERE kind = 'promise' AND status = 'active' AND deleted_at IS NULL").all().map(parseMemoryRow);
      for (const m of promises) {
        const d = m.details || {};
        if (d.status !== 'open') continue;
        const dueAtRaw = d.dueAt ?? d.due_at;
        const dueAt = Number(dueAtRaw);
        if (!Number.isFinite(dueAt) || dueAt <= 0) continue;
        const title = truncateText(String(m.title || m.content || '约定').replace(/\s+/g, ' ').trim(), 60) || '约定';
        const targetEntity = m.subject_entity || m.speaker_entity || ownerId;
        const dueDay = localParts(dueAt, tz);
        if (cfg.promiseDue?.enabled !== false) {
          const fireTime = String(cfg.promiseDue?.time || '09:00');
          const advance = normalizeAdvance(cfg.promiseDue?.advanceDays ?? [0]);
          const nextD = addDaysYmd(dueDay.y, dueDay.mo, dueDay.d, 1);
          const expireAt = zonedToMs(nextD.y, nextD.mo, nextD.d, 0, 0, tz) - 1 + (cfg.catchUpNextDay === true ? DAY : 0);
          upsert({
            kind: 'promise_due', source_type: 'promise', source_id: m.id, target_entity: targetEntity,
            title,
            text: baseTextFor({ kind: 'promise_due', title, month: dueDay.mo, day: dueDay.d }),
            due_at: dueAt, recurrence: 'none', fire_time: fireTime, advance_days_json: toJson(advance),
            deliver_scope: scope, expire_at: expireAt, sensitive: m.sensitive ? 1 : 0, visibility: 'owner',
          });
        }
        if (cfg.promiseOverdue?.enabled !== false) {
          const od = Math.max(0, Number(cfg.promiseOverdue?.days ?? 30));
          const rep = Math.max(1, Number(cfg.promiseOverdue?.repeatEveryDays ?? 7));
          const fireTime = String(cfg.promiseDue?.time || '09:00');
          const fire = parseFireTime(fireTime);
          const startDay = addDaysYmd(dueDay.y, dueDay.mo, dueDay.d, od);
          const startFire = zonedToMs(startDay.y, startDay.mo, startDay.d, fire.hh, fire.mi, tz);
          let due = startFire;
          if (nowV >= startFire) due = startFire + Math.floor((nowV - startFire) / (rep * DAY)) * rep * DAY;
          upsert({
            kind: 'promise_overdue', source_type: 'promise', source_id: m.id, target_entity: targetEntity,
            title,
            text: baseTextFor({ kind: 'promise_overdue', lead: `逾期 ${od} 天后每 ${rep} 天提醒一次` }),
            due_at: due, recurrence: 'weekly', fire_time: fireTime, advance_days_json: toJson([0]),
            deliver_scope: scope, expire_at: null, sensitive: m.sensitive ? 1 : 0, visibility: 'owner',
          });
        }
      }

      // 3) 里程碑周年（默认关）
      if (cfg.anchorAnniversary?.enabled === true) {
        const fireTime = String(cfg.anchorAnniversary?.time || '09:00');
        const fire = parseFireTime(fireTime);
        const advance = normalizeAdvance(cfg.anchorAnniversary?.advanceDays ?? [0]);
        for (const a of scanAnchors(tz)) {
          const seedMs = zonedToMs(localParts(nowV, tz).y, a.ymd.mo, a.ymd.d, fire.hh, fire.mi, tz);
          upsert({
            kind: 'anchor_anniversary', source_type: 'anchor', source_id: a.id, target_entity: ownerId,
            title: a.title,
            text: baseTextFor({ kind: 'anchor_anniversary', title: a.title, month: a.ymd.mo, day: a.ymd.d }),
            due_at: seedMs, recurrence: 'yearly', fire_time: fireTime, advance_days_json: toJson(advance),
            deliver_scope: scope, expire_at: null, sensitive: a.sensitive ? 1 : 0, visibility: 'owner',
          });
        }
      }

      // 4) 清理孤儿（source 删除 / 完成 / 配置关闭）
      const allSource = db.prepare(`SELECT id FROM reminders WHERE source_type IN (${REMINDER_SOURCE_TYPES.map(() => '?').join(',')})`).all(...REMINDER_SOURCE_TYPES);
      for (const r of allSource) {
        if (used.has(r.id)) continue;
        delReminderRow(r.id);
        stats.removed++;
      }
    });

    return stats;
  }

  // ── 查询与状态操作 ────────────────────────────────────────────────────
  function getReminder(id) {
    return parseReminder(db.prepare('SELECT * FROM reminders WHERE id = ?').get(String(id || '')));
  }

  function listReminders({ status, kind } = {}) {
    const where = []; const params = [];
    if (status && status !== 'all') { where.push('status = ?'); params.push(String(status)); }
    if (kind) { where.push('kind = ?'); params.push(String(kind)); }
    const sql = `SELECT * FROM reminders ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY CASE WHEN due_at IS NULL THEN 1 ELSE 0 END, due_at ASC, created_at ASC`;
    return db.prepare(sql).all(...params).map(parseReminder);
  }

  function snooze(id, days) {
    const cfg = mc().reminders;
    const nowV = nowMs();
    const r = db.prepare('SELECT * FROM reminders WHERE id = ?').get(String(id || ''));
    if (!r) return null;
    let d = days === undefined || days === null ? Number(Array.isArray(cfg.snoozeDays) && cfg.snoozeDays.length ? cfg.snoozeDays[0] : 1) : Number(days);
    if (!Number.isFinite(d) || d <= 0) return null;
    const until = nowV + Math.round(d * DAY);
    db.prepare("UPDATE reminders SET status = 'snoozed', snooze_until = ?, updated_at = ? WHERE id = ?").run(until, nowV, r.id);
    return getReminder(r.id);
  }

  function dismiss(id) {
    const nowV = nowMs();
    const res = db.prepare("UPDATE reminders SET status = 'dismissed', updated_at = ? WHERE id = ?").run(nowV, String(id || ''));
    if (!Number(res.changes || 0)) return null;
    return getReminder(id);
  }

  function done(id) {
    const nowV = nowMs();
    const res = db.prepare("UPDATE reminders SET status = 'done', updated_at = ? WHERE id = ?").run(nowV, String(id || ''));
    if (!Number(res.changes || 0)) return null;
    return getReminder(id);
  }

  function resumeExpiredSnoozes(nowArg) {
    const at = numNow(nowArg);
    const rows = db.prepare("SELECT id FROM reminders WHERE status = 'snoozed' AND snooze_until IS NOT NULL AND snooze_until <= ?").all(at);
    for (const r of rows) {
      db.prepare("UPDATE reminders SET status = 'active', updated_at = ? WHERE id = ? AND status = 'snoozed'").run(at, r.id);
    }
    return { ok: true, resumed: rows.length, ids: rows.map((r) => r.id) };
  }

  function deleteReminder(id) {
    const r = db.prepare('SELECT id FROM reminders WHERE id = ?').get(String(id || ''));
    if (!r) return { ok: true, deleted: false, notFound: true, id };
    delReminderRow(r.id);
    return { ok: true, deleted: true, id: r.id };
  }

  // ── 自定义提醒 ────────────────────────────────────────────────────────
  function addCustomReminder(input = {}) {
    const full = mc();
    const cfg = full.reminders;
    const nowV = resolveNow(input);
    const tz = cfg.timeZone || 'Asia/Shanghai';
    if (!cfg.enabled || cfg.custom?.enabled === false) return { ok: false, code: 'disabled', error: '自定义提醒已关闭' };
    const title = String(input.title ?? '').trim().slice(0, 80);
    if (!title) return { ok: false, code: 'invalid_title', error: '提醒标题不能为空' };

    const fireTimeInput = input.time ?? input.fireTime ?? null;
    let baseMs = null;
    let fireTime = fireTimeInput;
    if (input.dueAt !== undefined && input.dueAt !== null) {
      baseMs = Number(input.dueAt);
      if (!Number.isFinite(baseMs)) return { ok: false, code: 'invalid_due', error: 'dueAt 不合法' };
      if (!fireTime) fireTime = fireTimeFromMs(baseMs, tz);
    } else {
      let p = null;
      if (input.date !== undefined && input.date !== null) p = parseDateValue(input.date);
      else if (input.month != null && input.day != null) {
        const y = input.year != null ? Number(input.year) : null;
        const mo = Number(input.month); const d = Number(input.day);
        if (validYmd(y ?? 2026, mo, d) && validYmd(2000, mo, d)) p = { year: y, month: mo, day: d };
      }
      if (!p) return { ok: false, code: 'invalid_due', error: '需要 dueAt 或 date（可带 time）' };
      if (!fireTime) fireTime = '09:00';
      const fire = parseFireTime(fireTime);
      const today = localParts(nowV, tz);
      const year = p.year ?? today.y;
      baseMs = zonedToMs(year, p.month, p.day, fire.hh, fire.mi, tz);
      if (!p.year) {
        // 没写年份：取最近一次（今年已过 → 明年）
        if (baseMs + (cfg.catchUpNextDay === true ? DAY : 0) <= nowV) baseMs = zonedToMs(year + 1, p.month, p.day, fire.hh, fire.mi, tz);
      }
    }
    if (!fireTime) fireTime = '09:00';
    const fire = parseFireTime(fireTime);
    const fireTimeStr = `${String(fire.hh).padStart(2, '0')}:${String(fire.mi).padStart(2, '0')}`;
    const recurrence = VALID_RECURRENCE.has(input.recurrence)
      ? input.recurrence
      : (input.recurring === true ? 'yearly' : 'none');
    const advance = normalizeAdvance(input.advanceDays ?? input.advance_days ?? [0]);
    const id = newId('rem');
    let expireAt = null;
    if (recurrence === 'none') {
      const evYmd = ymdFromMs(baseMs, tz);
      const nextD = addDaysYmd(evYmd.y, evYmd.mo, evYmd.d, 1);
      expireAt = zonedToMs(nextD.y, nextD.mo, nextD.d, 0, 0, tz) - 1 + (cfg.catchUpNextDay === true ? DAY : 0);
    }
    const text = String(input.text ?? input.content ?? title).trim().slice(0, 300);
    insertRow('reminders', {
      id, kind: 'custom', source_type: 'custom', source_id: null,
      target_entity: input.targetEntity ?? full.entities?.ownerEntityId ?? 'ent_owner',
      title, text, due_at: baseMs, recurrence, fire_time: fireTimeStr, advance_days_json: toJson(advance),
      deliver_scope: String(input.deliverScope || input.deliver_scope || defaultScope(cfg)),
      status: 'active', created_by: String(input.createdBy || 'owner'), created_at: nowV, updated_at: nowV,
      last_fired_at: null, snooze_until: null, expire_at: expireAt,
      sensitive: input.sensitive ? 1 : 0, visibility: String(input.visibility || 'owner'),
    });
    return parseReminder(db.prepare('SELECT * FROM reminders WHERE id = ?').get(id));
  }

  // ── compose：把当天到期的提醒拼成【提醒】块 ────────────────────────────
  function composeBlock({ sceneKey = '', now, maxChars, maxItems, mode = 'inline', skipSync = false } = {}) {
    const full = mc();
    const cfg = full.reminders;
    const nowV = resolveNow({ now });
    if (!cfg.enabled) return emptyBlock();
    if (!skipSync) {
      try { syncFromSources({ now: nowV }); } catch (e) { logger?.warn?.(`提醒同步失败：${e?.message || e}`); }
    }
    if (!sceneKey) return emptyBlock();
    resumeExpiredSnoozes(nowV);

    const tz = cfg.timeZone || 'Asia/Shanghai';
    const budget = Math.max(1, Number(maxChars ?? cfg.inlineMaxChars ?? 150) || 150);
    const maxN = Math.max(1, Number(maxItems ?? cfg.inlineMaxItems ?? 2) || 2);
    const todayStr = dayString(nowV, tz);
    const todayYmd = parseYmd(todayStr) || ymdFromMs(nowV, tz);
    const nextD = addDaysYmd(todayYmd.y, todayYmd.mo, todayYmd.d, 1);
    const dayStart = zonedToMs(todayYmd.y, todayYmd.mo, todayYmd.d, 0, 0, tz);
    const dayEnd = zonedToMs(nextD.y, nextD.mo, nextD.d, 0, 0, tz);
    const dailyDateMax = Math.max(0, Number(cfg.dailyDateMax ?? 3));
    let dateUsed = 0;
    if (dailyDateMax > 0) {
      const row = db.prepare(`SELECT COUNT(*) AS c FROM reminder_deliveries
        WHERE mode = 'inline' AND delivered_at >= ? AND delivered_at < ?
          AND reminder_id IN (SELECT id FROM reminders WHERE kind IN ('birthday','important_date','anchor_anniversary') OR (kind = 'custom' AND recurrence != 'none'))`)
        .get(dayStart, dayEnd);
      dateUsed = Number(row?.c || 0);
    }
    let dateLeft = Math.max(0, dailyDateMax - dateUsed);

    const rows = db.prepare("SELECT * FROM reminders WHERE status = 'active'").all().map(parseReminder);
    const candidates = [];
    for (const r of rows) {
      if (!scopeMatches(r.deliver_scope, sceneKey, full)) continue;
      if (r.sensitive && !isOwnerPrivateScene(sceneKey, full)) continue;
      const isDateClass = DATE_KINDS.has(r.kind) || (r.kind === 'custom' && r.recurrence !== 'none');
      const delivered = deliveredKeysFor(r.id);
      let occs = eligibleNatural(r, nowV, cfg, tz, delivered);
      const so = snoozeOccurrence(r, nowV, cfg, tz);
      if (so && !delivered.has(so.occurrenceKey)) occs.push(so);
      if (!occs.length) continue;
      occs.sort((a, b) => {
        const at = a.occDayStr === todayStr ? 0 : 1; const bt = b.occDayStr === todayStr ? 0 : 1;
        if (at !== bt) return at - bt;
        return Number(b.fireMs) - Number(a.fireMs);
      });
      const occ = occs[0];
      candidates.push({ r, occ, isDateClass, line: renderReminderText(r, occ, nowV, cfg, tz) });
    }
    candidates.sort((a, b) => {
      const pa = PRIORITY[a.r.kind] ?? 9; const pb = PRIORITY[b.r.kind] ?? 9;
      if (pa !== pb) return pa - pb;
      return Number(a.occ.fireMs) - Number(b.occ.fireMs);
    });

    const header = '【提醒】';
    let text = header;
    const items = [];
    const picked = [];
    for (const cand of candidates) {
      if (items.length >= maxN) break;
      if (cand.isDateClass && dateLeft <= 0) continue;
      const line0 = cand.line;
      if (!line0) continue;
      const remaining = budget - text.length - 1; // 预留换行
      if (remaining < 2) break;
      const line = line0.length > remaining ? truncateText(line0, remaining) : line0;
      const nextText = `${text}\n${line}`;
      if (nextText.length > budget) continue;
      text = nextText;
      items.push({
        id: cand.r.id, kind: cand.r.kind, title: cand.r.title, text: line,
        occurrenceKey: cand.occ.occurrenceKey, dueAt: cand.occ.fireMs,
      });
      picked.push({ r: cand.r, occ: cand.occ });
      if (cand.isDateClass) dateLeft--;
    }
    if (!items.length) return emptyBlock();

    const deliveries = [];
    transaction(db, () => {
      for (const p of picked) {
        const d = insertDelivery({
          reminderId: p.r.id, occurrenceKey: p.occ.occurrenceKey, dueAt: p.occ.fireMs,
          at: nowV, sceneKey, mode,
        });
        if (d) {
          deliveries.push(d);
          db.prepare('UPDATE reminders SET last_fired_at = ?, updated_at = ? WHERE id = ?').run(nowV, nowV, p.r.id);
        }
      }
    });
    return { text, chars: text.length, items, deliveries };
  }

  /** 目的机制查询：允许主动问候时，返回此刻可被目的机制选用的到期候选（不发送、不写投递）。 */
  function dueForPurposeGreet({ now, sceneKey = '' } = {}) {
    const full = mc();
    const cfg = full.reminders;
    const nowV = resolveNow({ now });
    if (!cfg.enabled || !cfg.allowPurposeGreet) return { ok: true, enabled: false, items: [] };
    try { syncFromSources({ now: nowV }); } catch (e) { logger?.warn?.(`提醒同步失败：${e?.message || e}`); }
    const tz = cfg.timeZone || 'Asia/Shanghai';
    const rows = db.prepare("SELECT * FROM reminders WHERE status = 'active'").all().map(parseReminder);
    const items = [];
    for (const r of rows) {
      if (sceneKey && !scopeMatches(r.deliver_scope, sceneKey, full)) continue;
      if (r.sensitive) continue;
      const delivered = deliveredKeysFor(r.id);
      const occs = eligibleNatural(r, nowV, cfg, tz, delivered).filter((o) => !o.snooze);
      if (!occs.length) continue;
      occs.sort((a, b) => Number(a.fireMs) - Number(b.fireMs));
      const occ = occs[0];
      items.push({
        id: r.id, kind: r.kind, title: r.title, sceneKey, occurrenceKey: occ.occurrenceKey, dueAt: occ.fireMs,
        text: renderReminderText(r, occ, nowV, cfg, tz),
      });
    }
    items.sort((a, b) => (PRIORITY[a.kind] ?? 9) - (PRIORITY[b.kind] ?? 9) || a.dueAt - b.dueAt);
    return { ok: true, enabled: true, items };
  }

  /**
   * 目的机制确认某条提醒已经通过 purpose 回合真正发出（或结果不明、按已占用心跳处理）后记账：
   * 写 `mode='purpose_greet'` 的投递记录。`deliveredKeysFor` 不区分 mode，因此同一 occurrence
   * 之后既不会再进 `dueForPurposeGreet`，也不会被 `composeBlock` 当成 inline 提醒重复展示。
   * 只记账、不发送；按 (reminder_id, occurrence_key, mode) 幂等。
   */
  function markPurposeGreetDelivered({
    reminderId, occurrenceKey, dueAt = null, sceneKey = '', now, outcome = 'greeted',
  } = {}) {
    const rid = String(reminderId ?? '').trim();
    const occ = String(occurrenceKey ?? '').trim();
    if (!rid || !occ) return { ok: false, code: 'invalid_args', error: '需要 reminderId 与 occurrenceKey' };
    const nowV = resolveNow({ now });
    const row = db.prepare('SELECT * FROM reminders WHERE id = ?').get(rid);
    if (!row) return { ok: false, code: 'not_found', error: `提醒不存在：${rid}` };
    const out = String(outcome || 'greeted').slice(0, 32);
    const due = Number.isFinite(Number(dueAt)) && Number(dueAt) > 0 ? Number(dueAt) : (row.due_at ?? null);
    let delivery = null;
    let inserted = false;
    transaction(db, () => {
      delivery = insertDelivery({
        reminderId: rid, occurrenceKey: occ, dueAt: due, at: nowV,
        sceneKey: String(sceneKey || ''), mode: 'purpose_greet', outcome: out,
      });
      if (delivery) {
        inserted = true;
        db.prepare('UPDATE reminders SET last_fired_at = ?, updated_at = ? WHERE id = ?').run(nowV, nowV, rid);
      }
    });
    if (!inserted) {
      const existing = db.prepare(`SELECT id, reminder_id, occurrence_key, due_at, delivered_at, scene_key, mode, outcome
        FROM reminder_deliveries WHERE reminder_id = ? AND occurrence_key = ? AND mode = 'purpose_greet'`).get(rid, occ);
      delivery = existing ? {
        id: existing.id, reminderId: existing.reminder_id, occurrenceKey: existing.occurrence_key,
        dueAt: existing.due_at, deliveredAt: existing.delivered_at, sceneKey: existing.scene_key,
        mode: existing.mode, outcome: existing.outcome,
      } : null;
    }
    return { ok: true, duplicate: !inserted, delivery };
  }

  // ── 约定轻提示 ────────────────────────────────────────────────────────
  function personIdsOf(currentPerson) {
    const out = { ids: [], names: [] };
    if (currentPerson == null) return out;
    if (typeof currentPerson === 'string') { out.ids.push(currentPerson); out.names.push(currentPerson); return out; }
    if (typeof currentPerson === 'object') {
      for (const k of ['entityId', 'entity_id', 'id', 'personId', 'person_id', 'userId', 'accountId']) {
        if (currentPerson[k]) out.ids.push(String(currentPerson[k]));
      }
      for (const k of ['name', 'displayName', 'display_name', 'nickname', 'canonicalName']) {
        if (currentPerson[k]) out.names.push(String(currentPerson[k]));
      }
    }
    return out;
  }

  function loadEntityFor(ids, names, platform) {
    for (const id of ids) {
      let row = null;
      if (id === 'owner') row = db.prepare("SELECT * FROM entities WHERE id = 'ent_owner'").get();
      if (!row) row = db.prepare('SELECT * FROM entities WHERE id = ?').get(id);
      if (!row) row = db.prepare('SELECT e.* FROM entity_accounts a JOIN entities e ON e.id = a.entity_id WHERE a.account_id = ? LIMIT 1').get(id);
      if (row) return row;
    }
    for (const name of names) {
      const norm = normalizeAlias(name);
      if (!norm) continue;
      const a = db.prepare('SELECT e.* FROM entity_aliases a JOIN entities e ON e.id = a.entity_id WHERE a.alias_norm = ? LIMIT 1').get(norm);
      if (a) return a;
      const c = db.prepare('SELECT * FROM entities WHERE canonical_name = ? LIMIT 1').get(name);
      if (c) return c;
    }
    return null;
  }

  function openPromisesFor(person) {
    const rows = db.prepare("SELECT * FROM memories WHERE kind = 'promise' AND status = 'active' AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 200").all();
    const out = [];
    const sceneKey = String(person?.sceneKey || '');
    const full = mc();
    for (const raw of rows) {
      const m = parseMemoryRow(raw);
      const level = String(m.sensitive_level || 'normal');
      if (m.sensitive === true || level === 'high' || level === 'private') continue;
      if (!visibilityAllows(m, { scene: sceneKey, owner: false, cfg: full })) continue;
      const d = m.details || {};
      if (d.status !== 'open') continue;
      const linked = db.prepare('SELECT entity_id FROM memory_entities WHERE memory_id = ?').all(m.id).map((r) => r.entity_id);
      const bound = [m.subject_entity, m.speaker_entity, d.targetEntity, m.metadata?.personEntity, ...linked].filter(Boolean);
      // 没写明确对象的约定（如主人直接让记的待办）默认算在主人头上
      if (!bound.length) bound.push(mc().entities?.ownerEntityId || 'ent_owner');
      let hit = false;
      if (person.ids.length || person.names.length) {
        if (person.ids.some((id) => bound.includes(id))) hit = true;
        else if (person.names.some((nm) => bound.includes(nm))) hit = true;
      } else {
        const sc = m.metadata?.sceneKey || m.sources?.[0]?.sceneKey || '';
        hit = !!person.sceneKey && sc === person.sceneKey;
      }
      if (hit) out.push(m);
    }
    return out;
  }

  function promiseHintBlock({ sceneKey = '', currentPerson = null, now } = {}) {
    const full = mc();
    const cfg = full.reminders;
    const ph = cfg.promiseHint || {};
    const nowV = resolveNow({ now });
    const empty = { text: '', chars: 0, items: [], deliveries: [] };
    if (!cfg.enabled || ph.enabled === false) return empty;
    const tz = cfg.timeZone || 'Asia/Shanghai';
    const maxItems = Math.max(1, Number(ph.maxItems ?? 2));
    const maxChars = Math.max(1, Number(ph.maxChars ?? 120));
    const perDay = Math.max(1, Number(ph.perScenePerDay ?? 1));
    const dayStr = dayString(nowV, tz);
    const todayYmd = parseYmd(dayStr) || ymdFromMs(nowV, tz);
    const nextD = addDaysYmd(todayYmd.y, todayYmd.mo, todayYmd.d, 1);
    const dayEndMs = zonedToMs(nextD.y, nextD.mo, nextD.d, 0, 0, tz);

    const person = { ...personIdsOf(currentPerson), sceneKey };
    if (!currentPerson && isOwnerPrivateScene(sceneKey, full)) {
      person.ids.push(full.entities?.ownerEntityId || 'ent_owner');
    }
    const all = openPromisesFor(person);
    const cands = [];
    for (const m of all) {
      const dueRaw = m.details?.dueAt ?? m.details?.due_at;
      const dueAt = dueRaw != null && Number.isFinite(Number(dueRaw)) ? Number(dueRaw) : null;
      // 到期/今天到期的交给【提醒】，这里只列没到期的
      if (dueAt != null && dueAt < dayEndMs) continue;
      const occKey = `promise_hint:${sceneKey}:${dayStr}`;
      const cnt = db.prepare("SELECT COUNT(*) AS c, MAX(delivered_at) AS last FROM reminder_deliveries WHERE reminder_id = ? AND occurrence_key = ? AND mode = 'inline'").get(m.id, occKey);
      if (Number(cnt?.c || 0) >= perDay) continue;
      const title = truncateText(String(m.title || m.content || '约定').replace(/\s+/g, ' ').trim(), 40);
      let line = `「${title}」`;
      if (dueAt != null) {
        const p = localParts(dueAt, tz);
        line += `（${p.mo} 月 ${p.d} 日到期）`;
      }
      cands.push({ m, dueAt, line, occKey });
    }
    cands.sort((a, b) => {
      const ad = a.dueAt == null ? Infinity : a.dueAt; const bd = b.dueAt == null ? Infinity : b.dueAt;
      if (ad !== bd) return ad - bd;
      return Number(b.m.updated_at || 0) - Number(a.m.updated_at || 0);
    });

    const header = '【还记着的约定】';
    let text = header;
    const items = [];
    const picked = [];
    for (const c of cands) {
      if (items.length >= maxItems) break;
      const remaining = maxChars - text.length - (items.length ? 1 : 0);
      if (remaining < 2) break;
      let line = c.line;
      if (line.length > remaining) line = truncateText(line, remaining);
      const nextText = items.length ? `${text}；${line}` : `${text}${line}`;
      if (nextText.length > maxChars) continue;
      text = nextText;
      items.push({ id: c.m.id, kind: 'promise', title: c.m.title, text: line, occurrenceKey: c.occKey });
      picked.push(c);
    }
    if (!items.length) return empty;
    const deliveries = [];
    transaction(db, () => {
      for (const c of picked) {
        const d = insertDelivery({
          reminderId: c.m.id, occurrenceKey: c.occKey, dueAt: c.dueAt, at: nowV,
          sceneKey, mode: 'inline', outcome: 'shown',
        });
        if (d) deliveries.push(d);
      }
    });
    return { text, chars: text.length, items, deliveries };
  }

  // ── 故人简报（非表驱动，实时算）───────────────────────────────────────
  function resolveReunionPerson(currentPerson, sceneKey, platformHint, full) {
    const tz = full.reminders?.timeZone || 'Asia/Shanghai';
    let input = personIdsOf(currentPerson);
    // 没传 currentPerson 时：owner 私聊 → 主人；他人的 qq 私聊 → 对方账号
    if (!input.ids.length && !input.names.length) {
      if (isOwnerPrivateScene(sceneKey, full)) input.ids.push(full.entities?.ownerEntityId || 'ent_owner');
      else {
        const parts = String(sceneKey || '').split(':');
        if (parts[1] === 'private' && parts[2] && parts[2] !== 'owner') input.ids.push(parts[2]);
      }
    }
    if (!input.ids.length && !input.names.length) return null;
    const platform = String(platformHint || platformFromScene(sceneKey) || '').toLowerCase();
    const ent = loadEntityFor(input.ids, input.names, platform);
    const entityId = ent?.id || null;
    const accounts = entityId ? db.prepare('SELECT * FROM entity_accounts WHERE entity_id = ?').all(entityId) : [];
    const accountIds = new Set(accounts.map((a) => String(a.account_id)));
    for (const id of input.ids) if (id && !id.startsWith('ent_')) accountIds.add(String(id));
    let accountId = accounts.find((a) => !platform || a.platform === platform)?.account_id || null;
    if (!accountId) {
      const parts = String(sceneKey || '').split(':');
      if (parts[1] === 'private' && parts[2] && parts[2] !== 'owner') accountId = parts[2];
      else if (input.ids.length && !input.ids[0].startsWith('ent_')) accountId = input.ids[0];
    }
    if (ent?.is_owner || entityId === 'ent_owner' || input.ids.includes('owner')) accountId = accountId || null;
    const name = String(currentPerson && typeof currentPerson === 'object'
      ? (currentPerson.displayName || currentPerson.name || currentPerson.nickname || '')
      : '').trim() || ent?.canonical_name || (input.names[0] || '') || (entityId ? '' : (input.ids[0] || '')) || 'TA';
    return {
      entityId, accountId, platform: platform || accounts[0]?.platform || '', accountIds: [...accountIds], name,
      isOwner: !!ent?.is_owner || entityId === 'ent_owner', rawIds: input.ids, tz,
    };
  }

  function reunionBrief({ sceneKey = '', currentPerson = null, now, platform, lastInteractionAt, relation } = {}) {
    const full = mc();
    const cfg = full.reminders;
    const rc = cfg.reunion || {};
    const nowV = resolveNow({ now });
    const empty = { text: '', chars: 0, items: [], deliveries: [] };
    if (!cfg.enabled || rc.enabled === false) return empty;
    const tz = cfg.timeZone || 'Asia/Shanghai';
    const gapDays = Math.max(1, Number(rc.gapDays ?? 7));
    const maxChars = Math.max(1, Number(rc.maxChars ?? 200));
    const perDay = Math.max(1, Number(rc.perPersonPerDay ?? 1));

    const person = resolveReunionPerson(currentPerson, sceneKey, platform, full);
    if (!person || (!person.entityId && !person.accountIds.length)) return empty;

    const dayStr = dayString(nowV, tz);
    const personKey = person.entityId || person.accountIds[0] || person.name;
    const reminderId = `person_brief:${personKey}`;
    const occKey = `${dayStr}:${personKey}`;
    const prior = db.prepare("SELECT COUNT(*) AS c FROM reminder_deliveries WHERE reminder_id = ? AND occurrence_key = ? AND mode = 'inline'").get(reminderId, occKey);
    if (Number(prior?.c || 0) >= perDay) return empty;

    // 关系层（可选）
    let rel = null;
    const relSvc = memory?.relationship || memory?.persona || null;
    if (relSvc && typeof relSvc.getRelationship === 'function') {
      const tries = [];
      for (const a of (person.entityId ? db.prepare('SELECT * FROM entity_accounts WHERE entity_id = ?').all(person.entityId) : [])) tries.push([a.platform, a.account_id]);
      if (person.platform && person.accountId) tries.push([person.platform, person.accountId]);
      for (const [p, pid] of tries) {
        try { rel = relSvc.getRelationship(p, pid); } catch { rel = null; }
        if (rel) break;
      }
      if (rel && rel.archived === true) rel = null;
    }

    // 上次互动：注入值优先；否则 L0 事件 / self_actions / 关系层
    let last = Number.isFinite(Number(lastInteractionAt)) ? Number(lastInteractionAt) : 0;
    if (!last) {
      try {
        if (person.entityId) {
          const ev = db.prepare('SELECT MAX(ts) AS m FROM events WHERE ts <= ? AND (actor_entity = ? OR (actor_id = ?))').get(nowV, person.entityId, person.accountId || '');
          if (ev?.m) last = Math.max(last, Number(ev.m));
          const sa = db.prepare('SELECT MAX(at) AS m FROM self_actions WHERE at <= ? AND target_entity = ?').get(nowV, person.entityId);
          if (sa?.m) last = Math.max(last, Number(sa.m));
        }
        for (const aid of person.accountIds) {
          const ev = db.prepare('SELECT MAX(ts) AS m FROM events WHERE ts <= ? AND actor_id = ?').get(nowV, aid);
          if (ev?.m) last = Math.max(last, Number(ev.m));
        }
        if (person.accountId) {
          const ev = db.prepare('SELECT MAX(ts) AS m FROM events WHERE ts <= ? AND actor_id = ?').get(nowV, person.accountId);
          if (ev?.m) last = Math.max(last, Number(ev.m));
        }
        // 名字兜底（仅在能确认是该人时）
        const saName = person.entityId
          ? db.prepare('SELECT MAX(at) AS m FROM self_actions WHERE at <= ? AND target_name = ?').get(nowV, person.name)
          : null;
        if (saName?.m) last = Math.max(last, Number(saName.m));
      } catch (e) { logger?.debug?.(`故人简报查互动失败：${e?.message || e}`); }
      if (rel && Number.isFinite(Number(rel.lastInteractionAt))) last = Math.max(last, Number(rel.lastInteractionAt));
    }

    // 是否有记录（第一次见 / 无记录 → 不触发）
    const hasAccount = person.accountIds.length > 0;
    const hasEntity = !!person.entityId;
    if (!last && !hasAccount && !hasEntity && !rel) return empty;
    if (!last) return empty;
    const lastYmd = ymdFromMs(last, tz);
    const todayYmd = ymdFromMs(nowV, tz);
    const days = Math.floor((ymdToUtcMs(todayYmd.y, todayYmd.mo, todayYmd.d) - ymdToUtcMs(lastYmd.y, lastYmd.mo, lastYmd.d)) / DAY);
    if (days < gapDays) return empty;

    // 相关记忆（fact/episode，走可见性）
    const memSummaries = [];
    if (person.entityId) {
      const rawMems = db.prepare(`SELECT DISTINCT m.* FROM memories m LEFT JOIN memory_entities me ON me.memory_id = m.id
        WHERE (m.subject_entity = ? OR me.entity_id = ?) AND m.kind IN ('fact','episode')
          AND m.deleted_at IS NULL AND m.status IN ('active','dormant')
        ORDER BY m.importance DESC, m.updated_at DESC LIMIT 40`).all(person.entityId, person.entityId);
      for (const raw of rawMems) {
        const m = parseMemoryRow(raw);
        if (!visibilityAllows(m, { scene: sceneKey, owner: false, cfg: full })) continue;
        let sum = String(m.title || m.content || '').replace(/\s+/g, ' ').trim();
        if (m.title && m.content && !m.content.startsWith(m.title)) sum = `${m.title}：${m.content}`;
        sum = truncateText(sum, 36);
        if (sum && !memSummaries.includes(sum)) memSummaries.push(sum);
        if (memSummaries.length >= 2) break;
      }
    }

    // 未完成约定（≤1 条）
    let promiseLine = '';
    if (person.entityId) {
      const rawPs = db.prepare(`SELECT DISTINCT m.* FROM memories m LEFT JOIN memory_entities me ON me.memory_id = m.id
        WHERE (m.subject_entity = ? OR m.speaker_entity = ? OR me.entity_id = ?) AND m.kind = 'promise'
          AND m.status = 'active' AND m.deleted_at IS NULL ORDER BY m.updated_at DESC LIMIT 30`).all(person.entityId, person.entityId, person.entityId);
      for (const raw of rawPs) {
        const m = parseMemoryRow(raw);
        if (m.details?.status !== 'open') continue;
        if (!visibilityAllows(m, { scene: sceneKey, owner: false, cfg: full })) continue;
        const t = String(m.title || m.content || '').replace(/\s+/g, ' ').trim();
        if (!t) continue;
        promiseLine = truncateText(t, 36);
        break;
      }
    }

    // 关系档位 + 常聊话题
    let tier = '';
    const topics = [];
    if (rel) {
      tier = String(rel.closenessTier || '').trim();
      const trs = Array.isArray(rel.traits) ? rel.traits : [];
      for (const t of trs) {
        if (!t || t.status !== 'active' || t.kind !== 'topic') continue;
        const v = String(t.value || '').trim();
        if (v && !topics.includes(v)) topics.push(v);
        if (topics.length >= 2) break;
      }
    }
    if (!tier && relation) {
      tier = String(typeof relation === 'string' ? relation : (relation.closenessTier || relation.tier || '')).trim();
    }
    if (!tier && relation && typeof relation === 'object' && Array.isArray(relation.topics)) {
      for (const t of relation.topics) { if (t && !topics.includes(String(t))) topics.push(String(t)); if (topics.length >= 2) break; }
    }

    const parts = [];
    let head = `【好久不见的人】${person.name}`;
    if (tier) head += `——${tier}`;
    head += `，上次聊天 ${days} 天前。`;
    parts.push(head);
    if (memSummaries.length) parts.push(`你记得：${memSummaries.join('；')}。`);
    if (promiseLine) parts.push(`你还答应过${promiseLine}。`);
    if (topics.length) parts.push(`你们常聊：${topics.join('、')}。`);
    let text = parts.join('');
    if (text.length > maxChars) text = truncateText(text, maxChars);
    if (!text) return empty;

    const delivery = insertDelivery({
      reminderId, occurrenceKey: occKey, dueAt: nowV, at: nowV, sceneKey, mode: 'inline', outcome: 'shown',
    });
    return {
      text, chars: text.length,
      items: [{ id: reminderId, kind: 'person_brief', title: person.name, text, occurrenceKey: occKey, days, entityId: person.entityId || null }],
      deliveries: delivery ? [delivery] : [],
    };
  }

  // ── tick / 调度 ───────────────────────────────────────────────────────
  function tick({ now } = {}) {
    const full = mc();
    const cfg = full.reminders;
    const nowV = resolveNow({ now });
    const tz = cfg.timeZone || 'Asia/Shanghai';
    const result = { ok: true, now: nowV, resumed: 0, synced: null, expired: 0, due: 0 };
    if (!cfg.enabled) return { ...result, disabled: true };
    const rs = resumeExpiredSnoozes(nowV);
    result.resumed = rs.resumed;
    try { result.synced = syncFromSources({ now: nowV }); } catch (e) { logger?.warn?.(`tick 同步失败：${e?.message || e}`); }

    // 一次性提醒过期
    const exp = db.prepare(`UPDATE reminders SET status = 'expired', updated_at = ?
      WHERE status = 'active' AND recurrence = 'none' AND kind IN ('custom', 'promise_due')
        AND expire_at IS NOT NULL AND expire_at < ?`).run(nowV, nowV);
    result.expired = Number(exp.changes || 0);

    // 维护 due_at（下一天/下一次触发时间）并统计当前可投递数
    const rows = db.prepare("SELECT * FROM reminders WHERE status = 'active'").all().map(parseReminder);
    let due = 0;
    for (const r of rows) {
      try {
        // due_at 是事件基准时间，不在这里改写（否则提前天数会被反复叠加偏移）
        const isDateClass = DATE_KINDS.has(r.kind) || (r.kind === 'custom' && r.recurrence !== 'none');
        const delivered = deliveredKeysFor(r.id);
        const dueOcc = eligibleNatural(r, nowV, cfg, tz, delivered);
        if (isDateClass) {
          // 日期类每日上限：已投递满则不计入待投递
          const todayYmd = ymdFromMs(nowV, tz);
          const nextD = addDaysYmd(todayYmd.y, todayYmd.mo, todayYmd.d, 1);
          const c = db.prepare(`SELECT COUNT(*) AS c FROM reminder_deliveries WHERE mode = 'inline' AND delivered_at >= ? AND delivered_at < ?
            AND reminder_id IN (SELECT id FROM reminders WHERE kind IN ('birthday','important_date','anchor_anniversary') OR (kind = 'custom' AND recurrence != 'none'))`)
            .get(zonedToMs(todayYmd.y, todayYmd.mo, todayYmd.d, 0, 0, tz), zonedToMs(nextD.y, nextD.mo, nextD.d, 0, 0, tz));
          if (Number(c?.c || 0) >= Number(cfg.dailyDateMax ?? 3)) continue;
        }
        if (dueOcc.length) due += 1;
      } catch (e) { logger?.debug?.(`tick 处理 ${r.id} 失败：${e?.message || e}`); }
    }
    result.due = due;
    return result;
  }

  let timer = null;
  function startScheduler() {
    const cfg = mc().reminders;
    if (!cfg.enabled) return { ok: true, started: false, reason: 'disabled' };
    if (timer) return { ok: true, started: false, reason: 'already_running' };
    const seconds = Math.max(1, Number(cfg.tickSeconds ?? 60) || 60);
    timer = setInterval(() => {
      try { tick({}); } catch (e) { logger?.warn?.(`提醒调度 tick 失败：${e?.message || e}`); }
    }, seconds * 1000);
    if (typeof timer.unref === 'function') timer.unref();
    if (logger?.debug) logger.debug(`提醒调度已启动：每 ${seconds} 秒`);
    return { ok: true, started: true, tickSeconds: seconds };
  }
  function stopScheduler() {
    if (!timer) return { ok: true, stopped: false };
    clearInterval(timer);
    timer = null;
    return { ok: true, stopped: true };
  }
  const stop = stopScheduler;

  return {
    syncFromSources,
    listReminders, getReminder,
    snooze, dismiss, done, resumeExpiredSnoozes, deleteReminder,
    addCustomReminder,
    composeBlock, dueForPurposeGreet, markPurposeGreetDelivered,
    promiseHintBlock,
    reunionBrief,
    tick, startScheduler, stop, stopScheduler,
    isSchedulerRunning: () => !!timer,
    _internals: { parseDateValue, parseFireTime, zonedToMs, localParts, collectNaturalOccurrences, nextDueAt },
  };
}

/** 把提醒服务挂到 memory 服务上（memory.reminders）。 */
export function installReminders(memory, existing = null) {
  if (!memory || !memory.db) throw new Error('installReminders 需要 memory 服务（含 db）');
  const svc = existing || createRemindersService({
    db: memory.db,
    config: memory.config || {},
    logger: memory.logger || null,
    now: memory.now || (() => Date.now()),
    memory,
  });
  memory.reminders = svc;
  return svc;
}
