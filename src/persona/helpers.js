// 鲸小汐核心 · 人设模块内部纯工具：别名、时间、去重键、档位人话、块拼装、版本快照。
import { hashText, newId, truncateText, isPlainObject } from '../util.js';

// ── 类别别名（英文规范键 + 中文/常见写法）──────────────────────────────────
function buildAliasMap(defs) {
  const map = new Map();
  for (const [canon, names] of Object.entries(defs)) {
    map.set(canon, canon);
    map.set(canon.toLowerCase(), canon);
    for (const n of names || []) {
      map.set(n, canon);
      map.set(String(n).toLowerCase(), canon);
    }
  }
  return map;
}

const GROWTH_ALIAS_MAP = buildAliasMap({
  verbal: ['口癖', '语气', '口癖/语气', '相处方式', '口癖/语气/相处方式', 'style', 'tone', 'verbal_trait', '口头禅'],
  interest: ['兴趣', '话题', '兴趣/话题', '常聊话题', '兴趣/常聊话题', 'topic', 'hobby', 'interest_topic'],
  self: ['自我认知', '目标', '自我认知/目标', '自我', 'self_cognition', 'goal', 'self_identity'],
});

const REL_BASE_ALIAS_MAP = buildAliasMap({
  quality_time: ['qualitytime', 'quality', '认真聊', '认真聊一场', '一起玩', '一起做了件事', '共处', '陪伴'],
  self_disclosure: ['selfdisclosure', 'confide', '倾诉', '倾诉私事', '倾诉情绪', '秘密', '说心事'],
  positive_affect: ['positive', 'positiveaffect', 'praise', '夸奖', '被夸', '谢谢', '感谢', '开心', '喜欢', '表达喜欢'],
  playful: ['tease', '互怼', '互损', '玩梗', '玩笑', '玩笑互怼', '打趣'],
  conflict: ['quarrel', 'fight', '冲突', '吵架', '指责', '严重冲突', '凶她', '凶'],
  displeasure: ['不满', '明显不满', '失望', '不高兴'],
  apology: ['apologize', '道歉', '道歉和好', '和好', '认错'],
  owner_friend: ['ownerfriend', 'friend', '朋友', '我们是朋友', '关系很好', '好朋友'],
  interaction: ['touch', '互动', '打个招呼', '见面', '联系'],
});

const REL_TRAIT_ALIAS_MAP = buildAliasMap({
  topic: ['共同话题', '话题', 'topics'],
  style: ['相处方式', '相处', 'get_along', 'interaction_style'],
  sensitivity: ['sensitive', '软敏感话题', '敏感话题', 'soft_sensitive', 'soft_sensitive_topic'],
});

export function resolveGrowthCategory(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;
  return GROWTH_ALIAS_MAP.get(s) || GROWTH_ALIAS_MAP.get(s.toLowerCase()) || null;
}

/** @returns {{ kind: 'base'|'trait'|'interaction', category: string } | null} */
export function resolveRelCategory(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const base = REL_BASE_ALIAS_MAP.get(s) || REL_BASE_ALIAS_MAP.get(s.toLowerCase());
  if (base) return { kind: base === 'interaction' ? 'interaction' : 'base', category: base };
  const trait = REL_TRAIT_ALIAS_MAP.get(s) || REL_TRAIT_ALIAS_MAP.get(s.toLowerCase());
  if (trait) return { kind: 'trait', category: trait };
  return null;
}

export function resolveRelTraitKind(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;
  return REL_TRAIT_ALIAS_MAP.get(s) || REL_TRAIT_ALIAS_MAP.get(s.toLowerCase()) || null;
}

export const REL_BASE_CATEGORIES = Object.freeze([
  'quality_time', 'self_disclosure', 'positive_affect', 'playful',
  'conflict', 'displeasure', 'apology', 'owner_friend',
]);

export const GROWTH_CATEGORY_LABELS = Object.freeze({
  verbal: '口癖/语气/相处方式',
  interest: '兴趣/常聊话题',
  self: '自我认知/目标',
});

export const REL_TRAIT_KIND_LABELS = Object.freeze({
  topic: '共同话题',
  style: '相处方式',
  sensitivity: '敏感话题',
});

