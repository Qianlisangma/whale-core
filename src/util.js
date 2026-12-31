// 通用工具：ID、哈希、JSON、中文分词、日期、深合并。
import crypto from 'node:crypto';

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function deepClone(value) {
  if (value === undefined) return undefined;
  try { return structuredClone(value); } catch { return JSON.parse(JSON.stringify(value)); }
}

/** 递归合并：base 提供默认值，override 覆盖；数组与原始值整体替换。 */
export function deepMerge(base, override) {
  if (!isPlainObject(base)) return deepClone(override === undefined ? base : override);
  const out = {};
  for (const [k, v] of Object.entries(base)) out[k] = deepClone(v);
  if (!isPlainObject(override)) return out;
  for (const [k, v] of Object.entries(override)) {
    if (v === undefined) continue;
    if (isPlainObject(v) && isPlainObject(out[k])) out[k] = deepMerge(out[k], v);
    else out[k] = deepClone(v);
  }
  return out;
}

export function newId(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
}

export function hashText(text, len = 32) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').slice(0, len);
}

export function clamp(value, min = 0, max = 1) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

export function safeJsonParse(text, fallback) {
  if (text === null || text === undefined || text === '') return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

export function toJson(value, fallback = null) {
  try { return JSON.stringify(value ?? fallback); } catch { return JSON.stringify(fallback); }
}

export function truncateText(text, maxChars) {
  const s = String(text ?? '');
  if (maxChars <= 0 || s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(0, maxChars - 1))}…`;
}

export function charLen(text) {
  return String(text ?? '').length;
}

/** 稳定字符串时间：YYYY-MM-DD（按指定时区）。 */
export function dayString(ms = Date.now(), timeZone = 'Asia/Shanghai') {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

/** 人话日期时间：YYYY-MM-DD HH:mm（按指定时区）。 */
export function formatDateTime(ms, timeZone = 'Asia/Shanghai') {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    }).formatToParts(new Date(ms));
    const get = (t) => parts.find((p) => p.type === t)?.value ?? '';
    return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
  } catch {
    return new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
  }
}

export function daysBetween(a, b) {
  return (Number(b) - Number(a)) / 86400000;
}

// ── 中文分词（Intl.Segmenter，零外部依赖）────────────────────────────────────
const SEGMENTER = new Intl.Segmenter('zh', { granularity: 'word' });

// 仅用于查询时过滤的轻量停用词；索引时保留全部词元，避免漏召回。
export const QUERY_STOPWORDS = new Set([
  '的', '了', '呢', '吧', '啊', '呀', '吗', '嘛', '哦', '哈', '啦', '哇', '嗯', '呃', '唉', '诶',
  '这', '那', '这个', '那个', '这些', '那些', '什么', '怎么', '怎样', '如何', '为什么', '哪', '哪个', '哪些',
  '我', '你', '他', '她', '它', '我们', '你们', '他们', '她们', '它们', '自己', '大家',
  '是', '在', '有', '和', '与', '及', '或', '就', '都', '也', '还', '又', '很', '太', '更', '最', '不', '没', '没有',
  '一个', '一些', '一下', '一点', '一直', '然后', '但是', '不过', '因为', '所以', '如果', '虽然', '而且', '还是', '就是',
  '说', '说个', '问', '请问', '帮我', '告诉我', '记得', '知道', '可以', '能', '要', '会',
  'to', 'the', 'a', 'an', 'of', 'and', 'or', 'is', 'are', 'was', 'were', 'be', 'been', 'in', 'on', 'at', 'for', 'with',
]);

/** 分词：返回 [{term, index}] 或字符串数组；keepStopwords=true 用于索引。 */
export function tokenize(text, { removeStopwords = false } = {}) {
  const s = String(text ?? '').toLowerCase().normalize('NFKC');
  const out = [];
  const seen = new Set();
  for (const seg of SEGMENTER.segment(s)) {
    const raw = seg.segment;
    const term = raw.trim();
    if (!term) continue;
    if (!/[\p{L}\p{N}]/u.test(term)) continue;
    if (removeStopwords && QUERY_STOPWORDS.has(term)) continue;
    if (seen.has(term)) continue;
    seen.add(term);
    out.push(term);
  }
  return out;
}

export function tokenizeForQuery(text) {
  const all = tokenize(text, { removeStopwords: true });
  return all.length ? all : tokenize(text, { removeStopwords: false });
}

/** 构造 FTS5 查询串（每个词双引号包裹，OR 连接）。 */
export function ftsQueryFromTokens(tokens) {
  const safe = (tokens || []).map((t) => `"${String(t).replace(/"/g, '""')}"`).filter(Boolean);
  return safe.length ? safe.join(' OR ') : '';
}

/** 归一化别名：小写、全角转半角、去空白与常见标点。 */
export function normalizeAlias(text) {
  return String(text ?? '').toLowerCase().normalize('NFKC').replace(/[\s\p{P}\p{S}]+/gu, '');
}

/** 取 JSON 列中的数组/对象并容错。 */
export function parseJsonField(row, column, fallback) {
  return safeJsonParse(row?.[column], fallback);
}

/** 把 snake_case 数据库行补齐常用别名（保留原字段）。 */
export function addCamelAliases(row, aliases) {
  if (!row) return row;
  const out = { ...row };
  for (const [snake, camel] of Object.entries(aliases)) {
    if (snake in row && !(camel in out)) out[camel] = row[snake];
  }
  return out;
}
