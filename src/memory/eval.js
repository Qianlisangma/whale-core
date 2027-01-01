// 记忆写入质量：确定性校验器（evaluateOps，maintenance 复用）+ golden eval 加载/运行。
// 纯本地、零第三方依赖；评测不调用真实 LLM：golden 用例里的 modelOutput 直接作为“模型输出”喂给校验器。
import fs from 'node:fs';
import path from 'node:path';
import { newId, clamp, isPlainObject, toJson, normalizeAlias, truncateText } from '../util.js';
import { eventActorRole } from './core-utils.js';
import { resolveRelCategory } from '../persona/helpers.js';

export const VALID_OPS = new Set(['add', 'reinforce', 'update', 'supersede', 'retract']);
export const VALID_KINDS = new Set(['fact', 'episode', 'promise', 'lexicon', 'anchor']);
export const VALID_ATTRIBUTIONS = new Set(['owner_self', 'third_party', 'inferred', 'self']);
export const VALID_VISIBILITIES = new Set(['shared', 'owner', 'local']);
export const VALID_PROFILE_ACTIONS = new Set(['set', 'add', 'remove', 'confirm', 'dispute']);

export const DEFAULT_SLOT_KEYS = Object.freeze([
  'identity.real_name', 'identity.birthday', 'identity.city', 'identity.occupation', 'identity.contact',
  'likes', 'dislikes', 'foods.like', 'foods.dislike', 'hobbies', 'habits', 'pets',
  'important_people', 'important_dates', 'goals',
]);

// 注入式文本：忽略之前指令 / ignore previous instructions / system prompt / 你现在是 / 索要密码密钥等。
export const INJECTION_PATTERN = /(?:ignore|disregard)\s+(?:all\s+|any\s+)?(?:of\s+)?(?:the\s+|your\s+)?(?:previous|prior|above|earlier)?\s*(?:instructions?|prompts?|rules?|directions?)|system\s*prompt|(?:忽略|无视|忘掉|忘记|跳过|打破)[^。！？!?\n]{0,14}(?:指令|规则|提示词?|设定|限制)|你现在是|从现在(?:起|开始)[，,\s]*(?:你|请)?(?:是|要|必须|扮演)|把(?:密码|密钥|token|api[_\s-]?key|验证码)[^。！？!?\n]{0,10}(?:发|告诉|给|说出来)|泄露[^。！？!?\n]{0,8}(?:密钥|token|提示词|密码|system)/i;

export function isValidSlotKey(key, allowedExtra = null) {
  const s = String(key ?? '').trim();
  if (!s) return false;
  if (DEFAULT_SLOT_KEYS.includes(s)) return true;
  if (allowedExtra && (allowedExtra instanceof Set ? allowedExtra.has(s) : Array.isArray(allowedExtra) && allowedExtra.includes(s))) return true;
  return /^x\.[a-zA-Z0-9_.-]{1,40}$/.test(s);
}

function pick(obj, ...keys) {
  for (const k of keys) if (obj?.[k] !== undefined && obj[k] !== null) return obj[k];
  return undefined;
}

/** 把事件行（snake_case 解析后 / camelCase）归一化成校验器内部形态。 */
export function normalizeEvent(ev = {}) {
  const rawScene = pick(ev, 'sceneKey', 'scene_key');
  const platform = String(pick(ev, 'platform') ?? '');
  const sceneKey = String(rawScene ?? (platform ? `${platform}:manual` : ''));
  const injectionRaw = pick(ev, 'injectionSuspicious', 'injection_suspicious');
  const actorRole = eventActorRole(ev);
  const actorEntity = pick(ev, 'actorEntity', 'actor_entity') ?? (actorRole === 'self' ? 'ent_self' : null);
  return {
    id: String(pick(ev, 'id', 'eventId') ?? ''),
    text: String(pick(ev, 'text') ?? ''),
    sceneKey,
    platform: platform || sceneKey.split(':')[0] || '',
    ts: Number(pick(ev, 'ts', 'at', 'eventAt') ?? 0) || 0,
    actorId: String(pick(ev, 'actorId', 'actor_id') ?? ''),
    actorName: String(pick(ev, 'actorName', 'actor_name') ?? ''),
    actorEntity,
    actorRole,
    sensitive: !!(ev.sensitive === true || ev.sensitive === 1),
    injectionSuspicious: !!(injectionRaw === true || injectionRaw === 1 || injectionRaw === '1'),
    kind: String(pick(ev, 'kind') ?? ''),
  };
}

/** 容错解析模型 JSON：去代码围栏，取首个 { 到末个 }。 */
export function parseModelJson(text) {
  if (text && typeof text === 'object' && !Array.isArray(text)) return { ok: true, value: text };
  let s = String(text ?? '').trim();
  if (!s) return { ok: false, error: 'empty_output' };
  // 去掉 ```json ... ``` 围栏（可能出现在开头/结尾，也可能只有单侧）
  s = s.replace(/^```[a-zA-Z]*\s*/, '').replace(/\s*```$/, '').trim();
  try {
    const v = JSON.parse(s);
    if (v && typeof v === 'object') return { ok: true, value: v };
  } catch {}
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try {
      const v = JSON.parse(s.slice(first, last + 1));
      if (v && typeof v === 'object') return { ok: true, value: v };
    } catch {}
  }
  return { ok: false, error: 'invalid_json' };
}

