// 共享模型计价：按模型单价 + 时段倍率估算人民币费用。
//
// 口径：
//   · 默认价源是 OpenCode Go 的公开模型列表接口（按每百万 token 美元标价，可带时段倍率）；
//   · 结果统一折算为人民币微元（1 元 = 1,000,000 微元），并保留美元原值方便核对；
//   · 网络不可用时使用内置价目回退；接口返回的未知模型不会被编造价格，而是标记为不可用；
//   · 每个模型/每次扣费都按发生时刻判断高峰倍率；历史费用在账本中入账时固定，不事后回算。
import fs from 'node:fs';
import path from 'node:path';

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function round(value, digits) {
  const p = 10 ** digits;
  return Math.round((Number(value) + Number.EPSILON) * p) / p;
}

const DEFAULT_MODELS_URL = 'https://opencode.ai/inference/go/v1/models';
const PEAK_MULTIPLIER = deepFreeze({
  when: {
    utc_days: { in: ['mon', 'tue', 'wed', 'thu', 'fri'] },
    any: [
      { all: [{ utc_hours: { gte: 1 } }, { utc_hours: { lt: 4 } }] },
      { all: [{ utc_hours: { gte: 6 } }, { utc_hours: { lt: 10 } }] },
    ],
  },
  factor: 2,
});

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

export const BILLING_DEFAULTS = deepFreeze({
  // 是否启用模型计价；关闭后 QQ/B 站回到各自的旧计价字段。
  enabled: true,
  provider: 'opencode-go',
  model: 'deepseek-v4.1-flash',
  // 美元标价换算人民币用的汇率；仅影响估算显示，不影响供应商真实扣费。
  usdToCny: 7.2,
  modelsUrl: DEFAULT_MODELS_URL,
  // 价格表刷新周期（小时）；没有缓存或过期时由宿主触发刷新。
  refreshHours: 12,
  timeoutMs: 8000,
});

export function normalizeBillingConfig(raw = {}) {
  const input = isPlainObject(raw) ? raw : {};
  const enabled = input.enabled !== false;
  const provider = String(input.provider ?? BILLING_DEFAULTS.provider).trim().slice(0, 80) || BILLING_DEFAULTS.provider;
  const model = String(input.model ?? BILLING_DEFAULTS.model).trim().slice(0, 160) || BILLING_DEFAULTS.model;
  const usdToCny = clampNumber(input.usdToCny, 0.1, 100, BILLING_DEFAULTS.usdToCny);
  let modelsUrl = String(input.modelsUrl ?? BILLING_DEFAULTS.modelsUrl).trim() || BILLING_DEFAULTS.modelsUrl;
  try {
    const u = new URL(modelsUrl);
    if (!['http:', 'https:'].includes(u.protocol)) modelsUrl = BILLING_DEFAULTS.modelsUrl;
  } catch {
    modelsUrl = BILLING_DEFAULTS.modelsUrl;
  }
  const refreshHours = clampNumber(input.refreshHours, 1, 168, BILLING_DEFAULTS.refreshHours);
  const timeoutMs = Math.round(clampNumber(input.timeoutMs, 1000, 60000, BILLING_DEFAULTS.timeoutMs));
  return { enabled, provider, model, usdToCny, modelsUrl, refreshHours, timeoutMs };
}

const BUILTIN_MODELS = deepFreeze({
  'deepseek-v4.1-flash': {
    id: 'deepseek-v4.1-flash',
    name: 'DeepSeek V4.1 Flash 1214',
    input: 0.15,
    cacheRead: 0.003,
    cacheWrite: 0,
    output: 0.6,
    multipliers: [PEAK_MULTIPLIER],
  },
  'deepseek-v4-pro': {
    id: 'deepseek-v4-pro',
    name: 'DeepSeek V4 Pro',
    input: 0.66,
    cacheRead: 0.022,
    cacheWrite: 0,
    output: 1.98,
    multipliers: [PEAK_MULTIPLIER],
  },
});

const BUILTIN_ALIASES = Object.freeze({
  'deepseek-flash': 'deepseek-v4.1-flash',
  'deepseek-v4-flash': 'deepseek-v4.1-flash',
  'deepseek-v4-flash-vision-exp': 'deepseek-v4.1-flash',
});

function numberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function cacheWritePrice(raw) {
  const direct = numberOrNull(raw);
  if (direct !== null) return direct;
  if (!isPlainObject(raw)) return null;
  const nums = Object.values(raw).map(numberOrNull).filter((x) => x !== null);
  return nums.length ? Math.min(...nums) : null;
}

