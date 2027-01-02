// 日记素材 provider（v2）：只读地组装“目标日期当天”的真实记录。
//
// 设计边界（修复跨天混淆）：
// - 只使用按时间明确落在目标日 [00:00, 24:00) 的记录：L0 事件、非重复的自我动作、当天到期的提醒。
// - 不再把“当天新增/更新的记忆”“尚未了结的约定”“滚动工作摘要”塞进素材：
//   它们按入库时间或最后活跃时间筛选，内容可能讲的是别的日子，是此前日记张冠李戴的根源。
// - 导入（migration / imported_*）事件只是在某时刻被搬进库里，不是那天发生的事，一律排除。
// - 自我行为账本与事件时间线大量重复（发消息/表情/语音、B 站看评转、QQ 空间评论等）；
//   已由当天事件体现的动作类型不再重复列出；内部收尾摘要（可能跨天）和已读回执也不进素材。
// - 每条事件都带 [场景] 与统一的“我”标注；所有条目按时间先后排列。
// - 条数不设隐藏上限。超出字数预算时保留更重要的前面部分，并在文末明确写出
//   【素材不完整】及每段纳入/未纳入条数，绝不静默截断。
import { parseDateKey, zonedTimeToMs, addDays } from '../diary/time.js';
import { formatDateTime, truncateText } from '../util.js';
import { parseEventRow } from '../memory/core-utils.js';

export const DIARY_MATERIALS_VERSION = 'diary-materials-v2';
export const DIARY_MATERIALS_DEFAULT_MAX_CHARS = 60000;
const EVENT_TEXT_MAX = 240;
const ACTION_TEXT_MAX = 200;
const REMINDER_TEXT_MAX = 120;

// 已由事件时间线体现的自我动作：QQ 发出的消息/表情/语音在事件里是 self_message；
// 其余（B站看/评/分享/动态、空间评论/回复等）在事件 metadata.actionType 里标了同名动作。
const MIRRORED_ACTION_TYPES = Object.freeze(['send_message', 'send_sticker', 'send_voice']);
// 内部收尾摘要是 AI 自己写的回顾，可能跨天；已读只是回执噪声。都不是当天发生的事。
const INTERNAL_ACTION_TYPES = Object.freeze(['close_conversation', 'mark_read']);

function dayRangeMs(dateStr, timeZone) {
  const p = parseDateKey(dateStr);
  const start = zonedTimeToMs({ ...p, hour: 0, minute: 0, second: 0 }, timeZone);
  const np = parseDateKey(addDays(dateStr, 1));
  const end = zonedTimeToMs({ ...np, hour: 0, minute: 0, second: 0 }, timeZone);
  return { start, end };
}

function oneLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function hhmm(ms, timeZone) {
  return formatDateTime(ms, timeZone).slice(11, 16);
}

function isImportedEvent(e) {
  const kind = String(e.kind || '');
  return String(e.platform || '') === 'migration' || kind.startsWith('imported_');
}

/** 统一场景标签：私聊带对方名字（能从当天非我消息里知道时），群聊带群号，平台一眼可辨。 */
function sceneLabel(e, peerNames) {
  const key = String(e.scene_key || '');
  const platform = String(e.platform || '').toLowerCase();
  const priv = /^qq:private:(.+)$/.exec(key);
  if (priv) {
    const name = peerNames.get(key);
    return name ? `QQ私聊·${name}` : `QQ私聊·${priv[1]}`;
  }
  const group = /^qq:group:(.+)$/.exec(key);
  if (group) return `QQ群·${group[1]}`;
  if (platform === 'qzone' || key.startsWith('qzone:')) return 'QQ空间';
  if (platform === 'bili' || key.startsWith('bili:')) return 'B站';
  if (platform === 'qq') return 'QQ';
  return platform || '其它';
}

function outcomeLabel(outcome) {
  return outcome === 'ok' ? '成功'
    : outcome === 'failed' ? '失败'
      : outcome === 'skipped' ? '跳过'
        : outcome === 'unknown' ? '结果不明'
          : (String(outcome || '结果不明'));
}