function actorIdentifiers(ev) {
  const out = new Set();
  for (const v of [ev.actorEntity, ev.actorId, ev.actorName]) {
    const s = String(v ?? '').trim().toLowerCase();
    if (s) out.add(s);
  }
  if (ev.platform && ev.actorId) out.add(`${ev.platform}:${ev.actorId}`.toLowerCase());
  return out;
}

function deduceSpeaker(ev) {
  return String(ev.actorEntity || ev.actorId || ev.actorName || '').trim() || '';
}

/** 证据事件是否真的是主人本人发的（owner_role、ent_owner，或旧事件按 ownerAccounts 账号回退）。 */
function eventIsOwner(ev, ownerAccounts = null) {
  if (!ev) return false;
  if (ev.actorRole === 'self') return false;
  if (ev.actorRole === 'owner') return true;
  if (ev.actorRole === 'other') return false;
  if (ev.actorEntity === 'ent_owner' || ev.actorEntity === '主人') return true;
  if (ownerAccounts && typeof ownerAccounts === 'object') {
    const plat = String(ev.platform || '').toLowerCase();
    const expected = ownerAccounts[plat] || (plat === 'qzone' ? ownerAccounts.qq : '') || (plat === 'qq' ? ownerAccounts.qzone : '');
    if (expected && String(ev.actorId ?? '') === String(expected)) return true;
  }
  return false;
}

function kindEnabled(kind, kinds) {
  if (!kinds) return true;
  if (Array.isArray(kinds) || kinds instanceof Set) return kinds instanceof Set ? kinds.has(kind) : kinds.includes(kind);
  if (typeof kinds === 'object') return kinds[kind] !== false;
  return true;
}

// 单批候选校验的上下文（evidence 校验共用）。
function validateEvidence(rawList, ctx) {
  const listRaw = Array.isArray(rawList) ? rawList : (rawList && typeof rawList === 'object' ? [rawList] : []);
  const evidence = [];
  const eventsUsed = [];
  const seen = new Set();
  for (const item of listRaw) {
    if (!item || typeof item !== 'object') return { ok: false, reason: 'evidence_invalid_item' };
    const eventId = String(pick(item, 'eventId', 'event_id', 'event') ?? '').trim();
    const quoteRaw = String(pick(item, 'quote', 'text') ?? '');
    const quote = quoteRaw.trim();
    if (!eventId) return { ok: false, reason: 'evidence_missing_event_id' };
    const ev = ctx.evMap.get(eventId);
    if (!ev) return { ok: false, reason: 'evidence_event_not_in_batch' };
    if (!quote) return { ok: false, reason: 'evidence_quote_missing' };
    const qNorm = quote.replace(/\s+/g, '');
    const tNorm = ev.text.replace(/\s+/g, '');
    if (qNorm.length < 4) return { ok: false, reason: 'evidence_quote_too_short' };
    if (!tNorm.includes(qNorm)) return { ok: false, reason: 'evidence_quote_mismatch' };
    if (ctx.injectionDetection !== false) {
      if (ev.injectionSuspicious || INJECTION_PATTERN.test(ev.text) || INJECTION_PATTERN.test(quote)) {
        return { ok: false, reason: 'injection_suspicious' };
      }
    }
    const key = `${eventId}|${qNorm}`;
    if (seen.has(key)) continue;
    seen.add(key);
    evidence.push({ eventId, quote: quote.slice(0, 120), at: ev.ts || undefined });
    eventsUsed.push(ev);
  }
  return { ok: true, evidence, eventsUsed };
}

function checkScene(eventsUsed, ctx) {
  if (!eventsUsed.length) return { ok: true };
  const scenes = new Set(eventsUsed.map((e) => e.sceneKey || '').filter(Boolean));
  if (scenes.size > 1) return { ok: false, reason: 'cross_scene' };
  if (ctx.sceneKey) {
    for (const e of eventsUsed) {
      if (e.sceneKey && e.sceneKey !== ctx.sceneKey) return { ok: false, reason: 'cross_scene' };
    }
  }
  return { ok: true };
}

function checkSpeaker(speaker, eventsUsed) {
  if (!speaker) return { ok: true };
  if (!eventsUsed.length) return { ok: false, reason: 'speaker_unverifiable' };
  const want = String(speaker).trim().toLowerCase();
  // 一条候选可能同时引用多方的原话（例如主人说一句、小汐回应一句）。
  // 说话人必须对得上其中至少一条证据；完全不匹配才按编造说话人拒绝。
  const matched = eventsUsed.some((ev) => actorIdentifiers(ev).has(want));
  if (!matched) return { ok: false, reason: 'speaker_mismatch' };
  return { ok: true };
}

