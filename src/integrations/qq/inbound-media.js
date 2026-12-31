// QQ 入站媒体读取工具包：系统小表情描述、语音转写、视频元数据/抽帧/可选转写、文件文本预览。
//
// 设计边界：
// - 所有网络下载经 validateFetchUrl 校验公网地址；手动跟随重定向（最多 4 跳），逐跳重新校验；
//   仅允许 http/https，禁止 URL 内嵌凭据；按流累计字节，超限立即 abort/cancel，不先 arrayBuffer 全量读入。
// - 视频本机路径必须先 realpath，且严格位于 cfg.media.allowedLocalRoots 的 realpath 根目录之下（默认 [] 全部拒绝）。
// - 返回值与错误不回显完整 URL、rkey、本机路径或原始 base64；错误统一 sanitizeError ≤300 字符。
// - 本模块不发送任何 QQ 消息，也不安装/下载任何外部工具。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TextDecoder } from 'node:util';
import { validateFetchUrl } from '../websearch/safe-fetch.js';
import { QQ_FACE_NAMES, faceNameById } from './face-names.js';
import { DEFAULT_DATA_DIR } from '../../paths.js';

export const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MAX_AUDIO_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_VIDEO_BYTES = 50 * 1024 * 1024;
export const DEFAULT_MAX_FILE_PREVIEW_BYTES = 256 * 1024;
export const DEFAULT_MAX_FILE_PREVIEW_CHARS = 2000;
export const DEFAULT_MAX_VIDEO_FRAMES = 6;
export const DEFAULT_MAX_VIDEO_SECONDS = 300;
export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 45000;
export const DEFAULT_ASR_TIMEOUT_MS = 120000;
export const DEFAULT_FFMPEG_TIMEOUT_MS = 30000;
export const DEFAULT_ASR_SCRIPT_PATH = fileURLToPath(new URL('./asr_paraformer.py', import.meta.url));

export const INBOUND_MEDIA_DEFAULTS = Object.freeze({
  maxBytes: DEFAULT_MAX_BYTES,
  maxAudioBytes: DEFAULT_MAX_AUDIO_BYTES,
  maxVideoBytes: DEFAULT_MAX_VIDEO_BYTES,
  maxFilePreviewBytes: DEFAULT_MAX_FILE_PREVIEW_BYTES,
  maxFilePreviewChars: DEFAULT_MAX_FILE_PREVIEW_CHARS,
  videoFrames: true,
  maxVideoFrames: DEFAULT_MAX_VIDEO_FRAMES,
  maxVideoSeconds: DEFAULT_MAX_VIDEO_SECONDS,
  transcribeVideo: true,
  downloadTimeoutMs: DEFAULT_DOWNLOAD_TIMEOUT_MS,
  asrTimeoutMs: DEFAULT_ASR_TIMEOUT_MS,
  ffmpegTimeoutMs: DEFAULT_FFMPEG_TIMEOUT_MS,
  allowedLocalRoots: [],
  ffmpegPath: '',
  ffprobePath: '',
  asrPython: '',
  asrModelDir: '',
  asrScript: '',
});

export const TEXT_FILE_EXTENSIONS = Object.freeze([
  'txt', 'text', 'md', 'markdown', 'json', 'jsonl', 'log', 'csv', 'tsv',
  'yaml', 'yml', 'xml', 'html', 'htm', 'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx',
  'py', 'java', 'c', 'h', 'cpp', 'cc', 'cxx', 'hpp', 'go', 'rs', 'sh', 'bash',
  'zsh', 'ps1', 'ini', 'conf', 'cfg', 'toml', 'srt', 'vtt', 'css', 'scss', 'less',
  'sql', 'php', 'rb', 'swift', 'kt', 'kts', 'cs', 'lua', 'r', 'bat', 'cmd', 'vue',
]);
const TEXT_EXT_SET = new Set(TEXT_FILE_EXTENSIONS);

const MIME_BY_EXT = Object.freeze({
  txt: 'text/plain', text: 'text/plain', log: 'text/plain', conf: 'text/plain', cfg: 'text/plain',
  ini: 'text/plain', srt: 'text/plain', vtt: 'text/plain', md: 'text/markdown', markdown: 'text/markdown',
  json: 'application/json', jsonl: 'application/x-ndjson', csv: 'text/csv',
  tsv: 'text/tab-separated-values', yaml: 'application/yaml', yml: 'application/yaml',
  xml: 'application/xml', html: 'text/html', htm: 'text/html', js: 'text/javascript',
  mjs: 'text/javascript', cjs: 'text/javascript', jsx: 'text/jsx', ts: 'text/typescript',
  tsx: 'text/tsx', css: 'text/css', scss: 'text/x-scss', less: 'text/x-less',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  bmp: 'image/bmp', svg: 'image/svg+xml', mp3: 'audio/mpeg', wav: 'audio/wav',
  amr: 'audio/amr', ogg: 'audio/ogg', m4a: 'audio/mp4', mp4: 'video/mp4',
  webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
  pdf: 'application/pdf', zip: 'application/zip', rar: 'application/vnd.rar',
  '7z': 'application/x-7z-compressed', doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  exe: 'application/vnd.microsoft.portable-executable',
});

function coreToolName(base) {
  return process.platform === 'win32' ? `${base}.exe` : base;
}

