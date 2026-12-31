// B站自由作息：每天一次“今天想不想看”骰子 + 时段内骰子决定可看视频数。
//
// 两种排程：
//   windows  ：详细时段列表 [{start:'12:00',end:'14:00'}, ...]，支持跨午夜、24:00 结束；
//   interval ：简单循环，从 intervalStart 起每隔 intervalHours 小时为一个时段，直到 intervalEnd。
// 规则：
//   · 每天第一次 tick 掷 dailySkipChance：命中→今天完全不看；默认 0（100% 看）。
//   · 进入一个时段，只在该时段第一次需要时掷一次骰子：整数 [diceMin, diceMax]，即本时段可看视频额度。
//   · 每个时段最多唤醒一次；额度由 bili_watch 逐条扣，不看/少看是她的自由，但不能超看。
//   · 每日 planned 总额受 maxVideosPerDay 限制（0=不限）；预算用完不补醒来。
import fs from 'node:fs';
import path from 'node:path';
import { BILI_DEFAULTS } from './defaults.js';
import { parseClock, formatClock, localMinutes, dateKey } from './time.js';

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(Math.min(max, Math.max(min, n)));
}
function clampNum(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
function bool(v, fallback) { return v === undefined || v === null ? fallback : v !== false; }

function displayEnd(endMin) { return endMin > 1440 ? formatClock(endMin - 1440) : formatClock(endMin); }

export function normalizeRoutineConfig(raw = {}) {
  const d = BILI_DEFAULTS.routine;
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const windows = [];
  for (const w of (Array.isArray(r.windows) ? r.windows : d.windows)) {
    if (Array.isArray(w)) {
      // 也接受 ['12:00','14:00'] 的简写
      const [s, e] = w;
      const startMin = parseClock(s);
      let endMin = parseClock(e, { allow24: true });
      if (startMin == null || endMin == null) continue;
      if (endMin <= startMin) { if (endMin === 0) endMin = 1440; else endMin += 1440; }
      if (endMin === startMin) continue;
      windows.push({ start: formatClock(startMin), end: displayEnd(endMin), startMin, endMin, label: `${formatClock(startMin)}–${displayEnd(endMin)}` });
      continue;
    }
    if (!w || typeof w !== 'object') continue;
    const startMin = parseClock(w.start);
    let endMin = parseClock(w.end, { allow24: true });
    if (startMin == null || endMin == null || startMin >= 1440) continue;
    if (endMin <= startMin) { if (endMin === 0) endMin = 1440; else endMin += 1440; }
    if (endMin === startMin) continue;
    windows.push({ start: formatClock(startMin), end: displayEnd(endMin), startMin, endMin, label: `${formatClock(startMin)}–${displayEnd(endMin)}` });
  }
  // 去重并按开始时间排序
  const uniq = [...new Map(windows.map((w) => [`${w.startMin}-${w.endMin}`, w])).values()].sort((a, b) => a.startMin - b.startMin);
  const fallbackWindows = d.windows.map((w) => ({ ...w, startMin: parseClock(w.start), endMin: parseClock(w.end, { allow24: true }) })).map((w) => ({ ...w, label: `${w.start}–${w.end}` }));

  let intervalStartMin = parseClock(r.intervalStart, { allow24: false });
  let intervalEndMin = parseClock(r.intervalEnd, { allow24: true });
  if (intervalStartMin == null || intervalEndMin == null || intervalEndMin <= intervalStartMin) {
    intervalStartMin = parseClock(d.intervalStart);
    intervalEndMin = parseClock(d.intervalEnd, { allow24: true });
  }
  const diceMin = clampInt(r.diceMin, d.diceMin, 0, 50);
  const diceMax = Math.max(diceMin, clampInt(r.diceMax, d.diceMax, 0, 50));
  const scheduleMode = ['windows', 'interval'].includes(r.scheduleMode) ? r.scheduleMode : d.scheduleMode;
  const dailySkipChance = clampNum(r.dailySkipChance, d.dailySkipChance, 0, 1);
  return {
    enabled: bool(r.enabled, d.enabled),
    dailySkipChance,
    scheduleMode,
    windows: uniq.length ? uniq : fallbackWindows,
    intervalHours: clampInt(r.intervalHours, d.intervalHours, 1, 24),
    intervalStart: formatClock(intervalStartMin),
    intervalEnd: formatClock(intervalEndMin),
    intervalStartMin,
    intervalEndMin,
    diceMin, diceMax,
    maxVideosPerDay: clampInt(r.maxVideosPerDay, d.maxVideosPerDay, 0, 500),
    graceMinutes: clampInt(r.graceMinutes, d.graceMinutes, 0, 180),
    candidatesPerWake: clampInt(r.candidatesPerWake, d.candidatesPerWake, 1, 20),
  };
}

/** 当前时刻落在哪个作息时段；没有返回 null。 */
export function findActivePeriod(routineCfg, nowMs, timeZone = 'Asia/Shanghai') {
  const cfg = routineCfg || {};
  const nowMin = localMinutes(nowMs, timeZone);
  const dk = dateKey(nowMs, timeZone);
  if (cfg.scheduleMode === 'interval') {
    const start = Number(cfg.intervalStartMin);
    const end = Number(cfg.intervalEndMin);
    const step = Math.max(1, Number(cfg.intervalHours) || 1) * 60;
    if (!(nowMin >= start && nowMin < end)) return null;
    const k = Math.floor((nowMin - start) / step);
    const ps = start + k * step;
    const pe = Math.min(ps + step, end);
    return {
      key: `${dk}:${formatClock(ps)}`, day: dk, startMin: ps, endMin: pe,
      label: `${formatClock(ps)}–${formatClock(pe)}`, remainingMin: pe - nowMin, endsAt: nowMs + (pe - nowMin) * 60000,
      start: formatClock(ps), end: formatClock(pe),
    };
  }
  for (const w of cfg.windows || []) {
    const start = Number(w.startMin);
    const end = Number(w.endMin);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    if (end <= 1440) {
      if (nowMin >= start && nowMin < end) {
        return {
          key: `${dk}:${formatClock(start)}`, day: dk, startMin: start, endMin: end,
          label: w.label || `${formatClock(start)}–${formatClock(end)}`, remainingMin: end - nowMin, endsAt: nowMs + (end - nowMin) * 60000,
          start: w.start, end: w.end,
        };
      }
    } else {
      const endToday = end - 1440;
      if (nowMin >= start) {
        return {
          key: `${dk}:${formatClock(start)}`, day: dk, startMin: start, endMin: end,
          label: w.label || `${formatClock(start)}–${displayEnd(end)}`, remainingMin: end - nowMin, endsAt: nowMs + (end - nowMin) * 60000,
          start: w.start, end: w.end,
        };
      }
      if (nowMin < endToday) {
        const prevDk = dateKey(nowMs - 86400000, timeZone);
        return {
          key: `${prevDk}:${formatClock(start)}`, day: prevDk, startMin: start - 1440, endMin: endToday,
          label: w.label || `${formatClock(start)}–${displayEnd(end)}`, remainingMin: endToday - nowMin, endsAt: nowMs + (endToday - nowMin) * 60000,
          start: w.start, end: w.end,
        };
      }
    }
  }
  return null;
}

function emptyState() {
  return { version: 1, day: '', skipRolled: false, skipped: false, skipDice: null, skipChance: null, periods: {}, watchedTotal: 0, lastTickAt: 0, updatedAt: 0, keywordCursor: 0 };
}

function normPeriod(p) {
  if (!p || typeof p !== 'object') return null;
  return {
    planned: Math.max(0, Math.round(Number(p.planned) || 0)),
    watched: Math.max(0, Math.round(Number(p.watched) || 0)),
    rolledAt: Number(p.rolledAt) || 0,
    wakeStartedAt: Number(p.wakeStartedAt) || 0,
    label: String(p.label || ''),
    endsAt: Number(p.endsAt) || 0,
  };
}

export function createRoutineManager({ cfg = {}, file = '', now = () => Date.now(), random = Math.random, log = null } = {}) {
  const routineCfg = cfg.routine || normalizeRoutineConfig();
  const timeZone = cfg.timeZone || 'Asia/Shanghai';
  const ledgerFile = file || path.join(cfg.roleStateDir || cfg.stateDir || '.', 'routine-state.json');
  let state = null;

  function load() {
    if (state) return state;
    try {
      const raw = JSON.parse(fs.readFileSync(ledgerFile, 'utf8').replace(/^\uFEFF/, ''));
      state = emptyState();
      if (raw && typeof raw === 'object') {
        state.day = String(raw.day || '');
        state.skipRolled = raw.skipRolled === true;
        state.skipped = raw.skipped === true;
        state.skipDice = raw.skipDice === null || raw.skipDice === undefined ? null : Number(raw.skipDice);
        state.skipChance = raw.skipChance === null || raw.skipChance === undefined ? null : Number(raw.skipChance);
        state.watchedTotal = Math.max(0, Math.round(Number(raw.watchedTotal) || 0));
        state.lastTickAt = Number(raw.lastTickAt) || 0;
        state.updatedAt = Number(raw.updatedAt) || 0;
        state.keywordCursor = Math.max(0, Math.round(Number(raw.keywordCursor) || 0));
        if (raw.periods && typeof raw.periods === 'object') {
          for (const [k, v] of Object.entries(raw.periods)) {
            const p = normPeriod(v);
            if (p && /^\d{4}-\d{2}-\d{2}:\d{2}:\d{2}$/.test(k)) state.periods[k] = p;
          }
        }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        try { fs.copyFileSync(ledgerFile, `${ledgerFile}.corrupt-${Date.now()}`); } catch {}
        log?.(`[bili][routine] 状态损坏，重新开始：${error?.message || error}`);
      }
      state = emptyState();
    }
    return state;
  }

  function save() {
    const st = load();
    st.updatedAt = now();
    fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
    const tmp = `${ledgerFile}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(st, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, ledgerFile);
  }

  function ensureDay(at = now()) {
    const st = load();
    const dk = dateKey(at, timeZone);
    if (st.day !== dk) {
      // 换天重置作息/骰子，但保留关键词轮换游标：跨天接着轮，避免第二天又从同一个词开始。
      const keepCursor = Math.max(0, Math.round(Number(st.keywordCursor) || 0));
      state = { ...emptyState(), day: dk, keywordCursor: keepCursor };
      save();
    }
    return state;
  }

  function rollDie() {
    const min = routineCfg.diceMin;
    const max = routineCfg.diceMax;
    if (max <= min) return min;
    const r = Math.min(0.999999999, Math.max(0, Number(random()) || 0));
    return min + Math.floor(r * (max - min + 1));
  }

  /** 每天只掷一次“今天想不想看”；skipChance=0 不消耗随机数，直接决定看。 */
  function ensureDailyDecision(at = now(), forceRandom = null) {
    const st = ensureDay(at);
    if (st.skipRolled) return { rolled: false, skipped: st.skipped, dice: st.skipDice, chance: st.skipChance, day: st.day };
    const chance = routineCfg.dailySkipChance;
    let dice = 0;
    let skipped = false;
    if (chance >= 1) { dice = 0; skipped = true; }
    else if (chance > 0) {
      const rnd = typeof forceRandom === 'function' ? forceRandom : random;
      dice = Math.min(0.999999999, Math.max(0, Number(rnd()) || 0));
      skipped = dice < chance;
    }
    st.skipRolled = true;
    st.skipped = skipped;
    st.skipDice = dice;
    st.skipChance = chance;
    save();
    log?.(`[bili][routine] ${st.day} 今日看视频骰：chance=${chance} dice=${dice} → ${skipped ? '今天不看' : '今天会看'}`);
    return { rolled: true, skipped, dice, chance, day: st.day };
  }

  function plannedBefore(key) {
    const st = load();
    return Object.entries(st.periods).filter(([k]) => k !== key).reduce((sum, [, p]) => sum + (Number(p.planned) || 0), 0);
  }

  function findRecentPeriod(at) {
    const st = load();
    const grace = Math.max(0, Number(routineCfg.graceMinutes) || 0) * 60000;
    const cands = Object.entries(st.periods)
      .filter(([, p]) => p.wakeStartedAt && p.endsAt && at <= p.endsAt + grace)
      .sort((a, b) => b[1].endsAt - a[1].endsAt);
    if (!cands.length) return null;
    const [key, p] = cands[0];
    return { key, ...p, remainingMin: Math.max(0, (p.endsAt - at) / 60000), recent: true };
  }

  /** 找到当前时段并保证已掷过骰子；可选是否掷。 */
  function getPeriodState(at = now(), { roll = true } = {}) {
    const st = ensureDay(at);
    if (st.skipped) return null;
    const active = findActivePeriod(routineCfg, at, timeZone);
    if (!active) {
      const recent = findRecentPeriod(at);
      return recent ? { ...recent } : null;
    }
    let p = st.periods[active.key];
    if (!p) {
      const die = roll ? rollDie() : 0;
      let planned = die;
      if (routineCfg.maxVideosPerDay > 0) {
        const left = Math.max(0, routineCfg.maxVideosPerDay - plannedBefore(active.key));
        planned = Math.min(die, left);
      }
      p = st.periods[active.key] = { planned, watched: 0, rolledAt: roll ? at : 0, wakeStartedAt: 0, label: active.label, endsAt: active.endsAt, rawDie: die };
      if (roll) {
        save();
        log?.(`[bili][routine] 时段 ${active.label} 骰子=${die}（范围 ${routineCfg.diceMin}~${routineCfg.diceMax}，每日上限截断后 ${planned}）`);
      }
    } else if (!p.rolledAt && roll) {
      p.rolledAt = at;
      p.endsAt = active.endsAt;
      save();
    }
    return { ...p, ...active, planned: p.planned, watched: p.watched, key: active.key };
  }

  function block(code, error, extra = {}) { return { ok: false, code, error, ...extra }; }

  /** 工具层：看视频前检查作息额度（不扣次数）。 */
  function beforeWatch(at = now()) {
    if (routineCfg.enabled === false) return { ok: true, enforced: false };
    const daily = ensureDailyDecision(at);
    if (daily.skipped) return block('BILI_ROUTINE_DAILY_SKIP', '今天掷到“不想看视频”，自由作息关闭了今日观看额度。', { daySkipped: true, dice: daily.dice, chance: daily.chance });
    const st = load();
    if (st.day !== dateKey(at, timeZone)) return block('BILI_ROUTINE_OUTSIDE_PERIOD', '当前不在作息时段内', {});
    const p = getPeriodState(at, { roll: true });
    if (!p) return block('BILI_ROUTINE_OUTSIDE_PERIOD', '当前不在作息时段内；等下一个时段再逛。');
    if (p.planned <= 0) return block('BILI_ROUTINE_NO_QUOTA', '本时段骰子结果是 0 条，没抽到看视频额度。', { period: p.label, planned: 0 });
    if (p.watched >= p.planned) return block('BILI_ROUTINE_QUOTA_EXCEEDED', `本时段最多 ${p.planned} 条，已经看完额度；剩下时间自由活动，但不能再刷。`, { period: p.label, planned: p.planned, watched: p.watched });
    return { ok: true, enforced: true, periodKey: p.key, period: p.label, planned: p.planned, watched: p.watched, remaining: p.planned - p.watched, endsAt: p.endsAt };
  }

  /** 工具层：成功看完一条后扣额度并落盘。 */
  function consumeWatch(at = now()) {
    const chk = beforeWatch(at);
    if (!chk.ok) return chk;
    if (chk.enforced === false) return { ...chk, consumed: false };
    const st = ensureDay(at);
    const p = st.periods[chk.periodKey];
    if (!p) return block('BILI_ROUTINE_OUTSIDE_PERIOD', '当前不在作息时段内');
    p.watched += 1;
    st.watchedTotal = (Number(st.watchedTotal) || 0) + 1;
    st.lastTickAt = Math.max(Number(st.lastTickAt) || 0, at);
    save();
    return { ...chk, consumed: true, watched: p.watched, remaining: Math.max(0, p.planned - p.watched) };
  }

  function status(at = now()) {
    const st = ensureDay(at);
    const active = findActivePeriod(routineCfg, at, timeZone);
    const p = active ? st.periods[active.key] || null : findRecentPeriod(at);
    const nowMin = localMinutes(at, timeZone);
    let next = null;
    const candidates = [];
    if (routineCfg.scheduleMode === 'interval') {
      const step = routineCfg.intervalHours * 60;
      const end = routineCfg.intervalEndMin;
      for (let s = routineCfg.intervalStartMin; s < end; s += step) candidates.push({ start: s, end: Math.min(s + step, end) });
    } else {
      for (const w of routineCfg.windows) {
        candidates.push({ start: w.startMin, end: w.endMin > 1440 ? w.endMin - 1440 : w.endMin });
        if (w.endMin > 1440) candidates.push({ start: -1440 + w.startMin, end: w.endMin - 1440 });
      }
    }
    for (const c of candidates) {
      if (c.start > nowMin) { next = { startMin: c.start, inMinutes: c.start - nowMin, label: `${formatClock(c.start)}–${formatClock(c.end)}` }; break; }
    }
    return {
      enabled: routineCfg.enabled,
      mode: routineCfg.scheduleMode,
      timeZone,
      day: st.day,
      localTime: `${String(Math.floor(nowMin / 60)).padStart(2, '0')}:${String(nowMin % 60).padStart(2, '0')}`,
      dailySkipChance: routineCfg.dailySkipChance,
      skipRolled: st.skipRolled,
      skippedToday: st.skipped,
      skipDice: st.skipDice,
      diceMin: routineCfg.diceMin,
      diceMax: routineCfg.diceMax,
      maxVideosPerDay: routineCfg.maxVideosPerDay,
      watchedToday: st.watchedTotal,
      current: p ? { period: p.label || active?.label || '', planned: p.planned, watched: p.watched, remaining: Math.max(0, (p.planned || 0) - (p.watched || 0)), rolled: Boolean(p.rolledAt || p.planned !== undefined), woken: Boolean(p.wakeStartedAt), endsAt: p.endsAt || 0, recent: !active } : null,
      next,
      periodsToday: Object.entries(st.periods).map(([key, v]) => ({ key, ...v })),
    };
  }

  return {
    config: routineCfg, file: ledgerFile, load, save, ensureDay, ensureDailyDecision, rollDie,
    findActivePeriod: (at = now()) => findActivePeriod(routineCfg, at, timeZone),
    getPeriodState, beforeWatch, consumeWatch, status,
    get state() { return load(); },
  };
}

export default createRoutineManager;
