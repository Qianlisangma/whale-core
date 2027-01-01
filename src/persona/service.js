// 鲸小汐核心 · 人设成长与关系层：服务实现。
// 设计依据：whale-core-persona-growth.md（v0.3）。零第三方依赖，ESM，node:sqlite（由调用方传入 db）。
import { transaction } from '../db.js';
import {
  newId, clamp, safeJsonParse, toJson, truncateText, dayString, isPlainObject,
} from '../util.js';
import { PERSONA_DEFAULTS, normalizePersonaParams, pickPersonaConfig, validatePersonaConfig } from './defaults.js';
import { ensurePersonaSchema } from './schema.js';
import { DAY_MS, decayFactor, strengthFromHeat, heatBreakdown, warmthFromHeat } from './math.js';
import {
  resolveGrowthCategory, resolveRelCategory, resolveRelTraitKind,
  GROWTH_CATEGORY_LABELS, REL_TRAIT_KIND_LABELS,
  parseTimeMs, resolveLockExpiry, firstNonEmptyString, cleanLabel, cleanDescription,
  normalizeGrowthKey, normalizeRelTraitValue, buildDedupeKey, normalizeStringList,
  parseJsonArray, growthStrengthWord, closenessTierLabel, warmthTierLabel, packLines,
  growthTraitSnapshot, relTraitSnapshot, relationshipSnapshot,
} from './helpers.js';

export class PersonaError extends Error {
  constructor(message, code = 'persona_error') {
    super(message);
    this.name = 'PersonaError';
    this.code = code;
  }
}

const GROWTH_KEY_PREFIX = (category) => `${category}:`;
const REL_TRAIT_KEY_PREFIX = (kind) => `${kind}:`;

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function normalizePlatform(value) {
  return String(value ?? '').trim().toLowerCase();
}