function resolveCoreToolsDir(dataDir, envObj) {
  const direct = String(dataDir || '').trim();
  if (direct) return path.join(path.resolve(direct), 'tools', 'bin');
  const envRoot = String(envObj?.WHALE_CORE_HOME || '').trim();
  if (envRoot) return path.join(path.resolve(envRoot), 'tools', 'bin');
  return path.join(DEFAULT_DATA_DIR, 'tools', 'bin');
}
const MAX_REDIRECTS = 4;
const MAX_ERRORS = 16;
const MAX_ERROR_CHARS = 300;

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function positiveInt(value, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function positiveNumber(value, fallback, { min = 0.001, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * 统一清洗错误文本：移除 URL/query/rkey/本机路径/长 base64，压缩控制字符并截断 ≤ maxLength。
 * @param {unknown} error
 * @param {number} [maxLength=300]
 * @returns {string}
 */
export function sanitizeError(error, maxLength = MAX_ERROR_CHARS) {
  let raw = '';
  if (typeof error === 'string') raw = error;
  else if (error && typeof error === 'object') raw = String(error.message ?? error.wording ?? error.error ?? '');
  else if (error !== undefined && error !== null) raw = String(error);
  let s = raw;
  try { s = s.normalize('NFC'); } catch {}

  // 完整 URL（含 query/fragment）与 data URL 一律不保留。
  s = s.replace(/\b(?:https?|ftp|file|base64):\/\/[^\s"'<>]+/gi, '[url]');
  s = s.replace(/\bdata:[a-z0-9.+-]+\/[a-z0-9.+-]+(?:;[^,\s]*)?,[^\s"'<>]+/gi, '[url]');
  // 裸查询串 / rkey 参数。
  s = s.replace(/[?&][A-Za-z0-9_.~%+-]+=[^\s"'<>，。；）)]*/gi, '[query]');
  s = s.replace(/\brkey\b\s*(?:[=:]\s*)?[A-Za-z0-9._~%+/-]+/gi, '[redacted]');
  s = s.replace(/\b(?:access_token|wsaccesstoken|httpaccesstoken|token|secret)\s*[=:]\s*[^\s"'<>，。；）)]+/gi, '[redacted]');
  // UNC、Windows 绝对路径、常见 Unix 绝对路径。
  s = s.replace(/\\\\[^\s"'<>，。；）)]+/g, '[path]');
  s = s.replace(/\b[A-Za-z]:[\\/](?:(?!\s+(?:ENOENT|EACCES|EPERM|ETIMEDOUT|failed|error|exited|with|code)\b)[^"'<>|\r\n])+/gi, '[path]');
  s = s.replace(/(^|[\s(（=:'"`])\/(?:Users|home|tmp|var|etc|private|root|opt|mnt|Volumes|workspace|proc|dev|sys)\/[^\s"'<>，。；）)]*/gi, '$1[path]');
  // 很长的 base64/hex 块。
  s = s.replace(/[A-Za-z0-9+/]{120,}={0,2}/g, '[blob]');
  s = s.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) s = '未知错误';

  const max = Math.max(1, Math.floor(Number(maxLength) || MAX_ERROR_CHARS));
  const chars = Array.from(s);
  if (chars.length <= max) return s;
  if (max === 1) return '…';
  return `${chars.slice(0, max - 1).join('')}…`;
}

function addError(errors, message) {
  if (!Array.isArray(errors) || errors.length >= MAX_ERRORS) return;
  const clean = sanitizeError(message);
  if (clean && !errors.includes(clean)) errors.push(clean);
}

function numericMessageId(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) ? value : null;
  }
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!/^-?\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : null;
}

function apiId(id) {
  const s = String(id ?? '').trim();
  if (!/^\d+$/.test(s)) return s;
  const n = Number(s);
  return Number.isSafeInteger(n) && String(n) === s ? n : s;
}

function cleanText(value, maxChars = 80) {
  return Array.from(String(value ?? '').replace(/^\/+/, '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim())
    .slice(0, maxChars).join('');
}

function cleanTranscript(value) {
  return String(value ?? '').replace(/\u0000/g, '').trim();
}

/** 文件名净化：去路径段、换行/控制字符，压缩空白并限长（仅用于展示/扩展名判断，不用于落盘路径）。 */
export function sanitizeFileName(raw) {
  let s = String(raw ?? '');
  try { s = s.normalize('NFC'); } catch {}
  s = s.replace(/\r\n|\r|\n|\t/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '');
  s = s.replace(/\\/g, '/').split('/').pop() || '';
  s = s.replace(/\s+/g, ' ').trim().replace(/^\.+/, '').trim();
  const chars = Array.from(s);
  if (chars.length > 180) s = chars.slice(0, 180).join('');
  return s;
}

function parseSize(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

function fileExtension(name) {
  const s = String(name ?? '').toLowerCase();
  const i = s.lastIndexOf('.');
  if (i <= 0 || i === s.length - 1) return '';
  return s.slice(i + 1);
}

function isTextFileName(name, mimeType = '') {
  const ext = fileExtension(name);
  if (ext) return TEXT_EXT_SET.has(ext);
  const mime = String(mimeType || '').toLowerCase();
  return mime.startsWith('text/') || mime === 'application/json' || mime === 'application/xml';
}

function inferMimeType(name, fallback = '') {
  const ext = fileExtension(name);
  if (ext && MIME_BY_EXT[ext]) return MIME_BY_EXT[ext];
  const fb = cleanText(fallback, 100);
  if (fb && /^[\w.+-]+\/[\w.+-]+$/.test(fb)) return fb;
  return 'application/octet-stream';
}

function buildFileMetadata(att, scene) {
  const rawName = att?.name ?? att?.file_name ?? att?.fileName ?? '';
  let name = sanitizeFileName(rawName);
  if (!name) name = '未命名文件';
  return {
    name,
    size: parseSize(att?.size ?? att?.file_size ?? att?.fileSize),
    mimeType: inferMimeType(name, att?.mime_type ?? att?.mimeType ?? att?.mime ?? ''),
    source: scene?.kind === 'private' ? 'private' : 'group',
  };
}

function buildVideoMetadata(att) {
  const out = { kind: 'video' };
  if (!isPlainObject(att)) return out;
  const name = sanitizeFileName(att.name ?? att.file_name ?? att.fileName ?? '');
  if (name) out.name = name;
  const size = parseSize(att.size ?? att.file_size ?? att.fileSize);
  if (size !== null) out.size = size;
  return out;
}

function mergeMediaAtt(base, fresh) {
  const out = isPlainObject(base) ? { ...base } : {};
  if (!isPlainObject(fresh)) return out;
  for (const [key, value] of Object.entries(fresh)) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'string' && !value.trim()) continue;
    out[key] = value;
  }
  return out;
}

function parseCqData(rest) {
  const unescape = (v) => String(v)
    .replace(/&#44;/g, ',').replace(/&#91;/g, '[').replace(/&#93;/g, ']').replace(/&amp;/g, '&');
  const out = {};
  for (const kv of String(rest || '').split(',').slice(1)) {
    const i = kv.indexOf('=');
    if (i > 0) out[kv.slice(0, i)] = unescape(kv.slice(i + 1));
  }
  return out;
}

function findSegmentData(msg, type) {
  if (!isPlainObject(msg)) return null;
  const list = Array.isArray(msg.message) ? msg.message
    : (Array.isArray(msg.content) ? msg.content : null);
  if (list) {
    const seg = list.find((s) => isPlainObject(s) && String(s.type || '') === type && isPlainObject(s.data));
    if (seg) return seg.data;
  }
  if (typeof msg.message === 'string') {
    const re = new RegExp(`\\[CQ:${type}((?:,[^\\]]*)?)\\]`);
    const hit = re.exec(msg.message);
    if (hit) return parseCqData(hit[1]);
  }
  return null;
}

function findFileSegment(msg, pref) {
  if (!isPlainObject(msg)) return null;
  const candidates = [];
  if (Array.isArray(msg.message)) {
    for (const seg of msg.message) {
      if (isPlainObject(seg) && seg.type === 'file' && isPlainObject(seg.data)) candidates.push(seg.data);
    }
  } else if (Array.isArray(msg.content)) {
    for (const seg of msg.content) {
      if (isPlainObject(seg) && seg.type === 'file' && isPlainObject(seg.data)) candidates.push(seg.data);
    }
  } else if (typeof msg.message === 'string') {
    const re = /\[CQ:file((?:,[^\]]*)?)\]/g;
    let hit;
    while ((hit = re.exec(msg.message))) candidates.push(parseCqData(hit[1]));
  }
  if (!candidates.length) return null;
  const wantId = String(pref?.file_id ?? pref?.fileId ?? '').trim();
  const wantName = sanitizeFileName(pref?.name ?? pref?.file_name ?? '');
  if (wantId) {
    const byId = candidates.find((d) => String(d.file_id ?? d.fileId ?? '') === wantId);
    if (byId) return byId;
  }
  if (wantName) {
    const byName = candidates.find((d) => sanitizeFileName(d.name ?? d.file_name ?? '') === wantName);
    if (byName) return byName;
  }
  return candidates[0];
}

/**
 * 解开 SnowLuma 常见响应：真实 gateway.call 直接返回 data；测试/兼容假网关可能返回
 * `{status:'ok', retcode:0, data:...}`。retcode 非 0 / status=failed / ok=false 抛错。
 */
export function unwrapGatewayResult(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const hasEnvelopeKey = Object.prototype.hasOwnProperty.call(result, 'retcode')
    || Object.prototype.hasOwnProperty.call(result, 'status')
    || Object.prototype.hasOwnProperty.call(result, 'ok')
    || Object.prototype.hasOwnProperty.call(result, 'wording');
  if (!hasEnvelopeKey) return result;
  const rawRet = result.retcode ?? result.response?.retcode;
  const retcode = rawRet === undefined || rawRet === null || rawRet === '' ? 0 : Number(rawRet);
  if ((Number.isFinite(retcode) && retcode !== 0) || result.status === 'failed' || result.ok === false) {
    const detail = result.wording || result.message || result.error
      || `网关返回失败${Number.isFinite(retcode) && retcode !== 0 ? `（retcode=${retcode}）` : ''}`;
    throw new Error(sanitizeError(detail));
  }
  if (Object.prototype.hasOwnProperty.call(result, 'data')) return result.data;
  return result;
}

async function callGateway(gateway, action, params) {
  if (!gateway || typeof gateway.call !== 'function') throw new Error('QQ 网关不可用');
  const res = await gateway.call(action, params);
  return unwrapGatewayResult(res);
}

function makeProcessError(message, code, extra = {}) {
  const err = new Error(String(message || '进程执行失败'));
  err.name = 'ProcessError';
  err.code = code || 'EPROCESS';
  Object.assign(err, extra);
  return err;
}

/**
 * 运行子进程并收集 stdout/stderr。可用 options.spawnImpl 注入替代 child_process.spawn
 * （既支持标准 ChildProcess EventEmitter，也支持返回/Promise 得到 {stdout,stderr,code} 的简化假实现）。
 * @param {string} cmd
 * @param {string[]} [args]
 * @param {{timeoutMs?:number,maxOutputBytes?:number,spawnImpl?:Function,env?:object,cwd?:string}} [options]
 * @returns {Promise<{code:number,stdout:string,stderr:string}>}
 */
export function runProcess(cmd, args = [], options = {}) {
  const spawnImpl = options.spawnImpl || nodeSpawn;
  const timeoutMs = positiveInt(options.timeoutMs, DEFAULT_FFMPEG_TIMEOUT_MS, { max: 600000 });
  const maxOutputBytes = positiveInt(options.maxOutputBytes, 1024 * 1024, { max: 64 * 1024 * 1024 });
  const env = options.env || process.env;
  const cwd = options.cwd;
  const argv = Array.isArray(args) ? args.map((a) => String(a)) : [];

  return new Promise((resolve, reject) => {
    let settled = false;
    let totalBytes = 0;
    let timer = null;
    let child = null;
    const outChunks = [];
    const errChunks = [];

    const clearTimer = () => {
      if (timer) { clearTimeout(timer); timer = null; }
    };
    const killChild = () => {
      try { child?.kill?.('SIGKILL'); } catch {}
    };
    const fail = (message, code, extra = {}) => {
      if (settled) return;
      settled = true;
      clearTimer();
      killChild();
      reject(makeProcessError(message, code, extra));
    };
    const succeed = (stdout, stderr, code = 0) => {
      if (settled) return;
      settled = true;
      clearTimer();
      resolve({ code, stdout, stderr });
    };
    const finishCompleted = (res) => {
      if (settled) return;
      if (res instanceof Error) { fail(sanitizeError(res.message), res.code || 'EPROCESS'); return; }
      if (res === undefined || res === null) { succeed('', '', 0); return; }
      let stdout = '';
      let stderr = '';
      if (typeof res === 'string' || Buffer.isBuffer(res)) {
        stdout = Buffer.isBuffer(res) ? res.toString('utf8') : res;
      } else if (isPlainObject(res)) {
        stdout = Buffer.isBuffer(res.stdout) ? res.stdout.toString('utf8') : String(res.stdout ?? '');
        stderr = Buffer.isBuffer(res.stderr) ? res.stderr.toString('utf8') : String(res.stderr ?? '');
      }
      const bytes = Buffer.byteLength(stdout) + Buffer.byteLength(stderr);
      if (bytes > maxOutputBytes) { fail('进程输出超过上限', 'EOUTPUT'); return; }
      const rawCode = isPlainObject(res) ? (res.code ?? res.exitCode ?? res.status ?? (res.ok === false ? 1 : 0)) : 0;
      const code = Number.isFinite(Number(rawCode)) ? Number(rawCode) : 0;
      if (code !== 0) {
        fail(stderr.trim() || `进程退出码 ${code}`, 'EPROCESS', { exitCode: code, stdout, stderr });
        return;
      }
      succeed(stdout, stderr, 0);
    };

    const spawnOptions = { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env };
    if (cwd) spawnOptions.cwd = cwd;

    try {
      child = spawnImpl(String(cmd), argv, spawnOptions);
    } catch (e) {
      fail(sanitizeError(e?.message || e), e?.code || 'ESPAWN');
      return;
    }

    if (child && typeof child.then === 'function') {
      timer = setTimeout(() => fail(`进程执行超时（${timeoutMs}ms）`, 'ETIMEDOUT'), timeoutMs);
      Promise.resolve(child).then(finishCompleted, (e) => {
        fail(e?.message || e || '进程执行失败', e?.code || 'EPROCESS');
      });
      return;
    }
    if (!child || typeof child.on !== 'function') {
      finishCompleted(child);
      return;
    }

    const append = (target, chunk) => {
      if (settled) return;
      let buf;
      if (Buffer.isBuffer(chunk)) buf = chunk;
      else if (typeof chunk === 'string') buf = Buffer.from(chunk);
      else if (chunk instanceof Uint8Array) buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      else if (chunk instanceof ArrayBuffer) buf = Buffer.from(chunk);
      else if (chunk !== undefined && chunk !== null) buf = Buffer.from(String(chunk));
      else return;
      if (!buf.length) return;
      totalBytes += buf.length;
      if (totalBytes > maxOutputBytes) {
        fail('进程输出超过上限', 'EOUTPUT');
        return;
      }
      target.push(buf);
    };

    try { child.stdout?.on?.('data', (chunk) => append(outChunks, chunk)); } catch {}
    try { child.stderr?.on?.('data', (chunk) => append(errChunks, chunk)); } catch {}
    try {
      child.on('error', (e) => fail(e?.message || e || '进程执行失败', e?.code || 'EPROCESS'));
    } catch {}
    try {
      child.on('close', (exitCode, signal) => {
        if (settled) return;
        const stdout = Buffer.concat(outChunks).toString('utf8');
        const stderr = Buffer.concat(errChunks).toString('utf8');
        const code = typeof exitCode === 'number' ? exitCode : (exitCode === null || exitCode === undefined ? 1 : Number(exitCode));
        if (code === 0) succeed(stdout, stderr, 0);
        else fail(stderr.trim() || `进程退出码 ${code}${signal ? `（${signal}）` : ''}`, 'EPROCESS', { exitCode: code, signal, stdout, stderr });
      });
    } catch {}

    timer = setTimeout(() => fail(`进程执行超时（${timeoutMs}ms）`, 'ETIMEDOUT'), timeoutMs);
  });
}

/** http/https URL 基础判定（不解析 DNS）；拒绝凭据。 */
export function isHttpUrl(raw) {
  try {
    const u = new URL(String(raw ?? '').trim());
    return (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password;
  } catch {
    return false;
  }
}

async function validateDownloadUrl(raw, { validateUrlImpl, timeoutMs }) {
  let initial;
  try {
    initial = new URL(String(raw ?? '').trim());
  } catch {
    throw new Error('下载地址无效');
  }
  if (initial.protocol !== 'http:' && initial.protocol !== 'https:') throw new Error('仅允许 http/https 下载');
  if (initial.username || initial.password) throw new Error('下载地址不能包含凭据');
  const validate = typeof validateUrlImpl === 'function' ? validateUrlImpl : validateFetchUrl;
  let checked;
  try {
    checked = await validate(initial.toString(), { timeoutMs, blockPrivateIps: true });
  } catch (e) {
    throw new Error(`下载地址校验失败：${sanitizeError(e)}`);
  }
  let finalUrl;
  try {
    finalUrl = checked?.url instanceof URL ? checked.url : new URL(String(checked?.url ?? initial.toString()));
  } catch {
    throw new Error('下载地址校验结果无效');
  }
  if (finalUrl.protocol !== 'http:' && finalUrl.protocol !== 'https:') throw new Error('仅允许 http/https 下载');
  if (finalUrl.username || finalUrl.password) throw new Error('下载地址不能包含凭据');
  return finalUrl;
}

function responseHeader(res, name) {
  const headers = res?.headers;
  if (!headers) return null;
  if (typeof headers.get === 'function') {
    const v = headers.get(name);
    return v === undefined ? null : v;
  }
  if (typeof headers === 'object') {
    const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
    return key === undefined ? null : headers[key];
  }
  return null;
}

function toBufferChunk(value) {
  if (Buffer.isBuffer(value)) return value;
  if (typeof value === 'string') return Buffer.from(value);
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  return Buffer.from(value);
}

async function downloadToConsumer(rawUrl, options, onChunk) {
  const maxBytes = positiveInt(options.maxBytes, DEFAULT_MAX_BYTES, { max: Number.MAX_SAFE_INTEGER });
  const timeoutMs = positiveInt(options.timeoutMs, DEFAULT_DOWNLOAD_TIMEOUT_MS, { max: 600000 });
  const fetchImpl = typeof options.fetchImpl === 'function'
    ? options.fetchImpl
    : ((...args) => globalThis.fetch(...args));
  if (typeof fetchImpl !== 'function') throw new Error('当前环境没有可用的 fetch');
  const validateUrlImpl = options.validateUrlImpl;
  let current = String(rawUrl ?? '').trim();
  if (!current) throw new Error('下载地址为空');

  const controller = new AbortController();
  let timedOut = false;
  let timeoutReject = null;
  const timeoutPromise = new Promise((_, reject) => { timeoutReject = reject; });
  // 防止仅由 timeoutPromise 触发时出现未处理拒绝；实际每个竞态都会挂上处理器。
  timeoutPromise.catch(() => {});
  const timer = setTimeout(() => {
    timedOut = true;
    try { controller.abort(); } catch {}
    try { timeoutReject?.(new Error('下载超时')); } catch {}
  }, timeoutMs);
  const deadline = Date.now() + timeoutMs;
  let bytes = 0;
  let contentType = '';
  const race = (promise) => Promise.race([promise, timeoutPromise]);

  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (timedOut) throw new Error('下载超时');
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('下载超时');
      const checkedUrl = await race(validateDownloadUrl(current, {
        validateUrlImpl,
        timeoutMs: Math.max(1000, remaining),
      }));
      let res;
      try {
        res = await race(Promise.resolve(fetchImpl(checkedUrl.toString(), {
          method: 'GET',
          redirect: 'manual',
          headers: { accept: '*/*' },
          signal: controller.signal,
        })));
      } catch (e) {
        if (timedOut || e?.name === 'AbortError' || e?.name === 'TimeoutError') throw new Error('下载超时');
        throw new Error(`下载失败：${sanitizeError(e)}`);
      }
      if (!res || typeof res !== 'object') throw new Error('下载响应无效');
      const status = res.status === undefined ? 200 : Number(res.status);
      if (Number.isFinite(status) && status >= 300 && status < 400) {
        const loc = responseHeader(res, 'location');
        try { await res.body?.cancel?.(); } catch {}
        if (!loc) throw new Error(`下载重定向缺少地址（HTTP ${status}）`);
        if (hop === MAX_REDIRECTS) throw new Error('下载重定向次数过多');
        try {
          current = new URL(String(loc), checkedUrl).toString();
        } catch {
          throw new Error('下载重定向地址无效');
        }
        continue;
      }
      if (status !== 200) {
        try { await res.body?.cancel?.(); } catch {}
        throw new Error(`下载 HTTP ${status}`);
      }
      contentType = String(responseHeader(res, 'content-type') || '');
      const declaredRaw = responseHeader(res, 'content-length');
      if (declaredRaw !== null && declaredRaw !== undefined && declaredRaw !== '') {
        const declared = Number(declaredRaw);
        if (Number.isFinite(declared) && declared > maxBytes) {
          try { controller.abort(); } catch {}
          try { await res.body?.cancel?.(); } catch {}
          throw new Error(`下载内容超过大小上限（${maxBytes} 字节）`);
        }
      }

      const body = res.body;
      if (!body) {
        if (typeof res.arrayBuffer === 'function') {
          const ab = await race(res.arrayBuffer());
          const buf = Buffer.from(ab);
          if (buf.length > maxBytes) throw new Error(`下载内容超过大小上限（${maxBytes} 字节）`);
          bytes = buf.length;
          await onChunk(buf);
          return { bytes, contentType };
        }
        throw new Error('下载响应没有内容');
      }

      const reader = typeof body.getReader === 'function' ? body.getReader() : null;
      if (reader) {
        try {
          while (true) {
            if (timedOut) throw new Error('下载超时');
            const { done, value } = await race(reader.read());
            if (done) break;
            if (!value) continue;
            const chunk = toBufferChunk(value);
            if (!chunk.length) continue;
            bytes += chunk.length;
            if (bytes > maxBytes) {
              try { controller.abort(); } catch {}
              try { await reader.cancel('size_limit'); } catch {}
              throw new Error(`下载内容超过大小上限（${maxBytes} 字节）`);
            }
            await onChunk(chunk);
          }
        } catch (e) {
          try { controller.abort(); } catch {}
          try { await reader.cancel(); } catch {}
          throw e;
        } finally {
          try { reader.releaseLock?.(); } catch {}
        }
        return { bytes, contentType };
      }
      if (typeof body[Symbol.asyncIterator] === 'function') {
        try {
          for await (const raw of body) {
            if (timedOut) throw new Error('下载超时');
            const chunk = toBufferChunk(raw);
            if (!chunk.length) continue;
            bytes += chunk.length;
            if (bytes > maxBytes) {
              try { controller.abort(); } catch {}
              throw new Error(`下载内容超过大小上限（${maxBytes} 字节）`);
            }
            await onChunk(chunk);
          }
        } catch (e) {
          try { controller.abort(); } catch {}
          throw e;
        }
        return { bytes, contentType };
      }
      if (typeof res.arrayBuffer === 'function') {
        const ab = await race(res.arrayBuffer());
        const buf = Buffer.from(ab);
        if (buf.length > maxBytes) throw new Error(`下载内容超过大小上限（${maxBytes} 字节）`);
        bytes = buf.length;
        await onChunk(buf);
        return { bytes, contentType };
      }
      throw new Error('下载响应内容不可读取');
    }
    throw new Error('下载重定向次数过多');
  } catch (e) {
    if (timedOut) throw new Error('下载超时');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** 安全下载到内存（流式累计上限），返回 {buf,bytes,contentType}。 */
export async function safeDownloadToBuffer(rawUrl, options = {}) {
  const chunks = [];
  const result = await downloadToConsumer(rawUrl, options, (chunk) => { chunks.push(Buffer.from(chunk)); });
  return { buf: Buffer.concat(chunks, result.bytes), bytes: result.bytes, contentType: result.contentType };
}

/** 安全下载到私有文件（流式写盘，失败/超限自动删除半成品），返回 {bytes,contentType}。 */
export async function safeDownloadToFile(rawUrl, destPath, options = {}) {
  let handle = null;
  try {
    handle = await fsp.open(destPath, 'w', 0o600);
    const result = await downloadToConsumer(rawUrl, options, async (chunk) => {
      await handle.write(chunk);
    });
    await handle.close();
    handle = null;
    return result;
  } catch (e) {
    try { await handle?.close(); } catch {}
    try { await fsp.rm(destPath, { force: true }); } catch {}
    throw e;
  }
}

/** 词法路径包含判断（root 本身不算在内部）；调用方负责 realpath。 */
export function isPathWithinRoot(rootPath, targetPath) {
  let root = path.resolve(String(rootPath ?? ''));
  let target = path.resolve(String(targetPath ?? ''));
  if (process.platform === 'win32') {
    root = root.toLowerCase();
    target = target.toLowerCase();
  }
  const rel = path.relative(root, target);
  if (!rel) return false;
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * 校验并解析允许读取的本机文件：realpath 必须落在 realpath(allowedRoots[i]) 目录内，且目标必须是普通文件。
 * 错误不含原始路径。
 */
export async function resolveAllowedLocalFile(rawPath, allowedRoots) {
  const roots = Array.isArray(allowedRoots) ? allowedRoots : [];
  if (!roots.length) throw new Error('不允许读取本机文件（未配置允许目录）');
  let candidate = String(rawPath ?? '').trim();
  if (!candidate) throw new Error('本机文件路径无效');
  if (/^file:/i.test(candidate)) {
    let u;
    try { u = new URL(candidate); } catch { throw new Error('本机文件路径无效'); }
    if (u.hostname && u.hostname !== 'localhost') throw new Error('本机文件路径无效');
    try { candidate = fileURLToPath(u); } catch { throw new Error('本机文件路径无效'); }
  } else if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(candidate) && !/^[A-Za-z]:[\\/]/.test(candidate)) {
    throw new Error('不支持的本机文件协议');
  }
  if (!path.isAbsolute(candidate)) throw new Error('本机文件路径无效');
  let realTarget;
  try {
    realTarget = await fsp.realpath(candidate);
  } catch {
    throw new Error('本机文件不存在或无法访问');
  }

  let allowed = false;
  for (const rawRoot of roots) {
    if (typeof rawRoot !== 'string' || !rawRoot.trim()) continue;
    let realRoot;
    try {
      realRoot = await fsp.realpath(rawRoot.trim());
      const st = await fsp.stat(realRoot);
      if (!st.isDirectory()) continue;
    } catch {
      continue;
    }
    if (isPathWithinRoot(realRoot, realTarget)) { allowed = true; break; }
  }
  if (!allowed) throw new Error('本机文件路径不在允许目录内');
  let targetStat;
  try { targetStat = await fsp.stat(realTarget); } catch { throw new Error('本机文件不存在或无法访问'); }
  if (!targetStat.isFile()) throw new Error('本机文件类型不受支持');
  return realTarget;
}

function decodePreviewText(buf) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    throw new Error('不是有效的 UTF-8 文本');
  }
  if (text.includes('\u0000')) throw new Error('包含 NUL 字节，已拒绝预览');
  let replacementCount = 0;
  let totalChars = 0;
  for (const ch of text) {
    totalChars += 1;
    if (ch === '\uFFFD') replacementCount += 1;
  }
  if (replacementCount >= 5 || (totalChars > 0 && replacementCount / totalChars > 0.02)) {
    throw new Error('包含大量替换字符，已拒绝预览');
  }
  return text;
}

function decodeAudioBase64(value, maxBytes) {
  let s = String(value ?? '').trim();
  if (!s) throw new Error('转码音频为空');
  if (s.startsWith('base64://')) s = s.slice('base64://'.length).trim();
  if (s.startsWith('data:')) {
    const comma = s.indexOf(',');
    if (comma <= 0 || !/;base64/i.test(s.slice(0, comma))) throw new Error('转码音频数据格式无效');
    s = s.slice(comma + 1);
  }
  s = s.replace(/\s+/g, '');
  if (!s) throw new Error('转码音频为空');
  if (s.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(s)) throw new Error('转码音频 Base64 无效');
  const padding = s.endsWith('==') ? 2 : (s.endsWith('=') ? 1 : 0);
  const estimated = (s.length / 4) * 3 - padding;
  if (estimated > maxBytes) throw new Error(`语音音频超过大小上限（${maxBytes} 字节）`);
  const buf = Buffer.from(s, 'base64');
  if (!buf.length) throw new Error('转码音频为空');
  if (buf.length > maxBytes) throw new Error(`语音音频超过大小上限（${maxBytes} 字节）`);
  return buf;
}

function faceLabelFromEntity(entity) {
  if (!isPlainObject(entity)) return '';
  let label = cleanText(entity.q_des ?? entity.qDes ?? entity.name ?? '', 40);
  if (label) return label;
  const aliases = entity.emoji_name_alias ?? entity.emojiNameAlias;
  if (Array.isArray(aliases)) {
    for (const alias of aliases) {
      label = cleanText(alias, 40);
      if (label) return label;
    }
  } else if (typeof aliases === 'string') {
    return cleanText(aliases, 40);
  }
  return '';
}

function pickToolPath(configured, envNames, wellKnown, env) {
  const direct = String(configured ?? '').trim();
  if (direct) return direct;
  for (const name of envNames) {
    const v = String(env?.[name] ?? '').trim();
    if (v) return v;
  }
  try {
    if (fs.existsSync(wellKnown)) return wellKnown;
  } catch {}
  return '';
}

/**
 * 创建入站媒体工具包。
 * @param {object} opts
 * @param {object} [opts.cfg] 归一化后的 QQ 配置（读取 cfg.media.* 与 cfg.botUin；不使用任何令牌）
 * @param {string} [opts.dataDir] whale-core 数据根目录（用于默认查找 <dataDir>/tools/bin/ffmpeg|ffprobe）
 * @param {{call:Function}} [opts.gateway]
 * @param {object|Function|null} [opts.logger]
 * @param {Function} [opts.now]
 * @param {Function|null} [opts.spawnImpl] 覆盖 child_process.spawn（测试/自定义运行时）
 * @param {Function|null} [opts.fetchImpl] 覆盖全局 fetch
 * @param {object} [opts.env] 环境变量（默认 process.env）
 * @param {Function|null} [opts.validateUrlImpl] 覆盖 validateFetchUrl（离线测试可注入不解析 DNS 的校验）
 * @param {Function|null} [opts.asrRunner] 覆盖 FunASR 执行：收到 {wavPath,inputPath,tmpDir,modelDir,pythonPath,scriptPath,timeoutMs}，返回文本或 {text}
 */
export function createInboundMediaToolkit({
  cfg = {},
  dataDir = '',
  gateway = null,
  logger = null,
  now = Date.now,
  spawnImpl = null,
  fetchImpl = null,
  env = process.env,
  validateUrlImpl = null,
  asrRunner = null,
} = {}) {
  const media = isPlainObject(cfg?.media) ? cfg.media : {};
  const envObj = isPlainObject(env) ? env : {};
  const procEnv = { ...process.env, ...envObj };
  const limits = Object.freeze({
    maxBytes: positiveInt(media.maxBytes, DEFAULT_MAX_BYTES),
    maxAudioBytes: positiveInt(media.maxAudioBytes, DEFAULT_MAX_AUDIO_BYTES),
    maxVideoBytes: positiveInt(media.maxVideoBytes, DEFAULT_MAX_VIDEO_BYTES),
    maxFilePreviewBytes: positiveInt(media.maxFilePreviewBytes, DEFAULT_MAX_FILE_PREVIEW_BYTES),
    maxFilePreviewChars: positiveInt(media.maxFilePreviewChars, DEFAULT_MAX_FILE_PREVIEW_CHARS, { max: 200000 }),
    videoFrames: media.videoFrames !== false,
    maxVideoFrames: positiveInt(media.maxVideoFrames, DEFAULT_MAX_VIDEO_FRAMES, { max: 50 }),
    maxVideoSeconds: positiveNumber(media.maxVideoSeconds, DEFAULT_MAX_VIDEO_SECONDS),
    transcribeVoice: media.transcribeVoice !== false,
    transcribeVideo: media.transcribeVideo !== false,
    downloadTimeoutMs: positiveInt(media.downloadTimeoutMs, DEFAULT_DOWNLOAD_TIMEOUT_MS, { max: 600000 }),
    asrTimeoutMs: positiveInt(media.asrTimeoutMs, DEFAULT_ASR_TIMEOUT_MS, { max: 600000 }),
    ffmpegTimeoutMs: positiveInt(media.ffmpegTimeoutMs, DEFAULT_FFMPEG_TIMEOUT_MS, { max: 600000 }),
    allowedLocalRoots: Array.isArray(media.allowedLocalRoots)
      ? media.allowedLocalRoots.filter((r) => typeof r === 'string' && r.trim()).map((r) => r.trim())
      : [],
  });

  const coreToolsDir = resolveCoreToolsDir(dataDir, envObj);
  const ffmpegPath = pickToolPath(media.ffmpegPath, ['WHALE_FFMPEG_PATH', 'FFMPEG_PATH'], path.join(coreToolsDir, coreToolName('ffmpeg')), envObj) || 'ffmpeg';
  const ffprobePath = pickToolPath(media.ffprobePath, ['WHALE_FFPROBE_PATH', 'FFPROBE_PATH'], path.join(coreToolsDir, coreToolName('ffprobe')), envObj) || 'ffprobe';
  const spawnToUse = typeof spawnImpl === 'function' ? spawnImpl : nodeSpawn;
  const run = (cmd, args, opts = {}) => runProcess(cmd, args, {
    ...opts,
    spawnImpl: spawnToUse,
    env: opts.env || procEnv,
  });
  const downloadOptions = { fetchImpl, validateUrlImpl };
  const logDebug = (msg) => {
    try {
      const clean = sanitizeError(msg);
      if (typeof logger === 'function') logger(clean);
      else logger?.debug?.(clean);
    } catch {}
  };

  function getAsrInfo() {
    if (typeof asrRunner === 'function') {
      return { available: true, injected: true, pythonPath: '', modelDir: '', scriptPath: '' };
    }
    const dataRoot = path.resolve(String(dataDir || process.env.WHALE_CORE_HOME || DEFAULT_DATA_DIR));
    const fromDataRoot = (value) => {
      const s = String(value ?? '').trim();
      if (!s) return '';
      return path.isAbsolute(s) ? s : path.resolve(dataRoot, s);
    };
    const pythonPath = fromDataRoot(media.asrPython);
    const modelDir = fromDataRoot(media.asrModelDir);
    if (!pythonPath || !modelDir) return { available: false, reason: '未配置 asrPython 或 asrModelDir' };
    try {
      if (!fs.statSync(pythonPath).isFile()) return { available: false, reason: 'asrPython 不存在' };
    } catch {
      return { available: false, reason: 'asrPython 不存在' };
    }
    try {
      fs.statSync(modelDir);
    } catch {
      return { available: false, reason: 'asrModelDir 不存在' };
    }
    const scriptRaw = String(media.asrScript ?? '').trim();
    const scriptPath = scriptRaw ? fromDataRoot(scriptRaw) : DEFAULT_ASR_SCRIPT_PATH;
    try {
      if (!fs.statSync(scriptPath).isFile()) return { available: false, reason: 'ASR 脚本不存在' };
    } catch {
      return { available: false, reason: 'ASR 脚本不存在' };
    }
    return { available: true, injected: false, pythonPath, modelDir, scriptPath };
  }

  async function convertToWav(inputPath, wavPath) {
    const args = [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-i', inputPath, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wavPath,
    ];
    await run(ffmpegPath, args, { timeoutMs: limits.ffmpegTimeoutMs, maxOutputBytes: 64 * 1024 });
  }

  async function runAsrFromWav({ wavPath, inputPath, tmpDir, asrInfo }) {
    if (asrInfo.injected) {
      const out = await asrRunner({
        wavPath,
        inputPath,
        tmpDir,
        modelDir: asrInfo.modelDir,
        pythonPath: asrInfo.pythonPath,
        scriptPath: asrInfo.scriptPath,
        timeoutMs: limits.asrTimeoutMs,
        runProcess: run,
      });
      const text = cleanTranscript(typeof out === 'string' ? out : out?.text);
      if (!text) throw new Error('ASR 结果为空');
      return text;
    }
    const res = await run(
      asrInfo.pythonPath,
      [asrInfo.scriptPath, '--model', asrInfo.modelDir, '--audio', wavPath],
      { timeoutMs: limits.asrTimeoutMs, maxOutputBytes: 128 * 1024 },
    );
    const lines = String(res.stdout || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    let parsed = null;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (!lines[i].startsWith('{')) continue;
      try { parsed = JSON.parse(lines[i]); break; } catch {}
    }
    if (!parsed) throw new Error('ASR 未返回有效 JSON');
    if (parsed.ok !== true) throw new Error(sanitizeError(parsed.error || 'ASR 执行失败'));
    const text = cleanTranscript(parsed.text);
    if (!text) throw new Error('ASR 结果为空');
    return text;
  }

  async function describeFace(att) {
    const rawId = isPlainObject(att) ? (att.id ?? att.face_id ?? att.faceId) : att;
    const faceId = String(rawId ?? '').trim();
    const builtin = faceNameById(faceId);
    if (builtin) {
      return { ok: true, faceId, label: builtin, display: `[${builtin}]`, source: 'catalog' };
    }
    if (!/^\d+$/.test(faceId)) {
      return {
        ok: false,
        faceId: '',
        label: '',
        display: '[QQ小表情]',
        source: 'invalid',
        error: '无效的 QQ 小表情编号',
      };
    }
    try {
      const entity = await callGateway(gateway, 'fetch_face_entity', {
        face_id: Number(faceId),
        refresh: false,
      });
      const label = faceLabelFromEntity(entity);
      if (label) {
        return { ok: true, faceId, label, display: `[${label}]`, source: 'gateway' };
      }
      logDebug(`QQ 小表情 ${faceId} 查询无描述，使用兜底`);
    } catch (e) {
      logDebug(`QQ 小表情 ${faceId} 查询失败：${sanitizeError(e)}`);
    }
    const label = `QQ小表情 #${faceId}`;
    return { ok: true, faceId, label, display: `[${label}]`, source: 'fallback' };
  }

  async function readVoice({ messageId, att, transcribe = true } = {}) {
    const errors = [];
    const mid = numericMessageId(messageId);
    let metadata = {};
    if (messageId !== undefined && messageId !== null) metadata.messageId = String(messageId);
    if (transcribe === false || !limits.transcribeVoice) {
      return { ok: true, transcript: '', transcriptSource: '', metadata, errors: [], note: '语音转写未开启' };
    }
    const failVoice = () => ({
      ok: false,
      transcript: '',
      transcriptSource: '',
      metadata,
      errors,
    });

    // 1) 优先 QQ 原生语音转写。
    if (mid === null) {
      addError(errors, 'message_id 无效，跳过 QQ 原生语音转写');
    } else {
      try {
        const native = await callGateway(gateway, 'fetch_ptt_text', { message_id: mid });
        const text = cleanTranscript(native?.text);
        if (text) {
          metadata.transcriptSource = 'qq_native';
          return { ok: true, transcript: text, transcriptSource: 'qq_native', metadata, errors: [] };
        }
        addError(errors, 'QQ 原生语音转写为空');
      } catch (e) {
        addError(errors, `QQ 原生语音转写失败：${sanitizeError(e)}`);
      }
    }

    // 2) get_record 转码为 mp3 base64（优先 file，失败再试 file_id）。
    const attempts = [];
    if (isPlainObject(att)) {
      const fileVal = String(att.file ?? '').trim();
      const fileIdVal = String(att.file_id ?? att.fileId ?? '').trim();
      if (fileVal) attempts.push({ field: 'file', value: fileVal });
      if (fileIdVal) attempts.push({ field: 'file_id', value: fileIdVal });
    }
    if (!attempts.length) {
      addError(errors, '语音附件缺少 file/file_id');
      return failVoice();
    }

    let audioBuf = null;
    for (const attempt of attempts) {
      try {
        const record = await callGateway(gateway, 'get_record', {
          [attempt.field]: attempt.value,
          out_format: 'mp3',
        });
        const fmt = String(record?.out_format ?? record?.outFormat ?? 'mp3').toLowerCase();
        if (fmt !== 'mp3') throw new Error('转码音频格式不符');
        audioBuf = decodeAudioBase64(record?.base64, limits.maxAudioBytes);
        metadata.audioBytes = audioBuf.length;
        metadata.format = 'mp3';
        break;
      } catch (e) {
        addError(errors, `读取语音转码失败（${attempt.field}）：${sanitizeError(e)}`);
      }
    }
    if (!audioBuf) return failVoice();

    // 3) ffmpeg -> 16k 单声道 PCM WAV -> FunASR / 注入的 asrRunner。
    const asrInfo = getAsrInfo();
    metadata.asrAvailable = asrInfo.available;
    if (!asrInfo.available) {
      addError(errors, `ASR 不可用：${asrInfo.reason}`);
      return failVoice();
    }

    let tmpDir = '';
    try {
      tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'whale-qq-voice-'));
      try { await fsp.chmod(tmpDir, 0o700); } catch {}
      const audioPath = path.join(tmpDir, 'audio.mp3');
      const wavPath = path.join(tmpDir, 'audio-16k.wav');
      await fsp.writeFile(audioPath, audioBuf, { mode: 0o600 });
      try {
        await convertToWav(audioPath, wavPath);
      } catch (e) {
        addError(errors, `语音转码为 16k WAV 失败：${sanitizeError(e)}`);
        return failVoice();
      }
      let text;
      try {
        text = await runAsrFromWav({ wavPath, inputPath: audioPath, tmpDir, asrInfo });
      } catch (e) {
        addError(errors, `FunASR 转写失败：${sanitizeError(e)}`);
        return failVoice();
      }
      metadata.transcriptSource = 'funasr';
      return { ok: true, transcript: text, transcriptSource: 'funasr', metadata, errors: [] };
    } catch (e) {
      addError(errors, `语音临时文件处理失败：${sanitizeError(e)}`);
      return failVoice();
    } finally {
      if (tmpDir) {
        try { await fsp.rm(tmpDir, { recursive: true, force: true }); } catch {}
      }
    }
  }

  async function probeVideo(videoPath) {
    const res = await run(
      ffprobePath,
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', videoPath],
      { timeoutMs: limits.ffmpegTimeoutMs, maxOutputBytes: 512 * 1024 },
    );
    let parsed;
    try {
      parsed = JSON.parse(String(res.stdout || ''));
    } catch {
      throw new Error('ffprobe 输出无法解析');
    }
    const streams = Array.isArray(parsed?.streams) ? parsed.streams : [];
    const videoStreams = streams.filter((s) => isPlainObject(s) && s.codec_type === 'video');
    const v = videoStreams.find((s) => !s?.disposition?.attached_pic) || videoStreams[0];
    if (!v) throw new Error('视频中没有视频流');
    const audio = streams.find((s) => isPlainObject(s) && s.codec_type === 'audio');
    const rawDuration = Number(v.duration ?? parsed?.format?.duration ?? 0);
    const duration = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : 0;
    const width = Number.isFinite(Number(v.width)) ? Number(v.width) : 0;
    const height = Number.isFinite(Number(v.height)) ? Number(v.height) : 0;
    return {
      duration,
      width,
      height,
      videoCodec: String(v.codec_name || ''),
      audioCodec: audio ? String(audio.codec_name || '') : '',
      hasAudio: Boolean(audio),
    };
  }

  async function readVideo({ messageId, att, scene, includeFrames = true, transcribe = true } = {}) {
    const errors = [];
    const mid = numericMessageId(messageId);
    let mediaAtt = isPlainObject(att) ? { ...att } : {};
    let metadata = buildVideoMetadata(mediaAtt);
    const wantFrames = includeFrames !== false && limits.videoFrames;
    const wantTranscribe = transcribe !== false && limits.transcribeVideo;
    const baseFailure = (note) => ({
      ok: false,
      frames: [],
      metadata,
      transcript: '',
      transcriptSource: '',
      errors,
      ...(note ? { note } : {}),
    });

    if (!wantFrames && !wantTranscribe) {
      return {
        ok: true,
        frames: [],
        metadata,
        transcript: '',
        transcriptSource: '',
        errors: [],
        note: '视频抽帧与转写均未开启，仅返回附件元数据',
      };
    }

    // 优先 get_msg 刷新视频段（兼容直接 data 与 envelope）；无视频段或失败时回退传入 att。
    if (mid !== null) {
      try {
        const msg = await callGateway(gateway, 'get_msg', { message_id: mid });
        const fresh = findSegmentData(msg, 'video');
        if (isPlainObject(fresh)) mediaAtt = mergeMediaAtt(mediaAtt, fresh);
      } catch (e) {
        addError(errors, `刷新视频消息失败：${sanitizeError(e)}`);
      }
    } else if (!String(att?.url ?? att?.file ?? '').trim()) {
      addError(errors, 'message_id 无效，无法刷新视频消息');
    }
    metadata = { ...buildVideoMetadata(mediaAtt), ...(metadata.name ? { name: metadata.name } : {}) };

    const rawSource = String(mediaAtt.url ?? '').trim() || String(mediaAtt.file ?? '').trim();
    if (!rawSource) {
      addError(errors, '缺少视频地址或文件');
      return baseFailure('未能读取视频内容');
    }

    let tmpDir = '';
    let videoPath = '';
    try {
      if (/^https?:\/\//i.test(rawSource)) {
        tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'whale-qq-video-'));
        try { await fsp.chmod(tmpDir, 0o700); } catch {}
        videoPath = path.join(tmpDir, 'source.media');
        try {
          const dl = await safeDownloadToFile(rawSource, videoPath, {
            ...downloadOptions,
            maxBytes: limits.maxVideoBytes,
            timeoutMs: limits.downloadTimeoutMs,
          });
          metadata.bytes = dl.bytes;
          metadata.size = dl.bytes;
        } catch (e) {
          addError(errors, `视频下载失败：${sanitizeError(e)}`);
          return baseFailure('视频下载失败或超过大小上限，仅返回元数据');
        }
      } else {
        try {
          videoPath = await resolveAllowedLocalFile(rawSource, limits.allowedLocalRoots);
        } catch (e) {
          addError(errors, `本机视频读取被拒绝：${sanitizeError(e)}`);
          metadata = { ...metadata, accessible: false };
          return baseFailure('本机视频路径不在允许目录内，拒绝读取');
        }
        let st;
        try { st = await fsp.stat(videoPath); } catch {
          addError(errors, '本机视频文件无法访问');
          return baseFailure('本机视频文件无法访问');
        }
        if (st.size > limits.maxVideoBytes) {
          addError(errors, `视频超过大小上限（${limits.maxVideoBytes} 字节）`);
          return baseFailure('视频超过大小上限，仅返回元数据');
        }
        metadata.bytes = st.size;
        metadata.size = st.size;
      }

      let probe;
      try {
        probe = await probeVideo(videoPath);
      } catch (e) {
        addError(errors, `ffprobe 读取视频信息失败：${sanitizeError(e)}`);
        return baseFailure('无法读取视频元数据');
      }
      metadata = {
        ...metadata,
        duration: probe.duration,
        width: probe.width,
        height: probe.height,
        videoCodec: probe.videoCodec,
        audioCodec: probe.audioCodec,
        hasAudio: probe.hasAudio,
      };

      if (probe.duration > limits.maxVideoSeconds) {
        addError(errors, `视频时长 ${probe.duration.toFixed(1)} 秒超过抽帧上限 ${limits.maxVideoSeconds} 秒，已跳过抽帧`);
        return {
          ok: true,
          frames: [],
          metadata,
          transcript: '',
          transcriptSource: '',
          errors,
          note: '视频超过时长上限，仅返回元数据',
        };
      }

      const frames = [];
      if (!wantFrames || limits.maxVideoFrames <= 0) {
        // 抽帧被配置或本次请求关闭：只跳过抽帧，不影响元数据与可选音轨转写。
      } else if (probe.duration > 0) {
        const count = Math.max(1, limits.maxVideoFrames);
        for (let i = 0; i < count; i += 1) {
          const at = probe.duration * ((i + 0.5) / count);
          const framePath = path.join(tmpDir, `frame-${i + 1}.jpg`);
          const args = [
            '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
            '-ss', at.toFixed(3), '-i', videoPath,
            '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', framePath,
          ];
          try {
            await run(ffmpegPath, args, { timeoutMs: limits.ffmpegTimeoutMs, maxOutputBytes: 64 * 1024 });
            const st = await fsp.stat(framePath);
            if (st.size > limits.maxBytes) throw new Error(`视频帧超过大小上限（${limits.maxBytes} 字节）`);
            const buf = await fsp.readFile(framePath);
            if (buf.length < 3 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) {
              throw new Error('抽帧结果不是有效 JPEG');
            }
            frames.push({
              mimeType: 'image/jpeg',
              data: buf.toString('base64'),
              bytes: buf.length,
              label: `视频帧 ${i + 1}`,
            });
          } catch (e) {
            addError(errors, `提取视频帧 ${i + 1} 失败：${sanitizeError(e)}`);
          }
        }
      } else {
        addError(errors, '无法获取视频时长，跳过抽帧');
      }

      let transcript = '';
      let transcriptSource = '';
      if (wantTranscribe && probe.hasAudio) {
        const asrInfo = getAsrInfo();
        if (asrInfo.available) {
          try {
            const wavPath = path.join(tmpDir, 'video-audio-16k.wav');
            await convertToWav(videoPath, wavPath);
            transcript = await runAsrFromWav({ wavPath, inputPath: videoPath, tmpDir, asrInfo });
            transcriptSource = 'funasr';
          } catch (e) {
            addError(errors, `视频语音转写失败：${sanitizeError(e)}`);
          }
        }
      }

      const ok = frames.length > 0 || Boolean(transcript) || errors.length === 0;
      return {
        ok,
        frames,
        metadata,
        transcript,
        transcriptSource,
        errors,
        ...(frames.length === 0 && errors.length ? { note: '未能抽取视频帧，仅返回媒体元数据' } : {}),
      };
    } catch (e) {
      addError(errors, `读取视频失败：${sanitizeError(e)}`);
      return baseFailure('读取视频失败，仅返回媒体元数据');
    } finally {
      if (tmpDir) {
        try { await fsp.rm(tmpDir, { recursive: true, force: true }); } catch {}
      }
    }
  }

  async function readFile({ messageId, att, scene } = {}) {
    const errors = [];
    let mediaAtt = isPlainObject(att) ? { ...att } : {};
    let metadata = buildFileMetadata(mediaAtt, scene);
    const sceneKind = scene?.kind;
    const sceneId = String(scene?.id ?? '').trim();
    if (!isPlainObject(att)) {
      addError(errors, '缺少文件附件信息');
      return { ok: false, metadata, filePreview: null, errors, note: '未能读取文件' };
    }
    if ((sceneKind !== 'group' && sceneKind !== 'private') || !sceneId) {
      addError(errors, '无效的会话场景');
      return { ok: false, metadata, filePreview: null, errors, note: '未能读取文件' };
    }
    metadata = buildFileMetadata(mediaAtt, scene);
    if (!isTextFileName(metadata.name, mediaAtt.mime_type ?? mediaAtt.mimeType)) {
      return {
        ok: true,
        metadata,
        filePreview: null,
        errors: [],
        note: '非文本类型文件，仅返回元数据，不下载预览',
      };
    }
    const initialSize = parseSize(mediaAtt.size ?? mediaAtt.file_size ?? mediaAtt.fileSize);
    if (initialSize !== null && initialSize > limits.maxFilePreviewBytes) {
      return {
        ok: true,
        metadata,
        filePreview: null,
        errors: [],
        note: `文件大小超过预览上限（${limits.maxFilePreviewBytes} 字节），未下载`,
      };
    }

    // 缺 file_id 时尝试 get_msg 刷新文件段。
    if (!String(mediaAtt.file_id ?? mediaAtt.fileId ?? '').trim()) {
      const mid = numericMessageId(messageId);
      if (mid !== null) {
        try {
          const msg = await callGateway(gateway, 'get_msg', { message_id: mid });
          const fresh = findFileSegment(msg, mediaAtt);
          if (isPlainObject(fresh)) {
            mediaAtt = mergeMediaAtt(mediaAtt, fresh);
            metadata = buildFileMetadata(mediaAtt, scene);
          } else {
            addError(errors, '刷新消息未找到文件段');
          }
        } catch (e) {
          addError(errors, `刷新文件消息失败：${sanitizeError(e)}`);
        }
      } else {
        addError(errors, 'message_id 无效，无法刷新文件信息');
      }
    }
    metadata = buildFileMetadata(mediaAtt, scene);
    if (!isTextFileName(metadata.name, mediaAtt.mime_type ?? mediaAtt.mimeType)) {
      return { ok: true, metadata, filePreview: null, errors, note: '非文本类型文件，仅返回元数据，不下载预览' };
    }
    const knownSize = parseSize(mediaAtt.size ?? mediaAtt.file_size ?? mediaAtt.fileSize);
    if (knownSize !== null && knownSize > limits.maxFilePreviewBytes) {
      return {
        ok: true,
        metadata,
        filePreview: null,
        errors: [],
        note: `文件大小超过预览上限（${limits.maxFilePreviewBytes} 字节），未下载`,
      };
    }

    // 现取文件 URL：群聊/私聊分别调用对应 SnowLuma 动作。
    const fileId = String(mediaAtt.file_id ?? mediaAtt.fileId ?? '').trim();
    let freshUrl = '';
    if (fileId) {
      try {
        let action;
        let params;
        if (sceneKind === 'group') {
          action = 'get_group_file_url';
          params = { group_id: apiId(sceneId), file_id: fileId };
          const busid = mediaAtt.busid ?? mediaAtt.bus_id;
          if (busid !== undefined && busid !== null && String(busid).trim() !== '') params.busid = apiId(busid);
        } else {
          action = 'get_private_file_url';
          params = {
            user_id: apiId(sceneId),
            file_id: fileId,
            file_hash: String(mediaAtt.file_hash ?? ''),
          };
        }
        try {
          const res = await callGateway(gateway, action, params);
          const url = typeof res === 'string' ? res : res?.url;
          if (typeof url === 'string' && url.trim()) freshUrl = url.trim();
          else addError(errors, '网关未返回文件下载地址');
        } catch (e) {
          addError(errors, `获取文件下载地址失败：${sanitizeError(e)}`);
        }
      } catch (e) {
        addError(errors, `获取文件下载地址失败：${sanitizeError(e)}`);
      }
    } else {
      addError(errors, '缺少 file_id，无法获取文件下载地址');
    }

    // 安全：只用网关动作现取的下载地址；不再回退入站附件的原始 URL（可能是伪造/可重绑定的地址）。
    const downloadUrl = freshUrl;
    if (!downloadUrl) {
      return { ok: true, metadata, filePreview: null, errors, note: '未能从网关获取文件下载地址，仅返回元数据' };
    }

    let downloaded;
    try {
      downloaded = await safeDownloadToBuffer(downloadUrl, {
        ...downloadOptions,
        maxBytes: limits.maxFilePreviewBytes,
        timeoutMs: limits.downloadTimeoutMs,
      });
    } catch (e) {
      addError(errors, `文件下载失败：${sanitizeError(e)}`);
      return { ok: true, metadata, filePreview: null, errors, note: '文件下载失败或超过预览上限，仅返回元数据' };
    }

    let text;
    try {
      text = decodePreviewText(downloaded.buf);
    } catch (e) {
      addError(errors, `文件预览解码失败：${sanitizeError(e)}`);
      return { ok: true, metadata, filePreview: null, errors, note: '文件内容不是有效的 UTF-8 文本，未生成预览' };
    }
    const maxChars = limits.maxFilePreviewChars;
    const allChars = Array.from(text);
    const truncated = allChars.length > maxChars;
    const previewText = truncated ? allChars.slice(0, maxChars).join('') : text;
    const filePreview = {
      text: previewText,
      truncated,
      bytes: downloaded.bytes,
      chars: Array.from(previewText).length,
      totalChars: allChars.length,
      encoding: 'utf-8',
    };
    return {
      ok: true,
      metadata: { ...metadata, size: metadata.size ?? downloaded.bytes },
      filePreview,
      errors,
    };
  }

  /**
   * 动画 GIF 多帧抽取：ffprobe 统计帧数，帧数 >1 时用 ffmpeg 以原始帧序号等间隔抽最多 maxFrames 帧（JPEG）。
   * GIF 字节较小（默认 ≤8MiB），在私有临时目录处理后清理；静态 GIF / 非法 GIF / 工具缺失都走优雅降级，不抛异常。
   * @param {Buffer|Uint8Array} input GIF 原始字节
   * @param {{maxFrames?:number, maxBytes?:number}} [options]
   * @returns {Promise<{ok:boolean, animated:boolean, frames:Array<{mimeType:string,data:string,bytes:number,label:string,sourceFrame:number}>, metadata:object, errors:string[], note?:string}>}
   */
  async function extractGifFrames(input, options = {}) {
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
    const maxFramesReq = Number(options.maxFrames ?? limits.maxGifFrames ?? DEFAULT_MAX_VIDEO_FRAMES);
    const maxFrames = Number.isFinite(maxFramesReq) ? Math.max(0, Math.min(12, Math.floor(maxFramesReq))) : DEFAULT_MAX_VIDEO_FRAMES;
    const maxBytes = positiveInt(options.maxBytes, limits.maxBytes);
    if (!buf.length) return { ok: false, animated: false, frames: [], metadata: {}, errors: ['GIF 数据为空'] };
    if (buf.length > limits.maxBytes) return { ok: false, animated: false, frames: [], metadata: { bytes: buf.length }, errors: [`GIF 超过大小上限（${limits.maxBytes} 字节）`] };
    let tmpDir = '';
    try {
      tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'whale-qq-gif-'));
      try { await fsp.chmod(tmpDir, 0o700); } catch {}
      const src = path.join(tmpDir, 'source.gif');
      await fsp.writeFile(src, buf, { mode: 0o600 });
      let parsed;
      try {
        const pr = await run(ffprobePath, [
          '-v', 'error', '-select_streams', 'v:0', '-count_frames',
          '-show_entries', 'stream=nb_read_frames,nb_frames,width,height,duration:format=duration',
          '-of', 'json', src,
        ], { timeoutMs: limits.ffmpegTimeoutMs, maxOutputBytes: 512 * 1024 });
        parsed = JSON.parse(String(pr.stdout || '{}'));
      } catch (e) {
        return { ok: false, animated: false, frames: [], metadata: {}, errors: [`读取 GIF 帧信息失败：${sanitizeError(e)}`] };
      }
      const stream = Array.isArray(parsed?.streams) ? parsed.streams[0] || {} : {};
      const frameCount = Math.max(0, parseInt(stream.nb_read_frames ?? stream.nb_frames ?? '0', 10) || 0);
      const width = Number(stream.width) || 0;
      const height = Number(stream.height) || 0;
      const rawDur = Number(stream.duration ?? parsed?.format?.duration);
      const durationMs = Number.isFinite(rawDur) && rawDur > 0 ? Math.round(rawDur * 1000) : 0;
      const probe = { frameCount, width, height, durationMs, bytes: buf.length };
      if (frameCount <= 0) {
        return { ok: false, animated: false, frames: [], metadata: { ...probe, animated: false }, errors: ['无法读取 GIF 帧数或 GIF 文件无效'] };
      }
      if (frameCount === 1) {
        return { ok: true, animated: false, frames: [], metadata: { ...probe, animated: false }, errors: [] };
      }
      if (maxFrames <= 0) {
        return { ok: true, animated: true, frames: [], metadata: { ...probe, animated: true, shownFrames: 0 }, errors: [], note: 'GIF 多帧抽取未开启' };
      }
      const n = Math.min(maxFrames, frameCount);
      const indices = [];
      for (let i = 0; i < n; i += 1) {
        const idx = Math.max(0, Math.min(frameCount - 1, Math.floor(((i + 0.5) * frameCount) / n)));
        if (!indices.includes(idx)) indices.push(idx);
      }
      const errors = [];
      const selectExpr = indices.map((idx) => `eq(n\\,${idx})`).join('+');
      const outPattern = path.join(tmpDir, 'frames-%03d.jpg');
      try {
        await run(ffmpegPath, [
          '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', src,
          '-vf', `select=${selectExpr},scale=480:-2`, '-fps_mode', 'vfr', '-q:v', '4', outPattern,
        ], { timeoutMs: limits.ffmpegTimeoutMs, maxOutputBytes: 64 * 1024 });
      } catch (e) {
        errors.push(`GIF 抽帧失败：${sanitizeError(e)}`);
        return { ok: false, animated: true, frames: [], metadata: { ...probe, animated: true, shownFrames: 0 }, errors };
      }
      let names = [];
      try { names = (await fsp.readdir(tmpDir)).filter((f) => /^frames-\d+\.jpg$/.test(f)).sort(); } catch {}
      const frames = [];
      for (const name of names) {
        if (frames.length >= indices.length) break;
        try {
          const fb = await fsp.readFile(path.join(tmpDir, name));
          if (fb.length < 3 || fb[0] !== 0xff || fb[1] !== 0xd8 || fb[2] !== 0xff) { errors.push(`${name} 不是有效 JPEG`); continue; }
          if (fb.length > maxBytes) { errors.push(`${name} 超过大小上限`); continue; }
          const k = frames.length;
          frames.push({
            mimeType: 'image/jpeg', data: fb.toString('base64'), bytes: fb.length,
            label: `GIF 帧 ${k + 1}/${indices.length}（原帧 ${indices[k] + 1}/${frameCount}）`,
            sourceFrame: indices[k] + 1,
          });
        } catch (e) { errors.push(sanitizeError(e)); }
      }
      if (!frames.length) errors.push('GIF 没有产出可用帧');
      return {
        ok: frames.length > 0, animated: true, frames,
        metadata: { ...probe, animated: true, shownFrames: frames.length }, errors,
      };
    } catch (e) {
      return { ok: false, animated: false, frames: [], metadata: {}, errors: [`GIF 多帧处理失败：${sanitizeError(e)}`] };
    } finally {
      if (tmpDir) { try { await fsp.rm(tmpDir, { recursive: true, force: true }); } catch {} }
    }
  }

  return {
    describeFace,
    readVoice,
    readVideo,
    readFile,
    extractGifFrames,
    limits,
    paths: { ffmpeg: ffmpegPath, ffprobe: ffprobePath },
    now,
  };
}

export { QQ_FACE_NAMES, faceNameById };