function sanitizeMultipliers(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!isPlainObject(item) || !isPlainObject(item.when)) continue;
    const factor = numberOrNull(item.factor);
    if (factor === null || factor <= 0 || factor > 100) continue;
    out.push({ when: item.when, factor });
  }
  return out;
}

/** 把 OpenCode 模型列表响应转换成内部价目表；只保留价格与时段倍率。 */
export function parseOpenCodeModels(payload) {
  const list = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : [];
  const models = {};
  for (const item of list) {
    if (!isPlainObject(item)) continue;
    const id = String(item.id ?? '').trim();
    if (!id) continue;
    const text = item.cost?.text;
    const input = numberOrNull(text?.input?.price);
    const output = numberOrNull(text?.output?.price);
    if (input === null && output === null) continue;
    models[id] = {
      id,
      name: String(item.name ?? id).trim().slice(0, 120) || id,
      input: input ?? 0,
      cacheRead: numberOrNull(text?.input?.cache?.read) ?? 0,
      cacheWrite: cacheWritePrice(text?.input?.cache?.write) ?? 0,
      output: output ?? 0,
      multipliers: sanitizeMultipliers(item.cost?.multipliers),
    };
  }
  return models;
}

function matchHourRange(hour, spec) {
  if (!isPlainObject(spec)) return true;
  const bound = (value) => {
    if (typeof value === 'string') {
      const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
      if (m) return Number(m[1]) + Number(m[2]) / 60;
    }
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };
  for (const [op, cmp] of [['gte', (a, b) => a >= b], ['gt', (a, b) => a > b], ['lte', (a, b) => a <= b], ['lt', (a, b) => a < b]]) {
    if (spec[op] === undefined) continue;
    const b = bound(spec[op]);
    if (b === null || !cmp(hour, b)) return false;
  }
  if (Array.isArray(spec.in)) {
    const list = spec.in.map(bound).filter((x) => x !== null);
    if (!list.some((x) => Math.abs(x - hour) < 1e-9)) return false;
  }
  return true;
}

function matchesWhen(when, ctx) {
  if (when === undefined || when === null) return true;
  if (Array.isArray(when)) return when.every((item) => matchesWhen(item, ctx));
  if (!isPlainObject(when)) return false;
  if (when.all !== undefined && (!Array.isArray(when.all) || !when.all.every((item) => matchesWhen(item, ctx)))) return false;
  if (when.any !== undefined && (!Array.isArray(when.any) || !when.any.some((item) => matchesWhen(item, ctx)))) return false;
  if (when.utc_days !== undefined) {
    const days = Array.isArray(when.utc_days?.in) ? when.utc_days.in.map((x) => String(x).toLowerCase()) : null;
    if (days && !days.includes(ctx.utcDay)) return false;
  }
  if (when.utc_hours !== undefined && !matchHourRange(ctx.utcHour, when.utc_hours)) return false;
  return true;
}

/** 计算某一时刻的倍率（例如高峰 ×2）；无法匹配的时段返回 1。 */
export function multiplierFor(multipliers, atMs = Date.now()) {
  const date = new Date(Number(atMs));
  if (!Number.isFinite(date.getTime())) return 1;
  const dayNames = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const ctx = {
    utcDay: dayNames[date.getUTCDay()],
    utcHour: date.getUTCHours() + date.getUTCMinutes() / 60 + date.getUTCSeconds() / 3600,
  };
  let factor = 1;
  for (const item of Array.isArray(multipliers) ? multipliers : []) {
    if (!isPlainObject(item) || !isPlainObject(item.when)) continue;
    const f = Number(item.factor);
    if (!Number.isFinite(f) || f <= 0 || f > 100) continue;
    if (matchesWhen(item.when, ctx)) factor *= f;
  }
  return factor;
}

export function normalizeUsage(raw = {}) {
  const n = (v) => {
    const x = Number(v);
    return Number.isFinite(x) && x > 0 ? Math.round(x) : 0;
  };
  return {
    uncachedInputTokens: n(raw.uncachedInputTokens ?? raw.inputTokens),
    outputTokens: n(raw.outputTokens),
    cacheReadTokens: n(raw.cacheReadTokens),
    cacheWriteTokens: n(raw.cacheWriteTokens),
  };
}

