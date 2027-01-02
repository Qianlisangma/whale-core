// 表情语义层：情绪分类 / 编号 / 本地注意力编码 / 语境匹配。
//
//   Copyright (c) 2026 Derpyu520 and qq-bridge / QSH contributors
//   Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
//   associated documentation files (the "Software"), to deal in the Software without restriction,
//   including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense,
//   and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so,
//   subject to the following conditions: The above copyright notice and this permission notice shall be
//   included in all copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED "AS IS",
//   WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
//   MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS
//   OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF
//   CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR
//   OTHER DEALINGS IN THE SOFTWARE.
//
// 安全：本模块只做字符串 / 数字运算，不读文件、不发请求、不执行任何本地操作。

// ── 情绪词表（可在 STICKERS_DEFAULTS.emotions 中整体覆盖）────────────────
export const STICKER_EMOTIONS = [
  { key: 'happy', label: '开心', words: ['开心', '高兴', '好耶', '太好了', '爽', '幸福', '哈哈哈', '嘿嘿', '乐死', '棒', '快乐', '美滋滋'] },
  { key: 'funny', label: '搞笑', words: ['搞笑', '好笑', '绷不住', '笑不活', '乐子', '整活', '离谱', '笑死', '草', '233', '段子'] },
  { key: 'smug', label: '得意', words: ['得意', '嚣张', '小样', '拿捏', '稳了', '哼哼', '骄傲', '炫耀', '看我', '轻轻松松'] },
  { key: 'tease', label: '嘲讽', words: ['嘲讽', '嘲笑', '杂鱼', '就这', '菜鸡', '欠揍', '阴阳', '讽刺', '拉胯', '弱哎', '不行啊', '笑你'] },
  { key: 'tsundere', label: '傲娇', words: ['傲娇', '才不是', '才没有', '谁要', '口是心非', '别扭', '哼'] },
  { key: 'shy', label: '害羞', words: ['害羞', '脸红', '不好意思', '羞耻', '捂脸', '别看', '害羞了'] },
  { key: 'cute', label: '卖萌', words: ['可爱', '萌', '软乎乎', '贴贴', '抱抱', '亲亲', '撒娇', '嘤嘤', '乖', '摸摸'] },
  { key: 'wronged', label: '委屈', words: ['委屈', '冤枉', '背锅', '不是我', '欺负', '可怜', '呜呜', '凭什么', '委屈巴巴', '想哭', '被骂', '挨骂', '别嘲笑', '再嘲笑', '别去嘲笑', '不要嘲笑', '被嘲笑', '别笑我', '笑话我', '求求你们', '求求', '别骂了'] },
  { key: 'sad', label: '难过', words: ['难过', '伤心', 'emo', '破防', '哭了', '失落', '难受', '崩溃', '心碎', '没意思', '沮丧'] },
  { key: 'angry', label: '生气', words: ['生气', '气死', '愤怒', '恼火', '火大', '想打人', '过分', '可恶', '烦死'] },
  { key: 'speechless', label: '无语', words: ['无语', '沉默', '问号', '服了', '醉了', '汗', '逆天', '说不出来', '离谱', '呃'] },
  { key: 'tired', label: '摆烂', words: ['摆烂', '躺平', '累了', '累死', '不想动', '上班', '干饭', '吃饭', '划水', '摸鱼', '顶锅', '加班', '打工'] },
  { key: 'comfort', label: '安慰', words: ['安慰', '抱抱', '摸摸头', '别难过', '没事的', '心疼', '拍拍', '不哭', '有我在'] },
  { key: 'agree', label: '赞同', words: ['赞同', '同意', '对对对', '确实', '就是啊', '就是这样', '同上', '附议', '加一', '支持', 'me too', '我也是'] },
  { key: 'surprise', label: '惊讶', words: ['惊讶', '震惊', '卧槽', '真的假的', '不会吧', '什么鬼', '惊了', '吓', '啊这', '居然'] },
  { key: 'bye', label: '告别', words: ['再见', '拜拜', '晚安', '走了', '下线', '睡了', '告辞', '溜了', '下次聊'] },
  { key: 'hungry', label: '馋饿', words: ['饿', '馋', '想吃', '饭饭', '宵夜', '奶茶', '干饭', '外卖', '好吃'] },
  { key: 'scared', label: '害怕', words: ['害怕', '怕了', '恐怖', '吓人', '瑟瑟发抖', '不敢', '慌'] },
  { key: 'neutral', label: '平淡', words: [] },
];

