// 联网搜索服务：web_search（Bing / DuckDuckGo / SearXNG / 自定义 JSON API）与
// web_fetch（安全抓取 + HTML 转纯文本）。纯 Node 模块，不依赖任何第三方库或 DSH API。
//
// 本文件为 whale-core 独立实现，统一返回 `{ok:true,...}` / `{ok:false,code,error}`，不向调用方抛异常。
import { readWebSearchSettings } from './defaults.js';
import { safeFetch } from './safe-fetch.js';

const MAX_QUERY_CHARS = 400;
const MAX_TITLE_CHARS = 200;
const MAX_SNIPPET_CHARS = 500;
const MAX_PAGE_CHARS = 500000;

const NAMED_ENTITIES = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  middot: '·',
  copy: '©',
  reg: '®',
  trade: '™',
  laquo: '«',
  raquo: '»',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
  times: '×',
  divide: '÷',
});

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function webError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function errorText(error) {
  return String(error?.message ?? error ?? '未知错误');
}

function fail(code, error, extra = {}) {
  return { ok: false, code, error, ...extra };
}

/** 解码常见 HTML/XML 实体（命名实体 + 十进制/十六进制数字实体）。 */
export function decodeEntities(input) {
  return String(input ?? '')
    .replace(/&#x([0-9a-f]+);/gi, (whole, hex) => {
      const code = Number.parseInt(hex, 16);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return whole;
      if (code >= 0xd800 && code <= 0xdfff) return whole;
      return String.fromCodePoint(code);
    })
    .replace(/&#(\d+);/g, (whole, dec) => {
      const code = Number(dec);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return whole;
      if (code >= 0xd800 && code <= 0xdfff) return whole;
      return String.fromCodePoint(code);
    })
    .replace(/&([a-z][a-z0-9]+);/gi, (whole, name) => {
      const value = NAMED_ENTITIES[name.toLowerCase()];
      return value === undefined ? whole : value;
    });
}

function stripVisibleText(fragment) {
  const text = String(fragment ?? '')
    .replace(/<(script|style|noscript|template|svg|canvas|iframe|object|embed)\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<(?:[^>"']|"[^"]*"|'[^']*')*>/g, ' ');
  return decodeEntities(text).replace(/\s+/g, ' ').trim();
}

function parseAttributes(source) {
  const attrs = {};
  const re = /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = re.exec(String(source ?? '')))) {
    const name = match[1].toLowerCase();
    if (Object.prototype.hasOwnProperty.call(attrs, name)) continue;
    attrs[name] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? '');
  }
  return attrs;
}

function findAnchors(html) {
  const anchors = [];
  const re = /<a\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/a\s*>/gi;
  let match;
  while ((match = re.exec(String(html ?? '')))) {
    const attrs = parseAttributes(match[1]);
    if (!Object.prototype.hasOwnProperty.call(attrs, 'href')) continue;
    anchors.push({ href: attrs.href, className: attrs.class || '', inner: match[2] });
  }
  return anchors;
}

function decodeBase64Url(text) {
  try {
    const normalized = String(text).replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - (normalized.length % 4 || 4)) % 4);
    return Buffer.from(padded, 'base64').toString('utf8');
  } catch {
    return '';
  }
}

/**
 * 归一化结果链接：仅保留 http/https、去掉凭据，并解开 Bing / DuckDuckGo 的跳转包装。
 * 无效或站内包装链接返回空字符串。
 */