// ── 时间 / 文本 ────────────────────────────────────────────────────────────
export function parseTimeMs(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : fallback;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : fallback;
  if (typeof value === 'string') {
    const s = value.trim();
    if (!s) return fallback;
    if (/^-?\d+$/.test(s)) {
      const n = Number(s);
      return Number.isFinite(n) ? n : fallback;
    }
    const t = Date.parse(s);
    return Number.isFinite(t) ? t : fallback;
  }
  return fallback;
}

/** 解析“到期”设置：返回 lockExpiresAt（ms）或 null。 */
export function resolveLockExpiry(payload, baseAt) {
  if (!isPlainObject(payload)) return { provided: false, value: null };
  if (payload.expiresAt !== undefined) {
    if (payload.expiresAt === null || payload.expiresAt === '') return { provided: true, value: null };
    const t = parseTimeMs(payload.expiresAt, null);
    if (t === null) throw new Error('expiresAt 不是合法时间');
    return { provided: true, value: t };
  }
  if (payload.expiresInDays !== undefined && payload.expiresInDays !== null) {
    const d = Number(payload.expiresInDays);
    if (!Number.isFinite(d) || d < 0) throw new Error('expiresInDays 必须是非负数字');
    return { provided: true, value: Math.round(baseAt + d * 86400000) };
  }
  if (payload.lockExpiresAt !== undefined) {
    if (payload.lockExpiresAt === null || payload.lockExpiresAt === '') return { provided: true, value: null };
    const t = parseTimeMs(payload.lockExpiresAt, null);
    if (t === null) throw new Error('lockExpiresAt 不是合法时间');
    return { provided: true, value: t };
  }
  return { provided: false, value: null };
}

export function firstNonEmptyString(...values) {
  for (const v of values) {
    if (v === null || v === undefined) continue;
    const s = String(v).trim();
    if (s) return s;
  }
  return '';
}

export function cleanLabel(value, fallback = '') {
  const s = firstNonEmptyString(value, fallback);
  return truncateText(s, 80);
}

export function cleanDescription(value) {
  return truncateText(String(value ?? '').trim(), 500);
}