export const EMOTION_KEYS = STICKER_EMOTIONS.map((e) => e.key);
export const EMOTION_LABELS = STICKER_EMOTIONS.map((e) => e.label);

// 情绪相邻关系（对称，写一边即可）：只影响“相近情绪给部分分”，不影响精确匹配。
export const EMOTION_NEIGHBORS = {
  happy: ['cute', 'agree', 'funny'],
  funny: ['tease', 'happy', 'speechless'],
  smug: ['tease', 'happy'],
  tease: ['smug', 'funny', 'angry'],
  tsundere: ['tease', 'shy'],
  shy: ['cute', 'tsundere'],
  cute: ['shy', 'happy', 'comfort'],
  wronged: ['sad', 'comfort', 'cute'],
  sad: ['wronged', 'comfort'],
  angry: ['tease', 'speechless'],
  speechless: ['tired', 'funny', 'angry'],
  tired: ['speechless', 'hungry'],
  comfort: ['cute', 'wronged', 'sad'],
  agree: ['happy', 'cute'],
  surprise: ['speechless', 'funny'],
  bye: ['happy', 'cute'],
  hungry: ['tired', 'cute'],
  scared: ['surprise', 'wronged'],
  neutral: [],
};

// ── 回复语气映射（v2）：用户说的情绪 ≠ 小汐该表达的情绪 ────────────────────
// incoming 模式下先用这张表把「用户情绪」翻译成「小汐回复时更合适的情绪」，
// 再拿这些目标情绪去给表情打分；reply 模式直接用回复文本自己的情绪。
export const REPLY_TONE_MAP = {
  happy: ['happy', 'cute'],
  funny: ['funny', 'tease'],
  smug: ['tease', 'smug'],
  tease: ['tease', 'tsundere'],
  tsundere: ['cute', 'tsundere'],
  shy: ['cute', 'shy'],
  cute: ['cute', 'shy'],
  wronged: ['comfort', 'cute'],
  sad: ['comfort', 'cute'],
  angry: ['wronged', 'comfort'],
  // 动作/状态类词（吃饭、上班、睡觉、无语…）容易把「用户在做什么」误当成情绪；
  // incoming 模式下这些不做语气映射，交给 bge 语义分自己找画面。
  speechless: [],
  tired: [],
  comfort: ['comfort', 'cute'],
  agree: ['agree', 'happy'],
  surprise: ['surprise', 'funny'],
  bye: [],
  hungry: ['hungry', 'cute'],
  scared: [],
  neutral: [],
};

// 直配停用词：这些泛词即使出现在关键词/标签里，也不作为「字面直配」命中依据。
export const DEFAULT_DIRECT_STOPWORDS = [
  '用户', '表情', '表情包', '贴纸', '开心', '可爱', '鲸娘', '鲸鱼', '鲸鱼娘', '小鲸鱼', '大肥鱼',
  'deepseek', '女仆', '图片', '画面', '时候', '可以', '没有', '这个', '那个', '什么', '怎么',
  '一个', '用来', '适合', '用于', '自己', '现在', '今天', '有点', '可爱捏', '卖萌',
];

/**
 * 把用户消息的情绪映射成「小汐回复时该用的语气」。
 * @returns {{userEmotions: Array<{key:string,label:string,weight:number,words:string[]}>, toneHits: Array<{key:string,label:string,weight:number}>, toneKeys: string[], toneLabels: string[]}}
 */
