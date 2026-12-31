// 鲸小汐核心 · 语音包清单校验、扫描与安全复制（纯本地文件操作，零第三方依赖）。
//
// 清单文件名：包根目录的 `voice-pack.json`（同时兼容包根目录的 `voice.json`，按此顺序查找）。
// 清单 schema（本模块自定义，README 有示例）：
//   { id, name, version, engine: 'local'|'cloud', voices: [{ id, label? } | '<voiceId>'], description? }
// 安全约定：不接受符号链接/目录联接作为包目录或包内条目；包 id 只允许白名单字符，音色 id 允许字母/数字/汉字开头并只含字母数字汉字 . _ -（与语音目录名一致，如「御姐一号-i25」），
// 复制时逐项校验目标仍在目标目录内，避免路径穿越。本模块不执行包内任何脚本或可执行文件。

import path from 'node:path';

export const PACK_MANIFEST_FILES = Object.freeze(['voice-pack.json', 'voice.json']);
export const PACK_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const VOICE_ID_RE = /^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,63}$/u;
export const PACK_ENGINES = Object.freeze(['local', 'cloud']);
export const PACK_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,31}$/;

const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_VOICES = 64;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function compareIds(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function statOrNull(fsi, p) {
  try {
    return fsi.lstatSync(p);
  } catch {
    return null;
  }
}

function isRealDir(fsi, p) {
  const st = statOrNull(fsi, p);
  return !!st && !st.isSymbolicLink() && st.isDirectory();
}

/** 读取小文本文件；不存在、是符号链接、不是普通文件或超过上限时返回 ''。 */
function readSmallText(fsi, file, maxBytes = MAX_MANIFEST_BYTES) {
  try {
    const st = statOrNull(fsi, file);
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) return '';
    return String(fsi.readFileSync(file, 'utf8'));
  } catch {
    return '';
  }
}

/** 校验清单对象；dirName 非空时还要求清单 id 与目录名一致。 */
export function validateManifest(raw, { dirName = '' } = {}) {
  const fail = (reason, error) => ({ ok: false, reason, error });
  if (!isPlainObject(raw)) return fail('invalid_manifest', '语音包清单必须是 JSON 对象');

  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!PACK_ID_RE.test(id)) {
    return fail('invalid_id', '语音包清单 id 不合法：只允许小写字母、数字、点、下划线、短横线（1–64 位，且以字母或数字开头）');
  }
  if (dirName && id !== dirName) return fail('id_mismatch', `语音包清单 id「${id}」与目录名「${dirName}」不一致`);

  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name || name.length > 120) return fail('invalid_name', '语音包清单 name 必须是非空字符串（≤120 字）');

  const version = typeof raw.version === 'string' ? raw.version.trim() : '';
  if (!PACK_VERSION_RE.test(version)) {
    return fail('invalid_version', '语音包清单 version 不合法（1–32 位字母数字，可含 . + _ -）');
  }

  const engine = typeof raw.engine === 'string' ? raw.engine.trim().toLowerCase() : '';
  if (!PACK_ENGINES.includes(engine)) {
    return fail('invalid_engine', `语音包清单 engine 必须是 ${PACK_ENGINES.join(' / ')} 之一`);
  }

  if (!Array.isArray(raw.voices) || raw.voices.length === 0) {
    return fail('invalid_voices', '语音包清单 voices 必须是非空数组');
  }
  if (raw.voices.length > MAX_VOICES) return fail('invalid_voices', `语音包清单 voices 最多 ${MAX_VOICES} 项`);

  const voices = [];
  const seen = new Set();
  for (let i = 0; i < raw.voices.length; i += 1) {
    const item = raw.voices[i];
    let vid = '';
    let label = '';
    if (typeof item === 'string') {
      vid = item.trim();
    } else if (isPlainObject(item)) {
      vid = typeof item.id === 'string' ? item.id.trim() : '';
      if (item.label !== undefined && item.label !== null && typeof item.label !== 'string') {
        return fail('invalid_voices', `voices[${i}].label 必须是字符串`);
      }
      label = typeof item.label === 'string' ? item.label.trim() : '';
    } else {
      return fail('invalid_voices', `voices[${i}] 必须是字符串或 { id, label } 对象`);
    }
    if (!VOICE_ID_RE.test(vid)) {
      return fail('invalid_voices', `voices[${i}].id 不合法（字母、数字或汉字开头，仅字母数字汉字 . _ -，≤64 位）`);
    }
    if (seen.has(vid)) return fail('duplicate_voice', `voices 中音色 id 重复：${vid}`);
    seen.add(vid);
    if (label.length > 120) return fail('invalid_voices', `voices[${i}].label 过长（≤120 字）`);
    voices.push({ id: vid, label: label || vid });
  }

  let description = '';
  if (raw.description !== undefined && raw.description !== null) {
    if (typeof raw.description !== 'string' || raw.description.length > 1000) {
      return fail('invalid_description', '语音包清单 description 必须是不超过 1000 字的字符串');
    }
    description = raw.description.trim();
  }

  return { ok: true, manifest: { id, name, version, engine, voices, description } };
}

/**
 * 读取包根目录里的清单文件。
 * 返回：{ found:false } 或 { found:true, ok:true, manifest, file } 或 { found:true, ok:false, reason, error }
 */
