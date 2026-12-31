// 扩展宿主：扫描 <dataDir>/extensions/<目录>/manifest.json，按需动态加载扩展入口。
//
//
// 关键边界：
// - 扩展默认不启用（manifest.enabled 默认 false；状态文件里的显式 true 才覆盖）；
// - 未启用的扩展永远不会被 import；
// - entry 必须是扩展目录内的相对路径，拒绝绝对路径、..、符号链接与真实路径逃逸；
// - 单个 manifest 损坏或单个扩展加载/激活失败只记录错误，不影响其它扩展；
// - 工具、路由、事件监听先注册到宿主内存注册表，禁用/卸载时统一 dispose；
// - 启用/禁用状态持久化到 <dataDir>/state/extensions.json。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MANIFEST_FILE = 'manifest.json';
const MAX_MANIFEST_BYTES = 64 * 1024;
const EXT_ID_RE = /^[a-z][a-z0-9_-]{1,31}$/;
const TOOL_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/;
const ROUTE_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']);
const ROUTE_PATH_RE = /^\/[A-Za-z0-9_./:@-]*$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorText(error) {
  return String(error?.message ?? error ?? '未知错误');
}

function extError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function stripBom(text) {
  return String(text ?? '').replace(/^\uFEFF/, '');
}

function stringList(value, { maxItems = 50, maxLength = 64 } = {}) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const text = item.trim();
    if (!text) continue;
    if (!out.includes(text.slice(0, maxLength))) out.push(text.slice(0, maxLength));
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizeToolDeclarations(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw extError('invalid_manifest', 'manifest.tools 必须是数组');
  const tools = [];
  for (const item of value) {
    let name = '';
    let description = '';
    let inputSchema = null;
    if (typeof item === 'string') {
      name = item.trim();
    } else if (isPlainObject(item)) {
      name = String(item.name ?? '').trim();
      description = String(item.description ?? '').trim().slice(0, 300);
      if (isPlainObject(item.inputSchema)) inputSchema = cloneJson(item.inputSchema);
      else if (isPlainObject(item.parameters)) inputSchema = cloneJson(item.parameters);
    } else {
      continue;
    }
    if (!TOOL_NAME_RE.test(name)) continue;
    if (tools.some((tool) => tool.name === name)) continue;
    tools.push({ name, description, ...(inputSchema ? { inputSchema } : {}) });
    if (tools.length >= 50) break;
  }
  return tools;
}

function normalizeEntry(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw extError('invalid_manifest', 'manifest.entry 必须是非空字符串');
  }
  const raw = value.trim();
  if (raw.includes('\0') || raw.includes(':')) {
    throw extError('entry_outside', 'entry 不能包含盘符、URL 协议或 NUL 字符');
  }
  if (path.posix.isAbsolute(raw) || path.win32.isAbsolute(raw) || raw.startsWith('\\')) {
    throw extError('entry_outside', 'entry 必须是扩展目录内的相对路径');
  }
  const normalized = path.posix.normalize(raw.replace(/\\/g, '/'));
  if (
    !normalized ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.startsWith('/') ||
    normalized.split('/').includes('..')
  ) {
    throw extError('entry_outside', 'entry 不允许越出扩展目录');
  }
  return normalized;
}

/**
 * 校验并归一化扩展 manifest。
 * capabilities,platforms,author,requiresRestart；并扩展 hooks,tools,permissions。
 *
 * @param {unknown} raw
 * @param {{dirName?:string}} [options]
 */