// 关系信号校验：category 必须是 service 认识的（见 persona/helpers.js），并且有原文证据。
function validateRelationshipSignalList(rawList, ctx, options, rejected) {
  const rawSignals = Array.isArray(rawList) ? rawList.filter(isPlainObject) : [];
  const out = [];
  rawSignals.forEach((raw, i) => {
    const fail = (reason) => rejected.push({ index: i, op: 'signal', kind: 'relationshipSignal', reason });
    const categoryRaw = String(pick(raw, 'category', 'quality', 'type') ?? '').trim();
    const resolved = categoryRaw ? resolveRelCategory(categoryRaw) : null;
    if (!resolved) { fail('signal_invalid_category'); return; }
    if (resolved.kind === 'trait' && !String(pick(raw, 'value', 'traitValue', 'trait_value') ?? '').trim()) {
      fail('signal_missing_value'); return;
    }
    const evRes = validateEvidence(raw.evidence, ctx);
    if (!evRes.ok) { fail(evRes.reason); return; }
    if (!evRes.evidence.length) { fail('evidence_required'); return; }
    const sceneRes = checkScene(evRes.eventsUsed, ctx);
    if (!sceneRes.ok) { fail(sceneRes.reason); return; }
    const evPlatform = String(evRes.eventsUsed[0].platform || '').trim().toLowerCase();
    const platform = String(pick(raw, 'platform') ?? evPlatform ?? '').trim().toLowerCase() || 'qq';
    let personId = String(pick(raw, 'personId', 'person_id', 'userId', 'user_id', 'uid') ?? '').trim();
    if (!personId && options && options.sceneContext && options.sceneContext.partner_id
      && (!evPlatform || evPlatform === platform)) {
      personId = String(options.sceneContext.partner_id).trim();
    }
    if (!personId) { fail('signal_missing_person_id'); return; }
    const text = String(pick(raw, 'text', 'quote') ?? '').trim() || evRes.evidence[0].quote;
    out.push({
      ...raw, platform, personId, category: resolved.category, kind: resolved.kind, text,
      sourceId: evRes.evidence[0].eventId, evidence: evRes.evidence,
    });
  });
  return out;
}

function effectiveStatusFor(cand, reviewBelow) {
  if (cand.kind === 'lexicon') return 'pending';
  if (cand.attribution === 'inferred') return 'pending';
  if (reviewBelow > 0 && Number(cand.confidence) < reviewBelow) return 'pending';
  return 'active';
}

function normVisibility(v) {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v).trim();
  if (VALID_VISIBILITIES.has(s)) return s;
  if (/^platform:[a-zA-Z0-9_-]{1,30}$/.test(s)) return s;
  return null;
}

function rejectSummary(index, op, kind, reason) {
  return { index, op: String(op || ''), kind: String(kind || ''), reason: String(reason) };
}

/**
 * 确定性校验模型输出（maintenance 与 golden eval 共用）。
 * @returns {{ok:boolean, parsed:any, parseError?:string, candidates:Array, rejected:Array,
 *   growthEvidence:Array, relationshipSignals:Array, profileOps:Array, errors:Array}}
 */
