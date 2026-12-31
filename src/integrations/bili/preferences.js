// B站有效喜好向量：显式设置 + 记忆系统（主人档案/关系/她自己的成长与自述）。
//
// 原则：
//   · 设置里的 like/dislike/weights 是主人可审计的显式偏好；
//   · 记忆只读、只取主人本人（owner_self）和她自己（self）的非敏感内容，第三方/导入归档不算；
//   · 记忆证据带来源权重 × 重要度 × 时间半衰期；同一词合并，喜欢与讨厌相抵后得到净权重；
//   · 任何步骤失败都退回显式偏好，不影响看视频/评分主链路。
import { BILI_DEFAULTS } from './defaults.js';

const STOP_TERMS = new Set([
  '的', '了', '啦', '呀', '啊', '吧', '呢', '嘛', '哦', '喔', '诶', '吗',
  '这个', '那个', '这种', '那种', '这样', '那样', '一个', '一些', '一下', '一点', '一种',
  '东西', '事情', '时候', '感觉', '样子', '什么', '啥', '角色', '视频', '内容', '节目',
  '自己', '别人', '大家', '主人', '小鲸鱼', '小鲸', '鲸鱼', '我们', '你们', '他们',
]);

// 疑问/指代词不是喜好内容：如“最喜欢哪一条”“喜欢哪个”“喜欢谁”。保留“哪吒”这类以“哪”开头的专名。
const QUESTION_TERM_RE = /^(?:哪(?!吒)|谁|什么|怎么|怎样|如何|为什么|为啥|多少|几时|几个|几种|几条|啥)/u;

const MAX_TERM_CHARS = 24;

function normText(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * 括号里通常是说明/举例（如 “女神异闻录系列(美术风格、音乐、剧情)”），不是独立的喜好词。
 * 去成对括号（支持嵌套）再去落单的括号残片，避免切出 “剧情)” “音乐” 这种碎片。
 */
function stripParentheticals(input) {
  let s = String(input ?? '');
  for (let i = 0; i < 8; i += 1) {
    const next = s.replace(/[（(][^（）()]*[）)]/g, ' ');
    if (next === s) break;
    s = next;
  }
  return s.replace(/[（(][^（）()]*$/, ' ').replace(/[）)]/g, ' ');
}

function cleanTerm(raw) {
  let s = stripParentheticals(String(raw ?? '').normalize('NFKC')).trim();
  s = s.replace(/^[\s:：,，、。.!！?？;；~～\-—]+|[\s:：,，、。.!！?？;；~～\-—]+$/g, '');
  // 常见领属/指示前缀： “的punk乐队” / “这个角色” / “那种感觉”
  let changed = true;
  while (changed) {
    changed = false;
    for (const p of ['相当的', '特别的', '非常', '特别', '相当', '比较', '很喜欢', '的', '这个', '那个', '这种', '那种', '一个', '一些', '一点', '一种']) {
      if (s.startsWith(p) && s.length > p.length) { s = s.slice(p.length); changed = true; }
    }
  }
  // 语气尾缀
  changed = true;
  while (changed) {
    changed = false;
    for (const suf of ['了', '啦', '呀', '啊', '吧', '呢', '嘛', '哦', '喔', '诶', '的说', '来着', '的']) {
      if (s.endsWith(suf) && s.length > suf.length) { s = s.slice(0, -suf.length); changed = true; }
    }
  }
  s = s.replace(/\s+/g, ' ').trim();
  if (!s || s.length > MAX_TERM_CHARS) return '';
  if (STOP_TERMS.has(s.toLowerCase())) return '';
  if (QUESTION_TERM_RE.test(s)) return '';
  // 纯虚词/纯数字/标点不成词
  if (!/[\p{L}\p{N}]/u.test(s)) return '';
  if (/^[\d\s./-]+$/.test(s)) return '';
  if (s.length === 1 && /^[a-z]$/i.test(s)) return '';
  return s;
}

const Q_RE = /(有没有|是否|还记得|记不记得|喜不喜欢|爱不爱|[吗呢][？?]?\s*$|[？?]\s*$|(?:到底|究竟)[^，。]*?(?:喜欢|爱)|问[^，。]{0,12}(?:喜欢|爱))/;
const TRIGGER_RE = /(不(?:怎么|太|是)?喜欢|不喜欢|不太爱吃|不爱吃|不爱看|不爱听|不爱玩|讨厌|反感|受不了|厌恶|喜欢|喜爱|热爱|偏好|迷恋|沉迷|迷上|爱看|爱听|爱玩|爱吃|爱喝)/g;
const NEG_TEST = /^(不|不太|不爱|讨厌|反感|受不了|厌恶)/;

