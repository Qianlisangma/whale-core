// 意见箱服务：提交校验、脱敏、指纹去重、每日限频、第 3 档 QQ 私聊通知（调用注入的 notifier）、
// 设置页管理 API、短期记忆/行动账本写入与幂等重试。零第三方依赖。
import { newId, hashText, truncateText, formatDateTime, dayString, isPlainObject } from '../util.js';
import { resolveOpinionConfig } from './defaults.js';
import {
  ensureOpinionSchema, OPINION_STATUSES, OPEN_STATUSES, CLOSED_STATUSES,
  NOTIFY_STATUSES, OPINION_CATEGORIES, OPINION_SOURCES,
} from './schema.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const OWNER_REPLY_MAX = 2000;

export class OpinionError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'OpinionError';
    this.code = code;
  }
}

export const TIER_LABELS = Object.freeze({
  1: '第 1 档 · 小意见',
  2: '第 2 档 · 小 bug',
  3: '第 3 档 · 严重 bug',
});

export const STATUS_LABELS = Object.freeze({
  new: '已提交',
  read: '主人已读',
  accepted: '主人已采纳',
  resolved: '已解决',
  declined: '主人未采纳',
  archived: '已归档',
});

const CATEGORY_DEFAULT = Object.freeze({ 1: 'suggestion', 2: 'bug_minor', 3: 'bug_critical' });
const SOURCE_ACTOR = Object.freeze({ agent: 'agent', agent_reflection: 'agent', monitor: 'monitor', owner: 'owner' });
const SOURCE_CAUSE = Object.freeze({ agent: 'wake', agent_reflection: 'opinion_reflect', monitor: 'event', owner: 'event' });
const STATUS_EPISODE_STATUSES = new Set(['read', 'accepted', 'resolved', 'declined']);
const API_NOTIFY_STATUS = Object.freeze({
  none: 'none', pending: 'queued', sent: 'sent', failed: 'failed', rate_limited: 'rate_limited',
});

