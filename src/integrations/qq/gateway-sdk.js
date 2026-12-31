// 鲸小汐核心 · QQ 网关真实适配器（@snowluma/sdk 1.14.x）。
// 职责：把 SnowLuma 的 OneBot v11 WebSocket/HTTP 客户端包装成统一的 QQ 网关端口：
//   - start() / stop() / call(action, params)
//   - onMessage / onNotice / onEvent / on(type, handler) 订阅（返回取消函数）
//
// 设计要点：
//   - 懒加载：不在模块顶层 import '@snowluma/sdk'。原因：当前安装的 SDK dist 是 TypeScript 输出，
//     ESM 相对导入没带扩展名（如 `from './client/api-client'`），Node 24 原生 ESM 直接 import 会抛
//     ERR_MODULE_NOT_FOUND。这里首次真正需要 SDK 客户端时再动态 import；若直接 import 失败，
//     用 node:module 的 registerHooks 做一次窄兜底（仅当无扩展名的相对导入报 ERR_MODULE_NOT_FOUND 时
//     尝试补 `.js` / `/index.js`），不改 node_modules。注入 wsClient/httpClient（测试/自定义传输）时完全不加载 SDK。
//   - 事件：WS 客户端订阅 onPrivateMessage / onGroupMessage / onNotice('notify') / onEvent，
//     分别转发给 'message' / 'notice' / 'event' 监听器；另有 open/close/error 连接事件。
//   - 动作：WS 已连接时优先用 WS 的 call（SDK 的 request 通道）；WS 未连接时用 HTTP 客户端。
//     WS 发出后若出现传输层异常，不会自动改用 HTTP 重发（避免重复发送；上层按 unknown 处理、不重试）。
//   - 错误：把 SDK 错误统一成带 code / retcode / ambiguous 的 Error：
//       SnowLumaApiError（retcode≠0）→ code='action_failed', retcode, ambiguous=false（明确失败）
//       超时/连接/传输/解析等 → code='timeout'|'connection'|'transport'|'bad_response'|..., ambiguous=true

import * as nodeModule from 'node:module';
import { QQ_DEFAULTS } from './defaults.js';

let sdkPromise = null;
let hookInstalled = false;

/** 仅用于修复“无扩展名相对导入”的解析兜底；只会在 SDK 直接 import 失败后注册一次。 */
function installExtensionlessFallbackHook() {
  if (hookInstalled) return;
  hookInstalled = true;
  const registerHooks = nodeModule.registerHooks || nodeModule.default?.registerHooks;
  if (typeof registerHooks !== 'function') return;
  try {
    registerHooks({
      resolve(specifier, context, nextResolve) {
        try {
          return nextResolve(specifier, context);
        } catch (e) {
          if (e?.code === 'ERR_MODULE_NOT_FOUND' && (specifier.startsWith('./') || specifier.startsWith('../')) && !/\.[a-z0-9]+$/i.test(specifier)) {
            try { return nextResolve(`${specifier}.js`, context); } catch {}
            try { return nextResolve(`${specifier}/index.js`, context); } catch {}
          }
          throw e;
        }
      },
    });
  } catch {
    // 注册失败则保持原错误（由下面的 import 抛出）
  }
}

/**
 * 动态加载 @snowluma/sdk（带无扩展名相对导入兜底）。仅在真正创建真实客户端时调用；
 * 单测注入 wsClient/httpClient 时不会触发。
 */
export async function loadSnowLumaSdk() {
  if (!sdkPromise) {
    sdkPromise = (async () => {
      try {
        return await import('@snowluma/sdk');
      } catch (e) {
        if (e?.code !== 'ERR_MODULE_NOT_FOUND') throw e;
        installExtensionlessFallbackHook();
        return await import('@snowluma/sdk');
      }
    })().catch((e) => {
      sdkPromise = null;
      throw e;
    });
  }
  return sdkPromise;
}

/**
 * 把 SDK / 任意网关异常转成统一 Error（带 code / retcode / ambiguous / action）。
 * @param {unknown} error
 * @param {string} [action]
 * @returns {Error & {code:string, ambiguous:boolean, retcode?:number, action?:string}}
 */