export function inferReplyTone(text, emotions = STICKER_EMOTIONS) {
  const list = Array.isArray(emotions) && emotions.length ? emotions : STICKER_EMOTIONS;
  const userHits = detectEmotions(text, list);
  const toneHits = [];
  const seen = new Set();
  for (let i = 0; i < Math.min(3, userHits.length); i += 1) {
    const h = userHits[i];
    const mapped = REPLY_TONE_MAP[h.key] || [];
    for (let j = 0; j < mapped.length; j += 1) {
      const key = mapped[j];
      if (!key || seen.has(key)) continue;
      seen.add(key);
      toneHits.push({ key, label: emotionLabel(key, list), weight: Math.max(0.35, Number(h.weight || 0) * (i === 0 ? 1 : 0.75) * (j === 0 ? 1 : 0.8)) });
    }
  }
  return {
    userEmotions: userHits.map((h) => ({ key: h.key, label: h.label, weight: Math.round(Number(h.weight || 0) * 1000) / 1000, words: h.words || [] })),
    toneHits,
    toneKeys: toneHits.map((h) => h.key),
    toneLabels: toneHits.map((h) => h.label),
  };
}

// 严肃/难过语境：这类话题不催表情、不硬塞。
const SERIOUS_RE = /(难过|伤心|想哭|哭了|哭死|崩了|崩溃|抑郁|焦虑|害怕|好怕|生病|病了|发烧|住院|医院|手术|去世|死了|葬礼|自杀|不想活|分手|失恋|吵架|冷战|委屈|被骂|挨骂|失业|被裁|开除|挂科|考砸|失败|绝望|痛苦|严重|紧急|报警|求助|遗书|重病|确诊|化疗|车祸|正事|严肃|节哀| RIP)/i;
export function isSeriousText(text) {
  return SERIOUS_RE.test(String(text ?? ''));
}

// ── 文本清洗 ──────────────────────────────────────────────────────────────
/** 按码点截断，不切开代理对（避免把 emoji 截成孤立高代理）。 */
export function clipChars(value, max = 200) {
  const limit = Math.max(1, Number(max) || 200);
  const chars = Array.from(String(value ?? ''));
  return chars.length <= limit ? chars.join('') : `${chars.slice(0, Math.max(0, limit - 1)).join('')}…`;
}

/** 单行化表情库里的自由文本：去掉换行/控制符/零宽字符，避免提示词段落注入。 */
export function sanitizeStickerText(value, max = 200) {
  const limit = Math.max(1, Number(max) || 200);
  const cleaned = String(value ?? '')
    .replace(/[\s\u00a0\u3000]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\ufeff]/g, '')
    .trim();
  return clipChars(cleaned, limit);
}

// ── 情绪工具 ──────────────────────────────────────────────────────────────
export function normalizeEmotionKey(key, emotions = STICKER_EMOTIONS) {
  const list = Array.isArray(emotions) && emotions.length ? emotions : STICKER_EMOTIONS;
  const raw = String(key ?? '').trim();
  if (!raw) return '';
  const low = raw.toLowerCase();
  const byKey = list.find((e) => String(e?.key || '').toLowerCase() === low);
  if (byKey) return String(byKey.key);
  const byLabel = list.find((e) => String(e?.label || '') === raw);
  return byLabel ? String(byLabel.key) : '';
}

export function isStickerEmotion(key, emotions = STICKER_EMOTIONS) {
  return Boolean(normalizeEmotionKey(key, emotions));
}

export function emotionLabel(key, emotions = STICKER_EMOTIONS) {
  const list = Array.isArray(emotions) && emotions.length ? emotions : STICKER_EMOTIONS;
  const k = normalizeEmotionKey(key, list);
  return list.find((e) => String(e.key) === k)?.label ?? '平淡';
}

