// 人设成长 / 关系层：证据热度数学（纯函数，无副作用，便于单测）。
// 统一引擎：贡献 = b × 0.5^(距今天数 / 半衰期)；H = Σ正面贡献 − Σ反面贡献（不低于 0）；S = H / (H + K)。
import { clamp } from '../util.js';

export const DAY_MS = 86400000;

/** 0.5^(ageDays / halfLifeDays)；半衰期非法时按 0 衰尽处理。 */
export function decayFactor(ageDays, halfLifeDays) {
  const age = Math.max(0, Number(ageDays) || 0);
  const t = Number(halfLifeDays);
  if (!Number.isFinite(t) || t <= 0) return 0;
  return 0.5 ** (age / t);
}

/** 强度 S = H / (H + K)，恒在 0~1（H=K 时 0.5，趋近 1 但不到 1）。 */
export function strengthFromHeat(heat, k) {
  const h = Math.max(0, Number(heat) || 0);
  const kk = Math.max(0, Number(k) || 0);
  const denom = h + kk;
  if (!(denom > 0)) return 0;
  return clamp(h / denom, 0, 1);
}

/**
 * 单条证据对热度的带符号贡献。
 * locked=true 且 respectLocked=true 时视为“锁定不衰减”（主人明说）。
 */
export function contributionOf(entry, { now, halfLifeDays, respectLocked = true } = {}) {
  const at = Number(entry?.at);
  const nowMs = Number(now);
  const ageDays = Number.isFinite(at) && Number.isFinite(nowMs) ? Math.max(0, (nowMs - at) / DAY_MS) : 0;
  const frozen = respectLocked && Boolean(entry?.locked);
  const factor = frozen ? 1 : decayFactor(ageDays, halfLifeDays);
  const b = Math.abs(Number(entry?.b));
  const sign = Number(entry?.sign) < 0 ? -1 : 1;
  if (!Number.isFinite(b)) return 0;
  return sign * b * factor;
}

/** 返回 { positiveHeat, negativeHeat, heat }，heat 已做不低于 0 截断。 */
export function heatBreakdown(entries, { now, halfLifeDays, respectLocked = true } = {}) {
  let positiveHeat = 0;
  let negativeHeat = 0;
  for (const ev of entries || []) {
    const c = contributionOf(ev, { now, halfLifeDays, respectLocked });
    if (c >= 0) positiveHeat += c;
    else negativeHeat += -c;
  }
  return { positiveHeat, negativeHeat, heat: Math.max(0, positiveHeat - negativeHeat) };
}

/** 只要 H（方便手算测试）。 */
export function computeHeat(entries, opts) {
  return heatBreakdown(entries, opts).heat;
}

/**
 * 情绪温度：warmth = (Hp − Hn) / (Hp + Hn + K)，范围 −1~+1。
 */
export function warmthFromHeat(positiveHeat, negativeHeat, k) {
  const hp = Math.max(0, Number(positiveHeat) || 0);
  const hn = Math.max(0, Number(negativeHeat) || 0);
  const kk = Math.max(0, Number(k) || 0);
  const denom = hp + hn + kk;
  if (!(denom > 0)) return 0;
  return clamp((hp - hn) / denom, -1, 1);
}
