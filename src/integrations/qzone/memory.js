// 出处：移植自 dsh-qzone-agent 的 src/memory.js（MIT License；原版权归 dsh-qzone-agent contributors 所有）。
// 记忆端口：appendEvent(event)（入站/自发 L0）、可选 recordSelfAction(action)（行动账本）。
import { createHash } from 'node:crypto';
import { normalizeUin, truncateChars } from './policy.js';

export const QZONE_PLATFORM = 'qzone';
const MEMORY_PORT_MARK = Symbol.for('whale-core.qzone.memoryPort');

function sha256(text) {
  return createHash('sha256').update(String(text)).digest('hex');
}

function toTsMs(timeSec, fallbackMs) {
  const n = Number(timeSec);
  if (Number.isFinite(n) && n > 0) return Math.round(n * 1000);
  return fallbackMs;
}

function pushParticipant(list, id, name, role) {
  const actorId = normalizeUin(id);
  const actorName = String(name ?? '').trim();
  if (!actorId && !actorName) return;
  const key = `${role || ''}:${actorId || actorName}`;
  if (list.some((p) => `${p.role || ''}:${p.id || p.name}` === key)) return;
  list.push({ id: actorId || 'unknown', name: actorName || actorId || '好友', role: role || 'participant' });
}

/**
 * 把内部事件描述成统一目标信息（入站 L0 与 self_actions 共用，确保两种记录指向同一场景）。
 */
function describeEvent(cfg, ev, nowMs = Date.now()) {
  if (!ev || typeof ev !== 'object') return null;
  const p = ev.payload && typeof ev.payload === 'object' ? ev.payload : {};
  const botUin = normalizeUin(cfg?.botUin);
  const ownerUin = normalizeUin(cfg?.ownerUin);
  const participants = [];

  if (ev.kind === 'post_comment') {
    const feed = p.feed || {};
    const tid = String(feed.tid ?? '');
    const actorId = normalizeUin(feed.uin) || 'unknown';
    const actorName = String(feed.nickname || '好友').slice(0, 40);
    const isOwner = Boolean(ownerUin) && actorId === ownerUin;
    pushParticipant(participants, actorId, actorName, isOwner ? 'owner' : 'author');
    return {
      tid,
      sceneKey: `qzone:feed:${tid}`,
      kind: 'post',
      actorId,
      actorName,
      text: String(feed.content ?? ''),
      ts: toTsMs(feed.time, nowMs),
      isOwner,
      participants,
      replyTo: null,
      target: { type: 'post', tid, authorId: actorId, authorName: actorName },
      targetRef: tid,
      summaryBase: `【QQ空间】${actorName}发了说说：「${truncateChars(feed.content, 180)}」`,
      metadata: {
        tid,
        postUin: actorId,
        postTimeSec: Number(feed.time) || 0,
        index: feed.index ?? null,
      },
    };
  }

  if (ev.kind === 'comment_reply') {
    const entry = p.entry || {};
    const post = p.post || {};
    const tid = String(p.tid ?? entry.tid ?? post.tid ?? '');
    const foreign = ev.context === 'foreign_thread';
    const ownPost = !foreign;
    const entryKind = entry.kind === 'reply' ? 'reply' : 'comment';
    const actorId = normalizeUin(entry.uin) || 'unknown';
    const actorName = String(entry.name || '好友').slice(0, 40);
    const isOwner = Boolean(ownerUin) && actorId === ownerUin;
    const postAuthorId = normalizeUin(post.uin) || (ownPost ? (botUin || 'unknown') : 'unknown');
    const postAuthorName = ownPost ? '我' : (String(post.authorName || '好友').slice(0, 40));
    const commentId = String(entry.cid ?? '');
    const parentCommentId = String(entry.parent_comment_id ?? entry.cid ?? '');
    const parentUin = normalizeUin(entry.parent_comment_uin ?? (entry.kind === 'reply' ? '' : entry.uin)) || 'unknown';
    let parentName = '';
    if (parentUin === botUin && botUin) parentName = '我';
    else if (!ownPost && parentUin === postAuthorId) parentName = postAuthorName;
    else if (parentUin === actorId) parentName = actorName;

    if (ownPost) {
      if (botUin) pushParticipant(participants, botUin, '我', 'self');
    } else {
      pushParticipant(participants, postAuthorId, postAuthorName, postAuthorId === botUin && botUin ? 'self' : 'author');
    }
    if (entryKind === 'reply' && parentUin !== 'unknown' && parentUin !== postAuthorId) {
      pushParticipant(participants, parentUin, parentName || parentUin, parentUin === botUin && botUin ? 'self' : 'reply_to');
    }
    pushParticipant(participants, actorId, actorName, actorId === botUin && botUin ? 'self' : (isOwner ? 'owner' : 'commenter'));

    const replyTo = entryKind === 'comment'
      ? { type: 'post', tid, authorId: postAuthorId, authorName: postAuthorName }
      : {
          type: 'comment',
          tid,
          commentId: parentCommentId,
          authorId: parentUin,
          authorName: parentName || parentUin,
        };

    const summaryBase = foreign
      ? `【QQ空间】你在${postAuthorName}的说说「${truncateChars(post.content || '', 120)}」下，${actorName}回复了你：「${truncateChars(entry.content, 160)}」`
      : `【QQ空间】你的说说「${truncateChars(post.content || '', 120)}」下，${actorName}${entry.kind === 'reply' ? '回复' : '评论'}了你：「${truncateChars(entry.content, 160)}」`;

    return {
      tid,
      sceneKey: foreign ? `qzone:thread:${tid}` : `qzone:own:${tid}`,
      kind: entryKind,
      actorId,
      actorName,
      text: String(entry.content ?? ''),
      ts: toTsMs(entry.time, nowMs),
      isOwner,
      participants,
      replyTo,
      target: {
        type: 'comment',
        tid,
        commentId: commentId || parentCommentId,
        parentCommentId,
        rootCommentId: parentCommentId,
        authorId: actorId,
        authorName: actorName,
        postAuthorId,
        context: ev.context || (ownPost ? 'own_post' : 'foreign_thread'),
      },
      targetRef: tid,
      commentId,
      parentCommentId,
      summaryBase,
      metadata: {
        tid,
        commentId,
        parentCommentId,
        parentCommentUin: parentUin,
        entryKind: entry.kind || '',
        postUin: normalizeUin(post.uin),
        postContent: String(post.content ?? '').slice(0, 400),
        postTimeSec: Number(post.time) || 0,
        ownPost,
        foreign,
      },
    };
  }

  return null;
}

