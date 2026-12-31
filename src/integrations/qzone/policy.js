// 出处：移植自 dsh-qzone-agent 的 src/policy.js（MIT License；原版权归 dsh-qzone-agent contributors 所有）。
// 纯策略函数：名单、候选排序、新鲜度、评论展平、文本校验。全部无副作用，便于单测。

export function normalizeUin(v) {
  return String(v ?? '').trim();
}

/** 名单机制：deny 永远优先；allowlist 只放行 allow；all 放行除 deny 外所有人；none 谁都不放行。 */
export function authorAllowed(uin, authors = {}, defaultMode = 'allowlist') {
  const u = normalizeUin(uin);
  const deny = (Array.isArray(authors?.deny) ? authors.deny : []).map(normalizeUin);
  if (deny.includes(u)) return false;
  const mode = String(authors?.mode || defaultMode).toLowerCase();
  if (mode === 'none') return false;
  if (mode === 'all') return true;
  if (mode === 'allowlist') {
    const allow = (Array.isArray(authors?.allow) ? authors.allow : []).map(normalizeUin);
    return allow.includes(u);
  }
  return false;
}

/** 只有 appid=311 的「说说」才算，广告/相册/其他动态排除。 */
export function isShuoshuoFeed(feed) {
  if (!feed || typeof feed !== 'object') return false;
  if (Number(feed.appid) !== 311) return false;
  if (typeof feed.tid !== 'string' || !feed.tid.trim()) return false;
  if (!normalizeUin(feed.uin) || normalizeUin(feed.uin) === '0') return false;
  if (!String(feed.content ?? '').trim()) return false;
  return true;
}

export function normalizeNth(order) {
  const raw = order?.nth ?? order?.nthIndex ?? order?.index ?? 1;
  const arr = Array.isArray(raw) ? raw : [raw];
  return [...new Set(arr.map(Number).filter((n) => Number.isInteger(n) && n >= 1))].sort((a, b) => a - b);
}

/**
 * 对 get_qzone_feeds 的一批动态做归属过滤 + 时间倒序 + 标出第 n 个候选。
 * 返回 { ranked: [...带 index/chosen], filtered: [{item, reason}] }。
 */
export function rankFeedCandidates(feeds, { feedsCfg, botUin }) {
  const ranked = [];
  const filtered = [];
  for (const feed of Array.isArray(feeds) ? feeds : []) {
    if (!isShuoshuoFeed(feed)) continue;
    const item = {
      tid: String(feed.tid),
      uin: normalizeUin(feed.uin),
      nickname: String(feed.nickname ?? '').trim() || '好友',
      time: Number(feed.time) || 0,
      content: String(feed.content ?? '').trim(),
      images: Array.isArray(feed.images) ? feed.images.length : 0,
      likeCount: feed.like_count ?? null,
      commentCount: feed.comment_count ?? null,
    };
    if (item.uin === normalizeUin(botUin)) { filtered.push({ item, reason: 'self' }); continue; }
    if (!authorAllowed(item.uin, feedsCfg?.authors, 'allowlist')) { filtered.push({ item, reason: 'author-filtered' }); continue; }
    ranked.push(item);
  }
  ranked.sort((a, b) => (b.time - a.time) || (a.tid < b.tid ? -1 : a.tid > b.tid ? 1 : 0));
  const nth = new Set(normalizeNth(feedsCfg?.order));
  return {
    ranked: ranked.map((item, i) => ({ ...item, index: i + 1, chosen: nth.has(i + 1) })),
    filtered,
  };
}

export function isFresh(timeSec, nowMs, maxAgeSec) {
  const max = Number(maxAgeSec) || 0;
  if (max <= 0) return true;
  const t = Number(timeSec) * 1000;
  if (!Number.isFinite(t) || t <= 0) return false;
  return nowMs - t <= max * 1000;
}

export function charLen(s) {
  return Array.from(String(s ?? '')).length;
}

/** 把 `@{uin:...,nick:...,who:...,auto:...}` 的 @ 标记转成普通 `@昵称`。 */
export function cleanQzoneText(s) {
  return String(s ?? '')
    .replace(/@\{uin:\d+,nick:([^,}]*),who:\d+,auto:\d+\}/g, (_m, nick) => (nick ? `@${nick} ` : ''))
    .replace(/[ \t]+/g, ' ')
    .trim();
}

export function truncateChars(s, max) {
  const arr = Array.from(String(s ?? ''));
  if (arr.length <= max) return arr.join('');
  return `${arr.slice(0, Math.max(0, max - 1)).join('')}…`;
}

export function ageSec(timeSec, nowMs) {
  const t = Number(timeSec) * 1000;
  if (!Number.isFinite(t) || t <= 0) return null;
  return Math.max(0, Math.round((nowMs - t) / 1000));
}

