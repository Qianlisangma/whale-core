// 鲸小汐核心 · 随机主动冲动概率纯函数（时段权重 × 沉默因子 × 基础频率）。

const DEFAULT_TZ = 'Asia/Shanghai';

function partsInZone(ms, timeZone) {
  const stamp = Number.isFinite(Number(ms)) ? Number(ms) : Date.now();
  const zones = [];
  if (typeof timeZone === 'string' && timeZone.trim()) zones.push(timeZone.trim());
  if (!zones.includes(DEFAULT_TZ)) zones.push(DEFAULT_TZ);
  for (const tz of zones) {
    try {
      const fmt = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      });
      const parts = fmt.formatToParts(new Date(stamp));
      const get = (type) => parts.find((p) => p.type === type)?.value ?? '0';
      return {
        hour: (Number(get('hour')) || 0) % 24,
        minute: Number(get('minute')) || 0,
      };
    } catch {}
  }
  const d = new Date(stamp);
  return { hour: d.getUTCHours(), minute: d.getUTCMinutes() };
}

/** 时段权重：早/午/晚高一些，下午低一些。 */
export function periodWeight(ms, timeZone = DEFAULT_TZ) {
  const p = partsInZone(ms, timeZone);
  const cur = p.hour * 60 + p.minute;
  if (cur >= 360 && cur < 540) return 1.4;    // 06:00–09:00
  if (cur >= 540 && cur < 720) return 1.0;    // 09:00–12:00
  if (cur >= 720 && cur < 840) return 1.25;   // 12:00–14:00
  if (cur >= 840 && cur < 1080) return 0.8;   // 14:00–18:00
  if (cur >= 1080 && cur < 1410) return 1.3;  // 18:00–23:30
  return 1.0;
}

/**
 * 单次 tick 触发“随机主动联系”的概率：1 - exp(-λ·Δt)。
 * λ = basePerDay/天 × 时段权重 × 沉默因子（沉默 1h 起逐步上升，7h 封顶 2 倍）。
 */
export function computeImpulseChance({
  now, tickSeconds, basePerDay, silenceMinutes = 0, timeZone = DEFAULT_TZ,
} = {}) {
  const base = Math.max(0, Number(basePerDay) || 0);
  if (!base) return 0;
  const silenceHours = Math.max(0, Number(silenceMinutes) || 0) / 60;
  const silenceFactor = 1 + Math.min(1, Math.max(0, (silenceHours - 1) / 6));
  const perDay = base * periodWeight(now, timeZone) * silenceFactor;
  const dt = Math.max(0, Number(tickSeconds) || 0) * 1000;
  const p = 1 - Math.exp(-(perDay / 86400000) * dt);
  return Math.min(0.999999, Math.max(0, p));
}