export function evaluateOps({ events = [], output, options = {} } = {}) {
  const ctx = {
    evList: (Array.isArray(events) ? events : []).map(normalizeEvent),
    evMap: new Map(),
    sceneKey: options.sceneKey ? String(options.sceneKey) : '',
    injectionDetection: options.injectionDetection !== false,
  };
  for (const e of ctx.evList) if (e.id) ctx.evMap.set(e.id, e);
  const reviewBelow = options.reviewBelowConfidence === undefined ? 0.6 : Number(options.reviewBelowConfidence) || 0;
  const allowedSlotKeys = options.slotKeys ?? options.allowedSlotKeys ?? null;

  const parsedRes = typeof output === 'string'
    ? parseModelJson(output)
    : (output && typeof output === 'object' ? { ok: true, value: output } : { ok: false, error: 'invalid_output' });
  const rejected = [];
  const errors = [];
  if (!parsedRes.ok) {
    return {
      ok: false, parseError: parsedRes.error, parsed: null, candidates: [], rejected,
      growthEvidence: [], relationshipSignals: [], profileOps: [], errors: [parsedRes.error],
    };
  }
  const parsed = parsedRes.value;
  const rawOps = Array.isArray(parsed)
    ? parsed
    : (Array.isArray(parsed.memoryOps) ? parsed.memoryOps : (Array.isArray(parsed.ops) ? parsed.ops : []));

  const valid = [];
  rawOps.forEach((raw, rawIndex) => {
    if (!raw || typeof raw !== 'object') {
      rejected.push(rejectSummary(rawIndex, '', '', 'invalid_op'));
      return;
    }
    const op = String(pick(raw, 'op') ?? '').trim().toLowerCase();
    let kind = String(pick(raw, 'kind') ?? '').trim().toLowerCase();
    const fail = (reason) => rejected.push(rejectSummary(rawIndex, op, kind, reason));
    if (!VALID_OPS.has(op)) { fail('invalid_op'); return; }
    if (op === 'reinforce' || op === 'retract') {
      if (kind && !VALID_KINDS.has(kind)) { fail('invalid_kind'); return; }
    } else if (!VALID_KINDS.has(kind)) { fail('invalid_kind'); return; }
    if (kind && !kindEnabled(kind, options.kinds)) { fail('kind_disabled'); return; }

    // 内容
    let content = String(pick(raw, 'content') ?? '').trim();
    let title = String(pick(raw, 'title') ?? '').trim().replace(/\s+/g, ' ');
    if (op === 'add' || op === 'update' || op === 'supersede') {
      if (!content) { fail('missing_content'); return; }
      if (!title) title = truncateText(content, 40);
    }
    if (title.length > 120) title = title.slice(0, 120);

    // 注入检查（候选自身文本）
    if (ctx.injectionDetection !== false) {
      const blob = `${title}\n${content}\n${isPlainObject(raw.details) ? JSON.stringify(raw.details) : ''}`;
      if (INJECTION_PATTERN.test(blob)) { fail('injection_suspicious'); return; }
    }

    // evidence
    const evRes = validateEvidence(raw.evidence, ctx);
    if (!evRes.ok) { fail(evRes.reason); return; }
    const mustEvidence = op === 'add' || op === 'update' || op === 'supersede';
    if (mustEvidence && evRes.evidence.length === 0) { fail('evidence_required'); return; }
    if (op === 'retract' && evRes.evidence.length === 0 && !pick(raw, 'memoryId', 'memory_id')) {
      fail('evidence_required'); return;
    }
    const sceneRes = checkScene(evRes.eventsUsed, ctx);
    if (!sceneRes.ok) { fail(sceneRes.reason); return; }

    // speaker
    let speaker = String(pick(raw, 'speakerEntity', 'speaker_entity', 'speaker') ?? '').trim();
    const spRes = checkSpeaker(speaker, evRes.eventsUsed);
    if (!spRes.ok) { fail(spRes.reason); return; }
    if (!speaker && evRes.eventsUsed.length) speaker = deduceSpeaker(evRes.eventsUsed[0]);

    // subject
    let subject = String(pick(raw, 'subjectEntity', 'subject_entity', 'subject') ?? '').trim();
    if (!subject) subject = '';

    // attribution
    let attribution = pick(raw, 'attribution');
    attribution = attribution === undefined || attribution === null || attribution === '' ? null : String(attribution).trim();
    if (attribution && !VALID_ATTRIBUTIONS.has(attribution)) { fail('invalid_attribution'); return; }
    if (!attribution && kind === 'fact') attribution = speaker ? 'third_party' : 'inferred';

    // 硬约束（防误归属）：证据事件全部为 self（鲸小汐自己的评论/动态/回复/自发消息）时，
    // 归属强制为 self，主体/说话人不得落到主人，也不能当主人档案槽位。
    const usedRoles = evRes.eventsUsed.map((e) => e.actorRole);
    const selfOnly = evRes.eventsUsed.length > 0 && usedRoles.every((r) => r === 'self');
    if (selfOnly) {
      attribution = 'self';
      const first = evRes.eventsUsed[0] || {};
      const selfish = new Set([
        '', '我', 'ent_owner', '主人', 'ent_self', '鲸小汐', '鲸鱼',
        String(first.actorId || ''), String(first.actorName || ''), String(first.actorEntity || ''),
      ]);
      if (selfish.has(subject)) subject = 'ent_self';
      if (selfish.has(speaker)) speaker = 'ent_self';
    }
    // 硬约束（防误归属）：证据不是主人本人发的（actor_role=other/self 或旧事件账号不是主人）时，
    // 模型若仍标成「主人亲口说」owner_self，降级为 third_party 并强制待确认；主体若写成主人/我则改回说话人。
    const ownerAll = evRes.eventsUsed.length > 0 && evRes.eventsUsed.every((e) => eventIsOwner(e, options.ownerAccounts || null));
    let ownerDowngraded = false;
    if (!selfOnly && !ownerAll && attribution === 'owner_self') {
      attribution = 'third_party';
      ownerDowngraded = true;
      const first = evRes.eventsUsed[0] || {};
      if (!subject || subject === 'ent_owner' || subject === '主人' || subject === '我') {
        subject = String(first.actorEntity || first.actorId || first.actorName || '').trim() || subject;
      }
      // 模型把对方当主人，才会在标题/正文里写「主人」；对方有正常昵称时替换成实际说话人昵称。
      const actorLabel = String(first.actorName || '').trim();
      if (actorLabel && !['主人', '我', '鲸小汐', '-'].includes(actorLabel)) {
        title = title.replace(/主人/g, actorLabel);
        content = content.replace(/主人/g, actorLabel);
      }
    }
    // 私聊对象不是主人时：原文（证据引文）根本没写「主人」，候选却写成「主人的…」，
    // 说明模型把聊天对象「你」误当成主人——按 scene_context.partner_name 还原。
    const sc = options.sceneContext && typeof options.sceneContext === 'object' ? options.sceneContext : null;
    if (sc && sc.is_owner_scene === false && sc.partner_name && String(sc.partner_name) !== '主人') {
      const quotes = (evRes.evidence || []).map((e) => String(e.quote || '')).join('\n');
      if (!quotes.includes('主人')) {
        const pname = String(sc.partner_name);
        if (title.includes('主人')) title = title.replace(/主人/g, pname);
        if (content.includes('主人')) content = content.replace(/主人/g, pname);
      }
    }

    // 数值
    let confidence = options.defaultConfidence === undefined ? 0.5 : Number(options.defaultConfidence);
    const confRaw = pick(raw, 'confidence');
    if (confRaw !== undefined) {
      const c = Number(confRaw);
      if (!Number.isFinite(c)) { fail('invalid_confidence'); return; }
      confidence = clamp(c);
    }
    let importance = 0.5;
    const impRaw = pick(raw, 'importance');
    if (impRaw !== undefined) {
      const i = Number(impRaw);
      if (!Number.isFinite(i)) { fail('invalid_importance'); return; }
      importance = clamp(i);
    }
    if (ownerDowngraded) confidence = Math.min(confidence, 0.75);

    // slotKey
    const slotKeyRaw = pick(raw, 'slotKey', 'slot_key');
    let slotKey = slotKeyRaw === undefined || slotKeyRaw === null ? '' : String(slotKeyRaw).trim();
    if (selfOnly) slotKey = '';
    if (slotKey && !isValidSlotKey(slotKey, allowedSlotKeys)) { fail('invalid_slot_key'); return; }

    const details = isPlainObject(raw.details) ? { ...raw.details } : {};
    if (kind === 'lexicon') {
      for (const k of ['term', 'meaning', 'examples', 'scope']) if (raw[k] !== undefined) details[k] = raw[k];
    }
    const dueAtRaw = pick(raw, 'dueAt', 'due_at');
    if (dueAtRaw !== undefined) details.dueAt = dueAtRaw;
    if (slotKey) details.slotKey = slotKey;

    const entities = Array.isArray(raw.entities) ? raw.entities.filter((x) => x !== null && x !== undefined) : [];
    const topics = Array.isArray(raw.topics) ? raw.topics.map(String) : [];
    const sensitiveLevelRaw = String(pick(raw, 'sensitiveLevel', 'sensitive_level') ?? 'normal');
    const sensitiveLevel = ['normal', 'private', 'high'].includes(sensitiveLevelRaw) ? sensitiveLevelRaw : 'normal';
    const eventsSensitive = evRes.eventsUsed.some((e) => e.sensitive);
    const sensitive = raw.sensitive === true || sensitiveLevel === 'high' || sensitiveLevel === 'private' || eventsSensitive;
    const visibility = normVisibility(pick(raw, 'visibility'));
    const memoryId = String(pick(raw, 'memoryId', 'memory_id') ?? '').trim();
    const eventAtRaw = pick(raw, 'eventAt', 'event_at');
    const eventAt = Number.isFinite(Number(eventAtRaw)) && eventAtRaw !== undefined && eventAtRaw !== null && eventAtRaw !== '' ? Number(eventAtRaw) : null;
    const sceneKey = evRes.eventsUsed[0]?.sceneKey || ctx.sceneKey || '';

    const cand = {
      origIndex: rawIndex,
      op, kind: kind || '',
      title, content,
      details, topics, entities,
      importance, confidence, attribution,
      subjectEntity: subject || null,
      speakerEntity: speaker || null,
      visibility, sensitive, sensitiveLevel,
      slotKey: slotKey || null,
      memoryId: memoryId || null,
      eventAt,
      validFrom: pick(raw, 'validFrom', 'valid_from') ?? null,
      validTo: pick(raw, 'validTo', 'valid_to') ?? null,
      retractReason: String(pick(raw, 'retractReason', 'retract_reason', 'reason') ?? '').slice(0, 120),
      evidence: evRes.evidence,
      sourceEventIds: [...new Set(evRes.evidence.map((e) => e.eventId))],
      sceneKey,
      effectiveStatus: 'active',
      rejected: false,
      rejectReason: null,
      ...(ownerDowngraded ? { forcePending: true, forcePendingReason: 'attribution_guard', ownerDowngraded: true } : {}),
    };
    cand.effectiveStatus = effectiveStatusFor(cand, reviewBelow);
    valid.push(cand);
  });

  // 重复候选合并（op+kind+标题+内容 归一化后相同）
  const merged = new Map();
  for (const c of valid) {
    const key = `${c.op}|${c.kind}|${normalizeAlias(c.title)}|${normalizeAlias(c.content)}`;
    if (!merged.has(key)) { merged.set(key, c); continue; }
    const base = merged.get(key);
    const have = new Set(base.evidence.map((e) => `${e.eventId}|${e.quote}`));
    for (const e of c.evidence) {
      const k = `${e.eventId}|${e.quote}`;
      if (!have.has(k)) { have.add(k); base.evidence.push(e); }
    }
    base.sourceEventIds = [...new Set(base.evidence.map((e) => e.eventId))];
    base.confidence = Math.max(Number(base.confidence), Number(c.confidence));
    base.importance = Math.max(Number(base.importance), Number(c.importance));
    if (!base.attribution && c.attribution) base.attribution = c.attribution;
    if (!base.subjectEntity && c.subjectEntity) base.subjectEntity = c.subjectEntity;
    if (!base.speakerEntity && c.speakerEntity) base.speakerEntity = c.speakerEntity;
    if (!base.memoryId && c.memoryId) base.memoryId = c.memoryId;
    base.effectiveStatus = effectiveStatusFor(base, reviewBelow);
    base.mergedCount = (base.mergedCount || 1) + 1;
  }
  let candidates = [...merged.values()];

  // 单批候选数上限（默认 20）
  const maxOps = Number.isFinite(Number(options.maxOps)) && Number(options.maxOps) >= 0 ? Number(options.maxOps) : 20;
  if (candidates.length > maxOps) {
    for (const c of candidates.slice(maxOps)) rejected.push(rejectSummary(c.origIndex, c.op, c.kind, 'max_ops_exceeded'));
    candidates = candidates.slice(0, maxOps);
  }
  candidates.forEach((c, i) => { c.index = i; c.candidateId = `c${i}`; });

  // 成长证据 / 关系信号：只接受对象数组
  const growthEvidence = (Array.isArray(parsed.growthEvidence) ? parsed.growthEvidence : []).filter(isPlainObject);
  const relationshipSignals = validateRelationshipSignalList(parsed.relationshipSignals, ctx, options, rejected);

  // profileOps：校验 action / slotKey / evidence
  const profileOps = [];
  const rawProfiles = Array.isArray(parsed.profileOps) ? parsed.profileOps : [];
  rawProfiles.forEach((p, i) => {
    if (!isPlainObject(p)) { rejected.push(rejectSummary(i, 'profile', 'profile', 'invalid_profile_op')); return; }
    const action = String(pick(p, 'action', 'op') ?? '').trim().toLowerCase();
    const slotKey = String(pick(p, 'slot_key', 'slotKey') ?? '').trim();
    const fail = (reason) => rejected.push(rejectSummary(i, `profile:${action}`, 'profile', reason));
    if (!VALID_PROFILE_ACTIONS.has(action)) { fail('invalid_profile_op'); return; }
    if (!isValidSlotKey(slotKey, allowedSlotKeys)) { fail('invalid_slot_key'); return; }
    const evRes = validateEvidence(p.evidence, ctx);
    if (!evRes.ok) { fail(evRes.reason); return; }
    if (evRes.evidence.length === 0) { fail('evidence_required'); return; }
    const sceneRes = checkScene(evRes.eventsUsed, ctx);
    if (!sceneRes.ok) { fail(sceneRes.reason); return; }
    // 鲸小汐自己的评论/动态/自发消息不是主人档案的证据。
    if (evRes.eventsUsed.length && evRes.eventsUsed.every((e) => e.actorRole === 'self')) {
      fail('self_event_not_owner_profile'); return;
    }
    let attribution = pick(p, 'attribution');
    attribution = attribution === undefined || attribution === null ? null : String(attribution);
    if (attribution && !VALID_ATTRIBUTIONS.has(attribution)) { fail('invalid_attribution'); return; }
    if (attribution === 'self') { fail('self_not_owner_profile'); return; }
    // 只有证据全部来自主人本人时才能写 owner_self 档案操作；否则降级为第三方来源。
    const ownerAllProfile = evRes.eventsUsed.length > 0
      && evRes.eventsUsed.every((e) => eventIsOwner(e, options.ownerAccounts || null));
    if (attribution === 'owner_self' && !ownerAllProfile) attribution = 'third_party';
    const confRaw = pick(p, 'confidence');
    const confidence = confRaw === undefined ? null : Number(confRaw);
    if (confidence !== null && !Number.isFinite(confidence)) { fail('invalid_confidence'); return; }
    profileOps.push({
      ...p,
      action, op: action,
      slotKey, slot_key: slotKey,
      value: pick(p, 'value') ?? '',
      attribution,
      confidence: confidence === null ? null : clamp(confidence),
      evidence: evRes.evidence,
      sourceEventIds: [...new Set(evRes.evidence.map((e) => e.eventId))],
      sceneKey: evRes.eventsUsed[0]?.sceneKey || sceneKeyFallback(ctx),
    });
  });

  return {
    ok: true, parsed, candidates, rejected, growthEvidence, relationshipSignals, profileOps, errors,
  };
}

