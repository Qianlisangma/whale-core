// 记忆检索增强：查询改写 2.0、别名/黑话扩展、指代消解、时间提示、意图路由、
// 多跳 links、模糊匹配、可选重排，以及每轮次数/输出预算包装。
// 设计为“包装” memory.search / memory.read，原签名与返回结构保持向后兼容（仅追加字段）。
// 注意：compose 直接使用 searcher.collectMemoryItems，不经过 memory.search，因此不受这里影响。
import { memoryConfig, mergeDefaults, MEMORY_DEFAULTS } from './defaults.js';
import {
  tokenizeForQuery, normalizeAlias, truncateText, safeJsonParse, QUERY_STOPWORDS,
} from '../util.js';
import {
  parseMemoryRow, visibilityAllows, docVisible, isOwnerPrivateScene, sourceNote,
} from './core-utils.js';

export class RetrievalEnhanceError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'RetrievalError';
    this.code = code;
  }
}

// ── 槽位默认可见性与中文标签（与设计文档 §2.1 一致）──────────────────────
const DEFAULT_SLOT_VISIBILITY = Object.freeze({
  'identity.real_name': 'owner',
  'identity.birthday': 'owner',
  'identity.city': 'owner',
  'identity.occupation': 'owner',
  'identity.contact': 'owner',
  likes: 'shared',
  dislikes: 'shared',
  'foods.like': 'shared',
  'foods.dislike': 'shared',
  hobbies: 'shared',
  habits: 'owner',
  pets: 'shared',
  important_people: 'owner',
  important_dates: 'owner',
  goals: 'owner',
});

const SLOT_LABELS = Object.freeze({
  'identity.real_name': '真实姓名',
  'identity.birthday': '生日',
  'identity.city': '常住地',
  'identity.occupation': '职业/学校',
  'identity.contact': '联系方式',
  likes: '喜欢',
  dislikes: '讨厌',
  'foods.like': '爱吃',
  'foods.dislike': '不爱吃',
  hobbies: '爱好',
  habits: '习惯/作息',
  pets: '宠物',
  important_people: '重要的人',
  important_dates: '重要日期',
  goals: '目标/愿望',
});

// 意图 -> 可能出现的槽位键别名（兼容直接写 birthday 等简写）。
const SLOT_KEY_VARIANTS = Object.freeze({
  'identity.birthday': ['identity.birthday', 'birthday'],
  likes: ['likes'],
  dislikes: ['dislikes'],
  'foods.like': ['foods.like', 'foods_like', 'favorite_foods'],
  'foods.dislike': ['foods.dislike', 'foods_dislike'],
  hobbies: ['hobbies', 'hobby'],
  goals: ['goals', 'goal'],
  habits: ['habits', 'habit'],
  pets: ['pets', 'pet'],
  'identity.real_name': ['identity.real_name', 'real_name'],
  'identity.city': ['identity.city', 'city'],
  'identity.occupation': ['identity.occupation', 'occupation'],
});

const DEFAULT_HIGH_SENSITIVE_SLOTS = Object.freeze([
  'identity.real_name', 'identity.contact', 'identity.city', 'identity.occupation',
  'habits', 'important_people', 'important_dates', 'goals',
]);

const DEFAULT_RERANK_TIMEOUT_MS = 1500;
const DEFAULT_LINK_LIMIT = 12;
const DEFAULT_OUTPUT_BUDGET = 6000;

// 时间提示词表：偏好 anchor / doc / transcript / history。
const TIME_HINTS = Object.freeze([
  { key: '第一次', re: /第一次|首次|初次/, prefer: ['anchor', 'doc', 'transcript', 'history'] },
  { key: '上次', re: /上次|上回/, prefer: ['anchor', 'doc', 'transcript', 'history'] },
  { key: '之前', re: /之前|以前|曾经|原先/, prefer: ['anchor', 'doc', 'transcript', 'history'] },
  { key: '当时', re: /当时|那天/, prefer: ['anchor', 'doc', 'transcript', 'history'] },
  { key: '哪天', re: /哪天/, prefer: ['anchor', 'doc', 'transcript', 'history'] },
  { key: '昨天', re: /昨天|昨晚/, prefer: ['doc', 'transcript', 'history'] },
  { key: '上周', re: /上周|上个星期|上个月|去年/, prefer: ['doc', 'transcript', 'history'] },
]);

// 指代：长词优先；“其他/其它/他人”不算代词。
const PRONOUN_PATTERN = '他们|她们|它们|那个人|这个人|那里|这里|那人|这人|(?<!其)它|(?<!其)他(?!人)|她';

