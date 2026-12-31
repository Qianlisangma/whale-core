// 鲸小汐核心 · 统一主动联系引擎默认配置与归一化（纯 JS，方便离线测试）。

export const PURPOSE_DEFAULTS = Object.freeze({
  enabled: false,
  dryRun: true,
  tickSeconds: 60,
  timeZone: 'Asia/Shanghai',
  quietHours: Object.freeze({ start: '23:30', end: '08:30' }),
  minSilenceMinutes: 30,
  minIntervalMinutes: 60,
  dailyMax: 2,
  dailyMessageMax: 4,
  maxAttemptsPerDay: 4,
  globalDailyMax: 8,
  globalMaxAttemptsPerDay: 24,
  maxMessages: 2,
  attemptTimeoutMinutes: 20,
  noSendRetryMinutes: 360,
  unansweredPauseAfter: 2,
  pauseHours: 8,
  sources: Object.freeze({ reminders: true, gaps: true, threads: true, impulse: true }),
  impulse: Object.freeze({ basePerDay: 0.8 }),
  targets: Object.freeze({
    includeOwner: true,
    includeAllowedPrivate: false,
    extraPrivate: Object.freeze([]),
    deny: Object.freeze([]),
    overrides: Object.freeze({}),
  }),
});

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const SOURCE_KEYS = ['reminders', 'gaps', 'threads', 'impulse'];
const OVERRIDE_NUMERIC = [
  ['dailyMax', 0, 50, true],
  ['dailyMessageMax', 0, 50, true],
  ['maxAttemptsPerDay', 0, 50, true],
  ['maxMessages', 1, 10, true],
  ['minSilenceMinutes', 0, 1440, false],
  ['minIntervalMinutes', 0, 1440, false],
  ['noSendRetryMinutes', 1, 10080, false],
];

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function finiteNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function clampNumber(v, min, max, fallback) {
  const n = finiteNumber(v);
  if (n === null) return fallback;
  return Math.min(max, Math.max(min, n));
}

function clampInteger(v, min, max, fallback) {
  const n = finiteNumber(v);
  if (n === null) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function optionalClamp(v, min, max, integer) {
  const n = finiteNumber(v);
  if (n === null) return null;
  const rounded = integer ? Math.round(n) : n;
  return Math.min(max, Math.max(min, rounded));
}

function normalizeBoolean(v, fallback) {
  if (v === undefined) return fallback;
  return v === true;
}

function validHHMM(v) {
  const s = String(v ?? '').trim();
  return HHMM_RE.test(s) ? s : null;
}

function normalizeHHMM(v, fallback) {
  return validHHMM(v) || fallback;
}

/** 字符串/数字规整为数字 QQ 号；非法返回空串。 */
export function normalizeQqId(v) {
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v < 0 || !Number.isInteger(v)) return '';
    return String(v);
  }
  if (typeof v === 'bigint') return v >= 0n ? String(v) : '';
  if (typeof v !== 'string') return '';
  const s = v.trim();
  return /^\d+$/.test(s) ? s : '';
}

function normalizeQqList(raw) {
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

function normalizeSources(raw, fallback = {}) {
  const r = isPlainObject(raw) ? raw : {};
  const out = {};
  for (const key of SOURCE_KEYS) {
    out[key] = normalizeBoolean(r[key], fallback[key] === true);
  }
  return out;
}

function normalizeOverrideSources(raw) {
  if (!isPlainObject(raw)) return null;
  const out = {};
  for (const key of SOURCE_KEYS) {
    if (typeof raw[key] === 'boolean') out[key] = raw[key];
  }
  return Object.keys(out).length ? out : null;
}

function normalizeOverride(raw, base) {
  if (!isPlainObject(raw)) return null;
  const out = {};
  if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled;

  for (const [key, min, max, integer] of OVERRIDE_NUMERIC) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
    const n = optionalClamp(raw[key], min, max, integer);
    if (n !== null) out[key] = n;
  }

  if (isPlainObject(raw.quietHours)) {
    const start = validHHMM(raw.quietHours.start);
    const end = validHHMM(raw.quietHours.end);
    if (start || end) {
      out.quietHours = {
        start: start || base.quietHours.start,
        end: end || base.quietHours.end,
      };
    }
  }

  const sources = normalizeOverrideSources(raw.sources);
  if (sources) out.sources = sources;

  if (isPlainObject(raw.impulse)) {
    const n = optionalClamp(raw.impulse.basePerDay, 0, 10, false);
    if (n !== null) out.impulse = { basePerDay: n };
  }
  return Object.keys(out).length ? out : null;
}

