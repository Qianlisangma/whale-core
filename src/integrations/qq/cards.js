// 鲸小汐核心 · QQ 卡片（json / ark）解析与降级展示（纯函数，零第三方依赖）。
//
// 入站 json 段的常见结构：
//   { type: 'json', data: { data: '{"app":"com.tencent....","prompt":"[分享]...","meta":{...}}' } }
// 这里只提取可读字段（卡片类型 / 标题 / 摘要 / 来源 / 条数 / 链接 / 合并转发 resid），
// 不保留、不展示原始 JSON 载荷与其中的 token 等敏感字段；解析失败时给出明确的中文降级标签。

export const CARD_PAYLOAD_MAX_CHARS = 64 * 1024;
export const CARD_SUMMARY_MAX_CHARS = 360;

const CARD_KINDS = Object.freeze({
  merge_forward: Object.freeze({ label: '合并转发', noun: '合并转发卡片' }),
  miniapp: Object.freeze({ label: '小程序', noun: '小程序卡片' }),
  share: Object.freeze({ label: '分享卡片', noun: '分享卡片' }),
  music: Object.freeze({ label: '音乐分享', noun: '音乐分享卡片' }),
  video: Object.freeze({ label: '视频分享', noun: '视频分享卡片' }),
  invite: Object.freeze({ label: '群邀请', noun: '群邀请卡片' }),
  announce: Object.freeze({ label: '群公告', noun: '群公告卡片' }),
  location: Object.freeze({ label: '位置分享', noun: '位置分享卡片' }),
  card: Object.freeze({ label: '卡片消息', noun: '卡片消息' }),
});

const GENERIC_LABELS = /^\[?(?:聊天记录|分享|卡片消息?|QQ小程序|小程序|音乐|视频|位置|群公告|群邀请|新闻|链接)\]?$/i;
const RESID_RE = /^[A-Za-z0-9_\-+/=%.:]{1,1024}$/;

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function scalarText(v) {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return '';
}

/** 把展示文本压成单行、去控制字符/零宽字符、解码常见 HTML 实体，并按需截断。 */
function cleanInline(value, maxLen = 200) {
  let s = scalarText(value)
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';
  s = s
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
  const limit = Math.max(1, Math.round(Number(maxLen) || 200));
  if (s.length > limit) s = `${s.slice(0, Math.max(1, limit - 1)).trimEnd()}…`;
  return s;
}

