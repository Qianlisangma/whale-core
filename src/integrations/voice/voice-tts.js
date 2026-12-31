// 鲸小汐核心 · TTS 底层协议：请求构造与响应解析（纯函数 + 一个带总超时的 HTTP 调用）。
//
// 出处说明：本地语音包的 HTTP 契约（POST {base}/v1/speak/file、JSON 请求体、响应音频字节、
// Copyright (c) 2026 Derpyu520 and qq-bridge / QSH contributors）的 src/voice-tts.js 与
// 不启动外部 TTS 进程，只通过注入的 fetchImpl 发 HTTP 请求。
//
// 两种 provider：
//           POST {endpoint | http://local.host:local.port}/v1/speak/file
//           body = { text, format, sr, cache:true, voice?, character?, style?, lang? }
//           响应 = 音频字节（X-Duration-Ms 可选，X-Cached 可选）
//   cloud → 鲸小汐云端 TTS 网关契约 v1（由本模块定义，README 有完整说明）
//           POST {tts.endpoint | cloud.endpoint}（原样，不追加路径）
//           headers = { authorization: Bearer <apiKey>, content-type: application/json }
//           body = { text, model, voice, format, speed }
//           响应 = 音频字节，或 application/json：{ audio: <base64>, mime?, format?, durationMs? }
//                  （也接受 audioBase64 / data 字段名；失败时 { ok:false, error } 或 { error }）
// 注意：voxd 的请求模型是 extra="forbid"，多传字段会 422，所以 local 请求体里绝不出现 speed / model 等额外字段。

export const TTS_FORMATS = Object.freeze(['mp3', 'wav', 'ogg', 'pcm']);
export const MIME_BY_FORMAT = Object.freeze({
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  pcm: 'audio/pcm',
});
export const SUPPORTED_PROVIDERS = Object.freeze(['local', 'cloud']);
export const DEFAULT_SAMPLE_RATE = 24000;
export const DEFAULT_TIMEOUT_MS = 30000;
export const LOCAL_SPEAK_PATH = '/v1/speak/file';
export const SPEED_MIN = 0.5;
export const SPEED_MAX = 2.0;

// 日语假名：平假名 U+3040–309F、片假名/片假名扩展 U+30A0–30FF、片假名音标扩展 U+31F0–31FF、半角片假名 U+FF66–FF9F。
// 含假名的文本按日语合成：调用方没显式给 lang 时，本地 TTS 若不传 lang，voxd 会探测成 auto；
// 而 voxd 后面挂的 IndexTTS worker 不认 auto、会回退成 ZH，日文汉字就被按中文读了。
const KANA_RE = /[\u3040-\u30ff\u31f0-\u31ff\uff66-\uff9f]/;

/** 文本是否含日语假名（平假名/片假名/半角片假名）。未显式指定 lang 时，本地 TTS 据此按 ja 合成。 */
export function looksJapanese(text) {
  return KANA_RE.test(String(text ?? ''));
}

/** 是否为合法的 http(s) 地址。 */
export function isHttpUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const u = new URL(value.trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/** 去掉 URL 里的 userinfo，只用于状态/诊断/日志展示，避免把凭据带出去。 */
export function redactUrl(value) {
  try {
    const u = new URL(String(value));
    if (u.username) u.username = '';
    if (u.password) u.password = '';
    return u.toString();
  } catch {
    return '';
  }
}

/** 按格式猜 MIME（响应头没给 audio/* 时兜底）。 */
export function guessMime(format) {
  return MIME_BY_FORMAT[String(format || '').toLowerCase()] || 'application/octet-stream';
}

function formatHost(host) {
  const h = String(host || '').trim();
  if (h.includes(':') && !h.startsWith('[')) return `[${h}]`; // IPv6 字面量
  return h;
}

/**
 * 把 base 地址拼成 voxd 的合成入口。
 * 已以 /v1/speak/file 结尾的地址保持原样；否则去掉尾部斜杠后追加 /v1/speak/file。
 */
export function resolveSpeakUrl(baseUrl) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) return '';
  if (/\/v1\/speak\/file$/i.test(base)) return base;
  return `${base}${LOCAL_SPEAK_PATH}`;
}