function normalizePersonId(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function growthKeyOf(row) {
  const prefix = GROWTH_KEY_PREFIX(row.category);
  return row.trait_key.startsWith(prefix) ? row.trait_key.slice(prefix.length) : row.trait_key;
}

function relTraitKeyOf(row) {
  const prefix = REL_TRAIT_KEY_PREFIX(row.kind);
  return row.trait_key.startsWith(prefix) ? row.trait_key.slice(prefix.length) : row.value;
}

function resolveLockKind(kind) {
  const s = String(kind ?? '').trim().toLowerCase();
  if (['address', '称呼', 'name'].includes(s)) return 'address';
  if (['boundary', 'boundaries', '雷点', '禁忌', 'taboo'].includes(s)) return 'boundary';
  if (['preference', 'preferences', '偏好', '明确偏好'].includes(s)) return 'preference';
  return null;
}

function evidenceView(row) {
  return {
    id: row.id,
    traitId: row.trait_id,
    at: row.at,
    day: row.day,
    b: row.b,
    sign: row.sign,
    locked: row.locked === 1,
    source: row.source,
    sourceId: row.source_id ?? null,
    quote: row.quote,
    dedupeKey: row.dedupe_key,
    createdAt: row.created_at,
  };
}

function relTraitEvidenceView(row) {
  return {
    id: row.id,
    traitId: row.trait_id,
    at: row.at,
    day: row.day,
    b: row.b,
    sign: row.sign,
    locked: row.locked === 1,
    source: row.source,
    sourceId: row.source_id ?? null,
    quote: row.quote,
    dedupeKey: row.dedupe_key,
    createdAt: row.created_at,
  };
}

function relEvidenceView(row) {
  return {
    id: row.id,
    target: row.target,
    at: row.at,
    day: row.day,
    b: row.b,
    sign: row.sign,
    category: row.category,
    source: row.source,
    sourceId: row.source_id ?? null,
    quote: row.quote,
    dedupeKey: row.dedupe_key,
    createdAt: row.created_at,
  };
}

function signalView(row) {
  return {
    id: row.id,
    category: row.category,
    quality: row.quality ?? null,
    at: row.at,
    day: row.day,
    b: row.b ?? null,
    sign: row.sign ?? null,
    source: row.source,
    sourceId: row.source_id ?? null,
    text: row.text,
    payload: safeJsonParse(row.payload_json, {}),
    createdAt: row.created_at,
  };
}

function revisionView(row) {
  return {
    id: row.id,
    scope: row.scope,
    targetType: row.target_type,
    targetId: row.target_id,
    entityId: row.entity_id,
    action: row.action,
    actor: row.actor,
    reason: row.reason,
    before: safeJsonParse(row.before_json, null),
    after: safeJsonParse(row.after_json, null),
    evidenceIds: parseJsonArray(row.evidence_ids_json),
    day: row.day,
    createdAt: row.created_at,
  };
}

/**
 * 创建人设成长 / 关系服务。
 * @param {object} opts
 * @param {import('node:sqlite').DatabaseSync} opts.db  与记忆模块共用的 DatabaseSync
 * @param {object|Function} [opts.config]  完整插件配置对象、persona 子配置，或返回最新配置的函数
 * @param {{debug?:Function,info?:Function,warn?:Function,error?:Function}} [opts.logger]
 * @param {() => number|number} [opts.now]  时钟（毫秒）；测试可注入
 */
export function createPersonaService({ db, config, logger, now } = {}) {
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') {
    throw new TypeError('createPersonaService 需要 node:sqlite DatabaseSync 实例（db）');
  }
  ensurePersonaSchema(db);

  let configSource = config;
  const log = logger && typeof logger === 'object' ? logger : {};

  function currentNow() {
    let v;
    try {
      if (typeof now === 'function') v = now();
      else if (typeof now === 'number') v = now;
      else v = Date.now();
    } catch {
      v = Date.now();
    }
    if (v instanceof Date) v = v.getTime();
    const n = Number(v);
    return Number.isFinite(n) ? Math.trunc(n) : Date.now();
  }

  /** 每次调用实时读取配置 → 归一化修复 → 返回新对象（外部修改立即生效）。 */
  function getParams() {
    let raw;
    try {
      raw = typeof configSource === 'function' ? configSource() : configSource;
    } catch (e) {
      if (typeof log.warn === 'function') log.warn(`[whale-core/persona] 读取配置失败，使用默认参数：${e?.message || e}`);
      raw = {};
    }
    return normalizePersonaParams(pickPersonaConfig(raw));
  }

  function currentParams() {
    return getParams();
  }

  function setConfig(next) {
    configSource = next;
  }

  // ── 基础查询 ──────────────────────────────────────────────────────────────
  const qGrowthById = () => db.prepare('SELECT * FROM persona_growth_traits WHERE id = ?');
  const qGrowthByKey = () => db.prepare('SELECT * FROM persona_growth_traits WHERE trait_key = ?');
  const qRelByKey = () => db.prepare('SELECT * FROM persona_relationships WHERE platform = ? AND person_id = ?');
  const qRelById = () => db.prepare('SELECT * FROM persona_relationships WHERE id = ?');

  function getGrowthRow(id) {
    return qGrowthById().get(String(id ?? ''));
  }
  function getGrowthRowByKey(traitKey) {
    return qGrowthByKey().get(String(traitKey ?? ''));
  }
  function getRelRow(platform, personId) {
    return qRelByKey().get(platform, personId);
  }
  function getRelRowById(id) {
    return qRelById().get(String(id ?? ''));
  }

  function loadGrowthEvidence(traitId) {
    return db.prepare('SELECT * FROM persona_growth_evidence WHERE trait_id = ? ORDER BY at ASC, created_at ASC, rowid ASC').all(traitId);
  }
  function loadRelEvidence(relId) {
    return db.prepare('SELECT * FROM persona_rel_evidence WHERE rel_id = ? ORDER BY at ASC, created_at ASC, rowid ASC').all(relId);
  }
  function loadRelSignals(relId) {
    return db.prepare('SELECT * FROM persona_rel_signals WHERE rel_id = ? ORDER BY at ASC, created_at ASC, rowid ASC').all(relId);
  }
  function loadRelTraits(relId) {
    return db.prepare('SELECT * FROM persona_rel_traits WHERE rel_id = ? ORDER BY created_at ASC, id ASC').all(relId);
  }
  function loadRelTraitEvidence(traitId) {
    return db.prepare('SELECT * FROM persona_rel_trait_evidence WHERE trait_id = ? ORDER BY at ASC, created_at ASC, rowid ASC').all(traitId);
  }

  // ── 流水裁剪（保留最近 N 条；锁定证据优先保留）──────────────────────────────
  function trimGrowthEvidence(traitId, limit) {
    const rows = db.prepare('SELECT id FROM persona_growth_evidence WHERE trait_id = ? ORDER BY locked ASC, at ASC, created_at ASC, rowid ASC').all(traitId);
    if (rows.length <= limit) return;
    const del = db.prepare('DELETE FROM persona_growth_evidence WHERE id = ?');
    for (let i = 0; i < rows.length - limit; i++) del.run(rows[i].id);
  }
  function trimRelEvidence(relId, target, limit) {
    const rows = db.prepare('SELECT id FROM persona_rel_evidence WHERE rel_id = ? AND target = ? ORDER BY locked ASC, at ASC, created_at ASC, rowid ASC').all(relId, target);
    if (rows.length <= limit) return;
    const del = db.prepare('DELETE FROM persona_rel_evidence WHERE id = ?');
    for (let i = 0; i < rows.length - limit; i++) del.run(rows[i].id);
  }
  function trimRelTraitEvidence(traitId, limit) {
    const rows = db.prepare('SELECT id FROM persona_rel_trait_evidence WHERE trait_id = ? ORDER BY locked ASC, at ASC, created_at ASC, rowid ASC').all(traitId);
    if (rows.length <= limit) return;
    const del = db.prepare('DELETE FROM persona_rel_trait_evidence WHERE id = ?');
    for (let i = 0; i < rows.length - limit; i++) del.run(rows[i].id);
  }

  // ── 指标计算（全部按当前参数现算）────────────────────────────────────────────
  function computeGrowthMetrics(row, evidenceRows, params, nowMs) {
    const g = params.growth;
    const cfg = g.categories[row.category] || g.categories.verbal;
    const lockExpiredAt = row.lock_expires_at !== null && row.lock_expires_at !== undefined && nowMs >= row.lock_expires_at;
    const lockActive = row.locked === 1 && !lockExpiredAt;
    const lockJustExpired = row.locked === 1 && lockExpiredAt;
    const { positiveHeat, negativeHeat, heat } = heatBreakdown(evidenceRows, {
      now: nowMs,
      halfLifeDays: cfg.halfLifeDays,
      respectLocked: lockActive, // 仅“主人明说且仍在锁定”的证据不衰减；自动证据照常衰减
    });
    const strengthAuto = strengthFromHeat(heat, cfg.k);
    const manualStrength = row.manual_strength === null || row.manual_strength === undefined
      ? null : clamp(Number(row.manual_strength), 0, 1);
    const strength = manualStrength !== null ? manualStrength : strengthAuto;
    let occurrences = 0;
    const days = new Set();
    let lastEvidenceAt = null;
    for (const ev of evidenceRows) {
      if (lastEvidenceAt === null || ev.at > lastEvidenceAt) lastEvidenceAt = ev.at;
      if (ev.sign > 0 && ev.locked !== 1) {
        occurrences += 1;
        days.add(dayString(ev.at, params.timeZone));
      }
    }
    const stale = lastEvidenceAt === null || (nowMs - lastEvidenceAt) > g.retireNoEvidenceDays * DAY_MS;
    return {
      cfg, lockExpired: lockExpiredAt, lockActive, lockJustExpired, heat, positiveHeat, negativeHeat,
      strength, strengthAuto, manualStrength,
      occurrences, distinctDays: days.size, autoDistinctDays: days.size,
      lastEvidenceAt, stale,
    };
  }

  function computeRelTraitMetrics(row, evidenceRows, params, nowMs) {
    const t = params.relationship.traits;
    const cfg = t.categories[row.kind] || t.categories.topic;
    const locked = row.locked === 1;
    const { positiveHeat, negativeHeat, heat } = heatBreakdown(evidenceRows, {
      now: nowMs,
      halfLifeDays: cfg.halfLifeDays,
      respectLocked: locked,
    });
    const strengthAuto = strengthFromHeat(heat, cfg.k);
    const manualStrength = row.manual_strength === null || row.manual_strength === undefined
      ? null : clamp(Number(row.manual_strength), 0, 1);
    const strength = manualStrength !== null ? manualStrength : strengthAuto;
    let occurrences = 0;
    const days = new Set();
    let lastEvidenceAt = null;
    for (const ev of evidenceRows) {
      if (lastEvidenceAt === null || ev.at > lastEvidenceAt) lastEvidenceAt = ev.at;
      if (ev.sign > 0 && ev.locked !== 1) {
        occurrences += 1;
        days.add(dayString(ev.at, params.timeZone));
      }
    }
    const stale = lastEvidenceAt === null || (nowMs - lastEvidenceAt) > t.retireNoEvidenceDays * DAY_MS;
    return { cfg, heat, positiveHeat, negativeHeat, strength, strengthAuto, manualStrength, occurrences, distinctDays: days.size, lastEvidenceAt, stale };
  }

  function computeRelMetrics(rel, evidenceRows, signalRows, params, nowMs) {
    const rc = params.relationship.closeness;
    const rw = params.relationship.warmth;
    const cf = params.relationship.conflict;
    const isOwner = rel.is_owner === 1;
    const priorClosenessHeat = isOwner ? rc.ownerPriorHeat : rc.strangerPriorHeat;
    const priorWarmthHeat = isOwner ? rw.ownerPriorPositiveHeat : rw.strangerPriorPositiveHeat;

    let closenessPositiveHeat = priorClosenessHeat;
    let closenessNegativeHeat = 0;
    let warmthPositiveHeat = priorWarmthHeat;
    let warmthNegativeHeat = 0;

    for (const ev of evidenceRows) {
      const cfg = ev.target === 'warmth' ? rw : rc;
      const ageDays = Math.max(0, (nowMs - ev.at) / DAY_MS);
      const frozen = ev.locked === 1;
      const factor = frozen ? 1 : decayFactor(ageDays, cfg.halfLifeDays);
      const contrib = (Math.abs(Number(ev.b) || 0)) * factor * (ev.sign < 0 ? -1 : 1);
      if (ev.target === 'warmth') {
        if (contrib >= 0) warmthPositiveHeat += contrib;
        else warmthNegativeHeat += -contrib;
      } else {
        if (contrib >= 0) closenessPositiveHeat += contrib;
        else closenessNegativeHeat += -contrib;
      }
    }

    // 严重冲突：同一个人跨天出现 ≥ minDistinctDays 次才扣亲近度；每日最多 maxDailyApplications 次
    const byDay = new Map();
    for (const s of signalRows) {
      if (s.category !== 'conflict') continue;
      const d = dayString(s.at, params.timeZone);
      let g = byDay.get(d);
      if (!g) {
        g = { firstAt: s.at, count: 0 };
        byDay.set(d, g);
      }
      g.count += 1;
      if (s.at < g.firstAt) g.firstAt = s.at;
    }
    const conflictDistinctDays = byDay.size;
    const conflictApplied = conflictDistinctDays >= cf.minDistinctDays;
    let conflictPenalty = 0;
    if (conflictApplied) {
      for (const g of byDay.values()) {
        const applications = Math.min(g.count, cf.maxDailyApplications);
        const ageDays = Math.max(0, (nowMs - g.firstAt) / DAY_MS);
        conflictPenalty += cf.closenessPenalty * applications * decayFactor(ageDays, rc.halfLifeDays);
      }
    }
    closenessNegativeHeat += conflictPenalty;

    const closenessHeat = Math.max(0, closenessPositiveHeat - closenessNegativeHeat);
    const rawCloseness = clamp(strengthFromHeat(closenessHeat, rc.k), 0, 1);
    const closenessFloor = isOwner ? rc.ownerFloor : rc.floor;
    const closenessAuto = clamp(Math.max(rawCloseness, closenessFloor), 0, 1);
    const warmthAuto = clamp(warmthFromHeat(warmthPositiveHeat, warmthNegativeHeat, rw.k), -1, 1);
    const manualCloseness = rel.manual_closeness === null || rel.manual_closeness === undefined
      ? null : clamp(Number(rel.manual_closeness), 0, 1);
    const manualWarmth = rel.manual_warmth === null || rel.manual_warmth === undefined
      ? null : clamp(Number(rel.manual_warmth), -1, 1);
    const closeness = manualCloseness !== null ? manualCloseness : closenessAuto;
    const warmth = manualWarmth !== null ? manualWarmth : warmthAuto;

    return {
      isOwner,
      priorClosenessHeat,
      priorWarmthHeat,
      closenessPositiveHeat,
      closenessNegativeHeat,
      closenessHeat,
      rawCloseness,
      closeness,
      closenessAuto,
      manualCloseness,
      closenessTier: closenessTierLabel(closeness, rc.tiers),
      conflictPenalty,
      conflictDistinctDays,
      conflictApplied,
      warmthPositiveHeat,
      warmthNegativeHeat,
      warmth,
      warmthAuto,
      manualWarmth,
      warmthTier: warmthTierLabel(warmth, rw.tiers),
    };
  }

  // ── 视图 ──────────────────────────────────────────────────────────────────
  function growthTraitView(row, metrics, params) {
    return {
      id: row.id,
      key: growthKeyOf(row),
      traitKey: row.trait_key,
      category: row.category,
      categoryLabel: GROWTH_CATEGORY_LABELS[row.category] || row.category,
      label: row.label || growthKeyOf(row),
      description: row.description || '',
      status: row.status,
      locked: row.locked === 1,
      lockExpiresAt: row.lock_expires_at ?? null,
      lockExpired: Boolean(metrics.lockExpired),
      ownerApproved: row.owner_approved === 1,
      rejectionReason: row.rejection_reason ?? null,
      source: row.source,
      heat: metrics.heat,
      positiveHeat: metrics.positiveHeat,
      negativeHeat: metrics.negativeHeat,
      strength: metrics.strength,
      strengthAuto: metrics.strengthAuto,
      manualStrength: metrics.manualStrength,
      tierWord: growthStrengthWord(metrics.strength, params.growth.tiers),
      occurrences: metrics.occurrences,
      distinctDays: metrics.distinctDays,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      activatedAt: row.activated_at ?? null,
      lastEvidenceAt: metrics.lastEvidenceAt ?? row.last_evidence_at ?? null,
      lastEvaluatedAt: row.last_evaluated_at ?? null,
    };
  }

  function relTraitView(row, metrics, params) {
    return {
      id: row.id,
      key: relTraitKeyOf(row),
      traitKey: row.trait_key,
      kind: row.kind,
      kindLabel: REL_TRAIT_KIND_LABELS[row.kind] || row.kind,
      value: row.value,
      label: row.label || row.value,
      status: row.status,
      locked: row.locked === 1,
      ownerApproved: row.owner_approved === 1,
      rejectionReason: row.rejection_reason ?? null,
      source: row.source,
      heat: metrics.heat,
      positiveHeat: metrics.positiveHeat,
      negativeHeat: metrics.negativeHeat,
      strength: metrics.strength,
      strengthAuto: metrics.strengthAuto,
      manualStrength: metrics.manualStrength,
      tierWord: growthStrengthWord(metrics.strength, params.relationship.traits.tiers),
      occurrences: metrics.occurrences,
      distinctDays: metrics.distinctDays,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      activatedAt: row.activated_at ?? null,
      lastEvidenceAt: metrics.lastEvidenceAt ?? row.last_evidence_at ?? null,
      lastEvaluatedAt: row.last_evaluated_at ?? null,
    };
  }

  function buildGrowthDetail(row, params, nowMs) {
    const evidence = loadGrowthEvidence(row.id);
    const metrics = computeGrowthMetrics(row, evidence, params, nowMs);
    const view = growthTraitView(row, metrics, params);
    view.evidence = evidence
      .slice()
      .sort((a, b) => (b.at - a.at) || (b.created_at - a.created_at))
      .map(evidenceView);
    return view;
  }

  function buildRelTraitDetail(traitRow, params, nowMs, includeEvidence = false) {
    const ev = loadRelTraitEvidence(traitRow.id);
    const metrics = computeRelTraitMetrics(traitRow, ev, params, nowMs);
    const view = relTraitView(traitRow, metrics, params);
    if (includeEvidence) {
      view.evidence = ev.slice().sort((a, b) => (b.at - a.at) || (b.created_at - a.created_at)).map(relTraitEvidenceView);
    }
    return view;
  }

  function relationshipView(rel, params, nowMs, opts = {}) {
    const evidence = loadRelEvidence(rel.id);
    const signals = loadRelSignals(rel.id);
    const metrics = computeRelMetrics(rel, evidence, signals, params, nowMs);
    const traitRows = loadRelTraits(rel.id);
    const traits = traitRows.map((row) => buildRelTraitDetail(row, params, nowMs, opts.includeEvidence === true));
    traits.sort((a, b) => (b.strength - a.strength) || ((b.lastEvidenceAt || 0) - (a.lastEvidenceAt || 0)) || String(a.id).localeCompare(String(b.id)));
    const view = {
      id: rel.id,
      platform: rel.platform,
      personId: rel.person_id,
      displayName: rel.display_name || '',
      isOwner: rel.is_owner === 1,
      pinned: rel.pinned === 1,
      archived: rel.archived === 1,
      archivedAt: rel.archived_at ?? null,
      archiveSummary: rel.archive_summary || '',
      firstMetAt: rel.first_met_at,
      lastInteractionAt: rel.last_interaction_at,
      interactionCount: rel.interaction_count,
      closeness: metrics.closeness,
      closenessAuto: metrics.closenessAuto,
      manualCloseness: metrics.manualCloseness,
      rawCloseness: metrics.rawCloseness,
      closenessTier: metrics.closenessTier,
      closenessHeat: metrics.closenessHeat,
      closenessPositiveHeat: metrics.closenessPositiveHeat,
      closenessNegativeHeat: metrics.closenessNegativeHeat,
      priorClosenessHeat: metrics.priorClosenessHeat,
      conflictPenalty: metrics.conflictPenalty,
      conflictDistinctDays: metrics.conflictDistinctDays,
      conflictApplied: metrics.conflictApplied,
      warmth: metrics.warmth,
      warmthAuto: metrics.warmthAuto,
      manualWarmth: metrics.manualWarmth,
      warmthTier: metrics.warmthTier,
      warmthPositiveHeat: metrics.warmthPositiveHeat,
      warmthNegativeHeat: metrics.warmthNegativeHeat,
      priorWarmthHeat: metrics.priorWarmthHeat,
      locked: {
        address: rel.locked_address ?? null,
        boundaries: parseJsonArray(rel.locked_boundaries_json),
        preferences: parseJsonArray(rel.locked_preferences_json),
      },
      traits,
      createdAt: rel.created_at,
      updatedAt: rel.updated_at,
      lastEvaluatedAt: rel.last_evaluated_at ?? null,
    };
    if (opts.includeEvidence === true) {
      view.evidence = evidence.map(relEvidenceView);
      view.signals = signals.map(signalView);
    }
    return view;
  }

  // ── 版本记录 ───────────────────────────────────────────────────────────────
  function logRevision({ scope, targetType, targetId, entityId, action, actor = 'auto', reason = '', before = null, after = null, evidenceIds = [], nowMs, params }) {
    const id = newId('prev');
    const tz = params?.timeZone || PERSONA_DEFAULTS.timeZone;
    db.prepare(`INSERT INTO persona_revisions
      (id, scope, target_type, target_id, entity_id, action, actor, reason, before_json, after_json, evidence_ids_json, day, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, scope, targetType, String(targetId), String(entityId ?? targetId), action, actor, String(reason ?? ''),
      before === null || before === undefined ? null : toJson(before),
      after === null || after === undefined ? null : toJson(after),
      toJson(evidenceIds || []), dayString(nowMs, tz), nowMs,
    );
    return id;
  }

  function recentEvidenceIds(evidenceRows) {
    return evidenceRows.filter((e) => e.sign > 0 && e.locked !== 1).slice(-5).map((e) => e.id);
  }

  // ── 成长层生命周期 ──────────────────────────────────────────────────────────
  function growthLifecycleCore(params, nowMs) {
    const g = params.growth;
    const rows = db.prepare('SELECT * FROM persona_growth_traits ORDER BY created_at ASC, id ASC').all();
    const changed = [];
    if (!rows.length) return { changed };

    const today = dayString(nowMs, params.timeZone);
    const promotedToday = db.prepare("SELECT COUNT(*) AS c FROM persona_revisions WHERE scope = 'growth' AND action = 'auto_activate' AND day = ?").get(today)?.c || 0;
    let dailyRemaining = Math.max(0, g.maxAutoPromotePerDay - promotedToday);

    const infos = rows.map((row) => {
      const evidence = loadGrowthEvidence(row.id);
      const metrics = computeGrowthMetrics(row, evidence, params, nowMs);
      return { row, evidence, metrics, decisionStatus: null, finalStatus: null, finalReason: '', autoActivated: false };
    });

    for (const info of infos) {
      const { row, metrics } = info;
      const lockActive = metrics.lockActive;
      if (row.status === 'rejected' && !lockActive) {
        info.decisionStatus = 'rejected';
        info.finalReason = 'rejected';
        continue;
      }
      if (lockActive) {
        info.decisionStatus = 'active';
        info.finalReason = 'locked';
        continue;
      }
      if (metrics.strength < g.thresholds.retire || metrics.stale) {
        info.decisionStatus = 'retired';
        info.finalReason = metrics.stale ? 'no_evidence_retire' : 'threshold_retire';
        continue;
      }
      if (row.status === 'active' && !metrics.lockJustExpired) {
        if (metrics.strength < g.thresholds.dormant) {
          info.decisionStatus = 'dormant';
          info.finalReason = 'threshold_dormant';
        } else {
          info.decisionStatus = 'active';
          info.finalReason = 'hysteresis_keep';
        }
        continue;
      }
      // 非生效态（或锁定刚到期，不再享受迟滞带）
      const meetsGate = metrics.strength >= g.thresholds.active
        && metrics.occurrences >= g.activeMinOccurrences
        && metrics.distinctDays >= g.activeMinDistinctDays;
      const canActivate = row.owner_approved === 1 || g.mode === 'auto';
      if (meetsGate && canActivate) {
        info.decisionStatus = 'pending_activate';
        info.finalReason = 'threshold_active';
      } else if (metrics.strength >= g.thresholds.candidate) {
        info.decisionStatus = 'candidate';
        info.finalReason = meetsGate ? 'awaiting_confirm' : 'threshold_candidate';
      } else {
        info.decisionStatus = 'dormant';
        info.finalReason = 'below_candidate';
      }
    }

    // 1) 锁定项占位，2) 迟滞保留，3) 待转正
    for (const info of infos) {
      if (info.decisionStatus === 'active' && info.metrics.lockActive) {
        info.finalStatus = 'active';
        info.finalReason = 'locked';
      }
    }
    const byStrength = (a, b) => (b.metrics.strength - a.metrics.strength)
      || ((b.metrics.lastEvidenceAt || 0) - (a.metrics.lastEvidenceAt || 0));
    const held = infos.filter((i) => i.decisionStatus === 'active' && !i.metrics.lockActive && !i.finalStatus)
      .sort((a, b) => (b.metrics.strength - a.metrics.strength) || (b.row.owner_approved - a.row.owner_approved) || ((b.metrics.lastEvidenceAt || 0) - (a.metrics.lastEvidenceAt || 0)));
    const pending = infos.filter((i) => i.decisionStatus === 'pending_activate').sort(byStrength);

    let slots = Math.max(0, g.maxActive - infos.filter((i) => i.finalStatus === 'active').length);
    for (const info of held) {
      if (slots > 0) {
        info.finalStatus = 'active';
        info.finalReason = 'hysteresis_keep';
        slots -= 1;
      } else {
        info.finalStatus = info.metrics.strength >= g.thresholds.candidate ? 'candidate' : 'dormant';
        info.finalReason = 'active_cap_exceeded';
      }
    }
    for (const info of pending) {
      if (slots > 0 && dailyRemaining > 0) {
        info.finalStatus = 'active';
        info.finalReason = 'auto_activate';
        info.autoActivated = true;
        slots -= 1;
        dailyRemaining -= 1;
      } else if (slots <= 0) {
        info.finalStatus = info.metrics.strength >= g.thresholds.candidate ? 'candidate' : 'dormant';
        info.finalReason = 'active_cap_exceeded';
      } else {
        info.finalStatus = info.metrics.strength >= g.thresholds.candidate ? 'candidate' : 'dormant';
        info.finalReason = 'daily_promotion_cap';
      }
    }
    for (const info of infos) {
      if (!info.finalStatus) {
        info.finalStatus = info.decisionStatus;
        if (!info.finalReason) info.finalReason = info.decisionStatus;
      }
    }

    // 候选上限：多余按 S 淘汰（主人确认过的优先保留）
    const candidates = infos.filter((i) => i.finalStatus === 'candidate' && i.row.status !== 'rejected')
      .sort((a, b) => (b.row.owner_approved - a.row.owner_approved) || (b.metrics.strength - a.metrics.strength) || ((b.metrics.lastEvidenceAt || 0) - (a.metrics.lastEvidenceAt || 0)));
    if (candidates.length > g.maxCandidates) {
      for (const info of candidates.slice(g.maxCandidates)) {
        info.finalStatus = 'retired';
        info.finalReason = 'candidate_overflow';
      }
    }

    const upd = db.prepare(`UPDATE persona_growth_traits SET status = ?, locked = ?, rejection_reason = ?, owner_approved = ?,
      updated_at = ?, activated_at = ?, last_evidence_at = ?, heat = ?, strength = ?, occurrences = ?, distinct_days = ?, last_evaluated_at = ?
      WHERE id = ?`);

    for (const info of infos) {
      const { row, metrics, evidence } = info;
      const finalStatus = info.finalStatus;
      const lockedAfter = metrics.lockActive ? 1 : 0;
      const ownerApprovedAfter = metrics.lockActive ? 1 : row.owner_approved;
      const rejectionAfter = finalStatus === 'rejected' ? (row.rejection_reason || 'rejected') : null;
      const becameActive = finalStatus === 'active' && row.status !== 'active';
      const activatedAfter = becameActive ? nowMs : (row.activated_at ?? null);
      const lockChanged = lockedAfter !== row.locked;
      const statusChanged = finalStatus !== row.status;
      const changedState = statusChanged || lockChanged;
      const updatedAtAfter = changedState ? nowMs : row.updated_at;

      upd.run(finalStatus, lockedAfter, rejectionAfter, ownerApprovedAfter, updatedAtAfter, activatedAfter,
        metrics.lastEvidenceAt, metrics.heat, metrics.strength, metrics.occurrences, metrics.distinctDays, nowMs, row.id);

      if (!changedState) continue;

      let action;
      let actor = 'auto';
      let reason = info.finalReason;
      if (statusChanged) {
        if (finalStatus === 'active') {
          if (metrics.lockActive) {
            action = row.status === 'rejected' ? 'activate_locked' : 'lock';
            actor = 'owner';
          } else {
            action = 'auto_activate';
            actor = 'auto';
          }
        } else if (finalStatus === 'candidate') action = 'candidate';
        else if (finalStatus === 'dormant') action = 'dormant';
        else if (finalStatus === 'retired') action = 'retire';
        else if (finalStatus === 'rejected') {
          action = 'reject';
          actor = 'owner';
        } else action = 'state_change';
      } else {
        // 状态没变，只发生锁定变化（如临时锁定到期）
        if (row.locked === 1 && lockedAfter === 0) {
          action = 'lock_expired';
          reason = 'lock_expired';
        } else if (lockedAfter === 1) {
          action = 'lock';
          actor = 'owner';
        } else {
          action = 'unlock';
          actor = 'owner';
        }
      }

      const effectiveRow = {
        ...row, status: finalStatus, locked: lockedAfter, owner_approved: ownerApprovedAfter,
        rejection_reason: rejectionAfter, activated_at: activatedAfter, updated_at: updatedAtAfter,
      };
      logRevision({
        scope: 'growth', targetType: 'growth_trait', targetId: row.id, entityId: row.id,
        action, actor, reason, before: growthTraitSnapshot(row), after: growthTraitSnapshot(effectiveRow),
        evidenceIds: recentEvidenceIds(evidence), nowMs, params,
      });
      changed.push({
        id: row.id, traitKey: row.trait_key, from: row.status, to: finalStatus,
        reason: info.finalReason, action, strength: metrics.strength, locked: lockedAfter === 1,
      });
    }
    return { changed };
  }

  // ── 关系层生命周期 ──────────────────────────────────────────────────────────
  function buildArchiveSummary(rel, metrics, traitSummaries) {
    const name = rel.display_name || '对方';
    let s = `${name}：${metrics.closenessTier}，${metrics.warmthTier}`;
    const topic = traitSummaries
      .filter((t) => t.kind === 'topic' && t.status === 'active')
      .sort((a, b) => b.strength - a.strength)[0];
    if (topic) s += `；常聊${topic.value}`;
    s += `；互动${rel.interaction_count}次`;
    return truncateText(s, 80);
  }

  function relationshipLifecycleCore(params, nowMs, relId = null) {
    const r = params.relationship;
    const relRows = relId
      ? db.prepare('SELECT * FROM persona_relationships WHERE id = ?').all(String(relId))
      : db.prepare('SELECT * FROM persona_relationships ORDER BY created_at ASC, id ASC').all();
    const result = { archived: [], traitChanges: [] };

    for (const rel of relRows) {
      const evidenceRows = loadRelEvidence(rel.id);
      const signalRows = loadRelSignals(rel.id);
      const metrics = computeRelMetrics(rel, evidenceRows, signalRows, params, nowMs);

      const traitRows = loadRelTraits(rel.id);
      const infos = traitRows.map((row) => {
        const evidence = loadRelTraitEvidence(row.id);
        const m = computeRelTraitMetrics(row, evidence, params, nowMs);
        return { row, evidence, metrics: m, decisionStatus: null, finalStatus: null, finalReason: '' };
      });

      for (const info of infos) {
        const { row, metrics: m } = info;
        const locked = row.locked === 1;
        if (row.status === 'rejected' && !locked) {
          info.decisionStatus = 'rejected';
          info.finalReason = 'rejected';
          continue;
        }
        if (locked) {
          info.decisionStatus = 'active';
          info.finalReason = 'locked';
          continue;
        }
        if (m.strength < r.traits.thresholds.retire || m.stale) {
          info.decisionStatus = 'retired';
          info.finalReason = m.stale ? 'no_evidence_retire' : 'threshold_retire';
          continue;
        }
        if (row.status === 'active') {
          if (m.strength < r.traits.thresholds.dormant) {
            info.decisionStatus = 'dormant';
            info.finalReason = 'threshold_dormant';
          } else {
            info.decisionStatus = 'active';
            info.finalReason = 'hysteresis_keep';
          }
          continue;
        }
        const meetsGate = m.strength >= r.traits.thresholds.active
          && m.occurrences >= m.cfg.minOccurrences
          && m.distinctDays >= m.cfg.minDistinctDays;
        if (meetsGate) {
          info.decisionStatus = 'pending_activate';
          info.finalReason = 'threshold_active';
        } else if (m.strength >= r.traits.thresholds.candidate) {
          info.decisionStatus = 'candidate';
          info.finalReason = 'threshold_candidate';
        } else {
          info.decisionStatus = 'dormant';
          info.finalReason = 'below_candidate';
        }
      }

      for (const info of infos) {
        if (info.decisionStatus === 'active' && info.row.locked === 1) {
          info.finalStatus = 'active';
          info.finalReason = 'locked';
        }
      }
      const byStrength = (a, b) => (b.metrics.strength - a.metrics.strength) || ((b.metrics.lastEvidenceAt || 0) - (a.metrics.lastEvidenceAt || 0));
      const held = infos.filter((i) => i.decisionStatus === 'active' && i.row.locked !== 1 && !i.finalStatus).sort(byStrength);
      const pending = infos.filter((i) => i.decisionStatus === 'pending_activate').sort(byStrength);
      let slots = Math.max(0, r.traits.maxActivePerPerson - infos.filter((i) => i.finalStatus === 'active').length);
      for (const info of held) {
        if (slots > 0) {
          info.finalStatus = 'active';
          info.finalReason = 'hysteresis_keep';
          slots -= 1;
        } else {
          info.finalStatus = info.metrics.strength >= r.traits.thresholds.candidate ? 'candidate' : 'dormant';
          info.finalReason = 'active_cap_exceeded';
        }
      }
      for (const info of pending) {
        if (slots > 0) {
          info.finalStatus = 'active';
          info.finalReason = 'auto_activate';
          slots -= 1;
        } else {
          info.finalStatus = info.metrics.strength >= r.traits.thresholds.candidate ? 'candidate' : 'dormant';
          info.finalReason = 'active_cap_exceeded';
        }
      }
      for (const info of infos) {
        if (!info.finalStatus) {
          info.finalStatus = info.decisionStatus;
          if (!info.finalReason) info.finalReason = info.decisionStatus;
        }
      }

      // 每人保留的关系特质总数 ≤ maxRetainedPerPerson：最弱的先进归档（锁定项豁免）
      const retained = infos.filter((i) => i.finalStatus !== 'retired');
      if (retained.length > r.traits.maxRetainedPerPerson) {
        let excess = retained.length - r.traits.maxRetainedPerPerson;
        const victims = retained.filter((i) => i.row.locked !== 1)
          .sort((a, b) => (a.metrics.strength - b.metrics.strength) || ((a.metrics.lastEvidenceAt || 0) - (b.metrics.lastEvidenceAt || 0)));
        for (const info of victims) {
          if (excess <= 0) break;
          info.finalStatus = 'retired';
          info.finalReason = 'retained_overflow';
          excess -= 1;
        }
      }

      const updTrait = db.prepare(`UPDATE persona_rel_traits SET status = ?, locked = ?, owner_approved = ?, rejection_reason = ?,
        updated_at = ?, activated_at = ?, last_evidence_at = ?, heat = ?, strength = ?, occurrences = ?, distinct_days = ?, last_evaluated_at = ?
        WHERE id = ?`);
      for (const info of infos) {
        const { row, metrics: m, evidence } = info;
        const finalStatus = info.finalStatus;
        const lockedAfter = row.locked === 1 ? 1 : 0;
        const ownerApprovedAfter = lockedAfter === 1 ? 1 : row.owner_approved;
        const rejectionAfter = finalStatus === 'rejected' ? (row.rejection_reason || 'rejected') : null;
        const becameActive = finalStatus === 'active' && row.status !== 'active';
        const activatedAfter = becameActive ? nowMs : (row.activated_at ?? null);
        const changedState = finalStatus !== row.status;
        const updatedAtAfter = changedState ? nowMs : row.updated_at;
        updTrait.run(finalStatus, lockedAfter, ownerApprovedAfter, rejectionAfter, updatedAtAfter, activatedAfter,
          m.lastEvidenceAt, m.heat, m.strength, m.occurrences, m.distinctDays, nowMs, row.id);
        if (!changedState) continue;

        let action;
        let actor = 'auto';
        if (finalStatus === 'active') {
          action = lockedAfter === 1 ? 'activate_locked' : 'auto_activate';
          if (lockedAfter === 1) actor = 'owner';
        } else if (finalStatus === 'candidate') action = 'candidate';
        else if (finalStatus === 'dormant') action = 'dormant';
        else if (finalStatus === 'retired') action = 'retire';
        else if (finalStatus === 'rejected') {
          action = 'reject';
          actor = 'owner';
        } else action = 'state_change';

        const effectiveRow = {
          ...row, status: finalStatus, owner_approved: ownerApprovedAfter, rejection_reason: rejectionAfter,
          activated_at: activatedAfter, updated_at: updatedAtAfter,
        };
        logRevision({
          scope: 'relationship', targetType: 'rel_trait', targetId: row.id, entityId: rel.id,
          action, actor, reason: info.finalReason, before: relTraitSnapshot(row), after: relTraitSnapshot(effectiveRow),
          evidenceIds: recentEvidenceIds(evidence), nowMs, params,
        });
        result.traitChanges.push({
          relId: rel.id, traitId: row.id, traitKey: row.trait_key, from: row.status, to: finalStatus,
          reason: info.finalReason, strength: m.strength,
        });
      }

      // 归档判断
      let archivedAfter = rel.archived;
      let archivedAtAfter = rel.archived_at ?? null;
      let summaryAfter = rel.archive_summary;
      const daysIdle = (nowMs - rel.last_interaction_at) / DAY_MS;
      const shouldArchive = rel.archived !== 1 && rel.is_owner !== 1 && rel.pinned !== 1
        && daysIdle > r.autoArchiveDays && metrics.closeness < r.autoArchiveMaxCloseness;
      if (shouldArchive) {
        archivedAfter = 1;
        archivedAtAfter = nowMs;
        summaryAfter = buildArchiveSummary(rel, metrics, infos.map((i) => ({
          kind: i.row.kind, value: i.row.value, status: i.finalStatus, strength: i.metrics.strength,
        })));
      }
      const relArchivedChanged = archivedAfter !== rel.archived;
      db.prepare(`UPDATE persona_relationships SET closeness = ?, warmth = ?, archived = ?, archived_at = ?, archive_summary = ?,
        last_evaluated_at = ?, updated_at = ? WHERE id = ?`).run(
        metrics.closeness, metrics.warmth, archivedAfter, archivedAtAfter, summaryAfter, nowMs,
        relArchivedChanged ? nowMs : rel.updated_at, rel.id,
      );
      if (relArchivedChanged) {
        logRevision({
          scope: 'relationship', targetType: 'relationship', targetId: rel.id, entityId: rel.id,
          action: 'auto_archive', actor: 'auto',
          reason: `${r.autoArchiveDays} 天无互动且亲近度低于 ${r.autoArchiveMaxCloseness}`,
          before: relationshipSnapshot(rel),
          after: relationshipSnapshot({ ...rel, archived: archivedAfter, archived_at: archivedAtAfter, archive_summary: summaryAfter }),
          evidenceIds: [], nowMs, params,
        });
        result.archived.push(rel.id);
      }
    }
    return result;
  }

  function applyLifecycleCore(params, nowMs) {
    const out = {
      ok: true,
      growth: { disabled: !params.growth.enabled, changed: [] },
      relationship: { disabled: !params.relationship.enabled, archived: [], traitChanges: [] },
    };
    if (params.growth.enabled) out.growth = { disabled: false, ...growthLifecycleCore(params, nowMs) };
    if (params.relationship.enabled) out.relationship = { disabled: false, ...relationshipLifecycleCore(params, nowMs, null) };
    return out;
  }

  // ── 成长层：记录证据 ────────────────────────────────────────────────────────
  /**
   * 记录成长证据（由整理器批量投喂）。
   * item: { key, category, label?, description?, b?, sign?, at?, source?, sourceId?, memoryId?, text?, dedupeKey?, locked? }
   */
  function recordGrowthEvidence(input) {
    const params = currentParams();
    if (!params.growth.enabled) {
      return { ok: true, disabled: true, added: 0, accepted: 0, skipped: 0, results: [] };
    }
    const nowMs = currentNow();
    const list = Array.isArray(input) ? input : (input === undefined || input === null ? [] : [input]);
    let added = 0;
    let accepted = 0;
    let skipped = 0;
    const results = [];

    transaction(db, () => {
      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        const res = { index: i, ok: false, added: false };
        if (!isPlainObject(item)) {
          res.reason = 'invalid_item';
          skipped += 1;
          results.push(res);
          continue;
        }
        const category = resolveGrowthCategory(item.category ?? item.type);
        const key = category ? normalizeGrowthKey(item.key ?? item.name ?? item.value ?? item.trait, category) : '';
        if (!category) {
          res.reason = 'invalid_category';
          skipped += 1;
          results.push(res);
          continue;
        }
        if (!key) {
          res.reason = 'invalid_key';
          skipped += 1;
          results.push(res);
          continue;
        }
        const at = parseTimeMs(item.at ?? item.time, nowMs);
        const day = dayString(at, params.timeZone);
        const sign = Number(item.sign) < 0 ? -1 : 1;
        let b = item.b === undefined || item.b === null ? 1 : Math.abs(Number(item.b));
        if (!Number.isFinite(b) || b <= 0) {
          res.reason = 'invalid_weight';
          skipped += 1;
          results.push(res);
          continue;
        }
        const text = firstNonEmptyString(item.text, item.quote, item.evidence);
        const source = String(item.source ?? '').trim();
        const sourceId = item.sourceId ?? item.memoryId ?? null;
        const traitKey = `${category}:${key}`;
        let trait = getGrowthRowByKey(traitKey);
        if (trait && trait.status === 'rejected') {
          res.reason = 'rejected';
          res.traitId = trait.id;
          skipped += 1;
          results.push(res);
          continue;
        }
        if (!trait) {
          const id = newId('pgt');
          const label = cleanLabel(item.label ?? item.title ?? key, key);
          const description = cleanDescription(item.description ?? '');
          db.prepare(`INSERT INTO persona_growth_traits
            (id, trait_key, category, label, description, status, locked, owner_approved, source, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
            id, traitKey, category, label, description, 'candidate', 0, 0,
            item.source === 'owner' ? 'owner' : 'auto', at, nowMs,
          );
          trait = getGrowthRow(id);
        }
        res.traitId = trait.id;

        const dedupeKey = buildDedupeKey({
          explicit: item.dedupeKey, sourceId, text, day, scope: trait.id,
        });
        const dup = db.prepare('SELECT id FROM persona_growth_evidence WHERE trait_id = ? AND dedupe_key = ?').get(trait.id, dedupeKey);
        if (dup) {
          res.reason = 'duplicate';
          res.evidenceId = dup.id;
          skipped += 1;
          results.push(res);
          continue;
        }

        const wantLocked = item.locked === true;
        if (!wantLocked && sign > 0) {
          const cap = params.growth.maxAutoEvidencePerDay;
          const used = db.prepare('SELECT COALESCE(SUM(b), 0) AS s FROM persona_growth_evidence WHERE trait_id = ? AND day = ? AND locked = 0 AND sign = 1').get(trait.id, day).s || 0;
          const remaining = cap - used;
          if (remaining <= 1e-9) {
            res.reason = 'daily_cap';
            skipped += 1;
            results.push(res);
            continue;
          }
          if (b > remaining) {
            b = remaining;
            res.clamped = true;
          }
        }

        const evId = newId('pge');
        db.prepare(`INSERT INTO persona_growth_evidence
          (id, trait_id, at, day, b, sign, locked, source, source_id, quote, dedupe_key, created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          evId, trait.id, at, day, b, sign, wantLocked ? 1 : 0, source,
          sourceId === null || sourceId === undefined ? null : String(sourceId), text, dedupeKey, nowMs,
        );
        trimGrowthEvidence(trait.id, params.growth.evidenceLimit);
        res.ok = true;
        res.added = true;
        res.evidenceId = evId;
        res.b = b;
        res.dedupeKey = dedupeKey;
        added += 1;
        accepted += 1;
        results.push(res);
      }
      if (added > 0) growthLifecycleCore(params, nowMs);
    });

    return { ok: true, disabled: false, added, accepted, skipped, results };
  }

  /**
   * 主人明说某条成长特质：b=6、锁定不衰减、立刻生效；可设到期（expiresAt / expiresInDays）或永久。
   */
  function recordGrowthOwnerStatement(input) {
    const item = isPlainObject(input) ? input : {};
    const params = currentParams();
    if (!params.growth.enabled) {
      return { ok: true, disabled: true, traitId: null, created: false, evidenceAdded: false, evidenceId: null, trait: null };
    }
    const nowMs = currentNow();
    const category = resolveGrowthCategory(item.category ?? item.type);
    if (!category) throw new PersonaError('成长类别不合法（verbal / interest / self）', 'invalid_category');
    const key = normalizeGrowthKey(item.key ?? item.name ?? item.value, category);
    if (!key) throw new PersonaError('缺少成长特质 key', 'invalid_key');
    const at = parseTimeMs(item.at ?? item.time, nowMs);
    const day = dayString(at, params.timeZone);
    const expiry = resolveLockExpiry(item, at);
    const g = params.growth;

    return transaction(db, () => {
      const traitKey = `${category}:${key}`;
      let row = getGrowthRowByKey(traitKey);
      const created = !row;
      const before = row ? growthTraitSnapshot(row) : null;
      if (!row) {
        const id = newId('pgt');
        const label = cleanLabel(item.label ?? key, key);
        const description = cleanDescription(item.description ?? '');
        db.prepare(`INSERT INTO persona_growth_traits
          (id, trait_key, category, label, description, status, locked, lock_expires_at, owner_approved, rejection_reason, source, created_at, updated_at, activated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          id, traitKey, category, label, description, 'active', 1, expiry.value, 1, null, 'owner', at, nowMs, at,
        );
        row = getGrowthRow(id);
      }
      const label = item.label !== undefined && item.label !== null ? cleanLabel(item.label, row.label) : row.label;
      const description = item.description !== undefined && item.description !== null ? cleanDescription(item.description) : row.description;
      db.prepare(`UPDATE persona_growth_traits SET label = ?, description = ?, locked = 1, lock_expires_at = ?, owner_approved = 1,
        rejection_reason = NULL, source = 'owner', status = 'active', activated_at = ?, updated_at = ? WHERE id = ?`).run(
        label, description, expiry.provided ? expiry.value : null,
        row.status === 'active' ? (row.activated_at ?? nowMs) : nowMs, nowMs, row.id,
      );

      let b = item.b === undefined || item.b === null ? Math.abs(Number(g.ownerWeight)) : Math.abs(Number(item.b));
      if (!Number.isFinite(b) || b <= 0) b = Math.abs(Number(g.ownerWeight)) || 6;
      const text = firstNonEmptyString(item.text, item.quote, item.evidence, label);
      const sourceId = item.sourceId ?? item.memoryId ?? null;
      const dedupeKey = buildDedupeKey({
        explicit: item.dedupeKey, sourceId, text, day, scope: row.id,
      });
      let evidenceAdded = false;
      let evidenceId = null;
      const dup = db.prepare('SELECT id FROM persona_growth_evidence WHERE trait_id = ? AND dedupe_key = ?').get(row.id, dedupeKey);
      if (dup) {
        evidenceId = dup.id;
      } else {
        evidenceId = newId('pge');
        db.prepare(`INSERT INTO persona_growth_evidence
          (id, trait_id, at, day, b, sign, locked, source, source_id, quote, dedupe_key, created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          evidenceId, row.id, at, day, b, 1, 1, String(item.source ?? 'owner'), sourceId === null || sourceId === undefined ? null : String(sourceId), text, dedupeKey, nowMs,
        );
        trimGrowthEvidence(row.id, g.evidenceLimit);
        evidenceAdded = true;
      }

      const updatedRow = getGrowthRow(row.id);
      logRevision({
        scope: 'growth', targetType: 'growth_trait', targetId: row.id, entityId: row.id,
        action: created ? 'create_owner_statement' : 'owner_statement', actor: 'owner',
        reason: item.reason ? String(item.reason) : '主人明说锁定', before,
        after: growthTraitSnapshot(updatedRow), evidenceIds: evidenceAdded ? [evidenceId] : [], nowMs, params,
      });
      growthLifecycleCore(params, nowMs);
      const fresh = getGrowthRow(row.id);
      return {
        ok: true, traitId: row.id, created, evidenceAdded, evidenceId,
        trait: buildGrowthDetail(fresh, params, nowMs),
      };
    });
  }

  // ── 关系层：记录信号 ────────────────────────────────────────────────────────
  function ensureRelExists(platform, personId, nowMs, params, opts = {}) {
    let rel = getRelRow(platform, personId);
    if (rel) return { rel, created: false };
    const id = newId('prel');
    const displayName = cleanLabel(opts.displayName ?? '', '');
    const isOwner = opts.isOwner === true ? 1 : 0;
    const pinned = opts.pinned === true ? 1 : 0;
    const firstAt = opts.firstMetAt === undefined ? nowMs : opts.firstMetAt;
    db.prepare(`INSERT INTO persona_relationships
      (id, platform, person_id, display_name, is_owner, pinned, archived, first_met_at, last_interaction_at, interaction_count, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, platform, personId, displayName, isOwner, pinned, 0, firstAt, firstAt, 0, nowMs, nowMs,
    );
    rel = getRelRowById(id);
    logRevision({
      scope: 'relationship', targetType: 'relationship', targetId: id, entityId: id,
      action: 'create', actor: opts.actor ?? 'owner', reason: opts.reason ?? '建档',
      before: null, after: relationshipSnapshot(rel), evidenceIds: [], nowMs, params,
    });
    return { rel, created: true };
  }

  function reviveRelIfArchived(rel, nowMs, params, actor, reason) {
    if (rel.archived !== 1) return { rel, reactivated: false };
    const before = relationshipSnapshot(rel);
    db.prepare("UPDATE persona_relationships SET archived = 0, archived_at = NULL, archive_summary = '', updated_at = ? WHERE id = ?").run(nowMs, rel.id);
    const after = getRelRowById(rel.id);
    logRevision({
      scope: 'relationship', targetType: 'relationship', targetId: rel.id, entityId: rel.id,
      action: 'revive', actor, reason, before, after: relationshipSnapshot(after), evidenceIds: [], nowMs, params,
    });
    return { rel: after, reactivated: true };
  }

  /**
   * 记录关系信号（由整理器/平台适配器批量投喂）。
   * item: { platform, personId, category|quality, b?, sign?, at?, text?, source?, sourceId?, dedupeKey?, displayName?, isOwner?,
   *         trait?: { kind, value, b?, sign?, locked?, label? } }
   */
  function recordRelationshipSignals(input) {
    const params = currentParams();
    if (!params.relationship.enabled) {
      return {
        ok: true, disabled: true, accepted: 0, skipped: 0,
        addedSignals: 0, addedCloseness: 0, addedWarmth: 0, addedTraits: 0, results: [],
      };
    }
    const nowMs = currentNow();
    const list = Array.isArray(input) ? input : (input === undefined || input === null ? [] : [input]);
    const results = [];
    const touchedRelIds = new Set();
    let accepted = 0;
    let skipped = 0;
    let addedSignals = 0;
    let addedCloseness = 0;
    let addedWarmth = 0;
    let addedTraits = 0;
    const tcfg = params.relationship.traits;
    const wcfg = params.relationship.weights;

    transaction(db, () => {
      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        const res = {
          index: i, ok: false, reactivated: false, interactionCounted: false,
          added: { signals: 0, closeness: 0, warmth: 0, traits: 0 }, skipped: [],
        };
        if (!isPlainObject(item)) {
          res.reason = 'invalid_item';
          skipped += 1;
          results.push(res);
          continue;
        }
        const platform = normalizePlatform(item.platform);
        const personId = normalizePersonId(item.personId ?? item.userId ?? item.uid);
        if (!platform || !personId) {
          res.reason = 'invalid_target';
          skipped += 1;
          results.push(res);
          continue;
        }
        res.platform = platform;
        res.personId = personId;

        const at = parseTimeMs(item.at ?? item.time, nowMs);
        const day = dayString(at, params.timeZone);
        const text = firstNonEmptyString(item.text, item.evidence, item.quote, item.content, item.message);
        const source = String(item.source ?? '').trim();
        const sourceId = item.sourceId ?? item.memoryId ?? item.msgId ?? null;
        const explicitKey = item.dedupeKey ?? null;
        const quality = item.quality !== undefined && item.quality !== null ? String(item.quality) : null;

        // ── 解析类别与特质组件
        const baseRaw = item.category ?? item.quality ?? item.type;
        let baseResolved = null;
        if (baseRaw !== undefined && baseRaw !== null && String(baseRaw).trim() !== '') {
          baseResolved = resolveRelCategory(baseRaw);
        }
        const traitSpecs = [];
        const pushTraitSpec = (spec) => {
          if (!spec) return;
          const kind = resolveRelTraitKind(spec.kind ?? spec.category ?? spec.type);
          if (!kind) return;
          const value = normalizeRelTraitValue(spec.value ?? item.value, kind);
          if (!value) return;
          if (traitSpecs.some((s) => s.kind === kind && s.value === value)) return;
          traitSpecs.push({
            kind, value,
            label: spec.label ?? item.traitLabel,
            b: spec.b, sign: spec.sign,
            locked: spec.locked === true || item.locked === true,
            source: spec.source, sourceId: spec.sourceId ?? sourceId,
            dedupeKey: spec.dedupeKey ?? explicitKey,
            text: spec.text ?? text,
          });
        };
        if (Array.isArray(item.traits)) {
          for (const s of item.traits) pushTraitSpec(isPlainObject(s) ? s : null);
        }
        if (isPlainObject(item.trait)) pushTraitSpec(item.trait);
        if (item.topic !== undefined) pushTraitSpec({ kind: 'topic', value: item.topic });
        if (item.style !== undefined) pushTraitSpec({ kind: 'style', value: item.style });
        if (item.sensitivity !== undefined) pushTraitSpec({ kind: 'sensitivity', value: item.sensitivity });
        if (baseResolved && baseResolved.kind === 'trait') {
          pushTraitSpec({ kind: baseResolved.category, value: item.value ?? item.traitValue ?? item.topic ?? item.style ?? item.sensitivity });
        }
        if (item.kind !== undefined && (!baseResolved || baseResolved.kind === 'base')) {
          const kr = resolveRelCategory(item.kind);
          if (kr && kr.kind === 'trait') pushTraitSpec({ kind: kr.category, value: item.value ?? item.traitValue });
        }
        const baseCategory = baseResolved && baseResolved.kind === 'base' ? baseResolved.category : null;
        let isInteraction = Boolean(baseResolved && baseResolved.kind === 'interaction') || item.interaction === true || item.touch === true;
        if (baseRaw !== undefined && baseRaw !== null && String(baseRaw).trim() !== '' && !baseResolved) {
          res.skipped.push({ what: 'base', category: String(baseRaw), reason: 'invalid_category' });
        }
        if (!baseCategory && traitSpecs.length === 0 && !isInteraction) {
          res.reason = 'invalid_category';
          skipped += 1;
          results.push(res);
          continue;
        }

        // ── 建档 / 重新激活
        const ensured = ensureRelExists(platform, personId, nowMs, params, {
          displayName: item.displayName ?? item.name ?? '',
          isOwner: item.isOwner === true || item.role === 'owner',
          firstMetAt: at, actor: 'auto', reason: '首次互动建档',
        });
        let rel = ensured.rel;
        if (rel.archived === 1) {
          const rv = reviveRelIfArchived(rel, nowMs, params, 'auto', '再次互动重新激活');
          rel = rv.rel;
          res.reactivated = rv.reactivated;
        }

        // ── 基础类别信号
        if (baseCategory) {
          const cat = baseCategory;
          const signalDedupe = buildDedupeKey({ explicit: explicitKey, sourceId, text, day, scope: `${rel.id}|signal|${cat}` });
          let signalId = null;
          const existingSignal = db.prepare('SELECT id FROM persona_rel_signals WHERE rel_id = ? AND dedupe_key = ?').get(rel.id, signalDedupe);
          if (existingSignal) {
            signalId = existingSignal.id;
          } else {
            signalId = newId('prs');
            const bRaw = item.b !== undefined && item.b !== null && Number.isFinite(Number(item.b)) ? Math.abs(Number(item.b)) : null;
            const sRaw = item.sign !== undefined && item.sign !== null && Number.isFinite(Number(item.sign)) ? (Number(item.sign) < 0 ? -1 : 1) : null;
            db.prepare(`INSERT INTO persona_rel_signals
              (id, rel_id, platform, person_id, category, quality, at, day, b, sign, source, source_id, text, dedupe_key, payload_json, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
              signalId, rel.id, platform, personId, cat, quality, at, day, bRaw, sRaw, source,
              sourceId === null || sourceId === undefined ? null : String(sourceId), text, signalDedupe, toJson({ kind: 'base' }), nowMs,
            );
            addedSignals += 1;
            res.added.signals += 1;
            res.ok = true;
          }

          for (const target of ['closeness', 'warmth']) {
            const wTable = wcfg[target] || {};
            const wDefault = Number(wTable[cat]);
            if (!Number.isFinite(wDefault) || wDefault === 0) continue;
            const defaultSign = wDefault < 0 ? -1 : 1;
            // item.b 是“这次信号的强度倍率”（默认 1），乘在该类别对目标维度的配置权重上
            const factor = item.b !== undefined && item.b !== null ? Number(item.b) : 1;
            if (!Number.isFinite(factor) || factor === 0) continue;
            const mag = Math.abs(wDefault) * Math.abs(factor);
            let sign;
            if (item.sign !== undefined && item.sign !== null && Number(item.sign) !== 0) sign = Number(item.sign) < 0 ? -1 : 1;
            else sign = factor < 0 ? -defaultSign : defaultSign;
            const targetScope = `${rel.id}|${target}|${cat}`;
            const dk = buildDedupeKey({ explicit: explicitKey, sourceId, text, day, scope: targetScope });
            const dup = db.prepare('SELECT id FROM persona_rel_evidence WHERE rel_id = ? AND target = ? AND dedupe_key = ?').get(rel.id, target, dk);
            if (dup) {
              res.skipped.push({ what: target, category: cat, reason: 'duplicate' });
              continue;
            }
            const evId = newId('pre');
            db.prepare(`INSERT INTO persona_rel_evidence
              (id, rel_id, target, at, day, b, sign, locked, category, source, source_id, quote, signal_id, dedupe_key, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
              evId, rel.id, target, at, day, mag, sign, 0, cat, source,
              sourceId === null || sourceId === undefined ? null : String(sourceId), text, signalId, dk, nowMs,
            );
            trimRelEvidence(rel.id, target, params.relationship.evidenceLimit);
            if (target === 'closeness') {
              addedCloseness += 1;
              res.added.closeness += 1;
            } else {
              addedWarmth += 1;
              res.added.warmth += 1;
            }
            res.ok = true;
          }
        }

        // ── 关系特质证据
        for (const spec of traitSpecs) {
          const kind = spec.kind;
          const value = spec.value;
          const traitKey = `${kind}:${value}`;
          let trow = db.prepare('SELECT * FROM persona_rel_traits WHERE rel_id = ? AND trait_key = ?').get(rel.id, traitKey);
          const specLocked = spec.locked === true;
          if (trow && trow.status === 'rejected' && !specLocked) {
            res.skipped.push({ what: 'trait', category: traitKey, reason: 'rejected' });
            continue;
          }
          if (!trow) {
            const id = newId('prt');
            db.prepare(`INSERT INTO persona_rel_traits
              (id, rel_id, trait_key, kind, value, label, status, locked, owner_approved, rejection_reason, source, created_at, updated_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
              id, rel.id, traitKey, kind, value, cleanLabel(spec.label ?? value, value), 'candidate',
              specLocked ? 1 : 0, specLocked ? 1 : 0, null,
              specLocked ? 'owner' : (spec.source ? String(spec.source) : 'auto'), at, nowMs,
            );
            trow = db.prepare('SELECT * FROM persona_rel_traits WHERE id = ?').get(id);
          }

          let tb;
          if (spec.b !== undefined && spec.b !== null) {
            const nb = Number(spec.b);
            if (!Number.isFinite(nb) || nb === 0) {
              res.skipped.push({ what: 'trait', category: traitKey, reason: 'invalid_weight' });
              continue;
            }
            tb = Math.abs(nb);
          } else {
            tb = Math.abs(specLocked ? tcfg.ownerWeight : 1);
          }
          const tsign = spec.sign !== undefined && spec.sign !== null && Number(spec.sign) !== 0
            ? (Number(spec.sign) < 0 ? -1 : 1)
            : (spec.b !== undefined && spec.b !== null && Number(spec.b) < 0 ? -1 : 1);
          if (!(tb > 0)) {
            res.skipped.push({ what: 'trait', category: traitKey, reason: 'invalid_weight' });
            continue;
          }
          const tdk = buildDedupeKey({
            explicit: spec.dedupeKey, sourceId: spec.sourceId, text: spec.text, day, scope: trow.id,
          });
          const dupT = db.prepare('SELECT id FROM persona_rel_trait_evidence WHERE trait_id = ? AND dedupe_key = ?').get(trow.id, tdk);
          if (dupT) {
            res.skipped.push({ what: 'trait', category: traitKey, reason: 'duplicate' });
            continue;
          }
          if (!specLocked && tsign > 0) {
            const cap = tcfg.maxAutoEvidencePerDay;
            const used = db.prepare('SELECT COALESCE(SUM(b), 0) AS s FROM persona_rel_trait_evidence WHERE trait_id = ? AND day = ? AND locked = 0 AND sign = 1').get(trow.id, day).s || 0;
            const remaining = cap - used;
            if (remaining <= 1e-9) {
              res.skipped.push({ what: 'trait', category: traitKey, reason: 'daily_cap' });
              continue;
            }
            if (tb > remaining) tb = remaining;
          }
          const tevId = newId('pte');
          db.prepare(`INSERT INTO persona_rel_trait_evidence
            (id, trait_id, at, day, b, sign, locked, source, source_id, quote, dedupe_key, created_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
            tevId, trow.id, at, day, tb, tsign, specLocked ? 1 : 0, String(spec.source ?? source ?? ''),
            spec.sourceId === null || spec.sourceId === undefined ? null : String(spec.sourceId), spec.text ?? text, tdk, nowMs,
          );
          trimRelTraitEvidence(trow.id, tcfg.evidenceLimit);

          // 原始信号也留一条（关系信号记录）
          const tSignalDedupe = buildDedupeKey({
            explicit: spec.dedupeKey, sourceId: spec.sourceId, text: spec.text, day,
            scope: `${rel.id}|signal|trait|${kind}|${value}`,
          });
          const exSig2 = db.prepare('SELECT id FROM persona_rel_signals WHERE rel_id = ? AND dedupe_key = ?').get(rel.id, tSignalDedupe);
          if (!exSig2) {
            db.prepare(`INSERT INTO persona_rel_signals
              (id, rel_id, platform, person_id, category, quality, at, day, b, sign, source, source_id, text, dedupe_key, payload_json, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
              newId('prs'), rel.id, platform, personId, kind, quality, at, day, tb, tsign,
              String(spec.source ?? source ?? ''), spec.sourceId === null || spec.sourceId === undefined ? null : String(spec.sourceId),
              spec.text ?? text, tSignalDedupe, toJson({ kind: 'trait', traitKey, value }), nowMs,
            );
            addedSignals += 1;
            res.added.signals += 1;
          }
          addedTraits += 1;
          res.added.traits += 1;
          res.ok = true;

          if (specLocked) {
            const beforeT = relTraitSnapshot(trow);
            db.prepare(`UPDATE persona_rel_traits SET locked = 1, owner_approved = 1, rejection_reason = NULL, status = 'active',
              label = ?, source = 'owner', activated_at = COALESCE(activated_at, ?), updated_at = ? WHERE id = ?`).run(
              spec.label ? cleanLabel(spec.label, trow.label) : trow.label, nowMs, nowMs, trow.id,
            );
            const afterT = db.prepare('SELECT * FROM persona_rel_traits WHERE id = ?').get(trow.id);
            logRevision({
              scope: 'relationship', targetType: 'rel_trait', targetId: trow.id, entityId: rel.id,
              action: trow.status === 'active' ? 'trait_lock' : 'trait_owner_lock', actor: 'owner',
              reason: '主人明说关系特质', before: beforeT, after: relTraitSnapshot(afterT),
              evidenceIds: [tevId], nowMs, params,
            });
          }
        }

        // ── 本次 item 视为一次真实互动（即使证据重复也计数，以便重新激活归档）
        const prev = getRelRowById(rel.id);
        const newDisplayName = item.displayName !== undefined && item.displayName !== null && String(item.displayName).trim() !== ''
          ? cleanLabel(item.displayName, prev.display_name) : prev.display_name;
        const wantOwner = item.isOwner === true || item.role === 'owner';
        const newIsOwner = wantOwner ? 1 : prev.is_owner;
        db.prepare('UPDATE persona_relationships SET display_name = ?, is_owner = ?, last_interaction_at = ?, interaction_count = ?, updated_at = ? WHERE id = ?').run(
          newDisplayName, newIsOwner, Math.max(prev.last_interaction_at ?? 0, at), (prev.interaction_count || 0) + 1, nowMs, rel.id,
        );
        res.interactionCounted = true;
        res.ok = true;
        res.duplicateOnly = !(res.added.signals || res.added.closeness || res.added.warmth || res.added.traits);
        accepted += 1;
        touchedRelIds.add(rel.id);
        results.push(res);
      }

      for (const rid of touchedRelIds) relationshipLifecycleCore(params, nowMs, rid);
    });

    return {
      ok: true, disabled: false, accepted, skipped,
      addedSignals, addedCloseness, addedWarmth, addedTraits, results,
    };
  }

  /** 只补一条关系特质证据（recordRelationshipSignals 的薄封装）。 */
  function recordRelationshipTraitEvidence(input) {
    return recordRelationshipSignals(input);
  }

  /** 只有互动、不带证据：更新互动时间/次数，必要时重新激活归档。 */
  function touchRelationship(platform, personId, opts = {}) {
    const params = currentParams();
    if (!params.relationship.enabled) return { ok: true, disabled: true, reactivated: false, relationship: null };
    const plat = normalizePlatform(platform ?? opts.platform);
    const pid = normalizePersonId(personId ?? opts.personId);
    if (!plat || !pid) throw new PersonaError('platform 和 personId 不能为空', 'invalid_target');
    const nowMs = currentNow();
    const at = parseTimeMs(opts.at, nowMs);
    return transaction(db, () => {
      const ensured = ensureRelExists(plat, pid, nowMs, params, {
        displayName: opts.displayName ?? '', isOwner: opts.isOwner === true,
        firstMetAt: at, actor: 'owner', reason: '建档',
      });
      let rel = ensured.rel;
      let reactivated = false;
      if (rel.archived === 1) {
        const rv = reviveRelIfArchived(rel, nowMs, params, 'owner', '再次互动重新激活');
        rel = rv.rel;
        reactivated = rv.reactivated;
      }
      const displayName = opts.displayName !== undefined && opts.displayName !== null
        ? cleanLabel(opts.displayName, rel.display_name) : rel.display_name;
      db.prepare('UPDATE persona_relationships SET display_name = ?, last_interaction_at = ?, interaction_count = ?, updated_at = ? WHERE id = ?').run(
        displayName, Math.max(rel.last_interaction_at ?? 0, at), (rel.interaction_count || 0) + 1, nowMs, rel.id,
      );
      relationshipLifecycleCore(params, nowMs, rel.id);
      return {
        ok: true, disabled: false, reactivated,
        relationship: relationshipView(getRelRowById(rel.id), params, nowMs),
      };
    });
  }

  // ── 读取 / 注入 ─────────────────────────────────────────────────────────────
  function listGrowth(options = {}) {
    const params = currentParams();
    const nowMs = currentNow();
    if (params.growth.enabled) transaction(db, () => { growthLifecycleCore(params, nowMs); });
    let rows = db.prepare('SELECT * FROM persona_growth_traits ORDER BY created_at ASC, id ASC').all();
    let statusFilter = null;
    if (options && options.status !== undefined) {
      statusFilter = new Set(Array.isArray(options.status) ? options.status : [options.status]);
    }
    let categoryFilter = null;
    if (options && options.category !== undefined && options.category !== null) {
      categoryFilter = resolveGrowthCategory(options.category) || options.category;
    }
    rows = rows.filter((r) => (!statusFilter || statusFilter.has(r.status)) && (!categoryFilter || r.category === categoryFilter));
    const out = rows.map((row) => {
      const ev = loadGrowthEvidence(row.id);
      return growthTraitView(row, computeGrowthMetrics(row, ev, params, nowMs), params);
    });
    out.sort((a, b) => (b.strength - a.strength) || ((b.lastEvidenceAt || 0) - (a.lastEvidenceAt || 0)));
    return out;
  }

  function getGrowthTrait(id) {
    const params = currentParams();
    const nowMs = currentNow();
    if (!getGrowthRow(id)) return null;
    if (params.growth.enabled) transaction(db, () => { growthLifecycleCore(params, nowMs); });
    const row = getGrowthRow(id);
    if (!row) return null;
    return buildGrowthDetail(row, params, nowMs);
  }

  function composeGrowth() {
    const params = currentParams();
    if (!params.growth.enabled) return '';
    const nowMs = currentNow();
    transaction(db, () => { growthLifecycleCore(params, nowMs); });
    const rows = db.prepare("SELECT * FROM persona_growth_traits WHERE status = 'active'").all();
    const items = rows.map((row) => {
      const ev = loadGrowthEvidence(row.id);
      const m = computeGrowthMetrics(row, ev, params, nowMs);
      return { row, strength: m.strength, locked: row.locked === 1 };
    });
    // 锁定条目优先，其余按 S 从高到低；取前 maxItems（弱项先丢）
    items.sort((a, b) => (Number(b.locked) - Number(a.locked)) || (b.strength - a.strength)
      || ((b.row.activated_at || 0) - (a.row.activated_at || 0)));
    const maxItems = Math.max(1, Math.floor(params.growth.budget.maxItems));
    const chosen = items.slice(0, maxItems);
    if (!chosen.length) return '';
    const optional = chosen.map((it) => `- ${it.row.label || it.row.trait_key}（${growthStrengthWord(it.strength, params.growth.tiers)}）`);
    return packLines('【你成长中的小变化】', [], optional, params.growth.budget.maxChars).trimEnd();
  }

  function listRelationships(options = {}) {
    const params = currentParams();
    const nowMs = currentNow();
    if (params.relationship.enabled) transaction(db, () => { relationshipLifecycleCore(params, nowMs, null); });
    let rows = db.prepare('SELECT * FROM persona_relationships ORDER BY created_at ASC, id ASC').all();
    if (options && options.includeArchived === false) rows = rows.filter((r) => r.archived !== 1);
    const views = rows.map((rel) => relationshipView(rel, params, nowMs, { includeEvidence: options?.includeEvidence === true }));
    views.sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || (Number(b.isOwner) - Number(a.isOwner))
      || ((b.lastInteractionAt || 0) - (a.lastInteractionAt || 0)));
    return views;
  }

  function getRelationship(platform, personId, opts = {}) {
    if (isPlainObject(platform)) {
      opts = personId && isPlainObject(personId) ? personId : {};
      personId = platform.personId ?? platform.userId;
      platform = platform.platform;
    }
    const plat = normalizePlatform(platform);
    const pid = normalizePersonId(personId);
    if (!plat || !pid) return null;
    const params = currentParams();
    const nowMs = currentNow();
    let rel = getRelRow(plat, pid);
    if (!rel) return null;
    if (params.relationship.enabled) transaction(db, () => { relationshipLifecycleCore(params, nowMs, rel.id); });
    rel = getRelRowById(rel.id);
    if (!rel) return null;
    return relationshipView(rel, params, nowMs, { includeEvidence: opts?.includeEvidence === true });
  }

  /**
   * 组装当前对话对象的关系块（≤ budget.maxChars，默认 220 字）。
   * 调用方必须传当前对话对象；无对象 / 未建档 / 已归档 / 开关关闭 → 返回 ''。
   */
  function composeRelationship(target, legacyPlatform, legacyPersonId) {
    const params = currentParams();
    if (!params.relationship.enabled) return '';
    let platform = null;
    let personId = null;
    if (isPlainObject(target)) {
      platform = target.platform;
      personId = target.personId ?? target.userId;
    } else if (typeof target === 'string') {
      platform = target;
      personId = legacyPlatform !== undefined ? legacyPlatform : legacyPersonId;
    }
    const plat = normalizePlatform(platform);
    const pid = normalizePersonId(personId);
    if (!plat || !pid) return '';
    const nowMs = currentNow();
    let rel = getRelRow(plat, pid);
    if (!rel) return '';
    transaction(db, () => { relationshipLifecycleCore(params, nowMs, rel.id); });
    rel = getRelRowById(rel.id);
    if (!rel || rel.archived === 1) return '';

    const view = relationshipView(rel, params, nowMs);
    const ownerPrefix = rel.is_owner === 1 ? '主人' : '对方';
    const namePart = rel.display_name ? `（${rel.display_name}）` : '';
    const mandatory = [`- ${ownerPrefix}${namePart}：${view.closenessTier}；${view.warmthTier}。`];
    if (view.locked.address) mandatory.push(`- 称呼：${view.locked.address}。`);
    if (view.locked.boundaries.length) mandatory.push(`- 雷点：${view.locked.boundaries.join('；')}。`);
    if (view.locked.preferences.length) mandatory.push(`- 偏好：${view.locked.preferences.join('；')}。`);

    const maxTraits = Math.max(1, Math.floor(params.relationship.traits.maxInjected));
    const traitThreshold = params.relationship.traits.thresholds.active;
    const activeTraits = view.traits
      .filter((t) => t.status === 'active' && (t.locked || t.strength >= traitThreshold))
      .sort((a, b) => (b.strength - a.strength) || ((b.lastEvidenceAt || 0) - (a.lastEvidenceAt || 0)))
      .slice(0, maxTraits);
    const optional = [];
    for (const t of activeTraits) {
      if (t.kind === 'style') optional.push(`- 相处：${t.value}（${t.tierWord}）。`);
      else if (t.kind === 'topic') optional.push(`- 共同话题：${t.value}（${t.tierWord}）。`);
      else if (t.kind === 'sensitivity') optional.push(`- 留意：对方似乎不太想多聊“${t.value}”（如果对方主动提起就正常回应）。`);
    }
    return packLines('【你对此刻这个人的关系】', mandatory, optional, params.relationship.budget.maxChars).trimEnd();
  }

  // ── 重算 ───────────────────────────────────────────────────────────────────
  function recomputeGrowth() {
    const params = currentParams();
    if (!params.growth.enabled) return { ok: true, disabled: true, updated: 0, traits: [] };
    const nowMs = currentNow();
    return transaction(db, () => {
      const rows = db.prepare('SELECT * FROM persona_growth_traits ORDER BY created_at ASC, id ASC').all();
      const upd = db.prepare('UPDATE persona_growth_traits SET last_evidence_at = ?, heat = ?, strength = ?, occurrences = ?, distinct_days = ?, last_evaluated_at = ? WHERE id = ?');
      const traits = [];
      for (const row of rows) {
        const ev = loadGrowthEvidence(row.id);
        const m = computeGrowthMetrics(row, ev, params, nowMs);
        upd.run(m.lastEvidenceAt, m.heat, m.strength, m.occurrences, m.distinctDays, nowMs, row.id);
        traits.push({
          id: row.id, traitKey: row.trait_key, category: row.category, status: row.status,
          heat: m.heat, strength: m.strength, occurrences: m.occurrences, distinctDays: m.distinctDays,
          lastEvidenceAt: m.lastEvidenceAt,
        });
      }
      return { ok: true, disabled: false, updated: rows.length, traits };
    });
  }

  function recomputeRelationship(target, maybePersonId) {
    const params = currentParams();
    if (!params.relationship.enabled) return { ok: true, disabled: true, updated: 0, relationships: [] };
    const nowMs = currentNow();
    let relRows;
    if (isPlainObject(target)) {
      const plat = normalizePlatform(target.platform);
      const pid = normalizePersonId(target.personId);
      if (!plat || !pid) return { ok: true, disabled: false, updated: 0, relationships: [] };
      const rel = getRelRow(plat, pid);
      relRows = rel ? [rel] : [];
    } else if (typeof target === 'string') {
      const plat = normalizePlatform(target);
      const pid = normalizePersonId(maybePersonId);
      if (!plat || !pid) return { ok: true, disabled: false, updated: 0, relationships: [] };
      const rel = getRelRow(plat, pid);
      relRows = rel ? [rel] : [];
    } else {
      relRows = db.prepare('SELECT * FROM persona_relationships ORDER BY created_at ASC, id ASC').all();
    }
    return transaction(db, () => {
      const updRel = db.prepare('UPDATE persona_relationships SET closeness = ?, warmth = ?, last_evaluated_at = ? WHERE id = ?');
      const updTrait = db.prepare('UPDATE persona_rel_traits SET last_evidence_at = ?, heat = ?, strength = ?, occurrences = ?, distinct_days = ?, last_evaluated_at = ? WHERE id = ?');
      const relationships = [];
      for (const rel of relRows) {
        const ev = loadRelEvidence(rel.id);
        const sg = loadRelSignals(rel.id);
        const m = computeRelMetrics(rel, ev, sg, params, nowMs);
        updRel.run(m.closeness, m.warmth, nowMs, rel.id);
        for (const t of loadRelTraits(rel.id)) {
          const tev = loadRelTraitEvidence(t.id);
          const tm = computeRelTraitMetrics(t, tev, params, nowMs);
          updTrait.run(tm.lastEvidenceAt, tm.heat, tm.strength, tm.occurrences, tm.distinctDays, nowMs, t.id);
        }
        relationships.push({
          id: rel.id, platform: rel.platform, personId: rel.person_id,
          closeness: m.closeness, rawCloseness: m.rawCloseness, closenessTier: m.closenessTier,
          warmth: m.warmth, warmthTier: m.warmthTier,
        });
      }
      return { ok: true, disabled: false, updated: relRows.length, relationships };
    });
  }

  /** 应用生命周期：阈值状态转换、上限、每日自动转正上限、归档等。 */
  function applyLifecycle() {
    const params = currentParams();
    const nowMs = currentNow();
    if (!params.growth.enabled && !params.relationship.enabled) {
      return {
        ok: true, skipped: true,
        growth: { disabled: true, changed: [] },
        relationship: { disabled: true, archived: [], traitChanges: [] },
      };
    }
    return transaction(db, () => applyLifecycleCore(params, nowMs));
  }

  /** 按当前配置全量重算（指标缓存 + 生命周期）。改完参数后调用即可立刻刷新。 */
  function recomputeAll() {
    const params = currentParams();
    const nowMs = currentNow();
    const growth = recomputeGrowth();
    const relationship = recomputeRelationship();
    let lifecycle;
    if (!params.growth.enabled && !params.relationship.enabled) {
      lifecycle = {
        ok: true,
        growth: { disabled: true, changed: [] },
        relationship: { disabled: true, archived: [], traitChanges: [] },
      };
    } else {
      lifecycle = transaction(db, () => applyLifecycleCore(params, nowMs));
    }
    return {
      ok: true,
      disabled: { growth: !params.growth.enabled, relationship: !params.relationship.enabled },
      growth, relationship, lifecycle,
    };
  }

  // ── 成长层管理 ──────────────────────────────────────────────────────────────
  function growthViewNow(id, params, nowMs) {
    const row = getGrowthRow(id);
    if (!row) return null;
    const ev = loadGrowthEvidence(row.id);
    return growthTraitView(row, computeGrowthMetrics(row, ev, params, nowMs), params);
  }

  function approveGrowthTrait(id, opts = {}) {
    const params = currentParams();
    const nowMs = currentNow();
    return transaction(db, () => {
      const row = getGrowthRow(id);
      if (!row) throw new PersonaError('成长特质不存在', 'not_found');
      const evidence = loadGrowthEvidence(row.id);
      const m = computeGrowthMetrics(row, evidence, params, nowMs);
      const g = params.growth;
      if (row.status === 'active' && row.owner_approved === 1) return growthTraitView(row, m, params);
      const okGate = m.strength >= g.thresholds.active
        && m.occurrences >= g.activeMinOccurrences && m.distinctDays >= g.activeMinDistinctDays;
      if (!okGate) {
        throw new PersonaError('尚未达到生效门槛（S≥生效阈值，自动证据次数与天数达标）', 'not_eligible');
      }
      if (row.status !== 'active') {
        const activeCount = db.prepare("SELECT COUNT(*) AS c FROM persona_growth_traits WHERE status = 'active'").get()?.c || 0;
        if (activeCount >= g.maxActive) throw new PersonaError(`活跃成长特质已达上限 ${g.maxActive}`, 'active_cap_reached');
      }
      const before = growthTraitSnapshot(row);
      const activatedAt = row.status === 'active' ? (row.activated_at ?? nowMs) : nowMs;
      db.prepare("UPDATE persona_growth_traits SET owner_approved = 1, status = 'active', rejection_reason = NULL, activated_at = ?, updated_at = ? WHERE id = ?")
        .run(activatedAt, nowMs, row.id);
      const after = getGrowthRow(row.id);
      logRevision({
        scope: 'growth', targetType: 'growth_trait', targetId: row.id, entityId: row.id,
        action: 'approve', actor: 'owner', reason: opts.reason ? String(opts.reason) : '主人确认转正',
        before, after: growthTraitSnapshot(after), evidenceIds: recentEvidenceIds(evidence), nowMs, params,
      });
      if (g.enabled) growthLifecycleCore(params, nowMs);
      return growthViewNow(row.id, params, nowMs);
    });
  }

  function rejectGrowthTrait(id, opts = {}) {
    const params = currentParams();
    const nowMs = currentNow();
    return transaction(db, () => {
      const row = getGrowthRow(id);
      if (!row) throw new PersonaError('成长特质不存在', 'not_found');
      const before = growthTraitSnapshot(row);
      const reason = typeof opts === 'string' ? opts : (opts.reason ? String(opts.reason) : 'rejected');
      db.prepare("UPDATE persona_growth_traits SET status = 'rejected', locked = 0, lock_expires_at = NULL, owner_approved = 0, rejection_reason = ?, updated_at = ? WHERE id = ?")
        .run(reason, nowMs, row.id);
      const after = getGrowthRow(row.id);
      logRevision({
        scope: 'growth', targetType: 'growth_trait', targetId: row.id, entityId: row.id,
        action: 'reject', actor: 'owner', reason, before, after: growthTraitSnapshot(after), evidenceIds: [], nowMs, params,
      });
      return growthViewNow(row.id, params, nowMs);
    });
  }

  function setGrowthTraitLocked(id, locked, opts = {}) {
    const params = currentParams();
    const nowMs = currentNow();
    return transaction(db, () => {
      const row = getGrowthRow(id);
      if (!row) throw new PersonaError('成长特质不存在', 'not_found');
      const before = growthTraitSnapshot(row);
      if (locked) {
        const expiry = resolveLockExpiry(opts || {}, nowMs);
        db.prepare(`UPDATE persona_growth_traits SET locked = 1, lock_expires_at = ?, owner_approved = 1, rejection_reason = NULL,
          status = 'active', source = ?, activated_at = ?, updated_at = ? WHERE id = ?`).run(
          expiry.provided ? expiry.value : null, row.source === 'auto' ? 'manual' : row.source,
          row.status === 'active' ? (row.activated_at ?? nowMs) : nowMs, nowMs, row.id,
        );
        const after = getGrowthRow(row.id);
        logRevision({
          scope: 'growth', targetType: 'growth_trait', targetId: row.id, entityId: row.id,
          action: 'lock', actor: 'owner', reason: (opts && opts.reason) ? String(opts.reason) : '主人锁定成长特质',
          before, after: growthTraitSnapshot(after), evidenceIds: [], nowMs, params,
        });
        return growthViewNow(row.id, params, nowMs);
      }
      db.prepare("UPDATE persona_growth_traits SET locked = 0, lock_expires_at = NULL, updated_at = ? WHERE id = ?").run(nowMs, row.id);
      const after = getGrowthRow(row.id);
      logRevision({
        scope: 'growth', targetType: 'growth_trait', targetId: row.id, entityId: row.id,
        action: 'unlock', actor: 'owner', reason: (opts && opts.reason) ? String(opts.reason) : '主人解锁成长特质',
        before, after: growthTraitSnapshot(after), evidenceIds: [], nowMs, params,
      });
      if (params.growth.enabled) growthLifecycleCore(params, nowMs);
      return growthViewNow(row.id, params, nowMs);
    });
  }

  /** 主人手改成长强度：strength 传 0~1 的数；传 null 恢复按证据自动算。 */
  function setGrowthTraitScore(id, strength, opts = {}) {
    const params = currentParams();
    const nowMs = currentNow();
    let value = null;
    if (strength !== null && strength !== undefined) {
      const n = Number(strength);
      if (!Number.isFinite(n) || n < 0 || n > 1) throw new PersonaError('强度必须在 0 到 1 之间（或传 null 恢复自动）', 'invalid_score');
      value = Math.round(n * 10000) / 10000;
    }
    return transaction(db, () => {
      const row = getGrowthRow(id);
      if (!row) throw new PersonaError('成长特质不存在', 'not_found');
      const before = growthTraitSnapshot(row);
      db.prepare('UPDATE persona_growth_traits SET manual_strength = ?, updated_at = ? WHERE id = ?').run(value, nowMs, row.id);
      const after = getGrowthRow(row.id);
      logRevision({
        scope: 'growth', targetType: 'growth_trait', targetId: row.id, entityId: row.id,
        action: 'set_score', actor: 'owner', reason: opts.reason ? String(opts.reason) : (value === null ? '恢复自动强度' : '主人手改成长强度'),
        before, after: growthTraitSnapshot(after), evidenceIds: [], nowMs, params,
      });
      if (params.growth.enabled) growthLifecycleCore(params, nowMs);
      return growthViewNow(row.id, params, nowMs);
    });
  }

  function editGrowthTrait(id, patch = {}) {
    if (!isPlainObject(patch)) throw new PersonaError('patch 必须是对象', 'invalid_patch');
    const params = currentParams();
    const nowMs = currentNow();
    return transaction(db, () => {
      const row = getGrowthRow(id);
      if (!row) throw new PersonaError('成长特质不存在', 'not_found');
      const before = growthTraitSnapshot(row);
      let category = row.category;
      let key = growthKeyOf(row);
      let label = row.label;
      let description = row.description;
      let locked = row.locked;
      let lockExpiresAt = row.lock_expires_at ?? null;
      let ownerApproved = row.owner_approved;
      let status = row.status;
      let rejectionReason = row.rejection_reason ?? null;
      let source = row.source;
      let activatedAt = row.activated_at ?? null;

      if (hasOwn(patch, 'category')) {
        const c = resolveGrowthCategory(patch.category);
        if (!c) throw new PersonaError('成长类别不合法（verbal / interest / self）', 'invalid_category');
        category = c;
      }
      if (hasOwn(patch, 'key')) {
        const k = normalizeGrowthKey(patch.key, category);
        if (!k) throw new PersonaError('成长特质 key 不能为空', 'invalid_key');
        key = k;
      }
      const newTraitKey = `${category}:${key}`;
      if (newTraitKey !== row.trait_key) {
        const other = getGrowthRowByKey(newTraitKey);
        if (other && other.id !== row.id) throw new PersonaError('已存在同名成长特质', 'duplicate_key');
      }
      if (hasOwn(patch, 'label')) label = cleanLabel(patch.label, key);
      if (hasOwn(patch, 'description')) description = cleanDescription(patch.description);
      if (hasOwn(patch, 'locked')) {
        if (patch.locked) {
          if (status !== 'active') activatedAt = nowMs;
          locked = 1;
          ownerApproved = 1;
          status = 'active';
          rejectionReason = null;
          if (hasOwn(patch, 'expiresAt') || hasOwn(patch, 'expiresInDays') || hasOwn(patch, 'lockExpiresAt')) {
            const ex = resolveLockExpiry(patch, nowMs);
            lockExpiresAt = ex.provided ? ex.value : null;
          }
        } else {
          locked = 0;
          lockExpiresAt = null;
        }
      } else if (hasOwn(patch, 'lockExpiresAt') || hasOwn(patch, 'expiresAt') || hasOwn(patch, 'expiresInDays')) {
        const ex = resolveLockExpiry(patch, nowMs);
        if (ex.provided) lockExpiresAt = ex.value;
      }
      db.prepare(`UPDATE persona_growth_traits SET trait_key = ?, category = ?, label = ?, description = ?, status = ?, locked = ?,
        lock_expires_at = ?, owner_approved = ?, rejection_reason = ?, source = ?, activated_at = ?, updated_at = ? WHERE id = ?`).run(
        newTraitKey, category, label, description, status, locked, lockExpiresAt, ownerApproved, rejectionReason, source, activatedAt, nowMs, row.id,
      );
      const updated = getGrowthRow(row.id);
      logRevision({
        scope: 'growth', targetType: 'growth_trait', targetId: row.id, entityId: row.id,
        action: 'edit', actor: 'owner', reason: patch.reason ? String(patch.reason) : '主人编辑成长特质',
        before, after: growthTraitSnapshot(updated), evidenceIds: [], nowMs, params,
      });
      if (params.growth.enabled) growthLifecycleCore(params, nowMs);
      return growthViewNow(row.id, params, nowMs);
    });
  }

  function deleteGrowthTrait(id) {
    const params = currentParams();
    const nowMs = currentNow();
    return transaction(db, () => {
      const row = getGrowthRow(id);
      if (!row) return { ok: false, deleted: 0, reason: 'not_found' };
      const before = growthTraitSnapshot(row);
      const evCount = db.prepare('SELECT COUNT(*) AS c FROM persona_growth_evidence WHERE trait_id = ?').get(row.id)?.c || 0;
      db.prepare('DELETE FROM persona_growth_evidence WHERE trait_id = ?').run(row.id);
      db.prepare('DELETE FROM persona_growth_traits WHERE id = ?').run(row.id);
      logRevision({
        scope: 'growth', targetType: 'growth_trait', targetId: row.id, entityId: row.id,
        action: 'delete', actor: 'owner', reason: '主人删除成长特质', before, after: null,
        evidenceIds: [], nowMs, params,
      });
      return { ok: true, deleted: 1, deletedEvidence: evCount };
    });
  }

  function clearGrowth() {
    const params = currentParams();
    const nowMs = currentNow();
    return transaction(db, () => {
      const traits = db.prepare('SELECT COUNT(*) AS c FROM persona_growth_traits').get()?.c || 0;
      const evidence = db.prepare('SELECT COUNT(*) AS c FROM persona_growth_evidence').get()?.c || 0;
      db.prepare('DELETE FROM persona_growth_evidence').run();
      db.prepare('DELETE FROM persona_growth_traits').run();
      db.prepare("DELETE FROM persona_revisions WHERE scope = 'growth'").run();
      logRevision({
        scope: 'growth', targetType: 'collection', targetId: 'all', entityId: 'growth',
        action: 'clear', actor: 'owner', reason: '清空成长层', before: { traits, evidence }, after: { traits: 0, evidence: 0 },
        evidenceIds: [], nowMs, params,
      });
      return { ok: true, deletedTraits: traits, deletedEvidence: evidence };
    });
  }

  // ── 关系层管理 ──────────────────────────────────────────────────────────────
  function requireTarget(platform, personId) {
    const plat = normalizePlatform(platform);
    const pid = normalizePersonId(personId);
    if (!plat || !pid) throw new PersonaError('platform 和 personId 不能为空', 'invalid_target');
    return { plat, pid };
  }

  function relViewNow(plat, pid, params, nowMs, opts = {}) {
    const rel = getRelRow(plat, pid);
    if (!rel) return null;
    return relationshipView(rel, params, nowMs, opts);
  }

  function ensureRelationship(platform, personId, opts = {}) {
    const { plat, pid } = requireTarget(platform ?? opts.platform, personId ?? opts.personId);
    const params = currentParams();
    const nowMs = currentNow();
    return transaction(db, () => {
      let rel = getRelRow(plat, pid);
      if (!rel) {
        const to = opts.at !== undefined ? parseTimeMs(opts.at, nowMs) : nowMs;
        const ensured = ensureRelExists(plat, pid, nowMs, params, {
          displayName: opts.displayName ?? '', isOwner: opts.isOwner === true, pinned: opts.pinned === true,
          firstMetAt: to, actor: 'owner', reason: opts.reason ? String(opts.reason) : '建档',
        });
        rel = ensured.rel;
      } else {
        const before = relationshipSnapshot(rel);
        let displayName = rel.display_name;
        let isOwner = rel.is_owner;
        let pinned = rel.pinned;
        let archived = rel.archived;
        let archivedAt = rel.archived_at ?? null;
        let summary = rel.archive_summary;
        if (opts.displayName !== undefined && opts.displayName !== null) displayName = cleanLabel(opts.displayName, rel.display_name);
        if (opts.isOwner !== undefined) isOwner = opts.isOwner ? 1 : 0;
        if (opts.pinned !== undefined) pinned = opts.pinned ? 1 : 0;
        if (pinned === 1 && archived === 1) {
          archived = 0;
          archivedAt = null;
          summary = '';
        }
        if (displayName !== rel.display_name || isOwner !== rel.is_owner || pinned !== rel.pinned || archived !== rel.archived) {
          db.prepare('UPDATE persona_relationships SET display_name = ?, is_owner = ?, pinned = ?, archived = ?, archived_at = ?, archive_summary = ?, updated_at = ? WHERE id = ?')
            .run(displayName, isOwner, pinned, archived, archivedAt, summary, nowMs, rel.id);
          const after = getRelRowById(rel.id);
          logRevision({
            scope: 'relationship', targetType: 'relationship', targetId: rel.id, entityId: rel.id,
            action: 'edit', actor: 'owner', reason: opts.reason ? String(opts.reason) : '更新关系档案',
            before, after: relationshipSnapshot(after), evidenceIds: [], nowMs, params,
          });
          rel = after;
        }
      }
      if (params.relationship.enabled) relationshipLifecycleCore(params, nowMs, rel.id);
      return relViewNow(plat, pid, params, nowMs);
    });
  }

  /** 标记 / 取消主人；默认 isOwner=true。主人先验与 0.8 保底立即生效。 */
  function markOwner(platform, personId, opts = {}) {
    const isOwner = opts.isOwner !== false;
    return ensureRelationship(platform, personId, {
      ...opts, isOwner,
      reason: opts.reason ?? (isOwner ? '标记为主人' : '取消主人标记'),
    });
  }

  function setRelationshipLocks(platform, personId, patch = {}) {
    const { plat, pid } = requireTarget(platform, personId);
    if (!isPlainObject(patch)) throw new PersonaError('patch 必须是对象', 'invalid_patch');
    const params = currentParams();
    const nowMs = currentNow();
    return transaction(db, () => {
      let { rel } = ensureRelExists(plat, pid, nowMs, params, {
        actor: 'owner', reason: '设置锁定项建档', displayName: patch.displayName ?? '',
      });
      const before = relationshipSnapshot(rel);
      let address = rel.locked_address ?? null;
      let boundaries = parseJsonArray(rel.locked_boundaries_json);
      let preferences = parseJsonArray(rel.locked_preferences_json);
      if (hasOwn(patch, 'address')) {
        address = patch.address === null || patch.address === undefined || String(patch.address).trim() === ''
          ? null : truncateText(String(patch.address).trim().replace(/\s+/g, ' '), 80);
      }
      if (hasOwn(patch, 'boundaries')) boundaries = normalizeStringList(patch.boundaries);
      if (hasOwn(patch, 'preferences')) preferences = normalizeStringList(patch.preferences);
      const boundariesJson = toJson(boundaries);
      const preferencesJson = toJson(preferences);
      if (address !== (rel.locked_address ?? null) || boundariesJson !== rel.locked_boundaries_json || preferencesJson !== rel.locked_preferences_json) {
        db.prepare('UPDATE persona_relationships SET locked_address = ?, locked_boundaries_json = ?, locked_preferences_json = ?, updated_at = ? WHERE id = ?')
          .run(address, boundariesJson, preferencesJson, nowMs, rel.id);
        const after = getRelRowById(rel.id);
        logRevision({
          scope: 'relationship', targetType: 'relationship', targetId: rel.id, entityId: rel.id,
          action: 'set_locks', actor: 'owner', reason: patch.reason ? String(patch.reason) : '更新锁定项（称呼/雷点/偏好）',
          before, after: relationshipSnapshot(after), evidenceIds: [], nowMs, params,
        });
      }
      return relViewNow(plat, pid, params, nowMs);
    });
  }

  /** 主人手改亲近度/温度：字段传数值覆盖，传 null 恢复自动；未传的字段保持原样。 */
  function setRelationshipScores(platform, personId, patch = {}, opts = {}) {
    const { plat, pid } = requireTarget(platform, personId);
    if (!isPlainObject(patch)) throw new PersonaError('patch 必须是对象', 'invalid_patch');
    const params = currentParams();
    const nowMs = currentNow();
    const parse = (v, key, min, max) => {
      if (v === null || v === undefined) return null;
      const n = Number(v);
      if (!Number.isFinite(n) || n < min || n > max) throw new PersonaError(`${key} 必须在 ${min} 到 ${max} 之间（或传 null 恢复自动）`, 'invalid_score');
      return Math.round(n * 10000) / 10000;
    };
    let closenessHas = false;
    let warmthHas = false;
    let closeness = null;
    let warmth = null;
    if (hasOwn(patch, 'closeness')) { closenessHas = true; closeness = parse(patch.closeness, '亲近度', 0, 1); }
    if (hasOwn(patch, 'warmth')) { warmthHas = true; warmth = parse(patch.warmth, '温度', -1, 1); }
    if (!closenessHas && !warmthHas) throw new PersonaError('没有可修改的分数', 'invalid_patch');
    return transaction(db, () => {
      const rel = getRelRow(plat, pid);
      if (!rel) throw new PersonaError('关系不存在', 'not_found');
      const before = relationshipSnapshot(rel);
      db.prepare(`UPDATE persona_relationships SET manual_closeness = CASE WHEN ? = 1 THEN ? ELSE manual_closeness END,
        manual_warmth = CASE WHEN ? = 1 THEN ? ELSE manual_warmth END, updated_at = ? WHERE id = ?`)
        .run(closenessHas ? 1 : 0, closeness, warmthHas ? 1 : 0, warmth, nowMs, rel.id);
      const after = getRelRowById(rel.id);
      logRevision({
        scope: 'relationship', targetType: 'relationship', targetId: rel.id, entityId: rel.id,
        action: 'set_score', actor: 'owner', reason: opts.reason ? String(opts.reason) : '主人手改关系分数',
        before, after: relationshipSnapshot(after), evidenceIds: [], nowMs, params,
      });
      if (params.relationship.enabled) relationshipLifecycleCore(params, nowMs, rel.id);
      return relViewNow(plat, pid, params, nowMs);
    });
  }

  /** 添加一条锁定项：kind = address | boundary | preference（也接受中文别名）。 */
  function lockRelationshipItem(platform, personId, item = {}) {
    const { plat, pid } = requireTarget(platform, personId);
    if (!isPlainObject(item)) throw new PersonaError('item 必须是对象', 'invalid_patch');
    const kind = resolveLockKind(item.kind ?? item.type);
    if (!kind) throw new PersonaError('kind 只能是 address / boundary / preference', 'invalid_kind');
    const value = firstNonEmptyString(item.value, item.text);
    if (!value) throw new PersonaError('锁定项内容不能为空', 'invalid_value');
    if (kind === 'address') return setRelationshipLocks(plat, pid, { address: value, reason: item.reason });
    const rel = getRelRow(plat, pid);
    const key = kind === 'boundary' ? 'boundaries' : 'preferences';
    const jsonCol = kind === 'boundary' ? 'locked_boundaries_json' : 'locked_preferences_json';
    const list = rel ? parseJsonArray(rel[jsonCol]) : [];
    const next = normalizeStringList([...list, value]);
    return setRelationshipLocks(plat, pid, { [key]: next, reason: item.reason });
  }

  /** 移除锁定项：value 省略时清空该类全部；address 直接清空称呼。 */
  function unlockRelationshipItem(platform, personId, item = {}) {
    const { plat, pid } = requireTarget(platform, personId);
    const kind = resolveLockKind(item?.kind ?? item?.type);
    if (!kind) throw new PersonaError('kind 只能是 address / boundary / preference', 'invalid_kind');
    if (kind === 'address') return setRelationshipLocks(plat, pid, { address: null, reason: item?.reason });
    const rel = getRelRow(plat, pid);
    if (!rel) return null;
    const key = kind === 'boundary' ? 'boundaries' : 'preferences';
    const jsonCol = kind === 'boundary' ? 'locked_boundaries_json' : 'locked_preferences_json';
    const list = parseJsonArray(rel[jsonCol]);
    const value = firstNonEmptyString(item?.value, item?.text);
    const next = value ? list.filter((x) => x !== truncateText(value, 80)) : [];
    return setRelationshipLocks(plat, pid, { [key]: next, reason: item?.reason });
  }

  function pinRelationship(platform, personId, pinned = true) {
    const { plat, pid } = requireTarget(platform, personId);
    const params = currentParams();
    const nowMs = currentNow();
    return transaction(db, () => {
      let { rel } = ensureRelExists(plat, pid, nowMs, params, { actor: 'owner', reason: '建档' });
      const before = relationshipSnapshot(rel);
      const pin = pinned ? 1 : 0;
      let archived = rel.archived;
      let archivedAt = rel.archived_at ?? null;
      let summary = rel.archive_summary;
      if (pin === 1 && archived === 1) {
        archived = 0;
        archivedAt = null;
        summary = '';
      }
      if (pin !== rel.pinned || archived !== rel.archived) {
        db.prepare('UPDATE persona_relationships SET pinned = ?, archived = ?, archived_at = ?, archive_summary = ?, updated_at = ? WHERE id = ?')
          .run(pin, archived, archivedAt, summary, nowMs, rel.id);
        const after = getRelRowById(rel.id);
        logRevision({
          scope: 'relationship', targetType: 'relationship', targetId: rel.id, entityId: rel.id,
          action: pin ? 'pin' : 'unpin', actor: 'owner', reason: pin ? '主人固定保留（永不自动归档）' : '取消固定',
          before, after: relationshipSnapshot(after), evidenceIds: [], nowMs, params,
        });
        rel = after;
      }
      return relViewNow(plat, pid, params, nowMs);
    });
  }

  function archiveRelationship(platform, personId, opts = {}) {
    const { plat, pid } = requireTarget(platform, personId);
    const params = currentParams();
    const nowMs = currentNow();
    return transaction(db, () => {
      const rel = getRelRow(plat, pid);
      if (!rel) throw new PersonaError('关系不存在', 'not_found');
      if (rel.archived === 1) return relViewNow(plat, pid, params, nowMs);
      const before = relationshipSnapshot(rel);
      const ev = loadRelEvidence(rel.id);
      const sg = loadRelSignals(rel.id);
      const metrics = computeRelMetrics(rel, ev, sg, params, nowMs);
      const traits = loadRelTraits(rel.id).map((row) => {
        const tev = loadRelTraitEvidence(row.id);
        return { kind: row.kind, value: row.value, status: row.status, strength: computeRelTraitMetrics(row, tev, params, nowMs).strength };
      });
      const summary = buildArchiveSummary(rel, metrics, traits);
      db.prepare('UPDATE persona_relationships SET archived = 1, archived_at = ?, archive_summary = ?, updated_at = ? WHERE id = ?').run(nowMs, summary, nowMs, rel.id);
      const after = getRelRowById(rel.id);
      logRevision({
        scope: 'relationship', targetType: 'relationship', targetId: rel.id, entityId: rel.id,
        action: 'archive', actor: 'owner', reason: opts.reason ? String(opts.reason) : '手动归档',
        before, after: relationshipSnapshot(after), evidenceIds: [], nowMs, params,
      });
      return relViewNow(plat, pid, params, nowMs);
    });
  }

  function reactivateRelationship(platform, personId, opts = {}) {
    const { plat, pid } = requireTarget(platform, personId);
    const params = currentParams();
    const nowMs = currentNow();
    return transaction(db, () => {
      const rel = getRelRow(plat, pid);
      if (!rel) throw new PersonaError('关系不存在', 'not_found');
      if (rel.archived === 1) {
        const before = relationshipSnapshot(rel);
        db.prepare("UPDATE persona_relationships SET archived = 0, archived_at = NULL, archive_summary = '', last_interaction_at = ?, updated_at = ? WHERE id = ?")
          .run(nowMs, nowMs, rel.id);
        const after = getRelRowById(rel.id);
        logRevision({
          scope: 'relationship', targetType: 'relationship', targetId: rel.id, entityId: rel.id,
          action: 'revive', actor: 'owner', reason: opts.reason ? String(opts.reason) : '手动重新激活',
          before, after: relationshipSnapshot(after), evidenceIds: [], nowMs, params,
        });
      }
      if (params.relationship.enabled) relationshipLifecycleCore(params, nowMs, rel.id);
      return relViewNow(plat, pid, params, nowMs);
    });
  }

  /** 关系层重置此人：清空证据/特质/信号，回到初始（默认保留主人/固定身份，不保留锁定项）。 */
  function resetRelationship(platform, personId, opts = {}) {
    const { plat, pid } = requireTarget(platform, personId);
    const params = currentParams();
    const nowMs = currentNow();
    return transaction(db, () => {
      const rel = getRelRow(plat, pid);
      if (!rel) throw new PersonaError('关系不存在', 'not_found');
      const before = relationshipSnapshot(rel);
      const keepLocks = opts.keepLocks === true;
      const keepPinned = opts.keepPinned !== false;
      const keepOwner = opts.keepOwner !== false;
      db.prepare('DELETE FROM persona_rel_trait_evidence WHERE trait_id IN (SELECT id FROM persona_rel_traits WHERE rel_id = ?)').run(rel.id);
      db.prepare('DELETE FROM persona_rel_traits WHERE rel_id = ?').run(rel.id);
      db.prepare('DELETE FROM persona_rel_evidence WHERE rel_id = ?').run(rel.id);
      db.prepare('DELETE FROM persona_rel_signals WHERE rel_id = ?').run(rel.id);
      const address = keepLocks ? rel.locked_address : null;
      const boundaries = keepLocks ? rel.locked_boundaries_json : '[]';
      const preferences = keepLocks ? rel.locked_preferences_json : '[]';
      db.prepare(`UPDATE persona_relationships SET closeness = 0, warmth = 0, manual_closeness = NULL, manual_warmth = NULL, interaction_count = 0, first_met_at = ?, last_interaction_at = ?,
        archived = 0, archived_at = NULL, archive_summary = '', is_owner = ?, pinned = ?, locked_address = ?, locked_boundaries_json = ?,
        locked_preferences_json = ?, updated_at = ?, last_evaluated_at = NULL WHERE id = ?`).run(
        nowMs, nowMs, keepOwner ? rel.is_owner : 0, keepPinned ? rel.pinned : 0,
        address, boundaries, preferences, nowMs, rel.id,
      );
      const after = getRelRowById(rel.id);
      logRevision({
        scope: 'relationship', targetType: 'relationship', targetId: rel.id, entityId: rel.id,
        action: 'reset', actor: 'owner', reason: opts.reason ? String(opts.reason) : '关系层重置此人',
        before, after: relationshipSnapshot(after), evidenceIds: [], nowMs, params,
      });
      if (params.relationship.enabled) relationshipLifecycleCore(params, nowMs, rel.id);
      return relViewNow(plat, pid, params, nowMs);
    });
  }

  /** 忘记这个人：真删记录及其全部证据/特质。 */
  function forgetRelationship(platform, personId) {
    const { plat, pid } = requireTarget(platform, personId);
    const params = currentParams();
    const nowMs = currentNow();
    return transaction(db, () => {
      const rel = getRelRow(plat, pid);
      if (!rel) return { ok: false, deleted: 0, reason: 'not_found' };
      const traitCount = db.prepare('SELECT COUNT(*) AS c FROM persona_rel_traits WHERE rel_id = ?').get(rel.id)?.c || 0;
      const traitIds = db.prepare('SELECT id FROM persona_rel_traits WHERE rel_id = ?').all(rel.id).map((r) => r.id);
      db.prepare('DELETE FROM persona_rel_trait_evidence WHERE trait_id IN (SELECT id FROM persona_rel_traits WHERE rel_id = ?)').run(rel.id);
      db.prepare('DELETE FROM persona_rel_traits WHERE rel_id = ?').run(rel.id);
      db.prepare('DELETE FROM persona_rel_evidence WHERE rel_id = ?').run(rel.id);
      db.prepare('DELETE FROM persona_rel_signals WHERE rel_id = ?').run(rel.id);
      db.prepare('DELETE FROM persona_relationships WHERE id = ?').run(rel.id);
      // 真删：同时清掉这个人的关系版本历史（其中可能留有称呼/雷点等快照）
      db.prepare("DELETE FROM persona_revisions WHERE scope = 'relationship' AND (entity_id = ? OR target_id = ?)").run(rel.id, rel.id);
      const delTraitRev = db.prepare("DELETE FROM persona_revisions WHERE scope = 'relationship' AND target_id = ?");
      for (const tid of traitIds) delTraitRev.run(tid);
      logRevision({
        scope: 'relationship', targetType: 'relationship', targetId: rel.id, entityId: rel.id,
        action: 'forget', actor: 'owner', reason: '忘记这个人（真删）', before: null, after: { deleted: true },
        evidenceIds: [], nowMs, params,
      });
      return { ok: true, deleted: 1, deletedTraits: traitCount, id: rel.id };
    });
  }

  function clearRelationships() {
    const params = currentParams();
    const nowMs = currentNow();
    return transaction(db, () => {
      const relationships = db.prepare('SELECT COUNT(*) AS c FROM persona_relationships').get()?.c || 0;
      const traits = db.prepare('SELECT COUNT(*) AS c FROM persona_rel_traits').get()?.c || 0;
      db.prepare('DELETE FROM persona_rel_trait_evidence').run();
      db.prepare('DELETE FROM persona_rel_traits').run();
      db.prepare('DELETE FROM persona_rel_evidence').run();
      db.prepare('DELETE FROM persona_rel_signals').run();
      db.prepare('DELETE FROM persona_relationships').run();
      db.prepare("DELETE FROM persona_revisions WHERE scope = 'relationship'").run();
      logRevision({
        scope: 'relationship', targetType: 'collection', targetId: 'all', entityId: 'relationships',
        action: 'clear', actor: 'owner', reason: '清空关系层',
        before: { relationships, traits }, after: { relationships: 0, traits: 0 }, evidenceIds: [], nowMs, params,
      });
      return { ok: true, deletedRelationships: relationships, deletedTraits: traits };
    });
  }

  function findRelTrait(relId, ref) {
    if (isPlainObject(ref)) {
      if (ref.id !== undefined && ref.id !== null) {
        const byId = db.prepare('SELECT * FROM persona_rel_traits WHERE rel_id = ? AND id = ?').get(relId, String(ref.id));
        if (byId) return byId;
      }
      const kind = ref.kind !== undefined ? resolveRelTraitKind(ref.kind) : null;
      const value = ref.value !== undefined ? normalizeRelTraitValue(ref.value, kind || 'topic') : '';
      if (kind && value) {
        return db.prepare('SELECT * FROM persona_rel_traits WHERE rel_id = ? AND trait_key = ?').get(relId, `${kind}:${value}`) || null;
      }
      return null;
    }
    const s = String(ref ?? '').trim();
    if (!s) return null;
    let t = db.prepare('SELECT * FROM persona_rel_traits WHERE rel_id = ? AND id = ?').get(relId, s);
    if (t) return t;
    t = db.prepare('SELECT * FROM persona_rel_traits WHERE rel_id = ? AND trait_key = ?').get(relId, s);
    if (t) return t;
    const rows = db.prepare('SELECT * FROM persona_rel_traits WHERE rel_id = ? AND value = ?').all(relId, s);
    return rows.length === 1 ? rows[0] : null;
  }

  function findTraitByRefOrThrow(relId, ref) {
    const rel = getRelRowById(relId);
    if (!rel) throw new PersonaError('关系不存在', 'not_found');
    const t = findRelTrait(relId, ref);
    if (!t) throw new PersonaError('关系特质不存在', 'not_found');
    return { rel, trait: t };
  }

  function relTraitViewNow(traitId, params, nowMs, includeEvidence = false) {
    const row = db.prepare('SELECT * FROM persona_rel_traits WHERE id = ?').get(traitId);
    if (!row) return null;
    return buildRelTraitDetail(row, params, nowMs, includeEvidence);
  }

  /** 编辑关系特质：label / value / kind / locked；锁定会立刻生效且保留。 */
  function updateRelationshipTrait(platform, personId, traitRef, patch = {}) {
    const { plat, pid } = requireTarget(platform, personId);
    if (!isPlainObject(patch)) throw new PersonaError('patch 必须是对象', 'invalid_patch');
    const params = currentParams();
    const nowMs = currentNow();
    return transaction(db, () => {
      const rel = getRelRow(plat, pid);
      if (!rel) throw new PersonaError('关系不存在', 'not_found');
      const row = findRelTrait(rel.id, traitRef);
      if (!row) throw new PersonaError('关系特质不存在', 'not_found');
      const before = relTraitSnapshot(row);
      let kind = row.kind;
      let value = row.value;
      let label = row.label;
      let locked = row.locked;
      let ownerApproved = row.owner_approved;
      let status = row.status;
      let rejectionReason = row.rejection_reason ?? null;
      let activatedAt = row.activated_at ?? null;
      let source = row.source;

      if (hasOwn(patch, 'kind')) {
        const k = resolveRelTraitKind(patch.kind);
        if (!k) throw new PersonaError('关系特质类别不合法（topic / style / sensitivity）', 'invalid_kind');
        kind = k;
      }
      if (hasOwn(patch, 'value')) {
        const v = normalizeRelTraitValue(patch.value, kind);
        if (!v) throw new PersonaError('关系特质值不能为空', 'invalid_value');
        value = v;
      }
      const newTraitKey = `${kind}:${value}`;
      if (newTraitKey !== row.trait_key) {
        const other = db.prepare('SELECT id FROM persona_rel_traits WHERE rel_id = ? AND trait_key = ?').get(rel.id, newTraitKey);
        if (other && other.id !== row.id) throw new PersonaError('已存在同名关系特质', 'duplicate_key');
      }
      if (hasOwn(patch, 'label')) label = cleanLabel(patch.label, value);
      else if ((hasOwn(patch, 'value') || hasOwn(patch, 'kind')) && (!row.label || row.label === row.value)) label = value;
      if (hasOwn(patch, 'locked')) {
        if (patch.locked) {
          if (status !== 'active') activatedAt = nowMs;
          locked = 1;
          ownerApproved = 1;
          status = 'active';
          rejectionReason = null;
          source = 'owner';
        } else {
          locked = 0;
        }
      }
      db.prepare(`UPDATE persona_rel_traits SET trait_key = ?, kind = ?, value = ?, label = ?, status = ?, locked = ?, owner_approved = ?,
        rejection_reason = ?, source = ?, activated_at = ?, updated_at = ? WHERE id = ?`).run(
        newTraitKey, kind, value, label, status, locked, ownerApproved, rejectionReason, source, activatedAt, nowMs, row.id,
      );
      const after = db.prepare('SELECT * FROM persona_rel_traits WHERE id = ?').get(row.id);
      logRevision({
        scope: 'relationship', targetType: 'rel_trait', targetId: row.id, entityId: rel.id,
        action: 'trait_edit', actor: 'owner', reason: patch.reason ? String(patch.reason) : '主人编辑关系特质',
        before, after: relTraitSnapshot(after), evidenceIds: [], nowMs, params,
      });
      if (params.relationship.enabled) relationshipLifecycleCore(params, nowMs, rel.id);
      return relTraitViewNow(row.id, params, nowMs);
    });
  }

  /** 主人手改关系特质强度：strength 传 0~1 的数；传 null 恢复自动。 */
  function setRelTraitScore(platform, personId, traitRef, strength, opts = {}) {
    const { plat, pid } = requireTarget(platform, personId);
    const params = currentParams();
    const nowMs = currentNow();
    let value = null;
    if (strength !== null && strength !== undefined) {
      const n = Number(strength);
      if (!Number.isFinite(n) || n < 0 || n > 1) throw new PersonaError('强度必须在 0 到 1 之间（或传 null 恢复自动）', 'invalid_score');
      value = Math.round(n * 10000) / 10000;
    }
    return transaction(db, () => {
      const rel = getRelRow(plat, pid);
      if (!rel) throw new PersonaError('关系不存在', 'not_found');
      const row = findRelTrait(rel.id, traitRef);
      if (!row) throw new PersonaError('关系特质不存在', 'not_found');
      const before = relTraitSnapshot(row);
      db.prepare('UPDATE persona_rel_traits SET manual_strength = ?, updated_at = ? WHERE id = ?').run(value, nowMs, row.id);
      const after = db.prepare('SELECT * FROM persona_rel_traits WHERE id = ?').get(row.id);
      logRevision({
        scope: 'relationship', targetType: 'rel_trait', targetId: row.id, entityId: rel.id,
        action: 'set_score', actor: 'owner', reason: opts?.reason ? String(opts.reason) : (value === null ? '恢复自动强度' : '主人手改关系特质强度'),
        before, after: relTraitSnapshot(after), evidenceIds: [], nowMs, params,
      });
      if (params.relationship.enabled) relationshipLifecycleCore(params, nowMs, rel.id);
      return relTraitViewNow(row.id, params, nowMs);
    });
  }

  function rejectRelationshipTrait(platform, personId, traitRef, reason = '') {
    const { plat, pid } = requireTarget(platform, personId);
    const params = currentParams();
    const nowMs = currentNow();
    return transaction(db, () => {
      const rel = getRelRow(plat, pid);
      if (!rel) throw new PersonaError('关系不存在', 'not_found');
      const row = findRelTrait(rel.id, traitRef);
      if (!row) throw new PersonaError('关系特质不存在', 'not_found');
      const before = relTraitSnapshot(row);
      const why = (typeof reason === 'string' && reason.trim()) ? reason.trim() : 'rejected';
      db.prepare("UPDATE persona_rel_traits SET status = 'rejected', locked = 0, owner_approved = 0, rejection_reason = ?, updated_at = ? WHERE id = ?")
        .run(why, nowMs, row.id);
      const after = db.prepare('SELECT * FROM persona_rel_traits WHERE id = ?').get(row.id);
      logRevision({
        scope: 'relationship', targetType: 'rel_trait', targetId: row.id, entityId: rel.id,
        action: 'trait_reject', actor: 'owner', reason: why, before, after: relTraitSnapshot(after), evidenceIds: [], nowMs, params,
      });
      return relTraitViewNow(row.id, params, nowMs);
    });
  }

  function approveRelationshipTrait(platform, personId, traitRef) {
    const { plat, pid } = requireTarget(platform, personId);
    const params = currentParams();
    const nowMs = currentNow();
    return transaction(db, () => {
      const rel = getRelRow(plat, pid);
      if (!rel) throw new PersonaError('关系不存在', 'not_found');
      const row = findRelTrait(rel.id, traitRef);
      if (!row) throw new PersonaError('关系特质不存在', 'not_found');
      const ev = loadRelTraitEvidence(row.id);
      const m = computeRelTraitMetrics(row, ev, params, nowMs);
      const t = params.relationship.traits;
      const okGate = m.strength >= t.thresholds.active && m.occurrences >= m.cfg.minOccurrences && m.distinctDays >= m.cfg.minDistinctDays;
      if (!okGate) throw new PersonaError('尚未达到生效门槛（强度、次数、跨天不足）', 'not_eligible');
      if (row.status !== 'active') {
        const activeCount = db.prepare("SELECT COUNT(*) AS c FROM persona_rel_traits WHERE rel_id = ? AND status = 'active'").get(rel.id)?.c || 0;
        if (activeCount >= t.maxActivePerPerson) throw new PersonaError(`该人的活跃关系特质已达上限 ${t.maxActivePerPerson}`, 'active_cap_reached');
      }
      const before = relTraitSnapshot(row);
      db.prepare("UPDATE persona_rel_traits SET owner_approved = 1, rejection_reason = NULL, status = 'active', activated_at = ?, updated_at = ? WHERE id = ?")
        .run(row.status === 'active' ? (row.activated_at ?? nowMs) : nowMs, nowMs, row.id);
      const after = db.prepare('SELECT * FROM persona_rel_traits WHERE id = ?').get(row.id);
      logRevision({
        scope: 'relationship', targetType: 'rel_trait', targetId: row.id, entityId: rel.id,
        action: 'trait_approve', actor: 'owner', reason: '主人确认关系特质', before, after: relTraitSnapshot(after),
        evidenceIds: recentEvidenceIds(ev), nowMs, params,
      });
      if (params.relationship.enabled) relationshipLifecycleCore(params, nowMs, rel.id);
      return relTraitViewNow(row.id, params, nowMs);
    });
  }

  function deleteRelationshipTrait(platform, personId, traitRef) {
    const { plat, pid } = requireTarget(platform, personId);
    const params = currentParams();
    const nowMs = currentNow();
    return transaction(db, () => {
      const rel = getRelRow(plat, pid);
      if (!rel) return { ok: false, deleted: 0, reason: 'not_found' };
      const row = findRelTrait(rel.id, traitRef);
      if (!row) return { ok: false, deleted: 0, reason: 'not_found' };
      const before = relTraitSnapshot(row);
      db.prepare('DELETE FROM persona_rel_trait_evidence WHERE trait_id = ?').run(row.id);
      db.prepare('DELETE FROM persona_rel_traits WHERE id = ?').run(row.id);
      logRevision({
        scope: 'relationship', targetType: 'rel_trait', targetId: row.id, entityId: rel.id,
        action: 'trait_delete', actor: 'owner', reason: '主人删除关系特质', before, after: null,
        evidenceIds: [], nowMs, params,
      });
      return { ok: true, deleted: 1, id: row.id };
    });
  }

  // ── 版本审计 / 回滚 / 配置审计 ───────────────────────────────────────────────
  function listRevisions(filter = {}) {
    const where = [];
    const args = [];
    const cols = { scope: 'scope', targetType: 'target_type', targetId: 'target_id', entityId: 'entity_id', action: 'action', actor: 'actor' };
    for (const [k, col] of Object.entries(cols)) {
      if (filter && filter[k] !== undefined && filter[k] !== null) {
        where.push(`${col} = ?`);
        args.push(String(filter[k]));
      }
    }
    const limit = Math.max(1, Math.min(500, Math.floor(Number(filter?.limit) || 50)));
    const sql = `SELECT * FROM persona_revisions ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, rowid DESC LIMIT ?`;
    return db.prepare(sql).all(...args, limit).map(revisionView);
  }

  function getRevision(id) {
    const row = db.prepare('SELECT * FROM persona_revisions WHERE id = ?').get(String(id ?? ''));
    return row ? revisionView(row) : null;
  }

  /** 回滚一条记录（成长特质 / 关系特质 / 关系档案）。配置回滚需设置层写回配置。 */
  function rollbackRevision(revisionId) {
    const rev = db.prepare('SELECT * FROM persona_revisions WHERE id = ?').get(String(revisionId ?? ''));
    if (!rev) return { ok: false, reason: 'not_found' };
    const snap = safeJsonParse(rev.before_json, null);
    if (!snap || !isPlainObject(snap)) return { ok: false, reason: 'no_snapshot' };
    const params = currentParams();
    const nowMs = currentNow();
    if (rev.target_type === 'config') {
      return { ok: false, reason: 'config_rollback_requires_integration', targetType: 'config', configBefore: snap };
    }
    return transaction(db, () => {
      if (rev.target_type === 'growth_trait') {
        const row = getGrowthRow(rev.target_id);
        if (!row) return { ok: false, reason: 'target_missing' };
        const category = params.growth.categories[snap.category] ? snap.category : row.category;
        const traitKey = snap.trait_key || `${category}:${growthKeyOf(row)}`;
        db.prepare(`UPDATE persona_growth_traits SET trait_key = ?, category = ?, label = ?, description = ?, status = ?, locked = ?,
          lock_expires_at = ?, owner_approved = ?, rejection_reason = ?, source = ?, activated_at = ?, manual_strength = ?, updated_at = ? WHERE id = ?`).run(
          traitKey, category, snap.label ?? row.label, snap.description ?? row.description, snap.status ?? row.status,
          snap.locked ?? row.locked, snap.lock_expires_at ?? null, snap.owner_approved ?? row.owner_approved,
          snap.rejection_reason ?? null, snap.source ?? row.source, snap.activated_at ?? null,
          snap.manual_strength ?? null, nowMs, row.id,
        );
        const after = getGrowthRow(row.id);
        logRevision({
          scope: 'growth', targetType: 'growth_trait', targetId: row.id, entityId: row.id,
          action: 'rollback', actor: 'owner', reason: `回滚版本 ${rev.id}`, before: growthTraitSnapshot(row),
          after: growthTraitSnapshot(after), evidenceIds: [], nowMs, params,
        });
        return { ok: true, targetType: 'growth_trait', targetId: row.id };
      }
      if (rev.target_type === 'rel_trait') {
        const row = db.prepare('SELECT * FROM persona_rel_traits WHERE id = ?').get(rev.target_id);
        if (!row) return { ok: false, reason: 'target_missing' };
        db.prepare(`UPDATE persona_rel_traits SET trait_key = ?, kind = ?, value = ?, label = ?, status = ?, locked = ?, owner_approved = ?,
          rejection_reason = ?, source = ?, activated_at = ?, manual_strength = ?, updated_at = ? WHERE id = ?`).run(
          snap.trait_key ?? row.trait_key, snap.kind ?? row.kind, snap.value ?? row.value, snap.label ?? row.label,
          snap.status ?? row.status, snap.locked ?? row.locked, snap.owner_approved ?? row.owner_approved,
          snap.rejection_reason ?? null, snap.source ?? row.source, snap.activated_at ?? null,
          snap.manual_strength ?? null, nowMs, row.id,
        );
        const after = db.prepare('SELECT * FROM persona_rel_traits WHERE id = ?').get(row.id);
        logRevision({
          scope: 'relationship', targetType: 'rel_trait', targetId: row.id, entityId: row.rel_id,
          action: 'rollback', actor: 'owner', reason: `回滚版本 ${rev.id}`, before: relTraitSnapshot(row),
          after: relTraitSnapshot(after), evidenceIds: [], nowMs, params,
        });
        return { ok: true, targetType: 'rel_trait', targetId: row.id };
      }
      if (rev.target_type === 'relationship') {
        const row = getRelRowById(rev.target_id);
        if (!row) return { ok: false, reason: 'target_missing' };
        db.prepare(`UPDATE persona_relationships SET display_name = ?, is_owner = ?, pinned = ?, archived = ?, archived_at = ?, archive_summary = ?,
          locked_address = ?, locked_boundaries_json = ?, locked_preferences_json = ?,
          manual_closeness = ?, manual_warmth = ?, updated_at = ? WHERE id = ?`).run(
          snap.display_name ?? row.display_name, snap.is_owner ?? row.is_owner, snap.pinned ?? row.pinned,
          snap.archived ?? row.archived, snap.archived_at ?? null, snap.archive_summary ?? row.archive_summary,
          snap.locked_address ?? null, snap.locked_boundaries_json ?? row.locked_boundaries_json,
          snap.locked_preferences_json ?? row.locked_preferences_json,
          snap.manual_closeness ?? null, snap.manual_warmth ?? null, nowMs, row.id,
        );
        const after = getRelRowById(row.id);
        logRevision({
          scope: 'relationship', targetType: 'relationship', targetId: row.id, entityId: row.id,
          action: 'rollback', actor: 'owner', reason: `回滚版本 ${rev.id}`, before: relationshipSnapshot(row),
          after: relationshipSnapshot(after), evidenceIds: [], nowMs, params,
        });
        return { ok: true, targetType: 'relationship', targetId: row.id };
      }
      return { ok: false, reason: 'unsupported_target' };
    });
  }

  /** 参数改动审计：配置写盘后由设置层调用，记录归一化后的前后值。 */
  function logConfigChange(payload = {}) {
    const params = currentParams();
    const nowMs = currentNow();
    const before = normalizePersonaParams(pickPersonaConfig(payload.before ?? {}));
    const after = normalizePersonaParams(pickPersonaConfig(payload.after ?? {}));
    if (JSON.stringify(before) === JSON.stringify(after)) return { ok: true, changed: false, id: null };
    return transaction(db, () => {
      const id = logRevision({
        scope: 'config', targetType: 'config', targetId: 'persona', entityId: 'persona',
        action: 'config_change', actor: payload.actor ? String(payload.actor) : 'owner',
        reason: payload.reason ? String(payload.reason) : '修改人设参数',
        before, after, evidenceIds: [], nowMs, params,
      });
      return { ok: true, changed: true, id };
    });
  }

  const service = {
    // 参数 / 配置
    getParams,
    getDefaults: () => normalizePersonaParams(PERSONA_DEFAULTS),
    setConfig,
    validateConfig: validatePersonaConfig,
    logConfigChange,
    // 成长层
    recordGrowthEvidence,
    recordGrowthOwnerStatement,
    recomputeGrowth,
    composeGrowth,
    listGrowth,
    getGrowthTrait,
    approveGrowthTrait,
    rejectGrowthTrait,
    setGrowthTraitLocked,
    editGrowthTrait,
    setGrowthTraitScore,
    deleteGrowthTrait,
    clearGrowth,
    // 关系层
    recordRelationshipSignals,
    recordRelationshipTraitEvidence,
    touchRelationship,
    recomputeRelationship,
    composeRelationship,
    listRelationships,
    getRelationship,
    ensureRelationship,
    markOwner,
    setRelationshipLocks,
    setRelationshipScores,
    lockRelationshipItem,
    unlockRelationshipItem,
    pinRelationship,
    archiveRelationship,
    reactivateRelationship,
    resetRelationship,
    forgetRelationship,
    clearRelationships,
    updateRelationshipTrait,
    setRelTraitScore,
    approveRelationshipTrait,
    rejectRelationshipTrait,
    deleteRelationshipTrait,
    // 生命周期 / 全量重算
    applyLifecycle,
    recomputeAll,
    // 版本审计
    listRevisions,
    getRevision,
    rollbackRevision,
  };

  return service;
}