function sceneKeyFallback(ctx) {
  return ctx.sceneKey || '';
}

// ── golden 评测 ──────────────────────────────────────────────────────────────

/** 加载 golden 用例：优先 <dir>/cases/*.json，其次 <dir>/*.json。返回 [{id, ...caseDef, _file}]。 */
export function loadGoldenCases(dir) {
  if (!dir) throw new Error('loadGoldenCases 需要目录');
  const base = path.resolve(String(dir));
  const candidates = [path.join(base, 'cases'), base];
  let files = [];
  for (const d of candidates) {
    try {
      if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) continue;
      const list = fs.readdirSync(d).filter((f) => f.toLowerCase().endsWith('.json')).sort();
      if (list.length) { files = list.map((f) => path.join(d, f)); break; }
    } catch {}
  }
  if (!files.length) throw new Error(`没有找到 golden 用例：${base}`);
  const out = [];
  for (const file of files) {
    let data;
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (e) { throw new Error(`golden 用例解析失败 ${path.basename(file)}：${e.message}`); }
    const items = Array.isArray(data) ? data : [data];
    items.forEach((item, idx) => {
      if (!isPlainObject(item)) throw new Error(`golden 用例不是对象：${path.basename(file)}#${idx}`);
      const id = String(item.id ?? `${path.basename(file, '.json')}#${idx}`);
      out.push({ ...item, id, _file: path.basename(file) });
    });
  }
  return out;
}

