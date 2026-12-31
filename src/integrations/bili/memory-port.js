// B站行为 → whale-core 新记忆端口（L0 事件 / self_actions / addManual 摘要）。
//
// 用到的记忆服务接口（均可选，缺省不崩）：
//   · memory.appendEvent(event)        —— L0 原始/自发事件
//   · memory.recordSelfAction(action)  —— 自我行动账本（bili_watch / bili_comment / ...）
//   · memory.addManual(input)          —— L1 摘要记忆（kind:'episode'，platform:'bili'）
//
// 这里的 builders 只生成普通对象，真正落库由注入的 whale-core 记忆服务决定。
// visibility：默认不显式传，让记忆服务按 platform='bili' 的默认策略（platform:bili / shared）；
// 配置 `memory.visibility` 非空时才显式覆盖。
import crypto from 'node:crypto';

export const BILI_PLATFORM = 'bili';
const MEMORY_PORT_MARK = Symbol.for('whale-core.bili.memoryPort');
const wrappedMemories = new WeakMap();

function sha256(text) {
  return crypto.createHash('sha256').update(String(text ?? '')).digest('hex');
}

function clip(text, max = 300) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!max || s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1))}…`;
}

export function sceneKeyForVideo(bvid) {
  return `bili:video:${String(bvid ?? '').trim() || 'unknown'}`;
}
export function sceneKeyForDynamic(id) {
  return `bili:dynamic:${String(id ?? '').trim() || 'unknown'}`;
}
export function sceneKeyForDm(mid) {
  return `bili:dm:${String(mid ?? '').trim() || 'unknown'}`;
}
export function sceneKeyForLive(roomId) {
  return `bili:live:${String(roomId ?? '').trim() || 'unknown'}`;
}

/** 动作名 → self_actions.action_type（总是以 bili_ 开头）。 */
export function biliActionType(name) {
  const s = String(name ?? '').trim();
  if (!s) return 'bili_action';
  return s.startsWith('bili_') ? s : `bili_${s}`;
}

/**
 * 通用 memory 端口适配器（幂等；缺方法返回 null 或 null 方法；调用方自行容错）。
 * @param {object|null} memory
 * @param {{log?:Function}} [opts]
 */
export function createBiliMemoryPort(memory, { log = () => {} } = {}) {
  if (!memory) return null;
  if (memory[MEMORY_PORT_MARK]) return memory;
  if (wrappedMemories.has(memory)) return wrappedMemories.get(memory);
  const hasAppendEvent = typeof memory.appendEvent === 'function';
  const hasRecordSelfAction = typeof memory.recordSelfAction === 'function';
  const hasAddManual = typeof memory.addManual === 'function';
  if (!hasAppendEvent && !hasRecordSelfAction && !hasAddManual) {
    try { log('[bili][memory] 注入的 memory 端口缺少 appendEvent / recordSelfAction / addManual，已忽略（流程继续）'); } catch { /* ignore */ }
    return null;
  }
  const port = {
    [MEMORY_PORT_MARK]: true,
    appendEvent: hasAppendEvent ? (event) => memory.appendEvent(event) : null,
    recordSelfAction: hasRecordSelfAction ? (action) => memory.recordSelfAction(action) : null,
    addManual: hasAddManual ? (input) => memory.addManual(input) : null,
    hasAppendEvent,
    hasRecordSelfAction,
    hasAddManual,
  };
  wrappedMemories.set(memory, port);
  return port;
}

/** 观看摘要文本。 */
export function buildWatchSummary({ title = '', bvid = '', up = '', score, reason = '', quote = '', maxChars = 280 } = {}) {
  const t = clip(title, 80) || bvid || '一条视频';
  const parts = [`【B站】看了《${t}》`];
  if (bvid) parts.push(`（${bvid}）`);
  if (up) parts.push(` UP ${clip(up, 30)}`);
  if (score !== undefined && score !== null && Number.isFinite(Number(score))) parts.push(`，打了 ${Number(score)} 分`);
  if (reason) parts.push(`：${clip(reason, 120)}`);
  if (quote) parts.push(`。我说：「${clip(quote, 80)}」`);
  return clip(parts.join(''), maxChars);
}

/** 观看记录 → L0 事件（kind:'watch'，actorRole:'self'）。 */
export function buildWatchEvent({
  video = null, bvid = '', title = '', up = '', score = undefined, reason = '', quote = '',
  mid = '', at = Date.now(), maxChars = 280,
} = {}) {
  const bv = String(bvid || video?.bvid || '').trim();
  const t = String(title || video?.title || '').trim();
  const upper = String(up || video?.owner?.name || '').trim();
  const summary = buildWatchSummary({ title: t, bvid: bv, up: upper, score, reason, quote, maxChars });
  const actorId = String(mid || 'self');
  return {
    platform: BILI_PLATFORM,
    sceneKey: sceneKeyForVideo(bv),
    kind: 'watch',
    actorId,
    actorName: '我',
    actorRole: 'self',
    participants: [{ id: actorId, name: '我', role: 'self' }],
    text: summary,
    ts: at,
    replyTo: null,
    metadata: {
      source: 'bili', actionType: 'bili_watch', bvid: bv, title: t, up: upper,
      score: score === undefined ? null : Number(score), reason: String(reason ?? ''), quote: String(quote ?? ''),
      url: bv ? `https://www.bilibili.com/video/${bv}/` : '',
      summary,
    },
    dedupeHash: sha256([BILI_PLATFORM, 'watch', bv, at, t].join('|')),
  };
}

