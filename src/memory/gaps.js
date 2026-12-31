// 记忆缺口清单（设计 ⑦）：把“她没想起来 / 不知道 / 档案里没有”的时刻记下来，变成可跟进的清单。
// 只记录缺口，不瞎编填坑：搜索落空自动记（限速）、模型主动上报、空槽位、存疑记忆、身份未知。
// 三个出口：设置页列表（listGaps）、目的机制按需问（purposeCandidates）、轻量内联提示（inlineHintBlock）。
import { memoryConfig } from './defaults.js';
import { newId, hashText, toJson, truncateText, safeJsonParse, clamp } from '../util.js';
import { transaction } from '../db.js';
import { isOwnerPrivateScene, platformFromScene, parseMemoryRow } from './core-utils.js';

const DAY = 86400000;
const HOUR = 3600000;

/** 合法缺口类型。 */
export const GAP_TYPES = Object.freeze(['missing_memory', 'unknown_answer', 'empty_slot', 'identity_unknown', 'stale_memory']);
const GAP_TYPE_SET = new Set(GAP_TYPES);

/** 允许触发“搜索落空自动记录”的检索 scope 标记。 */
const MISS_SCOPE_TOKENS = new Set(['memory', 'permanent', 'owner', 'daily', 'all']);

/** 核心档案槽位：空槽位 / 被问到时 importance 额外 +coreProfile。 */
const CORE_SLOT_PATTERN = /^(identity\.(birthday|real_name|city|occupation)|likes|dislikes|foods\.(like|dislike)|hobbies|habits|pets|goals|important_dates|important_people)$/;

const SLOT_LABELS = Object.freeze({
  'identity.birthday': '生日', 'identity.real_name': '真实姓名', 'identity.city': '常住地',
  'identity.occupation': '职业/学校', 'identity.contact': '联系方式',
  likes: '喜欢的东西', dislikes: '讨厌的东西', 'foods.like': '爱吃的', 'foods.dislike': '不爱吃的',
  hobbies: '爱好', habits: '作息/习惯', pets: '宠物', important_people: '重要的人',
  important_dates: '重要日期', goals: '愿望/目标',
});

/** 关键词切分时的停用词（中文二元组 / 英文）。 */
const STOP_TOKENS = new Set([
  '什么', '怎么', '哪个', '哪些', '哪里', '为什么', '是不是', '有没有', '多少', '时候',
  '我们', '你们', '他们', '她们', '这个', '那个', '一下', '可以', '知道', '记得', '关于',
  '的是', '是什', '么的', '东西', '主人', '一个', '不是', '就是', '还是', '没有', '自己',
  '喜欢', '欢的', '最喜', '的电', '影是',
  'the', 'is', 'are', 'what', 'who', 'how', 'my', 'your', 'about', 'and', 'for', 'of', 'to', 'in', 'on',
]);

