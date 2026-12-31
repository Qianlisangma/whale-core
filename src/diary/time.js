// 日记模块的时区 / 调度时间计算（零依赖，基于 Intl）。
// 约定：日期键 dateStr / dateKey 一律是 YYYY-MM-DD（按配置时区的本地日期）。

const pad2 = (n) => String(n).padStart(2, '0');

/** 严格解析 YYYY-MM-DD（校验是真实存在的日历日期），非法则抛错。 */
export function parseDateKey(dateStr) {
  if (typeof dateStr !== 'string') {
    throw new TypeError(`日期必须是 YYYY-MM-DD 字符串：${JSON.stringify(dateStr)}`);
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) throw new RangeError(`日期格式必须是 YYYY-MM-DD：${JSON.stringify(dateStr)}`);
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    throw new RangeError(`不存在的日期：${JSON.stringify(dateStr)}`);
  }
  return { year, month, day };
}

export function isValidDateKey(dateStr) {
  try {
    parseDateKey(dateStr);
    return true;
  } catch {
    return false;
  }
}

/** 日历日期加减（用 UTC 正午避免任何时区/夏令时影响）。 */
export function addDays(dateStr, days) {
  const { year, month, day } = parseDateKey(dateStr);
  const dt = new Date(Date.UTC(year, month - 1, day + Math.trunc(Number(days) || 0)));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

/** 某时刻在指定时区的年月日时分秒。 */
export function getZonedParts(ms, timeZone = 'Asia/Shanghai') {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = {};
  for (const p of fmt.formatToParts(new Date(ms))) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value);
  }
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour % 24,
    minute: parts.minute,
    second: parts.second,
  };
}

function zoneOffsetMs(ms, timeZone) {
  const p = getZonedParts(ms, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/**
 * 把“指定时区的墙上时间”换算成 UTC 毫秒。
 * 说明：用两次偏移迭代处理夏令时（对 Asia/Shanghai 这类固定偏移时区一次即准）。
 */
export function zonedTimeToMs({ year, month, day, hour = 0, minute = 0, second = 0 }, timeZone = 'Asia/Shanghai') {
  const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  let ms = wallAsUtc - zoneOffsetMs(wallAsUtc, timeZone);
  const ms2 = wallAsUtc - zoneOffsetMs(ms, timeZone);
  if (ms2 !== ms) ms = wallAsUtc - zoneOffsetMs(ms2, timeZone);
  return ms;
}

/** 某时刻在指定时区的日期键 YYYY-MM-DD。 */
export function todayInZone(ms, timeZone = 'Asia/Shanghai') {
  const p = getZonedParts(ms, timeZone);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
}

/** 某一天（按配置时区）的定时时刻（UTC 毫秒）。 */
export function scheduledMsForDate(dateStr, timeText = '23:00', timeZone = 'Asia/Shanghai') {
  const { year, month, day } = parseDateKey(dateStr);
  const [hour, minute] = String(timeText).split(':').map(Number);
  return zonedTimeToMs({ year, month, day, hour, minute, second: 0 }, timeZone);
}

/** 严格晚于 nowMs 的下一次定时时刻（今天未到点用今天，否则用明天）。 */
export function nextScheduledMs(nowMs, timeText = '23:00', timeZone = 'Asia/Shanghai') {
  const today = todayInZone(nowMs, timeZone);
  const todayTarget = scheduledMsForDate(today, timeText, timeZone);
  if (todayTarget > nowMs) return todayTarget;
  return scheduledMsForDate(addDays(today, 1), timeText, timeZone);
}