/** 看起来像一整段 JSON 原文的字段不当作可读文案展示。 */
function looksLikeJsonText(s) {
  const t = String(s ?? '').trim();
  if (!t || t.length < 12) return false;
  return (/^[\[{]/.test(t) && /"[^"]+"\s*:/.test(t)) || /"app"\s*:\s*"com\./i.test(t);
}

function isCardPayload(obj) {
  if (!isPlainObject(obj)) return false;
  const app = scalarText(obj.app).trim();
  const hasMeta = isPlainObject(obj.meta);
  const hasPrompt = typeof obj.prompt === 'string' && obj.prompt.trim().length > 0;
  const hasView = typeof obj.view === 'string' && obj.view.trim().length > 0;
  const hasDesc = typeof obj.desc === 'string' && obj.desc.trim().length > 0;
  if (app && (hasMeta || hasPrompt || hasView || hasDesc)) return true;
  if (hasMeta && (hasPrompt || hasView)) return true;
  return false;
}

/** 从 OneBot 段 data 里找原始载荷候选：常见是 data.data（字符串或对象），也兼容 raw/content/payload/json/msg。 */
export function cardRawCandidate(data) {
  if (!isPlainObject(data)) {
    if (typeof data === 'string' && data.trim()) return data.trim();
    return null;
  }
  for (const key of ['data', 'raw', 'content', 'payload', 'json', 'msg']) {
    const v = data[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (isPlainObject(v) && Object.keys(v).length) return v;
  }
  if (isCardPayload(data)) return data;
  return null;
}

export function hasCardPayload(data) {
  return cardRawCandidate(data) !== null;
}

/** 解析 JSON 字符串；最多解两层（有些网关会把 JSON 再编码成字符串）。 */
function decodePayload(raw) {
  let cur = raw;
  for (let depth = 0; depth < 3; depth += 1) {
    if (typeof cur !== 'string') break;
    const s = cur.trim();
    if (!s) return { ok: false, code: 'empty_payload' };
    if (s.length > CARD_PAYLOAD_MAX_CHARS) return { ok: false, code: 'payload_too_large' };
    try {
      cur = JSON.parse(s);
    } catch {
      return { ok: false, code: 'invalid_json' };
    }
    if (typeof cur !== 'string') break;
  }
  if (!isPlainObject(cur)) return { ok: false, code: 'not_object' };
  return { ok: true, payload: cur };
}

function sniffApp(raw) {
  const s = scalarText(raw);
  if (!s) return '';
  const m = /"app"\s*:\s*"([A-Za-z0-9_.-]{1,120})"/.exec(s);
  if (m) return m[1];
  if (/com\.tencent\.multimsg|"resid"\s*:/.test(s)) return 'com.tencent.multimsg';
  if (/com\.tencent\.miniapp|"detail_1"\s*:/.test(s)) return 'com.tencent.miniapp_01';
  return '';
}

function kindFromHint(app, view = '', prompt = '') {
  const a = String(app || '').toLowerCase();
  const v = String(view || '').toLowerCase();
  const p = String(prompt || '');
  if (/multimsg|forward/.test(a) || (/(聊天记录|转发消息)/.test(p) && /contact|forward/.test(v))) return 'merge_forward';
  if (/miniapp/.test(a) || /miniapp/.test(v) || /小程序/.test(p)) return 'miniapp';
  if (/invite/.test(a) || /邀请你加入群聊|群邀请/.test(p)) return 'invite';
  if (/announce/.test(a) || /群公告/.test(p)) return 'announce';
  if (/music/.test(a) || v === 'music') return 'music';
  if (/video/.test(a) || v === 'video') return 'video';
  if (/location|map/.test(a) || v === 'location') return 'location';
  if (/structmsg|tuwen|news/.test(a) || v === 'news') return 'share';
  return 'card';
}

/** 收集 meta 里的对象条目（meta.news / meta.detail / meta.detail_1 / meta.music 等，含一层嵌套数组）。 */
function collectMetaEntries(meta) {
  const out = [];
  const visit = (val, key, depth) => {
    if (depth > 3 || out.length >= 24) return;
    if (Array.isArray(val)) {
      for (const item of val) {
        if (out.length >= 24) break;
        if (isPlainObject(item)) visit(item, key, depth + 1);
      }
      return;
    }
    if (!isPlainObject(val)) return;
    out.push({ key, obj: val });
    for (const k of ['detail', 'detail_1', 'news', 'content', 'music', 'video', 'location']) {
      const child = val[k];
      if (child !== undefined && child !== val && (isPlainObject(child) || Array.isArray(child))) {
        visit(child, k, depth + 1);
      }
    }
  };
  if (Array.isArray(meta)) {
    for (const item of meta) if (isPlainObject(item) && out.length < 24) out.push({ key: '', obj: item });
  } else if (isPlainObject(meta)) {
    for (const [k, v] of Object.entries(meta)) visit(v, k, 0);
  }
  return out;
}

function pickRaw(entries, keys) {
  for (const key of keys) {
    for (const { obj } of entries) {
      const raw = scalarText(obj[key]).trim();
      if (!raw) continue;
      if (looksLikeJsonText(raw)) continue;
      return raw;
    }
  }
  return '';
}

function pickHostNick(entries) {
  for (const { obj } of entries) {
    const host = isPlainObject(obj.host) ? obj.host : null;
    if (!host) continue;
    const nick = scalarText(host.nick || host.nickname).trim();
    if (nick && !looksLikeJsonText(nick)) return nick;
  }
  return '';
}

function pickNewsLines(entries) {
  const lines = [];
  for (const { key, obj } of entries) {
    if (key !== 'news' || obj.title || obj.desc) continue;
    const text = scalarText(obj.text).trim();
    if (!text || looksLikeJsonText(text)) continue;
    lines.push(text);
    if (lines.length >= 3) break;
  }
  return lines;
}

function pickCount(entries, texts) {
  for (const { obj } of entries) {
    for (const key of ['msgCount', 'msg_count', 'messageCount', 'message_count', 'newsCount', 'count', 'total']) {
      const raw = obj[key];
      if (raw === undefined || raw === null || raw === '') continue;
      const n = Number(raw);
      if (Number.isInteger(n) && n > 0 && n <= 100000) return n;
    }
  }
  for (const text of texts) {
    const s = String(text || '');
    const m = /(\d{1,6})\s*条/.exec(s);
    if (m) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n > 0 && n <= 100000) return n;
    }
  }
  return 0;
}

function unparsedAttachment(type, appHint = '', viewHint = '', parseError = 'unparsed') {
  const t = type === 'ark' ? 'ark' : 'json';
  const app = cleanInline(appHint, 120);
  const kind = kindFromHint(app, viewHint, '');
  const def = CARD_KINDS[kind] || CARD_KINDS.card;
  const out = {
    type: t,
    cardKind: kind,
    cardLabel: def.label,
    parseStatus: 'unparsed',
    parseError: String(parseError || 'unparsed').slice(0, 60),
    summary: `这是一条${def.noun}，暂时读不了内容`,
  };
  return out;
}

function buildFromPayload(type, payload) {
  const app = cleanInline(scalarText(payload.app) || scalarText(payload.extra?.app), 120);
  const view = cleanInline(scalarText(payload.view), 80);
  const promptRaw = cleanInline(scalarText(payload.prompt), 180);
  const topDesc = cleanInline(scalarText(payload.desc), 200);
  const entries = collectMetaEntries(payload.meta);

  // 先定卡片类型
  const av = `${app} ${view}`.toLowerCase();
  const promptAndDesc = `${promptRaw} ${topDesc}`;
  let kind = 'card';
  if (
    /multimsg|forward/.test(av)
    || /查看\d+条转发消息|合并转发/.test(promptAndDesc)
    || entries.some(({ key, obj }) => key === 'detail' && (scalarText(obj.resid) || /转发消息/.test(scalarText(obj.summary))))
  ) {
    kind = 'merge_forward';
  } else if (/miniapp/.test(av) || /小程序/.test(promptRaw) || entries.some(({ key }) => key === 'detail_1')) {
    kind = 'miniapp';
  } else if (/invite/.test(app.toLowerCase()) || /邀请你加入群聊|群邀请/.test(promptRaw)) {
    kind = 'invite';
  } else if (/announce/.test(app.toLowerCase()) || /群公告/.test(promptRaw)) {
    kind = 'announce';
  } else if (/music/.test(av) || entries.some(({ key }) => key === 'music')) {
    kind = 'music';
  } else if (/video/.test(av) || entries.some(({ key }) => key === 'video')) {
    kind = 'video';
  } else if (/location|map/.test(av) || entries.some(({ key }) => key === 'location')) {
    kind = 'location';
  } else if (/structmsg|tuwen|news/.test(av) || entries.some(({ key }) => key === 'news')) {
    kind = 'share';
  }
  const def = CARD_KINDS[kind] || CARD_KINDS.card;

  const newsLines = pickNewsLines(entries);
  const summaryField = cleanInline(pickRaw(entries, ['summary']), 200);
  let promptText = promptRaw.replace(/^[\[【][^\]】]{1,12}[\]】]\s*/, '').trim();
  if (!promptText || GENERIC_LABELS.test(promptText)) promptText = '';

  let title = cleanInline(pickRaw(entries, ['title']), 120);
  if (title && GENERIC_LABELS.test(title)) title = '';
  if (!title) {
    const fallback = summaryField || promptText;
    if (fallback && !GENERIC_LABELS.test(fallback)) title = cleanInline(fallback, 120);
  }
  if (title && looksLikeJsonText(title)) title = '';

  let desc = cleanInline(pickRaw(entries, ['desc', 'description', 'subtitle']), 200);
  if (!desc && summaryField && summaryField !== title) desc = cleanInline(summaryField, 200);
  if (!desc && topDesc && topDesc !== title && !GENERIC_LABELS.test(topDesc)) desc = cleanInline(topDesc, 200);
  if (kind === 'merge_forward' && !desc && newsLines.length) desc = cleanInline(newsLines.join(' / '), 200);
  if (desc && (desc === title || looksLikeJsonText(desc))) desc = '';

  let source = cleanInline(pickRaw(entries, ['tag', 'tagName', 'tag_name', 'source', 'appName', 'app_name', 'from']), 60);
  if (!source) source = cleanInline(pickHostNick(entries), 60);
  if (source && looksLikeJsonText(source)) source = '';

  const rawUrl = pickRaw(entries, ['jumpUrl', 'jump_url', 'qqdocurl', 'url', 'link', 'href'])
    || scalarText(payload.url).trim();
  const url = /^https?:\/\//i.test(rawUrl) ? cleanInline(rawUrl, 1024) : '';

  const rawResid = pickRaw(entries, ['resid', 'resId', 'forwardId', 'forward_id']) || scalarText(payload.resid).trim();
  const resid = RESID_RE.test(rawResid) ? rawResid : '';

  const count = pickCount(entries, [title, desc, summaryField, promptRaw, topDesc, ...newsLines]);
  const hasReadable = Boolean(title || desc || promptRaw || source || url || count || resid);
  if (!hasReadable) return unparsedAttachment(type, app || sniffApp(JSON.stringify(payload)), view, 'no_readable_fields');

  let summary = def.label;
  if (title) summary += `：${title}`;
  else if (promptText) summary += `：${promptText}`;
  if (count && !/\d+\s*条/.test(summary)) summary += `（共${count}条）`;
  if (desc && desc !== title && !summary.includes(desc)) summary += ` — ${desc}`;
  else if (source && source !== title && !summary.includes(source)) summary += `（来源：${source}）`;
  summary = cleanInline(summary, CARD_SUMMARY_MAX_CHARS);

  const out = {
    type: type === 'ark' ? 'ark' : 'json',
    cardKind: kind,
    cardLabel: def.label,
    parseStatus: 'ok',
    summary,
  };
  if (title) out.title = title;
  if (desc) out.desc = desc;
  if (promptRaw) out.prompt = promptRaw;
  if (source) out.source = source;
  if (url) out.url = url;
  if (count) out.count = count;
  if (resid) out.resid = resid;
  return out;
}