export function createDiaryMaterials({ memory, maxChars = DIARY_MATERIALS_DEFAULT_MAX_CHARS } = {}) {
  if (!memory?.db) throw new Error('createDiaryMaterials 需要 memory 服务');
  const db = memory.db;

  function forDateSync(dateStr, ctx = {}) {
    const cfg = memory.memoryConfig?.() || {};
    const timeZone = ctx.timeZone || cfg.reminders?.timeZone || 'Asia/Shanghai';
    const { start, end } = dayRangeMs(dateStr, timeZone);
    const rawCap = Number(ctx.maxChars ?? maxChars);
    const cap = Number.isFinite(rawCap) && rawCap > 0 ? Math.trunc(rawCap) : DIARY_MATERIALS_DEFAULT_MAX_CHARS;

    // ① 当天事件：全量按时间正序，不用“最新 N 条”静默丢掉早上的记录，也不纳入导入数据。
    let dayEvents = [];
    try {
      dayEvents = db.prepare('SELECT * FROM events WHERE ts >= ? AND ts < ? ORDER BY ts ASC, id ASC')
        .all(start, end).map(parseEventRow).filter((e) => e && !isImportedEvent(e));
    } catch { dayEvents = []; }

    // 私聊场景的对方称呼：取当天该场景里非“我”的说话人名字。
    const peerNames = new Map();
    for (const e of dayEvents) {
      if (e.actor_role === 'self') continue;
      const key = String(e.scene_key || '');
      const name = oneLine(e.actor_name);
      if (key && name && !peerNames.has(key)) peerNames.set(key, name);
    }

    const eventActionTypes = new Set(MIRRORED_ACTION_TYPES);
    const eventLines = [];
    for (const e of dayEvents) {
      const actionType = oneLine(e.metadata?.actionType);
      if (actionType) eventActionTypes.add(actionType);
      if (e.kind === 'watch') eventActionTypes.add('bili_watch');
      if (e.kind === 'share') eventActionTypes.add('bili_share_video');
      const who = e.actor_role === 'self' ? '我' : (oneLine(e.actor_name) || oneLine(e.actor_id) || '某人');
      const rawText = oneLine(e.text) || oneLine(e.metadata?.summary) || '（无文字）';
      const body = truncateText(rawText, EVENT_TEXT_MAX);
      const tag = sceneLabel(e, peerNames);
      eventLines.push(`- ${hhmm(e.ts, timeZone)} [${tag}] ${who}：${body}`);
    }

    // ② 当天我的其它动作：只留事件时间线里没有体现的（例如提交意见、看图），不重复、不夹带内部回顾。
    let dayActions = [];
    try {
      dayActions = db.prepare('SELECT * FROM self_actions WHERE at >= ? AND at < ? ORDER BY at ASC, id ASC').all(start, end);
    } catch { dayActions = []; }
    const actionLines = [];
    for (const a of dayActions) {
      const type = String(a.action_type || '');
      if (!type || eventActionTypes.has(type) || INTERNAL_ACTION_TYPES.includes(type)) continue;
      const rawText = oneLine(a.content) || '（无文字）';
      const body = truncateText(rawText, ACTION_TEXT_MAX);
      const target = oneLine(a.target_name) ? ` → ${oneLine(a.target_name)}` : '';
      actionLines.push(`- ${hhmm(a.at, timeZone)} ${type}${target}（${outcomeLabel(a.outcome)}）：${body}`);
    }

    // ③ 当天到期的提醒（真正属于这一天的日期事件）。
    let reminders = [];
    try {
      reminders = db.prepare("SELECT title, text, kind, due_at FROM reminders WHERE status = 'active' AND due_at IS NOT NULL AND due_at >= ? AND due_at < ? ORDER BY due_at ASC, id ASC")
        .all(start, end);
    } catch { reminders = []; }
    const reminderLines = reminders.map((r) => {
      const title = oneLine(r.title) || oneLine(r.text) || oneLine(r.kind) || '提醒';
      return `- ${hhmm(r.due_at, timeZone)} ${truncateText(title, REMINDER_TEXT_MAX)}`;
    });

    if (!eventLines.length && !actionLines.length && !reminderLines.length) return '';

    const sections = [];
    if (eventLines.length) sections.push({ name: '时间线', title: `【${dateStr} 当天时间线】`, lines: eventLines });
    if (actionLines.length) sections.push({ name: '其他动作', title: `【${dateStr} 我的其他动作】`, lines: actionLines });
    if (reminderLines.length) sections.push({ name: '提醒', title: `【${dateStr} 的重要日子/提醒】`, lines: reminderLines });

    const scopeLine = `【记录范围】${dateStr}（${timeZone}）00:00–24:00；以下条目均来自这一天，不含其它日期的记忆、约定或话题摘要。`;
    const statLine = `统计：当天事件 ${eventLines.length} 条；当天其他动作 ${actionLines.length} 条；当天提醒 ${reminderLines.length} 条。`;

    function render(counts) {
      const parts = [scopeLine, statLine, ''];
      sections.forEach((s, idx) => {
        const n = counts[idx];
        if (n > 0) parts.push(s.title, ...s.lines.slice(0, n), '');
      });
      return parts.join('\n').trimEnd();
    }

    const counts = sections.map((s) => s.lines.length);
    let body = render(counts);
    if (body.length <= cap) return body;

    const warningFor = () => {
      const details = sections.map((s, idx) => {
        const total = s.lines.length;
        const included = counts[idx];
        return `${s.name}：纳入前 ${included}/${total} 条，未纳入 ${total - included} 条`;
      }).join('；');
      return `【素材不完整】受字数上限 ${cap} 字限制，当天原记录未能全部纳入（${details}）。未纳入的内容不要猜测或补写。`;
    };

    let warning = warningFor();
    // 预算不足时从最后一段开始整条回退（先牺牲提醒/其他动作，再牺牲时间线尾部），并逐条保留明确的缺口说明。
    while (body.length + 2 + warning.length > cap) {
      let idx = -1;
      for (let i = sections.length - 1; i >= 0; i -= 1) {
        if (counts[i] > 0) { idx = i; break; }
      }
      if (idx < 0) break;
      counts[idx] -= 1;
      body = render(counts);
      warning = warningFor();
    }
    return `${body}\n\n${warning}`;
  }

  return {
    async forDate(dateStr, ctx = {}) {
      return forDateSync(dateStr, ctx);
    },
  };
}
