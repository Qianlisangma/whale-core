// 只读优先的 HTTP(S) 安全抓取（web_fetch 的底层）。
//
// 本文件为 whale-core 独立实现，改用可注入的 fetch / dnsLookup，便于离线测试。
//
// 边界：
// - 只允许 http/https（还可在 allowSchemes 中进一步收紧）；
// - 拒绝 URL 内嵌凭据、localhost/.local/.internal、回环/私网/链路本地/元数据等地址；
// - 域名先解析，校验每一个解析结果；解析到任一内网地址即拒绝；
// - 手动跟随重定向，每一跳都重新校验协议、主机与解析结果；
// - 整个请求（含重定向链与读正文）共享总超时，正文按字节上限流式截断。
//
// 说明：标准 fetch 会在连接时重新解析 DNS。这里保证「发起连接前所有已解析地址均合法」，
// 若需要防 DNS rebinding 的最后一步，可由宿主注入带固定解析地址的 fetchImpl。
import dns from 'node:dns';
import net from 'node:net';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_MAX_BYTES = 1024 * 1024;
const DEFAULT_MAX_CHARS = 200000;
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36 WhaleCore/0.1';
const DEFAULT_ACCEPT =
  'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5';

export class SafeFetchError extends Error {
  constructor(message, code = 'fetch_error') {
    super(message);
    this.name = 'SafeFetchError';
    this.code = code;
  }
}

function fail(code, message) {
  return new SafeFetchError(message, code);
}

function parseIPv4(ip) {
  const parts = String(ip ?? '').split('.');
  if (parts.length !== 4) return null;
  const out = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

function isPrivateIPv4(octets) {
  if (!octets) return true;
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127) return true; // 本网、私网、回环
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / 部分云元数据网段
  if (a === 169 && b === 254) return true; // 链路本地 / 云元数据 169.254.169.254
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && c === 0) return true; // IETF 协议保留
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 6to4 中继任播（已弃用）
  if (a === 198 && (b === 18 || b === 19)) return true; // 基准测试 / 部分 TUN fake-IP
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // 组播与保留地址
  return false;
}