/**
 * 从一句自述里抽取喜好短语。例：
 *  “green day算是我相当喜欢的punk乐队了” → { likes:['punk乐队'] }
 *  “有没有你喜欢的电影” → 疑问句，不算证据。
 *  “我不喜欢这个雷霆大笑” → { dislikes:['雷霆大笑'] }
 */
export function extractPreferenceMentions(text) {
  const likes = [];
  const dislikes = [];
  const src = String(text ?? '')
    .replace(/^和主人[:：]\s*/, '')
    .replace(/^B站动态[:：]\s*/, '')
    .replace(/^【[^】]{1,40}】\s*/, '');
  // 按标点切成短句；一个短句里可以有多个偏好动词（喜欢猫也喜欢狗）。
  const clauses = src.split(/[，,。.!！?？;；\n\r]+/).map((s) => s.trim()).filter(Boolean);
  for (const clause of clauses) {
    if (Q_RE.test(clause)) continue;
    const matches = [...clause.matchAll(TRIGGER_RE)];
    if (!matches.length) continue;
    for (let i = 0; i < matches.length; i += 1) {
      const m = matches[i];
      const start = (m.index ?? 0) + m[0].length;
      const end = i + 1 < matches.length ? (matches[i + 1].index ?? clause.length) : clause.length;
      let tail = clause.slice(start, end);
      // “喜欢猫也喜欢狗”：第一段尾巴的“也/还”是连接词，不是喜好内容
      tail = tail.replace(/(?:也|还|而且|并且|但是|不过)\s*$/, '').replace(/^[：:]\s*/, '');
      tail = tail.split(/[：:]/).slice(-1)[0];
      let term = cleanTerm(tail);
      if (term.length > 16) term = cleanTerm(term.slice(0, 16));
      if (!term) continue;
      const target = NEG_TEST.test(m[0]) ? dislikes : likes;
      // “喜欢猫咪和狗”：简单并列拆开；整词本身仍保留，匹配时整词命中优先
      const parts = /(和|与|及|以及)/.test(term) ? term.split(/(?:和|与|及|以及)/).map(cleanTerm).filter(Boolean) : [];
      if (parts.length > 1) for (const p of parts.slice(0, 4)) target.push(p);
      else target.push(term);
    }
  }
  return { likes: [...new Set(likes)], dislikes: [...new Set(dislikes)] };
}

function splitExplicitTerms(value) {
  // 先剥括号说明再按顿号/逗号等切：括号里的 “音乐、剧情” 不会变成独立偏好词。
  return stripParentheticals(String(value ?? '').normalize('NFKC'))
    .split(/[、,，/|；;\n]+/)
    .map(cleanTerm)
    .filter(Boolean);
}

function keyOf(term) { return normText(term); }

function bump(map, term, weight, source, group = '') {
  const display = cleanTerm(term);
  const key = keyOf(display);
  if (!key || !Number.isFinite(weight) || weight <= 0) return;
  const prev = map.get(key) || { label: display, weight: 0, sources: new Set(), groups: new Set() };
  prev.weight += weight;
  if (source) prev.sources.add(source);
  if (group) prev.groups.add(group);
  map.set(key, prev);
}

function parseWeights(value) {
  const out = new Map();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [k, v] of Object.entries(value)) {
    const key = keyOf(k);
    const n = Number(v);
    if (key && Number.isFinite(n)) out.set(key, Math.min(5, Math.max(0, n)));
  }
  return out;
}

function memoryAllowed(item) {
  if (!item || item.status !== 'active') return false;
  if (item.sensitive === true || ['high', 'private', 'secret'].includes(String(item.sensitiveLevel || ''))) return false;
  const attr = String(item.attribution || '');
  return attr === 'owner_self' || attr === 'self';
}

function recency(nowMs, atMs, halfLifeDays) {
  const hl = Math.max(1, Number(halfLifeDays) || 180);
  const ageDays = Math.max(0, (nowMs - (Number(atMs) || nowMs)) / 86400000);
  return Math.max(0.05, Math.pow(0.5, ageDays / hl));
}

/**
 * 读取记忆里主人和她自己的偏好证据。只读、只取允许来源；任何异常→空证据。
 * @returns {{likes:Array<{term:string,weight:number,source:string}>,dislikes:Array<...>,stats:object}}
 */