export function normalizeExtensionManifest(raw, options = {}) {
  if (!isPlainObject(raw)) throw extError('invalid_manifest', 'manifest 必须是 JSON 对象');
  const dirName = String(options.dirName ?? '');
  const rawId = raw.id === undefined || raw.id === null || raw.id === '' ? dirName : raw.id;
  const id = String(rawId).trim();
  if (!EXT_ID_RE.test(id)) {
    throw extError(
      'invalid_id',
      `扩展 id 非法：${JSON.stringify(rawId)}（需 2~32 位小写字母/数字/_/-，且以字母开头）`,
    );
  }

  const name = String(raw.name ?? id).trim().slice(0, 60) || id;
  const version = String(raw.version ?? '0.0.0').trim().slice(0, 20) || '0.0.0';
  const description = String(raw.description ?? '').trim().slice(0, 300);
  const entry = normalizeEntry(raw.entry === undefined || raw.entry === null ? 'index.js' : raw.entry);
  const author = String(raw.author ?? '').trim().slice(0, 60);
  const hooks = stringList(raw.hooks, { maxItems: 50, maxLength: 80 });
  const tools = normalizeToolDeclarations(raw.tools);
  const permissions = stringList(raw.permissions, { maxItems: 50, maxLength: 80 });
  const capabilities = stringList(raw.capabilities, { maxItems: 20, maxLength: 40 });
  const platforms = stringList(raw.platforms, { maxItems: 20, maxLength: 40 });

  return {
    id,
    name,
    version,
    description,
    entry,
    enabled: raw.enabled === true,
    capabilities,
    platforms,
    hooks,
    tools,
    permissions,
    author,
    requiresRestart: raw.requiresRestart === true,
  };
}