/**
 * 解析一个 json / ark 附件段，返回扁平的、可安全展示/落盘的附件元数据。
 * 永远不会返回原始 JSON 载荷字符串；解析不了时返回带中文降级 summary 的 unparsed 附件。
 * @param {'json'|'ark'|string} type
 * @param {object} data 段里的 data 对象
 */
export function parseCardAttachment(type, data) {
  const t = String(type || 'json').toLowerCase() === 'ark' ? 'ark' : 'json';
  const raw = cardRawCandidate(data);
  if (raw === null) return unparsedAttachment(t, '', '', 'missing_payload');
  if (typeof raw === 'string' && raw.length > CARD_PAYLOAD_MAX_CHARS) {
    return unparsedAttachment(t, sniffApp(raw), '', 'payload_too_large');
  }
  const decoded = decodePayload(raw);
  if (!decoded.ok) {
    return unparsedAttachment(t, typeof raw === 'string' ? sniffApp(raw) : '', '', decoded.code);
  }
  if (!isCardPayload(decoded.payload)) {
    // 有些网关会在载荷外再包一层 { data: ... }，只解一层，避免无限递归
    const inner = cardRawCandidate(decoded.payload);
    if (inner !== null && inner !== decoded.payload) {
      const again = decodePayload(inner);
      if (again.ok && isCardPayload(again.payload)) return buildFromPayload(t, again.payload);
    }
    return unparsedAttachment(t, typeof raw === 'string' ? sniffApp(raw) : '', '', 'not_card_payload');
  }
  try {
    return buildFromPayload(t, decoded.payload);
  } catch {
    return unparsedAttachment(t, typeof raw === 'string' ? sniffApp(raw) : '', '', 'parse_failed');
  }
}

