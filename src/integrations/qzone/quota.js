// 出处：移植自 dsh-qzone-agent 的 src/quota.js（MIT License；原版权归 dsh-qzone-agent contributors 所有）。
// 配额与间隔：程序层的硬约束，不依赖提示词里模型的自觉。
import { dateKey } from './policy.js';

export function emptyQuota() {
  return {
    feeds: { total: 0, byDay: {}, lastAt: 0 },
    replies: { total: 0, byDay: {}, lastAt: 0 },
  };
}

/**
 * 检查某类动作（feeds=评论说说，replies=回复评论）此刻能否发送。
 * 能发返回 null；不能发返回 { reason, message, retryAfterMs? }。
 */
export function quotaBlock(modeCfg, modeStat, nowMs, timeZone = 'Asia/Shanghai') {
  const st = modeStat || {};
  const maxTotal = Number(modeCfg?.maxTotal) || 0;
  const total = Number(st.total) || 0;
  if (maxTotal > 0 && total >= maxTotal) {
    return { reason: 'maxTotal', message: `累计额度已用完（${total}/${maxTotal}）` };
  }
  const today = dateKey(nowMs, timeZone);
  const usedToday = Number(st.byDay?.[today]) || 0;
  const maxPerDay = Number(modeCfg?.maxPerDay) || 0;
  if (maxPerDay > 0 && usedToday >= maxPerDay) {
    return { reason: 'maxPerDay', message: `今日额度已用完（${usedToday}/${maxPerDay}）` };
  }
  const minInterval = Number(modeCfg?.minIntervalMs) || 0;
  const last = Number(st.lastAt) || 0;
  if (minInterval > 0 && last > 0) {
    const gap = nowMs - last;
    if (gap < minInterval) {
      const retryAfterMs = minInterval - gap;
      return {
        reason: 'minInterval',
        retryAfterMs,
        message: `距上次操作太近，还要等约 ${Math.ceil(retryAfterMs / 1000)} 秒（两次至少隔 ${Math.round(minInterval / 1000)} 秒）`,
      };
    }
  }
  return null;
}

export function recordQuota(modeStat, nowMs, timeZone = 'Asia/Shanghai') {
  const st = modeStat || {};
  st.total = (Number(st.total) || 0) + 1;
  st.byDay = st.byDay && typeof st.byDay === 'object' ? st.byDay : {};
  const key = dateKey(nowMs, timeZone);
  st.byDay[key] = (Number(st.byDay[key]) || 0) + 1;
  st.lastAt = nowMs;
  return st;
}

export function quotaView(cfg, quota, nowMs, timeZone = 'Asia/Shanghai') {
  const today = dateKey(nowMs, timeZone);
  const viewOne = (modeCfg, st) => {
    const s = st || {};
    const usedToday = Number(s.byDay?.[today]) || 0;
    const usedTotal = Number(s.total) || 0;
    const lastAt = Number(s.lastAt) || 0;
    const minIntervalMs = Number(modeCfg?.minIntervalMs) || 0;
    const block = quotaBlock(modeCfg, s, nowMs, timeZone);
    const nextAllowedAt = block?.reason === 'minInterval' ? lastAt + minIntervalMs : (block ? null : nowMs);
    return {
      date: today,
      usedToday,
      maxPerDay: Number(modeCfg?.maxPerDay) || 0,
      usedTotal,
      maxTotal: Number(modeCfg?.maxTotal) || 0,
      minIntervalMs,
      lastAt,
      canSendNow: !block,
      nextAllowedAt,
      block: block?.message || null,
    };
  };
  return {
    feeds: viewOne(cfg.feeds, quota?.feeds),
    replies: viewOne(cfg.replies, quota?.replies),
  };
}

/** 给唤醒提示/状态用的紧凑文本。 */
export function quotaLine(quota, nowMs = Date.now()) {
  const part = (label, q) => {
    const day = `${q.usedToday}/${q.maxPerDay || '∞'}`;
    if (!q.canSendNow) {
      const extra = q.nextAllowedAt && q.nextAllowedAt > nowMs ? `，约 ${Math.ceil((q.nextAllowedAt - nowMs) / 1000)} 秒后可发` : '';
      return `${label} ${day}（暂不可发：${q.block}${extra}）`;
    }
    return `${label} ${day}`;
  };
  return `${part('评论说说', quota.feeds)}；${part('回复评论', quota.replies)}`;
}