/** 观看记录 → L1 摘要记忆（addManual 的入参，kind:'episode'）。 */
export function buildSummaryManual({
  video = null, bvid = '', title = '', up = '', score = undefined, reason = '', quote = '',
  at = Date.now(), maxChars = 280, visibility = '',
} = {}) {
  const bv = String(bvid || video?.bvid || '').trim();
  const t = String(title || video?.title || '').trim();
  const upper = String(up || video?.owner?.name || '').trim();
  const content = buildWatchSummary({ title: t, bvid: bv, up: upper, score, reason, quote, maxChars });
  const out = {
    kind: 'episode',
    title: clip(`B站观看：${t || bv || '视频'}`, 120),
    content,
    platform: BILI_PLATFORM,
    sceneKey: sceneKeyForVideo(bv),
    topics: ['bili', 'watch'],
    importance: 0.45,
    confidence: 0.9,
    eventAt: at,
    metadata: {
      source: 'bili', actionType: 'bili_watch', bvid: bv, title: t, up: upper,
      score: score === undefined ? null : Number(score), reason: String(reason ?? ''), quote: String(quote ?? ''),
      url: bv ? `https://www.bilibili.com/video/${bv}/` : '',
    },
  };
  if (visibility) out.visibility = visibility;
  return out;
}

/**
 * 构造 self_actions 记录（与 qzone 端口同一套字段语义）。
 * outcome: ok | failed | unknown | skipped。
 */
export function buildSelfAction({
  actionType, sceneKey = '', content = '', outcome = 'unknown', resultRef = '', error = '',
  target = null, targetRef = '', targetName = '', payload = {}, at = Date.now(),
  causeKind = 'tool', causeRef = '', intent = '', visibility = '',
} = {}) {
  const row = {
    platform: BILI_PLATFORM,
    scene_key: String(sceneKey || 'bili:me'),
    action_type: biliActionType(actionType),
    actor_entity: 'ent_self',
    target: target && typeof target === 'object' ? target : {},
    target_ref: String(targetRef ?? ''),
    target_name: String(targetName ?? ''),
    content: clip(content, 1000),
    content_kind: 'text',
    outcome: String(outcome || 'unknown'),
    result_ref: resultRef === undefined || resultRef === null ? '' : String(resultRef),
    error: String(error ?? '').slice(0, 300),
    cause_kind: causeKind,
    cause_ref: String(causeRef ?? ''),
    intent: intent ? clip(intent, 200) : null,
    payload: payload && typeof payload === 'object' ? payload : {},
    at,
    created_at: at,
  };
  if (visibility) row.visibility = visibility;
  return row;
}

/** 自发回执 L0 事件（评论/动态/分享/私信/收藏成功时写一条；actorRole:'self'）。 */
export function buildReceiptEvent({
  actionType, sceneKey = 'bili:me', text = '', resultRef = '', at = Date.now(),
  mid = 'self', metadata = {}, kind = '', visibility = '',
} = {}) {
  const type = biliActionType(actionType);
  const summary = clip(text, 600);
  const ev = {
    platform: BILI_PLATFORM,
    sceneKey: String(sceneKey || 'bili:me'),
    kind: String(kind || 'self_action'),
    actorId: String(mid || 'self'),
    actorName: '我',
    actorRole: 'self',
    participants: [{ id: String(mid || 'self'), name: '我', role: 'self' }],
    text: summary,
    ts: at,
    replyTo: null,
    metadata: {
      source: 'bili', actionType: type, resultRef: String(resultRef ?? ''), summary,
      ...(metadata && typeof metadata === 'object' ? metadata : {}),
    },
    dedupeHash: sha256([BILI_PLATFORM, 'receipt', type, sceneKey, at, resultRef, summary].join('|')),
  };
  if (visibility) ev.visibility = visibility;
  return ev;
}
