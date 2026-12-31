// B站计费模块：按 B 站自动会话的真实 token 用量估算花费，并执行每日预算限制。
//
// 口径：
//   · 只统计 DSH 的 `bili` 会话投影 tokenUsage（未缓存输入 / 缓存读取 / 缓存写入 / 输出）；
//   · 默认使用共享模型计价（按发生时刻的高峰倍率与汇率折算人民币）；手填单价非默认值时走旧手填口径；
//   · 每次 sync 读取累计值，只对“本次相对上次的增量”计费；会话更换则重新计费新会话；
//   · 旧账本（按旧默认单价记的 spent）在首次启用模型计价时按每日 Token 重算一次并备份原文件；
//   · 达到/超过每日上限后 canWatch=false；下一次调度 tick / 工具调用会被拦截，并可选取消当前 B 站回合；
//   · 单价是可配置估算，不是模型厂商账单；对账以厂商账单为准。
import fs from 'node:fs';
import path from 'node:path';
import { dateKey } from './time.js';
import { BILI_DEFAULTS } from './defaults.js';

const LEGACY_PRICES = Object.freeze({
  inputPerMillion: 2,
  cacheReadTokensPerMillion: 0.5,
  cacheWriteTokensPerMillion: 2,
  outputPerMillion: 8,
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function usageNumbers(raw = {}) {
  const n = (v) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? Math.round(x) : 0; };
  return {
    uncachedInputTokens: n(raw.uncachedInputTokens ?? raw.inputTokens),
    cacheReadTokens: n(raw.cacheReadTokens),
    cacheWriteTokens: n(raw.cacheWriteTokens),
    outputTokens: n(raw.outputTokens),
  };
}

function tokenTotal(u = {}) {
  return (Number(u.uncachedInputTokens) || 0) + (Number(u.cacheReadTokens) || 0)
    + (Number(u.cacheWriteTokens) || 0) + (Number(u.outputTokens) || 0);
}

function addUsage(a, b) {
  return {
    uncachedInputTokens: (Number(a.uncachedInputTokens) || 0) + (Number(b.uncachedInputTokens) || 0),
    cacheReadTokens: (Number(a.cacheReadTokens) || 0) + (Number(b.cacheReadTokens) || 0),
    cacheWriteTokens: (Number(a.cacheWriteTokens) || 0) + (Number(b.cacheWriteTokens) || 0),
    outputTokens: (Number(a.outputTokens) || 0) + (Number(b.outputTokens) || 0),
  };
}

function tokenDelta(cur, prev) {
  return {
    uncachedInputTokens: Math.max(0, cur.uncachedInputTokens - prev.uncachedInputTokens),
    cacheReadTokens: Math.max(0, cur.cacheReadTokens - prev.cacheReadTokens),
    cacheWriteTokens: Math.max(0, cur.cacheWriteTokens - prev.cacheWriteTokens),
    outputTokens: Math.max(0, cur.outputTokens - prev.outputTokens),
  };
}

/** 增量 token → 人民币（元，未四舍五入）；旧手填单价口径，保留供兼容与测试。 */
export function priceUsage(delta = {}, billingCfg = {}) {
  const b = { ...BILI_DEFAULTS.billing, ...(billingCfg || {}) };
  const u = usageNumbers(delta);
  const cost = u.uncachedInputTokens / 1e6 * Number(b.inputPerMillion || 0)
    + u.cacheReadTokens / 1e6 * Number(b.cacheReadTokensPerMillion || 0)
    + u.cacheWriteTokens / 1e6 * Number(b.cacheWriteTokensPerMillion || 0)
    + u.outputTokens / 1e6 * Number(b.outputPerMillion || 0);
  return Math.max(0, cost);
}

function roundMoney(v) { return Math.round((Number(v) + Number.EPSILON) * 1e6) / 1e6; }
function round4(v) { return Math.round((Number(v) + Number.EPSILON) * 1e4) / 1e4; }

function isLegacyDefaultPrices(bcfg = {}) {
  const eq = (a, b) => Math.abs(Number(a) - b) < 1e-9;
  return eq(bcfg.inputPerMillion, LEGACY_PRICES.inputPerMillion)
    && eq(bcfg.cacheReadTokensPerMillion, LEGACY_PRICES.cacheReadTokensPerMillion)
    && eq(bcfg.cacheWriteTokensPerMillion, LEGACY_PRICES.cacheWriteTokensPerMillion)
    && eq(bcfg.outputPerMillion, LEGACY_PRICES.outputPerMillion);
}

function emptyTotals() {
  return { spent: 0, tokens: usageNumbers({}), charges: 0 };
}

function emptyState() {
  return {
    version: 1,
    days: {},
    totals: emptyTotals(),
    snapshot: { sessionId: '', usage: usageNumbers({}) },
    canceledDay: '',
    lastSyncAt: 0,
    updatedAt: 0,
    pricingRevision: 1,
    pricingMeta: null,
  };
}

function normalizeTotals(raw, days) {
  if (isPlainObject(raw) && isPlainObject(raw.tokens)) {
    return {
      spent: roundMoney(Math.max(0, Number(raw.spent) || 0)),
      tokens: usageNumbers(raw.tokens),
      charges: Math.max(0, Math.round(Number(raw.charges) || 0)),
    };
  }
  const totals = emptyTotals();
  for (const day of Object.values(days || {})) {
    totals.spent = roundMoney(totals.spent + (Number(day.spent) || 0));
    totals.tokens = addUsage(totals.tokens, day.tokens);
    totals.charges += Number(day.charges) || 0;
  }
  return totals;
}

function normalizeState(raw) {
  const st = emptyState();
  if (!isPlainObject(raw)) return st;
  if (isPlainObject(raw.days)) {
    for (const [dk, d] of Object.entries(raw.days)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dk) || !d || typeof d !== 'object') continue;
      st.days[dk] = {
        spent: roundMoney(Math.max(0, Number(d.spent) || 0)),
        tokens: usageNumbers(d.tokens || {}),
        lastChargeAt: Number(d.lastChargeAt) || 0,
        charges: Math.max(0, Math.round(Number(d.charges ?? d.calls) || 0)),
        ...(Number(d.pricingRevisedAt) ? { pricingRevisedAt: Number(d.pricingRevisedAt) } : {}),
      };
    }
  }
  const s = raw.snapshot || {};
  st.snapshot = { sessionId: String(s.sessionId || ''), usage: usageNumbers(s.usage || {}) };
  st.canceledDay = String(raw.canceledDay || '');
  st.lastSyncAt = Number(raw.lastSyncAt) || 0;
  st.updatedAt = Number(raw.updatedAt) || 0;
  st.pricingRevision = Number(raw.pricingRevision) >= 2 ? 2 : 1;
  st.totals = normalizeTotals(raw.totals, st.days);
  if (isPlainObject(raw.pricingMeta)) {
    st.pricingMeta = {
      source: String(raw.pricingMeta.source || '').slice(0, 80),
      model: String(raw.pricingMeta.model || '').slice(0, 160),
      migratedAt: Number(raw.pricingMeta.migratedAt) || 0,
    };
  }
  return st;
}

