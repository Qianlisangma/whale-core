// 鲸小汐核心 · SnowLuma 本机进程自启动。
//
// 目标：DSH 宿主加载 whale-core 时，若核心设置 snowluma.autostart=true 且 SnowLuma 尚未运行，
// 就按 SnowLuma 自己的启动方式（随包 node.exe + index.mjs）在后台拉起它；已经在运行则跳过，
// 不重复开第二个实例，也不读取/复制任何 QQ 令牌或 OneBot 配置。
//
// 行为约定：
//   - 只在宿主运行时的 start() 阶段（startSchedulers=true）或设置热开启时触发；
//   - 探测 SnowLuma WebUI（默认 http://127.0.0.1:5099/，读取其 config/runtime.json）确认已就绪；
//   - 拉起后以 detach + 日志文件运行，DSH/插件退出时【不】结束 SnowLuma（与本地语音 autostart 一致）；
//   - 设置关闭只影响下次启动/下次触发，不会杀掉正在运行的 SnowLuma；
//   - 使用 <dataDir>/state/snowluma-autostart.lock 防止多个核心实例同时拉起；
//   - 所有外部副作用依赖都可注入，测试不启动真实进程。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { spawn } from 'node:child_process';
import { DEFAULT_SNOWLUMA_DIRS } from '../../paths.js';

export const SNOWLUMA_STARTUP_TIMEOUT_MS = 60_000;
export const SNOWLUMA_POLL_INTERVAL_MS = 500;
export const SNOWLUMA_PROBE_TIMEOUT_MS = 800;
const DEFAULT_WEBUI_PORT = 5099;
const DEFAULT_WEBUI_HOST = '127.0.0.1';
const PROBE_BODY_LIMIT = 32 * 1024;

function isFile(fsx, file) {
  try {
    const st = fsx.statSync(file);
    return !!(st && st.isFile());
  } catch {
    return false;
  }
}

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function expandHome(raw, home) {
  const value = String(raw || '');
  if (!value) return '';
  if (value === '~') return home;
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(home, value.slice(2));
  return value;
}

