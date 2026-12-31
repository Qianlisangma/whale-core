// 日记素材 provider：只读地从记忆库组装某一天的真实素材（L0 事件、自我行为、新增/提及记忆、约定、工作记忆摘要）。
import { parseDateKey, zonedTimeToMs, addDays } from '../diary/time.js';
import { formatDateTime, truncateText, safeJsonParse } from '../util.js';
import { parseMemoryRow, parseEventRow } from '../memory/core-utils.js';

function dayRangeMs(dateStr, timeZone) {
  const p = parseDateKey(dateStr);
  const start = zonedTimeToMs({ ...p, hour: 0, minute: 0, second: 0 }, timeZone);
  const np = parseDateKey(addDays(dateStr, 1));
  const end = zonedTimeToMs({ ...np, hour: 0, minute: 0, second: 0 }, timeZone);
  return { start, end };
}

export function createDiaryMaterials({ memory, maxChars = 30000 } = {}) {
  if (!memory?.db) throw new Error('createDiaryMaterials 需要 memory 服务');
  const db = memory.db;

  return {
    async forDate(dateStr, ctx = {}) {
      const cfg = memory.memoryConfig();
      const timeZone = ctx.timeZone || cfg.reminders.timeZone || 'Asia/Shanghai';
      const { start, end } = dayRangeMs(dateStr, timeZone);
      const sections = [];

      // L0 当天事件（压成大事记）
      try {
        const events = memory.listEvents({ since: start, until: end - 1, limit: 400 }).reverse();
        if (events.length) {
          const lines = events.map((e) => {
            const t = formatDateTime(e.ts, timeZone).slice(11, 16);
            const who = e.actor_name || e.actor_id || '某人';
            const selfTag = e.actor_id === '__self__' || e.metadata?.actorRole === 'self' ? '（我）' : '';
            const text = truncateText(String(e.text || '').replace(/\s+/g, ' '), 160);
            return `- ${t} ${who}${selfTag}：${text}`;
          });
          sections.push(`【当天发生的事（原始事件摘要）】\n${lines.join('\n')}`);
        }
      } catch {}

      // 自己做过的事（self_actions）
      try {
        const acts = memory.listSelfActions({ since: start, until: end - 1, limit: 100 }).reverse();
        if (acts.length) {
          const lines = acts.map((a) => {
            const t = formatDateTime(a.at, timeZone).slice(11, 16);
            const who = a.target_name ? ` → ${a.target_name}` : '';
            const outcome = a.outcome === 'ok' ? '成功' : a.outcome === 'failed' ? '失败' : a.outcome === 'unknown' ? '结果不明' : a.outcome === 'skipped' ? '跳过' : a.outcome;
            return `- ${t} ${a.action_type}${who}（${outcome}）：${truncateText(String(a.content || '').replace(/\s+/g, ' '), 120)}`;
          });
          sections.push(`【我自己做过的事】\n${lines.join('\n')}`);
        }
      } catch {}

      // 当天新增/被提及的记忆
      try {
        const rows = db.prepare('SELECT * FROM memories WHERE (created_at >= ? AND created_at < ?) OR (updated_at >= ? AND updated_at < ?) ORDER BY updated_at ASC LIMIT 120')
          .all(start, end, start, end).map(parseMemoryRow);
        if (rows.length) {
          const lines = rows.map((m) => {
            const kind = { fact: '事实', episode: '经历', promise: '约定', lexicon: '黑话', anchor: '里程碑' }[m.kind] || m.kind;
            const note = m.bank === 'permanent' ? '（永久）' : '';
            return `- [${kind}${note}] ${m.title}：${truncateText(String(m.content || '').replace(/\s+/g, ' '), 140)}`;
          });
          sections.push(`【当天新增或被提到的记忆】\n${lines.join('\n')}`);
        }
      } catch {}

      // 未完成的约定
      try {
        const promises = db.prepare("SELECT * FROM memories WHERE kind = 'promise' AND status = 'active' ORDER BY updated_at DESC LIMIT 30").all().map(parseMemoryRow)
          .filter((m) => m.details?.status === 'open');
        if (promises.length) {
          const lines = promises.map((m) => `- ${m.title}${m.details?.dueAt ? `（截止 ${formatDateTime(Number(m.details.dueAt), timeZone).slice(0, 10)}）` : ''}`);
          sections.push(`【还没了结的约定】\n${lines.join('\n')}`);
        }
      } catch {}

      // 工作记忆摘要（可选）
      if (ctx.includeWorkingMemory !== false) {
        try {
          const rows = db.prepare('SELECT scene_key, title, summary, topics_json FROM working_states WHERE last_activity_at >= ? AND last_activity_at < ? AND archived = 0 ORDER BY last_activity_at ASC LIMIT 20')
            .all(start, end);
          const lines = [];
          for (const r of rows) {
            if (!r.summary) continue;
            const topics = safeJsonParse(r.topics_json, []).map((t) => (typeof t === 'string' ? t : t?.text)).filter(Boolean).slice(0, 3).join('、');
            lines.push(`- ${r.title || r.scene_key}：${truncateText(String(r.summary).replace(/\s+/g, ' '), 160)}${topics ? `（话题：${topics}）` : ''}`);
          }
          if (lines.length) sections.push(`【当天聊过的话题摘要】\n${lines.join('\n')}`);
        } catch {}
      }

      // 当日提醒（若 reminders 已生成）
      try {
        const reminders = db.prepare('SELECT title, text, kind FROM reminders WHERE status = ? AND due_at >= ? AND due_at < ? LIMIT 10').all('active', start, end);
        if (reminders.length) sections.push(`【今天的重要日子/提醒】\n${reminders.map((r) => `- ${r.title || r.text || r.kind}`).join('\n')}`);
      } catch {}

      if (!sections.length) return '';
      const text = sections.join('\n\n');
      const cap = Number(ctx.maxChars) || Number(maxChars) || 30000;
      return text.length > cap ? `${text.slice(0, Math.max(0, cap - 1))}…` : text;
    },
  };
}
