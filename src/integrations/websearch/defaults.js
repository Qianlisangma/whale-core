// 联网搜索默认配置与归一化。
//
//
// 约定：
// - `enabled: true` 只表示「允许被调用」，不会在加载模块时联网；
// - 只有 `search()` / `fetchPage()` / `executeTool()` 真正被调用时才发起网络请求；
// - 所有配置项都可从 config.webSearch（也兼容 websearch / web_search）热调整。

export const WEBSEARCH_PROVIDERS = Object.freeze([
  'auto', 'bing', 'duckduckgo', 'searxng', 'custom',
]);

export const DEFAULT_WEBSEARCH_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36 WhaleCore/0.1';

const DEFAULT_FETCH = Object.freeze({
  maxChars: 50000,
  maxBytes: 1024 * 1024,
  allowSchemes: Object.freeze(['http:', 'https:']),
  blockPrivateIps: true,
  maxRedirects: 5,
});

const DEFAULT_PROVIDERS = Object.freeze({
  bing: Object.freeze({ endpoint: 'https://www.bing.com/search' }),
  duckduckgo: Object.freeze({ endpoint: 'https://html.duckduckgo.com/html/' }),
  searxng: Object.freeze({ endpoint: '' }),
  custom: Object.freeze({ endpoint: '' }),
});

const DEFAULT_API = Object.freeze({
  method: 'GET',
  queryParam: 'q',
  countParam: 'count',
  authHeader: 'Authorization',
  authPrefix: 'Bearer ',
  resultPath: 'results',
  titleField: 'title',
  urlField: 'url',
  snippetField: 'snippet',
});

/**
 * 联网搜索默认配置（冻结对象）。
 * 使用归一化函数前不要直接改它，避免把默认值污染给其它调用方。
 */
export const WEBSEARCH_DEFAULTS = Object.freeze({
  enabled: true,
  provider: 'auto',
  apiKey: '',
  baseUrl: '',
  timeoutMs: 15000,
  maxResults: 8,
  userAgent: DEFAULT_WEBSEARCH_USER_AGENT,
  language: 'zh-CN',
  region: 'CN',
  fetch: DEFAULT_FETCH,
  providers: DEFAULT_PROVIDERS,
  api: DEFAULT_API,
});

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toBool(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (value === 1 || value === '1' || value === 'true') return true;
  if (value === 0 || value === '0' || value === 'false') return false;
  return fallback;
}

function toInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function toText(value, fallback, maxLength = 2048) {
  if (typeof value !== 'string') return fallback;
  const text = value.trim();
  return text ? text.slice(0, maxLength) : fallback;
}

function normalizeSchemes(value) {
  if (!Array.isArray(value)) return [...WEBSEARCH_DEFAULTS.fetch.allowSchemes];
  const allowed = new Set();
  for (const item of value) {
    const scheme = String(item ?? '').trim().toLowerCase();
    const normalized = scheme.endsWith(':') ? scheme : `${scheme}:`;
    // 安全抓取只认 http/https，配置里写别的协议也不会被放行。
    if (normalized === 'http:' || normalized === 'https:') allowed.add(normalized);
  }
  return [...allowed];
}

function normalizeEndpoint(value, fallback = '') {
  if (typeof value !== 'string') return fallback;
  return value.trim().replace(/\/+$/, '').slice(0, 2048);
}

function normalizeProviders(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const read = (name) => {
    const entry = src[name];
    if (typeof entry === 'string') return normalizeEndpoint(entry, DEFAULT_PROVIDERS[name].endpoint);
    if (isPlainObject(entry) && typeof entry.endpoint === 'string') {
      return normalizeEndpoint(entry.endpoint, DEFAULT_PROVIDERS[name].endpoint);
    }
    return DEFAULT_PROVIDERS[name].endpoint;
  };
  return {
    bing: { endpoint: read('bing') },
    duckduckgo: { endpoint: read('duckduckgo') },
    searxng: { endpoint: read('searxng') },
    custom: { endpoint: read('custom') },
  };
}