function readJsonFile(fsx, file) {
  try {
    return JSON.parse(fsx.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function processExists(pid) {
  const id = Number(pid);
  if (!Number.isInteger(id) || id <= 0) return false;
  if (id === process.pid) return true;
  try {
    process.kill(id, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

/** 解析 SnowLuma 安装目录：显式 snowluma.dir / SNOWLUMA_DIR > ~/SnowLuma2 > ~/SnowLuma。 */
export function resolveSnowLumaInstallDir({
  rawDir = '',
  home = os.homedir(),
  env = process.env,
  fsImpl = fs,
} = {}) {
  const fsx = { ...fs, ...(fsImpl || {}) };
  const configured = cleanString(rawDir) || cleanString(env?.SNOWLUMA_DIR);
  if (configured) return path.resolve(expandHome(configured, home));
  const candidates = [
    ...DEFAULT_SNOWLUMA_DIRS.map((d) => path.resolve(d)),
    path.join(home, 'SnowLuma2'),
    path.join(home, 'SnowLuma'),
  ];
  for (const candidate of candidates) {
    if (isFile(fsx, path.join(candidate, 'index.mjs'))) return path.resolve(candidate);
  }
  return path.resolve(candidates[0]);
}

/** 解析 SnowLuma WebUI 探测地址；只读其 config/runtime.json，默认 127.0.0.1:5099。 */
export function resolveSnowLumaEndpoint(dir, { env = process.env, fsImpl = fs, home = os.homedir() } = {}) {
  const fsx = { ...fs, ...(fsImpl || {}) };
  const root = path.resolve(expandHome(String(dir || ''), home));
  const runtimeCfg = readJsonFile(fsx, path.join(root, 'config', 'runtime.json'));
  let host = cleanString(env?.SNOWLUMA_WEBUI_HOST) || cleanString(runtimeCfg?.webuiHost) || DEFAULT_WEBUI_HOST;
  if (host === '0.0.0.0' || host === '::' || host === '[::]') host = '127.0.0.1';
  let port = Number(env?.SNOWLUMA_WEBUI_PORT || runtimeCfg?.webuiPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) port = DEFAULT_WEBUI_PORT;
  const tls = runtimeCfg?.webuiTls?.enabled === true;
  const protocol = tls ? 'https:' : 'http:';
  const displayHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return { protocol, host, port, tls, url: `${protocol}//${displayHost}:${port}/` };
}

/**
 * 探测 SnowLuma WebUI：
 *   running   = HTTP 2xx/3xx 且正文含 SnowLuma；
 *   conflict  = 端口有 HTTP 响应但不是 SnowLuma；
 *   not_ready = 连不上/超时/5xx（可能尚未启动）。
 */
export function probeSnowLumaWebUi(endpoint, {
  timeoutMs = SNOWLUMA_PROBE_TIMEOUT_MS,
  httpImpl = http,
  httpsImpl = https,
} = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let req = null;
    let timer = null;
    const finish = (state, detail = '') => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { req?.destroy?.(); } catch {}
      resolve({ state, ...(detail ? { detail } : {}) });
    };
    timer = setTimeout(() => finish('not_ready'), Math.max(50, Number(timeoutMs) || SNOWLUMA_PROBE_TIMEOUT_MS));
    timer.unref?.();
    try {
      const mod = endpoint.protocol === 'https:' ? httpsImpl : httpImpl;
      const options = {
        hostname: endpoint.host,
        port: endpoint.port,
        path: '/',
        method: 'GET',
        headers: { accept: 'text/html,application/json;q=0.9,*/*;q=0.8', connection: 'close' },
      };
      if (endpoint.protocol === 'https:') options.rejectUnauthorized = false;
      req = mod.get(options, (res) => {
        let body = '';
        let bytes = 0;
        res.setEncoding?.('utf8');
        res.on('data', (chunk) => {
          if (bytes >= PROBE_BODY_LIMIT) return;
          const text = String(chunk);
          const room = PROBE_BODY_LIMIT - bytes;
          const part = text.slice(0, room);
          body += part;
          bytes += Buffer.byteLength(part, 'utf8');
        });
        res.on('end', () => {
          const code = Number(res.statusCode) || 0;
          if (code >= 200 && code < 400 && /snowluma/i.test(body)) return finish('running');
          if (code >= 200 && code < 500) {
            return finish('conflict', `端口 ${endpoint.port} 已被其他服务占用（HTTP ${code}，不是 SnowLuma）`);
          }
          finish('not_ready');
        });
        res.on('error', () => finish('not_ready'));
      });
      req.on('error', () => finish('not_ready'));
    } catch {
      finish('not_ready');
    }
  });
}

/**
 * 创建 SnowLuma 自启动器。
 * @param {object} options
 * @param {string} options.dataDir whale-core 数据目录（锁与启动日志写这里）
 * @param {() => object} [options.getConfig] 读取最新核心配置
 * @param {object} [options.env] 环境变量快照
 * @param {string} [options.home] 用户目录
 * @param {object} [options.logger]
 * @param {object} [options.fsImpl] 文件系统注入（测试）
 * @param {Function} [options.spawnImpl] child_process.spawn 注入（测试）
 * @param {(endpoint:object) => Promise<{state:string,detail?:string}>} [options.probeImpl]
 * @param {(ms:number) => Promise<void>} [options.sleepImpl]
 * @param {() => number} [options.now]
 * @param {number} [options.startupTimeoutMs]
 * @param {number} [options.pollIntervalMs]
 * @param {number} [options.lockStaleMs]
 */
export function createSnowLumaLauncher({
  dataDir,
  getConfig = () => ({}),
  env = process.env,
  home = os.homedir(),
  logger = null,
  fsImpl = fs,
  spawnImpl = spawn,
  probeImpl = null,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
  startupTimeoutMs = SNOWLUMA_STARTUP_TIMEOUT_MS,
  pollIntervalMs = SNOWLUMA_POLL_INTERVAL_MS,
  lockStaleMs = Math.max(120_000, startupTimeoutMs * 2),
} = {}) {
  if (!dataDir) throw new Error('createSnowLumaLauncher 需要 dataDir');
  const root = path.resolve(String(dataDir));
  const fsx = { ...fs, ...(fsImpl || {}) };
  const stateDir = path.join(root, 'state');
  const logsDir = path.join(root, 'logs');
  const lockPath = path.join(stateDir, 'snowluma-autostart.lock');
  const outLog = path.join(logsDir, 'snowluma-autostart.out.log');
  const errLog = path.join(logsDir, 'snowluma-autostart.err.log');
  const timeoutMs = Number.isFinite(Number(startupTimeoutMs)) && Number(startupTimeoutMs) > 0
    ? Number(startupTimeoutMs) : SNOWLUMA_STARTUP_TIMEOUT_MS;
  const pollMs = Number.isFinite(Number(pollIntervalMs)) && Number(pollIntervalMs) > 0
    ? Number(pollIntervalMs) : SNOWLUMA_POLL_INTERVAL_MS;
  const staleMs = Number.isFinite(Number(lockStaleMs)) && Number(lockStaleMs) > 0 ? Number(lockStaleMs) : 120_000;
  const clock = () => {
    try {
      const v = Number(typeof now === 'function' ? now() : now);
      return Number.isFinite(v) ? v : Date.now();
    } catch {
      return Date.now();
    }
  };

  let state = 'idle';
  let running = false;
  let launchedByCore = false;
  let pid = null;
  let lastError = null;
  let lastCheckedAt = 0;
  let inflight = null;

  function log(level, msg) {
    try {
      const fn = logger?.[level] || logger?.log;
      if (typeof fn === 'function') fn.call(logger, `[snowluma] ${msg}`);
    } catch {}
  }

  function readConfig() {
    let raw = {};
    try { raw = typeof getConfig === 'function' ? getConfig() : {}; } catch { raw = {}; }
    const section = raw && typeof raw === 'object' && raw.snowluma && typeof raw.snowluma === 'object'
      ? raw.snowluma : {};
    return { autostart: section.autostart === true, dir: cleanString(section.dir) };
  }

  function resolveDir(rawDir) {
    return resolveSnowLumaInstallDir({ rawDir, home, env, fsImpl: fsx });
  }

  function resolveEndpoint(dir) {
    return resolveSnowLumaEndpoint(dir, { env, fsImpl: fsx, home });
  }

  function endpointProbe(endpoint) {
    if (typeof probeImpl === 'function') return Promise.resolve(probeImpl(endpoint));
    return probeSnowLumaWebUi(endpoint);
  }

  function getStatus() {
    const cfg = readConfig();
    const dir = resolveDir(cfg.dir);
    const endpoint = resolveEndpoint(dir);
    const active = Boolean(inflight);
    let shownState = state;
    if (active) shownState = 'starting';
    else if (!cfg.autostart && !running) shownState = 'disabled';
    return {
      configured: cfg.autostart,
      autostart: cfg.autostart,
      dir,
      webuiUrl: endpoint.url,
      running,
      state: shownState,
      starting: active,
      launchedByCore: running ? launchedByCore : false,
      pid: running ? pid : null,
      lastError: lastError || null,
      lastCheckedAt,
      logFile: outLog,
      errorLogFile: errLog,
    };
  }

  function readLock() {
    return readJsonFile(fsx, lockPath);
  }

  function tryCreateLock(token) {
    let fd;
    try {
      fsx.mkdirSync(stateDir, { recursive: true });
    } catch (e) {
      return { ok: false, error: e };
    }
    try {
      fd = fsx.openSync(lockPath, 'wx');
      fsx.writeSync(fd, JSON.stringify({ pid: process.pid, token, at: clock() }));
      return { ok: true, token };
    } catch (e) {
      if (e?.code === 'EEXIST') return { ok: false, exists: true };
      return { ok: false, error: e };
    } finally {
      if (fd !== undefined) { try { fsx.closeSync(fd); } catch {} }
    }
  }

  function acquireLock() {
    const token = `${process.pid}-${clock()}-${Math.random().toString(36).slice(2)}`;
    let out = tryCreateLock(token);
    if (out.ok) return out;
    if (!out.exists) return { ok: false, reason: 'lock_error', error: String(out.error?.message || out.error || '无法创建锁文件') };
    const info = readLock();
    const at = Number(info?.at);
    const age = clock() - at;
    const fresh = Number.isFinite(at) && age > -60_000 && age < staleMs;
    const holderPid = Number(info?.pid);
    const holderAlive = Number.isInteger(holderPid) && holderPid > 0 ? processExists(holderPid) : true;
    if (fresh && holderAlive) {
      return { ok: false, reason: 'busy', holderPid: Number(info?.pid) || null };
    }
    try { fsx.unlinkSync(lockPath); } catch {}
    out = tryCreateLock(token);
    if (out.ok) return out;
    if (out.exists) {
      const holder = readLock();
      return { ok: false, reason: 'busy', holderPid: Number(holder?.pid) || null };
    }
    return { ok: false, reason: 'lock_error', error: String(out.error?.message || out.error || '无法创建锁文件') };
  }

  function releaseLock(token) {
    try {
      const info = readLock();
      if (info?.token === token) fsx.unlinkSync(lockPath);
    } catch {}
  }

  function resolveNodeExecutable(dir) {
    const bundled = path.join(dir, process.platform === 'win32' ? 'node.exe' : 'node');
    if (isFile(fsx, bundled)) return bundled;
    const override = cleanString(env?.SNOWLUMA_NODE);
    if (override) return path.resolve(expandHome(override, home));
    return process.platform === 'win32' ? 'node.exe' : 'node';
  }

  function buildChildEnv() {
    const merged = { ...process.env, ...(env && typeof env === 'object' ? env : {}) };
    // 有 SNOWLUMA_UPDATE_ROOT 会让 SnowLuma 进入内部子进程模式；由它的更新包装器自己设置。
    delete merged.SNOWLUMA_UPDATE_ROOT;
    // 本机 SnowLuma 的 config/runtime.json 目前 hookAutoLoad=false；若只拉起进程、不自动挂载 QQ，
    // 用户在开机时仍要手动打开控制台点“加载”。用 SnowLuma 官方支持的按次启动环境变量启用自动挂载，
    // 不修改 SnowLuma 自己的任何配置文件；若环境里已显式指定该变量则尊重原值。
    if (!cleanString(merged.SNOWLUMA_HOOK_AUTOLOAD)) merged.SNOWLUMA_HOOK_AUTOLOAD = '1';
    return merged;
  }

  function fail(code, error, extra = {}) {
    state = code;
    running = false;
    launchedByCore = false;
    pid = null;
    lastError = String(error || code);
    lastCheckedAt = clock();
    log('warn', `SnowLuma 自动启动失败（${code}）：${lastError}`);
    return { ok: false, status: code, code, error: lastError, ...extra };
  }

  async function runEnsure(reason = 'autostart') {
    const cfg = readConfig();
    if (!cfg.autostart) {
      state = 'disabled';
      lastError = null;
      lastCheckedAt = clock();
      return { ok: true, status: 'disabled', running, launched: false, message: '未开启启动 DSH 时自启动 SnowLuma' };
    }
    const dir = resolveDir(cfg.dir);
    const endpoint = resolveEndpoint(dir);
    const indexPath = path.join(dir, 'index.mjs');
    if (!isFile(fsx, indexPath)) {
      state = 'missing_install';
      return fail('missing_install', `找不到 SnowLuma（${indexPath}）；请在「鲸小汐核心 → SnowLuma」里填写正确的安装目录`, { dir, url: endpoint.url });
    }

    // 先看是否已经在运行，避免重复拉起。
    let probe = await endpointProbe(endpoint);
    if (probe?.state === 'running') {
      state = 'running';
      running = true;
      lastError = null;
      lastCheckedAt = clock();
      log('info', `SnowLuma 已在运行（${endpoint.url}），跳过重复启动`);
      return { ok: true, status: 'already_running', running: true, launched: false, dir, url: endpoint.url };
    }
    if (probe?.state === 'conflict') {
      state = 'port_conflict';
      return fail('port_conflict', probe.detail || `SnowLuma WebUI 端口 ${endpoint.port} 被其他服务占用`, { dir, url: endpoint.url });
    }

    const lock = acquireLock();
    if (!lock.ok) {
      if (lock.reason === 'busy') {
        state = 'starting';
        lastCheckedAt = clock();
        log('info', `另一个核心进程正在启动 SnowLuma${lock.holderPid ? `（pid=${lock.holderPid}）` : ''}，本次跳过`);
        return { ok: false, status: 'lock_busy', code: 'lock_busy', running: false, dir, url: endpoint.url, error: '另一个核心进程正在启动 SnowLuma' };
      }
      return fail('lock_failed', lock.error || '无法创建自启动锁', { dir, url: endpoint.url });
    }

    let outFd;
    let errFd;
    try {
      // 拿到锁后再探测一次，处理两个实例同时看到“未运行”的竞态。
      probe = await endpointProbe(endpoint);
      if (probe?.state === 'running') {
        state = 'running';
        running = true;
        lastError = null;
        lastCheckedAt = clock();
        log('info', `SnowLuma 已在运行（${endpoint.url}），跳过重复启动`);
        return { ok: true, status: 'already_running', running: true, launched: false, dir, url: endpoint.url };
      }
      if (probe?.state === 'conflict') {
        state = 'port_conflict';
        return fail('port_conflict', probe.detail || `SnowLuma WebUI 端口 ${endpoint.port} 被其他服务占用`, { dir, url: endpoint.url });
      }

      try {
        fsx.mkdirSync(logsDir, { recursive: true });
        outFd = fsx.openSync(outLog, 'a');
        errFd = fsx.openSync(errLog, 'a');
        try {
          fsx.writeSync(outFd, `\n[${new Date(clock()).toISOString()}] whale-core ${reason}：启动 SnowLuma (${dir})\n`);
        } catch {}
      } catch (e) {
        return fail('log_open_failed', `无法写入 SnowLuma 启动日志：${e?.message || e}`, { dir, url: endpoint.url });
      }

      const nodeExe = resolveNodeExecutable(dir);
      let child;
      state = 'starting';
      lastError = null;
      lastCheckedAt = clock();
      log('info', `正在启动 SnowLuma：${nodeExe} ${indexPath}${reason && reason !== 'autostart' ? `（${reason}）` : ''}`);
      try {
        child = spawnImpl(nodeExe, [indexPath], {
          cwd: dir,
          env: buildChildEnv(),
          detached: true,
          windowsHide: true,
          stdio: ['ignore', outFd, errFd],
        });
      } catch (e) {
        return fail('spawn_failed', `无法启动 SnowLuma：${e?.message || e}`, { dir, url: endpoint.url });
      } finally {
        for (const fd of [outFd, errFd]) {
          if (fd !== undefined) { try { fsx.closeSync(fd); } catch {} }
        }
        outFd = undefined;
        errFd = undefined;
      }

      let spawnError = null;
      let exitInfo = null;
      pid = Number(child?.pid) || null;
      launchedByCore = true;
      try {
        child?.once?.('error', (e) => { spawnError = e; });
        child?.once?.('exit', (code, signal) => { exitInfo = { code: code ?? null, signal: signal ?? null }; });
        child?.unref?.();
      } catch {}

      const deadline = clock() + timeoutMs;
      while (true) {
        if (spawnError) {
          return fail('spawn_failed', `无法启动 SnowLuma：${spawnError?.message || spawnError}`, { dir, url: endpoint.url });
        }
        if (exitInfo) {
          return fail('exited', `SnowLuma 在就绪前退出（code=${exitInfo.code ?? '-'}，signal=${exitInfo.signal ?? '-'}）；日志：${errLog}`, { dir, url: endpoint.url });
        }
        probe = await endpointProbe(endpoint);
        if (probe?.state === 'running') {
          state = 'running';
          running = true;
          launchedByCore = true;
          lastError = null;
          lastCheckedAt = clock();
          log('info', `SnowLuma 启动成功（pid=${pid ?? '?'}，${endpoint.url}）`);
          return { ok: true, status: 'started', running: true, launched: true, pid, dir, url: endpoint.url };
        }
        if (probe?.state === 'conflict') {
          return fail('port_conflict', probe.detail || `SnowLuma WebUI 端口 ${endpoint.port} 被其他服务占用`, { dir, url: endpoint.url });
        }
        if (clock() >= deadline) {
          return fail('start_timeout', `SnowLuma 在 ${Math.max(1, Math.round(timeoutMs / 1000))} 秒内未就绪；日志：${outLog} / ${errLog}`, { dir, url: endpoint.url });
        }
        await Promise.resolve(sleepImpl(pollMs));
      }
    } finally {
      if (outFd !== undefined) { try { fsx.closeSync(outFd); } catch {} }
      if (errFd !== undefined) { try { fsx.closeSync(errFd); } catch {} }
      releaseLock(lock.token);
    }
  }

  /** 确保 SnowLuma 已启动；同一实例并发调用共享同一个 Promise，不会重复 spawn。 */
  function ensureRunning(opts = {}) {
    if (inflight) return inflight;
    const reason = cleanString(opts?.reason) || 'autostart';
    inflight = (async () => {
      try {
        return await runEnsure(reason);
      } catch (e) {
        return fail('internal_error', `SnowLuma 自动启动异常：${e?.message || e}`);
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  /** 主动刷新一次实时状态（不改配置、不启动进程）。 */
  async function refreshStatus() {
    if (inflight) return getStatus();
    const cfg = readConfig();
    const dir = resolveDir(cfg.dir);
    const endpoint = resolveEndpoint(dir);
    let probe = { state: 'not_ready' };
    try { probe = await endpointProbe(endpoint); } catch {}
    lastCheckedAt = clock();
    if (probe?.state === 'running') {
      running = true;
      state = 'running';
      lastError = null;
    } else if (probe?.state === 'conflict') {
      running = false;
      launchedByCore = false;
      pid = null;
      state = 'port_conflict';
      lastError = probe.detail || `SnowLuma WebUI 端口 ${endpoint.port} 被其他服务占用`;
    } else {
      running = false;
      launchedByCore = false;
      pid = null;
      if (!cfg.autostart) {
        state = 'disabled';
        lastError = null;
      } else if (['running', 'already_running', 'starting', 'idle', 'stopped'].includes(state)) {
        state = 'stopped';
        lastError = null;
      }
    }
    return getStatus();
  }

  return {
    ensureRunning,
    refreshStatus,
    getStatus,
    // 供测试/诊断使用
    _internals: { lockPath, outLog, errLog, resolveDir, resolveEndpoint },
  };
}
