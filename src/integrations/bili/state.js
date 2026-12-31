// B站本地账本与运行状态：每日次数计数器、观看/评分历史、分享判重、生物钟调度状态。
//
// 只是普通文件（JSON）+ 原子写；不含凭据、不是 token 计费/管钱模块。
// 默认位置：`<roleStateDir>/bili-state.json`（未传 roleDir 时即 `<dataDir>/state/bili/bili-state.json`）。
// 损坏时的策略：备份坏文件为 `*.corrupt-<ts>` 后从空状态开始，但在下一次成功保存前
// 额度闸按「状态未知」拒绝（fail-closed，避免坏文件被当成 0 次用过）。
import fs from 'node:fs';
import path from 'node:path';

export const BILI_STATE_VERSION = 1;

export const QUOTA_KINDS = Object.freeze([
  'comment', 'reply', 'dynamic', 'share', 'favorite', 'like', 'coin', 'dm', 'danmaku',
]);

const QUOTA_FIELD = Object.freeze({
  comment: 'commentDaily',
  reply: 'replyDaily',
  dynamic: 'dynamicDaily',
  share: 'shareDaily',
  favorite: 'favoriteDaily',
  like: 'likeDaily',
  coin: 'coinDaily',
  dm: 'dmDaily',
  danmaku: 'danmakuDaily',
});

export function emptyBiliState() {
  return {
    version: BILI_STATE_VERSION,
    quota: { byDay: {} },
    watch: [],          // [{ bvid, title, up, score, reason, quote, at }]
    seenVideos: {},     // bvid -> at（调度器选题去重）
    favorites: {},      // bvid -> at（本模块收藏过的）
    rewards: {},        // bvid -> { score, firstAt, lastAt, actions:{comment,owner,dynamic} }（评分分档幂等账）
    scheduler: {
      day: '',          // YYYY-MM-DD（本地时区）
      wakes: 0,
      skips: 0,
      attemptsByWindow: {},
      lastWakeAt: 0,
      lastTickAt: 0,
    },
    lastUpdatedAt: 0,
  };
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export function normalizeBiliState(raw) {
  const base = emptyBiliState();
  if (!isPlainObject(raw)) return base;
  const st = base;
  st.version = BILI_STATE_VERSION;
  if (isPlainObject(raw.quota)) {
    const byDay = isPlainObject(raw.quota.byDay) ? raw.quota.byDay : {};
    st.quota.byDay = {};
    for (const [dk, dayRaw] of Object.entries(byDay)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dk) || !isPlainObject(dayRaw)) continue;
      const day = {};
      for (const k of QUOTA_KINDS) if (dayRaw[k] !== undefined) day[k] = Math.max(0, Math.round(num(dayRaw[k])));
      if (isPlainObject(dayRaw.dmByTarget)) {
        day.dmByTarget = {};
        for (const [mid, n] of Object.entries(dayRaw.dmByTarget)) {
          if (/^\d+$/.test(mid)) day.dmByTarget[mid] = Math.max(0, Math.round(num(n)));
        }
      }
      if (dayRaw.dmStrangers !== undefined) day.dmStrangers = Math.max(0, Math.round(num(dayRaw.dmStrangers)));
      st.quota.byDay[dk] = day;
    }
    if (isPlainObject(raw.quota.shareSeen)) {
      st.quota.shareSeen = {};
      for (const [bv, at] of Object.entries(raw.quota.shareSeen)) {
        if (/^BV[0-9A-Za-z]{10}$/.test(bv) && Number.isFinite(Number(at))) st.quota.shareSeen[bv] = Number(at);
      }
    }
  }
  if (Array.isArray(raw.watch)) {
    st.watch = raw.watch.filter(isPlainObject).map((w) => ({
      bvid: String(w.bvid ?? '').trim(),
      title: String(w.title ?? '').slice(0, 200),
      up: String(w.up ?? '').slice(0, 120),
      score: num(w.score, 0),
      reason: String(w.reason ?? '').slice(0, 300),
      quote: String(w.quote ?? '').slice(0, 300),
      at: num(w.at, 0),
      ...(isPlainObject(w.ratings) ? { ratings: w.ratings } : {}),
      ...(w.tasteScore !== undefined ? { tasteScore: num(w.tasteScore, 0) } : {}),
      ...(w.affinityScore !== undefined ? { affinityScore: num(w.affinityScore, 0) } : {}),
      ...(isPlainObject(w.affinity) ? { affinity: w.affinity } : {}),
      ...(isPlainObject(w.thresholds) ? { thresholds: w.thresholds } : {}),
      ...(w.rewardTier ? { rewardTier: String(w.rewardTier) } : {}),
    })).filter((w) => w.bvid || w.title).slice(-300);
  }
  if (isPlainObject(raw.seenVideos)) {
    for (const [bv, at] of Object.entries(raw.seenVideos)) {
      if (/^BV[0-9A-Za-z]{10}$/.test(bv)) st.seenVideos[bv] = num(at, 0);
    }
  }
  if (isPlainObject(raw.favorites)) {
    for (const [bv, at] of Object.entries(raw.favorites)) {
      if (/^BV[0-9A-Za-z]{10}$/.test(bv)) st.favorites[bv] = num(at, 0);
    }
  }
  if (isPlainObject(raw.rewards)) {
    for (const [bv, r] of Object.entries(raw.rewards)) {
      if (!/^BV[0-9A-Za-z]{10}$/.test(bv) || !isPlainObject(r)) continue;
      const actions = {};
      if (isPlainObject(r.actions)) {
        for (const key of ['comment', 'owner', 'dynamic']) {
          const a = r.actions[key];
          if (!isPlainObject(a)) continue;
          actions[key] = {
            status: String(a.status || ''), at: num(a.at, 0),
            ...(a.rpid ? { rpid: String(a.rpid) } : {}),
            ...(a.dynId ? { dynId: String(a.dynId) } : {}),
            ...(a.msgKey ? { msgKey: String(a.msgKey) } : {}),
            ...(a.via ? { via: String(a.via) } : {}),
            ...(a.code ? { code: a.code } : {}),
            ...(a.error ? { error: String(a.error).slice(0, 200) } : {}),
          };
        }
      }
      st.rewards[bv] = { bvid: bv, title: String(r.title ?? '').slice(0, 200), up: String(r.up ?? '').slice(0, 120), score: num(r.score, 0), firstAt: num(r.firstAt, 0), lastAt: num(r.lastAt, 0), actions };
    }
  }
  if (isPlainObject(raw.scheduler)) {
    const s = raw.scheduler;
    st.scheduler.day = String(s.day ?? '');
    st.scheduler.wakes = Math.max(0, Math.round(num(s.wakes)));
    st.scheduler.skips = Math.max(0, Math.round(num(s.skips)));
    st.scheduler.lastWakeAt = num(s.lastWakeAt);
    st.scheduler.lastTickAt = num(s.lastTickAt);
    if (isPlainObject(s.attemptsByWindow)) {
      for (const [k, v] of Object.entries(s.attemptsByWindow)) st.scheduler.attemptsByWindow[String(k)] = Math.max(0, Math.round(num(v)));
    }
  }
  st.lastUpdatedAt = num(raw.lastUpdatedAt);
  return st;
}