export function toGatewayError(error, action = '') {
  if (error && error.__qqGatewayError) return error;
  const name = String(error?.name || '');
  const rawRet = error?.retcode ?? error?.response?.retcode ?? error?.data?.retcode;
  const retcode = rawRet !== undefined && rawRet !== null && Number.isFinite(Number(rawRet)) ? Number(rawRet) : undefined;
  let code = 'unknown';
  let ambiguous = true;
  if (name === 'SnowLumaApiError' || name === 'SnowLumaAuthError' || (retcode !== undefined && retcode !== 0)) {
    code = 'action_failed';
    ambiguous = false;
  } else if (name === 'SnowLumaTimeoutError') {
    code = 'timeout';
  } else if (name === 'SnowLumaConnectionError') {
    code = 'connection';
  } else if (name === 'SnowLumaAbortError') {
    code = 'aborted';
  } else if (name === 'SnowLumaParseError') {
    code = 'bad_response';
  } else if (name === 'SnowLumaTransportError') {
    code = 'transport';
  } else if (name === 'QqGatewayError' && typeof error?.code === 'string') {
    return error;
  } else if (error?.code === 'action_failed' || error?.code === 'api_error') {
    code = 'action_failed';
    ambiguous = false;
  } else if (typeof error?.code === 'string' && error.code) {
    code = error.code;
  }
  const detail = String(error?.wording || error?.message || error || 'unknown error');
  const err = new Error(`SnowLuma 动作 ${action || '(unknown)'} 失败${retcode !== undefined ? `（retcode=${retcode}）` : ''}：${detail}`);
  err.name = 'QqGatewayError';
  err.code = code;
  if (retcode !== undefined) err.retcode = retcode;
  err.ambiguous = ambiguous;
  err.action = String(action || '');
  err.cause = error;
  Object.defineProperty(err, '__qqGatewayError', { value: true, enumerable: false });
  return err;
}

/**
 * 创建 SnowLuma 网关端口（同步工厂；客户端在 start()/call() 时懒加载/注入）。
 * @param {object} [opts]
 * @param {string} [opts.wsUrl]
 * @param {string} [opts.httpUrl]
 * @param {string} [opts.accessToken] 旧字段：WS/HTTP 共用的兜底令牌
 * @param {string} [opts.wsAccessToken] WS 专用令牌（SnowLuma 的 wsServers 可与 httpServers 令牌不同）；空则回退 accessToken
 * @param {string} [opts.httpAccessToken] HTTP 专用令牌；空则回退 accessToken
 * @param {{info?:Function,warn?:Function,error?:Function,debug?:Function}|Function|null} [opts.logger]
 * @param {number} [opts.requestTimeoutMs] 单次动作超时（默认 30000）
 * @param {boolean} [opts.reconnect] WS 自动重连（默认 true）
 * @param {object|null} [opts.wsClient] 注入 SDK WS 客户端（测试用，不加载 SDK）
 * @param {object|null} [opts.httpClient] 注入 SDK HTTP 客户端（测试用，不加载 SDK）
 * @param {Function} [opts.WebSocketImpl] 自定义 WebSocket 构造器（测试/特殊运行时）
 */
