// QQ 图片观察记忆：稳定 imageId、短期查看凭证注册表、caption 清洗与派生记录构造。
// 纯函数 / 内存小工具，不联网、不读写媒体文件；图片字节仅用于本地 SHA-256，不进入记忆记录。
import { createHash } from 'node:crypto';

const DEFAULT_VIEW_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_TICKETS = 256;
const DEFAULT_MAX_CAPTION_CHARS = 240;

function sha256Hex(value) {
  return createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');
}

function cloneValue(value) {
  if (value === null || typeof value !== 'object') return value;
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value));
  }
}

function toTrimmedString(value) {
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

/**
 * 计算图片字节的 SHA-256（64 位小写 hex）。
 * @param {Buffer|Uint8Array|ArrayBuffer|string} buf
 * @returns {string}
 */
export function deriveImageSha256(buf) {
  if (typeof buf === 'string') return sha256Hex(buf);
  let bytes;
  if (Buffer.isBuffer(buf)) bytes = buf;
  else if (buf instanceof ArrayBuffer) bytes = Buffer.from(buf);
  else if (ArrayBuffer.isView(buf)) bytes = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  else throw new TypeError('deriveImageSha256 需要 Buffer、Uint8Array、ArrayBuffer 或字符串');
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * 确定性地派生图片 id：img_ + sha256("${sceneKey}|${messageId}|${mediaIndex}|${sha256}").slice(0, 24)。
 * mediaIndex 是整条消息附件中的 1-based 稳定序号。
 * @param {{sceneKey:string|number,messageId:string|number,mediaIndex:number|string,sha256:string}} parts
 * @returns {string}
 */
export function deriveImageId({ sceneKey, messageId, mediaIndex, sha256 } = {}) {
  return `img_${sha256Hex(`${sceneKey}|${messageId}|${mediaIndex}|${sha256}`).slice(0, 24)}`;
}

/**
 * 清洗模型生成的图片描述：去控制字符、空白折叠为单行、trim，并按 Unicode 码点截断。
 * 超过 maxChars 时保留前 maxChars - 1 个码点并加省略号；结果码点数不超过 maxChars。
 * @param {unknown} raw
 * @param {number} [maxChars=240]
 * @returns {string}
 */
export function sanitizeImageCaption(raw, maxChars = DEFAULT_MAX_CAPTION_CHARS) {
  if (typeof raw !== 'string') return '';
  let s = raw.replace(/\r\n?/g, '\n').replace(/[\u0085\u2028\u2029]/g, '\n');
  // 制表/换页等转为空格；其余 C0/C1 控制字符直接去掉。
  s = s.replace(/[\u0009\u000B\u000C]/g, ' ');
  s = s.replace(/[\u0000-\u0008\u000E-\u001F\u007F-\u009F]/g, '');
  // 去掉零宽空格、BOM 与双向控制等格式字符；保留 ZWNJ/ZWJ（emoji 组合需要）。
  s = s.replace(/[\u061C\u200B\u200E\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g, '');
  s = s.replace(/\s+/gu, ' ').trim();
  if (!s) return '';

  const n = Number(maxChars);
  const limit = maxChars === undefined || !Number.isFinite(n)
    ? DEFAULT_MAX_CAPTION_CHARS
    : Math.max(0, Math.floor(n));
  if (limit <= 0) return '';
  const chars = Array.from(s);
  if (chars.length <= limit) return s;
  if (limit === 1) return '…';
  const head = chars.slice(0, limit - 1).join('').trimEnd();
  return `${head}…`;
}

/**
 * 创建图片查看凭证注册表（带 TTL 与容量上限）。凭证只保存在进程内存中。
 * @param {{ttlMs?:number,maxTickets?:number,now?:()=>number}} [options]
 */
export function createImageViewRegistry({
  ttlMs = DEFAULT_VIEW_TTL_MS,
  maxTickets = DEFAULT_MAX_TICKETS,
  now = () => Date.now(),
} = {}) {
  if (typeof now !== 'function') throw new TypeError('createImageViewRegistry 的 now 必须是函数');
  const ttlNumber = Number(ttlMs);
  const ttl = Number.isFinite(ttlNumber) && ttlNumber >= 0 ? ttlNumber : DEFAULT_VIEW_TTL_MS;
  const maxNumber = Number(maxTickets);
  const limit = Number.isFinite(maxNumber) ? Math.max(1, Math.floor(maxNumber)) : DEFAULT_MAX_TICKETS;
  const views = new Map();

  function clock() {
    const value = Number(now());
    return Number.isFinite(value) ? value : Date.now();
  }

  function isExpired(entry, at) {
    return ttl <= 0 || at - entry.viewedAt >= ttl;
  }

  function pruneExpired(at = clock()) {
    for (const [imageId, entry] of views) {
      if (isExpired(entry, at)) views.delete(imageId);
    }
  }

  /**
   * 记录一次查看并签发凭证。相同 imageId 再次 issue 会覆盖旧条目并刷新 viewedAt（移到最新）。
   * 传入对象与返回值均为深拷贝，互不影响。
   */
  function issue(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new TypeError('issue 需要 ticket 对象');
    }
    const at = clock();
    pruneExpired(at);
    const ticket = cloneValue(input);

    const explicitId = toTrimmedString(ticket.imageId);
    const rawSha = ticket.sha256 !== undefined && ticket.sha256 !== null && ticket.sha256 !== ''
      ? ticket.sha256
      : ticket.sha;
    const shaText = rawSha === undefined || rawSha === null ? '' : String(rawSha).trim();
    if ((ticket.sha256 === undefined || ticket.sha256 === null || ticket.sha256 === '') && shaText) {
      ticket.sha256 = shaText;
    }

    const imageId = explicitId || deriveImageId({
      sceneKey: ticket.sceneKey,
      messageId: ticket.messageId,
      mediaIndex: ticket.mediaIndex,
      sha256: shaText,
    });
    ticket.imageId = imageId;
    ticket.viewedAt = at;

    if (views.has(imageId)) views.delete(imageId);
    views.set(imageId, ticket);
    while (views.size > limit) {
      const oldest = views.keys().next().value;
      views.delete(oldest);
    }
    return cloneValue(ticket);
  }

  /** 读取凭证副本；不存在或过期返回 null（过期条目同时删除）。 */
  function get(imageId) {
    const id = toTrimmedString(imageId);
    if (!id) return null;
    const entry = views.get(id);
    if (!entry) return null;
    if (isExpired(entry, clock())) {
      views.delete(id);
      return null;
    }
    return cloneValue(entry);
  }

  /**
   * 校验查看凭证是否有效且绑定当前场景。
   * 失败只返回固定 code，不携带其他场景或凭证细节。
   */
  function validate(imageId, options = {}) {
    const id = toTrimmedString(imageId);
    if (!id) return { ok: false, code: 'invalid_or_expired' };
    const entry = views.get(id);
    if (!entry) return { ok: false, code: 'invalid_or_expired' };
    if (isExpired(entry, clock())) {
      views.delete(id);
      return { ok: false, code: 'invalid_or_expired' };
    }
    const sceneKey = options && typeof options === 'object' ? options.sceneKey : undefined;
    if (String(entry.sceneKey ?? '') !== String(sceneKey ?? '')) {
      return { ok: false, code: 'scene_mismatch' };
    }
    return { ok: true, ticket: cloneValue(entry) };
  }

  function size() {
    pruneExpired();
    return views.size;
  }

  function clear() {
    views.clear();
  }

  return { issue, get, validate, size, clear };
}

/**
 * 用已校验的查看凭证与模型 caption 构造成对的派生记录：
 * - event 写入 L0 events（doNotMemorize=true，不交给整理器当事实/原话）；
 * - action 写入 self_actions（observe_image，caption 作为 content 可被 FTS 检索）。
 * 两条记录共享同一稳定 imageId，去重键不随 caption / 时间变化。
 * @param {{sceneKey:string,cfg?:object,ticket:object,caption:unknown,now?:number|Function}} input
 */
export function buildImageMemoryRecords({ sceneKey, cfg, ticket, caption, now } = {}) {
  const t = ticket && typeof ticket === 'object' ? ticket : {};
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const configuredMax = Number(c?.media?.imageMemoryMaxChars);
  const cleanCaption = sanitizeImageCaption(caption, Number.isFinite(configuredMax) && configuredMax > 0 ? configuredMax : DEFAULT_MAX_CAPTION_CHARS);
  if (!cleanCaption) return { ok: false, code: 'invalid_caption' };

  const at = typeof now === 'function' ? now() : (now ?? Date.now());
  const imageId = String(t.imageId ?? '');
  const senderName = t.senderName || '';

  const makeAttachment = () => ({
    kind: t.kind,
    caption: cleanCaption,
    sourceMessageId: t.messageId,
    mediaIndex: t.mediaIndex,
    mimeType: t.mimeType,
    bytes: t.bytes,
    sha256: t.sha256,
  });

  const event = {
    platform: 'qq',
    sceneKey,
    kind: 'media_observation',
    actorId: c.botUin || 'bot',
    actorName: c.botName || '鲸小汐',
    actorRole: 'self',
    text: cleanCaption,
    ts: at,
    replyTo: null,
    attachments: [makeAttachment()],
    metadata: {
      source: 'qq_image_memory',
      derived: true,
      generatedBy: 'requesting_model',
      captionVersion: 1,
      messageId: t.messageId,
      imageId,
      mediaIndex: t.mediaIndex,
      imageKind: t.kind,
      senderId: t.senderId || '',
      senderName,
      isOwner: t.isOwner === true,
      observedAt: at,
    },
    doNotMemorize: true,
    dedupeHash: sha256Hex(`qq|image_memory|${imageId}`),
  };

  const action = {
    platform: 'qq',
    scene_key: sceneKey,
    action_type: 'observe_image',
    actor_entity: 'ent_self',
    target_ref: t.messageId,
    target_name: senderName,
    content: cleanCaption,
    content_kind: 'image_caption',
    outcome: 'ok',
    cause_kind: 'event',
    cause_ref: t.messageId,
    linked_inbound: [],
    attachments: [makeAttachment()],
    payload: {
      derived: true,
      generatedBy: 'requesting_model',
      captionVersion: 1,
      messageId: t.messageId,
      imageId,
      mediaIndex: t.mediaIndex,
      imageKind: t.kind,
      senderId: t.senderId || '',
      senderName,
    },
    at,
    dedupeKey: `qq:observe_image:v1:${imageId}`,
  };

  return { ok: true, event, action, imageId };
}