export function collectMemoryPreferences({ memory = null, persona = null, pref = {}, now = () => Date.now() } = {}) {
  const p = { ...BILI_DEFAULTS.preferences, ...(pref || {}) };
  const nowMs = Number(typeof now === 'function' ? now() : now) || Date.now();
  const evidence = [];
  const stats = { ownerSlots: 0, ownerRelations: 0, selfGrowth: 0, memories: 0, ignoredMemories: 0 };
  if (p.memoryEnabled === false) return { likes: [], dislikes: [], evidence, stats };

  const memMul = Math.max(0, Number(p.memoryWeight) || 0);
  const halfLife = Math.max(1, Number(p.memoryHalfLifeDays) || 180);

  // 1) 主人档案槽位（真实主人明说/确认过的 likes/hobbies/pets…）
  try {
    const prof = typeof memory?.getOwnerProfile === 'function' ? memory.getOwnerProfile() : null;
    const slots = prof?.slots || prof?.profile || {};
    const likeKeys = ['likes', 'hobbies', 'pets', 'foods.like'];
    const dislikeKeys = ['dislikes', 'foods.dislike'];
    const readSlot = (key, type) => {
      const vals = Array.isArray(slots[key]) ? slots[key] : [];
      for (const row of vals) {
        if (!row || row.status === 'archived' || row.status === 'disputed') continue;
        const raw = String(row.value ?? '').trim();
        if (!raw) continue;
        const terms = [...new Set([...splitExplicitTerms(raw), ...extractPreferenceMentions(raw)[type === 'like' ? 'likes' : 'dislikes']])];
        if (!terms.length) continue;
        const baseW = memMul * Math.max(0, Number(p.ownerSlotWeight) || 0) * (0.7 + 0.3 * Math.max(0, Math.min(1, Number(row.confidence ?? 0.8))));
        if (baseW <= 0) continue;
        // 同一槽位拆出的词分摊这份权重：匹配几个词的总贡献仍 ≈ 原权重，不会因为拆词把权重放大几倍。
        const w = baseW / terms.length;
        const group = `owner:slot:${key}:${normText(raw)}`;
        for (const term of terms) {
          evidence.push({ term, type, weight: w, source: `owner:slot:${key}`, group });
          stats.ownerSlots += 1;
        }
      }
    };
    for (const k of likeKeys) readSlot(k, 'like');
    for (const k of dislikeKeys) readSlot(k, 'dislike');
  } catch { /* 记忆不可用不影响显式偏好 */ }

  // 2) 人设关系层里主人锁定的明确偏好 / 3) 她自己的成长兴趣
  try {
    if (persona && typeof persona.listRelationships === 'function') {
      const rels = persona.listRelationships({ includeArchived: false }) || [];
      for (const rel of rels) {
        if (!(rel?.isOwner === true || rel?.isOwner === 1)) continue;
        const prefs = rel?.locked?.preferences || [];
        for (const raw of Array.isArray(prefs) ? prefs : []) {
          const terms = [...new Set([...splitExplicitTerms(raw), ...extractPreferenceMentions(raw).likes])];
          if (!terms.length) continue;
          const baseW = memMul * Math.max(0, Number(p.ownerRelationWeight) || 0);
          if (baseW <= 0) continue;
          const w = baseW / terms.length;
          const group = `owner:relation:${rel?.id ?? rel?.personId ?? rel?.platform ?? ''}:${normText(raw)}`;
          for (const term of terms) {
            evidence.push({ term, type: 'like', weight: w, source: 'owner:relationship', group });
            stats.ownerRelations += 1;
          }
        }
      }
    }
  } catch { /* ignore */ }

  try {
    if (persona && typeof persona.listGrowth === 'function') {
      const traits = persona.listGrowth({ status: 'active', category: 'interest' }) || [];
      for (const tr of traits) {
        const strength = Math.max(0, Math.min(1, Number(tr?.strength ?? 0.5)));
        const raw = `${tr?.label || ''}`.trim();
        const desc = `${tr?.description || ''}`.trim();
        const terms = [...new Set([...splitExplicitTerms(raw), ...extractPreferenceMentions(desc).likes])];
        if (!terms.length) continue;
        const baseW = memMul * Math.max(0, Number(p.selfGrowthWeight) || 0) * (0.3 + 0.7 * strength);
        if (baseW <= 0) continue;
        const w = baseW / terms.length;
        const group = `self:growth:${tr?.trait_key || raw}`;
        for (const term of terms) {
          evidence.push({ term, type: 'like', weight: w, source: 'self:growth', group });
          stats.selfGrowth += 1;
        }
      }
    }
  } catch { /* ignore */ }

  // 4) 原始记忆：只认 owner_self / self 的明确“喜欢/讨厌”自述
  try {
    if (memory && typeof memory.listMemories === 'function') {
      const maxItems = Math.max(1, Math.min(500, Number(p.maxMemoryItems) || 120));
      const queries = ['喜欢', '讨厌', '不喜欢', '爱好', '兴趣', '爱看', '爱听', '爱玩', '爱吃', '迷上'];
      const byId = new Map();
      for (const query of queries) {
        let out;
        try { out = memory.listMemories({ query, status: 'active', limit: 200 }); } catch { out = null; }
        for (const it of Array.isArray(out?.items) ? out.items : []) {
          if (it && it.id && !byId.has(it.id)) byId.set(it.id, it);
        }
      }
      const rows = [...byId.values()]
        .sort((a, b) => Number(b.updatedAt || b.eventAt || b.createdAt || 0) - Number(a.updatedAt || a.eventAt || a.createdAt || 0))
        .slice(0, maxItems);
      for (const it of rows) {
        if (!memoryAllowed(it)) { stats.ignoredMemories += 1; continue; }
        // 旧的定时动态/生成文本不当成稳定喜好，避免自反馈
        if (/^B站动态[:：]|^【[^】]{1,40}】/.test(String(it.title || ''))) { stats.ignoredMemories += 1; continue; }
        // “主人档案·…”是 owner_profile_slots 的镜像 fact：槽位已单独计权，再抽一次会重复计权（还会抽出 “东西 …” 碎片）
        if (/^主人档案[·・.:：]/.test(String(it.title || '').trim())) { stats.ignoredMemories += 1; continue; }
        const attr = String(it.attribution);
        const base = attr === 'owner_self' ? Number(p.ownerMemoryWeight) || 0 : Number(p.selfMemoryWeight) || 0;
        if (base <= 0) continue;
        const content = String(it.content ?? '').trim();
        const titleClean = String(it.title ?? '').trim().replace(/^和主人[:：]\s*/, '');
        const text = content && titleClean && !content.includes(titleClean) && !titleClean.includes(content)
          ? `${content} ${titleClean}` : (content || titleClean);
        const got = extractPreferenceMentions(text);
        const likeTerms = got.likes.slice(0, 6);
        const dislikeTerms = got.dislikes.slice(0, 4);
        const termCount = likeTerms.length + dislikeTerms.length;
        if (!termCount) continue;
        const age = recency(nowMs, it.updatedAt || it.eventAt || it.createdAt, halfLife);
        const imp = Number(it.importance);
        const impFactor = 0.5 + 0.5 * (Number.isFinite(imp) ? Math.max(0, Math.min(1, imp)) : 0.5);
        const w = (memMul * base * age * impFactor) / termCount;
        if (w <= 0) continue;
        const src = attr === 'owner_self' ? 'owner:memory' : 'self:memory';
        const group = `${src}:${it.id}`;
        for (const term of likeTerms) {
          evidence.push({ term, type: 'like', weight: w, source: src, group });
          stats.memories += 1;
        }
        for (const term of dislikeTerms) {
          evidence.push({ term, type: 'dislike', weight: w, source: src, group });
          stats.memories += 1;
        }
      }
    }
  } catch { /* ignore */ }

  return { likes: evidence.filter((e) => e.type === 'like'), dislikes: evidence.filter((e) => e.type === 'dislike'), evidence, stats };
}