/**
 * 从 wav 头估算时长（毫秒）；不是合法 wav 或缺少必要字段时返回 0，不抛错。
 */
export function wavDurationMs(buf) {
  if (!buf || typeof buf.length !== 'number' || buf.length < 44) return 0;
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset ?? 0, buf.byteLength ?? buf.length);
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') return 0;
  let off = 12;
  let byteRate = 0;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4);
    const size = b.readUInt32LE(off + 4);
    if (id === 'fmt ' && off + 20 <= b.length) byteRate = b.readUInt32LE(off + 16);
    if (id === 'data') {
      if (!byteRate || !size) return 0;
      return Math.round((size / byteRate) * 1000);
    }
    off += 8 + size + (size % 2);
  }
  return 0;
}

/**
 * 解析 TTS 目标地址与配置完整性（不发请求）。
 * 返回对象字段：
 *   provider, supported, ok, code?, error?, url（调用地址）, displayUrl（脱敏后）,
 *   apiKey（内部使用，绝不写日志/状态）, apiKeyConfigured, model, requiresCredentials, missing[]
 */
export function resolveTtsTarget(cfg) {
  const tts = cfg?.tts && typeof cfg.tts === 'object' ? cfg.tts : {};
  const local = cfg?.local && typeof cfg.local === 'object' ? cfg.local : {};
  const cloud = cfg?.cloud && typeof cfg.cloud === 'object' ? cfg.cloud : {};
  const provider = String(tts.provider ?? '').trim().toLowerCase() || 'local';

  if (provider === 'local') {
    const endpoint = String(tts.endpoint ?? '').trim();
    const apiKey = String(tts.apiKey ?? '').trim();
    const baseInfo = {
      provider,
      supported: true,
      apiKey,
      apiKeyConfigured: !!apiKey,
      model: '',
      requiresCredentials: false,
    };
    let base = '';
    if (endpoint) {
      if (!isHttpUrl(endpoint)) {
        return {
          ...baseInfo,
          ok: false,
          code: 'tts_not_configured',
          error: 'tts.endpoint 不是合法的 http(s) 地址',
          url: '',
          displayUrl: '',
          missing: ['endpoint'],
        };
      }
      base = endpoint;
    } else {
      const host = String(local.host ?? '').trim();
      const port = Number(local.port);
      if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
        return {
          ...baseInfo,
          ok: false,
          code: 'tts_not_configured',
          error: '本地 TTS 地址未配置完整（需要 local.host 与 local.port，或直接配置 tts.endpoint）',
          url: '',
          displayUrl: '',
          missing: ['local.host', 'local.port'],
        };
      }
      base = `http://${formatHost(host)}:${port}`;
    }
    const url = resolveSpeakUrl(base);
    if (!isHttpUrl(url)) {
      return {
        ...baseInfo,
        ok: false,
        code: 'tts_not_configured',
        error: '本地 TTS 地址不是合法的 http(s) URL',
        url: '',
        displayUrl: '',
        missing: ['endpoint'],
      };
    }
    return { ...baseInfo, ok: true, url, displayUrl: redactUrl(url), missing: [] };
  }

  if (provider === 'cloud') {
    const endpoint = String(tts.endpoint ?? '').trim() || String(cloud.endpoint ?? '').trim();
    const apiKey = String(tts.apiKey ?? '').trim() || String(cloud.apiKey ?? '').trim();
    const model = String(tts.model ?? '').trim() || String(cloud.model ?? '').trim();
    const missing = [];
    const endpointOk = !!endpoint && isHttpUrl(endpoint);
    if (!endpoint) missing.push('endpoint');
    else if (!endpointOk) missing.push('endpoint(非法 URL)');
    if (!apiKey) missing.push('apiKey');
    if (!model) missing.push('model');
    const ok = missing.length === 0;
    const out = {
      provider,
      supported: true,
      ok,
      url: endpointOk ? endpoint : '',
      displayUrl: endpointOk ? redactUrl(endpoint) : '',
      apiKey,
      apiKeyConfigured: !!apiKey,
      model,
      requiresCredentials: true,
      missing,
    };
    if (!ok) {
      out.code = 'tts_not_configured';
      out.error = `云端 TTS 配置不完整：缺少或无效 ${missing.join('、')}（tts.* 或 cloud.*）`;
    }
    return out;
  }

  return {
    provider,
    supported: false,
    ok: false,
    code: 'tts_provider_unsupported',
    error: `不支持的 TTS provider：${provider || '(空)'}（当前仅支持 local / cloud，未实现 Edge TTS）`,
    url: '',
    displayUrl: '',
    apiKey: '',
    apiKeyConfigured: false,
    model: '',
    requiresCredentials: false,
    missing: [],
  };
}

