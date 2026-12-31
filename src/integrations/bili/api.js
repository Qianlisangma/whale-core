// B站 API 客户端（独立实现，零第三方依赖，只用 Node 内置 fetch / crypto）。
//
//   · `src/bili-api.js`（只读动态 / 视频信息 / 空间动态 item 解析）
//
// 安全约定：
//   · 凭据只来自调用方传入的 credentials 对象；绝不出现在请求结果、错误或日志中。
//   · 所有方法都不抛异常：返回 `{ ok:true, ... }` 或 `{ ok:false, code, error, ... }`。
//   · 写操作失败时 `ambiguous:true` 表示「请求可能已到达 B 站但没拿到确定答复」（超时/断网/5xx/非 JSON），
//     上层应记为 outcome='unknown' 而不是 failed。
import crypto from 'node:crypto';
import { buildCookieHeader, credentialStatus, normalizeCredentials } from './credentials.js';

export const BILI_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
export const BILI_API_BASE = 'https://api.bilibili.com';
export const BILI_VC_API_BASE = 'https://api.vc.bilibili.com';
export const BILI_LIVE_API_BASE = 'https://api.live.bilibili.com';

export const BV_RE = /^BV[0-9A-Za-z]{10}$/;

export const MIXIN_TAB = Object.freeze([
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61,
  26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36,
  20, 34, 44, 52,
]);

export const BILI_CODE_HINTS = Object.freeze({
  '-101': '账号未登录（cookie 失效或没带登录态）',
  '-111': 'csrf 校验失败：bili_jct 不对或与 SESSDATA 不是同一个号',
  '-400': '请求参数错误',
  '-403': '权限不足',
  '-404': '无此项',
  '-412': '请求被拦截（风控）',
  '-509': '请求过于频繁（风控）',
  12002: '评论区已关闭',
  12015: '评论失败，可能被风控',
  12022: '评论已经被删除',
  12035: '评论被折叠',
  12051: '评论过于频繁',
  12009: '评论内容重复或包含敏感词',
});

export const BILI_RISK_CODES = Object.freeze(new Set([-509, -412, 12015, 12051]));

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}

export function isBv(value) {
  return BV_RE.test(String(value ?? '').trim());
}

function stripHtml(value, max = 300) {
  return String(value ?? '')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&#x27;/gi, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function n(value, fallback = 0) {
  const x = Number(value);
  return Number.isFinite(x) ? x : fallback;
}

function intParam(value, fallback, min, max) {
  const x = Number(value);
  if (!Number.isFinite(x)) return fallback;
  return Math.min(max, Math.max(min, Math.round(x)));
}