/** 归一化 purpose 配置段（非法/缺失值回落到安全默认）。 */
export function normalizePurposeConfig(raw = {}) {
  const r = isPlainObject(raw) ? raw : {};
  const qh = isPlainObject(r.quietHours) ? r.quietHours : {};
  const src = isPlainObject(r.sources) ? r.sources : {};
  const impulseRaw = isPlainObject(r.impulse) ? r.impulse : {};
  const targetsRaw = isPlainObject(r.targets) ? r.targets : {};

  const base = {
    enabled: r.enabled === true,
    dryRun: normalizeBoolean(r.dryRun, PURPOSE_DEFAULTS.dryRun),
    tickSeconds: clampNumber(r.tickSeconds, 10, 3600, PURPOSE_DEFAULTS.tickSeconds),
    timeZone: typeof r.timeZone === 'string' && r.timeZone.trim()
      ? r.timeZone.trim()
      : PURPOSE_DEFAULTS.timeZone,
    quietHours: {
      start: normalizeHHMM(qh.start, PURPOSE_DEFAULTS.quietHours.start),
      end: normalizeHHMM(qh.end, PURPOSE_DEFAULTS.quietHours.end),
    },
    minSilenceMinutes: clampNumber(r.minSilenceMinutes, 0, 1440, PURPOSE_DEFAULTS.minSilenceMinutes),
    minIntervalMinutes: clampNumber(r.minIntervalMinutes, 0, 1440, PURPOSE_DEFAULTS.minIntervalMinutes),
    dailyMax: clampInteger(r.dailyMax, 0, 50, PURPOSE_DEFAULTS.dailyMax),
    dailyMessageMax: clampInteger(r.dailyMessageMax, 0, 50, PURPOSE_DEFAULTS.dailyMessageMax),
    maxAttemptsPerDay: clampInteger(r.maxAttemptsPerDay, 0, 50, PURPOSE_DEFAULTS.maxAttemptsPerDay),
    globalDailyMax: clampInteger(r.globalDailyMax, 0, 500, PURPOSE_DEFAULTS.globalDailyMax),
    globalMaxAttemptsPerDay: clampInteger(
      r.globalMaxAttemptsPerDay, 0, 500, PURPOSE_DEFAULTS.globalMaxAttemptsPerDay,
    ),
    maxMessages: clampInteger(r.maxMessages, 1, 10, PURPOSE_DEFAULTS.maxMessages),
    attemptTimeoutMinutes: clampNumber(
      r.attemptTimeoutMinutes, 1, 30, PURPOSE_DEFAULTS.attemptTimeoutMinutes,
    ),
    noSendRetryMinutes: clampNumber(
      r.noSendRetryMinutes, 1, 10080, PURPOSE_DEFAULTS.noSendRetryMinutes,
    ),
    unansweredPauseAfter: clampInteger(
      r.unansweredPauseAfter, 1, 20, PURPOSE_DEFAULTS.unansweredPauseAfter,
    ),
    pauseHours: clampNumber(r.pauseHours, 0.5, 72, PURPOSE_DEFAULTS.pauseHours),
    sources: normalizeSources(src, PURPOSE_DEFAULTS.sources),
    impulse: {
      basePerDay: clampNumber(
        impulseRaw.basePerDay, 0, 10, PURPOSE_DEFAULTS.impulse.basePerDay,
      ),
    },
  };

  const overrides = {};
  if (isPlainObject(targetsRaw.overrides)) {
    for (const [rawKey, rawOv] of Object.entries(targetsRaw.overrides)) {
      const key = normalizeQqId(rawKey);
      if (!key || !isPlainObject(rawOv)) continue;
      const ov = normalizeOverride(rawOv, base);
      if (ov) overrides[key] = ov;
    }
  }

  return {
    ...base,
    targets: {
      includeOwner: normalizeBoolean(targetsRaw.includeOwner, true),
      includeAllowedPrivate: normalizeBoolean(targetsRaw.includeAllowedPrivate, false),
      extraPrivate: normalizeQqList(targetsRaw.extraPrivate),
      deny: normalizeQqList(targetsRaw.deny),
      overrides,
    },
  };
}