/**
 * 构造 TTS 请求（纯函数，便于单测）。
 * 返回：{ ok:true, provider, url, headers, body, format, mime, timeoutMs, voice, model } 或 { ok:false, code, error }
 */
export function buildTtsRequest({
  cfg,
  text,
  voice = '',
  character = '',
  lang = '',
  style = null,
  format = '',
  speed,
} = {}) {
  const target = resolveTtsTarget(cfg);
  if (!target.ok) return { ok: false, code: target.code || 'tts_not_configured', error: target.error || 'TTS 配置不完整' };

  const say = String(text ?? '').trim();
  if (!say) return { ok: false, code: 'empty_text', error: '要合成的文本为空' };

  const tts = cfg?.tts && typeof cfg.tts === 'object' ? cfg.tts : {};
  const fmt = String(format || tts.format || 'mp3').trim().toLowerCase();
  if (!TTS_FORMATS.includes(fmt)) {
    return { ok: false, code: 'invalid_format', error: `不支持的音频格式：${fmt || '(空)'}（支持 ${TTS_FORMATS.join(' / ')}）` };
  }

  const rawSpeed = speed === undefined || speed === null || speed === '' ? Number(tts.speed ?? 1) : Number(speed);
  if (!Number.isFinite(rawSpeed) || rawSpeed < SPEED_MIN || rawSpeed > SPEED_MAX) {
    return { ok: false, code: 'invalid_speed', error: `合成语速必须在 ${SPEED_MIN}–${SPEED_MAX} 之间` };
  }
  const sp = Math.round(rawSpeed * 100) / 100;

  const headers = { 'content-type': 'application/json' };
  if (target.apiKey) headers.authorization = `Bearer ${target.apiKey}`;

  const timeoutRaw = Number(tts.timeoutMs);
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? Math.min(600000, Math.max(50, Math.round(timeoutRaw))) : DEFAULT_TIMEOUT_MS;
  const voiceStr = String(voice ?? '').trim();

  if (target.provider === 'local') {
    headers.accept = 'audio/*';
    const srRaw = Number(tts.sampleRate);
    const sr = Number.isInteger(srRaw) && srRaw >= 8000 && srRaw <= 48000 ? srRaw : DEFAULT_SAMPLE_RATE;
    const body = { text: say, format: fmt, sr, cache: true };
    if (voiceStr) body.voice = voiceStr;
    const charStr = String(character ?? '').trim();
    if (charStr) body.character = charStr;
    // 显式 lang 优先；没给时含假名（日语句子）自动按 ja 合成，其余保持不带、由 voxd 自己探测。
    const langStr = String(lang ?? '').trim() || (looksJapanese(say) ? 'ja' : '');
    if (langStr) body.lang = langStr;
    // voxd 只认 style:{tags,intensity,rate,pitch}，没有独立的 speed 字段：speed≠1 时映射为 style.rate。
    const styleObj = style && typeof style === 'object' && !Array.isArray(style) ? { ...style } : {};
    if (sp !== 1 && styleObj.rate === undefined) styleObj.rate = sp;
    if (Object.keys(styleObj).length > 0) body.style = styleObj;
    return {
      ok: true,
      provider: 'local',
      url: target.url,
      headers,
      body,
      format: fmt,
      mime: guessMime(fmt),
      timeoutMs,
      voice: voiceStr,
      model: '',
    };
  }

  // cloud：鲸小汐云端 TTS 网关契约 v1
  headers.accept = 'audio/*, application/json';
  const body = { text: say, model: target.model, voice: voiceStr, format: fmt, speed: sp };
  return {
    ok: true,
    provider: 'cloud',
    url: target.url,
    headers,
    body,
    format: fmt,
    mime: guessMime(fmt),
    timeoutMs,
    voice: voiceStr,
    model: target.model,
  };
}