/** 解析「编号」引用：#05 / 5 / 5号 / 05 都算 5。只认 1~4 位纯数字。 */
export function parseStickerNumber(ref) {
  const match = String(ref ?? '').trim().match(/^#?\s*0*(\d{1,4})\s*(?:号)?$/);
  if (!match) return 0;
  const n = Number(match[1]);
  return Number.isSafeInteger(n) && n > 0 && n <= 9999 ? n : 0;
}

function neighborsOf(key, emotions = STICKER_EMOTIONS, neighbors = EMOTION_NEIGHBORS) {
  const k = normalizeEmotionKey(key, emotions);
  if (!k) return [];
  const map = neighbors && typeof neighbors === 'object' ? neighbors : EMOTION_NEIGHBORS;
  const out = new Set(Array.isArray(map[k]) ? map[k] : []);
  for (const [from, list] of Object.entries(map)) {
    if (Array.isArray(list) && list.includes(k)) out.add(from);
  }
  out.delete(k);
  return [...out];
}

/**
 * 从一段聊天/备注文本里识别情绪，按强度降序。
 * 只用「词出现」判定：短词权重低，长词权重高；重复出现最多按 2 次计。
 */
export function detectEmotions(text, emotions = STICKER_EMOTIONS) {
  const src = String(text ?? '');
  if (!src.trim()) return [];
  const list = Array.isArray(emotions) && emotions.length ? emotions : STICKER_EMOTIONS;
  const hits = [];
  for (const emotion of list) {
    const words = Array.isArray(emotion?.words) ? emotion.words : [];
    if (!words.length) continue;
    let score = 0;
    const matched = [];
    for (const word of words) {
      if (!word) continue;
      const count = src.split(word).length - 1;
      if (count <= 0) continue;
      score += Math.min(2, count) * (word.length >= 3 ? 1.6 : word.length === 2 ? 1 : 0.5);
      matched.push(word);
    }
    if (score > 0) hits.push({ key: String(emotion.key), label: String(emotion.label || emotion.key), score, words: matched });
  }
  hits.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
  const max = hits[0]?.score || 1;
  return hits.map((h) => ({ ...h, weight: h.score / max }));
}

// ── 分词与本地注意力编码器 ────────────────────────────────────────────────
const CJK_CLASS = '[\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff]';
const TOKEN_RE = new RegExp(`[a-z0-9]+|${CJK_CLASS}+`, 'g');
const CJK_RE = new RegExp(CJK_CLASS);

/**
 * 中英混合分词：中文按「单字 + 相邻双字」出 token，英文/数字按词。
 * 双字是主力（委屈/摸头/干饭都是双字词），单字兜住「饿」「累」这类短词。
 */
export function tokenize(text) {
  const src = String(text ?? '').toLowerCase();
  const out = [];
  for (const match of src.matchAll(TOKEN_RE)) {
    const seg = match[0];
    if (!CJK_RE.test(seg[0])) { out.push(seg); continue; }
    const chars = [...seg];
    for (let i = 0; i < chars.length; i += 1) {
      out.push(chars[i]);
      if (i + 1 < chars.length) out.push(chars[i] + chars[i + 1]);
    }
  }
  return out;
}

const DIM = 128;
const MAX_TOKENS = 64;
const ENCODER_SEED = 0x9e3779b9;
const ATTENTION_TEMPERATURE = 0.12;
const ATTENTION_MIX = 0.45;

export function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let encoderWeights = null;
function weights() {
  if (encoderWeights) return encoderWeights;
  const rand = mulberry32(ENCODER_SEED);
  const gauss = () => (rand() * 2 - 1) * 0.12;
  const R = new Float32Array(DIM * DIM);
  for (let i = 0; i < R.length; i += 1) R[i] = gauss();
  encoderWeights = { R };
  return encoderWeights;
}

function softmaxInPlace(arr, offset, len) {
  let max = -Infinity;
  for (let j = 0; j < len; j += 1) if (arr[offset + j] > max) max = arr[offset + j];
  let sum = 0;
  for (let j = 0; j < len; j += 1) {
    const v = Math.exp(arr[offset + j] - max);
    arr[offset + j] = v;
    sum += v;
  }
  const inv = sum > 0 ? 1 / sum : 0;
  for (let j = 0; j < len; j += 1) arr[offset + j] *= inv;
}

function l2(vec) {
  let norm = 0;
  for (let d = 0; d < DIM; d += 1) norm += vec[d] * vec[d];
  norm = Math.sqrt(norm);
  if (norm > 0) for (let d = 0; d < DIM; d += 1) vec[d] /= norm;
  return vec;
}

/** 把文本编码成 DIM 维单位向量（余弦相似度用）；空文本返回全零向量。 */
export function encodeText(text) {
  const tokens = tokenize(text).slice(0, MAX_TOKENS);
  const n = tokens.length;
  const out = new Float32Array(DIM);
  if (!n) return out;
  const { R } = weights();
  const X = new Float32Array(n * DIM);
  for (let i = 0; i < n; i += 1) {
    const hash = fnv1a(tokens[i]);
    const col = (hash >>> 1) % DIM;
    const sign = (hash & 1) ? 1 : -1;
    const base = i * DIM;
    let norm = 0;
    for (let d = 0; d < DIM; d += 1) {
      const v = R[d * DIM + col] * sign;
      X[base + d] = v;
      norm += v * v;
    }
    norm = Math.sqrt(norm) || 1;
    for (let d = 0; d < DIM; d += 1) X[base + d] /= norm;
  }
  const Y = new Float32Array(n * DIM);
  const scores = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    const base = i * DIM;
    for (let j = 0; j < n; j += 1) {
      const jb = j * DIM;
      let sim = 0;
      for (let k = 0; k < DIM; k += 1) sim += X[base + k] * X[jb + k];
      scores[j] = sim / ATTENTION_TEMPERATURE;
    }
    softmaxInPlace(scores, 0, n);
    for (let j = 0; j < n; j += 1) {
      const weight = scores[j] * ATTENTION_MIX;
      if (!weight) continue;
      const jb = j * DIM;
      for (let k = 0; k < DIM; k += 1) Y[base + k] += weight * X[jb + k];
    }
    for (let k = 0; k < DIM; k += 1) Y[base + k] += X[base + k];
  }
  for (let i = 0; i < n; i += 1) {
    const base = i * DIM;
    for (let k = 0; k < DIM; k += 1) out[k] += Y[base + k];
  }
  const invN = 1 / n;
  for (let k = 0; k < DIM; k += 1) out[k] *= invN;
  return l2(out);
}

