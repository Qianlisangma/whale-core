// B站凭据文件：读取、归一化、脱敏状态、原子保存。
//
// `tools/lib/fish-guard.mjs` 的 cookie 拼法：
//   { "sessdata": "...", "bili_jct": "...", "buvid3": "...", "mid": "...", "name": "...", "savedAt": "ISO" }
//
// 规则：
//   · 只认 whale-core 自己的凭据文件（默认 <dataDir>/state/bili/credentials.json），
//   · 凭据值绝不写日志、绝不出现在工具返回值里；对外只给 `credentialStatus()`。
//   · 保存时原子写（临时文件 + rename），权限尽量收紧（目录 0700 / 文件 0600；Windows 上尽力而为）。
import fs from 'node:fs';
import path from 'node:path';

export const CREDENTIAL_FIELDS = Object.freeze(['sessdata', 'bili_jct', 'buvid3', 'mid', 'name', 'savedAt']);
export const WRITE_REQUIRED_FIELDS = Object.freeze(['sessdata', 'bili_jct', 'buvid3']);

function clean(value) {
  return String(value ?? '').trim();
}

function stripQuotes(value) {
  const s = clean(value);
  if (s.length >= 2 && ((s[0] === '"' && s[s.length - 1] === '"') || (s[0] === "'" && s[s.length - 1] === "'"))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

/**
 * 解析浏览器复制出来的 Cookie 串（`SESSDATA=...; bili_jct=...; buvid3=...`）。
 * 未知字段忽略；DedeUserID 可兜底 mid。
 */
export function parseCookieString(text) {
  const out = {};
  const src = String(text ?? '');
  for (const part of src.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const value = stripQuotes(part.slice(eq + 1));
    const k = key.toLowerCase();
    if (k === 'sessdata') out.sessdata = value;
    else if (k === 'bili_jct') out.bili_jct = value;
    else if (k === 'buvid3') out.buvid3 = value;
    else if (k === 'dedeuserid') out.mid = value;
    else if (k === 'dedeuserid__ckmd5') { /* 忽略 */ }
  }
  return out;
}

/**
 * 归一化凭据：接受对象（大小写/别名兼容）或 Cookie 字符串。
 * 只保留已知字段；空值视为缺失。
 */
export function normalizeCredentials(raw) {
  let src = raw;
  if (typeof src === 'string') src = parseCookieString(src);
  if (!src || typeof src !== 'object' || Array.isArray(src)) src = {};
  const pick = (...keys) => {
    for (const k of keys) {
      if (src[k] !== undefined && src[k] !== null && clean(src[k]) !== '') return stripQuotes(src[k]);
    }
    return '';
  };
  const cred = {
    sessdata: pick('sessdata', 'SESSDATA', 'SessData'),
    bili_jct: pick('bili_jct', 'biliJct', 'BILI_JCT', 'csrf', 'csrf_token'),
    buvid3: pick('buvid3', 'BUVID3'),
    mid: pick('mid', 'Mid', 'MID', 'dedeUserId', 'DedeUserID'),
    name: pick('name', 'uname', 'Name'),
    savedAt: pick('savedAt', 'saved_at'),
  };
  if (cred.mid && !/^\d+$/.test(cred.mid)) cred.mid = '';
  return cred;
}

/** 拼 Cookie 头（仅带非空字段）。 */
export function buildCookieHeader(credRaw) {
  const cred = normalizeCredentials(credRaw);
  const parts = [];
  if (cred.sessdata) parts.push(`SESSDATA=${cred.sessdata}`);
  if (cred.bili_jct) parts.push(`bili_jct=${cred.bili_jct}`);
  if (cred.buvid3) parts.push(`buvid3=${cred.buvid3}`);
  return parts.join('; ');
}

/** 脱敏占位（只用于日志/报错里指示「带了 cookie」）。 */
export function redactedCookieHeader(credRaw) {
  const cred = normalizeCredentials(credRaw);
  const parts = [];
  if (cred.sessdata) parts.push('SESSDATA=***');
  if (cred.bili_jct) parts.push('bili_jct=***');
  if (cred.buvid3) parts.push('buvid3=***');
  return parts.join('; ');
}

/**
 * 对外可见的凭据状态（绝不含明文）。`configured` 指文件里至少有一个字段。
 */
export function credentialStatus(credRaw) {
  const cred = normalizeCredentials(credRaw);
  const missing = WRITE_REQUIRED_FIELDS.filter((k) => !cred[k]);
  const present = CREDENTIAL_FIELDS.some((k) => k !== 'savedAt' && Boolean(cred[k]));
  return {
    configured: present,
    hasSession: Boolean(cred.sessdata),
    hasCsrf: Boolean(cred.bili_jct),
    hasBuvid3: Boolean(cred.buvid3),
    canRead: Boolean(cred.sessdata),
    canWrite: missing.length === 0,
    mid: cred.mid || '',
    name: cred.name || '',
    missing,
    savedAt: cred.savedAt || '',
  };
}

function readJsonSafe(file) {
  let text = fs.readFileSync(file, 'utf8');
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  return JSON.parse(text);
}

/**
 * 读取凭据文件；不存在或损坏都不抛异常（由调用方按状态决定）。
 * @returns {{exists:boolean,corrupt:boolean,file:string,credentials:object|null,status:object,error?:string}}
 */
export function loadCredentials(file) {
  const target = path.resolve(String(file));
  const empty = credentialStatus({});
  let raw;
  try {
    raw = readJsonSafe(target);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { exists: false, corrupt: false, file: target, credentials: null, status: empty };
    }
    return {
      exists: true, corrupt: true, file: target, credentials: null, status: empty,
      error: '凭据文件不是合法 JSON',
    };
  }
  const credentials = normalizeCredentials(raw);
  return { exists: true, corrupt: false, file: target, credentials, status: credentialStatus(credentials) };
}

function atomicWriteFile(file, text, mode = 0o600) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* Windows / 受限文件系统忽略 */ }
  const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode });
    try { fs.chmodSync(tmp, mode); } catch { /* Windows 忽略 */ }
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, mode); } catch { /* Windows 忽略 */ }
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* 清理失败不掩盖原错 */ }
    throw error;
  }
}

/**
 * 保存凭据（整份替换；必须三件套齐全，否则抛错）。
 * 返回脱敏状态，不含明文。
 */
export function saveCredentials(file, raw, { now = () => Date.now() } = {}) {
  const target = path.resolve(String(file));
  const credentials = normalizeCredentials(raw);
  if (!credentials.savedAt) credentials.savedAt = new Date(now()).toISOString();
  const missing = WRITE_REQUIRED_FIELDS.filter((k) => !credentials[k]);
  if (missing.length) {
    throw new Error(`凭据缺少必要字段：${missing.join(', ')}（需要 sessdata / bili_jct / buvid3）`);
  }
  const ordered = {};
  for (const k of CREDENTIAL_FIELDS) if (credentials[k] !== undefined && credentials[k] !== '') ordered[k] = credentials[k];
  atomicWriteFile(target, `${JSON.stringify(ordered, null, 2)}\n`);
  return { ok: true, file: target, status: credentialStatus(ordered) };
}

/** 删除凭据文件（退出登录/换号时用；返回是否删除了文件）。 */
export function removeCredentials(file) {
  const target = path.resolve(String(file));
  try {
    fs.unlinkSync(target);
    return { ok: true, removed: true, file: target };
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, removed: false, file: target };
    return { ok: false, removed: false, file: target, error: String(error?.message ?? error) };
  }
}