/**
 * 构造一条入站 L0 事件（别人/主人发了说说、评论或回复）。
 * 字段按新记忆 L0 规格：platform/sceneKey/kind/actorId/actorName/participants/text/ts/replyTo/metadata/dedupeHash。
 */
export function buildInboundEvent(cfg, ev, nowMs = Date.now()) {
  const d = describeEvent(cfg, ev, nowMs);
  if (!d) return null;
  const botUin = normalizeUin(cfg?.botUin);
  const actorRole = d.actorId === botUin && botUin ? 'self' : (d.isOwner ? 'owner' : 'other');
  return {
    platform: QZONE_PLATFORM,
    sceneKey: d.sceneKey,
    kind: d.kind,
    actorId: d.actorId,
    actorName: d.actorName,
    actorRole,
    participants: d.participants,
    text: d.text,
    ts: d.ts,
    replyTo: d.replyTo,
    metadata: {
      source: 'qzone',
      eventId: ev.id || '',
      eventKind: ev.kind || '',
      context: ev.context || '',
      tid: d.tid,
      isOwner: d.isOwner,
      legacyConversationKey: d.sceneKey,
      legacySenderId: `qzone:${d.actorId}`,
      summary: d.summaryBase,
      ...d.metadata,
    },
    dedupeHash: sha256([
      QZONE_PLATFORM, 'inbound', d.sceneKey, d.kind, d.ts, d.actorId, d.text,
    ].join('|')),
  };
}

/**
 * 构造 self_actions 记录。
 * 发送成功/失败/不明，以及跳过/划掉决策，都用同一结构；outcome 分别写 ok / failed / unknown / skipped。
 */
export function buildSelfAction({
  cfg, ev, actionType, content = '', outcome,
  resultRef = '', error = '', reason = '', nowMs = Date.now(), payload = {},
} = {}) {
  const d = describeEvent(cfg, ev, nowMs);
  if (!d || !actionType) return null;
  const actionPayload = {
    eventId: ev.id || '',
    eventKind: ev.kind || '',
    context: ev.context || '',
    tid: d.tid,
    ...(d.commentId ? { commentId: d.commentId } : {}),
    ...(d.parentCommentId ? { parentCommentId: d.parentCommentId } : {}),
    ...(reason ? { reason } : {}),
    ...payload,
  };
  return {
    platform: QZONE_PLATFORM,
    scene_key: d.sceneKey,
    action_type: String(actionType),
    actor_entity: 'ent_self',
    target: { ...d.target, eventId: ev.id || '' },
    target_ref: d.targetRef,
    content: String(content ?? ''),
    content_kind: 'text',
    outcome: String(outcome || ''),
    result_ref: resultRef === undefined || resultRef === null ? '' : String(resultRef),
    error: String(error ?? '').slice(0, 300),
    cause_kind: 'event',
    cause_ref: ev.id || '',
    linked_inbound: ev.id || '',
    payload: actionPayload,
    visibility: 'shared',
    at: nowMs,
    created_at: nowMs,
  };
}

