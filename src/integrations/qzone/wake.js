// 出处：移植自 dsh-qzone-agent 的 src/wake.js（MIT License；原版权归 dsh-qzone-agent contributors 所有）。
// 适配：仅负责生成结构与正文；由集成层注入的 WakePort 决定如何唤醒 whale-core 自己的 DSH 空间会话。
// 唤醒包：发现新动静后交给 WakePort 的内容。
// WakePort 只负责「把这段提示交给大脑」，不负责决定评论/回复——那是模型用工具做的事。
import { ageSec, truncateChars, normalizeUin } from './policy.js';
import { quotaLine, quotaView } from './quota.js';

export const TOOL_HINT_NAMES = {
  list_pending: 'mcp__whale__qzone_list_pending',
  get_event: 'mcp__whale__qzone_get_event',
  get_post_detail: 'mcp__whale__qzone_get_post_detail',
  comment_post: 'mcp__whale__qzone_comment_post',
  reply_comment: 'mcp__whale__qzone_reply_comment',
  mark_event: 'mcp__whale__qzone_mark_event',
  get_quota: 'mcp__whale__qzone_get_quota',
};

export function summarizeEvent(ev, nowMs) {
  const p = ev?.payload || {};
  let label = '';
  let author = '';
  let authorUin = '';
  let excerpt = '';
  let tid = '';
  if (ev?.kind === 'post_comment') {
    const feed = p.feed || {};
    label = '新说说（可评论）';
    author = feed.nickname || '好友';
    authorUin = normalizeUin(feed.uin);
    excerpt = truncateChars(feed.content || '', 80);
    tid = String(feed.tid || '');
  } else {
    const entry = p.entry || {};
    label = ev?.context === 'foreign_thread' ? '别人说说下：有人回复了你的评论' : '你的说说下：新评论/新回复';
    author = entry.name || '好友';
    authorUin = normalizeUin(entry.uin);
    excerpt = truncateChars(entry.content || '', 80);
    tid = String(p.tid || entry.tid || '');
  }
  return {
    id: ev?.id || '',
    kind: ev?.kind || '',
    context: ev?.context || '',
    label,
    author,
    authorUin,
    excerpt,
    tid,
    timeSec: Number(ev?.timeSec) || 0,
    ageSec: ageSec(ev?.timeSec, nowMs),
    status: ev?.status || '',
    createdAt: Number(ev?.createdAt) || 0,
  };
}

/** 给模型看的唤醒正文。人格/记忆/会话令牌由宿主（whale-core 唤醒适配器）另行拼在前面。 */
export function formatWakeText({ opened, cfg, state, nowMs, timeZone = 'Asia/Shanghai' }) {
  const q = quotaView(cfg, state?.quota, nowMs, timeZone);
  const lines = [];
  lines.push(`【QQ空间 · 新动静】有 ${opened.length} 条新的空间互动等着你处理（只是参与机会，不是必须回复）。`);
  opened.forEach((ev, i) => {
    const s = summarizeEvent(ev, nowMs);
    const ago = s.ageSec == null ? '' : `，${s.ageSec} 秒前`;
    lines.push(`${i + 1}. [${s.id}] ${s.label} · ${s.author}${s.authorUin ? `(${s.authorUin})` : ''}${ago}：「${s.excerpt}」`);
  });
  lines.push('');
  lines.push(`【此刻额度】${quotaLine(q, nowMs)}（额度/间隔/时效/防重复由工具强制校验，被拒会告诉你原因）`);
  lines.push('');
  lines.push('【你可以用的工具】调用时把本提示开头的【会话令牌】作为 token 参数带上：');
  lines.push(`- ${TOOL_HINT_NAMES.list_pending}(token, limit?)：看当前还有哪些待处理事件`);
  lines.push(`- ${TOOL_HINT_NAMES.get_event}(token, eventId)：看某条事件的完整内容`);
  lines.push(`- ${TOOL_HINT_NAMES.get_post_detail}(token, tid, targetUin?)：看某条说说的详情与评论楼`);
  lines.push(`- ${TOOL_HINT_NAMES.comment_post}(token, eventId, text)：评论一条「新说说」`);
  lines.push(`- ${TOOL_HINT_NAMES.reply_comment}(token, eventId, text)：回复一条「评论/楼中楼回复」`);
  lines.push(`- ${TOOL_HINT_NAMES.mark_event}(token, eventId, action="skip", reason?)：这条不评论也不回复，划掉`);
  lines.push(`- ${TOOL_HINT_NAMES.get_quota}(token)：查当前额度与下一次可发时间`);
  lines.push('');
  lines.push('【规矩】你的文字输出不会发到空间，只有调用工具才会。内容要短、像真人、不泄露隐私。想回就回，不想回就划掉；拿不准可以先用 get_event / get_post_detail 看清楚再说。处理完直接结束本轮即可。');
  return lines.join('\n');
}

/** 生成给 WakePort 的结构化载荷（宿主可以用 prompt 或 items 重新组织）。 */
export function buildWakePayload({ opened, cfg, state, nowMs, timeZone = 'Asia/Shanghai', sessionKey = 'space' }) {
  const items = opened.map((ev) => summarizeEvent(ev, nowMs));
  return {
    ok: true,
    sessionKey,
    reason: 'qzone.new_events',
    at: nowMs,
    items,
    eventIds: opened.map((ev) => ev.id),
    quota: quotaView(cfg, state?.quota, nowMs, timeZone),
    prompt: formatWakeText({ opened, cfg, state, nowMs, timeZone }),
  };
}