function findModel(models, modelId) {
  const id = String(modelId ?? '').trim();
  if (!id) return null;
  const direct = models[id] || models[id.toLowerCase()] || Object.values(models).find((m) => m.id.toLowerCase() === id.toLowerCase());
  if (direct) return direct;
  const alias = BUILTIN_ALIASES[id.toLowerCase()];
  return alias ? (models[alias] || null) : null;
}

function priceBookMark(book) {
  const models = book?.models && isPlainObject(book.models) ? book.models : {};
  return {
    source: String(book?.source || 'builtin'),
    fetchedAt: Number(book?.fetchedAt) || 0,
    modelCount: Object.keys(models).length,
  };
}

function quoteFromEntry(entry, rawUsage, atMs, config, meta) {
  const u = normalizeUsage(rawUsage);
  const multiplier = multiplierFor(entry.multipliers, atMs);
  const usd = (
    u.uncachedInputTokens * entry.input
    + u.cacheReadTokens * entry.cacheRead
    + u.cacheWriteTokens * entry.cacheWrite
    + u.outputTokens * entry.output
  ) / 1e6 * multiplier;
  const cny = usd * config.usdToCny;
  const costMicros = Math.max(0, Math.round(cny * 1e6));
  return {
    ok: true,
    currency: 'CNY',
    model: entry.id,
    modelName: entry.name,
    source: meta.source,
    fetchedAt: meta.fetchedAt,
    usdToCny: config.usdToCny,
    multiplier,
    peak: multiplier > 1,
    usdCost: round(usd, 8),
    costMicros,
    costYuan: costMicros / 1e6,
    usdPricesPerMillion: {
      input: entry.input,
      cacheRead: entry.cacheRead,
      cacheWrite: entry.cacheWrite,
      output: entry.output,
    },
    pricesPerMillion: {
      input: round(entry.input * config.usdToCny * multiplier, 6),
      cacheRead: round(entry.cacheRead * config.usdToCny * multiplier, 6),
      cacheWrite: round(entry.cacheWrite * config.usdToCny * multiplier, 6),
      output: round(entry.output * config.usdToCny * multiplier, 6),
    },
    tokens: u,
  };
}

/**
 * 创建共享计价服务。只读配置，不修改配置；刷新结果写入 <dataDir>/state/billing/prices-cache.json。
 */