function isPathInside(root, target) {
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function resolveEntryPath(dir, entry) {
  const target = path.resolve(dir, ...entry.split('/'));
  const rel = path.relative(path.resolve(dir), target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw extError('entry_outside', 'entry 不允许越出扩展目录');
  }
  return target;
}

function normalizeRoute(method, routePath, handler) {
  if (typeof handler !== 'function') throw extError('invalid_route', 'route handler 必须是函数');
  const normalizedMethod = String(method ?? 'GET').trim().toUpperCase();
  if (!ROUTE_METHODS.has(normalizedMethod)) {
    throw extError('invalid_route', `不支持的 HTTP 方法：${normalizedMethod || '(空)'}`);
  }
  let normalizedPath = String(routePath ?? '').trim();
  if (!normalizedPath.startsWith('/')) normalizedPath = `/${normalizedPath}`;
  if (
    normalizedPath.length > 200 ||
    !ROUTE_PATH_RE.test(normalizedPath) ||
    normalizedPath.split('/').includes('..')
  ) {
    throw extError('invalid_route', `路由路径非法：${normalizedPath || '(空)'}`);
  }
  return { method: normalizedMethod, path: normalizedPath };
}

function normalizeToolRegistration(nameOrDef, defOrHandler, maybeHandler) {
  let name;
  let def = {};
  let handler;
  if (isPlainObject(nameOrDef)) {
    name = String(nameOrDef.name ?? '').trim();
    def = nameOrDef;
    handler = nameOrDef.handler ?? nameOrDef.execute ?? nameOrDef.run;
  } else {
    name = String(nameOrDef ?? '').trim();
    if (typeof defOrHandler === 'function') {
      handler = defOrHandler;
    } else if (isPlainObject(defOrHandler)) {
      def = defOrHandler;
      handler = defOrHandler.handler ?? defOrHandler.execute ?? defOrHandler.run ?? maybeHandler;
    } else {
      handler = maybeHandler;
    }
  }
  if (!TOOL_NAME_RE.test(name)) {
    throw extError('invalid_tool', `工具名非法：${JSON.stringify(name)}（需字母开头，1~64 位字母/数字/_ . -）`);
  }
  if (typeof handler !== 'function') {
    throw extError('invalid_tool', `工具 ${name} 缺少 handler(args, meta) 函数`);
  }
  let inputSchema = null;
  for (const candidate of [def.inputSchema, def.parameters, def.schema]) {
    if (isPlainObject(candidate)) {
      inputSchema = candidate;
      break;
    }
  }
  return {
    name,
    description: String(def.description ?? '').trim().slice(0, 300),
    inputSchema,
    handler,
  };
}

function normalizeAdapterId(id) {
  const value = String(id ?? '').trim();
  if (!EXT_ID_RE.test(value)) {
    throw extError('invalid_id', `扩展 id 非法：${JSON.stringify(id)}`);
  }
  return value;
}

/**
 * 创建扩展宿主。
 *
 * @param {object} [options]
 * @param {object|Function} [options.config] 宿主配置：`extensions.dir` 或 `extensionsDir` 可覆盖扩展根目录
 * @param {string} options.dataDir 数据根目录（必填）：扩展代码在 <dataDir>/extensions，状态在 <dataDir>/state/extensions.json
 * @param {object} [options.logger] 日志器（debug/info/warn/error）
 * @param {object} [options.services] 注入给扩展 ctx.services 的服务集合（例如 websearch、platforms）
 */
export function createExtensionHost(options = {}) {
  const {
    config: hostConfig = {},
    dataDir,
    logger = null,
    services = {},
  } = options || {};
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new Error('createExtensionHost 需要 dataDir');
  }

  const rootDataDir = path.resolve(dataDir);
  const stateFile = path.join(rootDataDir, 'state', 'extensions.json');
  const dataRoot = path.join(rootDataDir, 'state', 'extensions');

  const records = new Map(); // id -> { manifest, dir, dirName, entryPath }
  const active = new Map(); // id -> runtime
  const pending = new Map(); // id -> Promise（防止并发重复激活）
  const scanErrors = [];
  const runtimeErrors = new Map(); // id -> { code, error }
  const tools = new Map(); // name -> { name, description, inputSchema, handler, extensionId, runtime }
  const routes = new Map(); // `${method} ${path}` -> { method, path, handler, extensionId, runtime }
  const listeners = new Map(); // event -> Set<{ handler, extensionId, runtime }>
  let state = readState();

  function log(level, message) {
    const fn = logger && typeof logger[level] === 'function' ? logger[level] : null;
    if (!fn) return;
    try { fn.call(logger, `[extensions] ${message}`); } catch { /* 日志失败不影响主流程 */ }
  }

  function readState() {
    const empty = () => ({ enabled: Object.create(null), config: Object.create(null) });
    let text;
    try {
      text = fs.readFileSync(stateFile, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') log('warn', `读取扩展状态失败，按空状态处理：${errorText(error)}`);
      return empty();
    }
    let parsed;
    try {
      parsed = JSON.parse(stripBom(text));
    } catch (error) {
      log('warn', `扩展状态文件损坏，按空状态处理：${errorText(error)}`);
      return empty();
    }
    if (!isPlainObject(parsed)) return empty();
    const enabled = Object.create(null);
    if (isPlainObject(parsed.enabled)) {
      for (const [id, value] of Object.entries(parsed.enabled)) {
        if (typeof value === 'boolean') enabled[id] = value;
      }
    }
    const config = Object.create(null);
    if (isPlainObject(parsed.config)) {
      for (const [id, value] of Object.entries(parsed.config)) {
        if (isPlainObject(value)) config[id] = value;
      }
    }
    return { enabled, config };
  }

  function writeState() {
    const nextText = `${JSON.stringify(state, null, 2)}\n`;
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.${process.pid}.${Date.now()}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, nextText, 'utf8');
      try {
        fs.renameSync(tmp, stateFile);
      } catch {
        // Windows 上目标文件被短暂占用时 rename 可能失败：退回覆盖写并清理临时文件。
        fs.writeFileSync(stateFile, nextText, 'utf8');
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      }
    } catch (error) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw new Error(`写入扩展状态失败：${errorText(error)}`);
    }
  }

  function getExtensionsDir() {
    let cfg = hostConfig;
    if (typeof hostConfig === 'function') {
      try { cfg = hostConfig(); } catch { cfg = {}; }
    }
    const extCfg = isPlainObject(cfg) && isPlainObject(cfg.extensions) ? cfg.extensions : {};
    const raw = [extCfg.dir, cfg?.extensionsDir]
      .find((item) => typeof item === 'string' && item.trim());
    if (!raw) return path.join(rootDataDir, 'extensions');
    const value = raw.trim();
    return path.isAbsolute(value) ? path.resolve(value) : path.resolve(rootDataDir, value);
  }

  function publicManifest(record) {
    return cloneJson({ ...record.manifest, dir: record.dir });
  }

  function isEnabled(id) {
    const key = String(id ?? '');
    const record = records.get(key);
    if (!record) return false;
    if (Object.prototype.hasOwnProperty.call(state.enabled, key)) {
      return state.enabled[key] === true;
    }
    return record.manifest.enabled === true;
  }

  function describeRecord(record) {
    const id = record.manifest.id;
    const runtime = active.get(id);
    const enabled = isEnabled(id);
    const runtimeError = runtimeErrors.get(id) || null;
    return {
      ...publicManifest(record),
      enabled,
      active: Boolean(runtime),
      status: runtime ? 'active' : (runtimeError ? 'error' : (enabled ? 'enabled' : 'disabled')),
      registeredTools: runtime ? [...runtime.toolNames] : [],
      routes: runtime ? [...runtime.routeKeys] : [],
      error: runtimeError ? runtimeError.error : null,
    };
  }

  function list() {
    return [...records.values()]
      .map((record) => describeRecord(record))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  function get(id) {
    const record = records.get(String(id ?? ''));
    return record ? describeRecord(record) : null;
  }

  function getErrors() {
    const out = scanErrors.map((item) => ({ ...item }));
    for (const [id, item] of runtimeErrors) {
      out.push({ scope: 'runtime', id, code: item.code, error: item.error });
    }
    return out;
  }

  function loadRecordFromDir(extRoot, dirName) {
    const dir = path.join(extRoot, dirName);
    const manifestFile = path.join(dir, MANIFEST_FILE);
    let manifestStat;
    try {
      manifestStat = fs.lstatSync(manifestFile);
    } catch (error) {
      if (error?.code === 'ENOENT') throw extError('manifest_missing', '缺少 manifest.json');
      throw extError('invalid_manifest', `无法读取 manifest.json：${errorText(error)}`);
    }
    if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) {
      throw extError('invalid_manifest', 'manifest.json 必须是扩展目录内的普通文件');
    }
    if (manifestStat.size > MAX_MANIFEST_BYTES) {
      throw extError('invalid_manifest', `manifest.json 过大（上限 ${MAX_MANIFEST_BYTES} 字节）`);
    }
    let raw;
    try {
      raw = JSON.parse(stripBom(fs.readFileSync(manifestFile, 'utf8')));
    } catch (error) {
      throw extError('invalid_manifest', `manifest.json 不是合法 JSON：${errorText(error)}`);
    }
    const manifest = normalizeExtensionManifest(raw, { dirName });
    const entryPath = resolveEntryPath(dir, manifest.entry);

    let entryStat;
    try {
      entryStat = fs.lstatSync(entryPath);
    } catch (error) {
      if (error?.code === 'ENOENT') throw extError('entry_missing', `找不到入口文件：${manifest.entry}`);
      throw extError('entry_missing', `无法读取入口文件：${errorText(error)}`);
    }
    if (entryStat.isSymbolicLink()) {
      throw extError('entry_outside', '入口文件不能是符号链接');
    }
    if (!entryStat.isFile()) {
      throw extError('entry_outside', '入口路径不是普通文件');
    }

    // 再用 realpath 校验一次，防止扩展目录内部存在指向外部的符号链接。
    let realDir;
    let realEntry;
    try {
      realDir = fs.realpathSync(dir);
      realEntry = fs.realpathSync(entryPath);
    } catch (error) {
      throw extError('entry_outside', `无法确认入口文件位置：${errorText(error)}`);
    }
    if (!isPathInside(realDir, realEntry)) {
      throw extError('entry_outside', '入口文件真实路径越出扩展目录');
    }
    return { manifest, dir, dirName, entryPath: realEntry };
  }

  /**
   * 重新扫描扩展目录。损坏的 manifest、重复 id、非法入口只记录到 getErrors()，不会抛出。
   * @returns {object[]} 当前有效扩展的描述列表（同 list()）
   */
  function scan() {
    records.clear();
    scanErrors.length = 0;
    const extRoot = getExtensionsDir();
    let entries = [];
    try {
      entries = fs.readdirSync(extRoot, { withFileTypes: true });
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
        scanErrors.push({ scope: 'manifest', dir: '', code: 'scan_failed', error: `扫描扩展目录失败：${errorText(error)}` });
      }
    }
    entries.sort((a, b) => String(a.name).localeCompare(String(b.name)));

    const collected = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue; // 跳过文件与符号链接目录
      const dirName = entry.name;
      try {
        collected.push(loadRecordFromDir(extRoot, dirName));
      } catch (error) {
        scanErrors.push({
          scope: 'manifest',
          dir: dirName,
          code: error?.code || 'invalid_manifest',
          error: errorText(error),
        });
      }
    }

    // id 必须全局唯一：重复 id 的所有目录都拒绝，避免加载顺序决定谁生效。
    const grouped = new Map();
    for (const record of collected) {
      const id = record.manifest.id;
      if (!grouped.has(id)) grouped.set(id, []);
      grouped.get(id).push(record);
    }
    for (const [id, group] of grouped) {
      if (group.length > 1) {
        for (const record of group) {
          scanErrors.push({
            scope: 'manifest',
            dir: record.dirName,
            id,
            code: 'duplicate_id',
            error: `扩展 id 重复：${id}（已拒绝全部同 id 目录）`,
          });
        }
        continue;
      }
      records.set(id, group[0]);
    }

    for (const id of [...runtimeErrors.keys()]) {
      if (!records.has(id)) runtimeErrors.delete(id);
    }
    for (const item of scanErrors) {
      log('warn', `扩展 ${item.dir || '(根目录)'} 已跳过：${item.error}`);
    }
    return list();
  }

  function getConfig(id) {
    const key = String(id ?? '');
    const saved = state.config[key];
    return isPlainObject(saved) ? cloneJson(saved) : {};
  }

  function setConfig(id, value) {
    const key = normalizeAdapterId(id);
    if (!records.has(key)) throw new Error(`扩展不存在：${key}`);
    if (!isPlainObject(value)) throw new Error('扩展配置必须是 JSON 对象');
    let cloned;
    try {
      cloned = cloneJson(value);
    } catch (error) {
      throw new Error(`扩展配置必须可序列化为 JSON：${errorText(error)}`);
    }
    state.config[key] = cloned;
    writeState();
    return cloneJson(cloned);
  }

  function registerTool(runtime, nameOrDef, defOrHandler, maybeHandler) {
    const parsed = normalizeToolRegistration(nameOrDef, defOrHandler, maybeHandler);
    if (tools.has(parsed.name)) {
      throw extError('tool_conflict', `工具名已被占用：${parsed.name}`);
    }
    const entry = {
      name: parsed.name,
      description: parsed.description,
      inputSchema: parsed.inputSchema,
      handler: parsed.handler,
      extensionId: runtime.manifest.id,
      runtime,
    };
    tools.set(parsed.name, entry);
    runtime.toolNames.add(parsed.name);
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      if (tools.get(parsed.name) === entry) tools.delete(parsed.name);
      runtime.toolNames.delete(parsed.name);
    };
    runtime.disposers.push(dispose);
    return dispose;
  }

  function registerRoute(runtime, methodOrDef, routePath, handler) {
    let method = methodOrDef;
    let targetPath = routePath;
    let fn = handler;
    if (isPlainObject(methodOrDef)) {
      method = methodOrDef.method;
      targetPath = methodOrDef.path;
      fn = methodOrDef.handler;
    }
    const parsed = normalizeRoute(method, targetPath, fn);
    const key = `${parsed.method} ${parsed.path}`;
    if (routes.has(key)) throw extError('route_conflict', `路由已存在：${key}`);
    const entry = {
      ...parsed,
      handler: fn,
      extensionId: runtime.manifest.id,
      runtime,
    };
    routes.set(key, entry);
    runtime.routeKeys.add(key);
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      if (routes.get(key) === entry) routes.delete(key);
      runtime.routeKeys.delete(key);
    };
    runtime.disposers.push(dispose);
    return dispose;
  }

  function registerListener(runtime, event, handler) {
    const eventName = String(event ?? '').trim();
    if (!eventName || eventName.length > 128) throw extError('invalid_event', '事件名非法');
    if (typeof handler !== 'function') throw extError('invalid_event', '事件处理器必须是函数');
    if (!listeners.has(eventName)) listeners.set(eventName, new Set());
    const entry = { handler, extensionId: runtime.manifest.id, runtime };
    listeners.get(eventName).add(entry);
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      const set = listeners.get(eventName);
      if (!set) return;
      set.delete(entry);
      if (!set.size) listeners.delete(eventName);
    };
    runtime.disposers.push(dispose);
    return dispose;
  }

  function emit(event, payload) {
    const eventName = String(event ?? '');
    let handled = 0;
    for (const entry of [...(listeners.get(eventName) || [])]) {
      try {
        const result = entry.handler(payload, eventName);
        if (result && typeof result.catch === 'function') {
          result.catch((error) => log('warn', `扩展 ${entry.extensionId} 事件 ${eventName} 处理失败：${errorText(error)}`));
        }
        handled += 1;
      } catch (error) {
        log('warn', `扩展 ${entry.extensionId} 事件 ${eventName} 处理失败：${errorText(error)}`);
      }
    }
    for (const runtime of [...active.values()]) {
      const hooks = runtime.manifest.hooks;
      const wants = hooks.length === 0 || hooks.includes('*') || hooks.includes(eventName);
      if (!wants) continue;
      const module = runtime.module;
      const handler = module?.onEvent ?? module?.default?.onEvent;
      if (typeof handler !== 'function') continue;
      try {
        const result = handler(eventName, payload);
        if (result && typeof result.catch === 'function') {
          result.catch((error) => log('warn', `扩展 ${runtime.manifest.id} onEvent(${eventName}) 失败：${errorText(error)}`));
        }
        handled += 1;
      } catch (error) {
        log('warn', `扩展 ${runtime.manifest.id} onEvent(${eventName}) 失败：${errorText(error)}`);
      }
    }
    return handled;
  }

  function makeExtensionLogger(id) {
    const write = (level, args) => {
      const fn = logger && typeof logger[level] === 'function' ? logger[level] : null;
      if (!fn) return;
      const text = args.map((item) => {
        if (typeof item === 'string') return item;
        try { return JSON.stringify(item); } catch { return String(item); }
      }).join(' ');
      try { fn.call(logger, `[ext:${id}] ${text}`); } catch { /* ignore */ }
    };
    return {
      debug: (...args) => write('debug', args),
      info: (...args) => write('info', args),
      warn: (...args) => write('warn', args),
      error: (...args) => write('error', args),
    };
  }

  function createContext(record, runtime) {
    const id = record.manifest.id;
    const extensionDataDir = path.join(dataRoot, id);
    fs.mkdirSync(extensionDataDir, { recursive: true });
    const extLogger = makeExtensionLogger(id);
    const ctx = {
      id,
      manifest: publicManifest(record),
      extensionDir: record.dir,
      dir: record.dir,
      dataDir: extensionDataDir,
      logger: extLogger,
      log: (...args) => extLogger.info(...args),
      config: {
        get: () => getConfig(id),
        set: (value) => setConfig(id, value),
      },
      getConfig: () => getConfig(id),
      setConfig: (value) => setConfig(id, value),
      services: services && typeof services === 'object' ? services : {},
      registerTool: (nameOrDef, defOrHandler, maybeHandler) => registerTool(runtime, nameOrDef, defOrHandler, maybeHandler),
      registerRoute: (methodOrDef, routePath, handler) => registerRoute(runtime, methodOrDef, routePath, handler),
      on: (event, handler) => registerListener(runtime, event, handler),
      emit: (event, payload) => emit(event, payload),
      crypto: { randomUUID: () => crypto.randomUUID() },
    };
    if (services?.platforms && typeof services.platforms.register === 'function') {
      ctx.registerPlatform = (adapter) => {
        const dispose = services.platforms.register(adapter, `extension:${id}`);
        if (typeof dispose !== 'function') return () => {};
        runtime.disposers.push(dispose);
        return dispose;
      };
    }
    return ctx;
  }

  async function cleanupRuntime(runtime, { callDeactivate = true } = {}) {
    if (runtime.cleaned) return;
    runtime.cleaned = true;
    const id = runtime.manifest.id;
    if (callDeactivate && typeof runtime.deactivateFn === 'function') {
      try {
        await runtime.deactivateFn(runtime.ctx);
      } catch (error) {
        log('warn', `扩展 ${id} deactivate 执行失败（已继续清理）：${errorText(error)}`);
      }
    }
    for (const dispose of [...runtime.disposers].reverse()) {
      try { await dispose(); } catch (error) {
        log('warn', `扩展 ${id} 清理资源失败：${errorText(error)}`);
      }
    }
    runtime.disposers.length = 0;
    // 兜底清理：即使扩展没有通过返回值保存 disposer，也保证注册表不残留该扩展的条目。
    for (const [name, entry] of [...tools]) {
      if (entry.runtime === runtime) tools.delete(name);
    }
    for (const [key, entry] of [...routes]) {
      if (entry.runtime === runtime) routes.delete(key);
    }
    for (const [eventName, set] of [...listeners]) {
      for (const entry of [...set]) {
        if (entry.runtime === runtime) set.delete(entry);
      }
      if (!set.size) listeners.delete(eventName);
    }
    runtime.toolNames.clear();
    runtime.routeKeys.clear();
  }

  async function activateInner(id) {
    if (active.has(id)) return { ok: true, already: true, id };
    const record = records.get(id);
    if (!record) return { ok: false, code: 'not_found', error: `扩展不存在：${id}` };
    if (!isEnabled(id)) return { ok: false, code: 'disabled', error: '扩展没有启用' };

    let module;
    try {
      // cache-busting query：保证 reload() 能重新读取修改后的入口文件，而不是命中 ESM 缓存。
      const href = pathToFileURL(record.entryPath).href;
      module = await import(`${href}?v=${Date.now()}-${crypto.randomUUID()}`);
    } catch (error) {
      const message = `加载失败：${errorText(error)}`;
      runtimeErrors.set(id, { code: 'load_failed', error: message });
      log('warn', `扩展 ${id} ${message}`);
      return { ok: false, code: 'load_failed', error: message };
    }
    if (!isEnabled(id)) return { ok: false, code: 'disabled', error: '扩展在加载过程中被停用' };
    if (active.has(id)) return { ok: true, already: true, id };

    const activateFn = typeof module.activate === 'function'
      ? module.activate
      : (typeof module.default === 'function'
        ? module.default
        : (typeof module.default?.activate === 'function' ? module.default.activate : null));
    const deactivateFn = typeof module.deactivate === 'function'
      ? module.deactivate
      : (typeof module.default?.deactivate === 'function' ? module.default.deactivate : null);

    const runtime = {
      manifest: record.manifest,
      module,
      deactivateFn,
      disposers: [],
      toolNames: new Set(),
      routeKeys: new Set(),
      ctx: null,
      cleaned: false,
    };
    runtime.ctx = createContext(record, runtime);
    try {
      if (typeof activateFn === 'function') await activateFn(runtime.ctx);
    } catch (error) {
      const message = `激活失败：${errorText(error)}`;
      await cleanupRuntime(runtime, { callDeactivate: true });
      runtimeErrors.set(id, { code: 'activate_failed', error: message });
      log('warn', `扩展 ${id} ${message}`);
      return { ok: false, code: 'activate_failed', error: message };
    }
    if (!isEnabled(id)) {
      await cleanupRuntime(runtime, { callDeactivate: true });
      return { ok: false, code: 'disabled', error: '扩展在激活过程中被停用' };
    }
    if (active.has(id)) {
      await cleanupRuntime(runtime, { callDeactivate: true });
      return { ok: true, already: true, id };
    }
    active.set(id, runtime);
    runtimeErrors.delete(id);
    log('info', `已启用扩展 ${record.manifest.name}（${id}）`);
    return {
      ok: true,
      id,
      manifest: publicManifest(record),
      tools: [...runtime.toolNames],
      routes: [...runtime.routeKeys],
    };
  }

  function activate(id) {
    const key = String(id ?? '');
    if (active.has(key)) return Promise.resolve({ ok: true, already: true, id: key });
    if (pending.has(key)) return pending.get(key);
    const task = activateInner(key).finally(() => {
      if (pending.get(key) === task) pending.delete(key);
    });
    pending.set(key, task);
    return task;
  }

  async function deactivate(id) {
    const key = String(id ?? '');
    const runtime = active.get(key);
    if (!runtime) return { ok: true, already: true, id: key };
    active.delete(key);
    await cleanupRuntime(runtime, { callDeactivate: true });
    log('info', `已停用扩展 ${key}`);
    return { ok: true, id: key };
  }

  async function enable(id) {
    scan();
    const key = String(id ?? '');
    if (!records.has(key)) throw new Error(`扩展不存在：${key}`);
    state.enabled[key] = true;
    writeState();
    runtimeErrors.delete(key);
    return activate(key);
  }

  async function disable(id) {
    scan();
    const key = String(id ?? '');
    if (!records.has(key)) throw new Error(`扩展不存在：${key}`);
    state.enabled[key] = false;
    writeState();
    runtimeErrors.delete(key);
    return deactivate(key);
  }

  async function reload(id) {
    scan();
    const key = String(id ?? '');
    if (!records.has(key)) throw new Error(`扩展不存在：${key}`);
    const wasEnabled = isEnabled(key);
    if (active.has(key)) await deactivate(key);
    if (!wasEnabled) {
      return { ok: true, id: key, enabled: false, active: false, reloaded: false };
    }
    runtimeErrors.delete(key);
    const result = await activate(key);
    return {
      ...result,
      id: key,
      enabled: true,
      reloaded: Boolean(result.ok),
      ...(result.ok ? { active: true } : { active: false }),
    };
  }

  async function activateEnabled() {
    scan();
    const results = [];
    for (const record of records.values()) {
      const id = record.manifest.id;
      if (!isEnabled(id)) continue;
      results.push({ id, ...(await activate(id)) });
    }
    return results;
  }

  async function deactivateAll() {
    for (const id of [...active.keys()]) await deactivate(id);
  }

  async function callTool(name, args = {}) {
    const key = String(name ?? '').trim();
    const entry = tools.get(key);
    if (!entry) return { ok: false, code: 'unknown_tool', error: `未知工具：${key}` };
    try {
      return await entry.handler(args ?? {}, {
        toolName: key,
        extensionId: entry.extensionId,
        callTool,
      });
    } catch (error) {
      log('warn', `扩展 ${entry.extensionId} 工具 ${key} 执行失败：${errorText(error)}`);
      return {
        ok: false,
        code: 'tool_error',
        extensionId: entry.extensionId,
        error: `工具执行失败：${errorText(error)}`,
      };
    }
  }

  function listTools() {
    return [...tools.values()].map((entry) => ({
      name: entry.name,
      description: entry.description,
      extensionId: entry.extensionId,
      ...(entry.inputSchema ? { inputSchema: entry.inputSchema } : {}),
    }));
  }

  function listRoutes() {
    return [...routes.values()].map((entry) => ({
      extensionId: entry.extensionId,
      method: entry.method,
      path: entry.path,
    }));
  }

  function getRoute(extensionId, method, routePath) {
    let methodValue = method;
    let pathValue = routePath;
    if (extensionId && typeof extensionId === 'object') {
      methodValue = extensionId.method;
      pathValue = extensionId.path;
      extensionId = extensionId.extensionId;
    }
    const normalizedMethod = String(methodValue ?? '').trim().toUpperCase();
    let normalizedPath = String(pathValue ?? '').trim();
    if (!normalizedPath.startsWith('/')) normalizedPath = `/${normalizedPath}`;
    const entry = routes.get(`${normalizedMethod} ${normalizedPath}`);
    if (!entry) return null;
    if (extensionId !== undefined && extensionId !== null && entry.extensionId !== String(extensionId)) return null;
    return { ...entry };
  }

  async function dispose() {
    await deactivateAll();
  }

  scan();

  return {
    scan,
    list,
    get,
    getErrors,
    getExtensionsDir,
    getStateFile: () => stateFile,
    enable,
    disable,
    setEnabled: (id, enabled) => (enabled ? enable(id) : disable(id)),
    isEnabled,
    activate,
    deactivate,
    reload,
    activateEnabled,
    deactivateAll,
    dispose,
    getConfig,
    setConfig,
    listTools,
    callTool,
    getTool: (name) => listTools().find((item) => item.name === String(name ?? '').trim()) || null,
    listRoutes,
    getRoute,
    emit,
  };
}

export default createExtensionHost;