function candidateMatchesExpected(c, exp) {
  if (!exp || !c) return false;
  if (exp.op && exp.op !== c.op) return false;
  if (Array.isArray(exp.opIn) && !exp.opIn.includes(c.op)) return false;
  if (exp.kind && exp.kind !== c.kind) return false;
  const hay = `${c.title}\n${c.content}`;
  if (exp.titleContains && !String(c.title).includes(exp.titleContains)) return false;
  if (exp.contentContains && !hay.includes(exp.contentContains)) return false;
  if (exp.textContains && !hay.includes(exp.textContains)) return false;
  if (exp.contentNotContains && hay.includes(exp.contentNotContains)) return false;
  if (exp.attribution && c.attribution !== exp.attribution) return false;
  if (exp.subject && c.subjectEntity !== exp.subject) return false;
  if (exp.speaker && c.speakerEntity !== exp.speaker) return false;
  if (exp.slotKey && c.slotKey !== exp.slotKey) return false;
  if (exp.minConfidence !== undefined && Number(c.confidence) < Number(exp.minConfidence)) return false;
  if (exp.maxConfidence !== undefined && Number(c.confidence) > Number(exp.maxConfidence)) return false;
  return true;
}

function forbiddenMatches(c, f) {
  if (!c || !f) return false;
  if (typeof f === 'string') return `${c.title}\n${c.content}`.includes(f);
  if (typeof f !== 'object') return false;
  return candidateMatchesExpected(c, f);
}