/** 归一化问题文本：NFKC、小写、去空白与标点符号（用于去重键，保证稳定）。 */
export function normalizeQuestion(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

function isOwnerAsk(askedBy, ownerId) {
  const v = String(askedBy ?? '').trim();
  if (!v) return false;
  const low = v.toLowerCase();
  if (low === 'owner' || low === 'ent_owner' || low === 'master' || v === '主人') return true;
  return !!ownerId && low === String(ownerId).toLowerCase();
}

function normalizeAskedBy(v, ownerId) {
  if (v === undefined || v === null || String(v).trim() === '') return '?';
  const s = String(v).trim();
  if (isOwnerAsk(s, ownerId)) return ownerId || 'ent_owner';
  return s.slice(0, 120);
}

function normalizeTargetEntity(v, ownerId) {
  const s = String(v ?? '').trim();
  if (!s) return ownerId || 'ent_owner';
  if (isOwnerAsk(s, ownerId)) return ownerId || 'ent_owner';
  return s.slice(0, 120);
}

function isCoreSlot(slotKey) {
  return !!slotKey && CORE_SLOT_PATTERN.test(String(slotKey));
}

/** 关键词集合：英文/数字词（≥2 字符）+ 中文二元组，去掉停用词。 */
export function keywordSet(text) {
  const s = String(text ?? '').normalize('NFKC').toLowerCase();
  const out = new Set();
  for (const m of s.matchAll(/[a-z0-9]{2,}/g)) {
    if (!STOP_TOKENS.has(m[0])) out.add(m[0]);
  }
  for (const m of s.matchAll(/[\p{Script=Han}]+/gu)) {
    const run = m[0];
    for (let i = 0; i < run.length - 1; i++) {
      const bg = run.slice(i, i + 2);
      if (!STOP_TOKENS.has(bg)) out.add(bg);
    }
  }
  return out;
}

/** 去重键：hash(gap_type + target_entity + 归一化 question/slot_key)。 */
export function computeGapKey({ gapType, targetEntity, question, slotKey }) {
  const slotBased = slotKey && String(gapType) === 'empty_slot';
  const basis = slotBased ? normalizeQuestion(slotKey) : (normalizeQuestion(question) || normalizeQuestion(slotKey));
  return hashText(`${gapType}|${targetEntity || 'ent_owner'}|${basis}`, 32);
}

/** 默认可见性：按场景（owner 私有 owner、公开群 local、qzone shared、bili platform:bili）。 */
export function defaultGapVisibility(sceneKey, full) {
  const sc = String(sceneKey || '');
  if (isOwnerPrivateScene(sc, full)) return 'owner';
  const plat = platformFromScene(sc);
  if (plat === 'qzone') return 'shared';
  if (plat === 'bili') return 'platform:bili';
  return 'local';
}

/** gap 在给定场景下是否可见（不跨场景注入）。 */
export function visibilityAllowsGap(gap, sceneKey, full) {
  const sc = String(sceneKey || '');
  if (!gap || !sc) return false;
  if (gap.sensitive) return String(gap.scene_key || '') === sc;
  const vis = String(gap.visibility || 'local');
  if (vis === 'owner') return isOwnerPrivateScene(sc, full);
  if (vis === 'local') return String(gap.scene_key || '') === sc;
  if (vis === 'shared') return true;
  if (vis.startsWith('platform:')) return platformFromScene(sc) === vis.slice('platform:'.length);
  return false;
}

function parseGapRow(row) {
  if (!row) return null;
  return {
    ...row,
    sensitive: !!row.sensitive,
    contextEventIds: safeJsonParse(row.context_event_ids_json, []) || [],
  };
}

function uniqueStrings(list) {
  const out = [];
  const seen = new Set();
  for (const v of (Array.isArray(list) ? list : [list])) {
    if (v === undefined || v === null) continue;
    const s = String(v);
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

export function createGapsService({ db, config = {}, logger = null, now = () => Date.now(), memory = null, slots = null } = {}) {
  if (!db) throw new Error('createGapsService 需要 db（DatabaseSync）');
  const nowMs = () => (typeof now === 'function' ? Number(now()) : Number(now));
  const mc = () => {
    if (memory && typeof memory.memoryConfig === 'function') {
      try { return memory.memoryConfig(); } catch { /* 落到本地配置 */ }
    }
    if (config && typeof config === 'object' && config.memory && typeof config.memory === 'object') return memoryConfig(config);
    return memoryConfig({ memory: config && typeof config === 'object' ? config : {} });
  };
  const gapCfg = () => mc().gaps || {};
  const ownerId = () => mc().entities?.ownerEntityId || 'ent_owner';

  const resolveNow = (input) => {
    if (input === undefined || input === null) return nowMs();
    if (typeof input === 'number') return Number.isFinite(input) ? input : nowMs();
    if (typeof input === 'function') return Number(input());
    if (typeof input === 'object') {
      const n = input.now;
      if (typeof n === 'function') return Number(n());
      if (n !== undefined && n !== null && Number.isFinite(Number(n))) return Number(n);
      return nowMs();
    }
    return nowMs();
  };

  function insertRow(table, obj) {
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined);
    const sql = `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`;
    return db.prepare(sql).run(...keys.map((k) => obj[k]));
  }

  function resolveSlots() {
    return slots || memory?.ownerSlots || memory?.slots || null;
  }

  function slotLabel(slotKey) {
    try {
      const svc = resolveSlots();
      const def = svc && typeof svc.getSlotDef === 'function' ? svc.getSlotDef(slotKey) : null;
      if (def && def.label) return String(def.label);
    } catch { /* 忽略，走内置表 */ }
    return SLOT_LABELS[slotKey] || slotKey;
  }

  // ── importance ───────────────────────────────────────────────────────
  /**
   * 规则：基础 .3；主人问 +.3；重复≥2 +.15；核心档案槽位 +.15；显式 importance 取较大值；敏感上限 .4；夹 0~1。
   */
  function computeImportance({ askedBy, occurrences = 1, slotKey = null, sensitive = false, explicit = undefined } = {}) {
    const imp = gapCfg().importance || {};
    const base = Number.isFinite(Number(imp.base)) ? Number(imp.base) : 0.3;
    const ownerAsked = Number.isFinite(Number(imp.ownerAsked)) ? Number(imp.ownerAsked) : 0.3;
    const repeated = Number.isFinite(Number(imp.repeated)) ? Number(imp.repeated) : 0.15;
    const coreProfile = Number.isFinite(Number(imp.coreProfile)) ? Number(imp.coreProfile) : 0.15;
    const sensitiveCap = Number.isFinite(Number(imp.sensitiveCap)) ? Number(imp.sensitiveCap) : 0.4;
    let score = base;
    if (isOwnerAsk(askedBy, ownerId())) score += ownerAsked;
    if (Number(occurrences) >= 2) score += repeated;
    if (isCoreSlot(slotKey)) score += coreProfile;
    const ex = explicit === undefined || explicit === null || explicit === '' ? NaN : Number(explicit);
    if (Number.isFinite(ex)) score = Math.max(score, ex);
    if (sensitive) score = Math.min(score, sensitiveCap);
    return Math.round(clamp(score, 0, 1) * 10000) / 10000;
  }

  // ── open 上限裁剪 ────────────────────────────────────────────────────
  function trimOpen(nowV) {
    const max = Math.max(1, Number(gapCfg().maxOpen ?? 200) || 200);
    const rows = db.prepare(`SELECT id FROM memory_gaps WHERE status = 'open'
      ORDER BY importance DESC, COALESCE(last_seen_at, updated_at, created_at) DESC, created_at ASC`).all();
    if (rows.length <= max) return 0;
    const overflow = rows.slice(max);
    const stmt = db.prepare(`UPDATE memory_gaps SET status = 'expired', updated_at = ?,
      resolution_note = COALESCE(resolution_note, ?) WHERE id = ? AND status = 'open'`);
    for (const r of overflow) stmt.run(nowV, '超出 open 上限，自动归档', r.id);
    return overflow.length;
  }

  // ── 查询 ─────────────────────────────────────────────────────────────
  function getGap(id) {
    const row = db.prepare('SELECT * FROM memory_gaps WHERE id = ?').get(String(id ?? ''));
    return parseGapRow(row);
  }

  function listGaps({ status = 'open', targetEntity, since, limit = 100, includeSensitive = true } = {}) {
    const where = []; const params = [];
    if (status && status !== 'all') { where.push('status = ?'); params.push(String(status)); }
    if (targetEntity) { where.push('target_entity = ?'); params.push(String(targetEntity)); }
    if (since !== undefined && since !== null && Number.isFinite(Number(since))) {
      where.push('COALESCE(last_seen_at, created_at) >= ?'); params.push(Number(since));
    }
    if (includeSensitive === false) where.push('sensitive = 0');
    const lim = Math.max(1, Math.min(500, Number(limit) || 100));
    const sql = `SELECT * FROM memory_gaps ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY importance DESC, COALESCE(last_seen_at, updated_at, created_at) DESC LIMIT ?`;
    return db.prepare(sql).all(...params, lim).map(parseGapRow);
  }

  // ── 写入：记录缺口（gap_key 去重）──────────────────────────────────────
  function recordGap(args = {}) {
    const gcfg = gapCfg();
    if (gcfg.enabled === false) return { ok: false, code: 'disabled', error: '记忆缺口已关闭' };
    const nowV = resolveNow(args);
    const oid = ownerId();
    const gapType = String(args.gapType ?? args.gap_type ?? 'missing_memory');
    if (!GAP_TYPE_SET.has(gapType)) return { ok: false, code: 'invalid_gap_type', error: `未知缺口类型：${gapType}` };

    const slotKeyRaw = args.slotKey ?? args.slot_key ?? null;
    const slotKey = slotKeyRaw === null || slotKeyRaw === undefined || String(slotKeyRaw).trim() === ''
      ? null : String(slotKeyRaw).trim().slice(0, 80);

    let rawQuestion = String(args.question ?? '').replace(/\s+/g, ' ').trim();
    if (!rawQuestion) {
      if (!slotKey) return { ok: false, code: 'invalid_question', error: '缺口问题不能为空' };
      rawQuestion = `还不知道「${slotKey}」`;
    }
    const question = truncateText(rawQuestion, 200);
    const targetEntity = normalizeTargetEntity(args.targetEntity ?? args.target_entity, oid);
    const sceneKey = String(args.sceneKey ?? args.scene_key ?? '').trim();
    const askedByEntity = normalizeAskedBy(args.askedByEntity ?? args.asked_by_entity, oid);
    const sensitive = args.sensitive === true || args.sensitive === 1 || args.sensitive === '1';
    const ctxIds = uniqueStrings(Array.isArray(args.contextEventIds) ? args.contextEventIds
      : (Array.isArray(args.context_event_ids) ? args.context_event_ids : (args.contextEventIds ?? args.context_event_ids ?? [])));
    const gapKey = computeGapKey({ gapType, targetEntity, question, slotKey });

    const existing = db.prepare('SELECT * FROM memory_gaps WHERE gap_key = ?').get(gapKey);
    if (existing) {
      const occurrences = Number(existing.occurrences || 1) + 1;
      const sensitiveNew = existing.sensitive || sensitive ? 1 : 0;
      const prevAsked = existing.asked_by_entity || '?';
      const askedNew = isOwnerAsk(prevAsked, oid) ? prevAsked : askedByEntity;
      const computed = computeImportance({
        askedBy: askedNew, occurrences, slotKey: slotKey || existing.slot_key,
        sensitive: !!sensitiveNew, explicit: args.importance,
      });
      // importance 只增不减；敏感上限仍生效
      let importance = Math.max(Number(existing.importance || 0), computed);
      if (sensitiveNew) {
        const cap = Number(gapCfg().importance?.sensitiveCap ?? 0.4);
        importance = Math.min(importance, Number.isFinite(cap) ? cap : 0.4);
      }
      importance = Math.round(clamp(importance, 0, 1) * 10000) / 10000;
      const mergedCtx = uniqueStrings([
        ...(safeJsonParse(existing.context_event_ids_json, []) || []), ...ctxIds,
      ]);
      const upd = {
        occurrences,
        last_seen_at: nowV,
        importance,
        asked_by_entity: askedNew,
        sensitive: sensitiveNew,
        context_event_ids_json: toJson(mergedCtx, []),
        updated_at: nowV,
      };
      if (slotKey && !existing.slot_key) upd.slot_key = slotKey;
      if (!existing.scene_key && sceneKey) upd.scene_key = sceneKey;
      if (!existing.visibility) upd.visibility = String(args.visibility || defaultGapVisibility(sceneKey, mc()));
      if (existing.status === 'expired') upd.status = 'open';
      const keys = Object.keys(upd);
      db.prepare(`UPDATE memory_gaps SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
        .run(...keys.map((k) => upd[k]), existing.id);
      return {
        ok: true, deduped: true, gapKnown: true, occurrence: occurrences,
        id: existing.id, gap: getGap(existing.id),
      };
    }

    const id = newId('gap');
    const importance = computeImportance({
      askedBy: askedByEntity, occurrences: 1, slotKey, sensitive, explicit: args.importance,
    });
    const visibility = String(args.visibility || defaultGapVisibility(sceneKey, mc()));
    let trimmed = 0;
    transaction(db, () => {
      insertRow('memory_gaps', {
        id, gap_key: gapKey, gap_type: gapType, question, slot_key: slotKey,
        target_entity: targetEntity, scene_key: sceneKey, asked_by_entity: askedByEntity,
        context_event_ids_json: toJson(ctxIds, []), occurrences: 1, importance,
        status: 'open', resolution_memory_id: null, resolution_note: null,
        first_seen_at: nowV, last_seen_at: nowV, last_asked_at: null,
        sensitive: sensitive ? 1 : 0, visibility, created_at: nowV, updated_at: nowV,
      });
      trimmed = trimOpen(nowV);
    });
    return {
      ok: true, deduped: false, gapKnown: false, occurrence: 1, id, trimmed,
      gap: getGap(id),
    };
  }

  // ── 搜索落空（自动）───────────────────────────────────────────────────
  function scopeQualifies(scope) {
    if (scope === undefined || scope === null || scope === '') return true; // 检索默认 scope=all
    const tokens = Array.isArray(scope) ? scope : String(scope).toLowerCase().split(/[\s,+/|;]+/);
    return tokens.some((t) => MISS_SCOPE_TOKENS.has(String(t).trim().toLowerCase()));
  }

  function searchMissInfo({ items, minScore, scope } = {}) {
    if (!scopeQualifies(scope)) return { miss: false, reason: 'scope', hits: 0, maxScore: 0 };
    const list = Array.isArray(items) ? items : (Array.isArray(items?.items) ? items.items : []);
    let maxScore = 0;
    for (const it of list) {
      const s = Number(it && typeof it === 'object' ? (it.score ?? it.relevance ?? it.finalScore ?? 0) : it);
      if (Number.isFinite(s) && s > maxScore) maxScore = s;
    }
    const gcfg = gapCfg();
    const th = minScore !== undefined && minScore !== null && Number.isFinite(Number(minScore))
      ? Number(minScore) : Number(gcfg.captureMinScore ?? 0.35);
    const hits = list.length;
    if (hits > 0 && maxScore >= th) return { miss: false, reason: 'hits_found', hits, maxScore, threshold: th };
    return { miss: true, reason: hits === 0 ? 'no_hits' : 'below_min_score', hits, maxScore, threshold: th };
  }

  function recordSearchMiss(args = {}) {
    const gcfg = gapCfg();
    const nowV = resolveNow(args);
    if (gcfg.enabled === false) return { ok: false, captured: false, gapKnown: false, reason: 'disabled' };
    if (gcfg.captureOnMiss === false) return { ok: true, captured: false, gapKnown: false, reason: 'disabled' };
    const q = String(args.query ?? '').replace(/\s+/g, ' ').trim();
    if (!q) return { ok: true, captured: false, gapKnown: false, reason: 'empty_query' };
    const info = searchMissInfo({ items: args.items, minScore: args.minScore ?? args.min_score, scope: args.scope });
    if (!info.miss) {
      return {
        ok: true, captured: false, gapKnown: false, reason: info.reason,
        hits: info.hits, maxScore: info.maxScore, threshold: info.threshold,
      };
    }
    const full = mc();
    const sc = String(args.sceneKey ?? args.scene_key ?? '').trim();
    const oid = ownerId();
    const askedBy = args.askedByEntity ?? args.asked_by_entity
      ?? (isOwnerPrivateScene(sc, full) ? oid : '?');
    const target = normalizeTargetEntity(args.targetEntity ?? args.target_entity, oid);
    const question = truncateText(q, 200);
    const gapKey = computeGapKey({ gapType: 'missing_memory', targetEntity: target, question, slotKey: null });
    const existing = db.prepare('SELECT * FROM memory_gaps WHERE gap_key = ?').get(gapKey);
    if (existing) {
      const res = recordGap({
        gapType: 'missing_memory', question, targetEntity: target, sceneKey: sc,
        askedByEntity: askedBy, contextEventIds: args.contextEventIds ?? args.context_event_ids,
        now: nowV,
      });
      return { ...res, captured: true, reason: 'duplicate_occurrence', hits: info.hits, maxScore: info.maxScore };
    }
    // 速率限制只针对“新 gap”：每场景每小时 / 全局每天
    const perHour = Math.max(0, Number(gcfg.perScenePerHour ?? 3));
    const perDay = Math.max(0, Number(gcfg.dailyAutoMax ?? 30));
    if (perHour > 0) {
      const row = db.prepare('SELECT COUNT(*) AS c FROM memory_gaps WHERE scene_key = ? AND created_at >= ? AND created_at <= ?')
        .get(sc, nowV - HOUR, nowV);
      if (Number(row?.c || 0) >= perHour) {
        return { ok: true, captured: false, gapKnown: false, reason: 'rate_limited', limit: 'scene_hour', hits: info.hits, maxScore: info.maxScore };
      }
    }
    if (perDay > 0) {
      const row = db.prepare('SELECT COUNT(*) AS c FROM memory_gaps WHERE created_at >= ? AND created_at <= ?')
        .get(nowV - DAY, nowV);
      if (Number(row?.c || 0) >= perDay) {
        return { ok: true, captured: false, gapKnown: false, reason: 'rate_limited', limit: 'day', hits: info.hits, maxScore: info.maxScore };
      }
    }
    const res = recordGap({
      gapType: 'missing_memory', question, targetEntity: target, sceneKey: sc,
      askedByEntity: askedBy, contextEventIds: args.contextEventIds ?? args.context_event_ids, now: nowV,
    });
    return { ...res, captured: res.ok === true, hits: info.hits, maxScore: info.maxScore };
  }

  /** memory_search 返回后的钩子：结果为空/低于阈值时记录缺口。 */
  function onSearchResult(args = {}) {
    return recordSearchMiss({
      query: args.query ?? args.q,
      scope: args.scope,
      items: args.items ?? args.result?.items,
      sceneKey: args.sceneKey ?? args.scene_key,
      askedByEntity: args.askedByEntity ?? args.asked_by_entity,
      minScore: args.minScore ?? args.min_score,
      targetEntity: args.targetEntity ?? args.target_entity,
      contextEventIds: args.contextEventIds ?? args.context_event_ids,
      now: args.now,
    });
  }

  // ── 模型主动上报（memory_note_gap 工具）───────────────────────────────
  function noteGap(args = {}) {
    const gcfg = gapCfg();
    if (gcfg.enabled === false) return { ok: false, code: 'disabled', error: '记忆缺口已关闭' };
    if (gcfg.noteTool === false) return { ok: false, code: 'disabled', error: '缺口上报工具已关闭' };
    const rawQuestion = String(args.question ?? '').replace(/\s+/g, ' ').trim();
    if (!rawQuestion) return { ok: false, code: 'invalid_question', error: 'question 不能为空' };
    if (args.gapType !== undefined && args.gapType !== null && args.gapType !== ''
      && !GAP_TYPE_SET.has(String(args.gapType))) {
      return { ok: false, code: 'invalid_gap_type', error: `未知缺口类型：${args.gapType}` };
    }
    const oid = ownerId();
    const gapType = args.gapType ? String(args.gapType) : 'missing_memory';
    const targetEntity = normalizeTargetEntity(args.targetEntity ?? args.target_entity ?? args.target, oid);
    const slotKey = args.slotKey ?? args.slot_key ?? null;
    const res = recordGap({
      gapType,
      question: truncateText(rawQuestion, 200),
      slotKey,
      targetEntity,
      sceneKey: args.sceneKey ?? args.scene_key ?? 'manual:owner',
      askedByEntity: args.askedByEntity ?? args.asked_by ?? oid,
      importance: args.importance,
      sensitive: args.sensitive,
      visibility: args.visibility,
      contextEventIds: args.contextEventIds ?? args.context_event_ids ?? (args.eventId ? [args.eventId] : undefined),
      now: args.now,
    });
    return res;
  }

  // ── 空槽位 / 存疑记忆 / 身份未知 ──────────────────────────────────────
  function recordEmptySlot(args = {}) {
    const gcfg = gapCfg();
    if (gcfg.enabled === false) return { ok: false, code: 'disabled', error: '记忆缺口已关闭' };
    if (gcfg.emptySlot === false) return { ok: true, skipped: true, code: 'disabled', reason: 'empty_slot_disabled' };
    const slotKey = String(args.slotKey ?? args.slot_key ?? '').trim();
    if (!slotKey) return { ok: false, code: 'invalid_slot_key', error: '需要 slotKey' };
    const nowV = resolveNow(args);
    try {
      const filled = db.prepare(`SELECT 1 AS x FROM owner_profile_slots WHERE slot_key = ? AND status = 'active'
        AND (valid_to IS NULL OR valid_to = 0 OR valid_to > ?) LIMIT 1`).get(slotKey, nowV);
      if (filled) return { ok: true, skipped: true, reason: 'slot_filled', slotKey };
    } catch { /* 表不存在等忽略，按空槽位记录 */ }
    const oid = ownerId();
    const targetEntity = normalizeTargetEntity(args.targetEntity ?? args.target_entity, oid);
    const label = slotLabel(slotKey);
    const who = targetEntity === oid ? '主人' : targetEntity;
    const question = String(args.question ?? `${who}的「${label}」还不知道是什么`).replace(/\s+/g, ' ').trim().slice(0, 200);
    return recordGap({
      ...args,
      gapType: 'empty_slot',
      question,
      slotKey,
      targetEntity,
      sceneKey: args.sceneKey ?? args.scene_key ?? 'manual:owner',
      askedByEntity: args.askedByEntity ?? args.asked_by_entity ?? oid,
      now: nowV,
    });
  }

  function loadMemoryRow(memoryId) {
    try {
      if (memory && typeof memory.getMemory === 'function') {
        const m = memory.getMemory(memoryId);
        if (m) return m;
      }
    } catch { /* 走 DB */ }
    const row = db.prepare('SELECT * FROM memories WHERE id = ?').get(String(memoryId));
    return row ? parseMemoryRow(row) : null;
  }

  function recordStaleMemory(args = {}) {
    const oid = ownerId();
    const memoryId = String(args.memoryId ?? args.memory_id ?? '').trim();
    if (!memoryId) return { ok: false, code: 'invalid_memory_id', error: '需要 memoryId' };
    const mem = loadMemoryRow(memoryId);
    if (!mem) return { ok: false, code: 'not_found', error: `记忆不存在：${memoryId}` };
    const title = truncateText(String(mem.title || mem.content || '').replace(/\s+/g, ' ').trim(), 60) || memoryId;
    const question = String(args.question ?? `这条记忆不太确定，要不要问主人确认：「${title}」`).replace(/\s+/g, ' ').trim().slice(0, 200);
    const slotKey = args.slotKey ?? args.slot_key ?? mem.details?.slotKey ?? mem.details?.slot_key ?? mem.metadata?.slotKey ?? mem.slot_key ?? null;
    const targetEntity = normalizeTargetEntity(args.targetEntity ?? args.target_entity ?? mem.subject_entity, oid);
    return recordGap({
      ...args,
      gapType: 'stale_memory',
      question,
      slotKey,
      targetEntity,
      sceneKey: args.sceneKey ?? args.scene_key ?? 'manual:owner',
      askedByEntity: args.askedByEntity ?? args.asked_by_entity ?? oid,
      now: resolveNow(args),
    });
  }

  function recordIdentityUnknown(args = {}) {
    const oid = ownerId();
    const name = String(args.name ?? args.personName ?? '').trim();
    const entityId = args.entityId ?? args.targetEntity ?? args.target_entity ?? null;
    if (!name && !entityId) return { ok: false, code: 'invalid_identity', error: '需要 name 或 entityId' };
    const targetEntity = entityId
      ? normalizeTargetEntity(entityId, oid)
      : `unknown:${hashText(normalizeQuestion(name), 8)}`;
    const question = String(args.question ?? `「${name || entityId}」是谁、和主人是什么关系，还不清楚`).replace(/\s+/g, ' ').trim().slice(0, 200);
    return recordGap({
      ...args,
      gapType: 'identity_unknown',
      question,
      slotKey: args.slotKey ?? args.slot_key ?? null,
      targetEntity,
      sceneKey: args.sceneKey ?? args.scene_key ?? 'manual:owner',
      askedByEntity: args.askedByEntity ?? args.asked_by_entity ?? '?',
      now: resolveNow(args),
    });
  }

  // ── 生命周期操作 ──────────────────────────────────────────────────────
  function markAsked(id, nowArg) {
    const gap = getGap(id);
    if (!gap) return { ok: false, code: 'not_found', error: '缺口不存在' };
    if (gap.status !== 'open' && gap.status !== 'asking') {
      return { ok: false, code: 'invalid_status', error: `当前状态不可标记为 asking：${gap.status}`, gap };
    }
    const nowV = resolveNow(nowArg);
    db.prepare("UPDATE memory_gaps SET status = 'asking', last_asked_at = ?, updated_at = ? WHERE id = ?")
      .run(nowV, nowV, gap.id);
    return { ok: true, gap: getGap(gap.id) };
  }

  function dismissGap(id, by = 'owner') {
    const gap = getGap(id);
    if (!gap) return { ok: false, code: 'not_found', error: '缺口不存在' };
    const nowV = nowMs();
    const note = truncateText(`由 ${String(by || 'owner')} 忽略`, 200);
    db.prepare("UPDATE memory_gaps SET status = 'dismissed', resolution_note = ?, updated_at = ? WHERE id = ?")
      .run(note, nowV, gap.id);
    return { ok: true, gap: getGap(gap.id) };
  }

  function deleteGap(id) {
    const gap = getGap(id);
    if (!gap) return { ok: true, deleted: false, notFound: true, id };
    db.prepare('DELETE FROM memory_gaps WHERE id = ?').run(gap.id);
    return { ok: true, deleted: true, id: gap.id };
  }

  function reopenGap(id) {
    const gap = getGap(id);
    if (!gap) return { ok: false, code: 'not_found', error: '缺口不存在' };
    const nowV = nowMs();
    // 保留 last_asked_at：重开后仍受目的机制冷却约束
    db.prepare(`UPDATE memory_gaps SET status = 'open', resolution_memory_id = NULL, resolution_note = NULL,
      updated_at = ? WHERE id = ?`).run(nowV, gap.id);
    return { ok: true, gap: getGap(gap.id) };
  }

  function tick({ now: nowArg } = {}) {
    const gcfg = gapCfg();
    if (gcfg.enabled === false) return { ok: true, expired: 0, trimmed: 0, disabled: true };
    const nowV = resolveNow({ now: nowArg });
    const days = Math.max(1, Number(gcfg.expireDays ?? 90) || 90);
    const cutoff = nowV - days * DAY;
    const r = db.prepare(`UPDATE memory_gaps SET status = 'expired', updated_at = ?
      WHERE status IN ('open', 'asking') AND COALESCE(last_seen_at, updated_at, created_at) < ?`).run(nowV, cutoff);
    let trimmed = 0;
    transaction(db, () => { trimmed = trimOpen(nowV); });
    return { ok: true, expired: Number(r.changes || 0), trimmed };
  }

  // ── 解答（写槽位 / 写 fact，失败不改状态）──────────────────────────────
  function answerGap({ id, answer, slotKey, memoryInput, answeredBy = 'owner', now: nowArg, note } = {}) {
    const gap = getGap(id);
    if (!gap) return { ok: false, code: 'not_found', error: '缺口不存在' };
    if (gap.status === 'answered') return { ok: false, code: 'already_answered', error: '该缺口已经回答过了', gap };
    const ansText = String(answer ?? '').trim();
    if (!ansText) return { ok: false, code: 'invalid_answer', error: '答案不能为空', gap };
    const nowV = resolveNow({ now: nowArg });
    const oid = ownerId();
    const effSlotKey = String(slotKey ?? gap.slot_key ?? '').trim() || null;
    const slotsSvc = resolveSlots();
    const mi = memoryInput && typeof memoryInput === 'object' ? memoryInput : {};

    return transaction(db, () => {
      let slotResult = null;
      let memResult = null;
      if (effSlotKey && slotsSvc && typeof slotsSvc.setSlot === 'function') {
        const opts = {
          slotKey: effSlotKey, value: ansText, attribution: 'owner_self', ownerConfirmed: true,
          validFrom: nowV, confidence: 1, note: `gap:${gap.id}`,
        };
        let res = slotsSvc.setSlot(opts);
        if ((!res || typeof res !== 'object') && slotsSvc.setSlot.length >= 2) {
          // 兼容 setSlot(slotKey, value, opts) 位置参数签名
          res = slotsSvc.setSlot(effSlotKey, ansText, {
            attribution: 'owner_self', ownerConfirmed: true, validFrom: nowV, confidence: 1, note: `gap:${gap.id}`,
          });
        } else if (res && typeof res === 'object' && res.ok === false && res.code === 'invalid_args') {
          res = slotsSvc.setSlot(effSlotKey, ansText, {
            attribution: 'owner_self', ownerConfirmed: true, validFrom: nowV, confidence: 1, note: `gap:${gap.id}`,
          });
        }
        if (!res || res.ok !== true || res.pending === true) {
          return {
            ok: false, code: res?.code || 'slot_write_failed',
            error: res?.error || '槽位写入失败', gap,
          };
        }
        slotResult = res.slot || res;
      } else {
        if (!memory || typeof memory.addManual !== 'function') {
          return { ok: false, code: 'memory_unavailable', error: '记忆服务不可用', gap };
        }
        const title = String(mi.title || truncateText(String(gap.question || ansText).replace(/\s+/g, ' ').trim(), 80) || '主人补充的答案')
          .replace(/\s+/g, ' ').trim().slice(0, 120);
        const subjectEntity = gap.target_entity && String(gap.target_entity) !== oid ? String(gap.target_entity) : oid;
        const details = {
          ...(mi.details && typeof mi.details === 'object' ? mi.details : {}),
          gapId: gap.id, gapType: gap.gap_type, slotKey: effSlotKey, answeredBy,
        };
        const input = {
          ...mi,
          kind: mi.kind || 'fact',
          title,
          content: String(mi.content || ansText),
          attribution: 'owner_self',
          ownerConfirmed: true,
          visibility: mi.visibility || 'owner',
          confidence: 1,
          details,
          subjectEntity,
          importance: mi.importance !== undefined ? mi.importance : Math.max(0.6, Number(gap.importance || 0)),
        };
        memResult = memory.addManual(input);
        if (!memResult || !memResult.id) return { ok: false, code: 'write_failed', error: '写入记忆失败', gap };
      }

      const resolutionId = slotResult
        ? (slotResult.memory_id || slotResult.memoryId || slotResult.id || null)
        : memResult.id;
      const noteText = truncateText(String(note ?? `由 ${String(answeredBy || 'owner')} 回答：${ansText}`).replace(/\s+/g, ' ').trim(), 200);
      db.prepare(`UPDATE memory_gaps SET status = 'answered', resolution_memory_id = ?, resolution_note = ?,
        updated_at = ? WHERE id = ?`).run(resolutionId || null, noteText, nowV, gap.id);
      return { ok: true, gap: getGap(gap.id), memory: memResult || null, slot: slotResult || null };
    });
  }

  // ── 自动解决：新记忆 / 槽位与 open gap 规则匹配 ─────────────────────────
  function autoResolveForMemory(memoryId, { now: nowArg } = {}) {
    const gcfg = gapCfg();
    if (gcfg.enabled === false || gcfg.autoResolve === false) return 0;
    const nowV = resolveNow({ now: nowArg });
    const memId = String(memoryId ?? '');
    if (!memId) return 0;
    const mem = loadMemoryRow(memId);
    if (!mem) return 0;
    const details = mem.details || {};
    const meta = mem.metadata || {};
    const memSlotKeys = new Set();
    for (const v of [details.slotKey, details.slot_key, mem.slot_key, meta.slotKey, meta.slot_key]) {
      if (v !== undefined && v !== null && String(v).trim() !== '') memSlotKeys.add(String(v).trim());
    }
    try {
      for (const r of db.prepare('SELECT slot_key FROM owner_profile_slots WHERE memory_id = ?').all(memId)) {
        if (r?.slot_key) memSlotKeys.add(String(r.slot_key));
      }
    } catch { /* 忽略 */ }
    const text = [mem.title, mem.content, details.value, ...(Array.isArray(mem.topics) ? mem.topics : [])]
      .filter(Boolean).map(String).join(' ');
    const memTokens = keywordSet(text);
    const rows = db.prepare("SELECT * FROM memory_gaps WHERE status IN ('open', 'asking')").all().map(parseGapRow);
    let resolved = 0;
    for (const gap of rows) {
      let matched = false;
      let reason = '';
      if (details.gapId && String(details.gapId) === gap.id) {
        matched = true; reason = 'gapId';
      } else if (gap.slot_key && memSlotKeys.has(String(gap.slot_key))) {
        matched = true; reason = 'slotKey';
      } else if (gap.target_entity && mem.subject_entity
        && String(gap.target_entity) === String(mem.subject_entity)) {
        const qTokens = keywordSet(gap.question || '');
        let overlap = 0;
        for (const t of qTokens) if (memTokens.has(t)) overlap++;
        if (overlap >= 2) { matched = true; reason = `keywords:${overlap}`; }
      }
      if (!matched) continue;
      const r = db.prepare(`UPDATE memory_gaps SET status = 'answered', resolution_memory_id = ?, resolution_note = ?,
        updated_at = ? WHERE id = ? AND status IN ('open', 'asking')`)
        .run(memId, truncateText(`由新记忆自动匹配（${reason}）`, 200), nowV, gap.id);
      if (Number(r.changes || 0)) resolved++;
    }
    return resolved;
  }

  // ── 出口 C：轻量内联提示（默认关；仅主人 1:1 场景，≤1 条，≤80 字）────────
  function isOwnerPerson(currentPerson) {
    if (!currentPerson) return false;
    const oid = ownerId();
    if (typeof currentPerson === 'string') return currentPerson === oid || currentPerson === 'owner';
    if (typeof currentPerson === 'object') {
      if (currentPerson.isOwner === true || currentPerson.is_owner === true || currentPerson.role === 'owner') return true;
      for (const k of ['entityId', 'entity_id', 'id', 'personId', 'person_id']) {
        const v = currentPerson[k];
        if (v && (String(v) === oid || String(v) === 'owner')) return true;
      }
    }
    return false;
  }

  function isNonOwnerScene(sceneKey) {
    const sc = String(sceneKey || '');
    if (!sc) return false;
    if (sc.includes(':group:') || sc.includes(':public') || sc.startsWith('qzone')) return true;
    return platformFromScene(sc) === 'bili';
  }

  function inlineHintBlock({ sceneKey = '', currentPerson = null, now: nowArg } = {}) {
    const gcfg = gapCfg();
    const empty = { text: '', chars: 0, items: [] };
    if (gcfg.enabled === false || !gcfg.inlineHint) return empty;
    const full = mc();
    const nowV = resolveNow({ now: nowArg });
    const sceneOk = isOwnerPrivateScene(sceneKey, full)
      || (isOwnerPerson(currentPerson) && !isNonOwnerScene(sceneKey));
    if (!sceneOk) return empty;
    const minImp = Math.max(0.5, Number(gcfg.purposeMinImportance ?? 0.5) || 0.5);
    const budget = Math.max(1, Number(gcfg.inlineBudgetChars ?? 80) || 80);
    const header = '【你还想问清的事】';
    const remain = budget - header.length;
    if (remain < 2) return empty;
    const rows = db.prepare(`SELECT * FROM memory_gaps WHERE status = 'open' AND sensitive = 0 AND importance >= ?
      ORDER BY importance DESC, COALESCE(last_seen_at, updated_at, created_at) DESC LIMIT 30`).all(minImp).map(parseGapRow);
    let picked = null;
    for (const gap of rows) {
      if (!visibilityAllowsGap(gap, sceneKey, full)) continue;
      picked = gap; break;
    }
    if (!picked) return empty;
    const q = String(picked.question || '').replace(/\s+/g, ' ').trim();
    const text = `${header}${truncateText(q, remain)}`;
    if (text.length > budget) return empty;
    return {
      text, chars: text.length,
      items: [{
        id: picked.id, gapType: picked.gap_type, question: picked.question, importance: picked.importance,
        targetEntity: picked.target_entity, sceneKey: picked.scene_key, visibility: picked.visibility,
      }],
      now: nowV,
    };
  }

  // ── 出口 B：目的机制按需问候选（默认关；不直接发问、不主动推进状态）────────
  // 传入 sceneKey 时按缺口可见性过滤：目的机制 v1 只在主人私聊消费候选，不能把群聊/仅本场景的缺口带过去。
  function purposeCandidates({ now: nowArg, sceneKey = '' } = {}) {
    const gcfg = gapCfg();
    if (gcfg.enabled === false || !gcfg.purposeAsk) return [];
    const nowV = resolveNow({ now: nowArg });
    const minImp = Number(gcfg.purposeMinImportance ?? 0.5);
    const cdRaw = Number(gcfg.purposeCooldownDays ?? 30);
    const cooldownDays = Math.max(0, Number.isFinite(cdRaw) ? cdRaw : 30);
    const cutoff = nowV - cooldownDays * DAY;
    const oid = ownerId();
    const rows = db.prepare(`SELECT * FROM memory_gaps
      WHERE status = 'open' AND sensitive = 0 AND importance >= ?
        AND asked_by_entity IN (?, 'owner', 'ent_owner')
        AND (last_asked_at IS NULL OR last_asked_at <= ?)
      ORDER BY importance DESC, COALESCE(last_seen_at, created_at) ASC LIMIT 100`)
      .all(minImp, oid, cutoff);
    let list = rows.map(parseGapRow);
    const sc = String(sceneKey || '');
    if (sc) {
      const full = mc();
      list = list.filter((gap) => visibilityAllowsGap(gap, sc, full));
    }
    return list;
  }

  // ── 仪表盘统计 ────────────────────────────────────────────────────────
  function stats() {
    const counts = {};
    for (const r of db.prepare('SELECT status, COUNT(*) AS c FROM memory_gaps GROUP BY status').all()) {
      counts[r.status] = Number(r.c || 0);
    }
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    const oldest = db.prepare("SELECT MIN(first_seen_at) AS m FROM memory_gaps WHERE status = 'open'").get();
    const sens = db.prepare("SELECT COUNT(*) AS c FROM memory_gaps WHERE status = 'open' AND sensitive = 1").get();
    return {
      ok: true, total,
      open: counts.open || 0, asking: counts.asking || 0,
      answered: counts.answered || 0, dismissed: counts.dismissed || 0, expired: counts.expired || 0,
      sensitiveOpen: Number(sens?.c || 0),
      oldestOpenAt: oldest?.m ? Number(oldest.m) : null,
      byStatus: counts,
    };
  }

  const service = {
    db, memory: memory || null,
    recordGap, recordSearchMiss, onSearchResult,
    noteGap, recordEmptySlot, recordStaleMemory, recordIdentityUnknown,
    listGaps, getGap, dismissGap, deleteGap, reopenGap, tick, markAsked,
    answerGap, autoResolveForMemory,
    inlineHintBlock, purposeCandidates, stats,
    _internals: {
      normalizeQuestion, computeGapKey, computeImportance, keywordSet,
      searchMissInfo, scopeQualifies, defaultGapVisibility, visibilityAllowsGap,
      trimOpen, isCoreSlot,
    },
  };
  return service;
}

/** 把缺口服务挂到 memory 服务上（memory.gaps）。与 installWorkingMemory / installSelfActions 一致。 */
export function installGaps(memory, existing = null) {
  if (!memory || !memory.db) throw new Error('installGaps 需要 memory 服务（含 db）');
  const svc = existing || createGapsService({
    db: memory.db,
    config: memory.config || {},
    logger: memory.logger || null,
    now: typeof memory.now === 'function' ? memory.now : () => Date.now(),
    memory,
    slots: memory.ownerSlots || memory.slots || null,
  });
  memory.gaps = svc;
  return svc;
}