function normalizeApi(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const method = String(src.method ?? DEFAULT_API.method).toUpperCase() === 'POST' ? 'POST' : 'GET';
  const countRaw = src.countParam === undefined ? DEFAULT_API.countParam : src.countParam;
  const prefixRaw = src.authPrefix === undefined ? DEFAULT_API.authPrefix : src.authPrefix;
  return {
    method,
    queryParam: toText(src.queryParam, DEFAULT_API.queryParam, 64),
    // 空字符串表示不发送数量参数。
    countParam: typeof countRaw === 'string' ? countRaw.trim().slice(0, 64) : DEFAULT_API.countParam,
    authHeader: toText(src.authHeader, DEFAULT_API.authHeader, 128),
    authPrefix: typeof prefixRaw === 'string' ? prefixRaw.slice(0, 64) : DEFAULT_API.authPrefix,
    resultPath: typeof src.resultPath === 'string' ? src.resultPath.trim().slice(0, 128) : DEFAULT_API.resultPath,
    titleField: toText(src.titleField, DEFAULT_API.titleField, 128),
    urlField: toText(src.urlField, DEFAULT_API.urlField, 128),
    snippetField: toText(src.snippetField, DEFAULT_API.snippetField, 128),
  };
}

/**
 * 归一化 webSearch 配置段。未知字段忽略；非法值回退默认值。
 * @param {unknown} raw
 * @returns {object} 全新的配置对象（可直接交给运行时使用）
 */
export function normalizeWebSearchSettings(raw = {}) {
  const src = isPlainObject(raw) ? raw : {};
  const fetchSrc = isPlainObject(src.fetch) ? src.fetch : {};
  const enabled = toBool(src.enabled, WEBSEARCH_DEFAULTS.enabled);
  const providerRaw = String(src.provider ?? '').trim().toLowerCase();
  const provider = WEBSEARCH_PROVIDERS.includes(providerRaw) ? providerRaw : WEBSEARCH_DEFAULTS.provider;

  return {
    enabled,
    provider,
    apiKey: typeof src.apiKey === 'string' ? src.apiKey.trim().slice(0, 8192) : '',
    baseUrl: normalizeEndpoint(src.baseUrl, ''),
    timeoutMs: toInt(src.timeoutMs, WEBSEARCH_DEFAULTS.timeoutMs, 10, 120000),
    maxResults: toInt(src.maxResults, WEBSEARCH_DEFAULTS.maxResults, 1, 20),
    userAgent: toText(src.userAgent, WEBSEARCH_DEFAULTS.userAgent, 300),
    language: toText(src.language, WEBSEARCH_DEFAULTS.language, 32),
    region: toText(src.region, WEBSEARCH_DEFAULTS.region, 16),
    fetch: {
      maxChars: toInt(fetchSrc.maxChars, DEFAULT_FETCH.maxChars, 32, 500000),
      maxBytes: toInt(fetchSrc.maxBytes, DEFAULT_FETCH.maxBytes, 256, 10 * 1024 * 1024),
      allowSchemes: normalizeSchemes(fetchSrc.allowSchemes),
      blockPrivateIps: toBool(fetchSrc.blockPrivateIps, DEFAULT_FETCH.blockPrivateIps),
      maxRedirects: toInt(fetchSrc.maxRedirects, DEFAULT_FETCH.maxRedirects, 0, 10),
    },
    providers: normalizeProviders(src.providers),
    api: normalizeApi(src.api),
  };
}

const SECTION_KEYS = new Set([
  'enabled', 'provider', 'apiKey', 'baseUrl', 'timeoutMs', 'maxResults',
  'userAgent', 'language', 'region', 'fetch', 'providers', 'api',
]);

/**
 * 从完整配置中取出 webSearch 段并归一化。
 * 兼容：
 * - 完整配置 `{ webSearch: {...} }`（推荐）；
 * - 别名 `websearch` / `web_search`；
 * - 直接传入 webSearch 配置段本身（便于测试与独立调用）。
 */
export function readWebSearchSettings(config) {
  let root = config;
  if (typeof config === 'function') {
    try { root = config(); } catch { root = {}; }
  } else if (config && typeof config.get === 'function') {
    try { root = config.get(); } catch { root = {}; }
  }
  if (!isPlainObject(root)) return normalizeWebSearchSettings({});

  for (const key of ['webSearch', 'websearch', 'web_search']) {
    if (Object.prototype.hasOwnProperty.call(root, key)) {
      return normalizeWebSearchSettings(isPlainObject(root[key]) ? root[key] : {});
    }
  }
  for (const key of SECTION_KEYS) {
    if (Object.prototype.hasOwnProperty.call(root, key)) {
      return normalizeWebSearchSettings(root);
    }
  }
  return normalizeWebSearchSettings({});
}

export default WEBSEARCH_DEFAULTS;