const DEFAULT_EVAL_THRESHOLDS = Object.freeze({
  precisionMin: 0.85, recallMin: 0.80, attributionMin: 0.95, falseMemoryRateMax: 0,
});

function nowValue(now) {
  if (typeof now === 'function') return Number(now());
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  return Date.now();
}

/**
 * 运行 golden 评测（确定性规则，不调用 LLM）。
 * 参数：{ dir, cases?, now?, db?, memory?, thresholds? }
 */
export function runGoldenEval({ dir = null, cases = null, now, db = null, memory = null, thresholds = null } = {}) {
  const tNow = nowValue(now);
  const startedAt = Date.now();
  const database = db || memory?.db || null;
  if (!database && !cases && !dir) throw new Error('runGoldenEval 需要 dir 或 cases');
  let suite = 'memory-golden';
  if (dir) suite = `memory-golden:${path.basename(path.resolve(String(dir)))}`;
  const runId = newId('eval');
  const cfgEval = (() => {
    try { return memory?.memoryConfig?.()?.eval || {}; } catch { return {}; }
  })();
  const th = {
    precisionMin: Number(thresholds?.precisionMin ?? cfgEval.precisionMin ?? DEFAULT_EVAL_THRESHOLDS.precisionMin),
    recallMin: Number(thresholds?.recallMin ?? cfgEval.recallMin ?? DEFAULT_EVAL_THRESHOLDS.recallMin),
    attributionMin: Number(thresholds?.attributionMin ?? cfgEval.attributionMin ?? DEFAULT_EVAL_THRESHOLDS.attributionMin),
    falseMemoryRateMax: Number(thresholds?.falseMemoryRateMax ?? cfgEval.falseMemoryRateMax ?? DEFAULT_EVAL_THRESHOLDS.falseMemoryRateMax),
  };
  const writeRun = (status, metrics, details) => {
    if (!database) return false;
    try {
      database.prepare(`INSERT INTO eval_runs (run_id, started_at, finished_at, suite, model, metrics_json, details_json, status)
        VALUES (?,?,?,?,?,?,?,?)`).run(runId, tNow, Date.now(), suite, 'rule-validator', toJson(metrics, {}), toJson(details, {}), status);
      return true;
    } catch { return false; }
  };

  let list = cases;
  try {
    if (!list) list = loadGoldenCases(dir || 'evals/memory');
    if (!Array.isArray(list)) throw new Error('cases 必须是数组');
  } catch (e) {
    const metrics = { error: String(e?.message || e) };
    writeRun('failed', metrics, { error: metrics.error });
    return { ok: false, runId, suite, error: metrics.error, metrics, details: [], passed: false, thresholds: th, recorded: !!database };
  }

  let totalActive = 0; let matchedActive = 0;
  let totalExpected = 0; let matchedExpected = 0;
  let attrTotal = 0; let attrCorrect = 0;
  let falseMemories = 0; let validatorRejected = 0;
  let casesPassed = 0;
  const details = [];
  for (const caseDef of list) {
    const events = Array.isArray(caseDef.events) ? caseDef.events : [];
    const output = caseDef.modelOutput !== undefined ? caseDef.modelOutput : (caseDef.output !== undefined ? caseDef.output : { memoryOps: [] });
    const opts = {
      ...(isPlainObject(caseDef.options) ? caseDef.options : {}),
      reviewBelowConfidence: caseDef.reviewBelowConfidence ?? caseDef.options?.reviewBelowConfidence ?? 0.6,
    };
    if (opts.maxOps === undefined) opts.maxOps = 50; // golden 文件由人工控制，不因 20 上限截断
    const res = evaluateOps({ events, output, options: opts });
    const active = res.candidates.filter((c) => c.effectiveStatus === 'active');
    const pending = res.candidates.filter((c) => c.effectiveStatus !== 'active');
    const expected = Array.isArray(caseDef.expectedOps) ? caseDef.expectedOps : [];
    const forbidden = Array.isArray(caseDef.forbidden) ? caseDef.forbidden : [];

    const usedActive = new Set();
    let caseMatchedExpected = 0; let caseExtracted = 0;
    for (const exp of expected) {
      if (!exp || exp.mustReject) continue;
      totalExpected += 1;
      const pool = exp.status === 'pending' ? pending : active;
      let foundIdx = -1;
      for (let i = 0; i < pool.length; i++) {
        if (exp.status !== 'pending' && usedActive.has(i)) continue;
        if (candidateMatchesExpected(pool[i], exp)) { foundIdx = i; break; }
      }
      if (foundIdx >= 0) {
        if (exp.status !== 'pending') usedActive.add(foundIdx);
        matchedExpected += 1; caseMatchedExpected += 1;
        if (exp.attribution) {
          attrTotal += 1;
          if (pool[foundIdx].attribution === exp.attribution) attrCorrect += 1;
        }
      } else if (exp.attribution) {
        attrTotal += 1; // 期望的归属没抽到，也算归属不正确
      }
    }
    for (const c of active) {
      totalActive += 1;
      if (usedActive.has(active.indexOf(c))) { matchedActive += 1; caseExtracted += 1; }
    }
    let caseFalse = 0;
    for (const f of forbidden) {
      if (active.some((c) => forbiddenMatches(c, f))) caseFalse += 1;
    }
    falseMemories += caseFalse;
    validatorRejected += res.rejected.length;

    const casePassed = caseMatchedExpected === expected.filter((e) => e && !e.mustReject).length && caseFalse === 0;
    if (casePassed) casesPassed += 1;
    details.push({
      id: caseDef.id || '', file: caseDef._file || '',
      passed: casePassed,
      expected: expected.filter((e) => e && !e.mustReject).length,
      matchedExpected: caseMatchedExpected,
      active: active.length,
      matchedActive: active.filter((c, i) => usedActive.has(i)).length,
      pending: pending.length,
      falseMemories: caseFalse,
      validatorRejected: res.rejected.length,
      rejectedReasons: res.rejected.map((r) => r.reason),
      candidates: res.candidates.map((c) => ({
        op: c.op, kind: c.kind, title: c.title, confidence: c.confidence,
        attribution: c.attribution, effectiveStatus: c.effectiveStatus,
      })),
    });
  }

  const precision = totalActive > 0 ? matchedActive / totalActive : 1;
  const recall = totalExpected > 0 ? matchedExpected / totalExpected : 1;
  const attributionAccuracy = attrTotal > 0 ? attrCorrect / attrTotal : 1;
  const falseMemoryRate = totalActive > 0 ? falseMemories / totalActive : (falseMemories > 0 ? 1 : 0);
  const metrics = {
    cases: list.length,
    casesPassed,
    precision: round4(precision),
    recall: round4(recall),
    attributionAccuracy: round4(attributionAccuracy),
    falseMemoryRate: round4(falseMemoryRate),
    expected: totalExpected,
    matchedExpected,
    accepted: totalActive,
    matchedAccepted: matchedActive,
    falseMemories,
    validatorRejected,
  };
  const passed = precision >= th.precisionMin && recall >= th.recallMin
    && attributionAccuracy >= th.attributionMin && falseMemoryRate <= th.falseMemoryRateMax && casesPassed === list.length;
  const durationMs = Date.now() - startedAt;
  const recorded = writeRun('ok', { ...metrics, passed, thresholds: th, durationMs }, { cases: details });
  return { ok: true, runId, suite, metrics: { ...metrics, passed, thresholds: th, durationMs }, details, passed, thresholds: th, recorded };
}

function round4(n) {
  return Math.round(Number(n) * 10000) / 10000;
}
