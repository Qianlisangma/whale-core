// 鲸小汐核心 · QQ 计费与限额（纯 Node、零第三方依赖）。
// 口径：
//   - 直接使用 DSH 会话投影回报的供应商 Token（未缓存输入 / 输出 / 缓存读 / 缓存写），不按字符估算。
//   - 每个 QQ 私聊账号、每个 QQ 群各自对应一个 DSH 会话，因此用量可以精确归到目标。
//   - 限额按“当前计费单位”解释：Token 或金额（元）；留空 = 不限制。
//   - 达到或超过总限额、或当前账号/群的限额后，QQ 唤醒与发送闸门都会拒绝继续聊天。
// 账本保存在 <dataDir>/state/qq/billing.json；损坏时先备份并 fail-closed，绝不悄悄清零。
import fs from 'node:fs';
import path from 'node:path';

export const BILLING_BUCKETS = Object.freeze([
  'uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens',
]);

const PRICE_KEYS = Object.freeze({
  uncachedInputTokens: 'inputPerMillion',
  outputTokens: 'outputPerMillion',
  cacheReadTokens: 'cacheReadPerMillion',
  cacheWriteTokens: 'cacheWritePerMillion',
});

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

export const QQ_BILLING_DEFAULTS = deepFreeze({
  // 默认按 Token 计量，限额全部留空 => 不限制，接入后不会改变现有聊天行为。
  unit: 'tokens', // tokens | cny
  // 仅用于展示估算金额与“金额限额”；单价单位：元 / 百万 Token。
  prices: {
    inputPerMillion: 0,
    outputPerMillion: 0,
    cacheReadPerMillion: 0,
    cacheWritePerMillion: 0,
  },
  limits: {
    total: '',
    accounts: {},
    groups: {},
  },
  // 定期回读 DSH 会话投影的间隔（面板手动刷新、每次入站/发送前也会即时回读）。
  pollIntervalMs: 5000,
});

export function billingUnitLabel(unit) {
  return unit === 'cny' ? '元' : 'Token';
}

/** 规范化限额输入：空白/非法值 -> ''（不限制）；其余转成无科学计数法的十进制字符串。 */
export function normalizeLimitValue(value) {
  if (value === null || value === undefined) return '';
  let s;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return '';
    s = String(value);
  } else {
    s = String(value).trim().replace(/,/g, '');
  }
  if (!s) return '';
  let m = /^(\d+)(?:\.(\d+))?$/.exec(s) || /^\.(\d+)$/.exec(s);
  if (!m) return '';
  let intPart = (m.length === 3 ? m[1] : '0').replace(/^0+(?=\d)/, '') || '0';
  let fracPart = (m.length === 3 ? m[2] : m[1]) || '';
  fracPart = fracPart.replace(/0+$/, '');
  // 极端指数数值直接拒绝，避免账本/配置里出现不可读的大数。
  if (intPart.length > 16) return '';
  const canonical = fracPart ? `${intPart}.${fracPart}` : intPart;
  const num = Number(canonical);
  if (!Number.isFinite(num) || num < 0 || num > 1e15) return '';
  return canonical;
}

function normalizeIdMap(raw) {
  const out = {};
  if (!isPlainObject(raw)) return out;
  for (const [rawKey, rawValue] of Object.entries(raw)) {
    const key = String(rawKey ?? '').trim();
    if (!/^\d+$/.test(key)) continue;
    const val = normalizeLimitValue(rawValue);
    if (val !== '') out[key] = val;
  }
  return out;
}

function clampPrice(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(1e6, Math.round(n * 1e6) / 1e6);
}

/** 归一化 qq.billing 配置（读配置/设置保存/生成快照都走这里）。 */
export function normalizeQqBillingConfig(raw = {}) {
  const input = isPlainObject(raw) ? raw : {};
  const prices = isPlainObject(input.prices) ? input.prices : {};
  const limits = isPlainObject(input.limits) ? input.limits : {};
  const poll = Number(input.pollIntervalMs);
  return {
    unit: input.unit === 'cny' ? 'cny' : 'tokens',
    prices: {
      inputPerMillion: clampPrice(prices.inputPerMillion),
      outputPerMillion: clampPrice(prices.outputPerMillion),
      cacheReadPerMillion: clampPrice(prices.cacheReadPerMillion),
      cacheWritePerMillion: clampPrice(prices.cacheWritePerMillion),
    },
    limits: {
      total: normalizeLimitValue(limits.total),
      accounts: normalizeIdMap(limits.accounts),
      groups: normalizeIdMap(limits.groups),
    },
    pollIntervalMs: Number.isFinite(poll) ? Math.min(600000, Math.max(1000, Math.round(poll))) : QQ_BILLING_DEFAULTS.pollIntervalMs,
  };
}

