// 鲸小汐核心 · 统一主动联系引擎 v2。
// 一个引擎、多 QQ 目标、每目标独立分桶；purposeful（记忆由头）与 impulse（随机冲动）共享预算与未回退避。
// 状态落盘 <dataDir>/state/purpose/state.json；memory/qq/timers/clock/random 均可注入，便于离线测试。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { PURPOSE_DEFAULTS, normalizePurposeConfig, normalizeQqId } from './defaults.js';
import { computeImpulseChance } from './impulse.js';
import { isStrategyLikeThreadText } from '../memory/thread-filter.js';

const DEFAULT_TZ = 'Asia/Shanghai';
const MAX_ATTEMPTS = 200;
const MAX_HANDLED_PER_TARGET = 300;
const MAX_HINT = 360;
const MAX_TITLE = 80;

const REMINDER_LABELS = Object.freeze({
  promise_due: '约定到期',
  promise_overdue: '逾期约定',
  birthday: '生日',
  important_date: '重要纪念日',
  anchor_anniversary: '里程碑周年',
  custom: '自定义提醒',
});

const REMINDER_PRIORITIES = Object.freeze({
  promise_due: 100,
  promise_overdue: 95,
  birthday: 90,
  important_date: 85,
  custom: 80,
  anchor_anniversary: 75,
});

const EFFECTIVE_OVERRIDE_KEYS = [
  'dailyMax', 'dailyMessageMax', 'maxAttemptsPerDay', 'maxMessages',
  'minSilenceMinutes', 'minIntervalMinutes', 'noSendRetryMinutes',
];

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function numOrZero(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function nonNegInt(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n);
}

function errMessage(e) {
  return String(e?.message || e || 'unknown');
}

