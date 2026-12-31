// 时间与时区辅助纯函数。
//
// 纯函数、无网络、无文件读写，便于单测。

const FULLWIDTH_DIGITS = '０１２３４５６７８９';
const FULLWIDTH_COLONS = /[：]/g;

/** 只做文本归一化，不改变 6:00 / 06:00 的写法。 */
export function normalizeClockText(value) {
  return String(value ?? '')
    .trim()
    .replace(FULLWIDTH_COLONS, ':')
    .replace(/[０-９]/g, (ch) => String(FULLWIDTH_DIGITS.indexOf(ch)));
}

/**
 * 解析 HH:MM。allow24=true 时允许 24:00（只应给结束时间用）。
 * 非法返回 null（不静默变 0 点）。
 */
export function parseClock(value, { allow24 = false } = {}) {
  const text = normalizeClockText(value);
  const match = /^(\d{1,2}):(\d{1,2})$/.exec(text);
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (!Number.isInteger(h) || !Number.isInteger(m) || m < 0 || m > 59) return null;
  if (h === 24 && m === 0 && allow24) return 1440;
  if (h < 0 || h > 23) return null;
  return h * 60 + m;
}

/** 分钟 → HH:MM（24:00 保留为 24:00，便于显示结束边界）。 */
export function formatClock(minutes) {
  const total = Math.round(Number(minutes) || 0);
  if (total === 1440) return '24:00';
  const n = ((total % 1440) + 1440) % 1440;
  return `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
}

// ── 时区辅助（用 Intl 计算本地分钟与日期键，便于测试时注入任意时区）──────────

function tzParts(ms, timeZone) {
  const date = new Date(Number(ms) || 0);
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone || 'Asia/Shanghai',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    const get = (t) => fmt.formatToParts(date).find((p) => p.type === t)?.value ?? '';
    return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute') };
  } catch {
    return {
      year: String(date.getFullYear()).padStart(4, '0'),
      month: String(date.getMonth() + 1).padStart(2, '0'),
      day: String(date.getDate()).padStart(2, '0'),
      hour: String(date.getHours()).padStart(2, '0'),
      minute: String(date.getMinutes()).padStart(2, '0'),
    };
  }
}

/** 指定时区下的本地分钟数（0~1439）。 */
export function localMinutes(ms, timeZone = 'Asia/Shanghai') {
  const p = tzParts(ms, timeZone);
  const h = Number(p.hour) % 24;
  return h * 60 + Number(p.minute);
}

/** 指定时区下的日期键 YYYY-MM-DD。 */
export function dateKey(ms, timeZone = 'Asia/Shanghai') {
  const p = tzParts(ms, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}

/** 指定时区下的 HH:MM。 */
export function localClock(ms, timeZone = 'Asia/Shanghai') {
  const p = tzParts(ms, timeZone);
  return `${String(Number(p.hour) % 24).padStart(2, '0')}:${p.minute}`;
}