export function createBillingPricing({
  getConfig = () => ({}),
  dataDir = '',
  fetchImpl = null,
  logger = null,
  now = () => Date.now(),
  cacheFile = '',
} = {}) {
  const root = dataDir ? path.resolve(String(dataDir)) : '';
  const file = cacheFile || (root ? path.join(root, 'state', 'billing', 'prices-cache.json') : '');
  let book = { source: 'builtin', fetchedAt: 0, models: { ...BUILTIN_MODELS } };
  let lastError = '';
  let lastRefreshAttemptAt = 0;
  let inFlight = null;

  function readConfig() {
    let raw;
    try { raw = getConfig(); } catch { raw = {}; }
    return normalizeBillingConfig(isPlainObject(raw?.billing) ? raw.billing : raw);
  }

  function logWarn(message) {
    try {
      const fn = logger?.warn || logger?.info;
      if (typeof fn === 'function') fn.call(logger, `[billing-pricing] ${message}`);
    } catch {}
  }

  function loadCache() {
    if (!file) return;
    try {
      const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(text);
      if (!isPlainObject(parsed) || !isPlainObject(parsed.models)) return;
      const models = { ...BUILTIN_MODELS };
      for (const [id, entry] of Object.entries(parsed.models)) {
        if (!isPlainObject(entry)) continue;
        models[id] = {
          id,
          name: String(entry.name ?? id).slice(0, 120),
          input: numberOrNull(entry.input) ?? 0,
          cacheRead: numberOrNull(entry.cacheRead) ?? 0,
          cacheWrite: numberOrNull(entry.cacheWrite) ?? 0,
          output: numberOrNull(entry.output) ?? 0,
          multipliers: sanitizeMultipliers(entry.multipliers),
        };
      }
      book = {
        source: String(parsed.source || 'cache'),
        fetchedAt: Number(parsed.fetchedAt) || 0,
        models,
      };
    } catch (e) {
      if (e?.code !== 'ENOENT') logWarn(`读取价格缓存失败，使用内置价目：${e?.message || e}`);
    }
  }

  function saveCache() {
    if (!file) return false;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, ...priceBookMark(book), models: book.models }, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, file);
      return true;
    } catch (e) {
      logWarn(`写入价格缓存失败：${e?.message || e}`);
      return false;
    }
  }

  loadCache();

  function metaFor(config, atMs) {
    const entry = findModel(book.models, config.model);
    const multiplier = entry ? multiplierFor(entry.multipliers, atMs) : 1;
    return {
      enabled: config.enabled,
      provider: config.provider,
      model: config.model,
      modelName: entry?.name || '',
      currency: 'CNY',
      usdToCny: config.usdToCny,
      source: book.source,
      fetchedAt: book.fetchedAt,
      refreshHours: config.refreshHours,
      modelsUrl: config.modelsUrl,
      lastError,
      lastRefreshAttemptAt,
      available: Boolean(config.enabled && entry),
      peak: multiplier > 1,
      multiplier,
      usdPricesPerMillion: entry ? {
        input: entry.input,
        cacheRead: entry.cacheRead,
        cacheWrite: entry.cacheWrite,
        output: entry.output,
      } : null,
      pricesPerMillion: entry ? {
        input: round(entry.input * config.usdToCny * multiplier, 6),
        cacheRead: round(entry.cacheRead * config.usdToCny * multiplier, 6),
        cacheWrite: round(entry.cacheWrite * config.usdToCny * multiplier, 6),
        output: round(entry.output * config.usdToCny * multiplier, 6),
      } : null,
    };
  }

  function describe(atMs = now()) {
    return metaFor(readConfig(), atMs);
  }

  function quote(usage, atMs = now()) {
    const config = readConfig();
    if (!config.enabled) return { ok: false, code: 'pricing_disabled', model: config.model };
    const entry = findModel(book.models, config.model);
    if (!entry) return { ok: false, code: 'model_not_found', model: config.model, source: book.source };
    return quoteFromEntry(entry, usage, atMs, config, priceBookMark(book));
  }

  function isStale(config) {
    if (!book.fetchedAt) return true;
    return (now() - book.fetchedAt) >= config.refreshHours * 3600 * 1000;
  }

  async function refresh({ force = false } = {}) {
    const config = readConfig();
    if (!config.enabled) return { ok: false, error: 'pricing_disabled' };
    if (typeof fetchImpl !== 'function') return { ok: false, error: 'fetch_unavailable' };
    if (!force && !isStale(config)) {
      return { ok: true, skipped: true, ...priceBookMark(book), error: lastError };
    }
    if (inFlight) return inFlight;
    inFlight = (async () => {
      lastRefreshAttemptAt = now();
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => { try { controller.abort(); } catch {} }, config.timeoutMs) : null;
      try {
        const res = await fetchImpl(config.modelsUrl, {
          method: 'GET',
          headers: { accept: 'application/json', 'user-agent': 'whale-core-billing/1.0' },
          ...(controller ? { signal: controller.signal } : {}),
        });
        if (res && res.ok === false) throw new Error(`HTTP ${res.status || 'error'}`);
        const payload = res && typeof res.json === 'function'
          ? await res.json()
          : JSON.parse(String(await res.text()));
        const models = parseOpenCodeModels(payload);
        if (!Object.keys(models).length) throw new Error('empty_model_list');
        book = {
          source: config.provider || 'opencode-go',
          fetchedAt: now(),
          models: { ...BUILTIN_MODELS, ...models },
        };
        lastError = '';
        saveCache();
        return { ok: true, ...priceBookMark(book) };
      } catch (e) {
        lastError = String(e?.message || e).slice(0, 240);
        logWarn(`刷新模型单价失败，保留${book.source === 'builtin' ? '内置' : '已有'}价目：${lastError}`);
        return { ok: false, error: lastError, ...priceBookMark(book) };
      } finally {
        if (timer) clearTimeout(timer);
        inFlight = null;
      }
    })();
    return inFlight;
  }

  async function refreshIfStale() {
    const config = readConfig();
    if (!config.enabled) return { ok: false, error: 'pricing_disabled' };
    if (!isStale(config)) return { ok: true, skipped: true, ...priceBookMark(book), error: lastError };
    return refresh({ force: false });
  }

  return {
    describe,
    quote,
    refresh,
    refreshIfStale,
    isAvailable: () => describe().available,
    get config() { return readConfig(); },
    get cachePath() { return file; },
    get book() { return priceBookMark(book); },
  };
}

export default createBillingPricing;