function normalizeLine(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function truncateText(text, max) {
  const s = String(text ?? '');
  if (max <= 0 || s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1))}…`;
}

function truncateError(text, max = 200) {
  const s = String(text ?? '');
  return s.length <= max ? s : s.slice(0, max);
}

function cloneJson(value) {
  try { return JSON.parse(JSON.stringify(value)); } catch { return value; }
}

function publicCandidate(c) {
  const out = {
    key: c?.key,
    source: c?.source,
    type: c?.type,
    label: c?.label,
    title: c?.title,
    hint: c?.hint,
    priority: c?.priority,
    dueAt: c?.dueAt,
    sourceId: c?.sourceId,
  };
  if (c && c.occurrenceKey !== undefined) out.occurrenceKey = c.occurrenceKey;
  return out;
}

function labelOfReminderKind(kind) {
  return REMINDER_LABELS[kind] || '提醒';
}

function priorityOfReminderKind(kind) {
  const p = REMINDER_PRIORITIES[kind];
  return Number.isFinite(p) ? p : 70;
}

function idList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const id = normalizeQqId(item);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function partsInZone(ms, timeZone) {
  const stamp = Number.isFinite(Number(ms)) ? Number(ms) : Date.now();
  const zones = [];
  if (typeof timeZone === 'string' && timeZone.trim()) zones.push(timeZone.trim());
  if (!zones.includes(DEFAULT_TZ)) zones.push(DEFAULT_TZ);
  for (const tz of zones) {
    try {
      const fmt = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      });
      const parts = fmt.formatToParts(new Date(stamp));
      const get = (type) => parts.find((p) => p.type === type)?.value ?? '0';
      return {
        year: get('year'), month: get('month'), day: get('day'),
        hour: (Number(get('hour')) || 0) % 24, minute: Number(get('minute')) || 0,
      };
    } catch {}
  }
  const d = new Date(stamp);
  return {
    year: String(d.getUTCFullYear()),
    month: String(d.getUTCMonth() + 1).padStart(2, '0'),
    day: String(d.getUTCDate()).padStart(2, '0'),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
  };
}

/** 本地日期键 YYYY-MM-DD（用于每日上限重置）。 */
export function localDateKey(ms, timeZone = DEFAULT_TZ) {
  const p = partsInZone(ms, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}

function hhmmToMinutes(text, fallback) {
  const s = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(text ?? '')) ? String(text) : fallback;
  const [h, m] = s.split(':').map(Number);
  return h * 60 + m;
}

/** 是否处于静默时段（支持跨午夜；start === end 视为没有静默时段）。 */
export function isInQuietHours(ms, quietHours, timeZone = DEFAULT_TZ) {
  const qh = isPlainObject(quietHours) ? quietHours : {};
  const start = hhmmToMinutes(qh.start, PURPOSE_DEFAULTS.quietHours.start);
  const end = hhmmToMinutes(qh.end, PURPOSE_DEFAULTS.quietHours.end);
  if (start === end) return false;
  const p = partsInZone(ms, timeZone);
  const cur = p.hour * 60 + p.minute;
  return start < end ? (cur >= start && cur < end) : (cur >= start || cur < end);
}

/** 合并全局 purpose 配置与单个目标 override；不嵌套 targets/overrides。 */
export function mergeTargetConfig(p, override = {}) {
  const { targets, ...rest } = p;
  const ov = isPlainObject(override) ? override : {};
  const out = {
    ...rest,
    quietHours: ov.quietHours ? { ...ov.quietHours } : { ...p.quietHours },
    sources: { ...p.sources, ...(ov.sources || {}) },
    impulse: { ...p.impulse, ...(ov.impulse || {}) },
  };
  if (typeof ov.enabled === 'boolean') out.enabled = ov.enabled;
  for (const key of EFFECTIVE_OVERRIDE_KEYS) {
    if (ov[key] !== undefined) out[key] = ov[key];
  }
  return out;
}

/**
 * 解析本引擎目标：owner 优先，其后按 extraPrivate 原顺序，再 includeAllowedPrivate
 * 带来的剩余白名单号（按数字字符串字典序稳定排序）。
 */
export function resolveTargets(qcfg, p) {
  const q = isPlainObject(qcfg) ? qcfg : {};
  const pn = isPlainObject(p?.targets) ? p : normalizePurposeConfig(p);
  const tc = pn.targets;
  const allowIds = idList(q.allow?.private);
  const allowSet = new Set(allowIds);
  const qqDeny = new Set([...idList(q.deny?.private), ...idList(q.deny?.users)]);
  const purposeDeny = new Set(Array.isArray(tc.deny) ? tc.deny : []);
  const bot = normalizeQqId(q.botUin);
  const owner = normalizeQqId(q.ownerUin);
  const out = [];
  const seen = new Set();

  function pushTarget(id, isOwner) {
    if (!id || seen.has(id)) return;
    seen.add(id);
    const ov = tc.overrides?.[id] || {};
    const config = mergeTargetConfig(pn, ov);
    const whitelisted = allowSet.has(id);
    const denied = purposeDeny.has(id) || qqDeny.has(id);
    const overrideDisabled = ov.enabled === false;
    let reason = '';
    if (denied) reason = 'denied';
    else if (overrideDisabled) reason = 'disabled';
    else if (!isOwner && !whitelisted) reason = 'not_whitelisted';
    const target = {
      id,
      sceneKey: `qq:private:${id}`,
      isOwner: isOwner === true,
      allowed: reason === '',
      config,
    };
    if (reason) target.reason = reason;
    out.push(target);
  }

  if (owner && tc.includeOwner !== false) pushTarget(owner, true);
  if (owner) seen.add(owner);

  for (const id of tc.extraPrivate || []) {
    if (!id || seen.has(id) || id === bot) continue;
    pushTarget(id, false);
  }

  if (tc.includeAllowedPrivate === true) {
    const rest = allowIds.filter((id) => !seen.has(id) && id !== bot);
    rest.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const id of rest) pushTarget(id, false);
  }
  return out;
}

function emptyBucket(id, sceneKey, isOwner) {
  return {
    id: String(id ?? ''),
    sceneKey: String(sceneKey ?? ''),
    isOwner: isOwner === true,
    daily: { day: '', contacts: 0, messages: 0, attempts: 0 },
    lastAttemptAt: 0,
    lastSentAt: 0,
    lastInboundSeenAt: 0,
    unansweredStreak: 0,
    pausedUntil: 0,
    pauseReason: '',
    lastCountedAttemptId: '',
    handled: {},
  };
}

function emptyState() {
  return {
    version: 2,
    updatedAt: 0,
    global: { day: '', contacts: 0, attempts: 0 },
    targets: {},
    attempts: [],
  };
}

function normalizeGlobal(raw) {
  if (!isPlainObject(raw)) return { day: '', contacts: 0, attempts: 0 };
  return {
    day: typeof raw.day === 'string' ? raw.day : '',
    contacts: nonNegInt(raw.contacts),
    attempts: nonNegInt(raw.attempts),
  };
}

function normalizeBucketDaily(raw) {
  if (!isPlainObject(raw)) return { day: '', contacts: 0, messages: 0, attempts: 0 };
  return {
    day: typeof raw.day === 'string' ? raw.day : '',
    contacts: nonNegInt(raw.contacts),
    messages: nonNegInt(raw.messages),
    attempts: nonNegInt(raw.attempts),
  };
}

function pruneHandledMap(map, limit = MAX_HANDLED_PER_TARGET) {
  const entries = Object.entries(map);
  if (entries.length <= limit) return map;
  entries.sort((a, b) => numOrZero(b[1]?.at) - numOrZero(a[1]?.at));
  return Object.fromEntries(entries.slice(0, limit));
}

function normalizeHandled(raw) {
  const out = {};
  if (!isPlainObject(raw)) return out;
  for (const [key, val] of Object.entries(raw)) {
    if (!key || !isPlainObject(val)) continue;
    out[key] = {
      at: numOrZero(val.at),
      attemptId: String(val.attemptId ?? ''),
      outcome: String(val.outcome ?? ''),
    };
  }
  return pruneHandledMap(out);
}

function normalizeBucket(raw, key) {
  const sceneKey = typeof raw.sceneKey === 'string' && raw.sceneKey ? raw.sceneKey : String(key);
  const parts = sceneKey.split(':');
  const id = normalizeQqId(raw.id) || normalizeQqId(parts[2] || '') || String(raw.id ?? '');
  return {
    id,
    sceneKey,
    isOwner: raw.isOwner === true,
    daily: normalizeBucketDaily(raw.daily),
    lastAttemptAt: numOrZero(raw.lastAttemptAt),
    lastSentAt: numOrZero(raw.lastSentAt),
    lastInboundSeenAt: numOrZero(raw.lastInboundSeenAt),
    unansweredStreak: nonNegInt(raw.unansweredStreak),
    pausedUntil: numOrZero(raw.pausedUntil),
    pauseReason: typeof raw.pauseReason === 'string' ? raw.pauseReason : '',
    lastCountedAttemptId: String(raw.lastCountedAttemptId ?? ''),
    handled: normalizeHandled(raw.handled),
  };
}

function normalizeLoadedAttempt(raw) {
  if (!isPlainObject(raw) || raw.id === undefined || raw.id === null || raw.id === '') return null;
  const out = { ...raw };
  if (isPlainObject(raw.candidate)) out.candidate = publicCandidate(raw.candidate);
  out.sentCount = nonNegInt(raw.sentCount);
  out.messageIds = Array.isArray(raw.messageIds)
    ? raw.messageIds.map((x) => String(x)).slice(-50)
    : [];
  out.isOwner = raw.isOwner === true;
  out.source = String(raw.source || out.candidate?.source || '');
  out.targetId = String(raw.targetId ?? '');
  out.sceneKey = String(raw.sceneKey ?? '');
  return out;
}

function normalizeState(raw) {
  const state = emptyState();
  state.updatedAt = numOrZero(raw.updatedAt);
  state.global = normalizeGlobal(raw.global);
  if (isPlainObject(raw.targets)) {
    for (const [key, val] of Object.entries(raw.targets)) {
      if (!isPlainObject(val)) continue;
      state.targets[key] = normalizeBucket(val, key);
    }
  }
  state.attempts = (raw.attempts || [])
    .map(normalizeLoadedAttempt).filter(Boolean).slice(-MAX_ATTEMPTS);
  return state;
}

function compareCandidates(a, b) {
  const pa = Number.isFinite(Number(a.priority)) ? Number(a.priority) : 0;
  const pb = Number.isFinite(Number(b.priority)) ? Number(b.priority) : 0;
  if (pb !== pa) return pb - pa;
  const daRaw = a.dueAt === null || a.dueAt === undefined ? Infinity : Number(a.dueAt);
  const dbRaw = b.dueAt === null || b.dueAt === undefined ? Infinity : Number(b.dueAt);
  const da = Number.isFinite(daRaw) ? daRaw : Infinity;
  const db = Number.isFinite(dbRaw) ? dbRaw : Infinity;
  if (da !== db) return da - db;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

/**
 * 创建统一主动联系引擎。
 * @param {object} deps
 * @param {Function} [deps.getConfig] 返回完整根配置（含 .purpose 与 .qq）
 * @param {object|null} [deps.memory]
 * @param {object|null} [deps.qq]
 * @param {string} deps.dataDir
 * @param {object|Function|null} [deps.logger]
 * @param {Function} [deps.now]
 * @param {Function} [deps.random]
 * @param {{setInterval?:Function, clearInterval?:Function}|null} [deps.timers]
 */
export function createPurposeService({
  getConfig, memory = null, qq = null, self = null, dataDir, logger = null,
  now = () => Date.now(), random = Math.random, timers = null,
} = {}) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new Error('createPurposeService 需要 dataDir');
  }
  const clock = () => {
    const n = Number(typeof now === 'function' ? now() : now);
    return Number.isFinite(n) ? n : Date.now();
  };
  const rand = typeof random === 'function' ? random : Math.random;
  const setIntervalFn = timers && typeof timers.setInterval === 'function'
    ? (fn, ms) => timers.setInterval(fn, ms)
    : globalThis.setInterval;
  const clearIntervalFn = timers && typeof timers.clearInterval === 'function'
    ? (timer) => timers.clearInterval(timer)
    : globalThis.clearInterval;
  const statePath = path.join(path.resolve(dataDir), 'state', 'purpose', 'state.json');
  let seq = 0;

  function log(level, msg) {
    try {
      let fn = null;
      if (typeof logger === 'function') fn = logger;
      else if (logger && typeof logger[level] === 'function') fn = logger[level];
      else if (logger && typeof logger.info === 'function') fn = logger.info;
      if (typeof fn === 'function') fn.call(typeof logger === 'function' ? undefined : logger, msg);
    } catch {}
  }

  function backupCorruptState() {
    try {
      if (!fs.existsSync(statePath)) return;
      let backup = `${statePath}.corrupt-${clock()}`;
      if (fs.existsSync(backup)) backup = `${backup}-${++seq}`;
      fs.renameSync(statePath, backup);
    } catch (e) {
      log('warn', `备份损坏/旧版目的机制状态失败：${errMessage(e)}`);
    }
  }

  function loadState() {
    try {
      if (!fs.existsSync(statePath)) return emptyState();
      const raw = JSON.parse(fs.readFileSync(statePath, 'utf8').replace(/^\uFEFF/, ''));
      if (!isPlainObject(raw)) throw new Error('结构不正确');
      if (raw.version !== 2) throw new Error(`版本不兼容（version=${raw.version}）`);
      if (raw.global !== undefined && !isPlainObject(raw.global)) throw new Error('global 结构不正确');
      if (raw.targets !== undefined && !isPlainObject(raw.targets)) throw new Error('targets 结构不正确');
      if (raw.attempts !== undefined && !Array.isArray(raw.attempts)) throw new Error('attempts 结构不正确');
      return normalizeState(raw);
    } catch (e) {
      log('warn', `读取目的机制状态失败，将备份并重置：${errMessage(e)}`);
      backupCorruptState();
      return emptyState();
    }
  }

  let state = loadState();
  let timer = null;
  let ticking = false;
  let lastTickAt = 0;
  let lastTickResult = null;

  function save() {
    let tmp = '';
    try {
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      state.updatedAt = clock();
      tmp = `${statePath}.${process.pid}.${Date.now()}.${++seq}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, statePath);
      return true;
    } catch (e) {
      log('warn', `保存目的机制状态失败：${errMessage(e)}`);
      if (tmp) {
        try { fs.unlinkSync(tmp); } catch {}
      }
      return false;
    }
  }

  function readConfig() {
    let raw = null;
    try {
      raw = typeof getConfig === 'function' ? getConfig() : getConfig;
    } catch (e) {
      log('warn', `读取目的机制配置失败：${errMessage(e)}`);
    }
    if (!isPlainObject(raw)) raw = {};
    const p = normalizePurposeConfig(raw.purpose);
    const qcfg = isPlainObject(raw.qq) ? raw.qq : {};
    return { raw, p, qcfg };
  }

  function resolveNow(v) {
    if (v !== undefined && v !== null && v !== '') {
      const n = Number(v);
      if (Number.isFinite(n)) return n;
    }
    return clock();
  }

  function ensureBucketForTarget(target) {
    let bucket = state.targets[target.sceneKey];
    let created = false;
    if (!isPlainObject(bucket)) {
      bucket = emptyBucket(target.id, target.sceneKey, target.isOwner);
      state.targets[target.sceneKey] = bucket;
      created = true;
    } else {
      if (bucket.id !== String(target.id)) bucket.id = String(target.id);
      if (bucket.isOwner !== (target.isOwner === true)) bucket.isOwner = target.isOwner === true;
    }
    return { bucket, created };
  }

  function ensureBucketForAttempt(attempt) {
    const sceneKey = String(attempt.sceneKey || '');
    let bucket = state.targets[sceneKey];
    let created = false;
    if (!isPlainObject(bucket)) {
      const id = normalizeQqId(attempt.targetId)
        || normalizeQqId(sceneKey.split(':')[2] || '')
        || String(attempt.targetId ?? '');
      bucket = emptyBucket(id, sceneKey, attempt.isOwner === true);
      state.targets[sceneKey] = bucket;
      created = true;
    } else if (bucket.isOwner !== true && attempt.isOwner === true) {
      bucket.isOwner = true;
    }
    return { bucket, created };
  }

  function rolloverGlobal(at, p) {
    const day = localDateKey(at, p.timeZone);
    if (state.global.day === day) return false;
    state.global.day = day;
    state.global.contacts = 0;
    state.global.attempts = 0;
    return true;
  }

  function rolloverBucket(bucket, at, effective) {
    const day = localDateKey(at, effective.timeZone);
    if (bucket.daily.day === day) return false;
    bucket.daily.day = day;
    bucket.daily.contacts = 0;
    bucket.daily.messages = 0;
    bucket.daily.attempts = 0;
    return true;
  }

  function expireAttempts(tNow) {
    let changed = false;
    for (const a of state.attempts) {
      if (!a || (a.status !== 'waking' && a.status !== 'woken')) continue;
      if (a.expiresAt === undefined || a.expiresAt === null) continue;
      const exp = Number(a.expiresAt);
      if (!Number.isFinite(exp) || exp > tNow) continue;
      a.status = 'no_send';
      a.outcome = 'no_send';
      a.finalizedAt = tNow;
      changed = true;
    }
    return changed;
  }

  function hasAnyInFlight(tNow) {
    for (const a of state.attempts) {
      if (!a || (a.status !== 'waking' && a.status !== 'woken')) continue;
      const exp = Number(a.expiresAt);
      if (Number.isFinite(exp) && exp > tNow) return true;
    }
    return false;
  }

  function currentInFlight() {
    for (let i = state.attempts.length - 1; i >= 0; i -= 1) {
      const a = state.attempts[i];
      if (a && (a.status === 'waking' || a.status === 'woken')) return cloneJson(a);
    }
    return null;
  }

  function pushAttempt(attempt) {
    state.attempts.push(attempt);
    if (state.attempts.length > MAX_ATTEMPTS) {
      state.attempts.splice(0, state.attempts.length - MAX_ATTEMPTS);
    }
  }

  function pruneHandledBucket(bucket) {
    bucket.handled = pruneHandledMap(bucket.handled || {});
  }

  function collectPurposefulCandidates({ tNow, sceneKey, effective, warnings }) {
    const out = [];
    const seen = new Set();
    const add = (c) => {
      if (!c || !c.key || seen.has(c.key)) return;
      seen.add(c.key);
      out.push(c);
    };
    const warn = (msg) => { warnings.push(String(msg)); };
    const sources = effective.sources || PURPOSE_DEFAULTS.sources;

    if (sources.reminders) {
      const api = memory?.reminders;
      if (typeof api?.dueForPurposeGreet !== 'function') {
        warn('memory.reminders.dueForPurposeGreet 不可用');
      } else {
        try {
          const res = api.dueForPurposeGreet({ now: tNow, sceneKey });
          if (!res || typeof res !== 'object') {
            warn('memory.reminders.dueForPurposeGreet 返回无效');
          } else if (res.ok === false) {
            warn(`reminders 查询失败：${res.error || 'unknown'}`);
          } else if (res.enabled !== false) {
            if (!Array.isArray(res.items)) {
              warn('memory.reminders.dueForPurposeGreet 缺少 items');
            } else {
              for (const item of res.items) {
                if (!isPlainObject(item) || item.id === undefined || item.id === null) continue;
                if (item.occurrenceKey === undefined || item.occurrenceKey === null) continue;
                const kind = String(item.kind || 'custom');
                const label = labelOfReminderKind(kind);
                const title = String(item.title || label);
                const rawHint = item.text ? String(item.text) : `${label}：${title}`;
                const dueNum = Number(item.dueAt);
                add({
                  key: `reminder:${item.id}:${item.occurrenceKey}`,
                  source: 'reminder',
                  type: kind,
                  label,
                  title,
                  hint: truncateText(normalizeLine(rawHint), MAX_HINT),
                  priority: priorityOfReminderKind(kind),
                  dueAt: item.dueAt !== undefined && item.dueAt !== null && Number.isFinite(dueNum) ? dueNum : null,
                  sourceId: item.id,
                  occurrenceKey: item.occurrenceKey,
                });
              }
            }
          }
        } catch (e) {
          warn(`reminders 查询异常：${errMessage(e)}`);
        }
      }
    }

    if (sources.gaps) {
      const api = memory?.gaps;
      if (typeof api?.purposeCandidates !== 'function') {
        warn('memory.gaps.purposeCandidates 不可用');
      } else {
        try {
          const res = api.purposeCandidates({ now: tNow, sceneKey });
          let list = null;
          if (Array.isArray(res)) list = res;
          else if (isPlainObject(res) && Array.isArray(res.items)) list = res.items;
          else if (isPlainObject(res) && res.ok === false) warn(`gaps 查询失败：${res.error || 'unknown'}`);
          else warn('memory.gaps.purposeCandidates 返回无效');
          if (list) {
            for (const gap of list) {
              if (!isPlainObject(gap) || gap.id === undefined || gap.id === null) continue;
              const q = normalizeLine(gap.question);
              const impRaw = Number(gap.importance);
              const imp = Number.isFinite(impRaw) ? Math.max(0, Math.min(1, impRaw)) : 0;
              const hint = `关于主人以前问过、你当时没能答上来的一件事：“${q}”。如果现在气氛合适，可以自然地问起或补上；不要像在念系统记录。`;
              add({
                key: `gap:${gap.id}`,
                source: 'gap',
                type: String(gap.gap_type || gap.gapType || 'missing_memory'),
                label: '没想起来的旧问题',
                title: truncateText(q, MAX_TITLE),
                hint: truncateText(normalizeLine(hint), MAX_HINT),
                priority: 60 + Math.round(imp * 20),
                dueAt: null,
                sourceId: gap.id,
              });
            }
          }
        } catch (e) {
          warn(`gaps 查询异常：${errMessage(e)}`);
        }
      }
    }

    if (sources.threads) {
      const api = memory?.working;
      if (typeof api?.getState !== 'function') {
        warn('memory.working.getState 不可用');
      } else {
        try {
          const st = api.getState(sceneKey);
          if (st && !st.archived) {
            const threads = Array.isArray(st.open_threads)
              ? st.open_threads
              : (Array.isArray(st.openThreads) ? st.openThreads : []);
            for (const thread of threads) {
              if (!isPlainObject(thread)) continue;
              const type = String(thread.type || '');
              if (type !== 'topic_open' && type !== 'decision_pending') continue;
              const text = normalizeLine(thread.text);
              if (!text) continue;
              // 相处策略/应对规则不是话头：绝不作为主动联系由头，防止把“怎么对待对方”的内心规则发给本人或第三人。
              if (isStrategyLikeThreadText(text)) continue;
              const expRaw = thread.expiresAt ?? thread.expires_at;
              if (expRaw !== undefined && expRaw !== null && expRaw !== '') {
                const exp = Number(expRaw);
                if (Number.isFinite(exp) && exp > 0 && exp <= tNow) continue;
              }
              if (thread.id === undefined || thread.id === null || String(thread.id) === '') continue;
              const created = thread.createdAt ?? thread.created_at ?? 0;
              const hint = `之前和主人聊天时有个没聊完的话头：“${text}”。如果现在自然，可以接着提起来；已经不想提或时机不合适就算了。`;
              add({
                key: `thread:${sceneKey}:${thread.id}:${created}`,
                source: 'thread',
                type,
                label: '没聊完的话头',
                title: truncateText(text, MAX_TITLE),
                hint: truncateText(normalizeLine(hint), MAX_HINT),
                priority: 55,
                dueAt: null,
                sourceId: String(thread.id),
              });
            }
          }
        } catch (e) {
          warn(`working 查询异常：${errMessage(e)}`);
        }
      }
    }

    // 自我层：她自己立的心愿（own）和昨晚想说没说出口的话（unsent）。
    // 只在 config.self.purpose.ownSource === true 且注入了 self 服务时生效；
    // 不占用 purpose.sources 的四个键，避免改变现有配置结构。
    if (self && typeof self.listIntentions === 'function') {
      let sp = null;
      try { sp = getConfig?.()?.self?.purpose || null; } catch { sp = null; }
      if (sp && sp.ownSource === true) {
        try {
          const minAgeMs = Math.max(0, Number(sp.minAgeHours) || 0) * 3600e3;
          const active = self.listIntentions({ status: ['open', 'doing'] }) || [];
          for (const it of active) {
            if (!it || it.id === undefined || it.id === null) continue;
            const id = String(it.id);
            const title = truncateText(normalizeLine(it.title || ''), MAX_TITLE);
            if (!id || !title) continue;
            const updated = Number(it.updatedAt ?? it.updated_at ?? 0) || 0;
            if (tNow - updated < minAgeMs) continue;
            add({
              key: `own:${id}`,
              source: 'own',
              type: 'own_intention',
              label: '你惦记着的事',
              title,
              hint: truncateText(normalizeLine(`这是你自己立下的一件小事、还没做完：“${it.title}”。如果现在自然，可以顺口提一句或问一句；不想提就算了，别像在汇报任务。`), MAX_HINT),
              priority: Number.isFinite(Number(sp.priority)) ? Number(sp.priority) : 45,
              dueAt: null,
              sourceId: id,
            });
          }
          const unsent = typeof self.latestUnsent === 'function' ? self.latestUnsent() : null;
          if (unsent && unsent.text) {
            const since = Number(unsent.since) || 0;
            const minUnsent = Math.max(0, Number(sp.unsentMinAgeHours) || 0) * 3600e3;
            if (tNow - since >= minUnsent) {
              add({
                key: `unsent:${since}`,
                source: 'unsent',
                type: 'unsent',
                label: '你留到今天的话',
                title: truncateText(normalizeLine(unsent.text), MAX_TITLE),
                hint: truncateText(normalizeLine(`你昨晚想说、但没对他说出口的一句话：“${unsent.text}”。如果现在气氛合适，可以自然地说出来；不想说就算了。`), MAX_HINT),
                priority: Number.isFinite(Number(sp.unsentPriority)) ? Number(sp.unsentPriority) : 30,
                dueAt: null,
                sourceId: String(since),
              });
            }
          }
        } catch (e) {
          warn(`self 心愿查询异常：${errMessage(e)}`);
        }
      }
    }
    out.sort(compareCandidates);
    return out;
  }

  function readDurableSet(sceneKey, warnings) {
    const set = new Set();
    const api = memory?.selfActions;
    if (typeof api?.list !== 'function') {
      warnings.push('memory.selfActions.list 不可用');
      return set;
    }
    try {
      const res = api.list({
        platform: 'qq',
        sceneKey,
        actionType: 'send_message',
        causeKind: 'purpose',
        limit: 200,
      });
      if (res && typeof res.then === 'function') {
        warnings.push('memory.selfActions.list 需要同步返回');
        return set;
      }
      const rows = Array.isArray(res) ? res : (isPlainObject(res) && Array.isArray(res.items) ? res.items : null);
      if (!rows) {
        warnings.push('memory.selfActions.list 返回无效');
        return set;
      }
      for (const row of rows) {
        if (!isPlainObject(row)) continue;
        const ref = row.cause_ref ?? row.causeRef;
        if (ref === undefined || ref === null || String(ref) === '') continue;
        set.add(String(ref));
      }
    } catch (e) {
      warnings.push(`selfActions 查询异常：${errMessage(e)}`);
    }
    return set;
  }

  function recentCooldownBlocked(sceneKey, candidateKey, tNow, effective) {
    const windowMs = effective.noSendRetryMinutes * 60000;
    for (const a of state.attempts) {
      if (!a) continue;
      if (a.sceneKey !== sceneKey) continue;
      if (a.candidate?.key !== candidateKey) continue;
      if (a.status !== 'no_send' && a.status !== 'dry_run') continue;
      if (tNow - numOrZero(a.at) < windowMs) return true;
    }
    return false;
  }

  function purposefulBlockReason(c, { tNow, target, bucket, effective, durable, force }) {
    if (bucket && isPlainObject(bucket.handled)
      && Object.prototype.hasOwnProperty.call(bucket.handled, c.key)) return 'handled';
    if (durable.has(c.key)) return 'already_sent';
    if (!force && recentCooldownBlocked(target.sceneKey, c.key, tNow, effective)) return 'recently_attempted';
    return null;
  }

  function makeImpulseCandidate(target) {
    return {
      key: `impulse:${target.sceneKey}`,
      source: 'impulse',
      type: 'impulse',
      label: '随机主动',
      title: '忽然想联系',
      hint: '',
      priority: 10,
      dueAt: null,
      sourceId: target.id,
    };
  }

  function impulseSilenceMinutes(snap, tNow) {
    const lastIncoming = Number(snap?.lastInboundAt) || 0;
    if (lastIncoming > 0) return (tNow - lastIncoming) / 60000;
    const createdAt = Number(snap?.createdAt) || tNow;
    return (tNow - createdAt) / 60000;
  }

  function rollImpulse(target, snap, effective, tNow) {
    const chance = computeImpulseChance({
      now: tNow,
      tickSeconds: effective.tickSeconds,
      basePerDay: effective.impulse?.basePerDay,
      silenceMinutes: impulseSilenceMinutes(snap, tNow),
      timeZone: effective.timeZone,
    });
    let roll = 1;
    try {
      roll = Number(rand());
    } catch (e) {
      log('warn', `目的机制 impulse 随机源异常：${errMessage(e)}`);
    }
    if (!Number.isFinite(roll)) roll = 1;
    return { hit: roll < chance, chance, roll };
  }

  function effectiveForAttempt(attempt, p, qcfg) {
    const resolved = resolveTargets(qcfg, p);
    const found = resolved.find((t) => t.sceneKey === attempt.sceneKey);
    if (found) return found.config;
    const id = normalizeQqId(attempt.targetId)
      || normalizeQqId(String(attempt.sceneKey || '').split(':')[2] || '');
    const ov = (id && p.targets?.overrides?.[id]) || {};
    return mergeTargetConfig(p, ov);
  }

  function summarizeResult(res, tNow) {
    const brief = { at: tNow };
    if (res && typeof res === 'object') {
      brief.ok = res.ok === true;
      brief.fired = res.fired === true;
      if (res.dryRun === true) brief.dryRun = true;
      if (res.reason !== undefined) brief.reason = String(res.reason).slice(0, 60);
      if (res.outcome !== undefined) brief.outcome = String(res.outcome).slice(0, 40);
      if (res.code !== undefined) brief.code = String(res.code).slice(0, 80);
      if (res.attemptId !== undefined) brief.attemptId = String(res.attemptId).slice(0, 80);
      if (res.targetId !== undefined) brief.targetId = String(res.targetId).slice(0, 40);
      if (res.sceneKey !== undefined) brief.sceneKey = String(res.sceneKey).slice(0, 80);
      if (res.error !== undefined) brief.error = String(res.error).slice(0, 180);
    }
    try {
      if (JSON.stringify(brief).length <= 500) return brief;
      const compact = {
        at: tNow,
        ok: brief.ok === true,
        fired: brief.fired === true,
        ...(brief.reason ? { reason: String(brief.reason).slice(0, 40) } : {}),
        ...(brief.outcome ? { outcome: String(brief.outcome).slice(0, 30) } : {}),
        ...(brief.code ? { code: String(brief.code).slice(0, 60) } : {}),
      };
      const text = JSON.stringify(compact);
      return text.length <= 500 ? compact : text.slice(0, 500);
    } catch {
      return { at: tNow, ok: false, fired: false, reason: 'summary_error' };
    }
  }

  function preview({ now: nowOpt } = {}) {
    const tNow = resolveNow(nowOpt);
    const { p, qcfg } = readConfig();
    const resolved = resolveTargets(qcfg, p);
    const warnings = [];
    const targets = resolved.map((target) => {
      const view = {
        id: target.id,
        sceneKey: target.sceneKey,
        isOwner: target.isOwner,
        allowed: target.allowed,
        ...(target.reason ? { reason: target.reason } : {}),
        config: target.config,
        items: [],
      };
      if (!p.enabled || !target.allowed) return view;

      const bucket = state.targets[target.sceneKey] || null;
      const localWarnings = [];
      const purposeful = collectPurposefulCandidates({
        tNow, sceneKey: target.sceneKey, effective: target.config, warnings: localWarnings,
      });
      let durable = new Set();
      if (purposeful.length) durable = readDurableSet(target.sceneKey, localWarnings);
      warnings.push(...localWarnings);

      view.items = purposeful.map((c) => {
        const blockedReason = purposefulBlockReason(c, {
          tNow, target, bucket, effective: target.config, durable, force: false,
        });
        return { ...c, eligible: blockedReason === null, blockedReason };
      });
      if (!view.items.some((i) => i.eligible) && target.config.sources?.impulse === true) {
        view.items.push({
          ...makeImpulseCandidate(target),
          eligible: false,
          blockedReason: 'impulse_roll_at_tick',
          requiresDice: true,
        });
      }
      return view;
    });
    return {
      ok: true,
      enabled: p.enabled === true,
      dryRun: p.dryRun === true,
      targets,
      config: p,
      warnings,
    };
  }

  async function runOnce({
    tNow: tNowOpt, now: nowOpt, force = false, targetId = '', sceneKey = '',
    candidateKey = '', dryRunPreview = false,
  } = {}) {
    if (ticking) return { ok: true, fired: false, reason: 'busy' };
    ticking = true;
    const tNow = resolveNow(tNowOpt !== undefined ? tNowOpt : nowOpt);
    const forceFlag = force === true;
    const previewFlag = dryRunPreview === true;
    const wantedKey = candidateKey === undefined || candidateKey === null ? '' : String(candidateKey).trim();
    const targetIdStr = targetId === undefined || targetId === null ? '' : String(targetId).trim();
    const sceneKeyStr = sceneKey === undefined || sceneKey === null ? '' : String(sceneKey).trim();
    const selector = sceneKeyStr || targetIdStr;
    let fired = false;
    let firedAttempt = null;
    const done = (res) => {
      lastTickResult = summarizeResult(res, tNow);
      return res;
    };
    try {
      lastTickAt = clock();
      const { p, qcfg } = readConfig();
      const effectiveDryRun = previewFlag || p.dryRun === true;

      if (expireAttempts(tNow)) save();
      if (!p.enabled) return done({ ok: true, fired: false, reason: 'disabled' });

      let targets = resolveTargets(qcfg, p);
      if (selector) {
        targets = targets.filter((t) => (
          selector.startsWith('qq:') ? t.sceneKey === selector : (t.id === selector || t.sceneKey === selector)
        ));
        if (!targets.length) return done({ ok: true, fired: false, reason: 'target_not_found' });
      }
      if (!targets.length) return done({ ok: true, fired: false, reason: 'no_targets' });

      const qqUsable = qq && typeof qq === 'object'
        && ['status', 'getPurposeSnapshot', 'wakePurpose'].some((k) => typeof qq[k] === 'function');
      if (!qqUsable) return done({ ok: true, fired: false, reason: 'qq_unavailable' });
      if (qcfg.enabled !== true) return done({ ok: true, fired: false, reason: 'qq_disabled' });

      let statusObj = null;
      try {
        if (typeof qq.status === 'function') statusObj = qq.status() || null;
      } catch (e) {
        log('warn', `读取 QQ 状态失败：${errMessage(e)}`);
      }
      if (statusObj?.enabled === false) return done({ ok: true, fired: false, reason: 'qq_disabled' });
      if (!effectiveDryRun && (statusObj?.started !== true || statusObj?.connected !== true)) {
        return done({ ok: true, fired: false, reason: 'qq_not_connected' });
      }
      if ((!effectiveDryRun && typeof qq.wakePurpose !== 'function')
        || typeof qq.getPurposeSnapshot !== 'function') {
        return done({ ok: true, fired: false, reason: 'qq_unavailable' });
      }

      if (rolloverGlobal(tNow, p)) save();
      if (hasAnyInFlight(tNow)) return done({ ok: true, fired: false, reason: 'attempt_in_flight' });

      const reasons = {};
      for (const target of targets) {
        const eff = target.config;
        if (!target.allowed) {
          reasons[target.sceneKey] = target.reason || 'not_allowed';
          continue;
        }
        if (eff.enabled === false) {
          reasons[target.sceneKey] = 'disabled';
          continue;
        }

        const ensured = ensureBucketForTarget(target);
        const bucket = ensured.bucket;
        let dirty = ensured.created;
        if (rolloverBucket(bucket, tNow, eff)) dirty = true;

        let snap = null;
        let snapshotError = '';
        try {
          snap = qq.getPurposeSnapshot(target.sceneKey) || null;
        } catch (e) {
          snapshotError = errMessage(e);
          log('warn', `读取 ${target.sceneKey} 目的快照失败：${snapshotError}`);
        }
        if (snap && snap.exists === true) {
          const inboundAt = Number(snap.lastInboundAt) || 0;
          if (inboundAt > (Number(bucket.lastInboundSeenAt) || 0)) {
            bucket.lastInboundSeenAt = inboundAt;
            bucket.unansweredStreak = 0;
            if (bucket.pauseReason === 'unanswered') {
              bucket.pausedUntil = 0;
              bucket.pauseReason = '';
            }
            dirty = true;
          }
        }
        if (bucket.pausedUntil > 0 && tNow >= bucket.pausedUntil) {
          bucket.pausedUntil = 0;
          bucket.pauseReason = '';
          dirty = true;
        }
        if (dirty) save();

        // 硬闸门（force 不越）
        if (eff.dailyMax <= 0 || bucket.daily.contacts >= eff.dailyMax) {
          reasons[target.sceneKey] = 'daily_cap';
          continue;
        }
        if (eff.dailyMessageMax <= 0 || bucket.daily.messages >= eff.dailyMessageMax) {
          reasons[target.sceneKey] = 'message_cap';
          continue;
        }
        if (eff.maxAttemptsPerDay <= 0 || bucket.daily.attempts >= eff.maxAttemptsPerDay) {
          reasons[target.sceneKey] = 'attempt_cap';
          continue;
        }
        if (p.globalDailyMax > 0 && state.global.contacts >= p.globalDailyMax) {
          reasons[target.sceneKey] = 'global_daily_cap';
          continue;
        }
        if (p.globalMaxAttemptsPerDay > 0 && state.global.attempts >= p.globalMaxAttemptsPerDay) {
          reasons[target.sceneKey] = 'global_attempt_cap';
          continue;
        }

        // 快照硬闸门
        if (!snap || snap.exists !== true) {
          reasons[target.sceneKey] = snapshotError ? 'snapshot_failed' : 'no_conversation';
          continue;
        }
        if ((Number(snap.unreadCount) || 0) > 0) {
          reasons[target.sceneKey] = 'unread_pending';
          continue;
        }
        if (snap.pendingWake === true) {
          reasons[target.sceneKey] = 'wake_pending';
          continue;
        }
        if (snap.turnActive === true) {
          reasons[target.sceneKey] = 'turn_active';
          continue;
        }
        if (snap.intentActive === true) {
          reasons[target.sceneKey] = 'intent_active';
          continue;
        }

        // 软闸门（force 可越）
        if (!forceFlag && bucket.pausedUntil > tNow) {
          reasons[target.sceneKey] = 'paused';
          continue;
        }
        if (!forceFlag && isInQuietHours(tNow, eff.quietHours, eff.timeZone)) {
          reasons[target.sceneKey] = 'quiet_hours';
          continue;
        }
        if (!forceFlag && bucket.lastAttemptAt > 0
          && tNow - bucket.lastAttemptAt < eff.minIntervalMinutes * 60000) {
          reasons[target.sceneKey] = 'min_interval';
          continue;
        }
        if (!forceFlag) {
          const lastActivity = Math.max(Number(snap.lastInboundAt) || 0, Number(snap.lastSelfAt) || 0);
          if (lastActivity > 0 && tNow - lastActivity < eff.minSilenceMinutes * 60000) {
            reasons[target.sceneKey] = 'recent_activity';
            continue;
          }
        }

        // purposeful 候选 + 过滤
        const warnings = [];
        const purposeful = collectPurposefulCandidates({
          tNow, sceneKey: target.sceneKey, effective: eff, warnings,
        });
        let durable = new Set();
        if (purposeful.length) durable = readDurableSet(target.sceneKey, warnings);
        for (const w of warnings) log('debug', `目的机制候选[${target.sceneKey}]：${w}`);

        const eligible = [];
        for (const c of purposeful) {
          if (!purposefulBlockReason(c, {
            tNow, target, bucket, effective: eff, durable, force: forceFlag,
          })) eligible.push(c);
        }

        const impulseKey = `impulse:${target.sceneKey}`;
        let chosen = null;
        if (wantedKey) {
          const matched = eligible.find((c) => c.key === wantedKey);
          if (matched) chosen = matched;
          else if (!(eff.sources?.impulse === true && wantedKey === impulseKey)) {
            reasons[target.sceneKey] = 'no_candidates';
            continue;
          }
        } else if (eligible.length) {
          chosen = eligible[0];
        }

        if (!chosen) {
          if (eff.sources?.impulse === true && (!wantedKey || wantedKey === impulseKey)) {
            if (forceFlag) {
              chosen = makeImpulseCandidate(target);
            } else {
              const rolled = rollImpulse(target, snap, eff, tNow);
              if (rolled.hit) chosen = makeImpulseCandidate(target);
              else {
                reasons[target.sceneKey] = 'dice_miss';
                continue;
              }
            }
          } else {
            reasons[target.sceneKey] = 'no_candidates';
            continue;
          }
        }

        const priorReasons = Object.keys(reasons).length ? { ...reasons } : null;
        const remainingMessages = Math.max(0, eff.dailyMessageMax - bucket.daily.messages);
        const roundCap = Math.max(1, Math.min(eff.maxMessages, remainingMessages));
        const attemptId = `pur_${tNow}_${crypto.randomUUID().slice(0, 8)}`;
        const selected = publicCandidate(chosen);
        const baseOutcome = {
          targetId: target.id,
          sceneKey: target.sceneKey,
          isOwner: target.isOwner === true,
          ...(priorReasons ? { priorReasons } : {}),
        };

        if (effectiveDryRun) {
          const attempt = {
            id: attemptId,
            at: tNow,
            targetId: target.id,
            sceneKey: target.sceneKey,
            isOwner: target.isOwner === true,
            source: chosen.source,
            candidate: selected,
            status: 'dry_run',
            outcome: 'dry_run',
            code: 'dry_run_would_wake',
            expiresAt: 0,
            sentCount: 0,
            messageIds: [],
            finalizedAt: tNow,
          };
          fired = true;
          pushAttempt(attempt);
          bucket.daily.attempts += 1;
          bucket.lastAttemptAt = tNow;
          state.global.attempts += 1;
          save();
          log('info', `目的机制[演练]：本应唤醒 ${target.sceneKey}（${chosen.key}，未真正唤醒/发送）`);
          return done({
            ok: true, fired: true, dryRun: true, outcome: 'dry_run', reason: 'dry_run',
            candidate: publicCandidate(chosen), attemptId, code: 'dry_run_would_wake',
            ...baseOutcome,
          });
        }

        const attempt = {
          id: attemptId,
          at: tNow,
          targetId: target.id,
          sceneKey: target.sceneKey,
          isOwner: target.isOwner === true,
          source: chosen.source,
          candidate: selected,
          status: 'waking',
          expiresAt: tNow + eff.attemptTimeoutMinutes * 60000,
          sentCount: 0,
          messageIds: [],
        };
        fired = true;
        firedAttempt = attempt;
        pushAttempt(attempt);
        bucket.daily.attempts += 1;
        bucket.lastAttemptAt = tNow;
        state.global.attempts += 1;
        save();

        let res = null;
        try {
          res = await qq.wakePurpose(target.sceneKey, {
            attemptId,
            candidate: publicCandidate(chosen),
            maxMessages: roundCap,
            now: tNow,
          });
        } catch (e) {
          const error = truncateError(errMessage(e));
          attempt.status = 'failed';
          attempt.outcome = 'failed';
          attempt.code = 'wake_error';
          attempt.error = error;
          attempt.expiresAt = 0;
          attempt.finalizedAt = tNow;
          save();
          log('warn', `目的机制唤醒异常：${error}`);
          return done({
            ok: false, fired: true, outcome: 'failed', code: 'wake_error', error,
            attemptId, candidate: publicCandidate(chosen), ...baseOutcome,
          });
        }

        if (res && res.woken === true) {
          attempt.status = 'woken';
          attempt.outcome = 'woken';
          save();
          log('info', `目的机制已唤醒 ${target.sceneKey}（attempt=${attemptId}，候选=${chosen.key}）`);
          const out = {
            ok: true, fired: true, outcome: 'woken', attemptId,
            candidate: publicCandidate(chosen), ...baseOutcome,
          };
          if (res.sessionId !== undefined && res.sessionId !== null && res.sessionId !== '') {
            out.sessionId = res.sessionId;
          }
          return done(out);
        }

        let outcome = 'failed';
        let code = 'wake_failed';
        let error = '';
        if (res && res.blocked === true) {
          outcome = 'blocked';
          code = String(res.code || 'blocked');
          error = String(res.error || '');
        } else if (res && (res.skipped === true || res.ok === true)) {
          outcome = 'skipped';
          code = String(res.code || 'skipped');
          error = String(res.error || '');
        } else {
          code = String(res?.code || 'wake_failed');
          error = String(res?.error || '');
        }
        if (error) error = truncateError(error);
        attempt.status = outcome;
        attempt.outcome = outcome;
        attempt.code = code;
        if (error) attempt.error = error;
        attempt.expiresAt = 0;
        attempt.finalizedAt = tNow;
        save();
        log(outcome === 'failed' ? 'warn' : 'info',
          `目的机制本次未唤醒（${outcome}/${code}）${error ? `：${error}` : ''}`);
        const out = {
          ok: false, fired: true, outcome, code,
          ...(error ? { error } : {}),
          attemptId, candidate: publicCandidate(chosen), ...baseOutcome,
        };
        if (res && res.sessionId !== undefined && res.sessionId !== null && res.sessionId !== '') {
          out.sessionId = res.sessionId;
        }
        if (outcome === 'blocked') out.blocked = true;
        if (outcome === 'skipped') out.skipped = true;
        return done(out);
      }

      const reason = Object.values(reasons)[0] || 'no_candidates';
      return done({ ok: true, fired: false, reason, reasons: { ...reasons } });
    } catch (e) {
      const error = truncateError(errMessage(e));
      log('warn', `目的机制运行异常：${error}`);
      if (firedAttempt && firedAttempt.status === 'waking') {
        firedAttempt.status = 'failed';
        firedAttempt.outcome = 'failed';
        firedAttempt.code = 'run_error';
        firedAttempt.error = error;
        firedAttempt.expiresAt = 0;
        firedAttempt.finalizedAt = tNow;
        save();
      }
      const out = {
        ok: false, fired,
        ...(fired
          ? { outcome: 'failed', code: 'run_error', error }
          : { reason: 'run_error', code: 'run_error', error }),
      };
      lastTickResult = summarizeResult(out, tNow);
      return out;
    } finally {
      ticking = false;
    }
  }

  function noteSent(evt = {}) {
    try {
      const aid = evt?.attemptId === undefined || evt?.attemptId === null ? '' : String(evt.attemptId);
      let attempt = null;
      for (let i = state.attempts.length - 1; i >= 0; i -= 1) {
        if (state.attempts[i]?.id === aid) { attempt = state.attempts[i]; break; }
      }
      if (!attempt || attempt.status === 'dry_run') return { ok: false, code: 'unknown_attempt' };

      const { p, qcfg } = readConfig();
      const effective = effectiveForAttempt(attempt, p, qcfg);
      const ensured = ensureBucketForAttempt(attempt);
      const bucket = ensured.bucket;

      const countRaw = Math.round(Number(evt.count));
      const count = Math.min(20, Math.max(1, Number.isFinite(countRaw) ? countRaw : 1));
      const msgId = evt.messageId === undefined || evt.messageId === null || String(evt.messageId) === ''
        ? null
        : String(evt.messageId);
      const atRaw = Number(evt.at);
      const at = evt.at !== undefined && evt.at !== null && evt.at !== '' && Number.isFinite(atRaw) && atRaw > 0
        ? atRaw
        : clock();

      if (!Array.isArray(attempt.messageIds)) attempt.messageIds = [];
      if (msgId !== null && attempt.messageIds.includes(msgId)) {
        if (ensured.created) save();
        const isPaused = bucket.pausedUntil > at;
        return {
          ok: true,
          attemptId: attempt.id,
          targetId: attempt.targetId,
          sceneKey: attempt.sceneKey,
          isOwner: attempt.isOwner === true,
          status: attempt.status,
          outcome: attempt.outcome,
          sentCount: Number(attempt.sentCount) || 0,
          first: false,
          daily: { ...bucket.daily },
          global: { ...state.global },
          paused: isPaused,
          pausedUntil: isPaused ? bucket.pausedUntil : 0,
        };
      }

      rolloverGlobal(at, p);
      rolloverBucket(bucket, at, effective);
      attempt.sentCount = (Number(attempt.sentCount) || 0) + count;
      if (msgId !== null) {
        if (!attempt.messageIds.includes(msgId)) attempt.messageIds.push(msgId);
        if (attempt.messageIds.length > 50) {
          attempt.messageIds.splice(0, attempt.messageIds.length - 50);
        }
      }
      bucket.daily.messages += count;
      const first = !attempt.firstSentAt;

      if (first) {
        attempt.firstSentAt = at;
        const status = (evt.ambiguous || evt.outcome === 'unknown') ? 'unknown' : 'sent';
        attempt.status = status;
        attempt.outcome = status;
        attempt.expiresAt = 0;
        attempt.finalizedAt = at;
        bucket.daily.contacts += 1;
        state.global.contacts += 1;
        bucket.lastSentAt = at;
        bucket.lastCountedAttemptId = attempt.id;

        const c = attempt.candidate || {};
        if (c.key) {
          if (!isPlainObject(bucket.handled)) bucket.handled = {};
          bucket.handled[c.key] = { at, attemptId: attempt.id, outcome: status };
          pruneHandledBucket(bucket);
        }

        bucket.unansweredStreak = (Number(bucket.unansweredStreak) || 0) + 1;
        if (bucket.unansweredStreak >= effective.unansweredPauseAfter) {
          bucket.pausedUntil = at + effective.pauseHours * 3600000;
          bucket.pauseReason = 'unanswered';
          bucket.unansweredStreak = 0;
        }

        if (c.source === 'reminder') {
          const fn = memory?.reminders?.markPurposeGreetDelivered;
          if (typeof fn === 'function') {
            attempt.sideEffects = isPlainObject(attempt.sideEffects) ? attempt.sideEffects : {};
            try {
              const res = fn({
                reminderId: c.sourceId,
                occurrenceKey: c.occurrenceKey,
                dueAt: c.dueAt,
                sceneKey: evt.sceneKey || attempt.sceneKey,
                now: at,
                outcome: status === 'unknown' ? 'unknown' : 'greeted',
              });
              if (res && res.ok === false) {
                attempt.sideEffects.reminder = 'failed';
                log('warn', `标记提醒目的问候失败：${res.error || res.code || 'unknown'}`);
              } else {
                attempt.sideEffects.reminder = 'ok';
              }
            } catch (e) {
              attempt.sideEffects.reminder = 'failed';
              log('warn', `标记提醒目的问候异常：${errMessage(e)}`);
            }
          }
        } else if (c.source === 'gap') {
          const fn = memory?.gaps?.markAsked;
          if (typeof fn === 'function') {
            attempt.sideEffects = isPlainObject(attempt.sideEffects) ? attempt.sideEffects : {};
            try {
              const res = fn(c.sourceId, at);
              if (res && res.ok === false) {
                attempt.sideEffects.gap = 'failed';
                log('warn', `标记旧问题已问失败：${res.error || res.code || 'unknown'}`);
              } else {
                attempt.sideEffects.gap = 'ok';
              }
            } catch (e) {
              attempt.sideEffects.gap = 'failed';
              log('warn', `标记旧问题已问异常：${errMessage(e)}`);
            }
          }
        }
      }

      save();
      const isPaused = bucket.pausedUntil > at;
      return {
        ok: true,
        attemptId: attempt.id,
        targetId: attempt.targetId,
        sceneKey: attempt.sceneKey,
        isOwner: attempt.isOwner === true,
        status: attempt.status,
        outcome: attempt.outcome,
        sentCount: attempt.sentCount,
        first,
        daily: { ...bucket.daily },
        global: { ...state.global },
        paused: isPaused,
        pausedUntil: isPaused ? bucket.pausedUntil : 0,
      };
    } catch (e) {
      log('warn', `记录目的机制发送回执失败：${errMessage(e)}`);
      return { ok: false, code: 'note_failed', error: errMessage(e) };
    }
  }

  async function tick({ now: nowOpt } = {}) {
    return runOnce({ tNow: resolveNow(nowOpt), force: false });
  }

  async function triggerNow({
    now: nowOpt, force = false, targetId = '', sceneKey = '',
    candidateKey = '', dryRunPreview = false,
  } = {}) {
    return runOnce({
      tNow: resolveNow(nowOpt),
      force: force === true,
      targetId,
      sceneKey,
      candidateKey,
      dryRunPreview: dryRunPreview === true,
    });
  }

  function start() {
    if (timer) return false;
    const { p } = readConfig();
    if (!p.enabled) {
      log('info', '目的机制未启用（purpose.enabled=false），不启动调度器');
      return false;
    }
    const ms = Math.max(1000, Math.round(p.tickSeconds * 1000));
    try {
      timer = setIntervalFn(() => {
        void tick().catch((e) => log('warn', `目的机制 tick 未捕获异常：${errMessage(e)}`));
      }, ms);
      timer?.unref?.();
    } catch (e) {
      timer = null;
      log('warn', `启动目的机制调度器失败：${errMessage(e)}`);
      return false;
    }
    log('info', `目的机制调度已启动：每 ${ms / 1000}s 检查一次（dryRun=${p.dryRun}）`);
    return true;
  }

  function stop() {
    if (!timer) return false;
    try { clearIntervalFn(timer); } catch {}
    timer = null;
    log('info', '目的机制调度已停止');
    return true;
  }

  function status() {
    const { p, qcfg } = readConfig();
    const resolved = resolveTargets(qcfg, p);
    const targets = resolved.map((target) => {
      const b = state.targets[target.sceneKey];
      return {
        id: target.id,
        sceneKey: target.sceneKey,
        isOwner: target.isOwner,
        daily: b?.daily ? { ...b.daily } : { day: '', contacts: 0, messages: 0, attempts: 0 },
        lastAttemptAt: numOrZero(b?.lastAttemptAt),
        lastSentAt: numOrZero(b?.lastSentAt),
        unansweredStreak: nonNegInt(b?.unansweredStreak),
        pausedUntil: numOrZero(b?.pausedUntil),
        pauseReason: typeof b?.pauseReason === 'string' ? b.pauseReason : '',
      };
    });
    return {
      ok: true,
      enabled: p.enabled === true,
      dryRun: p.dryRun === true,
      started: Boolean(timer),
      tickSeconds: p.tickSeconds,
      config: p,
      statePath,
      lastTickAt,
      lastTickResult: lastTickResult === null ? null : cloneJson(lastTickResult),
      global: { ...state.global },
      targets,
      inFlight: currentInFlight(),
      recentAttempts: cloneJson(state.attempts.slice(-10)),
      attemptCount: state.attempts.length,
    };
  }

  return {
    statePath,
    start,
    stop,
    tick,
    triggerNow,
    runOnce,
    preview,
    noteSent,
    status,
  };
}