/** 文本段里直接塞了一整段 QQ 卡片 JSON 时（部分网关/转发格式），把它识别成卡片而不是原样展示。 */
export function parseCardFromText(text) {
  const raw = String(text ?? '').trim();
  if (!raw || raw.length > CARD_PAYLOAD_MAX_CHARS) return null;
  if (raw[0] !== '{' || raw[raw.length - 1] !== '}') return null;
  let obj;
  try { obj = JSON.parse(raw); } catch { return null; }
  if (!isCardPayload(obj)) return null;
  try { return buildFromPayload('json', obj); } catch { return null; }
}

/** 给消息行展示用的一句话卡片摘要（永不返回原始 JSON）。 */
export function cardAttachmentSummary(attachment) {
  const a = attachment || {};
  const summary = cleanInline(a.summary, CARD_SUMMARY_MAX_CHARS);
  if (summary) return summary;
  const kind = CARD_KINDS[a.cardKind] ? a.cardKind : 'card';
  return `这是一条${CARD_KINDS[kind].noun}，暂时读不了内容`;
}

/** 一条消息所有卡片附件的可读摘要（用于记忆 L0 / 触发词匹配 / 上下文检索等纯文本消费方）。 */
export function cardSummariesFromAttachments(attachments) {
  if (!Array.isArray(attachments)) return [];
  const out = [];
  for (const a of attachments) {
    const t = String(a?.type || '').toLowerCase();
    if (t === 'json' || t === 'ark') out.push(cardAttachmentSummary(a));
  }
  return out;
}