// ── 脱敏 ────────────────────────────────────────────────────────────────
const SECRET_TEST_PATTERNS = [
  /(?:^|[^A-Za-z0-9])sk-[A-Za-z0-9_-]{4,}/i,
  /\b(?:ghp|gho|ghu|ghs|ghr|xox[baprs])[-_][A-Za-z0-9_-]{6,}\b/i,
  /\bAKIA[0-9A-Z]{12,}\b/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/i,
  /\b(?:api[_-]?key|access[_-]?key|secret[_-]?key|token|password|passwd|pwd|secret)\s*[:=：]\s*['"]?[^\s'"，。;；]{3,}/i,
  /(?:密码|口令|令牌|密钥|私钥)\s*[:=：]\s*\S{3,}/,
];

/** 是否包含令牌/密码/密钥形态的文本（提交时拒绝，提示删掉再提）。 */
export function containsSensitive(text) {
  const s = String(text ?? '');
  return SECRET_TEST_PATTERNS.some((re) => re.test(s));
}

/**
 * 文本脱敏：去掉密钥/令牌、路径中的用户名、手机号、长串数字。
 * @param {string} text
 * @param {{ placeholder?: string, maskSecrets?: boolean, maskPhones?: boolean, maskLongDigits?: boolean, maskPaths?: boolean }} [options]
 */
export function redactText(text, options = {}) {
  let s = String(text ?? '');
  const ph = options.placeholder ?? '[已脱敏]';
  if (options.maskSecrets !== false) {
    s = s.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, () => ph);
    s = s.replace(/(^|[^A-Za-z0-9])sk-[A-Za-z0-9_-]{4,}/gi, (_m, p1) => `${p1}${ph}`);
    s = s.replace(/\b(?:ghp|gho|ghu|ghs|ghr|xox[baprs])[-_][A-Za-z0-9_-]{6,}\b/gi, () => ph);
    s = s.replace(/\bAKIA[0-9A-Z]{12,}\b/g, () => ph);
    s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, () => `Bearer ${ph}`);
    s = s.replace(/(\b(?:api[_-]?key|access[_-]?key|secret[_-]?key|token|password|passwd|pwd|secret)\s*[:=：]\s*)['"]?[^\s'"，。;；]+/gi, (_m, p1) => `${p1}${ph}`);
    s = s.replace(/((?:密码|口令|令牌|密钥|私钥)\s*[:=：]\s*)\S+/g, (_m, p1) => `${p1}${ph}`);
  }
  if (options.maskPaths !== false) {
    s = s.replace(/([A-Za-z]:[\\/]+Users[\\/]+)[^\\/\s"'<>|]+/gi, (_m, p1) => `${p1}***`);
    s = s.replace(/([A-Za-z]:[\\/]+Documents and Settings[\\/]+)[^\\/\s"'<>|]+/gi, (_m, p1) => `${p1}***`);
    s = s.replace(/(\/Users\/|\/home\/)[^/\s"'<>|]+/g, (_m, p1) => `${p1}***`);
  }
  if (options.maskPhones !== false) {
    s = s.replace(/(?<!\d)(?:\+?86[- ]?)?1[3-9]\d{9}(?!\d)/g, () => ph);
  }
  if (options.maskLongDigits !== false) {
    s = s.replace(/(?<!\d)\d{11,}(?!\d)/g, () => ph);
  }
  return s;
}

/** 指纹归一化：全角转半角、小写、去掉空白与标点符号。 */
export function normalizeFingerprintText(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

/** 自动指纹：hash(tier + category + normalize(title) + normalize(content))。 */
export function computeFingerprint({ tier, category, title, content }) {
  const raw = `t${Number(tier)}|c${category}|${normalizeFingerprintText(title)}|${normalizeFingerprintText(content)}`;
  return hashText(raw, 32);
}

// ── 时间工具 ────────────────────────────────────────────────────────────
function makeClock(now) {
  if (typeof now === 'function') {
    return () => {
      const v = Number(now());
      return Number.isFinite(v) ? v : Date.now();
    };
  }
  if (now instanceof Date) return () => now.getTime();
  if (typeof now === 'number' && Number.isFinite(now)) return () => now;
  return () => Date.now();
}

function resolveTs(nowFn, override) {
  if (override === undefined || override === null) return nowFn();
  if (typeof override === 'function') return Number(override());
  if (override instanceof Date) return override.getTime();
  const n = Number(override);
  return Number.isFinite(n) ? n : nowFn();
}

function errorMessage(err) {
  if (err === undefined || err === null) return '未知错误';
  if (err instanceof Error) return err.message || err.name || 'Error';
  if (typeof err === 'string') return err;
  try { return JSON.stringify(err); } catch { return String(err); }
}

function tzDateParts(ms, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
  const parts = fmt.formatToParts(new Date(ms));
  const get = (type) => parts.find((p) => p.type === type)?.value ?? '0';
  let hour = Number(get('hour'));
  if (hour === 24) hour = 0;
  return {
    year: Number(get('year')), month: Number(get('month')), day: Number(get('day')),
    hour, minute: Number(get('minute')), second: Number(get('second')),
  };
}

/** 指定时区的“今天”起止毫秒（[start, end)）。 */
function localDayBounds(ms, timeZone) {
  try {
    const p = tzDateParts(ms, timeZone);
    const offset = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
    const start = Date.UTC(p.year, p.month - 1, p.day) - offset;
    const probe = start + 26 * HOUR;
    const np = tzDateParts(probe, timeZone);
    const nextOffset = Date.UTC(np.year, np.month - 1, np.day, np.hour, np.minute, np.second) - Math.floor(probe / 1000) * 1000;
    const end = Date.UTC(np.year, np.month - 1, np.day) - nextOffset;
    return { start, end: end > start ? end : start + 24 * HOUR };
  } catch {
    const d = new Date(ms);
    const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    return { start, end: start + 24 * HOUR };
  }
}

function parseDetail(text) {
  if (!text) return {};
  try { const v = JSON.parse(text); return isPlainObject(v) ? v : { value: v }; } catch { return {}; }
}

// ── 服务工厂 ────────────────────────────────────────────────────────────
/**
 * @param {object} options
 * @param {import('node:sqlite').DatabaseSync} options.db
 * @param {object} [options.config] 完整插件 config（读取 config.opinionBox）或意见箱配置片段
 * @param {object} [options.logger]
 * @param {() => number} [options.now]
 * @param {{ notify?: Function } | Function | null} [options.notifier]
 * @param {object | null} [options.memoryWriter]
 * @param {object | null} [options.selfActionWriter]
 * @param {Function} [options.onReflectRequested]
 */
export function createOpinionService(options = {}) {
  const { db, logger, onReflectRequested } = options;
  if (!db) throw new Error('createOpinionService 需要 db 句柄');
  ensureOpinionSchema(db);

  let cfg = resolveOpinionConfig(options.config ?? {});
  const nowFn = makeClock(options.now);
  let notifier = options.notifier ?? null;
  let memoryWriter = options.memoryWriter ?? null;
  let selfActionWriter = options.selfActionWriter ?? null;

  const notifyInFlight = new Set();
  const memoryInFlight = new Set();

  function logFn(level, ...args) {
    const fn = logger && typeof logger[level] === 'function' ? logger[level] : null;
    if (!fn) return;
    try { fn.call(logger, ...args); } catch { /* 日志失败不影响业务 */ }
  }

  function getRow(id) {
    return db.prepare('SELECT * FROM opinions WHERE id = ?').get(String(id)) ?? null;
  }

  function redactionOptions(kind = 'store') {
    const r = cfg.redaction;
    if (!r.enabled) return { placeholder: r.placeholder, maskSecrets: false, maskPhones: false, maskLongDigits: false, maskPaths: false };
    if (kind === 'memory' && !r.maskMemory) return { placeholder: r.placeholder, maskSecrets: false, maskPhones: false, maskLongDigits: false, maskPaths: false };
    if (kind === 'notification' && !r.maskNotification) return { placeholder: r.placeholder, maskSecrets: false, maskPhones: false, maskLongDigits: false, maskPaths: false };
    return { placeholder: r.placeholder, maskSecrets: r.maskSecrets, maskPhones: r.maskPhones, maskLongDigits: r.maskLongDigits, maskPaths: r.maskPaths };
  }

  function mapRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      tier: row.tier,
      category: row.category,
      title: row.title,
      content: row.content,
      evidence: row.evidence,
      source: row.source,
      fingerprint: row.fingerprint,
      status: row.status,
      occurrences: row.occurrences,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastSeenAt: row.last_seen_at,
      ownerReply: row.owner_reply,
      ownerReplyAt: row.owner_reply_at,
      notifyStatus: row.notify_status,
      notifyAttempts: row.notify_attempts,
      notifiedAt: row.notified_at,
      lastNotifyAt: row.last_notify_at,
      nextNotifyAt: row.next_notify_at,
      lastNotifyError: row.last_notify_error,
      resolvedAt: row.resolved_at,
      reflectionRunId: row.reflection_run_id,
      causeKind: row.cause_kind,
      memoryId: row.memory_id,
      memoryWriteStatus: row.memory_write_status,
      memoryWriteAttempts: row.memory_write_attempts,
      memoryLastError: row.memory_last_error,
      selfActionStatus: row.self_action_status,
      selfActionId: row.self_action_id,
      selfActionAttempts: row.self_action_attempts,
      selfActionLastError: row.self_action_last_error,
    };
  }

  function insertEvent(opinionId, at, actor, event, detail = {}) {
    db.prepare('INSERT INTO opinion_events(id, opinion_id, at, actor, event, detail_json) VALUES (?, ?, ?, ?, ?, ?)')
      .run(newId('oe'), String(opinionId), at, actor, event, JSON.stringify(detail ?? {}));
  }

  function failResult(code, message, extra = {}) {
    const { tier = null, ...rest } = extra;
    return {
      ok: false, id: null, tier, status: null, code, message,
      error: { code, message }, notify: { status: 'none' }, ...rest,
    };
  }

  function apiNotify(row, extra = {}) {
    const internal = row?.notify_status ?? 'none';
    return {
      status: API_NOTIFY_STATUS[internal] || 'none',
      rowStatus: internal,
      attempts: row?.notify_attempts ?? 0,
      retryAt: row?.next_notify_at ?? null,
      error: row?.last_notify_error ?? null,
      ...extra,
    };
  }

  // ── 记忆 / 行动账本 payload ──────────────────────────────────────────
  function buildMemoryTitle(row, ro = redactionOptions('memory')) {
    const prefix = cfg.memory.titlePrefix;
    const room = Math.max(1, cfg.memory.titleMax - prefix.length);
    return `${prefix}${truncateText(redactText(row.title, ro), room)}`;
  }

  function buildMemoryContent(row, ro = redactionOptions('memory')) {
    const tierLabel = TIER_LABELS[row.tier] || `第 ${row.tier} 档`;
    const statusLabel = STATUS_LABELS[row.status] || row.status;
    const title = redactText(row.title, ro);
    const content = redactText(row.content, ro).replace(/\s+/g, ' ').trim();
    const notifyNote = row.tier === 3 && row.notify_status === 'sent' ? '，已私聊提醒主人' : '';
    return truncateText(
      `${tierLabel}「${title}」：${content}（状态：${statusLabel}${notifyNote}）`,
      cfg.memory.contentMax,
    );
  }

  function buildMemoryPayload(row) {
    const ro = redactionOptions('memory');
    return {
      bank: 'daily',
      kind: 'episode',
      subtype: 'opinion',
      title: buildMemoryTitle(row, ro),
      content: buildMemoryContent(row, ro),
      importance: cfg.memory.importance[row.tier] ?? 0.5,
      attribution: 'self',
      source: 'self_opinion',
      visibility: cfg.memory.visibility,
      details: {
        subtype: 'opinion',
        opinionId: row.id,
        tier: row.tier,
        category: row.category,
        status: row.status,
        notifyStatus: row.notify_status,
        occurrences: row.occurrences,
      },
      evidence: `opinion:${row.id}`,
      evidenceRef: `opinion:${row.id}`,
      opinionId: row.id,
      tier: row.tier,
      status: row.status,
      notifyStatus: row.notify_status,
      idempotencyKey: `${row.id}:memory`,
      createdAtMs: row.created_at,
    };
  }

  function buildSelfActionPayload(row, ts) {
    const ro = redactionOptions('memory');
    const title = redactText(row.title, ro);
    const summary = truncateText(redactText(row.content, ro).replace(/\s+/g, ' ').trim(), 120);
    const causeKind = row.cause_kind || SOURCE_CAUSE[row.source] || 'event';
    return {
      actionType: 'opinion_submit',
      action_type: 'opinion_submit',
      targetRef: row.id,
      target_ref: row.id,
      content: truncateText(`提交意见：${title}｜${summary}`, 220),
      causeKind,
      cause_kind: causeKind,
      outcome: 'ok',
      idempotencyKey: `${row.id}:self_action`,
      opinionId: row.id,
      tier: row.tier,
      createdAtMs: ts,
    };
  }

  async function refreshMemoryAfterNotify(row) {
    if (!row || !row.memory_id || !cfg.memory.enabled) return;
    if (!memoryWriter || typeof memoryWriter.updateOpinionEpisode !== 'function') return;
    try {
      await memoryWriter.updateOpinionEpisode({
        memoryId: row.memory_id,
        opinionId: row.id,
        content: buildMemoryContent(row),
        status: row.status,
        statusLabel: STATUS_LABELS[row.status] || row.status,
        notifyStatus: row.notify_status,
        tier: row.tier,
        importance: cfg.memory.importance[row.tier],
        detailsPatch: { notifyStatus: row.notify_status, status: row.status },
      });
    } catch (e) {
      logFn('warn', `同步意见记忆通知状态失败 id=${row.id}: ${errorMessage(e)}`);
    }
  }

  /**
   * 写一条意见的短期记忆 + 行动账本；幂等（memory_id / self_action_id 落库），失败只挂 pending 不抛出。
   */
  async function writeMemoryForRow(rowId, ts) {
    if (memoryInFlight.has(rowId)) return { memory: 'inflight', selfAction: 'inflight', memoryId: getRow(rowId)?.memory_id ?? null };
    memoryInFlight.add(rowId);
    try {
      let row = getRow(rowId);
      if (!row) return { memory: 'missing', selfAction: 'missing', memoryId: null };
      let memoryStatus = row.memory_write_status;
      let memoryId = row.memory_id;

      // 1) 短期记忆（日常库 episode）
      if (!cfg.memory.enabled) {
        if (memoryStatus !== 'written') {
          db.prepare("UPDATE opinions SET memory_write_status='skipped', memory_last_error=?, updated_at=? WHERE id=?")
            .run('意见记忆写入已关闭', ts, rowId);
        }
        memoryStatus = 'skipped';
      } else if (memoryId) {
        if (memoryStatus !== 'written') {
          db.prepare("UPDATE opinions SET memory_write_status='written', memory_last_error=NULL, updated_at=? WHERE id=?").run(ts, rowId);
        }
        memoryStatus = 'written';
      } else if (!memoryWriter || typeof memoryWriter.writeOpinionEpisode !== 'function') {
        db.prepare("UPDATE opinions SET memory_write_status='pending', memory_last_error=?, updated_at=? WHERE id=?")
          .run('memoryWriter 尚未注入', ts, rowId);
        memoryStatus = 'pending';
      } else {
        try {
          const res = await memoryWriter.writeOpinionEpisode(buildMemoryPayload(row));
          if (res && res.ok === false) throw new Error(res.error || res.message || 'memoryWriter 返回失败');
          const newMemoryId = res?.id ?? res?.memoryId ?? res?.memory_id ?? (typeof res === 'string' ? res : null);
          if (!newMemoryId) throw new Error('memoryWriter.writeOpinionEpisode 未返回记忆 id');
          db.prepare(`UPDATE opinions SET memory_id=?, memory_write_status='written', memory_write_attempts=memory_write_attempts+1,
                      memory_last_error=NULL, updated_at=? WHERE id=?`).run(String(newMemoryId), ts, rowId);
          memoryId = String(newMemoryId);
          memoryStatus = 'written';
        } catch (e) {
          const msg = truncateText(redactText(errorMessage(e), redactionOptions('store')), 500);
          db.prepare(`UPDATE opinions SET memory_write_status='pending', memory_write_attempts=memory_write_attempts+1,
                      memory_last_error=?, updated_at=? WHERE id=?`).run(msg, ts, rowId);
          memoryStatus = 'pending';
          logFn('warn', `意见短期记忆写入失败（稍后重试）id=${rowId}: ${msg}`);
        }
      }

      // 2) 行动账本 self_actions（与短期记忆相互独立）
      row = getRow(rowId);
      if (!row) return { memory: memoryStatus, selfAction: 'missing', memoryId: memoryId ?? null };
      let actionStatus = row.self_action_status;
      if (actionStatus === 'written' || row.self_action_id) {
        if (row.self_action_status !== 'written') {
          db.prepare("UPDATE opinions SET self_action_status='written', self_action_last_error=NULL, updated_at=? WHERE id=?").run(ts, rowId);
        }
        actionStatus = 'written';
      } else if (!selfActionWriter || typeof selfActionWriter.record !== 'function') {
        db.prepare("UPDATE opinions SET self_action_status='pending', self_action_last_error=?, updated_at=? WHERE id=?")
          .run('selfActionWriter 尚未注入', ts, rowId);
        actionStatus = 'pending';
      } else {
        try {
          const res = await selfActionWriter.record(buildSelfActionPayload(row, ts));
          if (res && res.ok === false) throw new Error(res.error || res.message || 'selfActionWriter 返回失败');
          const newActionId = res?.id ?? res?.actionId ?? res?.action_id ?? (typeof res === 'string' ? res : null);
          db.prepare(`UPDATE opinions SET self_action_status='written', self_action_id=?, self_action_attempts=self_action_attempts+1,
                      self_action_last_error=NULL, updated_at=? WHERE id=?`).run(newActionId ? String(newActionId) : null, ts, rowId);
          actionStatus = 'written';
        } catch (e) {
          const msg = truncateText(redactText(errorMessage(e), redactionOptions('store')), 500);
          db.prepare(`UPDATE opinions SET self_action_status='pending', self_action_attempts=self_action_attempts+1,
                      self_action_last_error=?, updated_at=? WHERE id=?`).run(msg, ts, rowId);
          actionStatus = 'pending';
          logFn('warn', `意见行动账本写入失败（稍后重试）id=${rowId}: ${msg}`);
        }
      }

      return { memory: memoryStatus, selfAction: actionStatus, memoryId: memoryId ?? null };
    } finally {
      memoryInFlight.delete(rowId);
    }
  }

  // ── 通知 ──────────────────────────────────────────────────────────────
  function buildNotification(row, ts) {
    const ro = redactionOptions('notification');
    const n = cfg.notify;
    const title = truncateText(redactText(row.title, ro), n.titleSummaryMax);
    const content = truncateText(redactText(row.content, ro).replace(/\s+/g, ' ').trim(), n.contentSummaryMax);
    const evidence = truncateText(redactText(row.evidence || '', ro).replace(/\s+/g, ' ').trim(), n.evidenceSummaryMax);
    const header = '【鲸小汐核心 · 严重故障】';
    const footer = '（详情在设置 → 意见箱；本条自动发送，请查看）';
    const lines = [header, `时间：${formatDateTime(ts, cfg.timezone)}`, `现象：${title}`, `影响：${content}`];
    if (evidence) lines.push(`线索：${evidence}`);
    let body = lines.join('\n');
    let text = `${body}\n${footer}`;
    if (text.length > n.maxLength) {
      const room = Math.max(0, n.maxLength - footer.length - 1);
      body = truncateText(body, room);
      text = `${body}\n${footer}`;
    }
    text = redactText(text, ro);
    if (text.length > n.maxLength) text = text.slice(0, n.maxLength);
    return { title, text };
  }

  /**
   * 尝试发送第 3 档通知（唯一的 notifier 调用出口；硬限制 tier===3）。
   * @returns {Promise<object>} apiNotify 结构（status 为 API 层枚举：none/queued/sent/failed/rate_limited）
   */
  async function attemptNotify(rowId, { ts, manual = false, reason = 'submit' } = {}) {
    let row = getRow(rowId);
    if (!row) return { status: 'none', rowStatus: 'none', skipped: 'not_found' };
    // ── 代码层硬限制：1、2 档永远不可能调用 notifier ──
    if (row.tier !== 3) return { status: 'none', rowStatus: row.notify_status || 'none', skipped: 'tier_not_3' };
    if (CLOSED_STATUSES.includes(row.status)) return { status: 'none', rowStatus: row.notify_status || 'none', skipped: 'closed' };
    if (!cfg.notify.enabled) return { status: 'none', rowStatus: row.notify_status || 'none', skipped: 'notify_disabled' };
    if (!manual && !cfg.notify.sources.includes(row.source)) {
      return { status: 'none', rowStatus: row.notify_status || 'none', skipped: 'source_not_allowed' };
    }
    if (notifyInFlight.has(rowId)) {
      return { ...apiNotify(row), skipped: 'inflight' };
    }

    notifyInFlight.add(rowId);
    try {
      row = getRow(rowId);
      if (!row || row.tier !== 3 || CLOSED_STATUSES.includes(row.status)) {
        return { status: 'none', rowStatus: row?.notify_status || 'none', skipped: 'closed' };
      }

      // 已排期的重试不重复触发
      if (!manual && row.notify_status === 'pending' && row.next_notify_at && row.next_notify_at > ts) {
        return { ...apiNotify(row), skipped: 'scheduled' };
      }

      // 同一指纹冷却（跨条目取最近成功通知时间）
      if (!manual) {
        const last = db.prepare('SELECT MAX(last_notify_at) AS t FROM opinions WHERE fingerprint = ?').get(row.fingerprint)?.t ?? null;
        if (last !== null && ts - last < cfg.notify.cooldownMinutes * MINUTE) {
          const cooldownEndsAt = last + cfg.notify.cooldownMinutes * MINUTE;
          // 新条目第一次就被冷却挡住：挂成待通知，冷静期结束后由 processNotificationRetries 继续
          if (row.notify_status === 'none') {
            db.prepare("UPDATE opinions SET notify_status='pending', next_notify_at=?, last_notify_error=?, updated_at=? WHERE id=?")
              .run(cooldownEndsAt, '同指纹通知冷却中', ts, rowId);
            insertEvent(rowId, ts, 'system', 'notify_cooldown', { lastNotifyAt: last, nextRetryAt: cooldownEndsAt });
            return { ...apiNotify(getRow(rowId)), skipped: 'cooldown', lastNotifyAt: last };
          }
          return { ...apiNotify(row), skipped: 'cooldown', lastNotifyAt: last };
        }
      }

      // 每日全站第 3 档通知上限（手动重发不受限）
      const bounds = localDayBounds(ts, cfg.timezone);
      if (!manual) {
        const sentToday = db.prepare("SELECT COUNT(*) AS c FROM opinion_events WHERE event = 'notify_sent' AND at >= ? AND at < ?")
          .get(bounds.start, bounds.end).c;
        if (sentToday >= cfg.notify.dailyMax) {
          // 已经成功送达过的条目不要被后来的限额检查改写成 rate_limited
          if (row.notify_status === 'sent') {
            return { ...apiNotify(row), skipped: 'daily_max' };
          }
          db.prepare("UPDATE opinions SET notify_status='rate_limited', next_notify_at=?, last_notify_error=?, updated_at=? WHERE id=?")
            .run(bounds.end, `今日第 3 档通知已达上限（${cfg.notify.dailyMax} 条）`, ts, rowId);
          insertEvent(rowId, ts, 'system', 'notify_rate_limited', { sentToday, dailyMax: cfg.notify.dailyMax, nextRetryAt: bounds.end });
          return { ...apiNotify(getRow(rowId)), skipped: 'daily_max' };
        }
      }

      // 本周期已尝试次数：手动或上一轮已送达（冷却已过）→ 从 0 重新计
      let attemptsBefore = Number(row.notify_attempts) || 0;
      if (manual || row.notify_status === 'sent') attemptsBefore = 0;

      const built = buildNotification(row, ts);
      const notifyFn = typeof notifier === 'function' ? notifier : notifier?.notify?.bind(notifier);
      let failure = null;
      let unavailable = false;
      let ambiguous = false;
      if (typeof notifyFn !== 'function') {
        unavailable = true;
        failure = new Error('notifier 尚未注入');
      } else {
        try {
          const res = await notifyFn({
            title: built.title,
            text: built.text,
            opinion: {
              id: row.id, tier: 3, category: row.category, title: built.title,
              source: row.source, status: row.status, occurrences: row.occurrences, createdAt: row.created_at,
            },
          });
          if (res && res.unavailable === true) {
            unavailable = true;
            failure = new Error(res.error || res.message || 'QQ 通道不可用');
          } else if (res && (res.ambiguous === true || res.code === 'send_unknown' || res.outcome === 'unknown')) {
            ambiguous = true;
            failure = new Error(res.error || res.message || '发送结果未知（可能已送达）');
          } else if (res && res.code === 'CHANNEL_UNAVAILABLE') {
            unavailable = true;
            failure = new Error(res.error || res.message || 'QQ 通道不可用');
          } else if (res && (res.ok === false || res.status === 'failed' || res.status === 'error')) {
            failure = new Error(res.error || res.message || 'notifier 返回失败');
          } else if (res && res.status === 'unavailable') {
            unavailable = true;
            failure = new Error(res.error || res.message || 'QQ 通道不可用');
          }
        } catch (e) {
          failure = e;
          unavailable = e?.unavailable === true || e?.code === 'CHANNEL_UNAVAILABLE';
          ambiguous = e?.ambiguous === true || e?.code === 'send_unknown' || e?.outcome === 'unknown';
        }
      }

      if (!failure) {
        const attemptsAfter = attemptsBefore + 1;
        db.prepare(`UPDATE opinions SET notify_status='sent', notify_attempts=?, notified_at=?, last_notify_at=?,
                    next_notify_at=NULL, last_notify_error=NULL, updated_at=? WHERE id=?`)
          .run(attemptsAfter, ts, ts, ts, rowId);
        insertEvent(rowId, ts, 'system', 'notify_sent', { attempt: attemptsAfter, manual, reason, length: built.text.length });
        const fresh = getRow(rowId);
        await refreshMemoryAfterNotify(fresh);
        return apiNotify(fresh, { manual, attempt: attemptsAfter });
      }

      const errorText = truncateText(redactText(errorMessage(failure), redactionOptions('store')), 500);

      // QQ 通道不可用：pending（不消耗重试次数），等通道恢复/下次 tick 再试
      if (unavailable) {
        const nextAt = ts + cfg.notify.unavailableRetryMinutes * MINUTE;
        db.prepare("UPDATE opinions SET notify_status='pending', next_notify_at=?, last_notify_error=?, updated_at=? WHERE id=?")
          .run(nextAt, errorText, ts, rowId);
        insertEvent(rowId, ts, 'system', 'notify_pending', { reason: 'channel_unavailable', error: errorText, nextRetryAt: nextAt, manual });
        await refreshMemoryAfterNotify(getRow(rowId));
        return apiNotify(getRow(rowId), { unavailable: true, error: errorText, manual });
      }

      // 发送结果不明（可能已经送达）：绝不自动重试，避免给主人重复发通知；只允许主人手动重发。
      if (ambiguous) {
        const attemptsAfter = attemptsBefore + 1;
        db.prepare("UPDATE opinions SET notify_status='failed', notify_attempts=?, next_notify_at=NULL, last_notify_error=?, updated_at=? WHERE id=?")
          .run(attemptsAfter, errorText, ts, rowId);
        insertEvent(rowId, ts, 'system', 'notify_failed', {
          attempt: attemptsAfter, manual, reason, error: errorText, willRetry: false, ambiguous: true,
        });
        await refreshMemoryAfterNotify(getRow(rowId));
        return apiNotify(getRow(rowId), { error: errorText, manual, attempt: attemptsAfter, ambiguous: true });
      }

      // 发送失败：按 1/5/15 分钟退避重试，最多重试 retries 次；手动重发只尝试一次
      const attemptsAfter = attemptsBefore + 1;
      const backoff = cfg.notify.backoffMinutes;
      const canRetry = !manual && attemptsAfter < cfg.notify.maxAttempts && (attemptsAfter - 1) < backoff.length;
      if (canRetry) {
        const delayMinutes = backoff[attemptsAfter - 1];
        const nextAt = ts + delayMinutes * MINUTE;
        db.prepare(`UPDATE opinions SET notify_status='pending', notify_attempts=?, next_notify_at=?, last_notify_error=?, updated_at=? WHERE id=?`)
          .run(attemptsAfter, nextAt, errorText, ts, rowId);
        insertEvent(rowId, ts, 'system', 'notify_failed', {
          attempt: attemptsAfter, manual: false, reason, error: errorText,
          willRetry: true, nextRetryAt: nextAt, delayMinutes,
        });
        await refreshMemoryAfterNotify(getRow(rowId));
        return apiNotify(getRow(rowId), { error: errorText, manual, attempt: attemptsAfter, delayMinutes });
      }

      db.prepare("UPDATE opinions SET notify_status='failed', notify_attempts=?, next_notify_at=NULL, last_notify_error=?, updated_at=? WHERE id=?")
        .run(attemptsAfter, errorText, ts, rowId);
      insertEvent(rowId, ts, 'system', 'notify_failed', { attempt: attemptsAfter, manual, reason, error: errorText, willRetry: false });
      await refreshMemoryAfterNotify(getRow(rowId));
      return apiNotify(getRow(rowId), { error: errorText, manual, attempt: attemptsAfter });
    } finally {
      notifyInFlight.delete(rowId);
    }
  }

  async function maybeNotify(rowId, opts) {
    const row = getRow(rowId);
    if (!row) return { status: 'none', rowStatus: 'none', skipped: 'not_found' };
    if (row.tier !== 3) return { status: 'none', rowStatus: row.notify_status || 'none', skipped: 'tier_not_3' };
    if (!cfg.notify.enabled) return { status: 'none', rowStatus: row.notify_status || 'none', skipped: 'notify_disabled' };
    if (!opts?.manual && !cfg.notify.sources.includes(row.source)) {
      return { status: 'none', rowStatus: row.notify_status || 'none', skipped: 'source_not_allowed' };
    }
    return attemptNotify(rowId, opts);
  }

  /**
   * 定时器调用：处理到期的通知重试/待通知条目（只选 tier=3 未关闭且 pending/rate_limited 的行）。
   */
  async function processNotificationRetries(options = {}) {
    const ts = resolveTs(nowFn, options.now);
    const out = { processed: 0, sent: 0, pending: 0, failed: 0, rateLimited: 0, skipped: 0, results: [] };
    if (!cfg.notify.enabled) return out;
    const rows = db.prepare(`
      SELECT id FROM opinions
      WHERE tier = 3 AND status IN ('new','read','accepted')
        AND notify_status IN ('pending','rate_limited')
        AND (next_notify_at IS NULL OR next_notify_at <= ?)
      ORDER BY (next_notify_at IS NULL) DESC, next_notify_at ASC, created_at ASC
    `).all(ts);
    for (const r of rows) {
      const row = getRow(r.id);
      if (!row || row.tier !== 3) continue;
      const res = await attemptNotify(r.id, { ts, manual: false, reason: 'retry' });
      out.processed += 1;
      const s = res.status;
      if (s === 'sent') out.sent += 1;
      else if (s === 'failed') out.failed += 1;
      else if (s === 'rate_limited') out.rateLimited += 1;
      else if (s === 'queued' || s === 'none') {
        if (res.skipped) out.skipped += 1;
        else out.pending += 1;
      }
      out.results.push({ id: r.id, ...res });
    }
    return out;
  }

  /** 主人手动“立即私聊提醒”：只对未关闭的第 3 档；绕过冷却与每日上限，手动一次；失败不排自动重试。 */
  async function resendNotification(id, options = {}) {
    const ts = resolveTs(nowFn, options.now);
    const row = getRow(id);
    if (!row) return { ok: false, code: 'NOT_FOUND', message: '意见不存在', notify: { status: 'none' } };
    if (row.tier !== 3) {
      return { ok: false, id: row.id, code: 'NOT_TIER_3', message: '只有第 3 档严重故障才允许私聊通知', notify: { status: 'none' } };
    }
    if (CLOSED_STATUSES.includes(row.status)) {
      return { ok: false, id: row.id, code: 'OPINION_CLOSED', message: '意见已关闭，不能重发通知', notify: { status: 'none' } };
    }
    if (!cfg.notify.enabled) {
      return { ok: false, id: row.id, code: 'NOTIFY_DISABLED', message: '第 3 档私聊通知总开关已关闭', notify: { status: 'none' } };
    }
    const res = await attemptNotify(row.id, { ts, manual: true, reason: 'manual' });
    if (res.status === 'sent') return { ok: true, id: row.id, notify: res };
    return {
      ok: false, id: row.id, code: res.unavailable ? 'CHANNEL_UNAVAILABLE' : 'NOTIFY_FAILED',
      message: res.error || '通知发送失败', notify: res,
    };
  }

  // ── 记忆状态同步（主人改状态/回复/改档后）──────────────────────────────
  function hasStatusEpisode(opinionId, status) {
    const rows = db.prepare("SELECT detail_json FROM opinion_events WHERE opinion_id = ? AND event = 'memory_status_episode'").all(opinionId);
    for (const r of rows) {
      if (parseDetail(r.detail_json).status === status) return true;
    }
    return false;
  }

  async function syncMemoryOnChange(row, { ts, statusEpisode = false } = {}) {
    if (!row || !cfg.memory.enabled || !row.memory_id || !memoryWriter) return { updated: false, statusEpisode: false };
    const ro = redactionOptions('memory');
    let alive = true;
    let updated = false;
    if (typeof memoryWriter.updateOpinionEpisode === 'function') {
      try {
        const res = await memoryWriter.updateOpinionEpisode({
          memoryId: row.memory_id,
          opinionId: row.id,
          content: buildMemoryContent(row, ro),
          status: row.status,
          statusLabel: STATUS_LABELS[row.status] || row.status,
          notifyStatus: row.notify_status,
          tier: row.tier,
          importance: cfg.memory.importance[row.tier],
          detailsPatch: {
            status: row.status, notifyStatus: row.notify_status, tier: row.tier,
            occurrences: row.occurrences, ownerReplyAt: row.owner_reply_at ?? null,
          },
          lastSeenAt: ts,
        });
        if (res && res.updated === false) alive = false;
        else updated = true;
      } catch (e) {
        logFn('warn', `同步意见记忆失败 id=${row.id}: ${errorMessage(e)}`);
      }
    }

    let statusEpisodeWritten = false;
    if (cfg.memory.statusUpdate && statusEpisode && alive && STATUS_EPISODE_STATUSES.has(row.status) && !hasStatusEpisode(row.id, row.status)) {
      const label = STATUS_LABELS[row.status] || row.status;
      const titleText = truncateText(`${cfg.memory.statusTitlePrefix}${redactText(row.title, ro)} → ${label}`, cfg.memory.titleMax);
      const contentText = truncateText(
        `${buildMemoryTitle(row, ro)}：${label}${row.owner_reply ? '（主人留了处理备注）' : ''}。`,
        cfg.memory.contentMax,
      );
      const payload = {
        bank: 'daily',
        kind: 'episode',
        subtype: 'opinion_status',
        title: titleText,
        content: contentText,
        importance: cfg.memory.statusImportance,
        attribution: 'self',
        source: 'self_opinion_status',
        visibility: cfg.memory.visibility,
        details: { subtype: 'opinion_status', opinionId: row.id, tier: row.tier, status: row.status },
        evidence: `opinion:${row.id}`,
        evidenceRef: `opinion:${row.id}`,
        opinionId: row.id,
        status: row.status,
        idempotencyKey: `${row.id}:status:${row.status}`,
      };
      try {
        const write = typeof memoryWriter.writeOpinionStatusEpisode === 'function'
          ? memoryWriter.writeOpinionStatusEpisode.bind(memoryWriter)
          : (typeof memoryWriter.writeOpinionEpisode === 'function' ? memoryWriter.writeOpinionEpisode.bind(memoryWriter) : null);
        if (write) {
          await write(payload);
          insertEvent(row.id, ts, 'system', 'memory_status_episode', { status: row.status, memoryId: row.memory_id });
          statusEpisodeWritten = true;
        }
      } catch (e) {
        logFn('warn', `意见状态短记忆写入失败 id=${row.id}: ${errorMessage(e)}`);
      }
    }
    return { updated, statusEpisode: statusEpisodeWritten };
  }

  // ── 提交 ──────────────────────────────────────────────────────────────
  /**
   * 提交一条意见。
   * @param {object} input { tier, category?, title, content, evidence?, source?, fingerprint?, dedupeWindowHours?, causeKind?, reflectionRunId? }
   * @param {object} [options] { now?, reflectionRunId? }
   */
  async function submit(input = {}, options = {}) {
    const ts = resolveTs(nowFn, options.now);
    if (!isPlainObject(input)) return failResult('INVALID_INPUT', '提交内容必须是对象');

    const tier = Number(input.tier);
    if (!Number.isInteger(tier) || ![1, 2, 3].includes(tier)) {
      return failResult('INVALID_TIER', '档位只能是 1（小意见）、2（小 bug）、3（严重 bug）');
    }
    if (!cfg.enabled) return failResult('OPINION_BOX_DISABLED', '意见箱已关闭，暂不接受提交', { tier });
    if (!cfg.tiers[tier]) return failResult('TIER_DISABLED', `第 ${tier} 档提交已关闭`, { tier });

    const rawTitle = typeof input.title === 'string' ? input.title.trim() : '';
    const rawContent = typeof input.content === 'string' ? input.content.trim() : '';
    const rawEvidence = input.evidence === undefined || input.evidence === null
      ? ''
      : (typeof input.evidence === 'string' ? input.evidence.trim() : null);
    if (rawTitle === '') return failResult('TITLE_EMPTY', '标题不能为空', { tier });
    if (rawTitle.length > cfg.limits.titleMax) return failResult('TITLE_TOO_LONG', `标题不能超过 ${cfg.limits.titleMax} 字`, { tier });
    if (rawContent === '') return failResult('CONTENT_EMPTY', '正文不能为空', { tier });
    if (rawContent.length > cfg.limits.contentMax) return failResult('CONTENT_TOO_LONG', `正文不能超过 ${cfg.limits.contentMax} 字`, { tier });
    if (rawEvidence === null) return failResult('INVALID_EVIDENCE', 'evidence 必须是字符串', { tier });
    if (rawEvidence.length > cfg.limits.evidenceMax) return failResult('EVIDENCE_TOO_LONG', `线索不能超过 ${cfg.limits.evidenceMax} 字`, { tier });

    let category = input.category;
    if (category === undefined || category === null || category === '') category = CATEGORY_DEFAULT[tier];
    if (!OPINION_CATEGORIES.includes(category)) {
      return failResult('INVALID_CATEGORY', `category 只能是 ${OPINION_CATEGORIES.join(' / ')}`, { tier });
    }
    const source = input.source === undefined || input.source === null || input.source === ''
      ? 'agent' : String(input.source);
    if (!OPINION_SOURCES.includes(source)) {
      return failResult('INVALID_SOURCE', `source 只能是 ${OPINION_SOURCES.join(' / ')}`, { tier });
    }

    // 含令牌/密码/密钥形态 → 拒绝并提示删掉再提
    if (containsSensitive([rawTitle, rawContent, rawEvidence].join('\n'))) {
      return failResult('SENSITIVE_CONTENT', '内容里似乎包含令牌/密码/密钥等敏感信息，请删掉后再提交', { tier });
    }

    const ro = redactionOptions('store');
    const title = redactText(rawTitle, ro);
    const content = redactText(rawContent, ro);
    const evidence = rawEvidence ? redactText(rawEvidence, ro) : '';

    const explicitFp = input.fingerprint !== undefined && input.fingerprint !== null && String(input.fingerprint).trim() !== '';
    const fingerprint = explicitFp
      ? String(input.fingerprint).trim().slice(0, 128)
      : computeFingerprint({ tier, category, title, content });
    const dedupeWindowHours = input.dedupeWindowHours !== undefined && input.dedupeWindowHours !== null
      ? Number(input.dedupeWindowHours) : cfg.limits.dedupeWindowHours;
    const actor = SOURCE_ACTOR[source] || 'system';
    const causeKind = String(input.causeKind || input.cause_kind || SOURCE_CAUSE[source] || 'event');
    const reflectionRunId = input.reflectionRunId ?? options.reflectionRunId ?? null;

    // 1) 同指纹且未关闭 → occurrences+1，不新建、不重复写记忆
    let existing = db.prepare(`
      SELECT * FROM opinions WHERE fingerprint = ? AND status IN ('new','read','accepted')
      ORDER BY last_seen_at DESC, created_at DESC LIMIT 1
    `).get(fingerprint);
    if (existing && Number.isFinite(dedupeWindowHours) && dedupeWindowHours > 0 && ts - existing.last_seen_at > dedupeWindowHours * HOUR) {
      existing = null;
    }
    if (existing) {
      const newOccurrences = existing.occurrences + 1;
      const newEvidence = existing.evidence ? existing.evidence : evidence;
      db.prepare(`UPDATE opinions SET occurrences=?, last_seen_at=?, updated_at=?, evidence=?,
                  reflection_run_id=COALESCE(reflection_run_id, ?) WHERE id=?`)
        .run(newOccurrences, ts, ts, newEvidence, reflectionRunId ? String(reflectionRunId) : null, existing.id);
      insertEvent(existing.id, ts, actor, 'deduped', {
        tier, source, occurrences: newOccurrences, reflectionRunId: reflectionRunId ? String(reflectionRunId) : null,
      });
      let row = getRow(existing.id);

      // 第 3 档未关闭 → 进入通知流程（冷却/每日上限/已排期重试会各自拦截）
      let notifyRes;
      if (row.tier === 3) notifyRes = await maybeNotify(row.id, { ts, manual: false, reason: 'deduped' });
      else notifyRes = { status: 'none', rowStatus: row.notify_status || 'none', skipped: 'tier_not_3' };

      // 之前记忆/行动账本写失败 → 借这次机会幂等补写（不会新增记忆行）
      row = getRow(row.id);
      if (row.memory_write_status === 'pending' || row.memory_write_status === 'failed'
        || row.self_action_status === 'pending' || row.self_action_status === 'failed') {
        await writeMemoryForRow(row.id, ts);
        row = getRow(row.id);
      }
      return {
        ok: true, id: row.id, tier: row.tier, category: row.category, status: row.status,
        occurrences: row.occurrences, created: false, duplicate: true, notify: notifyRes,
        memoryId: row.memory_id ?? null, memoryWriteStatus: row.memory_write_status,
        selfActionStatus: row.self_action_status,
        message: '同一问题已在意见箱中，已累加出现次数，不重复新建',
      };
    }

    // 2) 每日新提交上限（超过返回错误提示，不写入）
    const bounds = localDayBounds(ts, cfg.timezone);
    const used = db.prepare('SELECT COUNT(*) AS c FROM opinions WHERE tier = ? AND created_at >= ? AND created_at < ?')
      .get(tier, bounds.start, bounds.end).c;
    const limit = cfg.dailySubmitLimits[tier];
    if (used >= limit) {
      return failResult('DAILY_LIMIT_REACHED', `今天第 ${tier} 档新提交已达上限（${limit} 条），请明天再来或先查看已有意见`, {
        tier, limit, used,
      });
    }

    // 3) 新建
    const id = newId('op');
    db.prepare(`INSERT INTO opinions (id, tier, category, title, content, evidence, source, fingerprint, status,
                occurrences, created_at, updated_at, last_seen_at, reflection_run_id, cause_kind)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'new', 1, ?, ?, ?, ?, ?)`)
      .run(id, tier, category, title, content, evidence, source, fingerprint, ts, ts, ts,
        reflectionRunId ? String(reflectionRunId) : null, causeKind);
    insertEvent(id, ts, actor, 'created', {
      tier, category, source, fingerprint: fingerprint.slice(0, 16),
      reflectionRunId: reflectionRunId ? String(reflectionRunId) : null,
    });

    // 4) 第 3 档通知（仅 tier===3 且来源允许；别的档位绝不触发）
    let notifyRes;
    if (tier === 3) notifyRes = await maybeNotify(id, { ts, manual: false, reason: 'created' });
    else notifyRes = { status: 'none', rowStatus: 'none', skipped: 'tier_not_3' };

    // 5) 短期记忆 + 行动账本（失败只挂 pending，不影响提交）
    await writeMemoryForRow(id, ts);
    const row = getRow(id);
    return {
      ok: true, id, tier, category, status: row.status, occurrences: 1, created: true, duplicate: false,
      notify: notifyRes, memoryId: row.memory_id ?? null, memoryWriteStatus: row.memory_write_status,
      selfActionStatus: row.self_action_status, message: null,
    };
  }

  // ── 管理 API ──────────────────────────────────────────────────────────
  function get(id) {
    const row = getRow(id);
    if (!row) return null;
    const events = db.prepare('SELECT * FROM opinion_events WHERE opinion_id = ? ORDER BY at ASC, rowid ASC').all(String(id))
      .map((e) => ({ id: e.id, opinionId: e.opinion_id, at: e.at, actor: e.actor, event: e.event, detail: parseDetail(e.detail_json) }));
    return { ...mapRow(row), events };
  }

  function list(filter = {}) {
    const where = [];
    const params = [];
    if (filter.tier !== undefined && filter.tier !== null && filter.tier !== '') {
      const t = Number(filter.tier);
      if (![1, 2, 3].includes(t)) throw new OpinionError('INVALID_TIER', 'tier 只能是 1 / 2 / 3');
      where.push('tier = ?'); params.push(t);
    }
    if (filter.status !== undefined && filter.status !== null && filter.status !== '') {
      if (!OPINION_STATUSES.includes(filter.status)) throw new OpinionError('INVALID_STATUS', `status 只能是 ${OPINION_STATUSES.join(' / ')}`);
      where.push('status = ?'); params.push(filter.status);
    }
    if (filter.source) {
      if (!OPINION_SOURCES.includes(filter.source)) throw new OpinionError('INVALID_SOURCE', `source 只能是 ${OPINION_SOURCES.join(' / ')}`);
      where.push('source = ?'); params.push(filter.source);
    }
    if (filter.notifyStatus) {
      if (!NOTIFY_STATUSES.includes(filter.notifyStatus)) throw new OpinionError('INVALID_NOTIFY_STATUS', `notifyStatus 只能是 ${NOTIFY_STATUSES.join(' / ')}`);
      where.push('notify_status = ?'); params.push(filter.notifyStatus);
    }
    if (filter.reflectionRunId) {
      where.push('reflection_run_id = ?'); params.push(String(filter.reflectionRunId));
    }
    if (filter.search) {
      const escaped = String(filter.search).replace(/[\\%_]/g, '\\$&');
      where.push("(title LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\')");
      params.push(`%${escaped}%`, `%${escaped}%`);
    }
    const limitRaw = Number(filter.limit ?? 50);
    const limit = Number.isFinite(limitRaw) ? Math.min(200, Math.max(1, Math.trunc(limitRaw))) : 50;
    const offsetRaw = Number(filter.offset ?? 0);
    const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.trunc(offsetRaw)) : 0;
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = db.prepare(`SELECT COUNT(*) AS c FROM opinions ${whereSql}`).get(...params).c;
    const rows = db.prepare(`SELECT * FROM opinions ${whereSql} ORDER BY last_seen_at DESC, created_at DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset);
    return { items: rows.map(mapRow), total, limit, offset };
  }

  async function updateStatus(id, status, options = {}) {
    const ts = resolveTs(nowFn, options.now);
    if (!OPINION_STATUSES.includes(status)) {
      return { ok: false, code: 'INVALID_STATUS', message: `status 只能是 ${OPINION_STATUSES.join(' / ')}` };
    }
    const row = getRow(id);
    if (!row) return { ok: false, code: 'NOT_FOUND', message: '意见不存在' };
    const from = row.status;
    const actor = options.actor || 'owner';
    let ownerReply = row.owner_reply;
    let ownerReplyAt = row.owner_reply_at;
    let replyProvided = false;
    if (options.ownerReply !== undefined && options.ownerReply !== null) {
      ownerReply = truncateText(String(options.ownerReply).trim(), OWNER_REPLY_MAX);
      ownerReplyAt = ts;
      replyProvided = true;
    }
    const resolvedAt = status === 'resolved' ? (from === 'resolved' && row.resolved_at ? row.resolved_at : ts) : null;
    // 关闭条目时取消尚未发出的自动通知队列（已 sent/failed 的记录保留用于审计）
    const closing = CLOSED_STATUSES.includes(status);
    const cancelPending = closing && ['pending', 'rate_limited'].includes(row.notify_status);
    db.prepare(`UPDATE opinions SET status=?, owner_reply=?, owner_reply_at=?, resolved_at=?,
                notify_status=?, next_notify_at=?, updated_at=? WHERE id=?`)
      .run(status, ownerReply, ownerReplyAt, resolvedAt,
        cancelPending ? 'none' : row.notify_status,
        cancelPending ? null : row.next_notify_at,
        ts, id);
    if (from !== status) insertEvent(id, ts, actor, 'status_changed', { from, to: status });
    if (replyProvided) insertEvent(id, ts, actor, 'owner_reply', { length: ownerReply.length });
    const updated = getRow(id);
    let memorySync = null;
    if (from !== status || replyProvided) {
      try {
        memorySync = await syncMemoryOnChange(updated, { ts, statusEpisode: from !== status && status !== 'archived' });
      } catch (e) {
        logFn('warn', `同步意见状态记忆失败 id=${id}: ${errorMessage(e)}`);
      }
    }
    return {
      ok: true, id, from, to: status, status, changed: from !== status,
      opinion: mapRow(updated), memorySync,
    };
  }

  async function setTier(id, tier, options = {}) {
    const ts = resolveTs(nowFn, options.now);
    const newTier = Number(tier);
    if (!Number.isInteger(newTier) || ![1, 2, 3].includes(newTier)) {
      return { ok: false, code: 'INVALID_TIER', message: '档位只能是 1、2、3' };
    }
    const row = getRow(id);
    if (!row) return { ok: false, code: 'NOT_FOUND', message: '意见不存在' };
    const from = row.tier;
    if (from === newTier) {
      return { ok: true, id, from, to: newTier, tier: newTier, changed: false, opinion: mapRow(row) };
    }
    const actor = options.actor || 'owner';
    if (from === 3 && newTier < 3) {
      // 降级：取消尚未成功的通知队列；之后硬限制保证不再发
      db.prepare(`UPDATE opinions SET tier=?,
                  notify_status = CASE WHEN notify_status IN ('pending','failed','rate_limited') THEN 'none' ELSE notify_status END,
                  next_notify_at = CASE WHEN notify_status IN ('pending','failed','rate_limited') THEN NULL ELSE next_notify_at END,
                  notify_attempts = CASE WHEN notify_status IN ('pending','failed','rate_limited') THEN 0 ELSE notify_attempts END,
                  updated_at=? WHERE id=?`).run(newTier, ts, id);
    } else {
      db.prepare('UPDATE opinions SET tier=?, updated_at=? WHERE id=?').run(newTier, ts, id);
    }
    insertEvent(id, ts, actor, 'tier_changed', { from, to: newTier });
    const updated = getRow(id);
    let memorySync = null;
    try {
      memorySync = await syncMemoryOnChange(updated, { ts, statusEpisode: false });
    } catch (e) {
      logFn('warn', `同步意见改档记忆失败 id=${id}: ${errorMessage(e)}`);
    }
    // 主人把条目升级为第 3 档时，可传 { notify: true } 立即私聊提醒（仍走唯一通知出口）
    let notify = null;
    if (newTier === 3 && options.notify) {
      notify = await attemptNotify(id, { ts, manual: true, reason: 'tier_upgrade' });
    }
    return { ok: true, id, from, to: newTier, tier: newTier, changed: true, opinion: mapRow(getRow(id)), memorySync, notify };
  }

  async function reply(id, text, options = {}) {
    const ts = resolveTs(nowFn, options.now);
    const row = getRow(id);
    if (!row) return { ok: false, code: 'NOT_FOUND', message: '意见不存在' };
    const trimmed = text === undefined || text === null ? '' : String(text).trim();
    if (!trimmed) return { ok: false, code: 'EMPTY_REPLY', message: '处理备注不能为空' };
    if (trimmed.length > OWNER_REPLY_MAX) {
      return { ok: false, code: 'REPLY_TOO_LONG', message: `处理备注不能超过 ${OWNER_REPLY_MAX} 字` };
    }
    db.prepare('UPDATE opinions SET owner_reply=?, owner_reply_at=?, updated_at=? WHERE id=?').run(trimmed, ts, ts, id);
    insertEvent(id, ts, options.actor || 'owner', 'owner_reply', { length: trimmed.length });
    const updated = getRow(id);
    let memorySync = null;
    try {
      memorySync = await syncMemoryOnChange(updated, { ts, statusEpisode: STATUS_EPISODE_STATUSES.has(updated.status) });
    } catch (e) {
      logFn('warn', `同步意见备注记忆失败 id=${id}: ${errorMessage(e)}`);
    }
    return {
      ok: true, id, ownerReply: updated.owner_reply, ownerReplyAt: updated.owner_reply_at,
      opinion: mapRow(updated), memorySync,
    };
  }

  async function archive(id, options = {}) {
    return updateStatus(id, 'archived', { ...options, actor: options.actor || 'owner' });
  }

  async function cascadeDeleteMemory(row) {
    if (!cfg.memory.deleteCascade) return 'disabled';
    if (!row.memory_id) return 'no_memory';
    if (!memoryWriter) return 'no_writer';
    try {
      if (typeof memoryWriter.deleteOpinionEpisode === 'function') {
        await memoryWriter.deleteOpinionEpisode({ memoryId: row.memory_id, opinionId: row.id, mode: 'delete' });
        return 'deleted';
      }
      if (typeof memoryWriter.archiveOpinionEpisode === 'function') {
        await memoryWriter.archiveOpinionEpisode({ memoryId: row.memory_id, opinionId: row.id });
        return 'archived';
      }
      return 'unsupported';
    } catch (e) {
      logFn('warn', `删除意见连带处理短期记忆失败 id=${row.id}: ${errorMessage(e)}`);
      return 'failed';
    }
  }

  async function deleteOpinion(id, options = {}) {
    resolveTs(nowFn, options.now);
    const row = getRow(id);
    if (!row) return { ok: false, code: 'NOT_FOUND', message: '意见不存在' };
    db.prepare('DELETE FROM opinions WHERE id = ?').run(String(id));
    // 通知已发送记录（不含正文）保留用于每日全站限额统计；其余审计事件随意见彻底删除
    db.prepare("DELETE FROM opinion_events WHERE opinion_id = ? AND event <> 'notify_sent'").run(String(id));
    const memoryCascade = await cascadeDeleteMemory(row);
    let actionDetached = false;
    try {
      if (typeof selfActionWriter?.detachOpinion === 'function') {
        await selfActionWriter.detachOpinion({ opinionId: row.id });
        actionDetached = true;
      }
    } catch (e) {
      logFn('warn', `解除行动账本 opinionId 关联失败 id=${row.id}: ${errorMessage(e)}`);
    }
    return { ok: true, id: row.id, deleted: true, memoryId: row.memory_id ?? null, memoryCascade, actionDetached };
  }

  async function clear(options = {}) {
    const ts = resolveTs(nowFn, options.now);
    const status = options.status;
    if (status !== undefined && status !== null && status !== '' && !OPINION_STATUSES.includes(status)) {
      return { ok: false, code: 'INVALID_STATUS', message: `status 只能是 ${OPINION_STATUSES.join(' / ')}` };
    }
    const rows = status
      ? db.prepare('SELECT id, memory_id, tier FROM opinions WHERE status = ?').all(status)
      : db.prepare('SELECT id, memory_id, tier FROM opinions').all();
    if (status) {
      db.prepare("DELETE FROM opinion_events WHERE event <> 'notify_sent' AND opinion_id IN (SELECT id FROM opinions WHERE status = ?)").run(status);
      db.prepare('DELETE FROM opinions WHERE status = ?').run(status);
    } else {
      db.prepare("DELETE FROM opinion_events WHERE event <> 'notify_sent'").run();
      db.prepare('DELETE FROM opinions').run();
    }
    const result = { ok: true, deleted: rows.length, memoryCascaded: 0, memoryCascadeFailed: 0, at: ts };
    for (const r of rows) {
      const cascade = await cascadeDeleteMemory({ ...r, id: r.id });
      if (cascade === 'deleted' || cascade === 'archived') result.memoryCascaded += 1;
      else if (cascade === 'failed') result.memoryCascadeFailed += 1;
      try {
        if (typeof selfActionWriter?.detachOpinion === 'function') await selfActionWriter.detachOpinion({ opinionId: r.id });
      } catch (e) {
        logFn('warn', `清空意见时解除行动账本关联失败 id=${r.id}: ${errorMessage(e)}`);
      }
    }
    return result;
  }

  function stats(options = {}) {
    const ts = resolveTs(nowFn, options.now);
    const rows = db.prepare('SELECT tier, status, notify_status, occurrences, memory_write_status, self_action_status FROM opinions').all();
    const byTier = {
      1: { total: 0, open: 0, new: 0 },
      2: { total: 0, open: 0, new: 0 },
      3: { total: 0, open: 0, new: 0 },
    };
    const byStatus = Object.fromEntries(OPINION_STATUSES.map((s) => [s, 0]));
    const byNotify = Object.fromEntries(NOTIFY_STATUSES.map((s) => [s, 0]));
    let open = 0;
    let totalOccurrences = 0;
    let memoryPending = 0;
    for (const r of rows) {
      if (byTier[r.tier]) {
        byTier[r.tier].total += 1;
        if (OPEN_STATUSES.includes(r.status)) byTier[r.tier].open += 1;
        if (r.status === 'new') byTier[r.tier].new += 1;
      }
      if (r.status in byStatus) byStatus[r.status] += 1;
      if (r.notify_status in byNotify) byNotify[r.notify_status] += 1;
      if (OPEN_STATUSES.includes(r.status)) open += 1;
      totalOccurrences += Number(r.occurrences) || 0;
      if (['pending', 'failed'].includes(r.memory_write_status) || ['pending', 'failed'].includes(r.self_action_status)) memoryPending += 1;
    }
    const bounds = localDayBounds(ts, cfg.timezone);
    const todayByTier = { 1: 0, 2: 0, 3: 0 };
    const todayRows = db.prepare('SELECT tier, COUNT(*) AS c FROM opinions WHERE created_at >= ? AND created_at < ? GROUP BY tier')
      .all(bounds.start, bounds.end);
    for (const r of todayRows) if (r.tier in todayByTier) todayByTier[r.tier] = r.c;
    const newTotal = todayByTier[1] + todayByTier[2] + todayByTier[3];
    return {
      total: rows.length,
      open,
      closed: rows.length - open,
      byTier,
      byStatus,
      byNotify,
      unreadByTier: { 1: byTier[1].new, 2: byTier[2].new, 3: byTier[3].new },
      unread: { 1: byTier[1].new, 2: byTier[2].new, 3: byTier[3].new },
      today: { date: dayString(ts, cfg.timezone), newTotal, newByTier: todayByTier },
      notifyFailed: byNotify.failed,
      notifyPending: byNotify.pending,
      notifyRateLimited: byNotify.rate_limited,
      memoryPending,
      totalOccurrences,
      generatedAt: ts,
    };
  }

  /** 幂等重试短期记忆/行动账本写入（每次只处理已挂 pending/failed 的行）。 */
  async function retryMemoryWrites(options = {}) {
    const ts = resolveTs(nowFn, options.now);
    const limitRaw = Number(options.limit ?? 50);
    const limit = Number.isFinite(limitRaw) ? Math.min(500, Math.max(1, Math.trunc(limitRaw))) : 50;
    const rows = db.prepare(`
      SELECT id FROM opinions
      WHERE memory_write_status IN ('pending','failed') OR self_action_status IN ('pending','failed')
      ORDER BY updated_at ASC LIMIT ?
    `).all(limit);
    const out = { processed: 0, memoryWritten: 0, actionWritten: 0, pending: 0, results: [] };
    for (const r of rows) {
      const before = getRow(r.id);
      if (!before) continue;
      const wasMemory = before.memory_write_status;
      const wasAction = before.self_action_status;
      await writeMemoryForRow(r.id, ts);
      const after = getRow(r.id);
      if (!after) continue;
      out.processed += 1;
      if (after.memory_write_status === 'written' && wasMemory !== 'written') out.memoryWritten += 1;
      if (after.self_action_status === 'written' && wasAction !== 'written') out.actionWritten += 1;
      if (['pending', 'failed'].includes(after.memory_write_status) || ['pending', 'failed'].includes(after.self_action_status)) out.pending += 1;
      out.results.push({
        id: r.id, memoryId: after.memory_id ?? null, memoryStatus: after.memory_write_status,
        selfActionStatus: after.self_action_status,
      });
    }
    return out;
  }

  /** 统计某次反思运行（reflection_run_id）写入的意见数。 */
  function countReflectionItems(runId) {
    const rows = db.prepare('SELECT tier, COUNT(*) AS c FROM opinions WHERE reflection_run_id = ? GROUP BY tier').all(String(runId));
    const tiers = { 1: 0, 2: 0, 3: 0 };
    let total = 0;
    for (const r of rows) {
      if (r.tier in tiers) tiers[r.tier] = r.c;
      total += r.c;
    }
    return { total, tiers };
  }

  /** 触发注入的 onReflectRequested 回调（设置页“立即反思一次”按钮的挂载点）。 */
  async function requestReflection(reason = 'manual', extra = {}) {
    if (typeof onReflectRequested !== 'function') {
      return { ok: false, code: 'NO_REFLECT_HANDLER', message: '未接入定时反思处理器' };
    }
    try {
      const result = await onReflectRequested(reason, extra);
      return { ok: true, requested: true, result: result ?? null };
    } catch (e) {
      logFn('warn', `触发反思失败: ${errorMessage(e)}`);
      return { ok: false, code: 'REFLECT_REQUEST_FAILED', message: errorMessage(e) };
    }
  }

  function setNotifier(next) { notifier = next ?? null; }
  function setMemoryWriter(next) { memoryWriter = next ?? null; }
  function setSelfActionWriter(next) { selfActionWriter = next ?? null; }
  function updateConfig(nextConfig) { cfg = resolveOpinionConfig(nextConfig ?? {}); return getConfig(); }
  function getConfig() { return structuredClone(cfg); }

  return {
    db,
    submit,
    processNotificationRetries,
    resendNotification,
    retryMemoryWrites,
    list,
    get,
    updateStatus,
    setTier,
    reply,
    archive,
    delete: deleteOpinion,
    clear,
    stats,
    countReflectionItems,
    requestReflection,
    setNotifier,
    setMemoryWriter,
    setSelfActionWriter,
    updateConfig,
    getConfig,
  };
}