// ── 小工具 ─────────────────────────────────────────────────────────────
function toInt(v, fallback, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function round4(n) {
  return Math.round(Number(n || 0) * 10000) / 10000;
}

function cleanText(text, maxChars = 300) {
  return String(text ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, Math.max(1, Number(maxChars) || 300));
}

function normalizeContext(recentContext, limit, maxChars) {
  let arr = recentContext;
  if (typeof arr === 'string') arr = [arr];
  if (!Array.isArray(arr)) return [];
  const list = arr.slice(-Math.max(0, limit));
  const out = [];
  for (const c of list) {
    let text = '';
    if (typeof c === 'string') text = c;
    else if (c && typeof c === 'object') {
      // 兼容 {text}/{content}/{message} 或带 speaker 的上下文对象
      const speaker = c.speakerName || c.speaker_name || c.authorName || c.author_name || c.name || '';
      const body = c.text ?? c.content ?? c.message ?? c.summary ?? '';
      text = speaker ? `${speaker}：${body}` : String(body ?? '');
    } else if (c !== null && c !== undefined) text = String(c);
    const cleaned = cleanText(text, maxChars);
    if (cleaned) out.push(cleaned);
  }
  return out;
}

function outputBudget(cfg) {
  const n = Number(cfg?.retrieval?.totalToolOutputChars);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : DEFAULT_OUTPUT_BUDGET;
}

/**
 * 估算一次工具返回的“可读文本”字符数：
 * - read：title + content + notice
 * - search：query + 每条 title/summary（slot 另计入 title/value）+ links 的 title/reason + notice
 * 元数据字段与重复挂在 item 上的 links 不计入（README 已说明）。
 */
function estimateResultChars(result) {
  if (!result || typeof result !== 'object') return 0;
  let n = 0;
  if (typeof result.content === 'string') {
    n += String(result.title || '').length;
    n += result.content.length;
    if (result.notice) n += String(result.notice).length;
    return n;
  }
  n += String(result.query || '').length;
  for (const it of result.items || []) {
    n += String(it.title || '').length;
    n += String(it.summary || '').length;
    if (it.itemType === 'slot') n += String(it.value || '').length;
  }
  for (const l of result.links || []) {
    n += String(l.title || '').length + String(l.reason || '').length;
  }
  if (result.notice) n += String(result.notice).length;
  return n;
}

function makeUsage(turnState, cfg) {
  if (!turnState) return undefined;
  const usedOut = Math.max(0, Number(turnState.outputChars) || 0);
  const maxOut = outputBudget(cfg);
  return {
    searchCalls: Number(turnState.searchCalls) || 0,
    readCalls: Number(turnState.readCalls ?? turnState.reads) || 0,
    outputChars: usedOut,
    remainingOutputChars: Math.max(0, maxOut - usedOut),
  };
}

/** 有界 Levenshtein：返回 ≤maxDist 的最小编辑距离；超过返回 maxDist+1。 */
function boundedEditDistance(a, b, maxDist) {
  const s = Array.from(String(a ?? ''));
  const t = Array.from(String(b ?? ''));
  if (Math.abs(s.length - t.length) > maxDist) return maxDist + 1;
  if (!s.length) return t.length;
  if (!t.length) return s.length;
  let prev = new Array(t.length + 1);
  for (let j = 0; j <= t.length; j++) prev[j] = j;
  for (let i = 1; i <= s.length; i++) {
    const cur = new Array(t.length + 1);
    cur[0] = i;
    let rowMin = i;
    for (let j = 1; j <= t.length; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > maxDist) return maxDist + 1;
    prev = cur;
  }
  return prev[t.length];
}

function itemKey(it) {
  return `${it?.itemType || 'item'}:${it?.id}`;
}

function defaultSlotVisibility(slotKey) {
  const key = String(slotKey || '');
  if (DEFAULT_SLOT_VISIBILITY[key]) return DEFAULT_SLOT_VISIBILITY[key];
  if (key.startsWith('identity.')) return 'owner';
  // 自定义槽位保守按 owner；表里有 visibility 时以表为准。
  return 'owner';
}

function slotSourceScenes(sources) {
  const set = new Set();
  for (const s of Array.isArray(sources) ? sources : []) {
    const sk = s?.sceneKey ?? s?.scene_key;
    if (sk) set.add(String(sk));
  }
  return set;
}

function slotVisible(row, { scene = '', owner = false, cfg } = {}) {
  if (owner) return true;
  const key = String(row?.slot_key || '');
  const vis = String(row?.visibility || defaultSlotVisibility(key));
  const level = String(row?.sensitive_level || 'normal');
  const highSet = new Set(cfg?.privacy?.highSensitiveSlots || DEFAULT_HIGH_SENSITIVE_SLOTS);
  const sensitive = level === 'high' || level === 'private' || highSet.has(key);
  const sc = String(scene || '');
  const ownerPrivate = isOwnerPrivateScene(sc, cfg);
  if (sensitive) return ownerPrivate;
  if (vis === 'shared') return true;
  if (!sc) return false;
  if (vis === 'owner') return ownerPrivate;
  if (vis === 'local') return slotSourceScenes(safeJsonParse(row?.sources_json, [])).has(sc);
  if (vis.startsWith('platform:')) return String(sc).split(':')[0] === vis.slice('platform:'.length);
  return false;
}

function slotItemFrom(row, cfg) {
  const slotKey = String(row.slot_key || '');
  const value = String(row.value ?? '');
  const attribution = row.attribution || null;
  const ownerConfirmed = !!row.owner_confirmed;
  const sources = safeJsonParse(row.sources_json, []);
  const label = SLOT_LABELS[slotKey] || slotKey;
  const note = sourceNote(sources, attribution, ownerConfirmed);
  const maxSummary = Number(cfg?.retrieval?.summaryMaxChars) || 100;
  return {
    itemType: 'slot',
    id: String(row.id),
    slotKey,
    label,
    value,
    attribution,
    ownerConfirmed,
    sources,
    sourceNote: note,
    confidence: row.confidence ?? null,
    visibility: String(row.visibility || defaultSlotVisibility(slotKey)),
    sensitiveLevel: row.sensitive_level || 'normal',
    memoryId: row.memory_id || null,
    title: `主人档案 · ${label}`,
    summary: truncateText(`${label}：${value}${note ? ` ${note}` : ''}`, maxSummary),
    score: 1,
    status: row.status,
    createdAt: row.created_at ?? null,
    updatedAt: row.updated_at ?? null,
  };
}

// ── 主体：创建检索增强实例 ───────────────────────────────────────────────
export function createRetrievalEnhancements({ db, config, logger = null, now, memory, embedder = null } = {}) {
  if (!memory || typeof memory !== 'object') {
    throw new RetrievalEnhanceError('no_memory', 'createRetrievalEnhancements 需要 memory 服务对象');
  }
  const database = db || memory.db;
  if (!database) throw new RetrievalEnhanceError('no_db', 'createRetrievalEnhancements 需要 db');

  let baseSearch = null;
  let baseRead = null;

  const getLog = () => logger || memory.logger || null;
  const logDebug = (msg) => { try { getLog()?.debug?.(msg); } catch {} };

  function nowMs() {
    const src = now !== undefined ? now : memory.now;
    try {
      const v = typeof src === 'function' ? src() : src;
      const n = Number(v);
      return Number.isFinite(n) ? n : Date.now();
    } catch {
      return Date.now();
    }
  }

  function getCfg() {
    if (config && typeof config === 'object') {
      if (config.memory && typeof config.memory === 'object') return memoryConfig(config);
      // 允许直接传 memory 级别的配置片段（含 retrieval/scoring/...）
      if (config.retrieval || config.scoring || config.ownerProfile || config.permanent || config.sharing) {
        return mergeDefaults(MEMORY_DEFAULTS, config);
      }
    }
    if (typeof memory.memoryConfig === 'function') return memory.memoryConfig();
    if (memory.config && typeof memory.config === 'object') return memoryConfig(memory.config);
    return memoryConfig({});
  }

  // ── 指代消解 ─────────────────────────────────────────────────────────
  function entityByNameOrAlias(nameOrAlias) {
    const s = String(nameOrAlias || '').trim();
    if (!s) return null;
    try {
      const byId = database.prepare('SELECT id, canonical_name FROM entities WHERE id = ?').get(s);
      if (byId) return { entityId: byId.id, name: String(byId.canonical_name || byId.id) };
    } catch {}
    const norm = normalizeAlias(s);
    if (!norm) return null;
    try {
      const byAlias = database.prepare(`SELECT ea.entity_id, ea.alias, e.canonical_name
        FROM entity_aliases ea LEFT JOIN entities e ON e.id = ea.entity_id
        WHERE ea.alias_norm = ? LIMIT 1`).get(norm);
      if (byAlias) return { entityId: byAlias.entity_id, name: String(byAlias.canonical_name || byAlias.alias || byAlias.entity_id) };
    } catch {}
    try {
      const rows = database.prepare('SELECT id, canonical_name FROM entities WHERE merged_into IS NULL').all();
      for (const e of rows) {
        if (normalizeAlias(e.canonical_name) === norm) return { entityId: e.id, name: String(e.canonical_name) };
      }
    } catch {}
    return null;
  }

  function resolveCurrentPerson(cp) {
    if (!cp) return null;
    if (typeof cp === 'string') {
      const s = cp.trim();
      if (!s) return null;
      if (s.startsWith('ent_')) {
        const hit = entityByNameOrAlias(s);
        return hit || { entityId: s, name: s };
      }
      const hit = entityByNameOrAlias(s);
      return hit || { entityId: null, name: s };
    }
    if (typeof cp === 'object') {
      const name = String(cp.name || cp.canonical_name || cp.displayName || cp.display_name || '').trim();
      let id = String(cp.entityId || cp.entity_id || (String(cp.id || '').startsWith('ent_') ? cp.id : '')).trim();
      if (!id && cp.platform && (cp.accountId || cp.account_id)) {
        try {
          const row = database.prepare('SELECT entity_id FROM entity_accounts WHERE platform = ? AND account_id = ?')
            .get(String(cp.platform), String(cp.accountId ?? cp.account_id));
          if (row) id = String(row.entity_id);
        } catch {}
      }
      if (id) {
        const hit = entityByNameOrAlias(id);
        return { entityId: id, name: String(hit?.name || name || id) };
      }
      if (name) {
        const hit = entityByNameOrAlias(name);
        return hit ? { entityId: hit.entityId, name: hit.name } : { entityId: null, name };
      }
    }
    return null;
  }

  /** 在文本中找最显著的实体（取最长匹配；别名/规范名均可）。 */
  function findEntityInText(text, from) {
    const norm = normalizeAlias(text);
    if (!norm) return null;
    let best = null;
    try {
      for (const e of database.prepare('SELECT id, canonical_name FROM entities WHERE merged_into IS NULL').all()) {
        const nm = String(e.canonical_name || '');
        const nn = normalizeAlias(nm);
        if (!nn || QUERY_STOPWORDS.has(nn)) continue;
        if (norm.includes(nn) && (!best || nn.length > best.len)) {
          best = { entityId: e.id, name: nm, len: nn.length, from };
        }
      }
    } catch {}
    try {
      for (const a of database.prepare(`SELECT ea.entity_id, ea.alias, ea.alias_norm, e.canonical_name
        FROM entity_aliases ea LEFT JOIN entities e ON e.id = ea.entity_id`).all()) {
        const an = normalizeAlias(a.alias_norm || a.alias);
        if (!an || QUERY_STOPWORDS.has(an)) continue;
        if (norm.includes(an) && (!best || an.length > best.len)) {
          const nm = String(a.canonical_name || a.alias || a.entity_id);
          best = { entityId: a.entity_id, name: nm, len: an.length, from };
        }
      }
    } catch {}
    return best;
  }

  function resolveCoref(text, recentContext, currentPerson) {
    const re = new RegExp(PRONOUN_PATTERN, 'g');
    const pronouns = [];
    for (const m of String(text || '').matchAll(re)) pronouns.push(m[0]);
    if (!pronouns.length) {
      return { resolved: null, from: null, changed: false, pronouns: [], text };
    }
    let candidate = null;
    // 最近上下文优先（新的在前）；对象上下文先看说话人。
    for (let i = recentContext.length - 1; i >= 0 && !candidate; i--) {
      const c = recentContext[i];
      const direct = findEntityInText(c, 'recentContext');
      if (direct) candidate = direct;
    }
    if (!candidate && currentPerson) {
      const cp = resolveCurrentPerson(currentPerson);
      if (cp) candidate = { ...cp, from: 'currentPerson' };
    }
    if (!candidate || !candidate.name) {
      return { resolved: null, from: null, changed: false, pronouns, text };
    }
    const replaceRe = new RegExp(PRONOUN_PATTERN, 'g');
    const replaced = String(text || '').replace(replaceRe, candidate.name);
    return {
      resolved: { entityId: candidate.entityId || null, name: String(candidate.name) },
      from: candidate.from || null,
      changed: replaced !== text,
      pronouns: [...new Set(pronouns)],
      text: replaced,
    };
  }

  // ── 时间提示 ─────────────────────────────────────────────────────────
  function resolveTimeHint(text, includeHistoryOpt) {
    const s = String(text || '');
    const matched = [];
    const prefer = [];
    for (const h of TIME_HINTS) {
      if (h.re.test(s)) {
        matched.push(h.key);
        for (const p of h.prefer) if (!prefer.includes(p)) prefer.push(p);
      }
    }
    if (!matched.length) return null;
    const suggested = includeHistoryOpt !== false;
    const includeHistory = includeHistoryOpt === true || suggested;
    return { matched, prefer, includeHistorySuggested: suggested, includeHistory };
  }

  // ── 别名扩展 ─────────────────────────────────────────────────────────
  function collectAliasExpansions(text, resolvedEntity, cfg) {
    if (cfg?.retrieval?.expandAliases === false) return { entries: [], keywords: [] };
    const normText = normalizeAlias(text);
    if (!normText) return { entries: [], keywords: [] };
    const byId = new Map();
    try {
      for (const e of database.prepare('SELECT id, canonical_name FROM entities WHERE merged_into IS NULL').all()) {
        byId.set(String(e.id), { entityId: String(e.id), name: String(e.canonical_name || e.id), aliases: new Set(), matched: [] });
      }
    } catch {}
    try {
      for (const a of database.prepare('SELECT entity_id, alias, alias_norm FROM entity_aliases').all()) {
        let rec = byId.get(String(a.entity_id));
        if (!rec) {
          rec = { entityId: String(a.entity_id), name: String(a.alias || a.entity_id), aliases: new Set(), matched: [] };
          byId.set(String(a.entity_id), rec);
        }
        const alias = String(a.alias || a.alias_norm || '').trim();
        if (alias) rec.aliases.add(alias);
      }
    } catch {}
    if (resolvedEntity) {
      const key = resolvedEntity.entityId ? String(resolvedEntity.entityId) : `name:${resolvedEntity.name}`;
      if (!byId.has(key)) {
        const rec = { entityId: resolvedEntity.entityId || null, name: String(resolvedEntity.name || ''), aliases: new Set(), matched: [] };
        byId.set(key, rec);
      }
    }

    const entries = [];
    const keywords = [];
    const seenKw = new Set();
    for (const rec of byId.values()) {
      if (resolvedEntity && rec.entityId && String(resolvedEntity.entityId) === rec.entityId) {
        rec.matched.push(rec.name);
      }
      const cn = normalizeAlias(rec.name);
      if (cn && !QUERY_STOPWORDS.has(cn) && normText.includes(cn)) rec.matched.push(rec.name);
      for (const al of rec.aliases) {
        const an = normalizeAlias(al);
        if (an && !QUERY_STOPWORDS.has(an) && normText.includes(an)) rec.matched.push(al);
      }
      if (!rec.matched.length) continue;
      const cand = [rec.name, ...rec.aliases];
      for (const kw of cand) {
        const s = String(kw || '').trim();
        if (!s) continue;
        const nk = normalizeAlias(s);
        if (!nk || seenKw.has(nk) || normText.includes(nk)) continue;
        seenKw.add(nk);
        keywords.push(s);
      }
      entries.push({
        entityId: rec.entityId || null,
        name: rec.name,
        matched: [...new Set(rec.matched)],
        aliases: [...rec.aliases].slice(0, 12),
      });
    }
    return { entries, keywords };
  }

  // ── 黑话（approved lexicon）扩展 ─────────────────────────────────────
  function collectLexiconExpansions(text, { scene, owner, cfg }) {
    if (cfg?.retrieval?.expandLexicon === false) return { entries: [], keywords: [] };
    const low = String(text || '').toLowerCase().normalize('NFKC');
    if (!low) return { entries: [], keywords: [] };
    const entries = [];
    const keywords = [];
    const seenKw = new Set();
    let rows = [];
    try {
      rows = database.prepare("SELECT * FROM memories WHERE kind = 'lexicon' AND status = 'approved' ORDER BY updated_at DESC LIMIT 300").all();
    } catch (e) {
      logDebug(`读取 lexicon 失败：${e?.message || e}`);
      return { entries: [], keywords: [] };
    }
    for (const raw of rows) {
      const m = parseMemoryRow(raw);
      if (!m) continue;
      try {
        if (!visibilityAllows(m, { scene, owner, cfg })) continue;
      } catch { continue; }
      const term = String(m.details?.term || m.title || '').trim();
      const aliases = Array.isArray(m.details?.aliases) ? m.details.aliases.map((x) => String(x || '').trim()).filter(Boolean) : [];
      const meaning = String(m.details?.meaning || m.content || '').trim();
      const hits = [];
      if (term && low.includes(term.toLowerCase().normalize('NFKC'))) hits.push(term);
      for (const a of aliases) if (a && low.includes(a.toLowerCase().normalize('NFKC'))) hits.push(a);
      if (!hits.length) continue;
      entries.push({ memoryId: m.id, term, meaning, matched: [...new Set(hits)], aliases });
      const addKw = (kw) => {
        const s = String(kw || '').replace(/\s+/g, ' ').trim();
        if (!s) return;
        const nk = normalizeAlias(s);
        if (!nk || seenKw.has(nk)) return;
        seenKw.add(nk);
        keywords.push(s);
      };
      if (meaning) {
        if (meaning.length <= 60) addKw(meaning);
        for (const t of tokenizeForQuery(meaning)) {
          if (t.length >= 2 || !QUERY_STOPWORDS.has(t)) addKw(t);
        }
      }
    }
    return { entries, keywords };
  }

  // ── 意图识别 ─────────────────────────────────────────────────────────
  function extractLexiconTerm(text) {
    const s = cleanText(text, 300);
    const stripLead = (x) => String(x || '')
      .replace(/^(?:请问|问一下|那个|这个|群里的|群里说的|群友说的|家人们)+/g, '')
      .trim();
    const patterns = [
      /^(?:请问|问一下|那个|这个|群里的|群里说的|群友说的|家人们)?\s*([^\s，。！？,.!?]{1,24}?)\s*(?:是)?(?:什么|啥)意思/,
      /^(?:请问|问一下)?\s*(?:黑话|梗)\s*[：:]?\s*([^\s，。！？,.!?]{1,24})?/,
      /([^\s，。！？,.!?]{1,24}?)\s*(?:是)?(?:什么|啥)梗/,
    ];
    for (const re of patterns) {
      const m = s.match(re);
      if (m && m[1]) {
        const term = stripLead(m[1]);
        if (term && term !== '黑话' && term !== '梗') return term;
      }
    }
    return '';
  }

  function detectIntent(text) {
    const s = cleanText(text, 300);
    if (!s) return null;
    const SELF = '(?:我|俺|本人|主人)';
    const slotRules = [
      // 食物优先于通用喜欢/讨厌，避免“我喜欢吃什么”同时命中 likes
      { key: 'foods.like', re: new RegExp(`${SELF}(?:最|平时|一般|都)?(?:爱|喜欢)吃(?:什么|啥|的)?`) },
      { key: 'foods.dislike', re: new RegExp(`${SELF}(?:最|平时|一般|都)?(?:不爱吃|不喜欢吃|讨厌吃|不吃)(?:什么|啥|的)?`) },
      { key: 'hobbies', re: new RegExp(`${SELF}(?:的)?(?:爱好|兴趣)`) },
      { key: 'goals', re: new RegExp(`${SELF}(?:的)?(?:目标|愿望|梦想)`) },
      { key: 'identity.birthday', re: new RegExp(`${SELF}(?:的)?生日|${SELF}哪天生日`) },
      { key: 'pets', re: new RegExp(`${SELF}(?:的)?宠物`) },
      { key: 'habits', re: new RegExp(`${SELF}(?:的)?(?:习惯|作息)`) },
      { key: 'likes', re: new RegExp(`${SELF}(?:最|平时|都|一般)?喜欢(?:什么|啥|的)`) },
      { key: 'dislikes', re: new RegExp(`${SELF}(?:最|平时|都|一般)?(?:讨厌|不喜欢)(?:什么|啥|的)`) },
      { key: 'identity.real_name', re: new RegExp(`${SELF}(?:叫(?:什么|啥)|的名字)`) },
      { key: 'identity.city', re: new RegExp(`${SELF}(?:住在哪|住哪|的城市)`) },
      { key: 'identity.occupation', re: new RegExp(`${SELF}(?:做什么工作|的职业|在哪上学)`) },
    ];
    const slotKeys = [];
    for (const r of slotRules) if (r.re.test(s) && !slotKeys.includes(r.key)) slotKeys.push(r.key);
    if (slotKeys.length) return { type: 'slot', slotKeys, scope: 'owner' };

    if (/约定|答应|说好|承诺/.test(s)) {
      return {
        type: 'promise',
        scope: 'promise',
        includeHistorySuggested: /(约定|答应|说好|承诺)过|以前的约定|之前的约定/.test(s),
      };
    }
    if (/黑话|什么意思|啥意思|什么梗|啥梗|含义/.test(s)) {
      return { type: 'lexicon', scope: 'lexicon', term: extractLexiconTerm(s) };
    }
    return null;
  }

  // ── 查询改写入口 ────────────────────────────────────────────────────
  function buildEnhancedQuery({
    query, recentContext = [], sceneKey = '', scene, owner = false,
    currentPerson = null, includeHistory,
  } = {}) {
    const cfg = getCfg();
    const rawQuery = String(query ?? '');
    const clean = cleanText(rawQuery, 300);
    const ctxMax = Number(cfg.retrieval?.queryContextMessages ?? 4);
    const contextUsed = normalizeContext(
      recentContext,
      Number.isFinite(ctxMax) ? Math.max(0, Math.trunc(ctxMax)) : 4,
      Number(cfg.compose?.contextMaxChars) || 300,
    );
    const sc = scene || sceneKey || '';
    const corefRaw = resolveCoref(clean, contextUsed, currentPerson);
    const text = corefRaw.text || clean;
    const timeHint = resolveTimeHint(text, includeHistory);
    const aliasRes = collectAliasExpansions(text, corefRaw.resolved, cfg);
    const lexRes = collectLexiconExpansions(text, { scene: sc, owner: owner === true, cfg });
    const intent = cfg.retrieval?.intentRouting === false ? null : detectIntent(clean);

    // 扩展关键词去重（并剔除已出现在正文里的词）。
    const expansions = [];
    const seenKw = new Set();
    const normBase = normalizeAlias(text);
    const addKeyword = (kw) => {
      const s = String(kw ?? '').replace(/\s+/g, ' ').trim();
      if (!s) return;
      const nk = normalizeAlias(s);
      if (!nk || seenKw.has(nk) || normBase.includes(nk)) return;
      seenKw.add(nk);
      expansions.push(s);
    };
    for (const kw of aliasRes.keywords) addKeyword(kw);
    for (const kw of lexRes.keywords) addKeyword(kw);
    // 控制扩展长度，避免把查询拼得过长。
    const cappedExpansions = expansions.slice(0, 16);
    const expanded = [text, ...cappedExpansions].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim().slice(0, 600);

    let routed = null;
    if (intent) {
      if (intent.type === 'slot') {
        routed = { intent: 'slot', slotKey: intent.slotKeys[0], slotKeys: intent.slotKeys, scope: 'owner' };
      } else if (intent.type === 'promise') {
        routed = { intent: 'promise', scope: 'promise' };
      } else if (intent.type === 'lexicon') {
        routed = { intent: 'lexicon', term: intent.term, scope: 'lexicon' };
      }
    }

    return {
      original: rawQuery,
      clean,
      text,
      query: expanded || clean,
      recentContext: contextUsed,
      coref: {
        resolved: corefRaw.resolved,
        from: corefRaw.from,
        changed: corefRaw.changed,
        pronouns: corefRaw.pronouns,
      },
      timeHint,
      intent,
      routed,
      aliasExpansions: aliasRes.entries,
      lexiconExpansions: lexRes.entries,
      expansions: cappedExpansions,
    };
  }

  // ── 槽位读取（只读 active，按槽位 visibility 过滤）────────────────────
  function fetchSlotItems(intent, { scene, owner, cfg, nowV }) {
    if (!intent || intent.type !== 'slot' || !Array.isArray(intent.slotKeys)) return [];
    const keys = [];
    const keyPrimary = new Map();
    for (const k of intent.slotKeys) {
      const variants = SLOT_KEY_VARIANTS[k] || [k];
      for (const v of variants) {
        if (!keys.includes(v)) { keys.push(v); keyPrimary.set(v, k); }
      }
    }
    if (!keys.length) return [];
    let rows = [];
    try {
      const ph = keys.map(() => '?').join(',');
      rows = database.prepare(`SELECT * FROM owner_profile_slots
        WHERE status = 'active' AND (valid_to IS NULL OR valid_to > ?) AND slot_key IN (${ph})
        ORDER BY updated_at DESC`).all(nowV, ...keys);
    } catch (e) {
      logDebug(`读取 owner_profile_slots 失败：${e?.message || e}`);
      return [];
    }
    const keyOrder = new Map(intent.slotKeys.map((k, i) => [k, i]));
    const visible = [];
    for (const row of rows) {
      if (row.valid_from !== null && row.valid_from !== undefined && Number(row.valid_from) > nowV) continue;
      if (!slotVisible(row, { scene, owner, cfg })) continue;
      const primary = keyPrimary.get(String(row.slot_key)) || String(row.slot_key);
      visible.push({ row, order: keyOrder.has(primary) ? keyOrder.get(primary) : 99 });
    }
    visible.sort((a, b) => (a.order - b.order) || (Number(b.row.updated_at || 0) - Number(a.row.updated_at || 0)));
    return visible.map((x) => slotItemFrom(x.row, cfg));
  }

  // ── 模糊匹配：从可见索引词表找编辑距离 ≤ maxEditDistance 的候选 ──────
  function collectVocabulary({ scene, owner, cfg, scope, includeArchived }) {
    const vocab = new Map();
    const add = (raw, weight = 1) => {
      const t = String(raw || '').trim().toLowerCase();
      if (t.length < 2 || QUERY_STOPWORDS.has(t)) return;
      vocab.set(t, (vocab.get(t) || 0) + weight);
    };
    const statusSet = new Set(['active', 'approved', 'disputed']);
    if (includeArchived) { statusSet.add('dormant'); statusSet.add('archived'); }
    const scopeBase = scope === 'archive' ? 'all' : scope;
    const wantsMemories = ['all', 'daily', 'permanent', 'owner', 'promise', 'lexicon', 'anchor'].includes(scopeBase);
    const wantsDocs = ['all', 'doc', 'transcript'].includes(scopeBase);
    if (wantsMemories) {
      try {
        const rows = database.prepare(`SELECT m.*, f.terms AS fts_terms
          FROM memories_fts f JOIN memories m ON m.id = f.id
          ORDER BY m.updated_at DESC LIMIT 2000`).all();
        for (const raw of rows) {
          const m = parseMemoryRow(raw);
          if (!m || !statusSet.has(m.status)) continue;
          if (scopeBase === 'daily' && m.bank !== 'daily') continue;
          if (scopeBase === 'permanent' && m.bank !== 'permanent') continue;
          if (scopeBase === 'owner') {
            const ownerScope = m.bank === 'permanent' && (m.permanent_reason === 'owner_profile' || (m.kind === 'fact' && (m.subject_entity === 'ent_owner' || m.subject_person === 'ent_owner')));
            if (!ownerScope) continue;
          }
          if (scopeBase === 'promise' && m.kind !== 'promise') continue;
          if (scopeBase === 'lexicon' && m.kind !== 'lexicon') continue;
          if (scopeBase === 'anchor' && m.kind !== 'anchor') continue;
          if (!visibilityAllows(m, { scene, owner, cfg })) continue;
          const terms = String(raw.fts_terms || '').split(/\s+/).filter(Boolean);
          for (const t of terms) add(t);
        }
      } catch (e) {
        logDebug(`模糊词表（记忆）读取失败：${e?.message || e}`);
      }
      try {
        for (const e of database.prepare('SELECT canonical_name FROM entities WHERE merged_into IS NULL').all()) {
          const parts = tokenizeForQuery(String(e.canonical_name || ''));
          for (const t of parts) add(t);
        }
        for (const a of database.prepare('SELECT alias, alias_norm FROM entity_aliases').all()) {
          const parts = tokenizeForQuery(String(a.alias || a.alias_norm || ''));
          for (const t of parts) add(t);
          add(a.alias || a.alias_norm || '');
        }
      } catch {}
    }
    if (wantsDocs) {
      try {
        const kindClause = scopeBase === 'doc' ? "AND d.kind != 'transcript'" : scopeBase === 'transcript' ? "AND d.kind = 'transcript'" : '';
        const archivedClause = includeArchived ? '' : 'AND d.archived = 0';
        const rows = database.prepare(`SELECT f.terms AS fts_terms, d.*
          FROM chunks_fts f JOIN chunks c ON c.chunk_id = f.chunk_id JOIN documents d ON d.doc_id = c.doc_id
          WHERE 1=1 ${kindClause} ${archivedClause} LIMIT 2000`).all();
        for (const raw of rows) {
          if (!docVisible(raw, { scene, owner, cfg })) continue;
          for (const t of String(raw.fts_terms || '').split(/\s+/).filter(Boolean)) add(t);
        }
      } catch (e) {
        logDebug(`模糊词表（长文）读取失败：${e?.message || e}`);
      }
    }
    return vocab;
  }

  function findFuzzyCandidates(text, { scene, owner, cfg, scope, includeArchived }) {
    const fuzzyCfg = cfg?.retrieval?.fuzzy || {};
    const maxEdit = Number(fuzzyCfg.maxEditDistance ?? 1);
    if (!(maxEdit > 0)) return { candidates: [], pairs: [] };
    const maxDist = Math.min(2, Math.max(1, Math.trunc(maxEdit)));
    const qTokens = [...new Set(tokenizeForQuery(text).filter((t) => t.length >= 2 && !QUERY_STOPWORDS.has(t)))].slice(0, 6);
    if (!qTokens.length) return { candidates: [], pairs: [] };
    const normText = normalizeAlias(text);
    const vocab = collectVocabulary({ scene, owner, cfg, scope, includeArchived });
    const scored = new Map(); // candidate -> {dist, freq}
    const pairMap = new Map(); // `${from}|${to}` -> pair
    for (const qt of qTokens) {
      for (const [term, freq] of vocab) {
        if (term === qt) continue;
        if (Math.abs(term.length - qt.length) > maxDist) continue;
        if (normText && normText.includes(normalizeAlias(term))) continue;
        const d = boundedEditDistance(qt, term, maxDist);
        if (d > maxDist || d <= 0) continue;
        const prev = scored.get(term);
        if (!prev || d < prev.dist || (d === prev.dist && freq > prev.freq)) {
          scored.set(term, { dist: d, freq });
        }
        const pk = `${qt}|${term}`;
        if (!pairMap.has(pk)) pairMap.set(pk, { from: qt, to: term, distance: d });
      }
    }
    const ranked = [...scored.entries()]
      .sort((a, b) => (a[1].dist - b[1].dist) || (b[1].freq - a[1].freq) || a[0].localeCompare(b[0]))
      .slice(0, 8)
      .map(([term]) => term);
    const candSet = new Set(ranked);
    const pairs = [...pairMap.values()].filter((p) => candSet.has(p.to)).slice(0, 8);
    return { candidates: ranked, pairs };
  }

  // ── 多跳 links：同实体/同主题记忆、memory_doc_links、promise、共享实体 ──
  function linkMemoryVisible(m, ctx) {
    if (!m) return false;
    if (!['active', 'approved', 'disputed'].includes(m.status)) return false;
    return visibilityAllows(m, { scene: ctx.scene, owner: ctx.owner, cfg: ctx.cfg });
  }

  function collectLinks(items, ctx) {
    const linkCap = Math.max(1, Number(ctx.linkLimit) || DEFAULT_LINK_LIMIT);
    const topN = Math.min(items.length, Math.max(1, Number(ctx.linkTopN) || 6));
    const links = [];
    const byIndex = new Map();
    const globalSeen = new Set();
    const resultMemoryIds = new Set();
    const resultDocIds = new Set();
    for (const it of items) {
      if (it.itemType === 'memory') resultMemoryIds.add(String(it.id));
      if (it.itemType === 'document') resultDocIds.add(String(it.id));
    }
    const addFor = (idx, link) => {
      let list = byIndex.get(idx);
      if (!list) { list = []; byIndex.set(idx, list); }
      if (!list.some((l) => l.kind === link.kind && String(l.id) === String(link.id))) list.push(link);
      const gkey = `${link.kind}:${link.id}`;
      if (links.length < linkCap && !globalSeen.has(gkey)) {
        globalSeen.add(gkey);
        links.push(link);
      }
    };
    const mk = (from, kind, id, title, reason) => ({
      id: String(id),
      kind,
      title: truncateText(String(title || id || ''), 80),
      reason,
      fromId: String(from.id),
    });

    for (let idx = 0; idx < topN; idx++) {
      if (links.length >= linkCap) break;
      const it = items[idx];
      if (!it) continue;

      if (it.itemType === 'slot') {
        if (it.memoryId) {
          try {
            const row = database.prepare('SELECT * FROM memories WHERE id = ?').get(String(it.memoryId));
            if (row) {
              const m = parseMemoryRow(row);
              if (linkMemoryVisible(m, ctx) && !resultMemoryIds.has(String(m.id))) {
                addFor(idx, mk(it, 'memory', m.id, m.title, '槽位来源记忆'));
              }
            }
          } catch {}
        }
        continue;
      }

      if (it.itemType === 'document') {
        try {
          const rows = database.prepare(`SELECT m.* FROM memory_doc_links l JOIN memories m ON m.id = l.memory_id
            WHERE l.doc_id = ? LIMIT 6`).all(String(it.id));
          for (const row of rows) {
            const m = parseMemoryRow(row);
            if (!linkMemoryVisible(m, ctx) || resultMemoryIds.has(String(m.id))) continue;
            addFor(idx, mk(it, m.kind === 'promise' ? 'promise' : 'memory', m.id, m.title, '文档关联记忆'));
          }
        } catch {}
        continue;
      }

      if (it.itemType !== 'memory') continue;
      let row = null;
      try { row = database.prepare('SELECT * FROM memories WHERE id = ?').get(String(it.id)); } catch {}
      if (!row) continue;
      const mem = parseMemoryRow(row);
      if (!mem) continue;

      // memory_doc_links -> 文档
      try {
        const docs = database.prepare(`SELECT d.* FROM memory_doc_links l JOIN documents d ON d.doc_id = l.doc_id
          WHERE l.memory_id = ? LIMIT 4`).all(mem.id);
        for (const d of docs) {
          if (!docVisible(d, { scene: ctx.scene, owner: ctx.owner, cfg: ctx.cfg })) continue;
          if (resultDocIds.has(String(d.doc_id))) continue;
          addFor(idx, mk(it, 'document', d.doc_id, d.title || '（无标题长文）', 'memory_doc_links 关联文档'));
        }
      } catch {}

      // 实体集合
      const entMap = new Map();
      try {
        for (const r of database.prepare('SELECT entity_id, name FROM memory_entities WHERE memory_id = ?').all(mem.id)) {
          const eid = String(r.entity_id || '');
          if (!eid) continue;
          let nm = String(r.name || '');
          if (!nm) {
            try { nm = String(database.prepare('SELECT canonical_name FROM entities WHERE id = ?').get(eid)?.canonical_name || ''); } catch {}
          }
          entMap.set(eid, nm || eid);
        }
      } catch {}
      if (mem.subject_entity && !entMap.has(String(mem.subject_entity))) {
        let nm = '';
        try { nm = String(database.prepare('SELECT canonical_name FROM entities WHERE id = ?').get(String(mem.subject_entity))?.canonical_name || ''); } catch {}
        entMap.set(String(mem.subject_entity), nm || String(mem.subject_entity));
      }
      const entIds = [...entMap.keys()];
      for (const [eid, nm] of entMap) {
        addFor(idx, mk(it, 'entity', eid, nm, '共同实体'));
      }

      if (entIds.length) {
        const ph = entIds.map(() => '?').join(',');
        // 同实体记忆
        try {
          const rows = database.prepare(`SELECT DISTINCT m.* FROM memories m
            WHERE m.id != ? AND m.status IN ('active','approved','disputed')
              AND (m.subject_entity IN (${ph}) OR m.id IN (SELECT me.memory_id FROM memory_entities me WHERE me.entity_id IN (${ph})))
            ORDER BY m.importance DESC, m.updated_at DESC LIMIT 8`).all(mem.id, ...entIds, ...entIds);
          for (const row2 of rows) {
            const m2 = parseMemoryRow(row2);
            if (!linkMemoryVisible(m2, ctx) || resultMemoryIds.has(String(m2.id))) continue;
            let sharedName = '';
            try {
              const hit = database.prepare(`SELECT me.entity_id FROM memory_entities me
                WHERE me.memory_id = ? AND me.entity_id IN (${ph}) LIMIT 1`).get(m2.id, ...entIds);
              if (hit) sharedName = entMap.get(String(hit.entity_id)) || '';
            } catch {}
            if (!sharedName && m2.subject_entity && entMap.has(String(m2.subject_entity))) sharedName = entMap.get(String(m2.subject_entity));
            addFor(idx, mk(it, m2.kind === 'promise' ? 'promise' : 'memory', m2.id, m2.title, `同实体：${sharedName || '共同实体'}`));
          }
        } catch (e) { logDebug(`同实体 links 失败：${e?.message || e}`); }

        // 关联 promise（当前条目本身不是 promise 时）
        if (mem.kind !== 'promise') {
          try {
            const rows = database.prepare(`SELECT DISTINCT m.* FROM memories m
              WHERE m.kind = 'promise' AND m.id != ? AND m.status IN ('active','approved','disputed')
                AND (m.subject_entity IN (${ph}) OR m.id IN (SELECT me.memory_id FROM memory_entities me WHERE me.entity_id IN (${ph})))
              ORDER BY m.updated_at DESC LIMIT 4`).all(mem.id, ...entIds, ...entIds);
            for (const row2 of rows) {
              const m2 = parseMemoryRow(row2);
              if (!linkMemoryVisible(m2, ctx) || resultMemoryIds.has(String(m2.id))) continue;
              addFor(idx, mk(it, 'promise', m2.id, m2.title, '相关 promise'));
            }
          } catch {}
        }
      }

      // 同主题记忆
      const topics = Array.isArray(mem.topics) ? mem.topics.map(String).filter(Boolean).slice(0, 3) : [];
      for (const topic of topics) {
        try {
          const like = `%"${topic.replace(/"/g, '\\"')}"%`;
          const rows = database.prepare(`SELECT * FROM memories
            WHERE id != ? AND status IN ('active','approved','disputed') AND topics_json LIKE ?
            ORDER BY importance DESC, updated_at DESC LIMIT 5`).all(mem.id, like);
          for (const row2 of rows) {
            const m2 = parseMemoryRow(row2);
            if (!Array.isArray(m2.topics) || !m2.topics.map(String).includes(topic)) continue;
            if (!linkMemoryVisible(m2, ctx) || resultMemoryIds.has(String(m2.id))) continue;
            addFor(idx, mk(it, m2.kind === 'promise' ? 'promise' : 'memory', m2.id, m2.title, `同主题：${topic}`));
          }
        } catch {}
      }

      // details 里显式关联的 promise
      const pid = mem.details?.promiseId ?? mem.details?.promise_id ?? mem.details?.relatedPromiseId;
      if (pid) {
        try {
          const prow = database.prepare('SELECT * FROM memories WHERE id = ?').get(String(pid));
          if (prow) {
            const pm = parseMemoryRow(prow);
            if (linkMemoryVisible(pm, ctx) && !resultMemoryIds.has(String(pm.id))) {
              addFor(idx, mk(it, 'promise', pm.id, pm.title, '关联 promise'));
            }
          }
        } catch {}
      }
    }
    return { links, byIndex };
  }

  // ── 可选重排 ────────────────────────────────────────────────────────
  async function maybeRerank(items, queryText, cfg, opts = {}) {
    const rc = cfg.retrieval?.rerank || {};
    const enabled = opts.rerank !== false && (opts.rerank === true || rc.enabled === true);
    const info = { enabled, applied: false, reason: null };
    if (!enabled) { info.reason = 'disabled'; return { items, info }; }
    const llm = memory.llm;
    if (!llm || typeof llm.complete !== 'function') { info.reason = 'no_llm'; return { items, info }; }
    const topN = Math.min(6, items.length, Math.max(2, toInt(rc.topN ?? rc.top_n, 6, 2, 6)));
    if (items.length < 2 || topN < 2) { info.reason = 'too_few_items'; return { items, info }; }

    const top = items.slice(0, topN);
    const candidates = top.map((it) => ({
      id: String(it.id),
      type: it.itemType,
      title: String(it.title || ''),
      summary: truncateText(String(it.summary ?? it.content ?? '').replace(/\s+/g, ' '), 160),
    }));
    const payload = {
      system: '你是记忆检索重排器。只输出严格 JSON：{"order":["id1","id2",...]}，按与问题的相关性从高到低排列所有候选 id，不要解释、不要 Markdown。',
      messages: [{
        role: 'user',
        content: `问题：${String(queryText || '').slice(0, 300)}\n候选：\n${candidates.map((c, i) => `${i + 1}. id=${c.id} | ${c.type} | ${c.title} | ${c.summary}`).join('\n')}\n请只返回严格 JSON：{"order":[...]}（只包含以上候选 id）。`,
      }],
      temperature: 0,
      maxTokens: 200,
      purpose: 'memory_rerank',
    };
    if (rc.model && typeof rc.model === 'object') {
      if (rc.model.provider) payload.provider = String(rc.model.provider);
      if (rc.model.model) payload.model = String(rc.model.model);
    } else if (typeof rc.model === 'string' && rc.model) payload.model = rc.model;

    const timeoutMs = Math.max(1, Number(rc.timeoutMs ?? rc.timeout_ms ?? DEFAULT_RERANK_TIMEOUT_MS) || DEFAULT_RERANK_TIMEOUT_MS);
    let timer = null;
    let res;
    try {
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('rerank_timeout')), timeoutMs);
      });
      const callPromise = Promise.resolve().then(() => llm.complete(payload));
      res = await Promise.race([callPromise, timeoutPromise]);
    } catch (e) {
      info.reason = String(e?.message || e || 'llm_error');
      logDebug(`检索重排失败，保持原顺序：${info.reason}`);
      return { items, info };
    } finally {
      if (timer) clearTimeout(timer);
    }

    try {
      let parsed = null;
      if (res && typeof res === 'object' && Array.isArray(res.order)) parsed = res;
      else {
        let text = typeof res === 'string' ? res : (res && typeof res.text === 'string' ? res.text : (res && typeof res.content === 'string' ? res.content : ''));
        text = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
        parsed = JSON.parse(text);
      }
      if (!parsed || !Array.isArray(parsed.order)) throw new Error('invalid_order');
      const valid = new Set(candidates.map((c) => c.id));
      const seen = new Set();
      const order = [];
      for (const raw of parsed.order) {
        const id = String(raw);
        if (valid.has(id) && !seen.has(id)) { seen.add(id); order.push(id); }
      }
      if (!order.length) throw new Error('empty_order');
      const byId = new Map(top.map((it) => [String(it.id), it]));
      const reordered = [];
      for (const id of order) {
        const it = byId.get(id);
        if (it) { reordered.push(it); byId.delete(id); }
      }
      // 未出现在 order 里的候选按原顺序补在后面
      for (const it of top) {
        if (byId.has(String(it.id))) { reordered.push(it); byId.delete(String(it.id)); }
      }
      const merged = [...reordered, ...items.slice(topN)];
      info.applied = true;
      info.order = reordered.map((it) => String(it.id));
      return { items: merged, info };
    } catch (e) {
      info.reason = `invalid_response:${String(e?.message || e)}`;
      logDebug(`检索重排响应非法，保持原顺序：${info.reason}`);
      return { items, info };
    }
  }

  // ── 预算裁剪 ────────────────────────────────────────────────────────
  function applySearchBudget(result, turnState, cfg) {
    const max = outputBudget(cfg);
    const used = Math.max(0, Number(turnState.outputChars) || 0);
    const remaining = Math.max(0, max - used);
    if (estimateResultChars(result) <= remaining) {
      turnState.outputChars = used + estimateResultChars(result);
      return result;
    }
    const out = { ...result, truncated: true, budgetTruncated: true, links: [] };
    out.items = (out.items || []).map((it) => {
      const copy = { ...it };
      delete copy.links;
      return copy;
    });
    out.count = out.items.length;
    const noticeFull = '本轮工具输出预算不足，已省略部分结果；请先整理已有内容再继续。';
    // 优先保留排名靠前的条目（slot 本来就在最前），从尾部丢弃。
    while (out.items.length && estimateResultChars({ ...out, notice: '' }) > remaining) out.items.pop();
    out.count = out.items.length;
    const baseSize = estimateResultChars({ ...out, notice: '' });
    if (remaining > baseSize) out.notice = noticeFull.slice(0, remaining - baseSize);
    let finalSize = estimateResultChars(out);
    if (finalSize > remaining) {
      // 极端预算：query 本身也放不下，先丢 notice 再截 query。
      delete out.notice;
      if (estimateResultChars(out) > remaining) {
        out.items = [];
        out.count = 0;
        const restSize = estimateResultChars({ ...out, query: '' });
        const avail = Math.max(0, remaining - restSize);
        out.query = String(out.query || '').slice(0, avail);
      }
      finalSize = estimateResultChars(out);
    }
    turnState.outputChars = used + Math.min(remaining, finalSize);
    return out;
  }

  function applyReadBudget(result, turnState, cfg) {
    const max = outputBudget(cfg);
    const used = Math.max(0, Number(turnState.outputChars) || 0);
    const remaining = Math.max(0, max - used);
    if (estimateResultChars(result) <= remaining) {
      turnState.outputChars = used + estimateResultChars(result);
      return result;
    }
    const out = { ...result, truncated: true, budgetTruncated: true };
    const titleLen = String(out.title || '').length;
    const noticeFull = '本轮工具输出预算不足，内容已截断；可下轮继续读取。';
    const content = String(result.content ?? '');
    const offset = Math.max(0, Number(result.offset) || 0);
    const totalLen = Number.isFinite(Number(result.length)) ? Number(result.length) : offset + content.length;
    const avail = remaining - titleLen;
    if (avail <= 0) {
      out.content = '';
      out.hasMore = offset < totalLen;
      out.nextOffset = out.hasMore ? offset : null;
      out.outputBudgetExhausted = true;
      const short = '本轮工具输出预算已用尽';
      if (remaining >= titleLen + short.length) out.notice = short;
      const finalSize = estimateResultChars(out);
      turnState.outputChars = used + Math.min(remaining, finalSize);
      return out;
    }
    const notice = avail >= noticeFull.length + 20 ? noticeFull : '';
    const allowed = Math.max(0, avail - notice.length);
    const slice = content.slice(0, allowed);
    out.content = slice;
    const nextOffset = offset + slice.length;
    const hasMore = nextOffset < totalLen;
    out.hasMore = hasMore;
    out.nextOffset = hasMore ? nextOffset : null;
    if (!slice.length) out.outputBudgetExhausted = true;
    if (notice) out.notice = notice;
    let finalSize = estimateResultChars(out);
    if (finalSize > remaining && out.notice) {
      const over = finalSize - remaining;
      out.notice = out.notice.slice(0, Math.max(0, out.notice.length - over));
      finalSize = estimateResultChars(out);
    }
    turnState.outputChars = used + Math.min(remaining, finalSize);
    return out;
  }

  // ── 包装后的 search ─────────────────────────────────────────────────
  function getBaseSearch() {
    return baseSearch || memory._baseSearch || memory.search;
  }

  function getBaseRead() {
    return baseRead || memory._baseRead || memory.read;
  }

  async function callBaseSearch(queryStr, opts) {
    const fn = getBaseSearch();
    if (typeof fn !== 'function') throw new RetrievalEnhanceError('no_base_search', '未找到基础 memory.search');
    return await fn.call(memory, queryStr, opts);
  }

  function isRelevantForFuzzy(it) {
    if (!it) return false;
    if (it.itemType === 'slot') return true;
    const s = it.scores;
    if (!s) return Number(it.score || 0) > 0;
    return Number(s.keyword) > 0 || Number(s.vector) > 0 || (it.itemType === 'memory' && Number(s.ent) > 0);
  }

  function orderItems(items, routed) {
    const slots = [];
    const lex = [];
    const rest = [];
    for (const it of items) {
      if (it.itemType === 'slot') slots.push(it);
      else if (routed?.intent === 'lexicon' && it.itemType === 'memory' && it.kind === 'lexicon') lex.push(it);
      else rest.push(it);
    }
    const byScore = (a, b) => (Number(b.score || 0) - Number(a.score || 0))
      || (Number(b.updatedAt ?? b.createdAt ?? b.at ?? 0) - Number(a.updatedAt ?? a.createdAt ?? a.at ?? 0));
    lex.sort(byScore);
    rest.sort(byScore);
    return [...slots, ...lex, ...rest];
  }

  function applyTimeBias(items, timeHint) {
    if (!timeHint || !timeHint.matched?.length) return items;
    const prefer = new Set(timeHint.prefer || []);
    const slots = [];
    const rest = [];
    for (const it of items) {
      if (it.itemType === 'slot') { slots.push(it); continue; }
      let boost = 0;
      if (it.itemType === 'memory' && it.kind === 'anchor' && prefer.has('anchor')) boost += 0.25;
      if (it.itemType === 'document') {
        if (prefer.has('doc')) boost += 0.15;
        if (it.docKind === 'transcript' && prefer.has('transcript')) boost += 0.05;
      }
      if (boost > 0) {
        rest.push({
          ...it,
          score: round4(Math.min(1.5, Number(it.score || 0) + boost)),
          timeBoost: round4(boost),
        });
      } else {
        rest.push(it);
      }
    }
    return [...slots, ...rest];
  }

  async function searchEnhanced(query = '', opts = {}) {
    const safeOpts = opts && typeof opts === 'object' ? opts : {};
    const cfg = getCfg();
    const turnState = safeOpts.turnState || null;
    const enforce = safeOpts.enforceLimits !== false;

    if (turnState && enforce) {
      const maxCalls = Math.max(1, Number(cfg.retrieval?.searchMaxCallsPerTurn ?? 4) || 4);
      const usedCalls = Math.max(0, Number(turnState.searchCalls) || 0);
      if (usedCalls >= maxCalls) {
        throw new RetrievalEnhanceError('search_limit', `本轮检索次数已达上限 ${maxCalls}，请先整理已有结果再继续查询`);
      }
      turnState.searchCalls = usedCalls + 1;
    }

    const nowV = safeOpts.now ?? nowMs();
    const scene = safeOpts.scene || safeOpts.sceneKey || '';
    const owner = safeOpts.owner === true;
    const enhanced = buildEnhancedQuery({
      query,
      recentContext: safeOpts.recentContext ?? safeOpts.recent_context ?? [],
      scene,
      sceneKey: scene,
      owner,
      currentPerson: safeOpts.currentPerson ?? safeOpts.current_person ?? null,
      includeHistory: safeOpts.includeHistory !== undefined ? safeOpts.includeHistory : safeOpts.include_history,
    });

    const limit = toInt(safeOpts.limit, Number(cfg.deepSearch?.limit || cfg.scoring?.topK || 6), 1, 30);
    const defaultScope = String(cfg.retrieval?.searchDefaultScope || 'all');
    const explicitScope = safeOpts.scope !== undefined && safeOpts.scope !== null && safeOpts.scope !== '';
    const appliedScope = explicitScope ? String(safeOpts.scope) : defaultScope;

    // 意图路由：仅在未显式指定 scope 或显式 scope 与路由一致时生效。
    let routed = null;
    let baseScope = appliedScope;
    let slotItems = [];
    const intentOn = cfg.retrieval?.intentRouting !== false && enhanced.intent;
    const scopeCompatible = !explicitScope || appliedScope === 'all';
    if (intentOn) {
      if (enhanced.intent.type === 'slot' && (scopeCompatible || appliedScope === 'owner')) {
        routed = enhanced.routed;
        baseScope = 'owner';
        slotItems = fetchSlotItems(enhanced.intent, { scene, owner, cfg, nowV });
      } else if (enhanced.intent.type === 'promise' && (scopeCompatible || appliedScope === 'promise')) {
        routed = enhanced.routed;
        baseScope = 'promise';
      } else if (enhanced.intent.type === 'lexicon' && (scopeCompatible || appliedScope === 'lexicon')) {
        routed = enhanced.routed;
        // lexicon 不单独限 scope：全库检索后把 lexicon 结果置前；显式 lexicon 时保持原 scope。
        baseScope = appliedScope;
      }
    }

    let includeHistory = safeOpts.includeHistory !== undefined
      ? safeOpts.includeHistory === true
      : (safeOpts.include_history !== undefined ? safeOpts.include_history === true : enhanced.timeHint?.includeHistory === true);
    if (routed?.intent === 'promise' && enhanced.intent?.includeHistorySuggested && safeOpts.includeHistory !== false && safeOpts.include_history !== false) {
      includeHistory = true;
    }

    // 时间提示时放宽 base 候选数，便于偏置后的 anchor/doc 进入最终 topN。
    const baseLimit = enhanced.timeHint && routed?.intent !== 'slot'
      ? Math.min(30, Math.max(limit, limit * 3))
      : limit;

    const baseOpts = {
      ...safeOpts,
      scope: baseScope,
      now: nowV,
      includeHistory,
      debug: true,
      currentPerson: safeOpts.currentPerson ?? safeOpts.current_person ?? enhanced.coref?.resolved?.entityId ?? null,
      limit: baseLimit,
    };
    delete baseOpts.turnState;

    let baseResult = await callBaseSearch(enhanced.query, baseOpts);
    let baseItems = Array.isArray(baseResult.items) ? baseResult.items : [];

    // promise 意图：查询里只有“约定过什么”这类泛词、无关键词命中时，回退为列出 promise（minScore=0）。
    if (routed?.intent === 'promise' && baseItems.length === 0 && safeOpts.minScore === undefined) {
      try {
        const fb = await callBaseSearch(enhanced.query, { ...baseOpts, scope: 'promise', minScore: 0, limit: baseLimit });
        if (Array.isArray(fb.items) && fb.items.length) {
          baseResult = fb;
          baseItems = fb.items;
        }
      } catch (e) {
        logDebug(`promise 回退检索失败：${e?.message || e}`);
      }
    }

    // 合并：slot 在最前。
    const seenKeys = new Set();
    const merged = [];
    for (const it of [...slotItems, ...baseItems]) {
      const k = itemKey(it);
      if (seenKeys.has(k)) continue;
      seenKeys.add(k);
      merged.push(it);
    }
    let items = orderItems(merged, routed);

    // 时间提示偏置：anchor/doc/transcript 加权。
    if (enhanced.timeHint) {
      items = applyTimeBias(items, enhanced.timeHint);
      items = orderItems(items, routed);
    }

    // 模糊匹配：结果为空或过少时触发；内部补充检索不额外占 searchCalls。
    const fuzzyCfg = cfg.retrieval?.fuzzy || {};
    const fuzzyEnabled = fuzzyCfg.enabled !== false && Number(fuzzyCfg.maxEditDistance ?? 1) > 0;
    const fuzzyInfo = { enabled: fuzzyEnabled, tried: false, candidates: [], hits: 0 };
    const relevantCount = items.filter(isRelevantForFuzzy).length;
    if (fuzzyEnabled && relevantCount < Math.min(limit, 3)) {
      fuzzyInfo.tried = true;
      const includeArchived = safeOpts.includeArchived === true || safeOpts.include_archived === true;
      const found = findFuzzyCandidates(enhanced.text, { scene, owner, cfg, scope: baseScope, includeArchived });
      fuzzyInfo.candidates = found.candidates;
      if (found.candidates.length) {
        const fuzzyQuery = `${enhanced.query} ${found.candidates.join(' ')}`.trim().slice(0, 600);
        try {
          const fb = await callBaseSearch(fuzzyQuery, { ...baseOpts, limit: baseLimit });
          const existing = new Set(items.map(itemKey));
          let hits = 0;
          for (const it of (fb.items || [])) {
            const k = itemKey(it);
            if (existing.has(k)) continue;
            if (!isRelevantForFuzzy(it)) continue;
            existing.add(k);
            hits += 1;
            items.push({
              ...it,
              fuzzy: true,
              fuzzyMatches: found.pairs.slice(0, 4),
            });
          }
          fuzzyInfo.hits = hits;
          items = orderItems(items, routed);
        } catch (e) {
          logDebug(`模糊补充检索失败：${e?.message || e}`);
          fuzzyInfo.error = String(e?.message || e);
        }
      }
    }

    // 可选重排（默认关）
    const rerankOut = await maybeRerank(items, enhanced.query, cfg, safeOpts);
    items = rerankOut.items;
    const rerankInfo = rerankOut.info;

    // limit 截断（slot + memories + docs 合计）
    const finalItems = items.slice(0, limit).map((it) => ({ ...it }));
    if (safeOpts.debug !== true) {
      for (const it of finalItems) delete it.scores;
    }

    // 多跳 links
    const wantLinks = safeOpts.multiHop !== false && (cfg.retrieval?.multiHop !== false || finalItems.length < limit);
    let links = [];
    if (wantLinks) {
      const linkRes = collectLinks(finalItems, {
        scene, owner, cfg,
        includeArchived: safeOpts.includeArchived === true || safeOpts.include_archived === true,
        linkLimit: safeOpts.linkLimit ?? safeOpts.link_limit,
        linkTopN: safeOpts.linkTopN ?? safeOpts.link_top_n,
      });
      links = linkRes.links;
      for (const [idx, list] of linkRes.byIndex.entries()) {
        if (finalItems[idx] && list.length) finalItems[idx].links = list;
      }
    }

    let out = {
      ...baseResult,
      ok: true,
      query: enhanced.query,
      scope: baseResult?.scope || baseScope,
      items: finalItems,
      links,
      routed: routed || null,
      count: finalItems.length,
      limit,
      reranked: rerankInfo.applied === true,
      fuzzyUsed: fuzzyInfo.hits > 0,
      enhanced: {
        originalQuery: enhanced.original,
        cleanedQuery: enhanced.clean,
        coreQuery: enhanced.text,
        expansions: enhanced.expansions,
        aliasExpansions: enhanced.aliasExpansions,
        lexiconExpansions: enhanced.lexiconExpansions,
        timeHint: enhanced.timeHint,
        coref: enhanced.coref,
        intent: enhanced.intent,
        fuzzy: fuzzyInfo,
        rerank: rerankInfo,
      },
    };

    if (turnState && enforce) out = applySearchBudget(out, turnState, cfg);
    if (turnState) out.usage = makeUsage(turnState, cfg);
    return out;
  }

  // ── 包装后的 read（保持同步签名）────────────────────────────────────
  function readEnhanced(id, opts = {}) {
    const safeOpts = opts && typeof opts === 'object' ? opts : {};
    const cfg = getCfg();
    const turnState = safeOpts.turnState || null;
    const enforce = safeOpts.enforceLimits !== false;

    if (turnState && enforce) {
      const maxCalls = Math.max(1, Number(cfg.retrieval?.readMaxCallsPerTurn ?? 3) || 3);
      const usedCalls = Math.max(
        Math.max(0, Number(turnState.readCalls) || 0),
        Math.max(0, Number(turnState.reads) || 0),
      );
      if (usedCalls >= maxCalls) {
        throw new RetrievalEnhanceError('read_limit', `本轮读取次数已达上限 ${maxCalls}，请先整理已读内容再继续`);
      }
      // 同时同步 readCalls 与基础服务的 reads 约定，避免两套计数不一致。
      turnState.readCalls = usedCalls + 1;
      turnState.reads = usedCalls + 1;
    }

    const baseOpts = { ...safeOpts };
    delete baseOpts.turnState; // 包装层自行计数，避免基础 read 重复自增
    const fn = getBaseRead();
    if (typeof fn !== 'function') throw new RetrievalEnhanceError('no_base_read', '未找到基础 memory.read');
    let result = fn.call(memory, id, baseOpts);

    if (turnState && enforce) result = applyReadBudget(result, turnState, cfg);
    if (turnState && enforce) result.usage = makeUsage(turnState, cfg);
    return result;
  }

  // ── 安装 / 卸载 ─────────────────────────────────────────────────────
  function install() {
    if (memory.retrievalEnhance && memory.retrievalEnhance !== enh) return memory.retrievalEnhance;
    if (memory.retrievalEnhance === enh && memory.search === searchEnhanced && memory.read === readEnhanced) return enh;
    if (!baseSearch) baseSearch = memory._baseSearch || memory.search;
    if (!baseRead) baseRead = memory._baseRead || memory.read;
    if (typeof baseSearch !== 'function' || typeof baseRead !== 'function') {
      throw new RetrievalEnhanceError('no_base_methods', 'memory 缺少 search/read 方法，无法安装检索增强');
    }
    if (!memory._baseSearch) memory._baseSearch = baseSearch;
    if (!memory._baseRead) memory._baseRead = baseRead;
    memory.search = searchEnhanced;
    memory.read = readEnhanced;
    memory.retrievalEnhance = enh;
    enh.installed = true;
    return enh;
  }

  function uninstall() {
    if (memory.retrievalEnhance === enh) {
      if (typeof memory._baseSearch === 'function') memory.search = memory._baseSearch;
      if (typeof memory._baseRead === 'function') memory.read = memory._baseRead;
      delete memory.retrievalEnhance;
    }
    enh.installed = false;
    return enh;
  }

  const enh = {
    installed: false,
    db: database,
    embedder,
    buildEnhancedQuery,
    search: searchEnhanced,
    searchEnhanced,
    read: readEnhanced,
    readEnhanced,
    estimateOutputChars: estimateResultChars,
    install,
    uninstall,
  };
  return enh;
}

/**
 * 安装检索增强到 memory 服务：保存原方法到 memory._baseSearch/_baseRead，
 * 挂上 memory.search / memory.read 与 memory.retrievalEnhance。
 * 重复调用幂等（已安装则直接返回已有实例，不会二次包装）。
 */
export function installRetrievalEnhancements(memory, opts = {}) {
  if (!memory || typeof memory !== 'object') {
    throw new RetrievalEnhanceError('no_memory', 'installRetrievalEnhancements 需要 memory 服务对象');
  }
  if (memory.retrievalEnhance) return memory.retrievalEnhance;
  const enh = createRetrievalEnhancements({
    db: opts.db || memory.db,
    config: opts.config !== undefined ? opts.config : memory.config,
    logger: opts.logger !== undefined ? opts.logger : (memory.logger ?? null),
    now: opts.now !== undefined ? opts.now : memory.now,
    memory,
    embedder: opts.embedder !== undefined ? opts.embedder : (memory.embedder ?? null),
  });
  return enh.install();
}