const dtfCache = new Map();
function partsOf(ms, timeZone, opts) {
  const key = `${timeZone}|${JSON.stringify(opts)}`;
  if (!dtfCache.has(key)) dtfCache.set(key, new Intl.DateTimeFormat('en-CA', { timeZone, ...opts }));
  return dtfCache.get(key).formatToParts(new Date(ms));
}

export function dateKey(ms = Date.now(), timeZone = 'Asia/Shanghai') {
  try {
    const parts = partsOf(ms, timeZone, { year: 'numeric', month: '2-digit', day: '2-digit' });
    const pick = (t) => parts.find((p) => p.type === t)?.value ?? '';
    return `${pick('year')}-${pick('month')}-${pick('day')}`;
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

export function timeStr(ms = Date.now(), timeZone = 'Asia/Shanghai') {
  try {
    const parts = partsOf(Number(ms), timeZone, {
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    const pick = (t) => parts.find((p) => p.type === t)?.value ?? '';
    return `${pick('year')}-${pick('month')}-${pick('day')} ${pick('hour')}:${pick('minute')}:${pick('second')}`;
  } catch {
    return new Date(Number(ms)).toISOString();
  }
}

/** 把 get_qzone_msg_detail 的 comments（含内联 replies）摊平成可去重的条目。 */
export function flattenPostComments(detail, { replyToReplies = false } = {}) {
  const tid = String(detail?.tid ?? '');
  const out = [];
  const comments = Array.isArray(detail?.comments) ? detail.comments : [];
  for (let ci = 0; ci < comments.length; ci++) {
    const c = comments[ci] || {};
    const cid = String(c.comment_id ?? '');
    const uin = Number(c.uin);
    out.push({
      key: `${tid}:c:${cid || `idx${ci}`}`,
      tid,
      kind: 'top',
      uin: Number.isFinite(uin) ? uin : c.uin,
      name: String(c.name ?? '').trim() || '好友',
      time: Number(c.time) || 0,
      content: cleanQzoneText(c.content),
      cid,
      parent_comment_id: cid,
      parent_comment_uin: Number.isFinite(uin) ? uin : c.uin,
      reply_uin: null,
      reply_name: '',
    });
    if (!replyToReplies) continue;
    const replies = Array.isArray(c.replies) ? c.replies : [];
    for (let ri = 0; ri < replies.length; ri++) {
      const r = replies[ri] || {};
      const ruid = String(r.comment_id ?? '');
      const ruin = Number(r.uin);
      const puin = Number(r.parent_comment_uin ?? c.uin);
      out.push({
        key: `${tid}:r:${cid || `idx${ci}`}:${ruid || `idx${ri}`}`,
        tid,
        kind: 'reply',
        uin: Number.isFinite(ruin) ? ruin : r.uin,
        name: String(r.name ?? '').trim() || '好友',
        time: Number(r.time) || 0,
        content: cleanQzoneText(r.content),
        cid: ruid,
        parent_comment_id: String(r.parent_comment_id ?? cid),
        parent_comment_uin: Number.isFinite(puin) ? puin : (r.parent_comment_uin ?? c.uin),
        reply_uin: Number.isFinite(ruin) ? ruin : r.uin,
        reply_name: String(r.name ?? '').trim() || '好友',
      });
    }
  }
  return out;
}

// ── 发出去之前的硬校验（沿用旧插件的安全底线） ───────────────────────────────
export const UNSAFE_COMMENT_PATTERNS = [
  { re: /[A-Za-z]:\\|\/home\/|\.dsh\b/, reason: 'unsafe-path' },
  { re: /\b(?:sk|oc)-[A-Za-z0-9_-]{8,}\b/, reason: 'unsafe-token' },
  { re: /(?:token|password|passwd|secret|api[\s_-]?key)\s*[:=：]|提示词|系统提示\b|system\s*prompt/i, reason: 'unsafe-secret-wording' },
  { re: /\b\d{6,}\b/, reason: 'unsafe-number' },
  { re: /https?:\/\/|www\./i, reason: 'unsafe-link' },
];

export function stripOuterQuotes(s) {
  let t = String(s ?? '').trim();
  t = t.replace(/^(`{1,3}|"|'|“|‘|「|『|《)\s*/, '').replace(/\s*(`{1,3}|"|'|”|’|」|』|》)$/, '').trim();
  return t;
}

/**
 * 工具写入前的文本校验：非空、长度、路径/凭据/链接/长数字。
 * 返回 { ok, text, length, reason }。被拒原因会原样回给 agent。
 */
export function validateCommentText(text, maxChars = 60) {
  const t = stripOuterQuotes(String(text ?? '').trim()).replace(/[ \t]+/g, ' ').trim();
  if (!t) return { ok: false, reason: 'empty', text: '', length: 0 };
  const len = charLen(t);
  if (len > maxChars) return { ok: false, reason: `too-long(${len}>${maxChars})`, text: t, length: len };
  for (const { re, reason } of UNSAFE_COMMENT_PATTERNS) {
    if (re.test(t)) return { ok: false, reason, text: t, length: len };
  }
  return { ok: true, reason: '', text: t, length: len };
}