/**
 * 本地账本存储。lazy load（第一次访问才读盘）；save 原子写。
 * @param {{file:string, now?:()=>number, log?:(msg:string)=>void}} opts
 */
export function createBiliStore({ file, now = () => Date.now(), log = () => {} } = {}) {
  if (!file) throw new Error('createBiliStore 需要 file 路径');
  const target = path.resolve(String(file));
  let state = null;
  let corrupt = false;
  let loaded = false;

  function load() {
    loaded = true;
    try {
      let text = fs.readFileSync(target, 'utf8');
      if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
      state = normalizeBiliState(JSON.parse(text));
      corrupt = false;
    } catch (error) {
      if (error?.code === 'ENOENT') {
        state = emptyBiliState();
        corrupt = false;
      } else {
        corrupt = true;
        state = emptyBiliState();
        try {
          fs.copyFileSync(target, `${target}.corrupt-${now()}`);
          log(`[bili] 状态文件损坏，已备份为 *.corrupt-${now()}，额度闸在下次成功保存前按 fail-closed 处理`);
        } catch { /* 备份失败也继续 */ }
      }
    }
    return state;
  }

  function ensure() {
    if (!loaded || !state) load();
    return state;
  }

  function save() {
    ensure();
    const dir = path.dirname(target);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    state.lastUpdatedAt = now();
    state.version = BILI_STATE_VERSION;
    const tmp = `${target}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`;
    try {
      fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, target);
    } catch (error) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw error;
    }
    corrupt = false;
    return state;
  }

  function saveSafe() {
    try { save(); return true; } catch (error) {
      log(`[bili] 保存状态失败 ${target}：${error?.message ?? error}`);
      return false;
    }
  }

  function reset() {
    state = emptyBiliState();
    corrupt = false;
    loaded = true;
    save();
    return state;
  }

  return {
    file: target,
    load,
    ensure,
    save,
    saveSafe,
    reset,
    get: ensure,
    isCorrupt: () => corrupt,
    status: () => {
      const st = ensure();
      return {
        file: target,
        corrupt,
        lastUpdatedAt: st.lastUpdatedAt,
        watchCount: st.watch.length,
        quotaDays: Object.keys(st.quota.byDay).length,
        scheduler: st.scheduler,
      };
    },
  };
}