export function dot(a, b) {
  let sum = 0;
  for (let i = 0; i < DIM; i += 1) sum += a[i] * b[i];
  return sum;
}

export function cosine(a, b) {
  return dot(a, b);
}

// 表情向量的进程内缓存（按语义文本签名缓存，不落盘）。
const VECTOR_CACHE_MAX = 400;
const vectorCache = new Map();

/** 拼出用于向量化的表情文本：把情绪标签也拼进去，这样「说法的情绪词」能对上。 */
export function stickerSearchText(entry, opts = {}) {
  if (!entry) return '';
  const emotions = opts.emotions || STICKER_EMOTIONS;
  const label = emotionLabel(entry.emotion, emotions);
  const altLabels = (Array.isArray(entry.emotionAlt) ? entry.emotionAlt : []).map((k) => emotionLabel(k, emotions));
  return [
    entry.content,
    entry.desc,
    entry.description,
    entry.localNote,
    entry.usage,
    label,
    ...altLabels,
    ...(Array.isArray(entry.keywords) ? entry.keywords : []),
    ...(Array.isArray(entry.tags) ? entry.tags : []),
  ].filter(Boolean).join(' ');
}

export function stickerVector(entry, opts = {}) {
  const key = String(entry?.id ?? entry?.resId ?? entry?.no ?? '');
  const text = stickerSearchText(entry, opts);
  const cacheKey = `${key}#${fnv1a(text)}`;
  const cached = vectorCache.get(cacheKey);
  if (cached) return cached;
  const vec = encodeText(text);
  if (vectorCache.size >= VECTOR_CACHE_MAX) {
    const first = vectorCache.keys().next().value;
    vectorCache.delete(first);
  }
  vectorCache.set(cacheKey, vec);
  return vec;
}

export function clearStickerVectorCache() {
  vectorCache.clear();
}

// ── 自动标注 ──────────────────────────────────────────────────────────────
/**
 * 推断一条表情的语义字段（情绪 / 副情绪 / 内容 / 关键词）。
 * 只在字段缺失时用；显式给过的值优先。关键词不做自动抽取（无词典时噪声大）。
 */