export function emptyTokenBuckets() {
  return { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
}

export function hasTokenBuckets(raw) {
  return isPlainObject(raw) && BILLING_BUCKETS.some((k) => raw[k] !== undefined && raw[k] !== null);
}

export function normalizeTokenBuckets(raw) {
  const out = emptyTokenBuckets();
  if (!isPlainObject(raw)) return out;
  for (const key of BILLING_BUCKETS) {
    const n = Number(raw[key]);
    out[key] = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }
  return out;
}

export function totalTokensOf(buckets) {
  return BILLING_BUCKETS.reduce((sum, k) => sum + (Number(buckets?.[k]) || 0), 0);
}

/** 把 Token 桶按“元 / 百万 Token”换算成微元（1 元 = 1,000,000 微元，整数避免浮点漂移）。 */
export function costMicrosOf(buckets, prices) {
  const b = normalizeTokenBuckets(buckets);
  const p = isPlainObject(prices) ? prices : {};
  let micros = 0;
  for (const key of BILLING_BUCKETS) {
    const rate = Number(p[PRICE_KEYS[key]]);
    if (Number.isFinite(rate) && rate > 0) micros += Math.round(b[key] * rate);
  }
  return Math.max(0, micros);
}

export function parseSceneKey(sceneKey) {
  const m = /^qq:(private|group):(\d+)$/.exec(String(sceneKey ?? '').trim());
  if (!m) return null;
  return { sceneKey: `qq:${m[1]}:${m[2]}`, kind: m[1], id: m[2] };
}

function limitToBase(limitText, unit) {
  const normalized = normalizeLimitValue(limitText);
  if (normalized === '') return null;
  const n = Number(normalized);
  return unit === 'cny' ? Math.round(n * 1e6) : n;
}

/** 供纯逻辑/测试使用：把一个数值渲染成当前计费单位的展示文本。 */
export function formatUsageValue(unit, value) {
  if (unit === 'cny') {
    const yuan = (Number(value) || 0) / 1e6;
    const digits = Math.abs(yuan) >= 1000 ? 2 : 4;
    return `¥${yuan.toFixed(digits)}`;
  }
  return `${Math.round(Number(value) || 0).toLocaleString('en-US')} Token`;
}

function formatLimitText(limitText, unit) {
  const s = normalizeLimitValue(limitText);
  if (s === '') return '不限制';
  if (unit === 'cny') return `¥${Number(s).toFixed(Math.abs(Number(s)) >= 1000 ? 2 : 4)}`;
  return `${Number(s).toLocaleString('en-US')} Token`;
}

function targetLimitText(limits, scene) {
  if (!scene) return '';
  return scene.kind === 'private' ? (limits?.accounts?.[scene.id] || '') : (limits?.groups?.[scene.id] || '');
}

function limitScopeLabel(scene, scope) {
  if (scope === 'total') return '总限额';
  return scene?.kind === 'group' ? '该群限额' : '该账号限额';
}

/** 纯限额判断：总限额优先，其次当前账号/群限额；达到（>=）即拒绝。 */
export function evaluateBillingUsage({
  sceneKey, totals, target, limits, unit = 'tokens', prices = {},
  totalCostMicros = null, targetCostMicros = null,
} = {}) {
  const scene = parseSceneKey(sceneKey);
  const cfg = normalizeQqBillingConfig({ unit, limits, prices });
  const totalBuckets = normalizeTokenBuckets(totals?.buckets || totals);
  const targetBuckets = normalizeTokenBuckets(target?.buckets || target);
  const totalCost = Number.isFinite(Number(totalCostMicros)) && totalCostMicros !== null
    ? Math.max(0, Math.round(Number(totalCostMicros)))
    : costMicrosOf(totalBuckets, cfg.prices);
  const targetCost = Number.isFinite(Number(targetCostMicros)) && targetCostMicros !== null
    ? Math.max(0, Math.round(Number(targetCostMicros)))
    : costMicrosOf(targetBuckets, cfg.prices);
  const totalUsed = cfg.unit === 'cny' ? totalCost : totalTokensOf(totalBuckets);
  const totalLimitText = cfg.limits.total;
  const totalLimit = limitToBase(totalLimitText, cfg.unit);
  const targetUsed = cfg.unit === 'cny' ? targetCost : totalTokensOf(targetBuckets);
  const tLimitText = targetLimitText(cfg.limits, scene);
  const targetLimit = limitToBase(tLimitText, cfg.unit);
  const base = {
    allowed: true,
    sceneKey: scene?.sceneKey || String(sceneKey || ''),
    kind: scene?.kind || '',
    id: scene?.id || '',
    unit: cfg.unit,
    unitLabel: billingUnitLabel(cfg.unit),
    totalUsed, totalLimit, totalLimitText,
    targetUsed, targetLimit, targetLimitText: tLimitText,
    totalTokens: totalTokensOf(totalBuckets),
    targetTokens: totalTokensOf(targetBuckets),
    totalCostMicros: totalCost,
    targetCostMicros: targetCost,
    totalPct: totalLimit === null || totalLimit <= 0 ? (totalLimit === 0 ? 100 : 0) : Math.min(100, Math.round((totalUsed / totalLimit) * 1000) / 10),
    targetPct: targetLimit === null || targetLimit <= 0 ? (targetLimit === 0 ? 100 : 0) : Math.min(100, Math.round((targetUsed / targetLimit) * 1000) / 10),
  };
  const deny = (scope, used, limit, limitText) => {
    const scopeLabel = limitScopeLabel(scene, scope);
    const error = scope === 'total'
      ? `${scopeLabel}已达到（已用 ${formatUsageValue(cfg.unit, used)} / 上限 ${formatLimitText(limitText, cfg.unit)}），已暂停全部 QQ 聊天，直到提高或清空限额。`
      : `${scopeLabel}已达到（已用 ${formatUsageValue(cfg.unit, used)} / 上限 ${formatLimitText(limitText, cfg.unit)}），已停止${scope === 'group' ? '在这个群' : '与这个账号'}聊天；不要尝试继续发送，只可正常收尾。`;
    return {
      ...base,
      allowed: false,
      code: 'billing_limit_exceeded',
      scope,
      blockedBy: scope,
      limit: limitToBase(limitText, cfg.unit),
      limitValue: normalizeLimitValue(limitText),
      limitDisplay: formatLimitText(limitText, cfg.unit),
      used: used,
      usedDisplay: formatUsageValue(cfg.unit, used),
      remaining: 0,
      error,
      message: error,
    };
  };
  if (!scene) {
    const error = `无效的 QQ 会话 key：${String(sceneKey)}`;
    return { ...base, allowed: false, code: 'invalid_scene', error, message: error };
  }
  if (totalLimit !== null && totalUsed >= totalLimit) {
    return deny('total', totalUsed, totalLimit, totalLimitText);
  }
  if (targetLimit !== null && targetUsed >= targetLimit) {
    return deny(scene.kind === 'group' ? 'group' : 'account', targetUsed, targetLimit, tLimitText);
  }
  const nearest = totalLimit !== null && targetLimit !== null
    ? (totalUsed / totalLimit >= targetUsed / targetLimit ? { used: totalUsed, limit: totalLimit, text: totalLimitText, scope: 'total' }
      : { used: targetUsed, limit: targetLimit, text: tLimitText, scope: scene.kind === 'group' ? 'group' : 'account' })
    : totalLimit !== null ? { used: totalUsed, limit: totalLimit, text: totalLimitText, scope: 'total' }
      : targetLimit !== null ? { used: targetUsed, limit: targetLimit, text: tLimitText, scope: scene.kind === 'group' ? 'group' : 'account' }
        : null;
  return {
    ...base,
    blockedBy: null,
    limitScope: nearest?.scope || null,
    limit: nearest?.limit ?? null,
    limitValue: nearest ? normalizeLimitValue(nearest.text) : '',
    limitDisplay: nearest ? formatLimitText(nearest.text, cfg.unit) : '不限制',
    used: nearest?.used ?? (totalLimit !== null ? totalUsed : targetUsed),
    usedDisplay: formatUsageValue(cfg.unit, nearest?.used ?? (totalLimit !== null ? totalUsed : targetUsed)),
    remaining: nearest ? Math.max(0, nearest.limit - nearest.used) : null,
    remainingDisplay: nearest ? formatUsageValue(cfg.unit, Math.max(0, nearest.limit - nearest.used)) : '不限制',
    error: '',
    message: '',
  };
}

function emptyBillingState(t) {
  return {
    version: 1,
    createdAt: t,
    updatedAt: t,
    totals: { buckets: emptyTokenBuckets(), charges: 0, modelCostMicros: null },
    targets: {},
    baselines: {},
    pricingMeta: null,
  };
}

function normalizeLoadedBillingState(raw, t) {
  const base = emptyBillingState(t);
  if (!isPlainObject(raw) || raw.version !== 1) throw new Error('计费账本结构不合法（version 必须为 1）');
  if (!isPlainObject(raw.totals) || !isPlainObject(raw.targets) || !isPlainObject(raw.baselines)) {
    throw new Error('计费账本结构不合法（缺少 totals/targets/baselines）');
  }
  base.createdAt = Number(raw.createdAt) || t;
  base.updatedAt = Number(raw.updatedAt) || t;
  base.totals = {
    buckets: normalizeTokenBuckets(raw.totals.buckets),
    charges: Math.max(0, Math.floor(Number(raw.totals.charges) || 0)),
    modelCostMicros: raw.totals.modelCostMicros !== null && raw.totals.modelCostMicros !== undefined && Number.isFinite(Number(raw.totals.modelCostMicros))
      ? Math.max(0, Math.round(Number(raw.totals.modelCostMicros)))
      : null,
  };
  for (const [sceneKey, rawTarget] of Object.entries(raw.targets)) {
    const scene = parseSceneKey(sceneKey);
    if (!scene || !isPlainObject(rawTarget)) continue;
    base.targets[scene.sceneKey] = {
      sceneKey: scene.sceneKey, kind: scene.kind, id: scene.id,
      name: String(rawTarget.name ?? '').slice(0, 120),
      buckets: normalizeTokenBuckets(rawTarget.buckets),
      charges: Math.max(0, Math.floor(Number(rawTarget.charges) || 0)),
      modelCostMicros: rawTarget.modelCostMicros !== null && rawTarget.modelCostMicros !== undefined && Number.isFinite(Number(rawTarget.modelCostMicros))
        ? Math.max(0, Math.round(Number(rawTarget.modelCostMicros)))
        : null,
      firstAt: Number(rawTarget.firstAt) || Number(rawTarget.lastAt) || 0,
      lastAt: Number(rawTarget.lastAt) || 0,
    };
  }
  for (const [sceneKey, rawBaseline] of Object.entries(raw.baselines)) {
    const scene = parseSceneKey(sceneKey);
    if (!scene || !isPlainObject(rawBaseline)) continue;
    const sessionId = String(rawBaseline.sessionId ?? '').trim();
    if (!sessionId) continue;
    base.baselines[scene.sceneKey] = {
      sessionId,
      buckets: normalizeTokenBuckets(rawBaseline.buckets),
      updatedAt: Number(rawBaseline.updatedAt) || 0,
    };
  }
  if (isPlainObject(raw.pricingMeta)) {
    base.pricingMeta = {
      source: String(raw.pricingMeta.source || '').slice(0, 80),
      model: String(raw.pricingMeta.model || '').slice(0, 160),
      migratedAt: Number(raw.pricingMeta.migratedAt) || 0,
    };
  }
  return base;
}

/**
 * 创建 QQ 计费账本与限额器。可单独实例化，也可由 runtime 建好后注入 QQ 模块共用。
 * @param {object} opts
 * @param {() => object} [opts.getConfig] 返回 whale-core 根配置（或直接 qq 配置）；每次读取实时 billing 设置
 * @param {string} opts.dataDir whale-core 数据根目录
 * @param {{warn?:Function,info?:Function,debug?:Function,error?:Function}|Function|null} [opts.logger]
 * @param {() => number} [opts.now]
 * @param {(sceneKey:string) => Promise<{ok:boolean, sessionId?:string, usage?:object, code?:string, error?:string}>} [opts.usageSource]
 * @param {object|null} [opts.pricing] 共享模型计价服务（createBillingPricing 返回值）
 */
export function createQqBilling({ getConfig = () => ({}), dataDir = '', logger = null, now = () => Date.now(), usageSource = null, pricing = null } = {}) {
  if (!dataDir) throw new Error('createQqBilling 需要 dataDir');
  const dataRoot = path.resolve(String(dataDir));
  const stateDir = path.join(dataRoot, 'state', 'qq');
  const statePath = path.join(stateDir, 'billing.json');
  const clock = () => {
    const n = Number(typeof now === 'function' ? now() : now);
    return Number.isFinite(n) ? n : Date.now();
  };
  function logWarn(msg) {
    try {
      const fn = logger?.warn || logger?.info || (typeof logger === 'function' ? logger : null);
      if (typeof fn === 'function') fn.call(logger, `[qq-billing] ${msg}`);
    } catch {}
  }
  function logInfo(msg) {
    try {
      if (typeof logger === 'function') { logger(`[qq-billing] ${msg}`); return; }
      const fn = logger?.info;
      if (typeof fn === 'function') fn.call(logger, `[qq-billing] ${msg}`);
    } catch {}
  }

  let source = typeof usageSource === 'function' ? usageSource : null;
  let corrupt = false;
  let lastError = null;
  let lastBulkError = null;
  let lastPersistError = null;
  let lastRefreshAt = 0;

  function backupCorrupt(reason) {
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      const backup = `${statePath}.corrupt-${Date.now()}.bak`;
      fs.copyFileSync(statePath, backup);
      logWarn(`计费账本损坏，已备份到 ${backup}，限额闸门将 fail-closed，等待主人重置账本：${reason}`);
    } catch (e) {
      logWarn(`计费账本损坏且备份失败（${e?.message || e}）；限额闸门将 fail-closed：${reason}`);
    }
  }

  function loadState() {
    const t = clock();
    let text;
    try {
      text = fs.readFileSync(statePath, 'utf8').replace(/^\uFEFF/, '');
    } catch (e) {
      if (e?.code !== 'ENOENT') logWarn(`读取计费账本失败，将按空账本启动：${e?.message || e}`);
      return emptyBillingState(t);
    }
    try {
      return normalizeLoadedBillingState(JSON.parse(text), t);
    } catch (e) {
      corrupt = true;
      backupCorrupt(String(e?.message || e));
      return emptyBillingState(t);
    }
  }

  let state = loadState();
  let tmpSeq = 0;

  function persistNow() {
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      state.updatedAt = clock();
      const tmp = `${statePath}.${process.pid}.${Date.now()}.${++tmpSeq}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, statePath);
      lastPersistError = null;
      return true;
    } catch (e) {
      lastPersistError = { at: clock(), code: 'billing_persist_failed', error: String(e?.message || e) };
      logWarn(`保存计费账本失败：${lastPersistError.error}`);
      return false;
    }
  }

  function readConfig() {
    let raw;
    try { raw = getConfig(); } catch { raw = {}; }
    const billingRaw = isPlainObject(raw?.qq) ? raw.qq.billing : (isPlainObject(raw?.billing) ? raw.billing : raw);
    return normalizeQqBillingConfig(billingRaw || {});
  }

  function pricingInfo(atMs = clock()) {
    if (!pricing || typeof pricing.describe !== 'function') return null;
    try { return pricing.describe(atMs) || null; } catch { return null; }
  }

  function modelPricingActive(atMs = clock()) {
    if (!pricing || typeof pricing.quote !== 'function') return false;
    const cfg = readConfig();
    if (Object.values(cfg.prices).some((v) => Number(v) > 0)) return false;
    const info = pricingInfo(atMs);
    return Boolean(info && info.enabled !== false && info.available === true);
  }

  function quoteModel(delta, atMs = clock()) {
    if (!modelPricingActive(atMs)) return null;
    try {
      const q = pricing.quote(delta, atMs);
      return q && q.ok ? q : null;
    } catch { return null; }
  }

  /** 把旧账本（只有 Token 分桶、没有冻结金额）按模型单价一次性折算成金额基线。 */
  function ensureModelCosts(atMs = clock()) {
    if (!modelPricingActive(atMs)) return false;
    let changed = false;
    if (!Number.isFinite(state.totals.modelCostMicros)) {
      const q = quoteModel(state.totals.buckets, atMs);
      if (q) { state.totals.modelCostMicros = q.costMicros; changed = true; }
    }
    for (const target of Object.values(state.targets)) {
      if (!Number.isFinite(target.modelCostMicros)) {
        const q = quoteModel(target.buckets, atMs);
        if (q) { target.modelCostMicros = q.costMicros; changed = true; }
      }
    }
    if (changed) {
      const info = pricingInfo(atMs);
      state.pricingMeta = {
        source: String(info?.source || 'model').slice(0, 80),
        model: String(info?.model || '').slice(0, 160),
        migratedAt: atMs,
      };
      persistNow();
    }
    return changed;
  }

  function applyDelta(sceneKey, delta, { charges = 1, name = '', modelCostMicros = null } = {}) {
    const scene = parseSceneKey(sceneKey);
    if (!scene) return false;
    const t = clock();
    const add = normalizeTokenBuckets(delta);
    if (totalTokensOf(add) <= 0) return false;
    let target = state.targets[scene.sceneKey];
    if (!target) {
      target = state.targets[scene.sceneKey] = {
        sceneKey: scene.sceneKey, kind: scene.kind, id: scene.id,
        name: String(name || '').slice(0, 120), buckets: emptyTokenBuckets(), charges: 0,
        modelCostMicros: Number.isFinite(modelCostMicros) ? 0 : null,
        firstAt: t, lastAt: t,
      };
    }
    if (name && !target.name) target.name = String(name).slice(0, 120);
    for (const key of BILLING_BUCKETS) {
      target.buckets[key] += add[key];
      state.totals.buckets[key] += add[key];
    }
    if (Number.isFinite(modelCostMicros)) {
      const addCost = Math.max(0, Math.round(modelCostMicros));
      target.modelCostMicros = (Number.isFinite(target.modelCostMicros) ? target.modelCostMicros : 0) + addCost;
      state.totals.modelCostMicros = (Number.isFinite(state.totals.modelCostMicros) ? state.totals.modelCostMicros : 0) + addCost;
    } else {
      // 手填单价或模型价暂不可用时，不保留可能过期的模型金额基线；下次切回自动计价时按全部分桶重算。
      target.modelCostMicros = null;
      state.totals.modelCostMicros = null;
    }
    target.charges += Math.max(1, Math.floor(Number(charges) || 1));
    target.lastAt = t;
    state.totals.charges += Math.max(1, Math.floor(Number(charges) || 1));
    return true;
  }

  function invalidResult(code, error, extra = {}) {
    return { ok: false, code, error, ...extra };
  }

  async function doRefresh(sceneKey) {
    const scene = parseSceneKey(sceneKey);
    if (!scene) return invalidResult('invalid_scene', `无效的 QQ 会话 key：${String(sceneKey)}`);
    if (corrupt) {
      const error = 'QQ 计费账本损坏，已停止继续聊天以避免突破限额；请到计费面板重置账本或修复文件。';
      return invalidResult('billing_ledger_corrupt', error);
    }
    if (!source) return invalidResult('billing_unavailable', '未接入 DSH 用量回传通道');
    let probe;
    try {
      probe = await source(scene.sceneKey);
    } catch (e) {
      return invalidResult('billing_usage_failed', `读取 DSH 会话用量失败：${String(e?.message || e).slice(0, 300)}`);
    }
    if (!probe || probe.ok === false) {
      const code = String(probe?.code || 'billing_usage_failed');
      if (code === 'session_not_found' || code === 'no_session') {
        return {
          ok: true, absent: true, sceneKey: scene.sceneKey, sessionId: '',
          usage: emptyTokenBuckets(), delta: emptyTokenBuckets(), deltaTokens: 0, changed: false, seeded: false,
        };
      }
      return invalidResult(code, String(probe?.error || '读取 DSH 会话用量失败'));
    }
    const sessionId = String(probe.sessionId ?? '').trim();
    const rawUsage = probe.usage ?? probe.buckets;
    if (!sessionId) return invalidResult('billing_usage_invalid', 'DSH 用量回传缺少 sessionId');
    if (!hasTokenBuckets(rawUsage)) return invalidResult('billing_usage_invalid', 'DSH 会话没有返回供应商 Token 用量投影');
    const current = normalizeTokenBuckets(rawUsage);
    const t = clock();
    const prev = state.baselines[scene.sceneKey];
    let seeded = false;
    let delta = emptyTokenBuckets();
    if (!prev || prev.sessionId !== sessionId) {
      seeded = true;
      state.baselines[scene.sceneKey] = { sessionId, buckets: current, updatedAt: t };
      logInfo(`已为 ${scene.sceneKey} 建立用量基线（session=${sessionId}），历史用量不计入本账本`);
    } else {
      let regressed = false;
      for (const key of BILLING_BUCKETS) {
        if (current[key] < prev.buckets[key]) { regressed = true; break; }
        delta[key] = current[key] - prev.buckets[key];
      }
      if (regressed) {
        logWarn(`${scene.sceneKey} 的 DSH 会话用量回退，已重置基线避免负数入账`);
        seeded = true;
        delta = emptyTokenBuckets();
      }
      state.baselines[scene.sceneKey] = { sessionId, buckets: current, updatedAt: t };
    }
    const deltaTokens = totalTokensOf(delta);
    if (deltaTokens > 0) {
      ensureModelCosts(t);
      const q = quoteModel(delta, t);
      applyDelta(scene.sceneKey, delta, { charges: 1, modelCostMicros: q ? q.costMicros : null });
    }
    if (seeded || deltaTokens > 0) {
      if (!persistNow()) {
        return invalidResult('billing_persist_failed', lastPersistError?.error || '保存计费账本失败', {
          sceneKey: scene.sceneKey, seeded, deltaTokens, changed: deltaTokens > 0,
        });
      }
    }
    if (lastError?.sceneKey === scene.sceneKey) lastError = null;
    lastRefreshAt = t;
    return {
      ok: true, absent: false, sceneKey: scene.sceneKey, sessionId, usage: cloneJson(current),
      delta, deltaTokens, changed: deltaTokens > 0, seeded,
    };
  }

  let refreshTail = Promise.resolve();
  /** 回读一个 QQ 会话的 DSH 累计 Token，只把增量入账；同一会话串行执行，重复调用不会重复计费。 */
  function refresh(sceneKey) {
    const key = String(sceneKey ?? '');
    const job = refreshTail.catch(() => {}).then(() => doRefresh(sceneKey)).then((r) => {
      if (!r.ok) {
        lastError = { at: clock(), sceneKey: key, code: r.code || 'billing_usage_failed', error: String(r.error || r.code || '回读失败').slice(0, 300) };
      } else if (lastError?.sceneKey === key) {
        lastError = null;
      }
      return r;
    });
    refreshTail = job.catch(() => {});
    return job;
  }

  function knownSceneKeys(extraScenes = []) {
    const cfg = readConfig();
    const keys = new Set();
    for (const key of [...Object.keys(state.baselines), ...Object.keys(state.targets)]) keys.add(key);
    for (const id of Object.keys(cfg.limits.accounts)) keys.add(`qq:private:${id}`);
    for (const id of Object.keys(cfg.limits.groups)) keys.add(`qq:group:${id}`);
    for (const raw of Array.isArray(extraScenes) ? extraScenes : []) {
      const scene = parseSceneKey(raw);
      if (scene) keys.add(scene.sceneKey);
    }
    return [...keys];
  }

  /** 回读全部已知 QQ 会话（可传额外 sceneKey 列表）。 */
  async function refreshAll({ scenes = [] } = {}) {
    if (corrupt) {
      return { ok: false, code: 'billing_ledger_corrupt', error: 'QQ 计费账本损坏，等待重置', results: {} };
    }
    const keys = knownSceneKeys(scenes);
    const results = {};
    let failures = 0;
    for (const key of keys) {
      const r = await refresh(key);
      results[key] = r;
      if (!r.ok) failures += 1;
    }
    if (failures > 0) {
      const firstFail = Object.values(results).find((r) => !r.ok);
      lastBulkError = { at: clock(), code: firstFail?.code || 'billing_usage_failed', error: firstFail?.error || '有会话用量回读失败', failed: failures };
    } else {
      lastBulkError = null;
    }
    return { ok: failures === 0, results, failed: failures, refreshed: keys.length };
  }

  /** 当前账本 + 实时配置的同步限额判断（不发起网络/API 调用）。 */
  function check(sceneKey) {
    const scene = parseSceneKey(sceneKey);
    if (!scene) {
      const error = `无效的 QQ 会话 key：${String(sceneKey)}`;
      return { allowed: false, code: 'invalid_scene', error, message: error };
    }
    if (corrupt) {
      const error = 'QQ 计费账本损坏，已停止继续聊天以避免突破限额；请到计费面板重置账本或修复文件。';
      return { allowed: false, code: 'billing_ledger_corrupt', scope: 'ledger', blockedBy: 'ledger', error, message: error };
    }
    const cfg = readConfig();
    const t = clock();
    ensureModelCosts(t);
    const useModel = modelPricingActive(t);
    return evaluateBillingUsage({
      sceneKey: scene.sceneKey,
      totals: state.totals,
      target: state.targets[scene.sceneKey],
      limits: cfg.limits, unit: cfg.unit, prices: cfg.prices,
      totalCostMicros: useModel ? state.totals.modelCostMicros : null,
      targetCostMicros: useModel ? state.targets[scene.sceneKey]?.modelCostMicros : null,
    });
  }

  function hasRelevantLimit(sceneKey) {
    const scene = parseSceneKey(sceneKey);
    if (!scene) return false;
    const cfg = readConfig();
    return cfg.limits.total !== '' || targetLimitText(cfg.limits, scene) !== '';
  }

  /**
   * 计费闸门：先回读最新用量，再判断总限额和当前账号/群限额。
   * 回读失败时：有相关限额 => fail-closed（billing_unavailable）；没有任何限额 => 放行但标记 degraded。
   */
  async function refreshAndCheck(sceneKey) {
    if (corrupt) return check(sceneKey);
    const refreshed = await refresh(sceneKey);
    const decision = check(sceneKey);
    if (!decision.allowed) return { ...decision, refresh: refreshed.ok ? 'ok' : refreshed.code };
    if (!refreshed.ok) {
      if (hasRelevantLimit(sceneKey)) {
        const error = `无法确认最新 QQ 用量，已暂停本会话以避免突破限额：${refreshed.error}`;
        return {
          allowed: false, code: 'billing_unavailable', scope: 'meter', blockedBy: 'meter',
          cause: refreshed.code, error, message: error, unit: decision.unit, unitLabel: decision.unitLabel,
        };
      }
      return { ...decision, degraded: true, trackingError: refreshed.error, cause: refreshed.code };
    }
    return { ...decision, degraded: Boolean(decision.degraded) };
  }

  /**
   * 唤醒前建立/校验指定 DSH 会话的基线，再走计费闸门（防止新会话/重建会话漏计第一轮）。
   * fresh=true 表示该 DSH 会话刚刚创建（累计用量必为 0）；即便 sessions.list 尚未刷新到它，
   * 也直接写入 0 基线，保证第一轮产生的 Token 在下次回读时会被计入。
   */
  async function beforeWake(sceneKey, sessionId = '', { fresh = false } = {}) {
    const scene = parseSceneKey(sceneKey);
    if (!scene) return check(sceneKey);
    if (corrupt) return check(sceneKey);
    if (sessionId) {
      const sid = String(sessionId).trim();
      const baseline = state.baselines[scene.sceneKey];
      if (fresh === true && sid && baseline?.sessionId !== sid) {
        state.baselines[scene.sceneKey] = { sessionId: sid, buckets: emptyTokenBuckets(), updatedAt: clock() };
        if (!persistNow() && hasRelevantLimit(scene.sceneKey)) {
          const error = `保存 QQ 计费基线失败，已暂停本会话以避免漏计：${lastPersistError?.error || '未知写盘错误'}`;
          return { allowed: false, code: 'billing_unavailable', scope: 'meter', blockedBy: 'meter', error, message: error };
        }
      } else if (!fresh && baseline && baseline.sessionId !== sid) {
        // 非显式新建（例如旧会话被重建）：清掉旧基线，由 refresh 读取新会话当前累计值后重建。
        delete state.baselines[scene.sceneKey];
      }
    }
    return refreshAndCheck(scene.sceneKey);
  }

  /** 手动/测试入账入口：直接记一笔 Token 增量（同样先规范化，写盘失败返回错误）。 */
  function creditUsage(sceneKey, delta, { name = '', charges = 1 } = {}) {
    const scene = parseSceneKey(sceneKey);
    if (!scene) return invalidResult('invalid_scene', `无效的 QQ 会话 key：${String(sceneKey)}`);
    if (corrupt) return invalidResult('billing_ledger_corrupt', 'QQ 计费账本损坏，等待重置');
    const t = clock();
    ensureModelCosts(t);
    const q = quoteModel(delta, t);
    const changed = applyDelta(scene.sceneKey, delta, { charges, name, modelCostMicros: q ? q.costMicros : null });
    if (!changed) return { ok: true, sceneKey: scene.sceneKey, changed: false };
    if (!persistNow()) return invalidResult('billing_persist_failed', lastPersistError?.error || '保存计费账本失败');
    return { ok: true, sceneKey: scene.sceneKey, changed: true };
  }

  /** 清空累计账本（保留基线/重新建立基线），用于新周期或修复损坏账本。 */
  async function reset({ confirm = false } = {}) {
    if (confirm !== true) return { ok: false, code: 'confirm_required', error: '重置 QQ 计费账本需要 confirm=true' };
    if (source && !corrupt) {
      try { await refreshAll(); } catch {}
    }
    const t = clock();
    const baselines = corrupt ? {} : state.baselines;
    state = emptyBillingState(t);
    state.baselines = cloneJson(baselines);
    corrupt = false;
    lastError = null;
    lastBulkError = null;
    lastPersistError = null;
    if (!persistNow()) return invalidResult('billing_persist_failed', lastPersistError?.error || '保存计费账本失败');
    logInfo('QQ 计费账本已重置');
    return { ok: true, resetAt: t, statePath };
  }

  function rowFor({ sceneKey, kind, id, name, target, cfg, totalBlocked, modelCostMicros = null }) {
    const scene = parseSceneKey(sceneKey);
    const isTotal = kind === 'total';
    const buckets = normalizeTokenBuckets(isTotal ? state.totals.buckets : target?.buckets);
    const prices = cfg.prices;
    const unit = cfg.unit;
    const tokens = totalTokensOf(buckets);
    const micros = Number.isFinite(modelCostMicros) && modelCostMicros !== null
      ? Math.max(0, Math.round(Number(modelCostMicros)))
      : costMicrosOf(buckets, prices);
    const usedBase = unit === 'cny' ? micros : tokens;
    const limitText = isTotal ? cfg.limits.total : (scene ? targetLimitText(cfg.limits, scene) : '');
    const limitBase = limitToBase(limitText, unit);
    const selfBlocked = limitBase !== null && usedBase >= limitBase;
    const blocked = totalBlocked || selfBlocked;
    const blockedBy = totalBlocked ? 'total' : (selfBlocked ? (kind === 'group' ? 'group' : 'account') : null);
    const limitValue = limitBase === null ? null : (unit === 'cny' ? limitBase / 1e6 : limitBase);
    const usedValue = unit === 'cny' ? micros / 1e6 : tokens;
    const remainingValue = limitBase === null ? null : Math.max(0, limitBase - usedBase) / (unit === 'cny' ? 1e6 : 1);
    const pct = limitBase === null ? 0 : (limitBase <= 0 ? 100 : Math.min(100, Math.round((usedBase / limitBase) * 1000) / 10));
    return {
      key: sceneKey,
      sceneKey: isTotal ? '' : sceneKey,
      kind,
      id,
      name: isTotal ? '总计' : (String(name || target?.name || '').trim() || (kind === 'group' ? `群 ${id}` : `账号 ${id}`)),
      tokens: buckets,
      totalTokens: tokens,
      tokensDetail: {
        uncachedInputTokens: buckets.uncachedInputTokens,
        outputTokens: buckets.outputTokens,
        cacheReadTokens: buckets.cacheReadTokens,
        cacheWriteTokens: buckets.cacheWriteTokens,
      },
      costMicros: micros,
      costYuan: micros / 1e6,
      charges: isTotal ? state.totals.charges : (target?.charges || 0),
      firstAt: isTotal ? state.createdAt : (target?.firstAt || 0),
      lastAt: isTotal ? state.createdAt : (target?.lastAt || 0),
      unit,
      unitLabel: billingUnitLabel(unit),
      used: usedValue,
      limit: limitValue,
      limitText: limitText || '',
      limitDisplay: formatLimitText(limitText, unit),
      limited: limitBase !== null,
      remaining: remainingValue,
      percent: pct,
      selfBlocked,
      blocked,
      blockedBy,
    };
  }

  /** 生成供 API/面板使用的完整快照：总计 + 每个私聊账号 + 每个群。 */
  function snapshot({ conversations = [] } = {}) {
    const cfg = readConfig();
    const at = clock();
    ensureModelCosts(at);
    const useModel = modelPricingActive(at);
    const info = pricingInfo(at);
    const effectivePrices = useModel && info?.pricesPerMillion
      ? {
        inputPerMillion: info.pricesPerMillion.input,
        outputPerMillion: info.pricesPerMillion.output,
        cacheReadPerMillion: info.pricesPerMillion.cacheRead,
        cacheWritePerMillion: info.pricesPerMillion.cacheWrite,
      }
      : cfg.prices;
    const pricing = { mode: useModel ? 'model' : 'manual', ...(info || {}) };
    const known = new Map();
    const add = (sceneKey, patch = {}) => {
      const scene = parseSceneKey(sceneKey);
      if (!scene) return;
      const prev = known.get(scene.sceneKey) || { sceneKey: scene.sceneKey, kind: scene.kind, id: scene.id, name: '' };
      const name = String(patch.name ?? '').trim();
      known.set(scene.sceneKey, { ...prev, ...patch, sceneKey: scene.sceneKey, kind: scene.kind, id: scene.id, name: name || prev.name });
    };
    for (const t of Object.values(state.targets)) add(t.sceneKey, { name: t.name });
    for (const conv of Array.isArray(conversations) ? conversations : []) {
      if (conv && parseSceneKey(conv.sceneKey)) add(conv.sceneKey, { name: conv.name || '' });
    }
    for (const id of Object.keys(cfg.limits.accounts)) add(`qq:private:${id}`);
    for (const id of Object.keys(cfg.limits.groups)) add(`qq:group:${id}`);

    const totalOnlyLimits = { total: cfg.limits.total, accounts: {}, groups: {} };
    const totalEval = evaluateBillingUsage({
      sceneKey: 'qq:private:0', totals: state.totals, target: null, limits: totalOnlyLimits, unit: cfg.unit, prices: effectivePrices,
      totalCostMicros: useModel ? state.totals.modelCostMicros : null,
    });
    const totalBlocked = totalEval.allowed === false && totalEval.scope === 'total';
    const totalRow = rowFor({
      sceneKey: 'total', kind: 'total', id: 'total', name: '总计', target: null, cfg, totalBlocked,
      modelCostMicros: useModel ? state.totals.modelCostMicros : null,
    });
    const sessionIdByScene = {};
    const rows = [...known.values()].map((info) => {
      const target = state.targets[info.sceneKey];
      const baseline = state.baselines[info.sceneKey];
      if (baseline?.sessionId) sessionIdByScene[info.sceneKey] = baseline.sessionId;
      return {
        ...rowFor({
          ...info, target, cfg: { ...cfg, prices: effectivePrices }, totalBlocked,
          modelCostMicros: useModel ? target?.modelCostMicros : null,
        }),
        sessionBound: Boolean(baseline?.sessionId),
      };
    });
    const sortRows = (a, b) => (Number(b.blocked) - Number(a.blocked))
      || ((b.lastAt || 0) - (a.lastAt || 0))
      || (b.totalTokens - a.totalTokens)
      || String(a.id).localeCompare(String(b.id));
    const accounts = rows.filter((r) => r.kind === 'private').sort(sortRows);
    const groups = rows.filter((r) => r.kind === 'group').sort(sortRows);
    totalRow.lastAt = rows.reduce((max, r) => Math.max(max, r.lastAt || 0), totalRow.lastAt || 0);
    const trackingError = lastPersistError || lastBulkError || lastError || null;
    return {
      ok: true,
      updatedAt: at,
      ledgerPath: statePath,
      config: {
        unit: cfg.unit,
        unitLabel: billingUnitLabel(cfg.unit),
        prices: effectivePrices,
        manualPrices: cfg.prices,
        pricing,
        limits: cfg.limits,
        pollIntervalMs: cfg.pollIntervalMs,
      },
      pricing,
      totals: {
        ...totalRow,
        tokens: normalizeTokenBuckets(state.totals.buckets),
        totalTokens: totalTokensOf(state.totals.buckets),
        costMicros: totalRow.costMicros,
        costYuan: totalRow.costYuan,
        charges: state.totals.charges,
      },
      total: totalRow,
      rows,
      accounts,
      groups,
      accountCount: accounts.length,
      groupCount: groups.length,
      limitedCount: rows.filter((r) => r.limited).length + (totalRow.limited ? 1 : 0),
      blockedCount: rows.filter((r) => r.blocked).length + (totalRow.blocked ? 1 : 0),
      totalBlocked,
      status: {
        corrupt,
        trackingError: trackingError ? { ...trackingError } : null,
        lastRefreshAt: lastRefreshAt || 0,
        persistenceOk: !lastPersistError,
        usageChannel: source ? 'dsh-session-projection' : 'not_connected',
        sessionIdByScene,
        pricingMigratedAt: state.pricingMeta?.migratedAt || 0,
      },
    };
  }

  return {
    statePath,
    get corrupt() { return corrupt; },
    get state() { return state; },
    get config() { return readConfig(); },
    setUsageSource(fn) { source = typeof fn === 'function' ? fn : null; },
    refresh,
    refreshAll,
    check,
    hasRelevantLimit,
    refreshAndCheck,
    beforeWake,
    creditUsage,
    reset,
    snapshot,
    knownSceneKeys,
  };
}

export { PRICE_KEYS as BILLING_PRICE_KEYS };