function timeoutError() {
  const e = new Error('语音合成超时');
  e.name = 'TimeoutError';
  e.code = 'tts_timeout';
  return e;
}

function isTimeoutError(err) {
  if (!err) return false;
  const name = String(err.name || '');
  const code = String(err.code || err.cause?.code || '');
  if (name === 'TimeoutError' || name === 'AbortError') return true;
  if (code === 'tts_timeout' || code === 'ABORT_ERR' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ETIMEDOUT') return true;
  return /timeout|timed out|aborted/i.test(String(err.message || ''));
}

function describeError(err) {
  if (!err) return '未知错误';
  const parts = [];
  if (err.name && err.name !== 'Error') parts.push(String(err.name));
  const code = err.code || err.cause?.code;
  if (code) parts.push(String(code));
  const msg = typeof err.message === 'string' ? err.message : String(err);
  if (msg) parts.push(msg);
  return (parts.join(' / ') || '未知错误').slice(0, 300);
}

/** 在总截止时间前执行 run()；超时会触发 onTimeout（中止底层请求）并以 TimeoutError 拒绝。 */
function withDeadline(run, deadline, onTimeout) {
  const remaining = Math.max(1, deadline - Date.now());
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try {
        onTimeout?.();
      } catch {}
      reject(timeoutError());
    }, remaining);
  });
  const workPromise = Promise.resolve().then(run);
  return Promise.race([workPromise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * 发起一次 TTS HTTP 请求并解析结果。
 * 返回成功：{ ok:true, audio: Buffer, mime, format, provider, voice, bytes, durationMs?, cached?, model? }
 * 返回失败：{ ok:false, code, error, status? }
 * 不重试、不写日志、不落盘（落盘由 voice-service 的 outbox 选项负责）。
 */
export async function requestTts(opts = {}) {
  const built = buildTtsRequest(opts);
  if (!built.ok) return built;

  const { url, headers, body, provider, format, voice, model } = built;
  const fallbackMime = built.mime;
  const timeoutRaw = Number(opts.timeoutMs);
  const timeoutMs = Math.max(1, Math.min(Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : built.timeoutMs, 600000));
  const fetchFn = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : (typeof globalThis.fetch === 'function' ? globalThis.fetch : null);
  if (!fetchFn) return { ok: false, code: 'tts_unavailable', error: '当前运行环境没有可用的 fetch（未注入 fetchImpl）' };

  let controller = null;
  try {
    controller = new AbortController();
  } catch {}
  const abort = () => {
    try {
      controller?.abort();
    } catch {}
  };
  const deadline = Date.now() + timeoutMs;
  const run = (fn) => withDeadline(fn, deadline, abort);

  let res;
  try {
    res = await run(() => fetchFn(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller?.signal,
    }));
  } catch (err) {
    if (isTimeoutError(err)) {
      return { ok: false, code: 'tts_timeout', error: `语音合成超时（>${timeoutMs}ms）：TTS 服务没有在限定时间内返回` };
    }
    return { ok: false, code: 'tts_network', error: `TTS 服务连接失败：${describeError(err)}（local provider 请确认 voxd/语音包已启动）` };
  }
  if (!res || typeof res !== 'object') {
    return { ok: false, code: 'tts_bad_response', error: 'TTS 请求没有返回有效的响应对象' };
  }

  const status = Number(res.status) || 0;
  const ok = typeof res.ok === 'boolean' ? res.ok : (status >= 200 && status < 300);
  const header = (name) => {
    try {
      return res.headers && typeof res.headers.get === 'function' ? String(res.headers.get(name) ?? '') : '';
    } catch {
      return '';
    }
  };

  // 非 2xx：尽量读出可读的 detail/error
  if (!ok) {
    let detail = '';
    try {
      const rawText = await run(() => (typeof res.text === 'function' ? res.text() : ''));
      if (typeof rawText === 'string' && rawText.trim()) {
        const trimmed = rawText.trim();
        try {
          const j = JSON.parse(trimmed);
          const cand = [j?.detail, typeof j?.error === 'string' ? j.error : j?.error?.message, j?.message];
          const found = cand.find((x) => typeof x === 'string' && x.trim());
          detail = found ? found.trim() : trimmed;
        } catch {
          detail = trimmed;
        }
      }
    } catch {}
    if (detail.length > 300) detail = `${detail.slice(0, 300)}…`;
    const base = `TTS 服务返回 ${status || '非 2xx'}${detail ? `：${detail}` : ''}`;
    if (status === 401 || status === 403) return { ok: false, code: 'tts_auth_error', status, error: base };
    if (status === 429) return { ok: false, code: 'tts_rate_limited', status, error: base };
    return { ok: false, code: 'tts_http_error', status, error: base };
  }

  const ct = header('content-type').toLowerCase();
  let audio;
  let mime = '';
  let outFormat = format;
  let durationMs = 0;

  try {
    if (provider === 'cloud' && ct.includes('application/json')) {
      const rawText = await run(() => res.text());
      let j;
      try {
        j = JSON.parse(rawText);
      } catch {
        return { ok: false, code: 'tts_bad_response', error: '云端 TTS 返回的 JSON 无法解析' };
      }
      if (!j || typeof j !== 'object' || Array.isArray(j)) {
        return { ok: false, code: 'tts_bad_response', error: '云端 TTS 返回的 JSON 结构不合法' };
      }
      const b64probe = j.audio ?? j.audioBase64 ?? j.data;
      if (j.ok === false || (j.error && typeof b64probe !== 'string')) {
        const em = typeof j.error === 'string' ? j.error : (typeof j.error?.message === 'string' ? j.error.message : '云端 TTS 返回失败');
        return { ok: false, code: 'tts_upstream_error', error: `云端 TTS 合成失败：${String(em).slice(0, 300)}` };
      }
      if (typeof b64probe !== 'string') {
        return { ok: false, code: 'tts_bad_response', error: '云端 TTS 返回的 JSON 缺少 audio（base64）字段' };
      }
      let b64 = b64probe.trim();
      const dataUrl = /^data:[^;,]+;base64,(.*)$/s.exec(b64);
      if (dataUrl) b64 = dataUrl[1];
      audio = Buffer.from(b64, 'base64');
      if (typeof j.mime === 'string' && /^audio\//i.test(j.mime.trim())) mime = j.mime.trim().toLowerCase();
      if (typeof j.format === 'string' && TTS_FORMATS.includes(j.format.trim().toLowerCase())) outFormat = j.format.trim().toLowerCase();
      if (Number.isFinite(Number(j.durationMs)) && Number(j.durationMs) > 0) durationMs = Math.round(Number(j.durationMs));
    } else {
      const ab = await run(() => res.arrayBuffer());
      audio = Buffer.from(ab);
      if (/^audio\//i.test(ct)) mime = ct.split(';')[0].trim();
    }
  } catch (err) {
    if (isTimeoutError(err)) return { ok: false, code: 'tts_timeout', error: `读取 TTS 响应超时（>${timeoutMs}ms）` };
    return { ok: false, code: 'tts_bad_response', error: `读取 TTS 响应失败：${describeError(err)}` };
  }

  if (!audio || audio.length === 0 || (outFormat === 'wav' && audio.length <= 44)) {
    return { ok: false, code: 'tts_empty_audio', error: 'TTS 返回了空音频' };
  }

  if (!mime) mime = fallbackMime || guessMime(outFormat);
  if (!durationMs) {
    const h = Number(header('x-duration-ms'));
    if (Number.isFinite(h) && h > 0) durationMs = Math.round(h);
    else if (outFormat === 'wav') durationMs = wavDurationMs(audio);
  }

  const out = { ok: true, audio, mime, format: outFormat, provider, voice: String(voice || ''), bytes: audio.length };
  if (durationMs > 0) out.durationMs = durationMs;
  const cachedHeader = header('x-cached').trim();
  if (cachedHeader === '1' || cachedHeader === '0') out.cached = cachedHeader === '1';
  if (provider === 'cloud' && model) out.model = model;
  return out;
}