function readManifestFile(fsi, dir, dirName, { checkDirName = true } = {}) {
  let file = '';
  let st = null;
  for (const name of PACK_MANIFEST_FILES) {
    const p = path.join(dir, name);
    const s = statOrNull(fsi, p);
    if (s) {
      file = p;
      st = s;
      break;
    }
  }
  if (!file) return { found: false };
  if (st.isSymbolicLink() || !st.isFile()) {
    return { found: true, ok: false, reason: 'invalid_manifest', error: '语音包清单必须是普通文件（不能是符号链接或目录）' };
  }
  if (st.size > MAX_MANIFEST_BYTES) {
    return { found: true, ok: false, reason: 'invalid_manifest', error: `语音包清单过大（>${MAX_MANIFEST_BYTES} 字节）` };
  }
  let raw;
  try {
    raw = JSON.parse(String(fsi.readFileSync(file, 'utf8')));
  } catch (e) {
    return { found: true, ok: false, reason: 'invalid_manifest', error: `语音包清单不是合法 JSON：${e?.message || e}` };
  }
  const v = validateManifest(raw, { dirName: checkDirName ? dirName : '' });
  if (!v.ok) return { found: true, ok: false, reason: v.reason, error: v.error };
  return { found: true, ok: true, manifest: v.manifest, file };
}

/**
 * 读取并校验一个语音包目录。
 * 返回：{ id, name, version, valid, reason?, error?, voices, engine, description, dir }
 */
export function loadPackDir(fsi, dir, dirName) {
  const st = statOrNull(fsi, dir);
  const base = { id: dirName, name: dirName, version: '0.0.0', engine: '', description: '', voices: [], dir };
  const invalid = (reason, error) => ({ ...base, valid: false, reason, error });

  if (!st) return invalid('pack_not_found', '语音包目录不存在');
  if (st.isSymbolicLink()) return invalid('unsafe_symlink', '语音包目录是符号链接/目录联接，已拒绝读取');
  if (!st.isDirectory()) return invalid('not_a_directory', '语音包路径不是目录');

  const m = readManifestFile(fsi, dir, dirName, { checkDirName: true });
  if (m.found) {
    if (!m.ok) return invalid(m.reason, m.error);
    const man = m.manifest;
    return {
      id: man.id,
      name: man.name,
      version: man.version,
      engine: man.engine,
      description: man.description,
      voices: man.voices,
      valid: true,
      dir,
    };
  }
  return invalid('manifest_missing', '缺少语音包清单 voice-pack.json（或 voice.json）');
}

/** 扫描语音包根目录下的所有非隐藏普通目录；隐藏目录（.staging-* / .old-* / .backup / .write-probe-*）与符号链接一律跳过。 */
export function scanPackDirs(fsi, packsRoot) {
  let names;
  try {
    names = fsi.readdirSync(packsRoot).map(String);
  } catch {
    return [];
  }
  names = names.filter((n) => n && !n.startsWith('.')).sort(compareIds);
  const packs = [];
  for (const name of names) {
    const dir = path.join(packsRoot, name);
    const st = statOrNull(fsi, dir);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
    packs.push(loadPackDir(fsi, dir, name));
  }
  return packs;
}

/**
 * 导入前检查源目录（只读，不写任何东西）。
 * 返回：{ ok:true, manifest } 或 { ok:false, code, reason, error }
 */
export function inspectPackSource(fsi, sourceDir) {
  const abs = path.resolve(String(sourceDir || ''));
  const dirName = path.basename(abs);
  const m = readManifestFile(fsi, abs, dirName, { checkDirName: false });
  if (m.found) {
    if (!m.ok) return { ok: false, code: 'invalid_manifest', reason: m.reason, error: m.error };
    return { ok: true, manifest: m.manifest };
  }
  return {
    ok: false,
    code: 'manifest_missing',
    reason: 'manifest_missing',
    error: '源目录缺少语音包清单 voice-pack.json（或 voice.json）',
  };
}

function copyError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function copyOneFile(fsi, src, dest) {
  if (typeof fsi.copyFileSync === 'function') fsi.copyFileSync(src, dest);
  else fsi.writeFileSync(dest, fsi.readFileSync(src));
}

/**
 * 递归复制目录到 destDir。任何符号链接、特殊文件、越界路径都会以 code='unsafe_source' 抛错。
 * 逐文件复制（不走 fs.cpSync），便于通过注入的 fsImpl 做故障注入测试，也避免把源目录里的链接带进目标。
 */
export function copyDirSafe(fsi, srcDir, destDir) {
  const st = statOrNull(fsi, srcDir);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) {
    throw copyError('unsafe_source', '源目录不存在、不是目录或是符号链接');
  }
  fsi.mkdirSync(destDir, { recursive: true });
  const destRoot = path.resolve(destDir) + path.sep;
  let names;
  try {
    names = fsi.readdirSync(srcDir).map(String).sort(compareIds);
  } catch (e) {
    throw copyError('import_copy_failed', `读取源目录失败：${e?.message || e}`);
  }
  for (const name of names) {
    if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
      throw copyError('unsafe_source', `源目录中存在非法文件名：${name}`);
    }
    const src = path.join(srcDir, name);
    const dest = path.join(destDir, name);
    if (!path.resolve(dest).startsWith(destRoot)) {
      throw copyError('unsafe_source', `目标路径越界：${name}`);
    }
    let est;
    try {
      est = fsi.lstatSync(src);
    } catch (e) {
      throw copyError('import_copy_failed', `读取源条目失败：${name}：${e?.message || e}`);
    }
    if (est.isSymbolicLink()) throw copyError('unsafe_source', `语音包内不允许符号链接/目录联接：${name}`);
    if (est.isDirectory()) {
      copyDirSafe(fsi, src, dest);
      continue;
    }
    if (!est.isFile()) throw copyError('unsafe_source', `语音包内存在不支持的文件类型：${name}`);
    copyOneFile(fsi, src, dest);
  }
}