/**
 * 构造她自己发出的评论/回复对应的 L0 回执事件（actorRole=self），供整理器归纳与后续检索。
 */
export function buildSelfReceiptEvent(cfg, ev, { actionType, text = '', resultRef = '', nowMs = Date.now() } = {}) {
  const d = describeEvent(cfg, ev, nowMs);
  if (!d || !actionType) return null;
  const senderId = normalizeUin(cfg?.botUin) || 'unknown';
  const kind = actionType === 'comment_post' ? 'comment' : 'reply';
  const isPost = actionType === 'comment_post';
  const activity = isPost ? '评论' : '回复';
  const summary = `${d.summaryBase} → 你${activity}：「${truncateChars(text, 120)}」`;
  const replyTo = isPost
    ? { type: 'post', tid: d.tid, authorId: d.actorId, authorName: d.actorName }
    : {
        type: 'comment',
        tid: d.tid,
        commentId: d.target?.commentId || d.commentId || d.parentCommentId || '',
        parentCommentId: d.parentCommentId || '',
        authorId: d.actorId,
        authorName: d.actorName,
      };
  const participants = d.participants.map((x) => ({ ...x }));
  pushParticipant(participants, senderId, '我', 'self');
  return {
    platform: QZONE_PLATFORM,
    sceneKey: d.sceneKey,
    kind,
    actorId: senderId,
    actorName: '我',
    actorRole: 'self',
    participants,
    text: String(text ?? ''),
    ts: nowMs,
    replyTo,
    metadata: {
      source: 'qzone',
      eventId: ev.id || '',
      actionType,
      resultRef: resultRef === undefined || resultRef === null ? '' : String(resultRef),
      inboundEventId: ev.id || '',
      tid: d.tid,
      isSelf: true,
      legacyConversationKey: d.sceneKey,
      legacySenderId: `qzone:${senderId}`,
      summary,
      ...d.metadata,
    },
    dedupeHash: sha256([
      QZONE_PLATFORM, 'self', d.sceneKey, kind, nowMs, senderId, String(text ?? ''), String(resultRef ?? ''),
    ].join('|')),
  };
}

export function buildOutcomeSummary(cfg, ev, outcome, resultText = '') {
  const d = describeEvent(cfg, ev);
  if (!d) return null;
  if (outcome === 'commented') {
    return `${d.summaryBase} → 你${ev.kind === 'post_comment' ? '评论' : '回复'}：「${truncateChars(resultText, 120)}」`;
  }
  if (outcome === 'skipped') {
    return `${d.summaryBase}（你看到了，但${ev.kind === 'post_comment' ? '没评论' : '没有回复'}）`;
  }
  return null;
}

/**
 * 兼容旧导出名：按原调用习惯返回新 L0 的自发回执事件；skipped 由 self_actions 记录决策，不再造 L0 回执。
 */
export function buildEventMemory(cfg, ev, outcome, nowMs = Date.now()) {
  if (!ev || outcome !== 'commented') return null;
  return buildSelfReceiptEvent(cfg, ev, {
    actionType: ev.kind === 'post_comment' ? 'comment_post' : 'reply_comment',
    text: ev.result?.text || '',
    resultRef: ev.result?.commentId || '',
    nowMs,
  });
}

/**
 * 通用 memory 端口适配器：把 whale-core 记忆服务（appendEvent + 可选 recordSelfAction）包装成固定端口。
 * 返回对象：{ appendEvent, recordSelfAction, hasAppendEvent, hasRecordSelfAction }。
 * 未提供 memory 返回 null（由调用方记录日志并继续）；重复包装幂等。
 */
export function createMemoryPort(memory, { log = () => {} } = {}) {
  if (!memory) return null;
  if (memory[MEMORY_PORT_MARK]) return memory;
  const hasAppendEvent = typeof memory.appendEvent === 'function';
  const hasRecordSelfAction = typeof memory.recordSelfAction === 'function';
  if (!hasAppendEvent && !hasRecordSelfAction) {
    log('[memory] 注入的 memory 端口缺少 appendEvent / recordSelfAction，已忽略（流程继续）');
    return null;
  }
  return {
    [MEMORY_PORT_MARK]: true,
    appendEvent: hasAppendEvent ? (event) => memory.appendEvent(event) : null,
    recordSelfAction: hasRecordSelfAction ? (action) => memory.recordSelfAction(action) : null,
    hasAppendEvent,
    hasRecordSelfAction,
  };
}