export function createSnowLumaGateway({
  wsUrl = QQ_DEFAULTS.snowluma.wsUrl,
  httpUrl = QQ_DEFAULTS.snowluma.httpUrl,
  accessToken = '',
  wsAccessToken = '',
  httpAccessToken = '',
  logger = null,
  requestTimeoutMs = QQ_DEFAULTS.snowluma.actionTimeoutMs,
  reconnect = true,
  wsClient = null,
  httpClient = null,
  WebSocketImpl = undefined,
} = {}) {
  const timeoutMs = Math.max(1000, Number(requestTimeoutMs) || QQ_DEFAULTS.snowluma.actionTimeoutMs);
  const token = String(accessToken || '');
  const wsToken = String(wsAccessToken || token || '');
  const httpToken = String(httpAccessToken || token || '');
  const urlWs = String(wsUrl || '').trim();
  const urlHttp = String(httpUrl || '').trim();

  const listeners = {
    message: new Set(),
    notice: new Set(),
    event: new Set(),
    open: new Set(),
    close: new Set(),
    error: new Set(),
  };

  function logWarn(msg) {
    try {
      if (typeof logger === 'function') logger(msg);
      else logger?.warn?.(msg);
    } catch {}
  }

  function logDebug(msg) {
    try { logger?.debug?.(msg); } catch {}
  }

  function emit(type, payload) {
    const set = listeners[type];
    if (!set) return;
    for (const handler of [...set]) {
      try { handler(payload); } catch (e) { logWarn(`QQ 网关 ${type} 监听器异常：${e?.message || e}`); }
    }
  }

  function on(type, handler) {
    if (!listeners[type] || typeof handler !== 'function') return () => {};
    listeners[type].add(handler);
    return () => { listeners[type].delete(handler); };
  }

  let clients = null; // { ws, http }
  let starting = null;
  let sdkBound = false;

  function bindSdkClient(ws) {
    if (!ws || sdkBound) return;
    sdkBound = true;
    try {
      if (typeof ws.onPrivateMessage === 'function') ws.onPrivateMessage((ev) => emit('message', ev));
      if (typeof ws.onGroupMessage === 'function') ws.onGroupMessage((ev) => emit('message', ev));
      if (typeof ws.onNotice === 'function') ws.onNotice('notify', (ev) => emit('notice', ev));
      if (typeof ws.onEvent === 'function') ws.onEvent((ev) => emit('event', ev));
      if (typeof ws.on === 'function') {
        ws.on('open', () => emit('open', undefined));
        ws.on('close', (info) => emit('close', info));
        ws.on('error', (err) => {
          logDebug(`SnowLuma WS 错误：${err?.message || err}`);
          emit('error', err);
        });
      }
    } catch (e) {
      logWarn(`注册 SnowLuma 事件订阅失败：${e?.message || e}`);
    }
  }

  async function ensureClients() {
    if (clients) return clients;
    let ws = wsClient || null;
    let http = httpClient || null;
    const needWs = !ws && Boolean(urlWs);
    const needHttp = !http && Boolean(urlHttp);
    if (needWs || needHttp) {
      const sdk = await loadSnowLumaSdk();
      if (needWs) {
        ws = new sdk.SnowLumaWebSocketClient({
          url: urlWs,
          accessToken: wsToken || undefined,
          requestTimeoutMs: timeoutMs,
          reconnect: reconnect === false ? false : true,
          ...(WebSocketImpl ? { webSocket: WebSocketImpl } : {}),
        });
      }
      if (needHttp) {
        http = new sdk.SnowLumaHttpClient({
          baseUrl: urlHttp,
          accessToken: httpToken || undefined,
          requestTimeoutMs: timeoutMs,
        });
      }
    }
    bindSdkClient(ws);
    clients = { ws, http };
    return clients;
  }

  // 注入的客户端已足够（或根本没配 URL）时无需加载 SDK，直接立即可用并绑定事件。
  if ((wsClient || !urlWs) && (httpClient || !urlHttp)) {
    clients = { ws: wsClient || null, http: httpClient || null };
    bindSdkClient(clients.ws);
  }

  /** 建立 WebSocket 连接（已有连接/正在连接时复用）。没有 WS 地址时仅返回 HTTP 传输状态。 */
  async function start() {
    let c;
    try {
      c = await ensureClients();
    } catch (e) {
      throw toGatewayError(e, 'connect');
    }
    const ws = c.ws;
    if (!ws) return { ok: true, connected: false, transport: c.http ? 'http' : 'none' };
    if (ws.isConnected) return { ok: true, connected: true, transport: 'ws' };
    if (!starting) {
      starting = Promise.resolve()
        .then(() => ws.connect())
        .then(() => ({ ok: true, connected: Boolean(ws.isConnected), transport: 'ws' }))
        .finally(() => { starting = null; });
    }
    try {
      return await starting;
    } catch (e) {
      throw toGatewayError(e, 'connect');
    }
  }

  /** 关闭连接（不等待重连）。 */
  function stop() {
    starting = null;
    try { clients?.ws?.close?.(); } catch (e) { logWarn(`关闭 SnowLuma WS 失败：${e?.message || e}`); }
    return { ok: true, connected: false };
  }

  /**
   * 执行 OneBot 动作，返回 data；失败抛出带 code/retcode/ambiguous 的 Error。
   * 优先 WS（已连接时）；WS 未连接时用 HTTP；两者都没有时抛 connection 错误。
   */
  async function call(action, params = {}, options = {}) {
    const name = String(action || '').trim();
    if (!name) {
      const err = new Error('gateway.call 需要 action');
      err.name = 'QqGatewayError';
      err.code = 'invalid_action';
      err.ambiguous = false;
      Object.defineProperty(err, '__qqGatewayError', { value: true, enumerable: false });
      throw err;
    }
    const reqOpts = {};
    const t = Number(options?.timeoutMs);
    if (Number.isFinite(t) && t > 0) reqOpts.timeoutMs = t;
    try {
      let c = clients;
      if (!c) c = await ensureClients();
      if (c.ws && c.ws.isConnected) return await c.ws.call(name, params, reqOpts);
      if (c.http) return await c.http.call(name, params, reqOpts);
      if (c.ws) return await c.ws.call(name, params, reqOpts); // SDK 内部会先 connect()
      throw Object.assign(new Error('SnowLuma 未连接（没有可用的 WS 或 HTTP 客户端）'), { name: 'SnowLumaConnectionError', code: 'connection' });
    } catch (e) {
      const err = toGatewayError(e, name);
      logWarn(err.message);
      throw err;
    }
  }

  return {
    start,
    stop,
    call,
    on,
    onMessage: (handler) => on('message', handler),
    onNotice: (handler) => on('notice', handler),
    onEvent: (handler) => on('event', handler),
    onOpen: (handler) => on('open', handler),
    onClose: (handler) => on('close', handler),
    onError: (handler) => on('error', handler),
    /** 手动初始化客户端（测试/诊断用）。 */
    initialize: ensureClients,
    get connected() {
      try { return Boolean(clients?.ws && clients.ws.isConnected); } catch { return false; }
    },
    get isConnected() {
      try { return Boolean(clients?.ws && clients.ws.isConnected); } catch { return false; }
    },
    get wsUrl() { return urlWs; },
    get httpUrl() { return urlHttp; },
  };
}