/** 成长特质 key 规范化：全半角统一、折叠空白、去掉 `category:` 前缀、截断。 */
export function normalizeGrowthKey(raw, category) {
  let s = String(raw ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ');
  if (!s) return '';
  const prefix = `${category}:`;
  if (s.toLowerCase().startsWith(prefix)) s = s.slice(prefix.length).trim();
  return truncateText(s, 80);
}

/** 关系特质值规范化（如 游戏 / 互怼 / 前任）。 */
export function normalizeRelTraitValue(raw, kind) {
  let s = String(raw ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ');
  if (!s) return '';
  const prefix = `${kind}:`;
  if (s.toLowerCase().startsWith(prefix)) s = s.slice(prefix.length).trim();
  return truncateText(s, 40);
}

/** “同一句话”归一化：小写、去空白与标点符号。 */
export function normalizeTextForKey(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

/**
 * 去重键：
 *  - 显式 dedupeKey / sourceId 是稳定键（同一来源重投不重复计数）；
 *  - 否则按“当天 + 归一化原句”去重（同一句话当天只算一次，隔天再说可再计）；
 *  - 三者都没有时随机生成（无法判重，按独立证据处理）。
 * 最终与 scope 一起哈希，避免不同 trait / 人 / 维度互相干扰。
 */
export function buildDedupeKey({ explicit, sourceId, text, day, scope }) {
  const ex = explicit === null || explicit === undefined ? '' : String(explicit).trim();
  const sid = sourceId === null || sourceId === undefined ? '' : String(sourceId).trim();
  let base;
  if (ex) base = `k:${ex}`;
  else if (sid) base = `s:${sid}`;
  else {
    const norm = normalizeTextForKey(text);
    base = norm ? `t:${day}:${norm}` : `r:${newId('nd')}`;
  }
  return hashText(`${scope}|${base}`, 32);
}

export function normalizeStringList(value, { maxItems = 40, maxLen = 80 } = {}) {
  let list;
  if (value === null || value === undefined) list = [];
  else if (Array.isArray(value)) list = value;
  else list = [value];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (item === null || item === undefined) continue;
    const s = truncateText(String(item).trim().replace(/\s+/g, ' '), maxLen);
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

export function parseJsonArray(text) {
  try {
    const v = JSON.parse(text);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

export function parseJsonObject(text) {
  try {
    const v = JSON.parse(text);
    return isPlainObject(v) ? v : {};
  } catch {
    return {};
  }
}

// ── 人话档位（提示词里绝不出现原始数值）────────────────────────────────────
export function growthStrengthWord(strength, tiers) {
  const s = Number(strength) || 0;
  if (s < tiers.occasionalBelow) return '偶尔';
  if (s < tiers.strongAt) return '常常';
  return '很明显';
}

export function closenessTierLabel(closeness, tiers) {
  const c = Number(closeness) || 0;
  if (c < tiers.strangerBelow) return '陌生人';
  if (c < tiers.friendAt) return '熟人';
  if (c < tiers.closeAt) return '朋友';
  if (c <= tiers.closestAbove) return '亲近的人';
  return '最亲近的人';
}

export function warmthTierLabel(warmth, tiers) {
  const w = Number(warmth) || 0;
  if (w < tiers.coldBelow) return '最近有点僵';
  if (w < tiers.goodAt) return '如常';
  if (w <= tiers.closeAbove) return '聊得挺好';
  return '最近很亲近';
}

// ── 提示词块拼装 ───────────────────────────────────────────────────────────
/**
 * 按预算拼装文本块。lockedLines 优先（放不下时允许末尾截断并停止），
 * optionalLines 按给定优先级依次放，放不下就停（后面的弱项被丢弃）。
 */
export function packLines(header, mandatoryLines, optionalLines, maxChars) {
  const limit = Math.max(0, Math.floor(Number(maxChars) || 0));
  if (limit <= 0) return '';
  let text = truncateText(String(header ?? ''), limit);
  if (text.length >= limit) return text;
  const appendMandatory = (line) => {
    const remaining = limit - text.length;
    const full = `\n${line}`;
    if (full.length <= remaining) {
      text += full;
      return true;
    }
    if (remaining >= 3) {
      const room = remaining - 1; // 给换行符留 1 个字符
      text += `\n${truncateText(line, room)}`;
    }
    return false;
  };
  for (const line of mandatoryLines || []) {
    if (!line) continue;
    if (!appendMandatory(line)) return text;
  }
  for (const line of optionalLines || []) {
    if (!line) continue;
    const full = `\n${line}`;
    if (text.length + full.length > limit) break;
    text += full;
  }
  return text;
}

// ── 版本快照（列名与表列一致，便于回滚时直接写回）──────────────────────────
export function growthTraitSnapshot(row) {
  return {
    trait_key: row.trait_key,
    category: row.category,
    label: row.label,
    description: row.description,
    status: row.status,
    locked: row.locked,
    lock_expires_at: row.lock_expires_at ?? null,
    owner_approved: row.owner_approved,
    rejection_reason: row.rejection_reason ?? null,
    source: row.source,
    activated_at: row.activated_at ?? null,
    manual_strength: row.manual_strength ?? null,
  };
}

export function relTraitSnapshot(row) {
  return {
    trait_key: row.trait_key,
    kind: row.kind,
    value: row.value,
    label: row.label,
    status: row.status,
    locked: row.locked,
    owner_approved: row.owner_approved,
    rejection_reason: row.rejection_reason ?? null,
    source: row.source,
    activated_at: row.activated_at ?? null,
    manual_strength: row.manual_strength ?? null,
  };
}

export function relationshipSnapshot(row) {
  return {
    display_name: row.display_name,
    is_owner: row.is_owner,
    pinned: row.pinned,
    archived: row.archived,
    archived_at: row.archived_at ?? null,
    archive_summary: row.archive_summary,
    locked_address: row.locked_address ?? null,
    locked_boundaries_json: row.locked_boundaries_json,
    locked_preferences_json: row.locked_preferences_json,
    manual_closeness: row.manual_closeness ?? null,
    manual_warmth: row.manual_warmth ?? null,
  };
}