export function inferStickerMeta(entry, fallback = {}, opts = {}) {
  const emotions = opts.emotions || STICKER_EMOTIONS;
  const defaultEmotion = normalizeEmotionKey(opts.defaultEmotion || 'neutral', emotions)
    || String(emotions[0]?.key || 'neutral');
  const text = [
    entry?.content, entry?.desc, entry?.description, entry?.localNote, entry?.usage,
    ...(Array.isArray(entry?.tags) ? entry.tags : []),
    ...(Array.isArray(entry?.keywords) ? entry.keywords : []),
  ].filter(Boolean).join(' ');
  const hits = detectEmotions(text, emotions);
  const explicitEmotion = normalizeEmotionKey(entry?.emotion ?? fallback.emotion, emotions);
  const emotion = explicitEmotion || hits[0]?.key || defaultEmotion;
  const explicitAlt = (Array.isArray(entry?.emotionAlt) ? entry.emotionAlt : (Array.isArray(fallback.emotionAlt) ? fallback.emotionAlt : []))
    .map((k) => normalizeEmotionKey(k, emotions)).filter(Boolean);
  const emotionAlt = (explicitAlt.length ? explicitAlt : hits.map((h) => h.key))
    .filter((k, i, arr) => k && k !== emotion && arr.indexOf(k) === i)
    .slice(0, 2);
  const content = String(entry?.content || fallback.content || entry?.desc || entry?.description || entry?.localNote || '').trim();
  const keywords = Array.isArray(entry?.keywords) && entry.keywords.length
    ? entry.keywords
    : (Array.isArray(fallback.keywords) ? fallback.keywords : []);
  return { emotion, emotionAlt, content, keywords };
}

/**
 * 给整个表情库补编号和语义字段。
 * - 已有编号保留（编号是身份）；重复编号就地修正；
 * - 没有编号的按 createdAt 顺序补「现有最大号 + 1」，不复用空号。
 */
export function ensureStickerIndex(entries, opts = {}) {
  const emotions = opts.emotions || STICKER_EMOTIONS;
  const autoSemantics = opts.autoSemantics !== false;
  const maxNo = Math.max(1, Number(opts.maxNo) || 9999);
  const defaultEmotion = normalizeEmotionKey(opts.defaultEmotion || 'neutral', emotions)
    || String(emotions[0]?.key || 'neutral');
  const list = Array.isArray(entries) ? entries.filter(Boolean) : [];
  let changed = false;
  const used = new Set();
  const ordered = [...list].sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  const noById = new Map();
  for (const entry of ordered) {
    const raw = Math.trunc(Number(entry.no) || 0);
    if (Number.isInteger(raw) && raw > 0 && raw <= maxNo && !used.has(raw)) {
      used.add(raw);
      noById.set(entry.id, raw);
      if (entry.no !== raw) changed = true;
    }
  }
  let nextNo = used.size ? Math.max(...used) + 1 : 1;
  for (const entry of ordered) {
    if (noById.has(entry.id)) continue;
    if (nextNo > maxNo) {
      let free = 1;
      while (free <= maxNo && used.has(free)) free += 1;
      if (free > maxNo) break;
      nextNo = free;
    }
    used.add(nextNo);
    noById.set(entry.id, nextNo);
    nextNo += 1;
    changed = true;
  }
  for (const entry of list) {
    const wanted = noById.get(entry.id) ?? 0;
    if (entry.no !== wanted) { entry.no = wanted; changed = true; }
    if (!autoSemantics) continue;
    const meta = inferStickerMeta(entry, {}, { emotions, defaultEmotion });
    if (entry.emotion !== meta.emotion) { entry.emotion = meta.emotion; changed = true; }
    const alt = meta.emotionAlt.join(',');
    if ((entry.emotionAlt || []).map((k) => normalizeEmotionKey(k, emotions)).join(',') !== alt) { entry.emotionAlt = meta.emotionAlt; changed = true; }
    if (entry.content !== meta.content) { entry.content = meta.content; changed = true; }
    if ((entry.keywords || []).join(',') !== meta.keywords.join(',')) { entry.keywords = meta.keywords; changed = true; }
  }
  return { entries: list, changed };
}