function parseIPv6Groups(raw) {
  let s = String(raw ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!s || s.includes('%')) return null;

  // 兼容尾部内嵌 IPv4（如 ::ffff:127.0.0.1）。
  const lastColon = s.lastIndexOf(':');
  if (lastColon >= 0 && s.slice(lastColon + 1).includes('.')) {
    const v4 = parseIPv4(s.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    s = `${s.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = s.split('::');
  if (halves.length > 2) return null;
  let groups;
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves[1] ? halves[1].split(':') : [];
    const fill = 8 - left.length - right.length;
    if (fill < 1) return null;
    groups = [...left, ...Array(fill).fill('0'), ...right];
  } else {
    groups = halves[0] ? halves[0].split(':') : [];
    if (groups.length !== 8) return null;
  }
  if (groups.length !== 8) return null;

  const out = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    out.push(Number.parseInt(group, 16));
  }
  return out;
}

function groupsToBigInt(groups) {
  let value = 0n;
  for (const group of groups) value = (value << 16n) | BigInt(group);
  return value;
}

function v6Prefix(raw) {
  const groups = parseIPv6Groups(raw);
  return groups ? groupsToBigInt(groups) : null;
}

function inV6Prefix(value, prefix, bits) {
  if (prefix === null) return false;
  const shift = BigInt(128 - bits);
  return (value >> shift) === (prefix >> shift);
}

const V6_BLOCKED = [
  [v6Prefix('::'), 96], // 未指定 / IPv4-compatible（含 :: 与 ::1）
  [v6Prefix('::ffff:0:0:0'), 96], // IPv4-translated
  [v6Prefix('fc00::'), 7], // 唯一本地地址
  [v6Prefix('fe80::'), 10], // 链路本地
  [v6Prefix('fec0::'), 10], // 站点本地（已弃用，仍按内网处理）
  [v6Prefix('ff00::'), 8], // 组播
  [v6Prefix('100::'), 64], // 丢弃前缀
  [v6Prefix('2001::'), 32], // Teredo（可能封装内网 IPv4，整体拒绝）
  [v6Prefix('2001:2::'), 48], // 基准测试
  [v6Prefix('2001:10::'), 28], // ORCHID
  [v6Prefix('2001:20::'), 28], // ORCHIDv2
  [v6Prefix('2001:db8::'), 32], // 文档地址
  [v6Prefix('64:ff9b:1::'), 48], // 本地 NAT64 前缀
];
const V6_MAPPED = v6Prefix('::ffff:0:0');
const V6_NAT64 = v6Prefix('64:ff9b::');
const V6_6TO4 = v6Prefix('2002::');

function ipv4FromLow32(value) {
  const n = Number(value & 0xffffffffn);
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
}

/**
 * 判断是否为不可访问的内网/保留地址。非法 IP 一律视为私有（fail closed）。
 * @param {string} ip
 * @returns {boolean}
 */
export function isPrivateIp(ip) {
  const raw = String(ip ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!raw || raw.includes('%')) return true;
  const family = net.isIP(raw);
  if (family === 4) return isPrivateIPv4(parseIPv4(raw));
  if (family !== 6) return true;

  const groups = parseIPv6Groups(raw);
  if (!groups) return true;
  const value = groupsToBigInt(groups);
  for (const [prefix, bits] of V6_BLOCKED) {
    if (inV6Prefix(value, prefix, bits)) return true;
  }
  // IPv4-mapped ::ffff:0:0/96
  if (inV6Prefix(value, V6_MAPPED, 96)) return isPrivateIPv4(ipv4FromLow32(value));
  // 公网 NAT64 64:ff9b::/96：按内嵌 IPv4 判断
  if (inV6Prefix(value, V6_NAT64, 96)) return isPrivateIPv4(ipv4FromLow32(value));
  // 6to4 2002::/16：按内嵌 IPv4 判断
  if (inV6Prefix(value, V6_6TO4, 16)) {
    return isPrivateIPv4(ipv4FromLow32(value >> 80n));
  }
  return false;
}

function normalizeHostname(input) {
  return String(input ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

function isBlockedHostname(hostname) {
  const h = normalizeHostname(hostname);
  if (!h) return true;
  if (
    h === 'localhost' ||
    h === 'localhost.localdomain' ||
    h === 'ip6-localhost' ||
    h === 'ip6-loopback' ||
    h === 'metadata'
  ) return true;
  if (
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h.endsWith('.home.arpa')
  ) return true;
  return false;
}

function normalizeAllowedSchemes(input) {
  const list = input === undefined
    ? ['http:', 'https:']
    : (Array.isArray(input) || input instanceof Set ? [...input] : ['http:', 'https:']);
  const out = new Set();
  for (const item of list) {
    const raw = String(item ?? '').trim().toLowerCase();
    const scheme = raw.endsWith(':') ? raw : `${raw}:`;
    if (scheme === 'http:' || scheme === 'https:') out.add(scheme);
  }
  return out;
}

const defaultDnsLookup = (hostname, options) => dns.promises.lookup(hostname, options);

function normalizeLookupResult(raw) {
  const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  const out = [];
  for (const item of list) {
    const address = typeof item === 'string' ? item : String(item?.address ?? '');
    const clean = address.replace(/^\[|\]$/g, '').trim();
    if (!net.isIP(clean)) {
      throw fail('dns_error', '域名解析结果不是有效 IP');
    }
    out.push(clean);
  }
  return out;
}

/**
 * 解析域名并校验全部结果。
 * @param {string} hostname
 * @param {object} [options]
 * @param {Function} [options.dnsLookup] 可注入 `(host, {all:true,verbatim:true}) => Promise`
 * @param {boolean} [options.blockPrivateIps=true]
 * @param {number} [options.timeoutMs=5000]
 * @returns {Promise<string[]>} 已通过校验的地址列表
 */
export async function resolveSafeAddresses(hostname, options = {}) {
  const host = normalizeHostname(hostname);
  if (!host) throw fail('blocked_host', '禁止访问内网/本机地址');
  const checkPrivate = options.blockPrivateIps !== false;
  if (checkPrivate && isBlockedHostname(host)) {
    throw fail('blocked_host', '禁止访问内网/本机地址');
  }

  const literalFamily = net.isIP(host);
  if (literalFamily) {
    if (checkPrivate && isPrivateIp(host)) {
      throw fail('blocked_address', '禁止访问内网/本机地址');
    }
    return [host];
  }
  // 显式关闭内网校验时不做 DNS 预解析，由 fetch 自行连接。
  if (!checkPrivate) return [];

  const lookup = options.dnsLookup ?? defaultDnsLookup;
  if (typeof lookup !== 'function') throw fail('dns_error', 'dnsLookup 必须是函数');
  const budget = Math.max(1, Math.min(Number(options.timeoutMs) || 5000, 5000));
  let timer = null;
  let raw;
  try {
    raw = await Promise.race([
      Promise.resolve().then(() => lookup(host, { all: true, verbatim: true })),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(fail('dns_timeout', `域名解析超时：${host}`)), budget);
      }),
    ]);
  } catch (error) {
    if (error instanceof SafeFetchError) throw error;
    throw fail('dns_error', `域名解析失败：${host}（${error?.message || error}）`);
  } finally {
    if (timer) clearTimeout(timer);
  }

  let addresses;
  try {
    addresses = normalizeLookupResult(raw);
  } catch (error) {
    if (error instanceof SafeFetchError) throw error;
    throw fail('dns_error', '域名解析结果无效');
  }
  if (!addresses.length) throw fail('dns_error', `域名没有解析结果：${host}`);
  for (const address of addresses) {
    if (checkPrivate && isPrivateIp(address)) {
      throw fail('blocked_address', `${host} 解析到内网/本机地址，已阻止`);
    }
  }
  return addresses;
}

/**
 * 校验 URL 与主机地址，返回最终 URL 与已校验地址。
 * @param {string} raw
 * @param {object} [options]
 * @returns {Promise<{url: URL, addresses: string[]}>}
 */
export async function validateFetchUrl(raw, options = {}) {
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    throw fail('invalid_url', 'URL 无效');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw fail('scheme_not_allowed', '仅允许 http/https');
  }
  const allowed = normalizeAllowedSchemes(options.allowSchemes);
  if (!allowed.has(url.protocol)) {
    throw fail('scheme_not_allowed', `协议 ${url.protocol} 未被允许`);
  }
  if (url.username || url.password) {
    throw fail('credentials_in_url', 'URL 不能包含用户名或密码');
  }
  const addresses = await resolveSafeAddresses(url.hostname, {
    dnsLookup: options.dnsLookup,
    blockPrivateIps: options.blockPrivateIps !== false,
    timeoutMs: options.timeoutMs,
  });
  return { url, addresses };
}

function mergeHeaders(base, extra) {
  const out = {};
  const put = (key, value) => {
    const k = String(key ?? '').trim().toLowerCase();
    if (k) out[k] = String(value);
  };
  for (const [key, value] of Object.entries(base || {})) {
    if (value !== undefined && value !== null) put(key, value);
  }
  if (extra && typeof extra === 'object') {
    for (const [key, value] of Object.entries(extra)) {
      const k = String(key ?? '').trim().toLowerCase();
      if (!k) continue;
      if (value === undefined || value === null || value === false) delete out[k];
      else put(k, value);
    }
  }
  return out;
}

function getHeader(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    const value = headers.get(name);
    return value === undefined || value === null ? '' : String(value);
  }
  const wanted = String(name).toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() === wanted && value !== undefined && value !== null) {
      return String(value);
    }
  }
  return '';
}

function charsetFromContentType(contentType) {
  const m = /charset\s*=\s*"?([^\s;"]+)/i.exec(String(contentType || ''));
  return m ? m[1] : 'utf-8';
}

function decodeBuffer(buffer, charset) {
  try {
    return new TextDecoder(charset || 'utf-8').decode(buffer);
  } catch {
    return new TextDecoder('utf-8').decode(buffer);
  }
}

async function readResponseBody(response, maxBytes) {
  const contentType = getHeader(response.headers, 'content-type');
  const charset = charsetFromContentType(contentType);
  const lengthHeader = getHeader(response.headers, 'content-length');
  const length = Number(lengthHeader);
  if (lengthHeader && Number.isFinite(length) && length > maxBytes) {
    throw fail('response_too_large', `响应体超过大小限制（${maxBytes} 字节）`);
  }

  const bodyStream = response.body;
  if (bodyStream && typeof bodyStream.getReader === 'function') {
    const reader = bodyStream.getReader();
    const chunks = [];
    let total = 0;
    let truncated = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
        const remaining = maxBytes - total;
        if (chunk.length > remaining) {
          if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
          total = maxBytes;
          truncated = true;
          try { await reader.cancel(); } catch { /* 忽略取消异常 */ }
          break;
        }
        chunks.push(chunk);
        total += chunk.length;
      }
    } finally {
      try { reader.releaseLock?.(); } catch { /* 忽略 */ }
    }
    const buffer = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), total);
    return {
      body: decodeBuffer(buffer, charset),
      byteTruncated: truncated,
      bytes: total,
      contentType,
    };
  }

  if (typeof response.arrayBuffer === 'function') {
    const raw = await response.arrayBuffer();
    const buffer = Buffer.from(raw);
    const truncated = buffer.length > maxBytes;
    const usable = truncated ? buffer.subarray(0, maxBytes) : buffer;
    return {
      body: decodeBuffer(usable, charset),
      byteTruncated: truncated,
      bytes: usable.length,
      contentType,
    };
  }

  if (typeof response.text === 'function') {
    const text = String(await response.text());
    const buffer = Buffer.from(text, 'utf8');
    if (buffer.length > maxBytes) {
      return {
        body: decodeBuffer(buffer.subarray(0, maxBytes), charset),
        byteTruncated: true,
        bytes: maxBytes,
        contentType,
      };
    }
    return { body: text, byteTruncated: false, bytes: buffer.length, contentType };
  }

  throw fail('invalid_response', '响应对象不支持读取正文');
}

function cancelBody(response) {
  try {
    const result = response?.body?.cancel?.();
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch { /* 忽略 */ }
}

async function requestHop({
  url, method, headers, body, fetchImpl, budgetMs, timeoutMs, maxBytes,
}) {
  if (budgetMs <= 0) throw fail('timeout', `请求超时（${timeoutMs}ms）`);
  const controller = new AbortController();
  let timedOut = false;
  let timer = null;

  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(fail('timeout', `请求超时（${timeoutMs}ms）`));
      try { controller.abort(); } catch { /* 忽略 */ }
    }, budgetMs);
  });

  const work = (async () => {
    const init = {
      method,
      headers,
      redirect: 'manual',
      signal: controller.signal,
    };
    if (body !== undefined && body !== null && method !== 'GET' && method !== 'HEAD') {
      init.body = body;
    }
    const response = await fetchImpl(url.toString(), init);
    if (!response || typeof response !== 'object') {
      throw fail('invalid_response', '网络请求没有返回响应对象');
    }
    const status = Number(response.status ?? response.statusCode ?? 0);
    if (REDIRECT_STATUSES.has(status)) {
      const location = getHeader(response.headers, 'location');
      cancelBody(response);
      return { status, redirect: true, location };
    }
    const data = await readResponseBody(response, maxBytes);
    return { status, redirect: false, ...data };
  })();

  try {
    return await Promise.race([work, timeoutPromise]);
  } catch (error) {
    if (timedOut || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
      throw fail('timeout', `请求超时（${timeoutMs}ms）`);
    }
    if (error instanceof SafeFetchError) throw error;
    throw fail('fetch_failed', `网络请求失败：${error?.message || error}`);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function clipChars(text, maxChars) {
  if (!Number.isFinite(maxChars) || text.length <= maxChars) return text;
  let end = Math.max(0, Math.floor(maxChars));
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

/**
 * 安全抓取 URL。
 *
 * @param {string} urlString
 * @param {object|number} [rawOptions]
 * @param {Function} [rawOptions.fetchImpl] 可注入 fetch
 * @param {Function} [rawOptions.dnsLookup] 可注入 DNS 解析
 * @param {boolean} [rawOptions.blockPrivateIps=true]
 * @param {string[]} [rawOptions.allowSchemes=['http:','https:']]
 * @param {number} [rawOptions.timeoutMs=15000] 整个请求的总时限
 * @param {number} [rawOptions.maxBytes=1048576] 读取正文的字节上限
 * @param {number} [rawOptions.maxChars=200000] 返回文本的字符上限（Infinity 表示不额外截断）
 * @param {number} [rawOptions.maxRedirects=5]
 * @param {string} [rawOptions.method='GET'] GET / HEAD / POST
 * @param {string|Uint8Array} [rawOptions.body]
 * @param {object} [rawOptions.headers]
 * @param {string} [rawOptions.userAgent]
 * @returns {Promise<{url:string,statusCode:number,status:number,body:string,truncated:boolean,contentType:string,bytesRead:number}>}
 */
export async function safeFetch(urlString, rawOptions = {}) {
  const options = typeof rawOptions === 'number'
    ? { maxChars: rawOptions }
    : (rawOptions && typeof rawOptions === 'object' ? rawOptions : {});

  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Math.round(Number(options.timeoutMs))
    : DEFAULT_TIMEOUT_MS;
  const maxBytes = Number.isFinite(Number(options.maxBytes)) && Number(options.maxBytes) > 0
    ? Math.round(Number(options.maxBytes))
    : DEFAULT_MAX_BYTES;
  const maxChars = options.maxChars === Infinity
    ? Infinity
    : (Number.isFinite(Number(options.maxChars)) && Number(options.maxChars) > 0
      ? Math.round(Number(options.maxChars))
      : DEFAULT_MAX_CHARS);
  const maxRedirects = Number.isInteger(Number(options.maxRedirects)) && Number(options.maxRedirects) >= 0
    ? Number(options.maxRedirects)
    : DEFAULT_MAX_REDIRECTS;
  const blockPrivateIps = options.blockPrivateIps !== false;
  const allowSchemes = normalizeAllowedSchemes(options.allowSchemes);
  const dnsLookup = options.dnsLookup ?? defaultDnsLookup;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw fail('fetch_unavailable', '当前环境没有可用的 fetch');

  let method = String(options.method ?? 'GET').trim().toUpperCase();
  if (!['GET', 'HEAD', 'POST'].includes(method)) {
    throw fail('invalid_method', 'safeFetch 仅支持 GET / HEAD / POST');
  }
  let body = options.body;
  if (body !== undefined && body !== null && typeof body !== 'string' && !(body instanceof Uint8Array)) {
    throw fail('invalid_body', '请求体必须是字符串或 Uint8Array');
  }

  const headers = mergeHeaders({
    'user-agent': options.userAgent || DEFAULT_UA,
    accept: options.accept || DEFAULT_ACCEPT,
    'accept-language': options.acceptLanguage || 'zh-CN,zh;q=0.9,en;q=0.6',
  }, options.headers);
  if (body !== undefined && body !== null && !headers['content-type']) {
    headers['content-type'] = 'text/plain; charset=utf-8';
  }

  const deadline = Date.now() + timeoutMs;
  const validateOptions = () => ({
    allowSchemes,
    blockPrivateIps,
    dnsLookup,
    timeoutMs: Math.max(1, deadline - Date.now()),
  });

  let { url } = await validateFetchUrl(urlString, validateOptions());
  let redirects = 0;

  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw fail('timeout', `请求超时（${timeoutMs}ms）`);
    const hop = await requestHop({
      url,
      method,
      headers,
      body,
      fetchImpl,
      budgetMs: remaining,
      timeoutMs,
      maxBytes,
    });

    if (hop.redirect) {
      if (redirects >= maxRedirects) {
        throw fail('too_many_redirects', '重定向次数过多，已停止');
      }
      if (!hop.location) {
        throw fail('invalid_redirect', `重定向缺少 Location（HTTP ${hop.status}）`);
      }
      let nextRaw;
      try {
        nextRaw = new URL(hop.location, url).toString();
      } catch {
        throw fail('invalid_redirect', '重定向地址无效');
      }
      redirects += 1;
      const validated = await validateFetchUrl(nextRaw, validateOptions());
      if (hop.status === 303 || ((hop.status === 301 || hop.status === 302) && method !== 'GET' && method !== 'HEAD')) {
        method = 'GET';
        body = undefined;
        delete headers['content-type'];
        delete headers['content-length'];
      }
      url = validated.url;
      continue;
    }

    let text = hop.body ?? '';
    let truncated = Boolean(hop.byteTruncated);
    if (Number.isFinite(maxChars) && text.length > maxChars) {
      text = clipChars(text, maxChars);
      truncated = true;
    }
    return {
      url: url.toString(),
      statusCode: hop.status,
      status: hop.status,
      body: text,
      truncated,
      contentType: hop.contentType || '',
      bytesRead: hop.bytes ?? Buffer.byteLength(text, 'utf8'),
    };
  }
}

export default safeFetch;