/**
 * @param {object} opts
 * @param {object} [opts.cfg] 归一化后的 bili 配置
 * @param {string} [opts.file] 账本路径
 * @param {Function|null} [opts.usageProvider]
 * @param {Function|null} [opts.cancelTurn]
 * @param {() => number} [opts.now]
 * @param {Function|null} [opts.log]
 * @param {object|null} [opts.pricing] 共享模型计价服务（createBillingPricing 返回值）
 */
export function createBiliBilling({
  cfg = {}, file = '', usageProvider = null, cancelTurn = null,
  now = () => Date.now(), log = null, pricing = null,
} = {}) {
  const bcfg = cfg.billing || {};
  const timeZone = cfg.timeZone || 'Asia/Shanghai';
  const ledgerFile = file || path.join(cfg.roleStateDir || cfg.stateDir || '.', 'bili-billing.json');
  const logFn = (msg) => { try { if (typeof log === 'function') log(msg); } catch {} };

  let state = null;
  let lastError = '';
  let tracked = false;
  let corrupt = false;
  let syncTail = Promise.resolve();

  function load() {
    if (state) return state;
    try {
      const text = fs.readFileSync(ledgerFile, 'utf8').replace(/^\uFEFF/, '');
      state = normalizeState(JSON.parse(text));
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        corrupt = true;
        try { fs.copyFileSync(ledgerFile, `${ledgerFile}.corrupt-${Date.now()}`); } catch {}
        logFn(`[bili][billing] 账本损坏，已备份并重新开始：${error?.message || error}`);
      }
      state = emptyState();
    }
    return state;
  }

  function save() {
    const st = load();
    st.updatedAt = now();
    // 只保留最近 N 天（默认 31）；累计 totals 独立保留。
    const days = Math.max(1, Math.min(3660, Number(bcfg.retainDays) || 31));
    const keys = Object.keys(st.days).sort();
    while (keys.length > days) { const k = keys.shift(); delete st.days[k]; }
    fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
    const tmp = `${ledgerFile}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(st, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, ledgerFile);
    corrupt = false;
  }

  function pricingDescribe(atMs = now()) {
    if (!pricing || typeof pricing.describe !== 'function') return null;
    try { return pricing.describe(atMs) || null; } catch { return null; }
  }

  function modelModeAt(atMs = now()) {
    if (!pricing || typeof pricing.quote !== 'function') return false;
    if (!isLegacyDefaultPrices(bcfg)) return false;
    const info = pricingDescribe(atMs);
    return Boolean(info && info.enabled !== false && info.available === true);
  }

  function pricingMeta(atMs = now()) {
    const info = pricingDescribe(atMs);
    if (modelModeAt(atMs) && info?.pricesPerMillion) {
      return {
        mode: 'model',
        enabled: info.enabled !== false,
        provider: info.provider || '',
        model: info.model || '',
        modelName: info.modelName || '',
        source: info.source || 'model',
        fetchedAt: Number(info.fetchedAt) || 0,
        available: true,
        usdToCny: Number(info.usdToCny) || 0,
        peak: info.peak === true,
        multiplier: Number(info.multiplier) || 1,
        lastError: info.lastError || '',
        pricesPerMillion: {
          uncachedInput: Number(info.pricesPerMillion.input) || 0,
          cacheRead: Number(info.pricesPerMillion.cacheRead) || 0,
          cacheWrite: Number(info.pricesPerMillion.cacheWrite) || 0,
          output: Number(info.pricesPerMillion.output) || 0,
        },
      };
    }
    return {
      mode: 'manual',
      enabled: bcfg.enabled !== false,
      provider: '',
      model: '',
      modelName: '',
      source: 'manual',
      fetchedAt: 0,
      available: true,
      usdToCny: 0,
      peak: false,
      multiplier: 1,
      lastError: '',
      pricesPerMillion: {
        uncachedInput: Number(bcfg.inputPerMillion ?? BILI_DEFAULTS.billing.inputPerMillion) || 0,
        cacheRead: Number(bcfg.cacheReadTokensPerMillion ?? BILI_DEFAULTS.billing.cacheReadTokensPerMillion) || 0,
        cacheWrite: Number(bcfg.cacheWriteTokensPerMillion ?? BILI_DEFAULTS.billing.cacheWriteTokensPerMillion) || 0,
        output: Number(bcfg.outputPerMillion ?? BILI_DEFAULTS.billing.outputPerMillion) || 0,
      },
    };
  }

  function costMicrosFor(delta, atMs) {
    if (modelModeAt(atMs)) {
      try {
        const q = pricing.quote(delta, atMs);
        if (q && q.ok) return Math.max(0, Math.round(Number(q.costMicros) || 0));
      } catch {}
    }
    return Math.max(0, Math.round(priceUsage(delta, bcfg) * 1e6));
  }

  /**
   * 旧账本改为模型计价时，按每日 Token 重算一次 spent；重算前备份原账本。
   * 每日只保留 lastChargeAt，因此历史日按该日最后一次扣费的时刻判断峰谷，属于可解释的近似。
   */
  function ensurePricingMigration() {
    const st = load();
    if (st.pricingRevision >= 2) return false;
    if (!modelModeAt(now())) return false;
    const ts = now();
    try {
      if (fs.existsSync(ledgerFile)) {
        fs.copyFileSync(ledgerFile, `${ledgerFile}.premodel-${ts}.bak`);
      }
    } catch (e) {
      logFn(`[bili][billing] 备份旧账本失败，继续按模型价重算：${e?.message || e}`);
    }
    for (const day of Object.values(st.days)) {
      if (tokenTotal(day.tokens) <= 0) { day.spent = 0; day.pricingRevisedAt = ts; continue; }
      const at = Number(day.lastChargeAt) > 0 ? Number(day.lastChargeAt) : ts;
      const q = (() => { try { return pricing.quote(day.tokens, at); } catch { return null; } })();
      if (q && q.ok) day.spent = roundMoney(Math.max(0, Number(q.costMicros) || 0) / 1e6);
      day.pricingRevisedAt = ts;
    }
    st.totals = normalizeTotals(null, st.days);
    st.pricingRevision = 2;
    const info = pricingDescribe(ts);
    st.pricingMeta = {
      source: String(info?.source || 'model').slice(0, 80),
      model: String(info?.model || '').slice(0, 160),
      migratedAt: ts,
    };
    save();
    logFn(`[bili][billing] 已按模型单价（${info?.model || '模型'}）重算历史日账本并备份旧文件`);
    return true;
  }

  function todayState() {
    const st = load();
    const dk = dateKey(now(), timeZone);
    if (!st.days[dk]) st.days[dk] = { spent: 0, tokens: usageNumbers({}), lastChargeAt: 0, charges: 0 };
    return { st, dk, day: st.days[dk] };
  }

  function allowedNow() {
    if (bcfg.enabled === false) return true;
    const { day } = todayState();
    const limit = Math.max(0, Number(bcfg.dailyLimitYuan ?? BILI_DEFAULTS.billing.dailyLimitYuan));
    return day.spent < limit;
  }

  function summary() {
    try { ensurePricingMigration(); } catch (e) { logFn(`[bili][billing] 模型计价迁移失败：${e?.message || e}`); }
    const { st, dk, day } = todayState();
    const enabled = bcfg.enabled !== false;
    const limit = Math.max(0, Number(bcfg.dailyLimitYuan ?? BILI_DEFAULTS.billing.dailyLimitYuan));
    const spent = roundMoney(day.spent);
    const meta = pricingMeta();
    return {
      enabled, tracked,
      currency: String(bcfg.currency || 'CNY'),
      dailyLimit: round4(limit),
      spent: round4(spent),
      spentExact: spent,
      remaining: round4(Math.max(0, limit - spent)),
      canWatch: enabled ? spent < limit : true,
      overLimit: enabled ? spent >= limit : false,
      tokensToday: { ...day.tokens },
      chargesToday: day.charges || 0,
      today: {
        day: dk, spent, dailyLimit: round4(limit), remaining: round4(Math.max(0, limit - spent)),
        canWatch: enabled ? spent < limit : true, overLimit: enabled ? spent >= limit : false,
        tokens: { ...day.tokens }, charges: day.charges || 0, lastChargeAt: Number(day.lastChargeAt) || 0,
      },
      pricesPerMillion: { ...meta.pricesPerMillion },
      pricingMode: meta.mode,
      pricing: meta,
      lastSyncAt: st.lastSyncAt || 0,
      lastError: lastError || '',
      ledgerFile,
      ledgerCorrupt: corrupt,
      ...(st.pricingMeta ? { pricingMigratedAt: st.pricingMeta.migratedAt || 0 } : {}),
    };
  }

  function snapshot() {
    const base = summary();
    const st = load();
    const rows = Object.entries(st.days)
      .filter(([date]) => /^\d{4}-\d{2}-\d{2}$/.test(date))
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([date, d]) => ({
        date,
        spent: roundMoney(d.spent),
        tokens: { ...d.tokens },
        totalTokens: tokenTotal(d.tokens),
        charges: Number(d.charges) || 0,
        lastChargeAt: Number(d.lastChargeAt) || 0,
        ...(Number(d.pricingRevisedAt) ? { pricingRevisedAt: Number(d.pricingRevisedAt) } : {}),
      }));
    const retained = emptyTotals();
    for (const row of rows) {
      retained.spent = roundMoney(retained.spent + row.spent);
      retained.tokens = addUsage(retained.tokens, row.tokens);
      retained.charges += row.charges;
    }
    const totals = normalizeTotals(st.totals, st.days);
    return {
      ok: true,
      updatedAt: now(),
      ledgerPath: ledgerFile,
      ...base,
      retained: {
        days: rows.length,
        spent: retained.spent,
        totalTokens: tokenTotal(retained.tokens),
        tokens: retained.tokens,
        charges: retained.charges,
        rows,
      },
      totals: {
        spent: totals.spent,
        totalTokens: tokenTotal(totals.tokens),
        tokens: totals.tokens,
        charges: totals.charges,
      },
      retainDays: Math.max(1, Math.min(3660, Number(bcfg.retainDays) || 31)),
    };
  }

  async function doSync() {
    try { ensurePricingMigration(); } catch (e) { logFn(`[bili][billing] 模型计价迁移失败：${e?.message || e}`); }
    const { st, dk, day } = todayState();
    const hadSync = Boolean(st.lastSyncAt);
    const enabled = bcfg.enabled !== false;
    if (!enabled) return { ok: true, tracked: false, canWatch: true, overLimit: false, summary: summary(), reason: 'disabled' };
    if (typeof usageProvider !== 'function') {
      tracked = false;
      lastError = 'usage_provider_unavailable';
      return { ok: true, tracked: false, canWatch: true, overLimit: false, summary: summary(), reason: 'provider_unavailable' };
    }
    const ts = now();
    try {
      const res = await usageProvider('bili');
      if (!res || res.ok === false) throw new Error(res?.error || 'usage_provider_failed');
      tracked = true;
      lastError = '';
      const cur = usageNumbers(res.usage || res.tokenUsage || {});
      const sessionId = String(res.sessionId || st.snapshot.sessionId || '');
      const prev = st.snapshot;
      let delta = usageNumbers({});
      let switched = false;
      let snapshotChanged = false;
      if (res.usage || res.tokenUsage) {
        if (!prev.sessionId) {
          // 第一次观察：视作全新会话的累计用量
          delta = cur;
        } else if (sessionId && prev.sessionId === sessionId) {
          const decreased = cur.uncachedInputTokens < prev.usage.uncachedInputTokens
            || cur.cacheReadTokens < prev.usage.cacheReadTokens
            || cur.cacheWriteTokens < prev.usage.cacheWriteTokens
            || cur.outputTokens < prev.usage.outputTokens;
          // 同一会话累计值下降：认为投影重建/重置，不重复计费，只重置基线
          delta = decreased ? usageNumbers({}) : tokenDelta(cur, prev.usage);
        } else if (sessionId && prev.sessionId !== sessionId) {
          switched = true;
          delta = cur; // 新会话累计从 0 开始
        }
        snapshotChanged = sessionId !== prev.sessionId
          || JSON.stringify(cur) !== JSON.stringify(prev.usage);
        st.snapshot = { sessionId, usage: cur };
      }
      const deltaTotal = tokenTotal(delta);
      let costThisSync = 0;
      if (deltaTotal > 0) {
        const costMicros = costMicrosFor(delta, ts);
        const costYuan = costMicros / 1e6;
        costThisSync = roundMoney(costYuan);
        day.spent = roundMoney(day.spent + costYuan);
        day.tokens = addUsage(day.tokens, delta);
        day.lastChargeAt = ts;
        day.charges = (day.charges || 0) + 1;
        st.totals = normalizeTotals(st.totals, st.days);
        st.totals.spent = roundMoney(st.totals.spent + costYuan);
        st.totals.tokens = addUsage(st.totals.tokens, delta);
        st.totals.charges += 1;
      }
      st.lastSyncAt = ts;
      const limit = Math.max(0, Number(bcfg.dailyLimitYuan ?? BILI_DEFAULTS.billing.dailyLimitYuan));
      const over = day.spent >= limit;
      if (over && bcfg.cancelOnLimit !== false && st.canceledDay !== dk && typeof cancelTurn === 'function') {
        try {
          const cr = await cancelTurn('bili');
          st.canceledDay = dk;
          logFn(`[bili][billing] 今日已达上限 ${limit} 元，已请求取消当前 B 站回合：${JSON.stringify(cr || {})}`);
        } catch (e) {
          logFn(`[bili][billing] 已达上限但取消回合失败：${e?.message || e}`);
        }
      }
      if (deltaTotal > 0 || switched || snapshotChanged || !hadSync) save();
      if (switched) logFn('[bili][billing] 检测到 B 站会话更换，已按新会话累计重新计费');
      return { ok: true, tracked: true, canWatch: !over, overLimit: over, summary: summary(), costThisSync };
    } catch (error) {
      lastError = String(error?.message || error);
      logFn(`[bili][billing] 同步用量失败：${lastError}`);
      // 已配置计费且存在 provider 时 fail-closed：不能确认余额就先不继续看。
      return { ok: false, tracked, canWatch: false, overLimit: false, reason: 'usage_unavailable', error: lastError, summary: summary() };
    }
  }

  /** 串行同步，避免面板刷新、调度 tick 与工具调用并发时对同一增量重复扣费。 */
  function sync() {
    const job = syncTail.catch(() => {}).then(() => doSync());
    syncTail = job.catch(() => {});
    return job;
  }

  async function check() { return sync(); }

  return {
    sync,
    check,
    status: summary,
    summary,
    snapshot,
    get file() { return ledgerFile; },
    get state() { return load(); },
    priceUsage,
  };
}

export default createBiliBilling;