/**
 * 合成有效喜好向量：
 *   net(term) = 显式喜欢 + Σ记忆喜欢×权重 − dislikePenalty × (显式讨厌 + Σ记忆讨厌×权重)
 * 净权重 >0 → likes；<0 → dislikes；0 → 忽略。最终权重封顶 5。
 * preferences.weights 可对显式词覆盖权重（0=关闭）；对记忆词也可用同名 key 覆盖/关闭。
 */
export function buildEffectivePreferences({ explicit = {}, memory = null, persona = null, cfg = null, now = () => Date.now(), log = null } = {}) {
  const pref = { ...BILI_DEFAULTS.preferences, ...(explicit || {}) };
  const penalty = Math.max(0, Number(cfg?.scoring?.dislikePenalty ?? BILI_DEFAULTS.scoring.dislikePenalty));
  const weightsMap = parseWeights(pref.weights);
  const likeMap = new Map();
  const dislikeMap = new Map();
  const sourceCounts = { setting: 0, owner: 0, self: 0 };

  for (const raw of Array.isArray(pref.like) ? pref.like : []) {
    const term = cleanTerm(raw);
    if (!term) continue;
    const key = keyOf(term);
    const w = weightsMap.has(key) ? weightsMap.get(key) : 1;
    if (w > 0) { bump(likeMap, term, w, 'setting', `setting:${keyOf(term)}`); sourceCounts.setting += 1; }
  }
  for (const raw of Array.isArray(pref.dislike) ? pref.dislike : []) {
    const term = cleanTerm(raw);
    if (!term) continue;
    bump(dislikeMap, term, 1, 'setting', `setting:${keyOf(term)}`); sourceCounts.setting += 1;
  }
  for (const raw of Array.isArray(pref.keywords) ? pref.keywords : []) {
    const term = cleanTerm(raw);
    if (!term) continue;
    const key = keyOf(term);
    const w = weightsMap.has(key) ? weightsMap.get(key) : 0.75;
    if (w > 0) { bump(likeMap, term, w, 'setting:keyword', `setting:${keyOf(term)}`); sourceCounts.setting += 1; }
  }

  const mem = collectMemoryPreferences({ memory, persona, pref, now });
  for (const e of mem.evidence || []) {
    const key = keyOf(e.term);
    // 记忆词被设置显式覆盖：不再计入记忆权重，由下方 weightsMap 统一覆盖（0=屏蔽）
    if (weightsMap.has(key)) continue;
    if (e.type === 'like') { bump(likeMap, e.term, e.weight, e.source, e.group || e.source); sourceCounts[e.source.startsWith('owner') ? 'owner' : 'self'] += 1; }
    else bump(dislikeMap, e.term, e.weight, e.source, e.group || e.source);
  }

  const keys = new Set([...likeMap.keys(), ...dislikeMap.keys()]);
  const likes = [];
  const dislikes = [];
  for (const key of keys) {
    const l = likeMap.get(key) || { label: '', weight: 0, sources: new Set() };
    const d = dislikeMap.get(key) || { label: '', weight: 0, sources: new Set() };
    let net = l.weight - penalty * d.weight;
    // 显式 weights 覆盖：0=忽略；喜欢/关键词/记忆词→最终正向权重；显式讨厌词→讨厌倍率。
    if (weightsMap.has(key)) {
      const ov = weightsMap.get(key);
      if (ov === 0) continue;
      net = d.sources.has('setting') ? -penalty * ov : ov;
    }
    if (Math.abs(net) < 0.001) continue;
    const label = (net > 0 ? l.label : d.label) || l.label || d.label || key;
    const weight = Math.round(Math.min(5, Math.abs(net)) * 1000) / 1000;
    const groups = [...new Set([...(l.groups || []), ...(d.groups || [])])].sort();
    const item = {
      label, key, weight,
      sources: [...new Set([...l.sources, ...d.sources])].sort(),
      groups,
      group: groups[0] || '',
    };
    if (net > 0) likes.push(item); else dislikes.push({ ...item, negativeFrom: d.weight > 0 ? 'dislike' : 'net' });
  }
  likes.sort((a, b) => b.weight - a.weight || a.label.localeCompare(b.label));
  dislikes.sort((a, b) => b.weight - a.weight || a.label.localeCompare(b.label));
  return {
    version: 1,
    builtAt: Number(typeof now === 'function' ? now() : now) || Date.now(),
    likes, dislikes,
    stats: { ...sourceCounts, memoryEvidence: mem.evidence?.length || 0, memory: mem.stats },
  };
}