// ── 语境匹配 ──────────────────────────────────────────────────────────────
const W_EMOTION = 0.46;
const W_CONTENT = 0.38;
const W_KEYWORD = 0.16;
const DEFAULT_MIN_SCORE = 0.34;
const DEFAULT_TOP_K = 3;

function clamp01(v) {
  return Math.max(0, Math.min(1, v));
}

export function emotionSimilarity(entry, hits, opts = {}) {
  if (!hits.length) return 0;
  const emotions = opts.emotions || STICKER_EMOTIONS;
  const neighborsMap = opts.emotionNeighbors || EMOTION_NEIGHBORS;
  const target = normalizeEmotionKey(entry?.emotion, emotions);
  const alts = (Array.isArray(entry?.emotionAlt) ? entry.emotionAlt : []).map((k) => normalizeEmotionKey(k, emotions));
  const targetNeighbors = neighborsOf(target, emotions, neighborsMap);
  let best = 0;
  for (const hit of hits) {
    let score = 0;
    if (hit.key === target) score = 1;
    else if (alts.includes(hit.key)) score = 0.82;
    else if (targetNeighbors.includes(hit.key)) score = 0.6;
    else if ((neighborsMap[hit.key] || []).includes(target)) score = 0.6;
    best = Math.max(best, score * hit.weight);
  }
  return best;
}

export function keywordSimilarity(entry, lowered) {
  const words = [...(entry?.keywords || []), ...(entry?.tags || [])].filter((w) => w && String(w).length >= 2);
  if (!words.length || !lowered) return 0;
  let hit = 0;
  const counted = new Set();
  for (const word of words) {
    const w = String(word).toLowerCase();
    if (counted.has(w)) continue;
    if (lowered.includes(w)) { hit += 1; counted.add(w); }
  }
  return clamp01(hit / Math.min(2, words.length || 1));
}

/**
 * 按「当前聊天语境」给表情库打分排序。
 * @param entries 表情条目数组
 * @param context 最近几条消息拼成的文本
 * @param opts {{topK?:number,minScore?:number,now?:number,exclude?:string[],emotions?:object[],emotionNeighbors?:object,maxTopK?:number}}
 */
export function rankStickers(entries, context, opts = {}) {
  const text = String(context ?? '').replace(/\s+/g, ' ').trim().slice(0, 800);
  if (!text) return [];
  const list = Array.isArray(entries) ? entries.filter(Boolean) : [];
  if (!list.length) return [];
  const maxTopK = Math.max(1, Number(opts.maxTopK) || 10);
  const topK = Math.max(1, Math.min(maxTopK, Number(opts.topK) || DEFAULT_TOP_K));
  const minScore = Number.isFinite(Number(opts.minScore)) ? Number(opts.minScore) : DEFAULT_MIN_SCORE;
  const now = Number(opts.now) || Date.now();
  const exclude = new Set(opts.exclude || []);
  const emotions = opts.emotions || STICKER_EMOTIONS;
  const hits = detectEmotions(text, emotions);
  const queryVec = encodeText(`${text} ${hits.map((h) => h.label).join(' ')}`);
  const lowered = text.toLowerCase();
  const ranked = [];
  for (const entry of list) {
    if (exclude.has(entry.id)) continue;
    const vec = stickerVector(entry, { emotions });
    const contentScore = clamp01((dot(queryVec, vec) - 0.02) / 0.5);
    const emoScore = emotionSimilarity(entry, hits, opts);
    const kwScore = keywordSimilarity(entry, lowered);
    let score = W_EMOTION * emoScore + W_CONTENT * contentScore + W_KEYWORD * kwScore;
    score += Math.min(0.03, (Number(entry.useCount ?? entry.usageCount) || 0) * 0.01);
    const sinceUsed = now - (Number(entry.lastUsedAt) || 0);
    if (sinceUsed >= 0 && sinceUsed < 15 * 60 * 1000) score -= 0.08;
    else if (sinceUsed >= 0 && sinceUsed < 60 * 60 * 1000) score -= 0.03;
    score = clamp01(score);
    if (score < minScore) continue;
    const parts = [];
    if (emoScore >= 0.5) parts.push(`情绪命中「${emotionLabel(entry.emotion, emotions)}」`);
    if (contentScore >= 0.3) parts.push('内容相近');
    if (kwScore >= 0.5) parts.push('关键词命中');
    ranked.push({
      no: Number(entry.no) || 0,
      id: entry.id,
      emotion: entry.emotion,
      emotionLabel: emotionLabel(entry.emotion, emotions),
      content: entry.content || entry.desc || entry.description || '',
      desc: entry.desc || entry.description || '',
      score: Math.round(score * 1000) / 1000,
      emotionScore: Math.round(emoScore * 1000) / 1000,
      contentScore: Math.round(contentScore * 1000) / 1000,
      keywordScore: Math.round(kwScore * 1000) / 1000,
      reason: parts.join('·') || '综合相近',
    });
  }
  ranked.sort((a, b) => b.score - a.score || (a.no || 999) - (b.no || 999));
  return ranked.slice(0, topK);
}