export function quotaLimitFor(cfg, kind) {
  const field = QUOTA_FIELD[kind];
  if (!field) return 0;
  if (kind === 'danmaku') return Number(cfg?.actions?.live?.danmakuDaily ?? cfg?.quota?.danmakuDaily ?? 20) || 0;
  return Number(cfg?.quota?.[field] ?? 0) || 0;
}

export function quotaUsed(state, date, kind) {
  return Number(state?.quota?.byDay?.[date]?.[kind] ?? 0) || 0;
}

/**
 * 额度闸：返回 null 表示放行；否则返回 { code, reason, message, used?, limit? }。
 * 0 = 不限制；状态损坏时 fail-closed。
 */
export function quotaBlock({ cfg, state, date, kind, corrupt = false, target = '', ownerMid = '' }) {
  if (corrupt) {
    return {
      code: 'BILI_STATE_CORRUPT', reason: 'state_corrupt',
      message: 'B站额度账本文件损坏，无法确认今日已用次数；请修复或重置状态文件后再试',
    };
  }
  // 陌生人的私信只走自己那本账（每人每天 / 陌生人总量），不占「主人专属通道」的 dmDaily。
  if (kind === 'dm' && target && ownerMid && String(target) !== String(ownerMid)) {
    const day = state?.quota?.byDay?.[date] || {};
    const perLimit = Number(cfg?.quota?.dmStrangerDaily ?? 0) || 0;
    const perUsed = Number(day.dmByTarget?.[String(target)] ?? 0) || 0;
    if (perLimit > 0 && perUsed >= perLimit) {
      return {
        code: 'BILI_QUOTA_EXCEEDED', reason: 'stranger_daily_limit', kind: 'dm', target: String(target), used: perUsed, limit: perLimit,
        message: `今天已经给这位陌生人发过 ${perUsed} 条私信（上限 ${perLimit}）`,
      };
    }
    const totalLimit = Number(cfg?.quota?.dmStrangerTotalDaily ?? 0) || 0;
    const totalUsed = Number(day.dmStrangers ?? 0) || 0;
    if (totalLimit > 0 && totalUsed >= totalLimit) {
      return {
        code: 'BILI_QUOTA_EXCEEDED', reason: 'stranger_total_limit', kind: 'dm', used: totalUsed, limit: totalLimit,
        message: `今天给陌生人的私信总量已达上限（${totalUsed}/${totalLimit}）`,
      };
    }
    return null;
  }
  const limit = quotaLimitFor(cfg, kind);
  const used = quotaUsed(state, date, kind);
  if (limit > 0 && used >= limit) {
    return {
      code: 'BILI_QUOTA_EXCEEDED', reason: 'daily_limit', kind, used, limit,
      message: `今日 ${kind} 次数已达上限（${used}/${limit}）`,
    };
  }
  return null;
}

/** 记一次成功动作。仅成功才调用。 */
export function recordQuota(state, date, kind, { target = '', ownerMid = '' } = {}) {
  if (!state.quota) state.quota = { byDay: {} };
  if (!isPlainObject(state.quota.byDay)) state.quota.byDay = {};
  const day = isPlainObject(state.quota.byDay[date]) ? state.quota.byDay[date] : (state.quota.byDay[date] = {});
  day[kind] = (Number(day[kind]) || 0) + 1;
  if (kind === 'dm' && target && ownerMid && String(target) !== String(ownerMid)) {
    if (!isPlainObject(day.dmByTarget)) day.dmByTarget = {};
    day.dmByTarget[String(target)] = (Number(day.dmByTarget[String(target)]) || 0) + 1;
    day.dmStrangers = (Number(day.dmStrangers) || 0) + 1;
  }
  // 只保留最近 60 天，避免文件无限增长
  const keys = Object.keys(state.quota.byDay).sort();
  if (keys.length > 60) {
    for (const k of keys.slice(0, keys.length - 60)) delete state.quota.byDay[k];
  }
  return day;
}

/** 今日各类已用次数概览（给 status / 工具返回值）。 */
export function quotaSnapshot(cfg, state, date, { ownerMid = '' } = {}) {
  const out = {};
  for (const kind of QUOTA_KINDS) {
    if (kind === 'danmaku' && !cfg?.actions?.live?.enabled) continue;
    out[kind] = { used: quotaUsed(state, date, kind), limit: quotaLimitFor(cfg, kind) };
  }
  if (ownerMid) {
    const day = state?.quota?.byDay?.[date] || {};
    out.dm.strangersToday = Number(day.dmStrangers ?? 0) || 0;
    out.dm.strangerTotalLimit = Number(cfg?.quota?.dmStrangerTotalDaily ?? 0) || 0;
  }
  return out;
}