/**
 * 关键词轮换代表：按来源组（同一个槽位/同一条记忆/显式设置）去重，每组只出一个权重最高的词。
 * 这样一条喜好被拆成多个词时，不会连续占掉多个轮换位；prompt 里列的仍是完整 likes 向量。
 */
export function rotationRepresentatives(likes = []) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(likes) ? likes : []) {
    if (!item || Number(item.weight) <= 0) continue;
    const group = String(item.group || `label:${item.key || item.label || ''}`);
    if (seen.has(group)) continue;
    seen.add(group);
    out.push(item);
  }
  return out;
}

/** 有效喜好服务：每次 build 时读取最新设置 + 最新记忆/人设，不缓存陈旧偏好。 */
export function createBiliPreferenceService({ cfg = {}, memory = null, persona = null, now = () => Date.now(), log = null } = {}) {
  function resolve() {
    try {
      return buildEffectivePreferences({ explicit: cfg.preferences || {}, memory, persona, cfg, now, log });
    } catch (error) {
      try { log?.(`[bili][preferences] 记忆偏好读取失败，退回显式设置：${error?.message || error}`); } catch {}
      return buildEffectivePreferences({ explicit: cfg.preferences || {}, memory: null, persona: null, cfg, now, log });
    }
  }
  return { resolve };
}

export default buildEffectivePreferences;
