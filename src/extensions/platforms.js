// 平台适配器注册表：为以后接入贴吧等平台预留统一入口（当前不接任何真实平台）。
//
//
// 两类条目：
// - adapter：真实适配器 `{ id, name, capabilities, start?, stop?, status? }`，注册后默认不启动；
// - manifest：只读清单元数据（如 tieba 的 planned 占位），仅用于设置页/控制台展示。
import fs from 'node:fs';
import path from 'node:path';

const MANIFEST_FILE = 'manifest.json';
const MAX_MANIFEST_BYTES = 64 * 1024;
const PLATFORM_ID_RE = /^[a-z][a-z0-9_-]{1,31}$/;
const PLATFORM_STATUSES = new Set(['active', 'planned', 'disabled']);

export const PLATFORM_CAPABILITIES = Object.freeze([
  'identity',
  'memory.read',
  'memory.write',
  'prompt.block',
  'actions',
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorText(error) {
  return String(error?.message ?? error ?? '未知错误');
}

function platformError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function stripBom(text) {
  return String(text ?? '').replace(/^\uFEFF/, '');
}

function normalizeCapabilities(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const text = item.trim().slice(0, 40);
    if (!text) continue;
    if (!out.includes(text)) out.push(text);
    if (out.length >= 30) break;
  }
  return out;
}

function normalizePlatformId(value, field = '平台 id') {
  const id = String(value ?? '').trim();
  if (!PLATFORM_ID_RE.test(id)) {
    throw platformError(
      'invalid_id',
      `${field} 非法：${JSON.stringify(value)}（需 2~32 位小写字母/数字/_/-，且以字母开头）`,
    );
  }
  return id;
}

function normalizeManifest(raw, dir, manifestFile) {
  if (!isPlainObject(raw)) throw platformError('invalid_manifest', '平台 manifest 必须是 JSON 对象');
  const id = normalizePlatformId(raw.id === undefined ? path.basename(dir) : raw.id);
  return {
    id,
    name: String(raw.name ?? id).trim().slice(0, 60) || id,
    version: String(raw.version ?? '0.0.0').trim().slice(0, 20) || '0.0.0',
    description: String(raw.description ?? '').trim().slice(0, 300),
    status: PLATFORM_STATUSES.has(raw.status) ? raw.status : 'planned',
    enabled: raw.enabled === true,
    capabilities: normalizeCapabilities(raw.capabilities),
    dir,
    manifestFile,
  };
}

/**
 * 只读扫描目录下每个子目录的 manifest.json，返回合法的平台元数据。
 * 不读取 entry、不 import 模块、不启动任何适配器；无效 manifest 静默跳过。
 *
 * @param {string} dir 平台清单目录（每个子目录一个 manifest.json）
 * @returns {object[]} 平台元数据列表，按 id 排序
 */
export function loadPlatformManifests(dir) {
  if (typeof dir !== 'string' || !dir.trim()) return [];
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  const out = [];
  const seen = new Set();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue; // 符号链接目录不跟随
    const platformDir = path.join(dir, entry.name);
    const manifestFile = path.join(platformDir, MANIFEST_FILE);
    try {
      const stat = fs.lstatSync(manifestFile);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_MANIFEST_BYTES) continue;
      const raw = JSON.parse(stripBom(fs.readFileSync(manifestFile, 'utf8')));
      const meta = normalizeManifest(raw, platformDir, manifestFile);
      if (seen.has(meta.id)) continue; // 重复 id 只保留目录名排序在前的第一个
      seen.add(meta.id);
      out.push(meta);
    } catch {
      // 单个损坏的 manifest 不影响其它平台元数据
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

function makeManifestEntry(meta) {
  return {
    kind: 'manifest',
    id: meta.id,
    name: meta.name,
    version: meta.version,
    description: meta.description,
    status: PLATFORM_STATUSES.has(meta.status) ? meta.status : 'planned',
    enabled: meta.enabled === true,
    capabilities: [...meta.capabilities],
    owner: 'manifest',
    started: false,
    startedAt: null,
    lastError: null,
    dir: meta.dir || '',
    manifest: { ...meta, capabilities: [...meta.capabilities] },
    rawAdapter: null,
    statusFn: null,
    startFn: null,
    stopFn: null,
  };
}

function normalizeAdapter(adapter, meta = {}) {
  if (!isPlainObject(adapter)) throw platformError('invalid_adapter', '平台适配器必须是对象');
  const id = normalizePlatformId(adapter.id);
  if (adapter.start !== undefined && typeof adapter.start !== 'function') {
    throw platformError('invalid_adapter', '平台适配器 start 必须是函数');
  }
  if (adapter.stop !== undefined && typeof adapter.stop !== 'function') {
    throw platformError('invalid_adapter', '平台适配器 stop 必须是函数');
  }
  const statusFn = typeof adapter.status === 'function'
    ? adapter.status
    : (typeof adapter.getStatus === 'function' ? adapter.getStatus : null);
  const declaredStatus = typeof adapter.status === 'string' && PLATFORM_STATUSES.has(adapter.status)
    ? adapter.status
    : 'active';
  return {
    kind: 'adapter',
    id,
    name: String(adapter.name ?? id).trim().slice(0, 60) || id,
    version: String(adapter.version ?? '0.0.0').trim().slice(0, 20) || '0.0.0',
    description: String(adapter.description ?? '').trim().slice(0, 300),
    status: declaredStatus,
    enabled: true,
    capabilities: normalizeCapabilities(adapter.capabilities),
    owner: String(meta.owner ?? 'registered').slice(0, 80),
    started: false,
    startedAt: null,
    lastError: null,
    dir: '',
    manifest: meta.manifest ?? null,
    rawAdapter: adapter,
    statusFn,
    startFn: typeof adapter.start === 'function' ? adapter.start : null,
    stopFn: typeof adapter.stop === 'function' ? adapter.stop : null,
  };
}

function describeEntry(entry) {
  return {
    id: entry.id,
    name: entry.name,
    version: entry.version,
    description: entry.description,
    status: entry.status,
    capabilities: [...entry.capabilities],
    source: entry.kind,
    kind: entry.kind,
    owner: entry.owner,
    started: entry.kind === 'adapter' ? entry.started : false,
    ...(entry.kind === 'manifest' ? { enabled: entry.enabled } : {}),
  };
}

/**
 * 创建平台适配器注册表。注册/加载清单都不会自动启动平台。
 */
export function createPlatformRegistry() {
  const entries = new Map(); // id -> entry

  /**
   * 注册适配器。返回同步 disposer（恢复被覆盖的清单元数据或移除适配器）。
   * 若同 id 已有真实适配器则拒绝，避免静默覆盖。
   *
   * @param {object} adapter
   * @param {string|{owner?:string,manifest?:object}} [meta]
   */
  function register(adapter, meta = {}) {
    const info = typeof meta === 'string' ? { owner: meta } : (isPlainObject(meta) ? meta : {});
    const entry = normalizeAdapter(adapter, info);
    const previous = entries.get(entry.id);
    if (previous && previous.kind === 'adapter') {
      throw platformError('duplicate_platform', `平台已注册：${entry.id}`);
    }
    entries.set(entry.id, entry);
    let disposed = false;
    return () => {
      if (disposed) return false;
      disposed = true;
      if (entries.get(entry.id) !== entry) return false;
      if (entry.started) {
        entry.started = false;
        try {
          const result = entry.stopFn?.call(entry.rawAdapter);
          if (result && typeof result.catch === 'function') result.catch(() => {});
        } catch { /* 移除时尽力停止 */ }
      }
      entries.delete(entry.id);
      if (previous) entries.set(previous.id, previous);
      return true;
    };
  }

  function get(id) {
    const entry = entries.get(String(id ?? ''));
    return entry ? describeEntry(entry) : null;
  }

  function list() {
    return [...entries.values()]
      .map(describeEntry)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  /** 移除适配器或清单元数据；若适配器正在运行，会同步移除并异步触发 stop()。 */
  function unregister(id) {
    const key = String(id ?? '');
    const entry = entries.get(key);
    if (!entry) return false;
    entries.delete(key);
    if (entry.kind === 'adapter' && entry.started) {
      entry.started = false;
      try {
        const result = entry.stopFn?.call(entry.rawAdapter);
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } catch { /* ignore */ }
    }
    return true;
  }

  /** 扫描并登记平台清单元数据（只读元数据，不启动平台；已存在的 id 不覆盖）。 */
  function loadManifests(dir) {
    const added = [];
    for (const meta of loadPlatformManifests(dir)) {
      if (entries.has(meta.id)) continue;
      const entry = makeManifestEntry(meta);
      entries.set(entry.id, entry);
      added.push(describeEntry(entry));
    }
    return added;
  }

  async function start(id) {
    const key = String(id ?? '');
    const entry = entries.get(key);
    if (!entry) return { ok: false, code: 'not_found', error: `未知平台：${key}` };
    if (entry.kind !== 'adapter') {
      return { ok: false, code: 'manifest_only', error: `平台 ${key} 只有清单元数据，未注册适配器` };
    }
    if (entry.started) return { ok: true, id: key, started: true, already: true };
    if (entry.status === 'planned' || entry.status === 'disabled') {
      return { ok: false, code: 'not_available', error: `平台 ${key} 当前状态为 ${entry.status}，不可启动` };
    }
    try {
      if (entry.startFn) await entry.startFn.call(entry.rawAdapter);
      entry.started = true;
      entry.startedAt = new Date().toISOString();
      entry.lastError = null;
      return { ok: true, id: key, started: true };
    } catch (error) {
      entry.started = false;
      entry.lastError = errorText(error);
      return { ok: false, code: 'start_failed', error: `平台 ${key} 启动失败：${entry.lastError}` };
    }
  }

  async function stop(id) {
    const key = String(id ?? '');
    const entry = entries.get(key);
    if (!entry) return { ok: false, code: 'not_found', error: `未知平台：${key}` };
    if (entry.kind !== 'adapter' || !entry.started) {
      return { ok: true, id: key, started: false, already: true };
    }
    try {
      if (entry.stopFn) await entry.stopFn.call(entry.rawAdapter);
      entry.started = false;
      entry.startedAt = null;
      entry.lastError = null;
      return { ok: true, id: key, started: false };
    } catch (error) {
      entry.lastError = errorText(error);
      return { ok: false, code: 'stop_failed', error: `平台 ${key} 停止失败：${entry.lastError}` };
    }
  }

  /** 查询平台状态（异步执行可选 status/getStatus 探针）。未知平台返回 null。 */
  async function getStatus(id) {
    const key = String(id ?? '');
    const entry = entries.get(key);
    if (!entry) return null;
    let runtime = null;
    let probeError = null;
    if (entry.kind === 'adapter' && typeof entry.statusFn === 'function') {
      try {
        runtime = await entry.statusFn.call(entry.rawAdapter);
      } catch (error) {
        probeError = errorText(error);
        runtime = { ok: false, error: probeError };
      }
    }
    return {
      id: entry.id,
      name: entry.name,
      version: entry.version,
      status: entry.status,
      declaredStatus: entry.status,
      capabilities: [...entry.capabilities],
      source: entry.kind,
      started: entry.kind === 'adapter' ? entry.started : false,
      runtimeState: entry.kind === 'manifest' ? 'metadata-only' : (entry.started ? 'running' : 'stopped'),
      startedAt: entry.startedAt,
      lastError: probeError || entry.lastError || null,
      runtime,
      ...(entry.kind === 'manifest' ? { enabled: entry.enabled } : {}),
    };
  }

  async function dispose() {
    for (const id of [...entries.keys()]) {
      const entry = entries.get(id);
      if (entry?.kind === 'adapter' && entry.started) await stop(id);
    }
    entries.clear();
  }

  return {
    register,
    get,
    list,
    unregister,
    getStatus,
    start,
    stop,
    loadManifests,
    loadPlatformManifests,
    dispose,
  };
}

export default createPlatformRegistry;