export function normalizeResultUrl(raw, base, depth = 0) {
  if (depth > 2) return '';
  let text = String(raw ?? '').trim();
  if (!text) return '';
  if (text.startsWith('//')) text = `https:${text}`;

  let url;
  try {
    url = base ? new URL(text, base) : new URL(text);
  } catch {
    return '';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
  if (url.username || url.password) return '';

  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  // Bing 跳转：https://www.bing.com/ck/a?...&u=a1<base64url>
  if ((host === 'bing.com' || host.endsWith('.bing.com')) && url.pathname.startsWith('/ck/a')) {
    const wrapped = url.searchParams.get('u') || '';
    if (!wrapped.startsWith('a1')) return '';
    const target = decodeBase64Url(wrapped.slice(2));
    return normalizeResultUrl(target, undefined, depth + 1);
  }
  // DuckDuckGo 跳转：//duckduckgo.com/l/?uddg=<encoded target>
  if ((host === 'duckduckgo.com' || host.endsWith('.duckduckgo.com')) && url.pathname.startsWith('/l/')) {
    const target = url.searchParams.get('uddg') || '';
    if (!target) return '';
    return normalizeResultUrl(target, undefined, depth + 1);
  }
  return url.toString();
}

function cleanField(raw, maxChars) {
  return stripVisibleText(raw).slice(0, maxChars);
}

function pushResult(results, seen, { title, url, snippet }, maxResults) {
  const normalized = normalizeResultUrl(url);
  if (!normalized || seen.has(normalized)) return;
  seen.add(normalized);
  const cleanTitle = cleanField(title, MAX_TITLE_CHARS) || normalized;
  const cleanSnippet = cleanField(snippet, MAX_SNIPPET_CHARS);
  results.push({
    title: cleanTitle,
    url: normalized,
    ...(cleanSnippet ? { snippet: cleanSnippet } : {}),
  });
  if (results.length > maxResults) results.length = maxResults;
}

function resolveWithBase(href, base) {
  try {
    return new URL(String(href ?? ''), base).toString();
  } catch {
    return '';
  }
}

/**
 * 解析 Bing HTML 搜索结果页（纯正则，无第三方解析器）。
 * @returns {{title:string,url:string,snippet?:string}[]}
 */
export function parseBingHtml(html, maxResults = 8) {
  const source = String(html ?? '');
  const starts = [];
  const marker = /<li\b[^>]*class\s*=\s*["'][^"']*\bb_algo\b[^"']*["'][^>]*>/gi;
  let match;
  while ((match = marker.exec(source))) {
    starts.push({ start: match.index, bodyStart: marker.lastIndex });
  }
  const results = [];
  const seen = new Set();
  for (let i = 0; i < starts.length && results.length < maxResults; i += 1) {
    const end = i + 1 < starts.length ? starts[i + 1].start : source.length;
    const block = source.slice(starts[i].bodyStart, end);
    const heading = /<h2\b(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/h2\s*>/i.exec(block);
    const anchors = findAnchors(heading ? heading[1] : block);
    const anchor = anchors.find((item) => normalizeResultUrl(item.href, 'https://www.bing.com/')) || findAnchors(block)[0];
    if (!anchor) continue;
    const paragraph = /<p\b(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/p\s*>/i.exec(block);
    pushResult(results, seen, {
      title: anchor.inner,
      url: resolveWithBase(anchor.href, 'https://www.bing.com/'),
      snippet: paragraph ? paragraph[1] : '',
    }, maxResults);
  }
  return results;
}

/**
 * 解析 DuckDuckGo HTML 版结果页（纯正则）。
 * @returns {{title:string,url:string,snippet?:string}[]}
 */
export function parseDuckDuckGoHtml(html, maxResults = 8) {
  const source = String(html ?? '');
  const starts = [];
  const marker = /<div\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
  let match;
  while ((match = marker.exec(source))) {
    const attrs = parseAttributes(match[1]);
    const cls = attrs.class || '';
    if (!/(?:^|\s)result(?:\s|$)/.test(cls)) continue;
    starts.push({
      start: match.index,
      bodyStart: marker.lastIndex,
      isAd: /(?:^|\s)result--ad(?:\s|$)/.test(cls),
    });
  }
  const results = [];
  const seen = new Set();
  for (let i = 0; i < starts.length && results.length < maxResults; i += 1) {
    if (starts[i].isAd) continue;
    const end = i + 1 < starts.length ? starts[i + 1].start : source.length;
    const block = source.slice(starts[i].bodyStart, end);
    const anchors = findAnchors(block);
    const anchor = anchors.find((item) => /(?:^|\s)result__a(?:\s|$)/.test(item.className))
      || anchors.find((item) => normalizeResultUrl(item.href));
    if (!anchor) continue;
    let snippet = '';
    const nodes = /<(a|div|span|td)\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/\1\s*>/gi;
    let node;
    while ((node = nodes.exec(block))) {
      const attrs = parseAttributes(node[2]);
      if (/(?:^|\s)result__snippet(?:\s|$)/.test(attrs.class || '')) {
        snippet = node[3];
        break;
      }
    }
    pushResult(results, seen, {
      title: anchor.inner,
      url: resolveWithBase(anchor.href, 'https://html.duckduckgo.com/'),
      snippet,
    }, maxResults);
  }
  return results;
}

function getPath(value, path) {
  if (!path) return value;
  let cur = value;
  for (const part of String(path).split('.')) {
    if (!part) continue;
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

function mapResultItems(rows, fields, maxResults) {
  const results = [];
  const seen = new Set();
  const {
    titleField = 'title',
    urlField = 'url',
    snippetField = 'snippet',
  } = fields || {};
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!isPlainObject(row)) continue;
    const rawUrl = getPath(row, urlField) ?? getPath(row, 'url') ?? getPath(row, 'link');
    if (typeof rawUrl !== 'string') continue;
    const rawTitle = getPath(row, titleField) ?? getPath(row, 'title') ?? getPath(row, 'name') ?? '';
    const rawSnippet = getPath(row, snippetField)
      ?? getPath(row, 'snippet')
      ?? getPath(row, 'content')
      ?? getPath(row, 'summary')
      ?? getPath(row, 'description')
      ?? '';
    pushResult(results, seen, {
      title: typeof rawTitle === 'string' ? rawTitle : String(rawTitle ?? ''),
      url: rawUrl,
      snippet: typeof rawSnippet === 'string' ? rawSnippet : String(rawSnippet ?? ''),
    }, maxResults);
    if (results.length >= maxResults) break;
  }
  return results;
}

/**
 * 解析 SearXNG JSON 搜索响应。
 */
export function parseSearxngJson(payload, maxResults = 8) {
  let data = payload;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch { return []; }
  }
  const rows = Array.isArray(data?.results) ? data.results : [];
  return mapResultItems(rows, {
    titleField: 'title',
    urlField: 'url',
    snippetField: 'content',
  }, maxResults).map((item) => ({
    title: item.title,
    url: item.url,
    ...(item.snippet ? { snippet: item.snippet } : {}),
  }));
}

function extractCustomRows(payload, resultPath) {
  const candidates = [];
  if (resultPath) candidates.push(resultPath);
  candidates.push('results', 'items', 'data.results', 'data.items', 'webPages.value', 'organic');
  for (const path of candidates) {
    const value = getPath(payload, path);
    if (Array.isArray(value)) return value;
  }
  return Array.isArray(payload) ? payload : [];
}

/**
 * 把 HTML 转为纯文本：去注释、脚本、样式、模板与标签，解码实体，保留基本段落换行。
 */
export function htmlToText(html) {
  let text = String(html ?? '');
  const open = '(?:[^>"\']|"[^"]*"|\'[^\']*\')*';
  text = text.replace(/<!--[\s\S]*?-->/g, '\n');
  text = text.replace(new RegExp(`<(script|style|noscript|template|svg|canvas|iframe|object|embed)\\b${open}>[\\s\\S]*?<\\/\\1\\s*>`, 'gi'), '\n');
  // 页面被截断时可能缺少闭合标签：把残留的脚本/样式块一路丢弃到末尾。
  text = text.replace(new RegExp(`<(script|style|noscript|template|svg|canvas|iframe)\\b${open}>[\\s\\S]*$`, 'gi'), '\n');
  text = text.replace(/<br\s*\/?\s*>/gi, '\n');
  text = text.replace(/<hr\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, '\n');
  text = text.replace(/<\/(p|div|section|article|header|footer|aside|main|nav|li|ul|ol|tr|table|h[1-6]|blockquote|pre|dd|dt|figcaption|title|form|fieldset)\s*>/gi, '\n');
  text = text.replace(/<(?:[^>"']|"[^"]*"|'[^']*')*>/g, ' ');
  text = decodeEntities(text);
  text = text.replace(/\u00a0/g, ' ').replace(/\r\n?/g, '\n');
  text = text.replace(/[ \t\f\v]+/g, ' ');
  text = text.replace(/ *\n */g, '\n');
  text = text.replace(/\n{3,}/g, '\n\n');
  return text.trim();
}

function normalizePlainText(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractHtmlTitle(html) {
  const open = '(?:[^>"\']|"[^"]*"|\'[^\']*\')*';
  const match = new RegExp(`<title\\b${open}>([\\s\\S]*?)<\\/title\\s*>`, 'i').exec(String(html ?? ''));
  return match ? stripVisibleText(match[1]).slice(0, 300) : '';
}

function clipText(text, maxChars) {
  const source = String(text ?? '');
  const limit = Math.max(1, Math.trunc(Number(maxChars) || 1));
  if (source.length <= limit) return { text: source, truncated: false };
  const chars = Array.from(source);
  if (chars.length <= limit) return { text: source, truncated: false };
  return { text: chars.slice(0, limit).join(''), truncated: true };
}

function sanitizeQuery(raw) {
  return String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_QUERY_CHARS);
}

function clampMaxResults(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(20, Math.max(1, Math.round(n)));
}

function providerLabel(provider) {
  switch (provider) {
    case 'bing': return 'Bing';
    case 'duckduckgo': return 'DuckDuckGo';
    case 'searxng': return 'SearXNG';
    case 'custom': return '自定义 API';
    default: return String(provider || '未知提供方');
  }
}

function makeLogger(logger) {
  const write = (level, message) => {
    const fn = logger && typeof logger[level] === 'function' ? logger[level] : null;
    if (!fn) return;
    try { fn.call(logger, `[websearch] ${message}`); } catch { /* 日志失败不影响主流程 */ }
  };
  return {
    debug: (message) => write('debug', message),
    info: (message) => write('info', message),
    warn: (message) => write('warn', message),
    error: (message) => write('error', message),
  };
}

function resolveEndpoint(provider, settings) {
  if (provider === 'bing') {
    if (settings.provider === 'bing' && settings.baseUrl) return settings.baseUrl;
    return settings.providers.bing.endpoint;
  }
  if (provider === 'duckduckgo') {
    if (settings.provider === 'duckduckgo' && settings.baseUrl) return settings.baseUrl;
    return settings.providers.duckduckgo.endpoint;
  }
  if (provider === 'searxng') {
    return settings.baseUrl || settings.providers.searxng.endpoint || '';
  }
  if (provider === 'custom') {
    return settings.providers.custom.endpoint || settings.baseUrl || '';
  }
  return '';
}

function autoProviderOrder(settings) {
  const order = ['bing', 'duckduckgo'];
  if (resolveEndpoint('searxng', settings)) order.push('searxng');
  // auto 里只把显式声明的 custom 端点纳入回退；top-level baseUrl 默认按 SearXNG 解释。
  if (settings.providers.custom.endpoint) order.push('custom');
  return order;
}

function authHeaders(settings) {
  if (!settings.apiKey) return {};
  const prefix = settings.api.authPrefix ?? '';
  return { [settings.api.authHeader]: `${prefix}${settings.apiKey}` };
}

function assertEndpointUrl(endpoint, label) {
  if (!endpoint) throw webError('config_error', `${label} 未配置搜索端点`);
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('protocol');
    }
    if (url.username || url.password) throw new Error('credentials');
    return url;
  } catch {
    throw webError('config_error', `${label} 的搜索端点不是合法的 http/https URL`);
  }
}

/**
 * 创建联网搜索服务。
 * config 每次调用都会重新读取，可在运行中替换/修改 config.webSearch。
 *
 * @param {object} [deps]
 * @param {object|Function} [deps.config]
 * @param {{debug?:Function,info?:Function,warn?:Function,error?:Function}} [deps.logger]
 * @param {Function} [deps.fetchImpl] 注入 fetch（测试用）
 * @param {Function} [deps.dnsLookup] 注入 DNS 解析（测试用）
 */
export function createWebSearchService(deps = {}) {
  const {
    config = {},
    logger = null,
    fetchImpl,
    dnsLookup,
  } = deps || {};
  const log = makeLogger(logger);

  function settings() {
    return readWebSearchSettings(config);
  }

  function getFetch() {
    return fetchImpl || globalThis.fetch;
  }

  function safeOptions(current, extra = {}) {
    return {
      fetchImpl: getFetch(),
      dnsLookup,
      timeoutMs: current.timeoutMs,
      maxBytes: current.fetch.maxBytes,
      maxChars: Infinity,
      allowSchemes: [...current.fetch.allowSchemes],
      blockPrivateIps: current.fetch.blockPrivateIps,
      maxRedirects: current.fetch.maxRedirects,
      userAgent: current.userAgent,
      acceptLanguage: `${current.language},${current.language.split('-')[0]};q=0.9,en;q=0.6`,
      ...extra,
    };
  }

  async function searchBing(query, maxResults, current) {
    const url = assertEndpointUrl(resolveEndpoint('bing', current), 'Bing');
    url.searchParams.set('q', query);
    url.searchParams.set('count', String(Math.min(20, maxResults)));
    if (current.language) url.searchParams.set('setlang', current.language);
    if (current.region) url.searchParams.set('cc', current.region);
    const response = await safeFetch(url.toString(), safeOptions(current, {
      headers: { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.5' },
    }));
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw webError('http_error', `HTTP ${response.statusCode}`);
    }
    return parseBingHtml(response.body, maxResults);
  }

  async function searchDuckDuckGo(query, maxResults, current) {
    const url = assertEndpointUrl(resolveEndpoint('duckduckgo', current), 'DuckDuckGo');
    url.searchParams.set('q', query);
    const region = current.region.toLowerCase();
    const lang = current.language.split('-')[0].toLowerCase();
    if (/^[a-z]{2}$/.test(region) && /^[a-z]{2}$/.test(lang)) {
      url.searchParams.set('kl', `${region}-${lang}`);
    }
    const response = await safeFetch(url.toString(), safeOptions(current, {
      headers: { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.5' },
    }));
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw webError('http_error', `HTTP ${response.statusCode}`);
    }
    return parseDuckDuckGoHtml(response.body, maxResults);
  }

  async function searchSearxng(query, maxResults, current) {
    const url = assertEndpointUrl(resolveEndpoint('searxng', current), 'SearXNG');
    if (!url.pathname || url.pathname === '/') url.pathname = '/search';
    url.searchParams.set('q', query);
    url.searchParams.set('format', 'json');
    if (current.language) url.searchParams.set('language', current.language);
    const response = await safeFetch(url.toString(), safeOptions(current, {
      headers: { accept: 'application/json', ...authHeaders(current) },
    }));
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw webError('http_error', `HTTP ${response.statusCode}`);
    }
    let payload;
    try {
      payload = JSON.parse(response.body);
    } catch {
      throw webError('bad_json', '返回了非 JSON 响应');
    }
    return parseSearxngJson(payload, maxResults);
  }

  async function searchCustom(query, maxResults, current) {
    const endpoint = resolveEndpoint('custom', current);
    if (!endpoint) throw webError('config_error', '自定义 API 未配置搜索端点');
    assertEndpointUrl(endpoint, '自定义 API');
    const api = current.api;
    const baseHeaders = { accept: 'application/json', ...authHeaders(current) };
    let response;
    if (api.method === 'POST') {
      const payload = { [api.queryParam]: query };
      if (api.countParam) payload[api.countParam] = maxResults;
      response = await safeFetch(endpoint, safeOptions(current, {
        method: 'POST',
        headers: { ...baseHeaders, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }));
    } else {
      const url = new URL(endpoint);
      url.searchParams.set(api.queryParam, query);
      if (api.countParam) url.searchParams.set(api.countParam, String(maxResults));
      response = await safeFetch(url.toString(), safeOptions(current, { headers: baseHeaders }));
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw webError('http_error', `HTTP ${response.statusCode}`);
    }
    let payload;
    try {
      payload = JSON.parse(response.body);
    } catch {
      throw webError('bad_json', '返回了非 JSON 响应');
    }
    const rows = extractCustomRows(payload, api.resultPath);
    return mapResultItems(rows, {
      titleField: api.titleField,
      urlField: api.urlField,
      snippetField: api.snippetField,
    }, maxResults);
  }

  async function runProvider(provider, query, maxResults, current) {
    switch (provider) {
      case 'bing':
        return searchBing(query, maxResults, current);
      case 'duckduckgo':
        return searchDuckDuckGo(query, maxResults, current);
      case 'searxng':
        return searchSearxng(query, maxResults, current);
      case 'custom':
        return searchCustom(query, maxResults, current);
      default:
        throw webError('config_error', `未知搜索提供方：${provider}`);
    }
  }

  /**
   * 联网搜索，失败不抛出异常。
   * @param {{query?:string,maxResults?:number}|string} input
   * @returns {Promise<object>} 成功 `{ok:true,query,provider,results,...}`；失败 `{ok:false,code,error}`
   */
  async function search(input = {}) {
    let current;
    try { current = settings(); } catch (error) {
      return fail('config_error', `联网搜索配置无效：${errorText(error)}`);
    }
    if (!current.enabled) return fail('disabled', '联网搜索已关闭');

    const args = typeof input === 'string' ? { query: input } : (isPlainObject(input) ? input : {});
    const query = sanitizeQuery(args.query);
    if (!query) return fail('invalid_args', '查询词不能为空');
    const maxResults = clampMaxResults(args.maxResults, current.maxResults);

    let order;
    if (current.provider === 'auto') {
      order = autoProviderOrder(current);
    } else {
      order = [current.provider];
    }

    const attempts = [];
    let lastEmpty = null;
    for (const provider of order) {
      try {
        const rawResults = await runProvider(provider, query, maxResults, current);
        const results = Array.isArray(rawResults) ? rawResults.slice(0, maxResults) : [];
        const failedBefore = attempts.filter((item) => !item.ok);
        attempts.push({ provider, ok: true, count: results.length });
        if (results.length > 0) {
          const notes = [];
          if (failedBefore.length) {
            notes.push(`${failedBefore.map((item) => `${providerLabel(item.provider)} 不可用（${item.error}）`).join('；')}，已回退到 ${providerLabel(provider)}`);
          }
          return {
            ok: true,
            query,
            provider,
            results,
            ...(notes.length ? { note: notes.join('；') } : {}),
          };
        }
        lastEmpty = provider;
      } catch (error) {
        const message = errorText(error);
        attempts.push({ provider, ok: false, code: error?.code || 'search_failed', error: message });
        log.warn(`${providerLabel(provider)} 搜索失败：${message}`);
      }
    }

    const failures = attempts.filter((item) => !item.ok);
    if (!lastEmpty) {
      const detail = failures.map((item) => `${providerLabel(item.provider)}：${item.error}`).join('；');
      const single = attempts.length === 1 ? attempts[0] : null;
      return fail(
        single ? (single.code || 'search_failed') : 'search_failed',
        single ? `${providerLabel(single.provider)} 搜索失败：${single.error}` : `联网搜索失败：${detail}`,
        single ? { provider: single.provider } : {},
      );
    }

    const notes = [];
    if (failures.length) {
      notes.push(`${failures.map((item) => `${providerLabel(item.provider)} 不可用（${item.error}）`).join('；')}，已回退到 ${providerLabel(lastEmpty)}`);
    }
    notes.push('没有搜到结果（可换个说法或增加限定词；仍为空就不要再重复搜索）');
    return {
      ok: true,
      query,
      provider: lastEmpty,
      results: [],
      note: notes.join('；'),
    };
  }

  /**
   * 抓取网页并转纯文本。失败不抛出异常。
   * @param {{url?:string,maxChars?:number}} input
   */
  async function fetchPage(input = {}) {
    let current;
    try { current = settings(); } catch (error) {
      return fail('config_error', `联网搜索配置无效：${errorText(error)}`);
    }
    if (!current.enabled) return fail('disabled', '联网搜索已关闭');

    const args = isPlainObject(input) ? input : {};
    const rawUrl = String(args.url ?? '').trim();
    if (!rawUrl) return fail('invalid_args', 'URL 不能为空');
    let maxChars = current.fetch.maxChars;
    if (args.maxChars !== undefined && args.maxChars !== null && args.maxChars !== '') {
      const n = Number(args.maxChars);
      if (Number.isFinite(n) && n >= 1) maxChars = Math.min(MAX_PAGE_CHARS, Math.trunc(n));
    }

    try {
      if (typeof getFetch() !== 'function') throw webError('fetch_unavailable', '当前环境没有可用的 fetch');
      // 抓取阶段只按字节限流；字符上限在正文转纯文本之后应用，避免 HTML 标签挤占正文额度。
      const response = await safeFetch(rawUrl, safeOptions(current, {
        maxBytes: current.fetch.maxBytes,
        maxChars: Infinity,
      }));
      if (response.statusCode < 200 || response.statusCode >= 300) {
        return fail('http_error', `网页抓取失败：HTTP ${response.statusCode}`, {
          url: response.url,
          statusCode: response.statusCode,
        });
      }

      const contentType = String(response.contentType || '');
      const lowerType = contentType.toLowerCase();
      let text;
      let title = '';
      if (!lowerType || lowerType.includes('html') || lowerType.includes('xml')) {
        title = extractHtmlTitle(response.body);
        text = htmlToText(response.body);
      } else {
        text = normalizePlainText(response.body);
      }
      const clipped = clipText(text, maxChars);
      return {
        ok: true,
        url: response.url,
        requestedUrl: rawUrl,
        statusCode: response.statusCode,
        contentType,
        title,
        text: clipped.text,
        truncated: Boolean(response.truncated || clipped.truncated),
        chars: clipped.text.length,
        maxChars,
        ...(response.truncated ? { sourceTruncated: true } : {}),
      };
    } catch (error) {
      const message = errorText(error);
      log.warn(`抓取失败：${message}`);
      return fail(error?.code || 'fetch_failed', `网页抓取失败：${message}`);
    }
  }

  /**
   * 工具统一入口：web_search / web_fetch。
   * @param {string} name
   * @param {object} [args]
   */
  async function executeTool(name, args = {}) {
    const tool = String(name ?? '').trim();
    const input = isPlainObject(args) ? args : {};
    try {
      if (tool === 'web_search') {
        return await search({ query: input.query, maxResults: input.maxResults });
      }
      if (tool === 'web_fetch') {
        return await fetchPage({ url: input.url, maxChars: input.maxChars });
      }
      return fail('unknown_tool', `未知联网工具：${tool || '(空)'}`);
    } catch (error) {
      return fail(error?.code || 'tool_error', `工具执行失败：${errorText(error)}`);
    }
  }

  /** 运行态/配置摘要（不返回 apiKey 明文）。 */
  function status() {
    let current;
    try { current = settings(); } catch (error) {
      return { ok: false, code: 'config_error', error: `联网搜索配置无效：${errorText(error)}` };
    }
    const availableProviders = ['bing', 'duckduckgo'];
    if (resolveEndpoint('searxng', current)) availableProviders.push('searxng');
    if (resolveEndpoint('custom', current)) availableProviders.push('custom');
    return {
      ok: true,
      enabled: current.enabled,
      provider: current.provider,
      availableProviders,
      autoOrder: autoProviderOrder(current),
      apiKeyConfigured: Boolean(current.apiKey),
      baseUrl: current.baseUrl,
      timeoutMs: current.timeoutMs,
      maxResults: current.maxResults,
      userAgent: current.userAgent,
      language: current.language,
      region: current.region,
      fetch: {
        maxChars: current.fetch.maxChars,
        maxBytes: current.fetch.maxBytes,
        allowSchemes: [...current.fetch.allowSchemes],
        blockPrivateIps: current.fetch.blockPrivateIps,
        maxRedirects: current.fetch.maxRedirects,
      },
      providers: {
        bing: { endpoint: resolveEndpoint('bing', current) },
        duckduckgo: { endpoint: resolveEndpoint('duckduckgo', current) },
        searxng: {
          endpoint: resolveEndpoint('searxng', current),
          configured: Boolean(resolveEndpoint('searxng', current)),
        },
        custom: {
          endpoint: resolveEndpoint('custom', current),
          configured: Boolean(resolveEndpoint('custom', current)),
        },
      },
      api: { ...current.api },
    };
  }

  return {
    search,
    fetchPage,
    executeTool,
    status,
  };
}

export default createWebSearchService;