function httpsify(url) {
  return String(url ?? '').trim().replace(/^http:\/\//i, 'https://').replace(/^\/\//, 'https://');
}

// ── WBI 签名（纯函数）─────────────────────────────────────────────────────

export function wbiKeyFromUrls(imgUrl, subUrl) {
  const keyOf = (u) => {
    const s = String(u ?? '');
    const end = s.lastIndexOf('.');
    const slash = s.lastIndexOf('/');
    if (end <= slash) return '';
    return s.slice(slash + 1, end);
  };
  const raw = keyOf(imgUrl) + keyOf(subUrl);
  if (raw.length < 64) return '';
  return MIXIN_TAB.map((i) => raw[i]).join('').slice(0, 32);
}

function cleanWbiValue(value) {
  return String(value).replace(/[!'()*]/g, '');
}

/**
 * @returns {{ w_rid:string, wts:number, query:string }} query 形如 `w_rid=...&wts=...`
 */
export function signWbiParams(params = {}, wbiKey = '', wts = Math.round(Date.now() / 1000)) {
  if (!wbiKey) return null;
  const merged = { ...(params || {}), wts };
  const q = Object.keys(merged).sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(cleanWbiValue(merged[k]))}`)
    .join('&');
  const w_rid = crypto.createHash('md5').update(q + String(wbiKey)).digest('hex');
  return { w_rid, wts, query: `w_rid=${w_rid}&wts=${wts}` };
}

// ── 响应数据归一化（纯函数）────────────────────────────────────────────────

export function parseDuration(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.round(value));
  const text = String(value ?? '').trim();
  if (!text) return 0;
  if (/^\d+(\.\d+)?$/.test(text)) return Math.max(0, Math.round(Number(text)));
  const parts = text.split(':').map((x) => Number(x));
  if (parts.some((x) => !Number.isFinite(x))) return 0;
  let total = 0;
  for (const p of parts) total = total * 60 + p;
  return Math.max(0, Math.round(total));
}

export function parseVideoInfo(d = {}) {
  const stat = d?.stat ?? {};
  const pages = Array.isArray(d?.pages) ? d.pages : [];
  return {
    bvid: String(d?.bvid ?? '').trim(),
    aid: String(d?.aid ?? '').trim(),
    title: stripHtml(d?.title, 200),
    owner: {
      mid: String(d?.owner?.mid ?? '').trim(),
      name: String(d?.owner?.name ?? '').trim().slice(0, 80),
    },
    desc: stripHtml(d?.desc, 400),
    pic: httpsify(d?.pic),
    duration: n(d?.duration),
    pubdate: n(d?.pubdate),
    tname: String(d?.tname ?? '').trim().slice(0, 40),
    cid: String(d?.cid ?? pages[0]?.cid ?? '').trim(),
    stat: {
      view: n(stat.view),
      danmaku: n(stat.danmaku),
      reply: n(stat.reply),
      like: n(stat.like),
      coin: n(stat.coin),
      favorite: n(stat.favorite),
      share: n(stat.share),
    },
  };
}

export function parseSearchItem(r = {}) {
  return {
    bvid: String(r?.bvid ?? '').trim(),
    title: stripHtml(r?.title, 200),
    author: String(r?.author ?? '').trim().slice(0, 80),
    mid: String(r?.mid ?? '').trim(),
    play: n(r?.play),
    danmaku: n(r?.video_review ?? r?.danmaku),
    duration: parseDuration(r?.duration),
    pubdate: n(r?.pubdate),
    description: stripHtml(r?.description, 300),
    tag: stripHtml(r?.tag, 200),
    pic: httpsify(r?.pic),
  };
}

export function parseReply(r = {}) {
  const member = r?.member ?? {};
  return {
    rpid: String(r?.rpid_str ?? r?.rpid ?? '').trim(),
    oid: String(r?.oid ?? '').trim(),
    mid: String(r?.mid ?? member.mid ?? '').trim(),
    uname: String(member.uname ?? r?.uname ?? '').trim().slice(0, 80),
    message: String(r?.content?.message ?? r?.message ?? '').slice(0, 2000),
    like: n(r?.like),
    ctime: n(r?.ctime),
    root: String(r?.root_str ?? r?.root ?? 0),
    parent: String(r?.parent_str ?? r?.parent ?? 0),
    rcount: n(r?.rcount ?? r?.count),
    replies: Array.isArray(r?.replies) ? r.replies.slice(0, 3).map(parseReply) : [],
  };
}

export function parseDynamicItem(item) {
  const id = String(item?.id_str ?? item?.id ?? '').trim();
  const modules = item?.modules ?? {};
  const dynamic = modules?.module_dynamic ?? {};
  const author = modules?.module_author ?? {};
  const desc = dynamic?.desc ?? {};
  const major = dynamic?.major ?? {};
  const archive = major?.archive ?? {};
  const draw = major?.draw ?? {};
  const opus = major?.opus ?? {};
  const text = String(desc?.text ?? opus?.summary?.text ?? '').trim();
  const images = [
    ...(Array.isArray(draw?.items) ? draw.items : []),
    ...(Array.isArray(opus?.pics) ? opus.pics : []),
  ].map((it) => String(it?.src ?? it?.url ?? '').trim()).filter(Boolean);
  const orig = item?.orig;
  const origArchive = orig?.modules?.module_dynamic?.major?.archive ?? null;
  return {
    id,
    type: String(item?.type ?? ''),
    pubTs: n(author?.pub_ts),
    pubText: String(author?.pub_time ?? '').trim(),
    authorMid: String(author?.mid ?? '').trim(),
    authorName: String(author?.name ?? '').trim().slice(0, 80),
    text,
    bvid: String(archive?.bvid ?? '').trim(),
    title: stripHtml(archive?.title, 200),
    images,
    orig: origArchive ? { bvid: String(origArchive.bvid ?? '').trim(), title: stripHtml(origArchive.title, 200) } : null,
    url: id ? `https://t.bilibili.com/${id}` : '',
  };
}

export function parseDmContent(content) {
  try {
    const j = JSON.parse(String(content));
    return String(j?.content ?? j?.text ?? content);
  } catch {
    return String(content ?? '');
  }
}

function noCredentialsError(status, needCsrf) {
  const missing = needCsrf
    ? ['sessdata', 'bili_jct', 'buvid3'].filter((k) => !status[{ sessdata: 'hasSession', bili_jct: 'hasCsrf', buvid3: 'hasBuvid3' }[k]])
    : (status.hasSession ? [] : ['sessdata']);
  return {
    ok: false, code: 'BILI_NO_CREDENTIALS',
    error: needCsrf
      ? `缺少可写的 B 站登录凭据（需要 sessdata / bili_jct / buvid3，缺：${missing.join(', ')}）`
      : '缺少 B 站登录态（SESSDATA）',
    missing,
  };
}

function isTimeoutError(error) {
  const name = String(error?.name ?? '');
  const code = String(error?.code ?? '');
  const message = String(error?.message ?? '');
  return name === 'TimeoutError' || name === 'AbortError' || code === 'ABORT_ERR' || code === 'UND_ERR_CONNECT_TIMEOUT' || /timed?\s*out|timeout/i.test(message);
}

/**
 * 创建独立 B站客户端。
 * @param {{
 *   credentials?: object|string|null,
 *   config?: object,             // 归一化后的 bili 配置（用到 http/self/owner）
 *   fetch?: Function,            // 注入 fetch（测试用 mock；默认 globalThis.fetch）
 *   now?: () => number,
 *   log?: (line:string) => void,
 * }} opts
 */
export function createBiliClient({
  credentials = null,
  config = {},
  fetch: fetchImpl = null,
  now = () => Date.now(),
  log = () => {},
} = {}) {
  const cfg = config || {};
  const http = cfg.http || {};
  const ua = String(http.userAgent ?? '').trim() || BILI_UA;
  const readTimeoutMs = Math.max(50, Number(http.timeoutMs ?? 10000) || 10000);
  const writeTimeoutMs = Math.max(50, Number(http.writeTimeoutMs ?? 15000) || 15000);
  const defaultRetries = Math.max(0, Math.min(3, Math.round(Number(http.retries ?? 0) || 0)));
  const retryDelayMs = Math.max(0, Number(http.retryDelayMs ?? 500) || 0);
  const fetchFn = typeof fetchImpl === 'function' ? fetchImpl : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);

  let cred = normalizeCredentials(credentials || {});
  let wbiCache = { key: '', at: 0 };

  const status = () => credentialStatus(cred);
  const selfMid = () => String(cred.mid || cfg.self?.mid || '').trim();
  const setCredentials = (next) => { cred = normalizeCredentials(next || {}); wbiCache = { key: '', at: 0 }; };
  const getCredentials = () => ({ ...cred });

  /**
   * 底层请求。自动处理：鉴权前置检查、cookie、csrf、WBI 签名、超时、JSON/错误码解析。
   * @param {string} pathOrUrl 以 / 开头的路径（拼 baseUrl）或完整 URL
   * @param {object} [opts]
   */
  async function request(pathOrUrl, {
    method = 'GET', query = null, form = null, json = null, body = undefined,
    headers = null, referer = '', origin = '', needAuth = false, needCsrf = false,
    wbi = false, requireWbi = false, okCodes = [0], timeoutMs = undefined,
    cookie = true, retries = undefined, baseUrl = BILI_API_BASE,
  } = {}) {
    const verb = String(method || 'GET').toUpperCase();
    const isWrite = verb !== 'GET' && verb !== 'HEAD';
    const st = status();
    if (needCsrf && !st.canWrite) return noCredentialsError(st, true);
    if (needAuth && !st.canRead) return noCredentialsError(st, false);
    if (!fetchFn) return { ok: false, code: 'BILI_NO_FETCH', error: '当前运行环境没有可用的 fetch' };

    const params = {};
    if (query && typeof query === 'object') {
      for (const [k, v] of Object.entries(query)) {
        if (v === undefined || v === null || v === '') continue;
        params[k] = String(v);
      }
    }
    let signedPathSuffix = '';
    if (wbi) {
      if (needCsrf && !('csrf' in params)) params.csrf = cred.bili_jct;
      const key = await getWbiKey();
      if (key) {
        const signed = signWbiParams(params, key, Math.round(now() / 1000));
        if (signed) {
          // 签名覆盖除 w_rid 外的全部 query 参数（含 wts）；用与签名一致的编码重建查询串。
          const merged = { ...params, wts: signed.wts };
          const q = Object.keys(merged).sort()
            .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(cleanWbiValue(merged[k]))}`)
            .join('&');
          signedPathSuffix = `${q}&w_rid=${signed.w_rid}`;
        }
      } else if (requireWbi) {
        return { ok: false, code: 'BILI_WBI_FAILED', error: '无法获取 WBI 签名密钥（nav 接口失败）' };
      }
    }
    const base = /^https?:\/\//i.test(String(pathOrUrl)) ? String(pathOrUrl) : `${baseUrl}${pathOrUrl}`;
    let url = base;
    if (signedPathSuffix) {
      url += `${url.includes('?') ? '&' : '?'}${signedPathSuffix}`;
    } else if (Object.keys(params).length) {
      const q = Object.keys(params).sort()
        .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(params[k])}`)
        .join('&');
      url += `${url.includes('?') ? '&' : '?'}${q}`;
    }

    let reqBody;
    let contentType = '';
    if (isWrite) {
      if (form && typeof form === 'object') {
        const fd = new URLSearchParams();
        for (const [k, v] of Object.entries(form)) {
          if (v === undefined || v === null) continue;
          fd.set(k, String(v));
        }
        if (needCsrf && !fd.has('csrf')) fd.set('csrf', cred.bili_jct);
        reqBody = fd.toString();
        contentType = 'application/x-www-form-urlencoded';
      } else if (json !== null && json !== undefined) {
        reqBody = JSON.stringify(json);
        contentType = 'application/json';
      } else if (body !== undefined) {
        reqBody = body;
      }
    }

    const reqHeaders = {
      'user-agent': ua,
      accept: 'application/json, text/plain, */*',
      ...(referer ? { referer: String(referer) } : (base.includes('bilibili.com') ? { referer: 'https://www.bilibili.com/' } : {})),
      ...(origin ? { origin: String(origin) } : {}),
      ...(contentType ? { 'content-type': contentType } : {}),
      ...(headers && typeof headers === 'object' ? headers : {}),
    };
    if (cookie) {
      const cookieHeader = buildCookieHeader(cred);
      if (cookieHeader) reqHeaders.cookie = cookieHeader;
    }

    const ms = Math.max(50, Number(timeoutMs ?? (isWrite ? writeTimeoutMs : readTimeoutMs)) || readTimeoutMs);
    const maxRetries = Math.max(0, Math.min(3, Math.round(Number.isFinite(Number(retries)) ? Number(retries) : defaultRetries)));
    const okCodeSet = new Set((Array.isArray(okCodes) ? okCodes : [okCodes]).map((c) => Number(c)));

    let lastFail = null;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      let res;
      try {
        const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(ms) : undefined;
        res = await fetchFn(url, { method: verb, headers: reqHeaders, ...(isWrite && reqBody !== undefined ? { body: reqBody } : {}), ...(signal ? { signal } : {}) });
      } catch (error) {
        const timeout = isTimeoutError(error);
        lastFail = {
          ok: false,
          code: timeout ? 'TIMEOUT' : 'NETWORK',
          error: timeout ? `请求超时（${ms}ms）` : `网络请求失败：${String(error?.message ?? error).slice(0, 160)}`,
          networkError: true,
          ambiguous: isWrite,
        };
        // 写操作绝不自动重试（避免重复评论/动态）；读操作可按配置重试。
        if (!isWrite && attempt < maxRetries) { await sleep(retryDelayMs); continue; }
        return lastFail;
      }

      const httpStatus = Number(res?.status ?? 0) || 0;
      let parsed = null;
      let parseFailed = false;
      try {
        if (typeof res?.text === 'function') {
          const text = await res.text();
          if (String(text ?? '').trim()) {
            try { parsed = JSON.parse(text); } catch { parseFailed = true; }
          } else {
            parseFailed = true;
          }
        } else if (typeof res?.json === 'function') {
          parsed = await res.json();
        } else {
          parseFailed = true;
        }
      } catch {
        parseFailed = true;
      }
      const httpOk = res?.ok !== false && httpStatus !== 0 ? httpStatus < 400 : res?.ok === true;

      if (parsed === null || parsed === undefined || parseFailed) {
        const ambiguous = isWrite && (httpStatus === 0 || httpStatus >= 500 || httpOk);
        lastFail = {
          ok: false,
          code: httpOk ? 'BILI_BAD_RESPONSE' : `HTTP_${httpStatus || 0}`,
          error: httpOk ? 'B 站返回了非 JSON 响应' : `B 站请求失败（HTTP ${httpStatus || '?'}）`,
          httpStatus, ambiguous,
        };
        if (attempt < maxRetries && !isWrite && (httpStatus >= 500 || httpStatus === 0)) { await sleep(retryDelayMs); continue; }
        return lastFail;
      }

      const hasCode = typeof parsed === 'object' && parsed !== null && parsed.code !== undefined && parsed.code !== null;
      if (hasCode) {
        const codeNum = Number(parsed.code);
        if (okCodeSet.has(codeNum)) {
          return {
            ok: true, code: codeNum,
            data: parsed.data !== undefined ? parsed.data : (parsed.result !== undefined ? parsed.result : null),
            raw: parsed, httpStatus,
          };
        }
        const hint = BILI_CODE_HINTS[String(parsed.code)] || '';
        const ambiguous = isWrite && (httpStatus === 0 || httpStatus >= 500);
        return {
          ok: false,
          code: Number.isFinite(codeNum) ? codeNum : String(parsed.code),
          error: String(parsed.message || parsed.msg || hint || `B 站接口返回 code=${parsed.code}`).slice(0, 300),
          hint,
          httpStatus, ambiguous,
          risk: BILI_RISK_CODES.has(codeNum),
          raw: parsed,
        };
      }

      if (!httpOk) {
        lastFail = {
          ok: false, code: `HTTP_${httpStatus || 0}`, error: `B 站请求失败（HTTP ${httpStatus || '?'}）`,
          httpStatus, ambiguous: isWrite && (httpStatus === 0 || httpStatus >= 500),
        };
        if (attempt < maxRetries && !isWrite && (httpStatus >= 500 || httpStatus === 0)) { await sleep(retryDelayMs); continue; }
        return lastFail;
      }
      // 没有 code 字段但 HTTP 成功：宽容地把整个 JSON 当 data。
      return { ok: true, code: 0, data: parsed?.data !== undefined ? parsed.data : parsed, raw: parsed, httpStatus };
    }
    return lastFail || { ok: false, code: 'BILI_UNKNOWN', error: '未知错误', ambiguous: isWrite };
  }

  // ── nav / WBI 密钥 ───────────────────────────────────────────────────

  async function nav() {
    const r = await request('/x/web-interface/nav', { okCodes: [0, -101] });
    if (!r.ok) return r;
    const d = r.data || {};
    const key = wbiKeyFromUrls(d?.wbi_img?.img_url, d?.wbi_img?.sub_url);
    if (key) wbiCache = { key, at: now() };
    const loggedIn = Number(r.code) === 0 && d.isLogin === true;
    return {
      ok: true,
      code: Number(r.code) || 0,
      loggedIn,
      mid: String(d.mid ?? '').trim(),
      uname: String(d.uname ?? '').trim(),
      money: n(d.money),
      level: n(d.level_info?.current_level ?? d.level),
      mobileVerified: Boolean(d.mobile_verified),
      wbiKey: key || wbiCache.key,
    };
  }

  async function getWbiKey({ force = false } = {}) {
    if (!force && wbiCache.key && now() - wbiCache.at < 10 * 60_000) return wbiCache.key;
    const r = await nav();
    if (r?.ok && r.wbiKey) return r.wbiKey;
    return wbiCache.key || '';
  }

  async function me() {
    const r = await nav();
    if (!r.ok) return r;
    if (!r.loggedIn) {
      return {
        ok: false, code: 'BILI_NOT_LOGGED_IN',
        error: 'B 站登录态无效或已过期（nav 未登录）',
        hint: '更新凭据文件里的 sessdata / bili_jct / buvid3 后重试',
      };
    }
    return {
      ok: true, mid: r.mid, uname: r.uname, money: r.money, level: r.level, mobileVerified: r.mobileVerified,
    };
  }

  // ── 只读接口 ────────────────────────────────────────────────────────

  async function videoInfo(input) {
    const bv = typeof input === 'string' ? input.trim() : String(input?.bvid ?? '').trim();
    const aid = typeof input === 'object' && input ? String(input?.aid ?? '').trim() : '';
    let query;
    if (bv) {
      if (!isBv(bv)) return { ok: false, code: 'BILI_INVALID_BVID', error: 'BV 号格式不对（应为 BV + 10 位字母数字）' };
      query = { bvid: bv };
    } else if (/^\d+$/.test(aid)) {
      query = { aid };
    } else {
      return { ok: false, code: 'BILI_INVALID_BVID', error: '需要合法的 bvid（BV…）或 aid' };
    }
    const r = await request('/x/web-interface/view', {
      query,
      referer: bv ? `https://www.bilibili.com/video/${bv}/` : 'https://www.bilibili.com/',
    });
    if (!r.ok) return r;
    const video = parseVideoInfo(r.data || {});
    if (!video.bvid && bv) video.bvid = bv;
    if (!video.bvid) return { ok: false, code: 'BILI_BAD_RESPONSE', error: '视频信息缺少 bvid' };
    return { ok: true, video, bvid: video.bvid, aid: video.aid, title: video.title };
  }

  async function search(keyword, opts = {}) {
    const kw = String(keyword ?? '').trim();
    if (!kw) return { ok: false, code: 'BILI_EMPTY_KEYWORD', error: '搜索关键词不能为空' };
    const page = intParam(opts.page, 1, 1, 50);
    const searchType = String(opts.searchType || 'video').trim() || 'video';
    const r = await request('/x/web-interface/wbi/search/type', {
      wbi: true, requireWbi: true,
      query: { search_type: searchType, keyword: kw, page },
      referer: 'https://search.bilibili.com/',
    });
    if (!r.ok) return r;
    const d = r.data || {};
    const list = Array.isArray(d.result) ? d.result : (Array.isArray(d.results) ? d.results : []);
    const items = list.map(parseSearchItem).filter((it) => it.bvid || it.title);
    return {
      ok: true, keyword: kw, page, items,
      numResults: n(d.numResults ?? d.num_results, items.length),
      numPages: n(d.numPages ?? d.num_pages),
    };
  }

  async function userInfo(mid) {
    const m = String(mid ?? '').trim();
    if (!/^\d+$/.test(m)) return { ok: false, code: 'BILI_INVALID_MID', error: 'mid 必须是数字' };
    const r = await request('/x/space/wbi/acc/info', { wbi: true, requireWbi: true, query: { mid: m } });
    if (!r.ok) return r;
    const d = r.data || {};
    return {
      ok: true,
      user: {
        mid: String(d.mid ?? m), name: String(d.name ?? '').trim().slice(0, 80),
        face: httpsify(d.face), sign: String(d.sign ?? '').slice(0, 300),
        level: n(d.level),
      },
    };
  }

  async function resolveOid({ oid, aid, bvid } = {}) {
    if (/^\d+$/.test(String(oid ?? '').trim())) return { ok: true, oid: String(oid).trim() };
    if (/^\d+$/.test(String(aid ?? '').trim())) return { ok: true, oid: String(aid).trim() };
    const bv = String(bvid ?? '').trim();
    if (!isBv(bv)) return { ok: false, code: 'BILI_INVALID_BVID', error: '缺少 oid/aid，或 BV 号格式不对' };
    const info = await videoInfo(bv);
    if (!info.ok) return info;
    return { ok: true, oid: String(info.aid), video: info.video, bvid: bv };
  }

  async function comments({ oid, aid, bvid, type = 1, pn = 1, ps = 20, sort = 0 } = {}) {
    const res = await resolveOid({ oid, aid, bvid });
    if (!res.ok) return res;
    const bv = String(bvid ?? res.bvid ?? '').trim();
    const page = intParam(pn, 1, 1, 200);
    const size = intParam(ps, 20, 1, 50);
    const r = await request('/x/v2/reply', {
      query: { type: String(type), oid: res.oid, sort: String(sort), ps: size, pn: page },
      referer: bv ? `https://www.bilibili.com/video/${bv}/` : 'https://www.bilibili.com/',
    });
    if (!r.ok) return r;
    const d = r.data || {};
    const replies = (Array.isArray(d.replies) ? d.replies : []).map(parseReply).filter((x) => x.rpid);
    return {
      ok: true, oid: res.oid, type: Number(type) || 1, pn: page, ps: size, sort: Number(sort) || 0,
      total: n(d.page?.count, replies.length),
      replies,
      hasMore: replies.length >= size && (n(d.page?.count, replies.length) > page * size),
    };
  }

  async function replies({ oid, aid, bvid, root, type = 1, pn = 1, ps = 20 } = {}) {
    if (!/^\d+$/.test(String(root ?? '').trim())) return { ok: false, code: 'BILI_INVALID_ROOT', error: '缺少楼中楼根评论号 root' };
    const res = await resolveOid({ oid, aid, bvid });
    if (!res.ok) return res;
    const bv = String(bvid ?? res.bvid ?? '').trim();
    const page = intParam(pn, 1, 1, 200);
    const size = intParam(ps, 20, 1, 50);
    const r = await request('/x/v2/reply/reply', {
      query: { type: String(type), oid: res.oid, root: String(root).trim(), pn: page, ps: size },
      referer: bv ? `https://www.bilibili.com/video/${bv}/` : 'https://www.bilibili.com/',
    });
    if (!r.ok) return r;
    const d = r.data || {};
    const list = (Array.isArray(d.replies) ? d.replies : []).map(parseReply).filter((x) => x.rpid);
    return { ok: true, oid: res.oid, root: String(root).trim(), pn: page, ps: size, total: n(d.page?.count, list.length), replies: list };
  }

  async function dynamicDetail(id) {
    const dynId = String(id ?? '').trim();
    if (!dynId) return { ok: false, code: 'BILI_INVALID_ID', error: '缺少动态 id' };
    const r = await request('/x/polymer/web-dynamic/v1/detail', {
      query: { id: dynId }, referer: `https://t.bilibili.com/${dynId}`,
    });
    if (!r.ok) return r;
    const item = parseDynamicItem(r.data?.item || {});
    if (!item.id) return { ok: false, code: 'BILI_NOT_FOUND', error: '动态不存在或已删除' };
    return { ok: true, item };
  }

  async function spaceDynamics(hostMid, { offset = '' } = {}) {
    const mid = String(hostMid ?? '').trim();
    if (!/^\d+$/.test(mid)) return { ok: false, code: 'BILI_INVALID_MID', error: 'hostMid 必须是数字' };
    const r = await request('/x/polymer/web-dynamic/v1/feed/space', {
      query: { host_mid: mid, features: 'itemOpusStyle', ...(offset ? { offset: String(offset) } : {}) },
      referer: `https://space.bilibili.com/${mid}/dynamic`,
    });
    if (!r.ok) return r;
    const items = (Array.isArray(r.data?.items) ? r.data.items : []).map(parseDynamicItem).filter((it) => it.id);
    return { ok: true, mid, items, hasMore: Boolean(r.data?.has_more) };
  }

  async function myDynamics({ mid = '', offset = '' } = {}) {
    const m = String(mid || selfMid()).trim();
    if (!m) return { ok: false, code: 'BILI_NO_SELF_MID', error: '未配置 self.mid 或凭据 mid，无法拉取自己的动态' };
    const r = await request('/x/polymer/web-dynamic/v1/feed/space', {
      needAuth: true,
      query: { host_mid: m, features: 'itemOpusStyle', ...(offset ? { offset: String(offset) } : {}) },
      referer: `https://space.bilibili.com/${m}/dynamic`,
    });
    if (!r.ok) return r;
    const items = (Array.isArray(r.data?.items) ? r.data.items : []).map(parseDynamicItem).filter((it) => it.id);
    return { ok: true, mid: m, items, hasMore: Boolean(r.data?.has_more) };
  }

  async function relation(fid) {
    const id = String(fid ?? '').trim();
    if (!/^\d+$/.test(id)) return { ok: false, code: 'BILI_INVALID_MID', error: 'fid 必须是数字' };
    const r = await request('/x/relation', { query: { fid: id } });
    if (!r.ok) return r;
    const attribute = n(r.data?.attribute, -1);
    return { ok: true, mid: id, attribute, mutual: attribute === 6, following: attribute === 2 || attribute === 6 };
  }

  async function sessions() {
    const r = await request('/session_svr/v1/session_svr/get_sessions', {
      baseUrl: BILI_VC_API_BASE, needAuth: true,
      query: { session_type: 1, group_id: 0, count: 50, mobi_app: 'web' },
      referer: 'https://www.bilibili.com/',
    });
    if (!r.ok) return r;
    const list = (Array.isArray(r.data?.session_list) ? r.data.session_list : []).map((s) => ({
      talkerId: String(s?.talker_id ?? '').trim(),
      unread: n(s?.unread_count),
      lastMsg: {
        senderUid: String(s?.last_msg?.sender_uid ?? '').trim(),
        receiverUid: String(s?.last_msg?.receiver_uid ?? '').trim(),
        timestamp: n(s?.last_msg?.timestamp),
        msgType: n(s?.last_msg?.msg_type),
        content: parseDmContent(s?.last_msg?.content),
      },
    }));
    return { ok: true, list };
  }

  /** B 站「回复我的」「@我的」收件箱（只读）。返回坐标与正文摘要，供监听器使用。 */
  async function msgfeed(kind, { pages = 1 } = {}) {
    const k = String(kind || '').trim();
    if (k !== 'reply' && k !== 'at') return { ok: false, code: 'BILI_INVALID_MSGFEED', error: 'kind 只能是 reply 或 at' };
    const out = [];
    const seen = new Set();
    let cursor = '';
    let lastView = 0;
    let requestFailed = null;
    for (let p = 0; p < Math.max(1, Math.min(5, Number(pages) || 1)); p += 1) {
      const r = await request(`/x/msgfeed/${k}`, {
        needAuth: true,
        query: { platform: 'web', build: '0', mobi_app: 'web', ...(cursor ? { cursor } : {}) },
      });
      if (!r.ok) { requestFailed = r; break; }
      if (p === 0) lastView = n(r.data?.last_view_at, 0);
      const items = Array.isArray(r.data?.items) ? r.data.items : [];
      for (const it of items) {
        const id = String(it?.id ?? '');
        if (id && seen.has(id)) continue;
        if (id) seen.add(id);
        const uri = String(it?.item?.uri ?? '');
        const uriId = /(?:t\.bilibili\.com|bilibili\.com\/opus)\/(\d{6,22})/.exec(uri)?.[1] || '';
        const subject = typeof it?.item?.subject_id === 'string'
          ? it.item.subject_id
          : (Number.isSafeInteger(Number(it?.item?.subject_id)) ? String(it.item.subject_id) : '');
        const sourceId = String(it?.item?.source_id ?? '');
        const targetId = String(it?.item?.target_id ?? '');
        const rootRaw = String(it?.item?.root_id ?? '');
        const root = rootRaw && rootRaw !== '0' ? rootRaw : (targetId && targetId !== '0' ? targetId : (sourceId || targetId));
        out.push({
          kind: k, id,
          t: n(it?.reply_time ?? it?.at_time, 0),
          who: String(it?.user?.nickname ?? '?'),
          mid: String(it?.user?.mid ?? ''),
          title: String(it?.item?.title ?? ''),
          source: String(it?.item?.source_content ?? ''),
          target: String(it?.item?.target_reply_content ?? ''),
          business: n(it?.item?.business_id, 1),
          oid: uriId || subject,
          root: root || '0',
          parent: sourceId || targetId,
          uri,
        });
      }
      cursor = String(r.data?.cursor ?? '');
      if (!cursor || !items.length) break;
    }
    if (!out.length && requestFailed) return requestFailed;
    return { ok: true, items: out, lastView, ...(requestFailed ? { partial: true, error: requestFailed.error || requestFailed.code } : {}) };
  }

  async function liveRoomInfo(roomId) {
    const room = String(roomId ?? '').trim();
    if (!/^\d+$/.test(room)) return { ok: false, code: 'BILI_INVALID_ROOM', error: '直播间房间号必须是数字' };
    let r = await request('/room/v1/Room/get_info', { baseUrl: BILI_LIVE_API_BASE, query: { room_id: room }, referer: `https://live.bilibili.com/${room}` });
    if (!r.ok && !r.ambiguous && !r.networkError) {
      r = await request('/room/v1/Room/get_info', { baseUrl: BILI_LIVE_API_BASE, query: { short_id: room }, referer: `https://live.bilibili.com/${room}` });
    }
    if (!r.ok) return r;
    const d = r.data || {};
    return {
      ok: true,
      room: {
        roomId: String(d.room_id ?? room), shortId: String(d.short_id ?? room),
        uid: String(d.uid ?? '').trim(), title: String(d.title ?? '').trim().slice(0, 120),
        liveStatus: n(d.live_status), online: n(d.online),
      },
    };
  }

  async function defaultFavoriteFolder() {
    const mid = selfMid();
    if (!mid) return { ok: false, code: 'BILI_NO_SELF_MID', error: '未配置 self.mid 或凭据 mid，无法查询默认收藏夹' };
    const r = await request('/x/v3/fav/folder/created/list-all', { needAuth: true, query: { up_mid: mid } });
    if (!r.ok) return r;
    const list = Array.isArray(r.data?.list) ? r.data.list : [];
    if (!list.length) return { ok: false, code: 'BILI_NO_FAV_FOLDER', error: '这个号还没有任何收藏夹（先在网页端收藏一次让 B 站建默认收藏夹）' };
    const pick = list.find((f) => /默认/.test(String(f?.title ?? ''))) || list[0];
    return { ok: true, id: String(pick.id ?? pick.media_id ?? ''), title: String(pick.title ?? '收藏夹') };
  }

  // ── 写接口（都需要 sessdata + bili_jct + buvid3；csrf 自动带上）──────────────

  async function resolveAid({ aid, bvid } = {}) {
    if (/^\d+$/.test(String(aid ?? '').trim())) return { ok: true, aid: String(aid).trim() };
    const bv = String(bvid ?? '').trim();
    if (!isBv(bv)) return { ok: false, code: 'BILI_INVALID_BVID', error: '需要合法的 bvid 或 aid' };
    const info = await videoInfo(bv);
    if (!info.ok) return info;
    return { ok: true, aid: String(info.aid), bvid: bv, video: info.video };
  }

  async function likeVideo({ bvid = '', aid = '', like = true } = {}) {
    const res = await resolveAid({ aid, bvid });
    if (!res.ok) return res;
    const bv = String(bvid || res.bvid || '').trim();
    const r = await request('/x/web-interface/archive/like', {
      method: 'POST', needCsrf: true, origin: 'https://www.bilibili.com',
      form: { aid: res.aid, like: like ? '1' : '0' },
      referer: bv ? `https://www.bilibili.com/video/${bv}/` : 'https://www.bilibili.com/',
    });
    if (!r.ok) return r;
    return { ok: true, aid: res.aid, like: Boolean(like) };
  }

  async function likeComment({ oid, aid, bvid, rpid, type = 1, like = true } = {}) {
    if (!/^\d+$/.test(String(rpid ?? '').trim())) return { ok: false, code: 'BILI_INVALID_RPID', error: '缺少评论 rpid' };
    const res = await resolveOid({ oid, aid, bvid });
    if (!res.ok) return res;
    const bv = String(bvid || res.bvid || '').trim();
    const r = await request('/x/v2/reply/action', {
      method: 'POST', needCsrf: true, origin: 'https://www.bilibili.com',
      form: { type: String(type), oid: res.oid, rpid: String(rpid).trim(), action: like ? '1' : '0' },
      referer: bv ? `https://www.bilibili.com/video/${bv}/` : 'https://www.bilibili.com/',
    });
    if (!r.ok) return r;
    return { ok: true, oid: res.oid, rpid: String(rpid).trim(), like: Boolean(like) };
  }

  async function coinVideo({ bvid = '', aid = '', count = 1, selectLike = false } = {}) {
    const res = await resolveAid({ aid, bvid });
    if (!res.ok) return res;
    const multiply = intParam(count, 1, 1, 2);
    const bv = String(bvid || res.bvid || '').trim();
    const r = await request('/x/web-interface/coin/add', {
      method: 'POST', needCsrf: true, origin: 'https://www.bilibili.com',
      form: { aid: res.aid, multiply: String(multiply), select_like: selectLike ? '1' : '0' },
      referer: bv ? `https://www.bilibili.com/video/${bv}/` : 'https://www.bilibili.com/',
    });
    if (!r.ok) return r;
    return { ok: true, aid: res.aid, count: multiply, selectLike: Boolean(selectLike) };
  }

  async function favoriteVideo({ bvid = '', aid = '', add = true, mediaId = '' } = {}) {
    const res = await resolveAid({ aid, bvid });
    if (!res.ok) return res;
    let mid = String(mediaId ?? '').trim();
    let folderTitle = '';
    if (!/^\d+$/.test(mid)) {
      const folder = await defaultFavoriteFolder();
      if (!folder.ok) return folder;
      mid = folder.id;
      folderTitle = folder.title;
    }
    const bv = String(bvid || res.bvid || '').trim();
    const r = await request('/x/v3/fav/resource/deal', {
      method: 'POST', needCsrf: true, origin: 'https://www.bilibili.com',
      form: { rid: res.aid, type: '2', add_media_ids: add ? mid : '', del_media_ids: add ? '' : mid },
      referer: bv ? `https://www.bilibili.com/video/${bv}/` : 'https://www.bilibili.com/',
    });
    if (!r.ok) return r;
    return { ok: true, aid: res.aid, mediaId: mid, folderTitle, added: Boolean(add) };
  }

  async function addComment({ oid, aid, bvid, type = 1, message, root = '', parent = '' } = {}) {
    const text = String(message ?? '').trim();
    if (!text) return { ok: false, code: 'BILI_EMPTY_COMMENT', error: '评论内容不能为空' };
    const st = status();
    if (!st.canWrite) return noCredentialsError(st, true);
    const res = await resolveOid({ oid, aid, bvid });
    if (!res.ok) return res;
    const bv = String(bvid || res.bvid || '').trim();
    const params = { type: String(type), oid: res.oid, message: text, plat: '1' };
    if (String(root ?? '').trim()) params.root = String(root).trim();
    if (String(parent ?? '').trim()) params.parent = String(parent).trim();
    let path = '/x/v2/reply/add';
    const key = await getWbiKey();
    if (key) {
      const signed = signWbiParams({ ...params, csrf: cred.bili_jct }, key, Math.round(now() / 1000));
      if (signed) path += `?${signed.query}`;
    }
    const r = await request(path, {
      method: 'POST', needCsrf: true, origin: 'https://www.bilibili.com',
      form: { ...params, csrf: cred.bili_jct },
      referer: bv ? `https://www.bilibili.com/video/${bv}/` : 'https://www.bilibili.com/',
    });
    if (!r.ok) return r;
    const rpid = String(r.data?.rpid_str ?? r.data?.rpid ?? '').trim();
    return { ok: true, rpid, oid: res.oid, type: Number(type) || 1, data: r.data };
  }

  async function deleteComment({ oid, aid, bvid, rpid, type = 1 } = {}) {
    if (!/^\d+$/.test(String(rpid ?? '').trim())) return { ok: false, code: 'BILI_INVALID_RPID', error: '缺少评论 rpid' };
    const res = await resolveOid({ oid, aid, bvid });
    if (!res.ok) return res;
    const r = await request('/x/v2/reply/del', {
      method: 'POST', needCsrf: true, origin: 'https://www.bilibili.com',
      form: { type: String(type), oid: res.oid, rpid: String(rpid).trim() },
      referer: 'https://www.bilibili.com/',
    });
    if (!r.ok) return r;
    return { ok: true, rpid: String(rpid).trim() };
  }

  async function postDynamic(text) {
    const content = String(text ?? '').trim();
    if (!content) return { ok: false, code: 'BILI_EMPTY_TEXT', error: '动态正文不能为空' };
    const st = status();
    if (!st.canWrite) return noCredentialsError(st, true);
    let path = '/x/dynamic/feed/create/dyn';
    const key = await getWbiKey();
    const signed = key ? signWbiParams({ csrf: cred.bili_jct }, key, Math.round(now() / 1000)) : null;
    path += signed ? `?${signed.query}` : `?csrf=${encodeURIComponent(cred.bili_jct)}`;
    const payload = {
      dyn_req: {
        content: { contents: [{ raw_text: content, type: 1, biz_id: '' }] },
        scene: 1,
        meta: { app_meta: { from: 'create.dynamic.web', mobi_app: 'web' } },
      },
    };
    const r = await request(path, {
      method: 'POST', needCsrf: true, json: payload,
      referer: 'https://t.bilibili.com/', origin: 'https://t.bilibili.com',
    });
    if (!r.ok) return r;
    const dynId = String(r.data?.dyn_id_str ?? r.data?.dyn_id ?? '').trim();
    return { ok: true, dynId, url: dynId ? `https://t.bilibili.com/${dynId}` : '' };
  }

  async function deleteDynamic(id) {
    const dynId = String(id ?? '').trim();
    if (!dynId) return { ok: false, code: 'BILI_INVALID_ID', error: '缺少动态 id' };
    const fd = new FormData();
    fd.append('dynamic_id', dynId);
    fd.append('csrf', cred.bili_jct);
    fd.append('csrf_token', cred.bili_jct);
    const r = await request('/dynamic_svr/v1/dynamic_svr/rm_dynamic', {
      method: 'POST', needCsrf: true, body: fd, baseUrl: BILI_VC_API_BASE,
      referer: 'https://t.bilibili.com/', origin: 'https://t.bilibili.com',
    });
    if (!r.ok) return r;
    return { ok: true, dynId };
  }

  async function repostDynamic(origId, text = '') {
    const id = String(origId ?? '').trim();
    if (!id) return { ok: false, code: 'BILI_INVALID_ID', error: '缺少被转发的动态 id' };
    const fd = new FormData();
    fd.append('dynamic_id', id);
    fd.append('content', String(text ?? ''));
    fd.append('csrf', cred.bili_jct);
    fd.append('csrf_token', cred.bili_jct);
    fd.append('type', '1');
    const r = await request('/dynamic_svr/v1/dynamic_svr/create', {
      method: 'POST', needCsrf: true, body: fd, baseUrl: BILI_VC_API_BASE,
      referer: 'https://t.bilibili.com/', origin: 'https://t.bilibili.com',
    });
    if (!r.ok) return r;
    const dynId = String(r.data?.dynamic_id_str ?? r.data?.dynamic_id ?? '').trim();
    return { ok: true, dynId, origId: id, url: dynId ? `https://t.bilibili.com/${dynId}` : '' };
  }

  async function findVideoDynamic(bvid, upMid, { pages = 2 } = {}) {
    const bv = String(bvid ?? '').trim();
    const mid = String(upMid ?? '').trim();
    if (!isBv(bv) || !/^\d+$/.test(mid)) return { ok: false, code: 'BILI_INVALID_ARG', error: 'findVideoDynamic 需要合法的 bvid 与 upMid' };
    const maxPages = intParam(pages, 2, 1, 5);
    for (let p = 0; p < maxPages; p += 1) {
      const r = await request('/x/polymer/web-dynamic/v1/feed/space', {
        query: { host_mid: mid, ...(p ? { offset: String(p * 20) } : {}) },
        referer: `https://space.bilibili.com/${mid}/dynamic`,
      });
      if (!r.ok) return r;
      const items = Array.isArray(r.data?.items) ? r.data.items : [];
      for (const it of items) {
        const arch = it?.modules?.module_dynamic?.major?.archive;
        if (String(arch?.bvid ?? '') === bv) return { ok: true, dynamic: { id: String(it.id_str ?? it.id ?? ''), title: stripHtml(arch?.title, 120) } };
      }
      if (!items.length) break;
    }
    return { ok: true, dynamic: null };
  }

  async function sendDm({ toMid, text } = {}) {
    const to = String(toMid ?? '').trim();
    const content = String(text ?? '').trim();
    if (!/^\d+$/.test(to)) return { ok: false, code: 'BILI_INVALID_MID', error: '收信人 mid 必须是数字' };
    if (!content) return { ok: false, code: 'BILI_EMPTY_TEXT', error: '私信内容不能为空' };
    const st = status();
    if (!st.canWrite) return noCredentialsError(st, true);
    const who = await me();
    if (!who.ok) return who;
    const form = {
      'msg[sender_uid]': String(who.mid || selfMid()),
      'msg[receiver_id]': to,
      'msg[receiver_type]': '1',
      'msg[msg_type]': '1',
      'msg[msg_status]': '0',
      'msg[timestamp]': String(Math.floor(now() / 1000)),
      'msg[dev_id]': `WEB-${crypto.randomUUID().toUpperCase()}`,
      'msg[content]': JSON.stringify({ content }),
    };
    const r = await request('/web_im/v1/web_im/send_msg', {
      method: 'POST', needCsrf: true, baseUrl: BILI_VC_API_BASE,
      form, referer: 'https://www.bilibili.com/', origin: 'https://www.bilibili.com',
    });
    if (!r.ok) return r;
    return {
      ok: true, toMid: to, senderUid: String(who.mid || selfMid()),
      msgKey: String(r.data?.msg_key ?? r.data?.msg_key_str ?? ''),
    };
  }

  async function sendDanmaku({ roomId, text, replyMid = '', replyName = '', replyDmid = '' } = {}) {
    const msg = String(text ?? '').trim();
    if (!msg) return { ok: false, code: 'BILI_EMPTY_TEXT', error: '弹幕内容不能为空' };
    const info = await liveRoomInfo(roomId);
    if (!info.ok) return info;
    const room = info.room;
    const form = {
      csrf: cred.bili_jct,
      csrf_token: cred.bili_jct,
      roomid: room.roomId,
      msg,
      rnd: String(Math.round(now() / 1000)),
      fontsize: '25',
      color: '16777215',
      mode: '1',
      bubble: '0',
      room_type: '0',
      jumpfrom: '0',
      statistics: JSON.stringify({ appId: 100, platform: 5 }),
    };
    if (replyDmid) form.replay_dmid = String(replyDmid);
    if (replyMid) {
      form.reply_mid = String(replyMid);
      if (replyName) form.reply_uname = String(replyName);
    }
    const r = await request('/msg/send', {
      method: 'POST', needCsrf: true, baseUrl: BILI_LIVE_API_BASE, form,
      referer: `https://live.bilibili.com/${room.shortId || room.roomId}`, origin: 'https://live.bilibili.com',
    });
    if (!r.ok) return r;
    return { ok: true, roomId: room.roomId, data: r.data };
  }

  async function fetchVideoInfo(bv) { return videoInfo(bv); }
  async function fetchMyDynamics(opts = {}) { return myDynamics(opts); }

  return {
    // 基础
    request, status, selfMid, setCredentials, getCredentials,
    nav, me,
    // 只读
    videoInfo, fetchVideoInfo, search, userInfo, comments, replies, dynamicDetail, spaceDynamics,
    myDynamics, fetchMyDynamics, relation, sessions, msgfeed, liveRoomInfo, defaultFavoriteFolder, findVideoDynamic,
    // 写
    likeVideo, likeComment, coinVideo, favoriteVideo, addComment, deleteComment,
    postDynamic, deleteDynamic, repostDynamic, sendDm, sendDanmaku,
  };
}

export default createBiliClient;