/**
 * 生成注入提示词的「当前语境匹配」段落；没有匹配时返回空串。
 * v2：只有候选带 strong===true（语义分≥阈值或 contentScore≥0.5）时才写「很贴合」；
 * 直配命中永远不算强匹配。弱候选的提示语改成「轻闲聊默认配一张」。
 * opts: { max?, strongScore?(旧兼容), moods?, policy?, serious?, toneLabels? }
 */
export function buildStickerMatchHint(ranked, opts = {}) {
  const list = Array.isArray(ranked) ? ranked.filter(Boolean) : [];
  if (!list.length) return '';
  const max = Math.max(1, Math.min(5, Number(opts.max) || 2));
  const policy = String(opts.policy || 'encourage');
  const serious = opts.serious === true;
  const toneLabels = Array.isArray(opts.toneLabels) ? opts.toneLabels.filter(Boolean) : [];
  const mood = toneLabels.length
    ? `当前回复语气：${toneLabels.slice(0, 3).join(' / ')}。`
    : (Array.isArray(opts.moods) && opts.moods.length ? `当前语境情绪：${opts.moods.slice(0, 3).join(' / ')}。` : '');
  const top = list[0];
  const topRef = `#${String(top.no).padStart(2, '0')}`;
  const strongScore = Number.isFinite(Number(opts.strongScore)) ? Number(opts.strongScore) : 0.55;
  const strong = top.strong === true || (top.strong === undefined && Number(top.score) >= strongScore);
  const semText = Number.isFinite(Number(top.semanticScore))
    ? `语义 ${Number(top.semanticScore).toFixed(2)}`
    : `分数 ${Number(top.score).toFixed(2)}`;
  const lines = list.slice(0, max).map((item) => {
    const label = `#${String(item.no).padStart(2, '0')}`;
    return `- ${label} ${item.emotionLabel}｜${item.content || item.desc || '无描述'}`;
  });
  let tail;
  if (serious) {
    tail = '（对方现在是严肃/难过状态：先认真回应，别硬塞表情；想发也只发真正贴切的。）';
  } else if (policy === 'off') {
    tail = '';
  } else if (strong) {
    tail = `（${topRef} 和当前语境很贴合（${semText}）：优先直接发它。文字和表情可以分两条发；除非严肃/敏感、对方真的在生气或难过。）`;
  } else if (policy === 'optional') {
    tail = '（弱匹配：有贴切的可以发，没有就只回文字。）';
  } else {
    tail = '（没有很强的匹配：轻闲聊默认配一张，先试推荐第一张顺眼的，画面贴得上就发；确实不贴切才只回文字。）';
  }
  return [
    `【表情匹配】${mood}本地语义索引最贴合：`,
    ...lines,
    ...(tail ? [tail] : []),
  ].join('\n');
}

/** 把 URL 归一化为 host+path（忽略协议、查询参数、尾斜杠），无法解析返回空串。 */
export function stickerUrlKey(value) {
  const raw = String(value || '').trim();
  if (!/^https?:\/\//i.test(raw) && !/^[^\s/]+\/[^\s]*$/.test(raw)) return '';
  try {
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '';
    return `${url.host.toLowerCase()}${url.pathname.replace(/\/+$/, '')}`;
  } catch { return ''; }
}
