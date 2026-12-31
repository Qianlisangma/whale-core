// 鲸小汐核心 · 本地语音包运行时（voxd + GPT-SoVITS 双进程管理）
//
// Copyright (c) 2026 Derpyu520 and qq-bridge / QSH contributors）改写而来，
// 重点沿用其 src/voice-packs.js 的本地包启停语义、状态字段、错误提示与日志方式：
//   - 语音包 = <packsDir>/voice-local（config.toml + run.bat / gsv.bat / stop.bat）
//   - voxd 入口 8765，GPT-SoVITS 声线引擎 9880；启动先拉引擎，再等 voxd；
//   - 状态由两个端口探活实时推导，不把“运行中”写死在状态文件里。
//
//   1. 8765 已在监听时仍会检查/补起 9880，而不是直接作为 already 成功返回；
//   2. 停止时同时确认 voxd 与 GPT-SoVITS 都退出，并会结束“还在热身、尚未监听”的引擎进程；
//   3. 本地包直接拉起等价于 run.bat / gsv.bat 的 Python 进程，避免 run.bat 在 9880
//      尚未监听时重复 start 一个 gsv.bat，也避免批处理 pause 挂住后台；
//   4. 直接从包内 config.toml 读取默认音色/端口（当前实际默认音色为 whale-girl），
//      拉起 voxd 时把 <包>/tools/bin 加进 PATH，使包内 ffmpeg 可用于 mp3/ogg；
//
// 本模块零第三方依赖，可在测试中注入 probePort / spawnImpl / killPort / fetchImpl / sleep。
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { wavDurationMs, looksJapanese } from './voice-tts.js';

export const LOCAL_PACK_ID = 'voice-local';
export const LOCAL_PACK_MANIFEST = Object.freeze({
  id: LOCAL_PACK_ID,
  name: '本地语音包',
  version: '1.0.0',
  startScript: 'run.bat',
  stopScript: 'stop.bat',
  engineScript: 'gsv.bat',
  enginePort: 9880,
  engineWarmupHint: '声线引擎正在加载模型，加载完成前试听会失败，稍等再试',
  description: '本机 voxd + GPT-SoVITS 本地声线；离线可用，不接云端。',
});

export const DEFAULT_VOXD_PORT = 8765;
export const DEFAULT_ENGINE_PORT = 9880;
export const DEFAULT_PREVIEW_TEXT = '主人，鲸小汐的声音回来啦，听得见吗？';

// 常见本地音色的展示名；语音包里的 voice.json 若写了 label 则优先用它的 label。
const VOICE_LABELS = Object.freeze({
  'whale-girl': '鲸鱼娘·汐汐',
  'loli12-gsv': 'age12（本地微调）',
  huayan: '华言（Piper）',
});

const START_TIMEOUT_MS = 60_000;
const START_POLL_MS = 1_000;
const PREVIEW_TIMEOUT_MS = 60_000;
const PORT_PROBE_TIMEOUT_MS = 300;
const STOP_ATTEMPTS = 10;
const STOP_INTERVAL_MS = 500;

const STATE_LABELS = Object.freeze({
  online: '在线',
  warming: '热身中',
  starting: '启动中',
  stopping: '关闭中',
  offline: '待机',
  missing_pack: '未装',
});

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function fail(code, error, extra = {}) {
  return { ok: false, code, error, ...extra };
}

function firstString(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

function parseTomlScalar(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (s.startsWith('"')) {
    const m = /^"((?:\\.|[^"\\])*)"/.exec(s);
    if (!m) return '';
    return m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  if (s.startsWith("'")) {
    const m = /^'([^']*)'/.exec(s);
    return m ? m[1] : '';
  }
  return s.replace(/\s+#.*$/, '').replace(/[;#].*$/, '').trim();
}

/**
 * 读取本地语音包 config.toml 里运行需要的少量字段（只读、不执行、不输出 token）。
 * 不引第三方 TOML 解析器：只解析 [server]/[engine]/[voice]/[ffmpeg] 的简单标量。
 */
export function parseVoicePackConfigText(text) {
  const out = {
    server: { host: '', port: 0, token: '' },
    engine: { primary: '', gsvUrl: '', gsvPort: 0 },
    voice: { default: '' },
    ffmpegPath: '',
  };
  let section = '';
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const sec = /^\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
    if (sec) { section = sec[1].trim().toLowerCase(); continue; }
    const m = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/.exec(line);
    if (!m) continue;
    const key = m[1].trim();
    const value = parseTomlScalar(m[2]);
    if (section === 'server') {
      if (key === 'host') out.server.host = value;
      else if (key === 'port') {
        const n = Number(value);
        if (Number.isInteger(n) && n >= 1 && n <= 65535) out.server.port = n;
      } else if (key === 'token') out.server.token = value;
    } else if (section === 'engine') {
      if (key === 'primary') out.engine.primary = value.toLowerCase();
      else if (key === 'gsv_url') {
        out.engine.gsvUrl = value;
        try {
          const u = new URL(value);
          const n = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
          if (Number.isInteger(n) && n >= 1 && n <= 65535) out.engine.gsvPort = n;
        } catch {}
      }
    } else if (section === 'voice') {
      if (key === 'default') out.voice.default = value;
    } else if (section === 'ffmpeg') {
      if (key === 'path') out.ffmpegPath = value;
    }
  }
  return out;
}

function formatHost(host) {
  const h = String(host || '127.0.0.1').trim();
  if (h.includes(':') && !h.startsWith('[')) return `[${h}]`;
  return h;
}

function probeHost(host) {
  const h = String(host || '127.0.0.1').trim();
  if (!h || h === '0.0.0.0' || h === '::') return '127.0.0.1';
  return h;
}

/** 默认 TCP 探活：300ms 超时，不发送任何应用层数据。 */
export function tcpProbePort(host, port, timeoutMs = PORT_PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      resolve(!!ok);
    };
    let sock;
    try {
      sock = net.connect({ host: probeHost(host), port: Number(port) });
    } catch {
      resolve(false);
      return;
    }
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

/** 只结束占用指定端口且进程名为 python/pythonw 的进程，避免误杀其他程序。 */
function defaultKillPort(port) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve({ ok: false, killed: false, reason: 'unsupported_platform' });
      return;
    }
    const script = [
      '$ErrorActionPreference="SilentlyContinue";',
      `$c = Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen | Select-Object -First 1;`,
      'if (-not $c) { Write-Output "NONE"; exit 0 };',
      '$p = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue;',
      'if (-not $p) { Write-Output "NONE"; exit 0 };',
      'if ($p.ProcessName -eq "python" -or $p.ProcessName -eq "pythonw") { Stop-Process -Id $p.Id -Force; Write-Output ("KILLED " + $p.Id) }',
      'else { Write-Output ("REFUSED " + $p.ProcessName + " " + $p.Id) }',
    ].join(' ');
    let child;
    try {
      child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
        windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      resolve({ ok: false, killed: false, reason: 'spawn_failed' });
      return;
    }
    let out = '';
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, 6000);
    child.stdout?.on('data', (d) => { if (out.length < 512) out += String(d); });
    child.once('error', () => { clearTimeout(timer); resolve({ ok: false, killed: false, reason: 'spawn_failed' }); });
    child.once('exit', () => {
      clearTimeout(timer);
      const line = out.trim().split(/\r?\n/).pop() || '';
      if (line === 'NONE') return resolve({ ok: true, killed: false, already: true });
      if (line.startsWith('KILLED ')) return resolve({ ok: true, killed: true, pid: Number(line.slice(7)) || undefined });
      if (line.startsWith('REFUSED ')) {
        const parts = line.slice(8).trim().split(/\s+/);
        return resolve({ ok: false, killed: false, reason: 'unexpected_process', processName: parts[0] || '', pid: Number(parts[1]) || undefined });
      }
      resolve({ ok: false, killed: false, reason: 'unexpected_output', detail: line.slice(0, 200) });
    });
  });
}

/** 结束某次由本运行时拉起的子进程树（Windows 用 taskkill /T；其他平台退回 kill）。 */
function defaultTerminateTree(pid) {
  return new Promise((resolve) => {
    const id = Number(pid);
    if (!Number.isInteger(id) || id <= 0) { resolve(false); return; }
    if (process.platform !== 'win32') {
      try { process.kill(id, 'SIGTERM'); resolve(true); } catch { resolve(false); }
      return;
    }
    let child;
    try {
      child = spawn('taskkill', ['/PID', String(id), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } catch {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, 6000);
    child.once('error', () => { clearTimeout(timer); resolve(false); });
    child.once('exit', (code) => { clearTimeout(timer); resolve(code === 0); });
  });
}

function tailText(text, max = 1200) {
  const s = String(text ?? '').trim();
  return s.length > max ? s.slice(s.length - max) : s;
}

function readSmallFile(fsx, file, maxBytes = 512 * 1024) {
  try {
    const st = fsx.statSync(file);
    if (!st.isFile() || st.size > maxBytes) return '';
    return String(fsx.readFileSync(file, 'utf8'));
  } catch {
    return '';
  }
}

function existsFile(fsx, file) {
  try {
    const st = fsx.statSync(file);
    return !!(st && st.isFile());
  } catch {
    return false;
  }
}

function isRealDir(fsx, dir) {
  try {
    const st = fsx.lstatSync(dir);
    return !!st && !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function readInstalledVersion(fsx, packsRoot) {
  try {
    const raw = JSON.parse(readSmallFile(fsx, path.join(packsRoot, 'installed.json'), 128 * 1024) || '{}');
    const ver = raw?.packs?.[LOCAL_PACK_ID]?.version;
    return typeof ver === 'string' && ver.trim() ? ver.trim().slice(0, 32) : '';
  } catch {
    return '';
  }
}

function readVoices(fsx, packDir) {
  const root = path.join(packDir, 'voices');
  let names = [];
  try {
    names = fsx.readdirSync(root).map(String).filter((n) => n && !n.startsWith('.')).sort();
  } catch {
    names = [];
  }
  const out = [];
  for (const name of names) {
    let meta = {};
    try {
      const raw = JSON.parse(readSmallFile(fsx, path.join(root, name, 'voice.json'), 64 * 1024) || '{}');
      if (isPlainObject(raw)) meta = raw;
    } catch {}
    const engine = typeof meta.engine === 'string' ? meta.engine.toLowerCase() : '';
    // 本地包只展示本地可用的声线；云端声线不属于“本地语音”。
    if (engine === 'cloud') continue;
    const label = typeof meta.label === 'string' && meta.label.trim() ? meta.label.trim() : (VOICE_LABELS[name] || name);
    const desc = typeof meta.desc === 'string' ? meta.desc.trim() : '';
    const character = typeof meta.character === 'string' && meta.character.trim() ? meta.character.trim() : '';
    out.push({
      id: name, label,
      ...(desc ? { desc } : {}),
      ...(engine ? { engine } : {}),
      ...(character ? { character } : {}),
    });
  }
  return out;
}

// ── 模型（引擎）清单 ─────────────────────────────────────────────────────────
// 语音包根目录的 engines.json 描述「可切换的本地模型」；老语音包没有这个文件时，
// 按 config.toml [engine].primary 兜底成单个 gsv 引擎，行为与之前逐字段一致。
const ENGINE_DEFAULTS = Object.freeze({
  gsv: Object.freeze({
    id: 'gsv', label: 'GPT-SoVITS（本地微调）', kind: 'gsv', port: DEFAULT_ENGINE_PORT,
    vram: '3–4 GB', warmupSec: 40, readyTimeoutSec: 120, desc: '',
    caps: { clone: true, instruct: false, emotion: false },
  }),
  indextts: Object.freeze({
    id: 'indextts', label: 'IndexTTS-2.5', kind: 'worker', port: 8767,
    script: 'scripts/indextts_worker.py', venv: '.venv-i25', modelDir: 'models/IndexTTS-2.5',
    vram: '约 6 GB', warmupSec: 46, readyTimeoutSec: 300, desc: '',
    caps: { clone: true, instruct: true, emotion: true },
  }),
});

function normalizeEngine(raw) {
  if (!isPlainObject(raw)) return null;
  const id = String(raw.id || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{0,31}$/.test(id)) return null;
  const base = ENGINE_DEFAULTS[id] || {};
  const baseCaps = base.caps || {};
  const kind = String(raw.kind || base.kind || 'worker').trim().toLowerCase();
  const portN = Number(raw.port);
  const port = Number.isInteger(portN) && portN >= 1 && portN <= 65535 ? portN : (base.port || 0);
  const warmupN = Number(raw.warmupSec);
  const warmupSec = Number.isFinite(warmupN) && warmupN >= 0 ? Math.round(warmupN) : (base.warmupSec || 0);
  const rtoN = Number(raw.readyTimeoutSec);
  const readyTimeoutSec = Number.isFinite(rtoN) && rtoN > 0 ? Math.round(rtoN) : (base.readyTimeoutSec || 300);
  const capsIn = isPlainObject(raw.caps) ? raw.caps : {};
  const pickCap = (k) => (capsIn[k] !== undefined ? !!capsIn[k] : !!baseCaps[k]);
  const str = (v, d) => (typeof v === 'string' && v.trim() ? v.trim() : d);
  return {
    id,
    label: str(raw.label, base.label || id).slice(0, 60),
    kind,
    port,
    script: str(raw.script, base.script || ''),
    venv: str(raw.venv, base.venv || ''),
    modelDir: str(raw.modelDir, base.modelDir || ''),
    vram: typeof raw.vram === 'string' ? raw.vram.slice(0, 40) : (base.vram || ''),
    desc: (typeof raw.desc === 'string' ? raw.desc.trim() : (base.desc || '')).slice(0, 300),
    warmupSec,
    readyTimeoutSec,
    caps: { clone: pickCap('clone'), instruct: pickCap('instruct'), emotion: pickCap('emotion') },
  };
}

function readEngines(fsx, packDir, parsed) {
  let list = [];
  const text = readSmallFile(fsx, path.join(packDir, 'engines.json'), 128 * 1024);
  if (text) {
    try {
      const j = JSON.parse(text);
      if (Array.isArray(j?.engines)) list = j.engines;
    } catch {}
  }
  const engines = [];
  for (const raw of list) {
    const e = normalizeEngine(raw);
    if (e && !engines.some((x) => x.id === e.id)) engines.push(e);
  }
  if (!engines.length) {
    const id = (parsed.engine.primary || 'gsv').toLowerCase();
    const base = ENGINE_DEFAULTS[id] || { ...ENGINE_DEFAULTS.indextts, id, label: id };
    engines.push({ ...base, caps: { ...base.caps } });
  }
  // gsv 端口以 config.toml 的 gsv_url 为准（老配置兼容）
  for (const e of engines) {
    if (e.kind === 'gsv' && parsed.engine.gsvPort) e.port = parsed.engine.gsvPort;
  }
  const want = (parsed.engine.primary || '').toLowerCase();
  const activeId = engines.some((e) => e.id === want) ? want : engines[0].id;
  return { engines, activeId };
}

/** 只改写 config.toml 里 [engine] 段的 primary（和 warmup），其它注释/配置原样保留。 */
export function rewriteVoicePackPrimary(text, engineId) {
  const id = String(engineId || '').trim().toLowerCase();
  const out = [];
  let section = '';
  let sawEngine = false;
  let sawPrimary = false;
  let engineHeaderAt = -1;
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    const sec = /^\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
    if (sec) {
      section = sec[1].trim().toLowerCase();
      if (section === 'engine' && !sawEngine) { sawEngine = true; engineHeaderAt = out.length; }
      out.push(rawLine);
      continue;
    }
    if (section === 'engine') {
      const m = /^([A-Za-z0-9_.-]+)\s*=/.exec(line);
      if (m) {
        const key = m[1].trim();
        if (key === 'primary') { out.push(`primary = "${id}"`); sawPrimary = true; continue; }
        if (key === 'warmup') { out.push(`warmup = ["${id}"]`); continue; }
      }
    }
    out.push(rawLine);
  }
  if (!sawPrimary) {
    if (sawEngine) out.splice(engineHeaderAt + 1, 0, `primary = "${id}"`);
    else out.unshift('[engine]', `primary = "${id}"`, '');
  }
  return out.join('\n');
}

function makeEnv(extra = {}) {
  const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONUNBUFFERED: '1' };
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
  if (extra.prependPath) {
    env[pathKey] = [extra.prependPath, env[pathKey] || ''].filter(Boolean).join(path.delimiter);
    delete extra.prependPath;
  }
  if (extra.pythonPath) {
    env.PYTHONPATH = [extra.pythonPath, env.PYTHONPATH || ''].filter(Boolean).join(path.delimiter);
    delete extra.pythonPath;
  }
  return { ...env, ...extra.env };
}

/**
 * 创建本地语音包运行时。
 * @param {object} options
 * @param {string} options.dataDir
 * @param {() => object} [options.getConfig] 返回最新归一化 voice 配置（createVoiceService 内部传入）
 * @param {object} [options.config] getConfig 缺省时的配置
 * @param {object} [options.logger]
 * @param {() => number} [options.now]
 * @param {Function} [options.fetchImpl]
 * @param {object} [options.fsImpl]
 * @param {Function} [options.spawnImpl]
 * @param {(host:string, port:number) => Promise<boolean>} [options.probePort]
 * @param {(port:number) => Promise<{ok:boolean,killed:boolean,...}>} [options.killPort]
 * @param {(pid:number) => Promise<boolean>} [options.terminateTree]
 * @param {(ms:number) => Promise<void>} [options.sleep]
 */
export function createLocalRuntime(options = {}) {
  const dataRoot = path.resolve(String(options.dataDir || ''));
  if (!options.dataDir) throw new Error('createLocalRuntime 需要 dataDir');
  const fsx = { ...fs, ...(options.fsImpl || {}) };
  const logger = options.logger || null;
  const clock = () => {
    try { const v = Number(typeof options.now === 'function' ? options.now() : Date.now()); return Number.isFinite(v) ? v : Date.now(); }
    catch { return Date.now(); }
  };
  const getConfig = () => {
    const raw = typeof options.getConfig === 'function' ? options.getConfig() : options.config;
    const voice = isPlainObject(raw) && isPlainObject(raw.voice) ? raw.voice : (isPlainObject(raw) ? raw : {});
    const local = isPlainObject(voice.local) ? voice.local : {};
    const tts = isPlainObject(voice.tts) ? voice.tts : {};
    return {
      packsDir: firstString(voice.packsDir) || 'state/voice/packs',
      host: firstString(local.host) || '127.0.0.1',
      port: Number.isInteger(Number(local.port)) && Number(local.port) >= 1 && Number(local.port) <= 65535 ? Number(local.port) : DEFAULT_VOXD_PORT,
      ttsVoice: firstString(tts.voice),
      ttsApiKey: firstString(tts.apiKey),
      maxChars: Number.isFinite(Number(tts.maxChars)) ? Math.max(1, Math.min(4000, Math.round(Number(tts.maxChars)))) : 300,
    };
  };
  const fetchFn = typeof options.fetchImpl === 'function'
    ? options.fetchImpl
    : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  const spawnImpl = typeof options.spawnImpl === 'function' ? options.spawnImpl : spawn;
  const probePortImpl = typeof options.probePort === 'function' ? options.probePort : (host, port) => tcpProbePort(host, port);
  const killPortImpl = typeof options.killPort === 'function' ? options.killPort : (port) => defaultKillPort(port);
  const terminateTreeImpl = typeof options.terminateTree === 'function' ? options.terminateTree : (pid) => defaultTerminateTree(pid);
  const sleepImpl = typeof options.sleep === 'function' ? options.sleep : (ms) => new Promise((r) => setTimeout(r, ms));
  const startTimeoutMs = Number.isFinite(Number(options.startTimeoutMs)) && Number(options.startTimeoutMs) > 0 ? Number(options.startTimeoutMs) : START_TIMEOUT_MS;
  const startPollMs = Number.isFinite(Number(options.pollIntervalMs)) && Number(options.pollIntervalMs) > 0 ? Number(options.pollIntervalMs) : START_POLL_MS;
  const previewTimeoutMs = Number.isFinite(Number(options.previewTimeoutMs)) && Number(options.previewTimeoutMs) > 0 ? Number(options.previewTimeoutMs) : PREVIEW_TIMEOUT_MS;
  const stopAttempts = Number.isFinite(Number(options.stopWaitAttempts)) && Number(options.stopWaitAttempts) > 0 ? Math.round(Number(options.stopWaitAttempts)) : STOP_ATTEMPTS;
  const stopIntervalMs = Number.isFinite(Number(options.stopWaitIntervalMs)) && Number(options.stopWaitIntervalMs) > 0 ? Number(options.stopWaitIntervalMs) : STOP_INTERVAL_MS;

  const log = (level, msg) => {
    try {
      const fn = logger?.[level] || logger?.log;
      if (typeof fn === 'function') fn.call(logger, `[voice-local] ${msg}`);
    } catch {}
  };

  const operations = new Map(); // id → { kind, phase, startedAt, promise? }
  const children = new Map(); // id → { voxd?: childState, engine?: childState }
  const lastEngineErrors = new Map();

  function normalizeId(raw) {
    const id = raw === undefined || raw === null || raw === '' ? LOCAL_PACK_ID : String(raw).trim();
    return /^[a-z0-9][a-z0-9._-]{0,63}$/.test(id) ? id : '';
  }

  function resolvePaths(cfg = getConfig()) {
    const packsRoot = path.resolve(dataRoot, cfg.packsDir);
    const dir = path.join(packsRoot, LOCAL_PACK_ID);
    return { packsRoot, dir, logsDir: path.join(dataRoot, 'logs') };
  }

  function readPackInfo(cfg = getConfig()) {
    const paths = resolvePaths(cfg);
    const dirOk = isRealDir(fsx, paths.dir);
    const configFile = path.join(paths.dir, 'config.toml');
    const configExists = dirOk && existsFile(fsx, configFile);
    const parsed = configExists
      ? parseVoicePackConfigText(readSmallFile(fsx, configFile, 256 * 1024))
      : parseVoicePackConfigText('');
    const port = cfg.port || parsed.server.port || DEFAULT_VOXD_PORT;
    const { engines, activeId } = readEngines(fsx, paths.dir, parsed);
    const activeEngine = engines.find((e) => e.id === activeId) || engines[0];
    const enginePort = activeEngine ? (activeEngine.port || 0) : (parsed.engine.gsvPort || DEFAULT_ENGINE_PORT);
    const version = readInstalledVersion(fsx, paths.packsRoot) || LOCAL_PACK_MANIFEST.version;
    const voices = configExists ? readVoices(fsx, paths.dir) : [];
    // 默认音色的优先级：设置里的 tts.voice（语音管家/设置页所选）→ 语音包 config.toml 的 default → 首个本地音色。
    // 只有真实存在的本地声线才会被采用，避免把云端/已删除的音色误当成可选音色。
    const hasLocalVoice = (id) => !!id && voices.some((v) => v.id === id);
    const configuredVoice = firstString(cfg.ttsVoice);
    const packDefaultVoice = firstString(parsed.voice.default);
    const defaultVoice = (hasLocalVoice(configuredVoice) ? configuredVoice : '')
      || (hasLocalVoice(packDefaultVoice) ? packDefaultVoice : '')
      || (voices[0] ? voices[0].id : '')
      || configuredVoice || packDefaultVoice;
    return {
      id: LOCAL_PACK_ID,
      name: LOCAL_PACK_MANIFEST.name,
      version,
      dir: paths.dir,
      packsRoot: paths.packsRoot,
      logsDir: paths.logsDir,
      dirOk,
      configExists,
      port,
      enginePort,
      host: cfg.host || parsed.server.host || '127.0.0.1',
      token: parsed.server.token || '',
      primary: activeId,
      engines,
      activeModel: activeId,
      activeEngine,
      defaultVoice,
      voices,
      config: parsed,
    };
  }

  async function safeProbe(host, port) {
    if (!port) return null;
    try { return !!(await probePortImpl(host, port)); } catch { return false; }
  }

  function publicOperation(op) {
    if (!op) return null;
    return { kind: op.kind, phase: op.phase, startedAt: op.startedAt, elapsedMs: Math.max(0, clock() - op.startedAt) };
  }

  async function getStatus(idInput) {
    const id = normalizeId(idInput);
    if (!id) return fail('invalid_id', `语音包 id 不合法：${String(idInput)}`);
    if (id !== LOCAL_PACK_ID) return fail('pack_not_found', `当前只支持本地语音包 ${LOCAL_PACK_ID}，未知语音包：${id}`);
    const info = readPackInfo();
    const [portUp, engineUpRaw] = await Promise.all([
      safeProbe(info.host, info.port),
      info.enginePort ? safeProbe(info.host, info.enginePort) : Promise.resolve(null),
    ]);
    const running = !!portUp;
    const engineUp = info.enginePort ? !!engineUpRaw : null;
    const engine = info.activeEngine || null;
    let engineReady = null;
    if (info.enginePort) {
      engineReady = engine && engine.kind === 'worker'
        ? (engineUp ? await probeEngineHealth(info, engine) : false)
        : !!engineUp;
    }
    const installed = !!(info.configExists || running);
    if (engineUp) lastEngineErrors.delete(id);
    const op = operations.get(id) || null;
    let state;
    if (op) state = op.phase;
    else if (!installed) state = 'missing_pack';
    else if (running && info.enginePort && !engineReady) state = 'warming';
    else if (running && (engineReady || !info.enginePort)) state = 'online';
    else state = 'offline';
    const engineError = state === 'warming' ? (lastEngineErrors.get(id) || '') : '';
    const models = [];
    for (const e of info.engines || []) {
      const isActive = e.id === info.activeModel;
      const runningE = isActive ? !!engineUp : (e.port ? !!(await safeProbe(info.host, e.port)) : false);
      const specE = buildEngineSpec(info, e);
      let readyE = false;
      if (isActive) readyE = !!engineReady;
      else if (runningE) readyE = e.kind === 'worker' ? await probeEngineHealth(info, e) : true;
      models.push({
        id: e.id, label: e.label, desc: e.desc, kind: e.kind, port: e.port,
        vram: e.vram, warmupSec: e.warmupSec, caps: e.caps,
        active: isActive, installed: !!specE.ok, running: runningE, ready: readyE,
      });
    }
    const warmupHint = LOCAL_PACK_MANIFEST.engineWarmupHint;
    return {
      ok: true,
      id: LOCAL_PACK_ID,
      name: LOCAL_PACK_MANIFEST.name,
      version: info.version,
      port: info.port,
      enginePort: info.enginePort || null,
      installed,
      running,
      engineUp,
      engineReady,
      activeModel: info.activeModel || '',
      models,
      external: false,
      dir: info.configExists || running ? info.dir : null,
      state,
      operation: publicOperation(op),
      engineError,
      defaultVoice: info.defaultVoice || '',
      voices: info.voices,
      packsDir: info.packsRoot,
      configExists: info.configExists,
      engineWarmupHint: warmupHint,
    };
  }

  async function listPacks() {
    const cfg = getConfig();
    const paths = resolvePaths(cfg);
    const pack = await getStatus(LOCAL_PACK_ID);
    return { ok: true, packsDir: paths.packsRoot, packs: [pack] };
  }

  async function getSummary() {
    const st = await getStatus(LOCAL_PACK_ID);
    if (!st.ok) return fail(st.code || 'status_failed', st.error || '语音状态读取失败');
    return {
      ok: true,
      state: st.state,
      label: STATE_LABELS[st.state] || '异常',
      online: st.state === 'online',
      installed: st.installed,
      running: st.running,
      engineUp: st.engineUp,
    };
  }

  function childAlive(state) {
    return !!(state && state.child && !state.exit && !state.spawnError);
  }

  function logFileFor(role) {
    return path.join(resolvePaths().logsDir, `voice-${role}.log`);
  }

  function ensureLogDir() {
    const dir = resolvePaths().logsDir;
    try { fsx.mkdirSync(dir, { recursive: true }); } catch {}
    return dir;
  }

  /** worker 类型引擎（如 IndexTTS）用 /health 200 + {ok:true} 表示加载完成；gsv 只看端口。 */
  async function probeEngineHealth(info, engine) {
    if (!engine || !engine.port) return true;
    if (engine.kind !== 'worker') return true;
    if (typeof fetchFn !== 'function') return false;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => { try { ctrl.abort(); } catch {} }, 1500);
      let res;
      try {
        res = await fetchFn(`http://${formatHost(info.host)}:${engine.port}/health`, { method: 'GET', signal: ctrl.signal });
      } finally { clearTimeout(timer); }
      if (!res || !res.ok) return false;
      let j = null;
      try { j = await res.json(); } catch {}
      return !!(isPlainObject(j) && j.ok === true);
    } catch {
      return false;
    }
  }

  function buildEngineSpec(info, engine = info.activeEngine) {
    const dir = info.dir;
    if (!engine) return fail('model_not_found', '语音包没有配置任何模型', {});
    if (engine.kind === 'gsv') {
      const py = process.platform === 'win32'
        ? path.join(dir, '.venv-gsv', 'Scripts', 'python.exe')
        : path.join(dir, '.venv-gsv', 'bin', 'python');
      const gsvRoot = path.join(dir, 'vendor', 'GPT-SoVITS', 'code');
      const api = path.join(gsvRoot, 'api_v2.py');
      const yaml = path.join(dir, 'logs', 'gsv', 'tts_infer.yaml');
      if (existsFile(fsx, py) && existsFile(fsx, api) && existsFile(fsx, yaml)) {
        const bind = info.host === 'localhost' ? '127.0.0.1' : info.host;
        return {
          ok: true,
          mode: 'direct',
          command: py,
          args: ['-s', 'api_v2.py', '-a', bind, '-p', String(engine.port || info.enginePort), '-c', yaml],
          cwd: gsvRoot,
          label: engine.label,
          env: makeEnv({
            prependPath: path.join(dir, 'tools', 'bin'),
            pythonPath: `${path.join(gsvRoot, 'GPT_SoVITS')}${path.delimiter}${gsvRoot}`,
          }),
        };
      }
      const bat = path.join(dir, LOCAL_PACK_MANIFEST.engineScript);
      if (process.platform === 'win32' && existsFile(fsx, bat)) {
        return {
          ok: true, mode: 'script', command: 'cmd', args: ['/c', bat], cwd: dir, label: engine.label,
          env: makeEnv({ prependPath: path.join(dir, 'tools', 'bin') }),
        };
      }
      return fail('pack_incomplete', `语音包缺少本地声线引擎启动文件（GPT-SoVITS 或 ${LOCAL_PACK_MANIFEST.engineScript}）`, {
        hint: '请重新导入完整的 voice-local 语音包，或检查包目录是否缺少 vendor/GPT-SoVITS。',
      });
    }
    if (engine.kind === 'worker') {
      const venv = engine.venv || '.venv-i25';
      const py = process.platform === 'win32'
        ? path.join(dir, venv, 'Scripts', 'python.exe')
        : path.join(dir, venv, 'bin', 'python');
      const scriptRel = engine.script || '';
      const script = path.join(dir, scriptRel);
      const modelDir = engine.modelDir ? path.join(dir, engine.modelDir) : '';
      const missing = [];
      if (!scriptRel || !existsFile(fsx, script)) missing.push(scriptRel || 'worker 脚本');
      if (!existsFile(fsx, py)) missing.push(venv);
      if (modelDir && !isRealDir(fsx, modelDir)) missing.push(engine.modelDir);
      if (!engine.port) missing.push('端口');
      if (missing.length) {
        return fail('model_not_installed', `${engine.label} 还没安装完整：缺少 ${missing.join('、')}`, {
          hint: `把 ${engine.label} 的权重（${engine.modelDir || 'models'}）、${venv} 和 ${scriptRel || 'worker 脚本'} 放进语音包目录后重试。`,
          missing,
        });
      }
      return {
        ok: true, mode: 'direct', command: py, label: engine.label,
        args: ['-u', String(scriptRel).replace(/\\/g, '/'), '--port', String(engine.port)],
        cwd: dir,
        env: makeEnv({ prependPath: path.join(dir, 'tools', 'bin') }),
      };
    }
    return fail('model_not_supported', `不支持的模型类型：${engine.kind}`, {});
  }

  function buildVoxdSpec(info) {
    const dir = info.dir;
    const py = process.platform === 'win32'
      ? path.join(dir, '.venv', 'Scripts', 'python.exe')
      : path.join(dir, '.venv', 'bin', 'python');
    if (existsFile(fsx, py)) {
      return {
        ok: true,
        mode: 'direct',
        command: py,
        // 直接以 -m voxd 启动（与 run.bat 最后一行等价）；--port 让设置页的 voice.local.port 生效。
        args: ['-u', '-m', 'voxd', '--config', 'config.toml', '--port', String(info.port)],
        cwd: dir,
        env: makeEnv({ prependPath: path.join(dir, 'tools', 'bin') }),
      };
    }
    const bat = path.join(dir, LOCAL_PACK_MANIFEST.startScript);
    if (process.platform === 'win32' && existsFile(fsx, bat)) {
      return {
        ok: true, mode: 'script', command: 'cmd', args: ['/c', bat], cwd: dir,
        env: makeEnv({ prependPath: path.join(dir, 'tools', 'bin') }),
      };
    }
    return fail('pack_incomplete', `语音包缺少 voxd Python 环境（${LOCAL_PACK_MANIFEST.startScript} 也不存在）`, {
      hint: '请重新导入完整的 voice-local 语音包，确认 .venv\\Scripts\\python.exe 存在。',
    });
  }

  function spawnTracked(id, role, spec) {
    ensureLogDir();
    const logFile = logFileFor(role);
    const label = spec.label || (role === 'engine' ? 'GPT-SoVITS' : 'voxd');
    try { fsx.writeFileSync(logFile, ''); } catch {}
    let fd = null;
    try { if (typeof fsx.openSync === 'function') fd = fsx.openSync(logFile, 'a'); } catch { fd = null; }
    let child;
    try {
      child = spawnImpl(spec.command, spec.args, {
        cwd: spec.cwd,
        env: spec.env,
        windowsHide: true,
        detached: false,
        stdio: ['ignore', fd === null ? 'ignore' : fd, fd === null ? 'ignore' : fd],
      });
    } catch (e) {
      try { if (fd !== null && fsx.closeSync) fsx.closeSync(fd); } catch {}
      return { ok: false, error: String(e?.message || e), logFile };
    }
    try { if (fd !== null && fsx.closeSync) fsx.closeSync(fd); } catch {}
    const state = { role, child, pid: Number(child?.pid) || 0, exit: null, spawnError: null, logFile, intentional: false };
    try {
      child.stdout?.on?.('data', () => {});
      child.stderr?.on?.('data', () => {});
    } catch {}
    child.once?.('error', (e) => {
      state.spawnError = String(e?.message || e);
      if (role === 'engine' && !state.intentional) {
        lastEngineErrors.set(id, `声线引擎 ${label} 启动失败：${state.spawnError}（日志：${logFile}）`);
      }
    });
    child.once?.('exit', (code, signal) => {
      state.exit = { code, signal, at: clock() };
      if (role === 'engine' && !state.intentional) {
        lastEngineErrors.set(id, `声线引擎 ${label} 已退出（exit ${code ?? signal ?? '未知'}），请查看日志：${logFile}`);
      }
    });
    try { child.unref?.(); } catch {}
    let bucket = children.get(id);
    if (!bucket) { bucket = {}; children.set(id, bucket); }
    bucket[role] = state;
    log('info', `已拉起 ${role} pid=${state.pid || '?'}（${spec.mode}）`);
    return { ok: true, state, logFile };
  }

  async function probeVoxdHealth(info) {
    if (typeof fetchFn !== 'function') return { ok: false };
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => { try { ctrl.abort(); } catch {} }, 1500);
      let res;
      try {
        res = await fetchFn(`http://${formatHost(info.host)}:${info.port}/v1/health`, { method: 'GET', signal: ctrl.signal });
      } finally { clearTimeout(timer); }
      if (!res || !res.ok) return { ok: false };
      let j = null;
      try { j = await res.json(); } catch {}
      if (isPlainObject(j) && j.ok === true && Array.isArray(j.engines)) return { ok: true, health: j };
      return { ok: false };
    } catch {
      return { ok: false };
    }
  }

  async function waitPortClosed(host, port) {
    for (let i = 0; i < stopAttempts; i += 1) {
      if (!(await safeProbe(host, port))) return true;
      await sleepImpl(stopIntervalMs);
    }
    return !(await safeProbe(host, port));
  }

  async function ensureEngine(id, info, tracked, allowSpawn) {
    if (!info.enginePort) return { ok: true, started: false, up: null };
    if (await safeProbe(info.host, info.enginePort)) return { ok: true, started: false, up: true };
    if (childAlive(tracked?.engine)) return { ok: true, started: false, up: false, warming: true };
    if (!allowSpawn) return { ok: true, started: false, up: false };
    const engine = info.activeEngine || null;
    const label = engine?.label || 'GPT-SoVITS';
    const spec = buildEngineSpec(info, engine);
    if (!spec.ok) return { ...spec, up: false };
    const spawned = spawnTracked(id, 'engine', spec);
    if (!spawned.ok) {
      lastEngineErrors.set(id, `声线引擎 ${label} 启动失败：${spawned.error}（日志：${spawned.logFile}）`);
      return fail('engine_start_failed', `声线引擎 ${label} 启动失败：${spawned.error}`, { logFile: spawned.logFile });
    }
    return { ok: true, started: true, up: false };
  }

  /** worker 引擎（IndexTTS）要等它的 /health 变 200 才算就绪；gsv 不经过这里。 */
  async function waitEngineReady(info, engine, childState, timeoutMs) {
    const loops = Math.max(1, Math.ceil(timeoutMs / startPollMs));
    for (let i = 1; i <= loops; i += 1) {
      await sleepImpl(startPollMs);
      if (await probeEngineHealth(info, engine)) return { ok: true };
      if (childState && !childAlive(childState)) return { ok: false, exited: true };
    }
    return { ok: false, timeout: true };
  }

  async function doStart(id) {
    const info = readPackInfo();
    if (!info.dirOk || !info.configExists) {
      return fail('pack_not_found', `还没安装本地语音包：未找到 ${path.join(info.packsRoot, LOCAL_PACK_ID, 'config.toml')}`, {
      hint: '请把设置页「语音 → 语音包根目录」指向已安装的 voice-local 语音包根目录（默认 <dataDir>/state/voice/packs）。',
        packsDir: info.packsRoot,
      });
    }
    const bucket = children.get(id) || {};
    const voxdSpec = buildVoxdSpec(info);
    if (!voxdSpec.ok) return voxdSpec;
    const engine = info.activeEngine || null;
    const engineLabel = engine?.label || 'GPT-SoVITS';
    const engineSpecCheck = info.enginePort ? buildEngineSpec(info, engine) : { ok: true };
    if (!engineSpecCheck.ok) return engineSpecCheck;
    const needsHealthWait = !!(engine && engine.kind === 'worker');
    const readyTimeoutMs = Math.max(1, Number(engine?.readyTimeoutSec || 300)) * 1000;
    const warmupHint = LOCAL_PACK_MANIFEST.engineWarmupHint;

    const portUp = await safeProbe(info.host, info.port);
    if (portUp) {
      const health = await probeVoxdHealth(info);
      if (!health.ok) {
        return fail('port_conflict', `端口 ${info.port} 已被其他程序占用，且不响应 voxd 健康检查`, {
          hint: '请先关闭占用该端口的程序，或在设置页把 voice.local.port 改为空闲端口。', port: info.port,
        });
      }
      lastEngineErrors.delete(id);
      const eng = await ensureEngine(id, info, bucket, true);
      if (!eng.ok) return eng;
      const engineUp = eng.up === null ? null : !!eng.up;
      let engineReady = engineUp;
      if (needsHealthWait && engine.port) {
        if (engineUp) engineReady = await probeEngineHealth(info, engine);
        if (!engineReady) {
          const w = await waitEngineReady(info, engine, bucket.engine, readyTimeoutMs);
          engineReady = w.ok;
        }
      }
      return {
        ok: true, already: true, port: info.port, seconds: 0,
        enginePort: info.enginePort || null, engineUp, engineReady, engineStarted: !!eng.started,
        ...(info.enginePort && !engineReady ? { warning: warmupHint } : {}),
      };
    }

    lastEngineErrors.delete(id);
    const eng = await ensureEngine(id, info, bucket, true);
    if (!eng.ok) return eng;
    const engineStarted = !!eng.started;
    if (needsHealthWait && engine.port) {
      let ready = eng.up ? await probeEngineHealth(info, engine) : false;
      if (!ready) {
        const w = await waitEngineReady(info, engine, bucket.engine, readyTimeoutMs);
        ready = w.ok;
        if (!w.ok) {
          const eState = bucket.engine;
          const eLog = eState?.logFile || '';
          const eTail = eLog ? tailText(readSmallFile(fsx, eLog, 256 * 1024)) : '';
          await terminateTrackedAndPorts(id, info, true);
          const why = w.exited
            ? `声线引擎 ${engineLabel} 启动后退出`
            : `声线引擎 ${engineLabel} 加载超时（${Math.round(readyTimeoutMs / 1000)} 秒）`;
          const err = `${why}${eTail ? `；输出：${eTail}` : ''}${eLog ? `；完整日志：${eLog}` : ''}`;
          log('warn', err);
          return fail(w.exited ? 'engine_start_exited' : 'engine_start_timeout', err, { logFile: eLog, logTail: eTail, engine: engine.id });
        }
      }
    }

    const voxdSpawn = spawnTracked(id, 'voxd', voxdSpec);
    if (!voxdSpawn.ok) {
      if (engineStarted) await terminateTrackedAndPorts(id, info, true);
      return fail('start_failed', `voxd 启动失败：${voxdSpawn.error}`, { port: info.port, logFile: voxdSpawn.logFile });
    }
    const voxdState = children.get(id)?.voxd;
    const loops = Math.max(1, Math.ceil(startTimeoutMs / startPollMs));
    let seconds = 0;
    let up = false;
    for (let i = 1; i <= loops; i += 1) {
      await sleepImpl(startPollMs);
      seconds = Math.round((i * startPollMs) / 100) / 10;
      if (await safeProbe(info.host, info.port)) { up = true; break; }
      if (!childAlive(voxdState)) break;
    }
    const logFile = voxdState?.logFile || logFileFor('voxd');
    if (up) {
      const engineUp = info.enginePort ? !!(await safeProbe(info.host, info.enginePort)) : null;
      let engineReady = engineUp;
      if (needsHealthWait && engine.port && engineUp) engineReady = await probeEngineHealth(info, engine);
      const elapsedSec = Math.max(0, Math.round(seconds));
      log('info', `本地语音入口已就绪：port=${info.port} engineUp=${engineUp} engineReady=${engineReady} engineStarted=${engineStarted}`);
      return {
        ok: true, port: info.port, seconds: elapsedSec,
        enginePort: info.enginePort || null, engineUp, engineReady, engineStarted,
        ...(info.enginePort && !engineReady ? { warning: warmupHint } : {}),
      };
    }

    const exited = voxdState?.spawnError || voxdState?.exit;
    const timedOut = !exited;
    const tail = tailText(readSmallFile(fsx, logFile, 256 * 1024));
    const reason = timedOut
      ? `启动超时（${Math.round(startTimeoutMs / 1000)} 秒内端口 ${info.port} 没起来）`
      : `启动失败（voxd 进程已退出，${voxdState?.spawnError ? voxdState.spawnError : `exit ${voxdState?.exit?.code ?? voxdState?.exit?.signal ?? '未知'}`}）`;
    await terminateTrackedAndPorts(id, info, true);
    const err = `${reason}${tail ? `；输出：${tail}` : ''}；完整日志：${logFile}`;
    log('warn', err);
    return fail(timedOut ? 'start_timeout' : 'start_exited', err, {
      port: info.port, logFile, logTail: tail,
      hint: timedOut
        ? '看完整日志里的最后一行；常见原因是端口被占用、.venv 依赖缺失或模型路径不对'
        : '进程已经退出：看完整日志里的 Python traceback，按第一行错误修复；端口被占用时先停止旧进程',
    });
  }

  async function start(idInput) {
    const id = normalizeId(idInput);
    if (!id) return fail('invalid_id', `语音包 id 不合法：${String(idInput)}`);
    if (id !== LOCAL_PACK_ID) return fail('pack_not_found', `未知语音包：${id}（当前只支持 ${LOCAL_PACK_ID}）`);
    const prev = operations.get(id);
    if (prev) return fail('operation_in_progress', prev.kind === 'stop' ? '语音服务正在关闭中，请稍候再开启' : '语音服务正在启动中，请稍候');
    const op = { kind: 'start', phase: 'starting', startedAt: clock(), promise: null };
    operations.set(id, op);
    op.promise = (async () => {
      try { return await doStart(id); }
      catch (e) {
        log('error', `启动异常：${e?.message || e}`);
        return fail('start_failed', `启动语音服务时出现内部错误：${String(e?.message || e).slice(0, 300)}`);
      } finally {
        if (operations.get(id) === op) operations.delete(id);
      }
    })();
    return op.promise;
  }

  async function terminateTrackedAndPorts(id, info, includeEngine = true) {
    const bucket = children.get(id) || {};
    for (const role of includeEngine ? ['voxd', 'engine'] : ['voxd']) {
      const st = bucket[role];
      if (childAlive(st)) {
        st.intentional = true;
        try { await terminateTreeImpl(st.pid); } catch {}
        if (!st.exit) st.exit = { code: null, signal: 'terminated', at: clock() };
      }
    }
    // 清理挂在端口上的遗留子进程（含上一次插件实例拉起的进程）。
    for (const [role, port] of [['voxd', info.port], ['engine', info.enginePort]]) {
      if (!port || (role === 'engine' && !includeEngine)) continue;
      try { await killPortImpl(port); } catch {}
    }
  }

  async function stopService(id, info) {
    const bucket = children.get(id) || {};
    const portUpBefore = await safeProbe(info.host, info.port);
    const engineUpBefore = info.enginePort ? await safeProbe(info.host, info.enginePort) : false;
    const trackedActive = childAlive(bucket.voxd) || childAlive(bucket.engine);
    const engineLabel = info.activeEngine?.label || 'GPT-SoVITS';
    if (!portUpBefore && !engineUpBefore && !trackedActive) {
      children.delete(id);
      lastEngineErrors.delete(id);
      return { ok: true, already: true, port: info.port, enginePort: info.enginePort || null, stoppedPorts: [] };
    }

    if (bucket.voxd) bucket.voxd.intentional = true;
    if (bucket.engine) bucket.engine.intentional = true;
    // 先结束本次实例拉起的子进程树（尤其是尚未监听 9880 的热身引擎）。
    for (const role of ['voxd', 'engine']) {
      const st = bucket[role];
      if (childAlive(st)) {
        try { await terminateTreeImpl(st.pid); } catch {}
        if (!st.exit) st.exit = { code: null, signal: 'terminated', at: clock() };
      }
    }
    // 再处理仍占用端口的遗留进程（只杀 python/pythonw，避免误杀其他程序）。
    const stoppedPorts = [];
    for (const [port, label] of [[info.port, 'voxd'], [info.enginePort, engineLabel]]) {
      if (!port) continue;
      if (!(await safeProbe(info.host, port))) continue;
      let r;
      try { r = await killPortImpl(port); } catch (e) { r = { ok: false, reason: String(e?.message || e) }; }
      if (!r || r.ok === false) {
        const why = r?.reason === 'unexpected_process'
          ? `被非 Python 进程占用（${r.processName || '未知'}${r.pid ? ` pid=${r.pid}` : ''}），未强制结束`
          : '无法结束占用该端口的进程';
        return fail('stop_refused', `无法停止 ${label}：端口 ${port} ${why}`, { port, hint: '请手动检查占用该端口的程序，再点刷新。' });
      }
      if (r.killed) stoppedPorts.push(port);
    }
    const voxdClosed = await waitPortClosed(info.host, info.port);
    const engineClosed = info.enginePort ? await waitPortClosed(info.host, info.enginePort) : true;
    if (!voxdClosed || !engineClosed) {
      const still = [];
      if (!voxdClosed) still.push(`${info.port}（voxd）`);
      if (!engineClosed) still.push(`${info.enginePort}（${engineLabel}）`);
      return fail('stop_failed', `停止超时：端口 ${still.join('、')} 仍在监听`, {
        hint: '可能有别的程序占着端口，或语音包进程需要管理员权限才能结束。',
      });
    }
    children.delete(id);
    lastEngineErrors.delete(id);
    log('info', `本地语音服务已停止：ports=${stoppedPorts.join(',') || '(子进程已结束)'}`);
    return { ok: true, port: info.port, enginePort: info.enginePort || null, stoppedPorts };
  }

  async function doStop(id) {
    return stopService(id, readPackInfo());
  }

  async function stop(idInput) {
    const id = normalizeId(idInput);
    if (!id) return fail('invalid_id', `语音包 id 不合法：${String(idInput)}`);
    if (id !== LOCAL_PACK_ID) return fail('pack_not_found', `未知语音包：${id}（当前只支持 ${LOCAL_PACK_ID}）`);
    const prev = operations.get(id);
    if (prev) return fail('operation_in_progress', prev.kind === 'start' ? '语音服务正在启动中，请稍候再关闭' : '语音服务正在关闭中，请稍候');
    const op = { kind: 'stop', phase: 'stopping', startedAt: clock(), promise: null };
    operations.set(id, op);
    op.promise = (async () => {
      try { return await doStop(id); }
      catch (e) {
        log('error', `停止异常：${e?.message || e}`);
        return fail('stop_failed', `关闭语音服务时出现内部错误：${String(e?.message || e).slice(0, 300)}`);
      } finally {
        if (operations.get(id) === op) operations.delete(id);
      }
    })();
    return op.promise;
  }

  /**
   * 切换模型（声线引擎）：改 config.toml 的 [engine].primary + warmup。
   * 服务在跑 → 停旧引擎+voxd → 起新引擎（worker 要等 /health 就绪）→ 起 voxd；失败自动回滚旧配置并重启旧模型。
   * 服务本来是关的 → 只落盘配置，不主动开机。
   */
  async function selectModel(idInput) {
    const want = String(idInput ?? '').trim().toLowerCase();
    if (!want) return fail('invalid_model', '要切换的模型为空');
    const prevOp = operations.get(LOCAL_PACK_ID);
    if (prevOp) {
      const msg = prevOp.kind === 'stop' ? '语音服务正在关闭中，请稍候再切换模型'
        : prevOp.kind === 'switch' ? '模型正在切换中，请稍候'
          : '语音服务正在启动中，请稍候再切换模型';
      return fail('operation_in_progress', msg);
    }
    const infoBefore = readPackInfo();
    if (!infoBefore.dirOk || !infoBefore.configExists) {
      return fail('pack_not_found', `还没安装本地语音包：未找到 ${path.join(infoBefore.packsRoot, LOCAL_PACK_ID, 'config.toml')}`);
    }
    const available = (infoBefore.engines || []).map((e) => e.id);
    const target = (infoBefore.engines || []).find((e) => e.id === want);
    if (!target) return fail('model_not_found', `没有这个模型：${String(idInput)}（可用：${available.join('、') || '无'}）`, { available });
    const previous = infoBefore.activeModel;
    if (want === previous) {
      return { ok: true, already: true, model: want, previous, activeModel: want, label: target.label };
    }
    const targetSpec = buildEngineSpec(infoBefore, target);
    if (!targetSpec.ok) {
      return fail('model_not_installed', targetSpec.error || `${target.label} 还没安装好`, {
        ...(targetSpec.hint ? { hint: targetSpec.hint } : {}),
        ...(targetSpec.missing ? { missing: targetSpec.missing } : {}),
        model: want,
      });
    }
    const op = { kind: 'switch', phase: 'switching', startedAt: clock(), promise: null };
    operations.set(LOCAL_PACK_ID, op);
    op.promise = (async () => {
      const configFile = path.join(infoBefore.dir, 'config.toml');
      const oldText = readSmallFile(fsx, configFile, 256 * 1024);
      try {
        const voxdWasUp = await safeProbe(infoBefore.host, infoBefore.port);
        if (voxdWasUp) {
          const stopped = await stopService(LOCAL_PACK_ID, infoBefore);
          if (!stopped.ok) return { ...stopped, model: want, previous };
        } else {
          // 离线切换：顺手清掉可能残留的旧引擎/目标引擎端口
          for (const port of [infoBefore.enginePort, target.port]) {
            if (port && (await safeProbe(infoBefore.host, port))) {
              try { await killPortImpl(port); } catch {}
            }
          }
          children.delete(LOCAL_PACK_ID);
        }
        const newText = rewriteVoicePackPrimary(oldText, want);
        if (!newText) return fail('model_switch_failed', `改写 config.toml 失败：${want}`, { model: want, previous });
        try { fsx.writeFileSync(configFile, newText, 'utf8'); }
        catch (e) {
          try { fsx.writeFileSync(configFile, oldText, 'utf8'); } catch {}
          return fail('model_switch_failed', `写入 config.toml 失败：${String(e?.message || e).slice(0, 200)}`, { model: want, previous });
        }
        if (!voxdWasUp) {
          return {
            ok: true, model: want, previous, activeModel: want, label: target.label,
            restarted: false, note: '语音服务当前未启动：已保存默认模型，下次开启语音服务时生效',
          };
        }
        const started = await doStart(LOCAL_PACK_ID);
        if (started.ok) {
          log('info', `模型已切换：${previous} → ${want}（${target.label}）`);
          return {
            ok: true, model: want, previous, activeModel: want, label: target.label, restarted: true,
            enginePort: started.enginePort || null, seconds: started.seconds || 0,
            engineStarted: !!started.engineStarted,
            ...(started.warning ? { warning: started.warning } : {}),
          };
        }
        // 失败：回滚旧配置并尽量把旧模型拉回来
        let rollback;
        try {
          fsx.writeFileSync(configFile, oldText, 'utf8');
          const rb = await doStart(LOCAL_PACK_ID);
          rollback = rb.ok ? { ok: true } : { ok: false, error: rb.error || rb.code || '旧模型启动失败' };
        } catch (e) {
          rollback = { ok: false, error: String(e?.message || e) };
        }
        const why = started.error || started.code || '启动失败';
        return fail('model_switch_failed', `切换到 ${target.label} 失败，${rollback.ok ? '已回滚到原模型' : `回滚也未成功（${rollback.error}）`}：${why}`, {
          model: want, previous, rolledBack: !!rollback.ok,
          ...(rollback.ok ? {} : { rollbackError: rollback.error }),
          cause: started.code || '',
          ...(started.logFile ? { logFile: started.logFile } : {}),
          ...(started.logTail ? { logTail: started.logTail } : {}),
        });
      } catch (e) {
        try { fsx.writeFileSync(configFile, oldText, 'utf8'); } catch {}
        return fail('model_switch_failed', `切换模型时内部错误：${String(e?.message || e).slice(0, 300)}`, { model: want, previous });
      } finally {
        if (operations.get(LOCAL_PACK_ID) === op) operations.delete(LOCAL_PACK_ID);
      }
    })();
    return op.promise;
  }

  function parseHttpErrorBody(raw, fallback) {
    const text = String(raw || '').trim();
    if (!text) return fallback;
    try {
      const j = JSON.parse(text);
      const detail = j?.detail ?? j?.error ?? j?.message;
      if (typeof detail === 'string' && detail.trim()) return detail.trim().slice(0, 300);
    } catch {}
    return text.slice(0, 300) || fallback;
  }

  /**
   * 试听：先检查本地服务在线，再让 voxd 合成一段 WAV。
   * 管理按钮操作，不走 QQ 发送端口，也不受 voice.send.enabled 限制。
   */
  async function preview(args = {}) {
    const a = isPlainObject(args) ? args : {};
    const id = normalizeId(a.id);
    if (!id) return fail('invalid_id', `语音包 id 不合法：${String(a.id)}`);
    if (id !== LOCAL_PACK_ID) return fail('pack_not_found', `未知语音包：${id}（当前只支持 ${LOCAL_PACK_ID}）`);
    const st = await getStatus(id);
    if (!st.ok) return st;
    if (!st.installed || !st.running) {
      return fail('voice_not_running', '语音服务没在运行，先点「开启语音服务」再试听', { state: st.state });
    }
    if (st.enginePort && (st.engineUp === false || st.engineReady === false)) {
      return fail('voice_warming', '声线引擎正在热身，等它准备好再试听', { state: st.state, hint: st.engineWarmupHint || LOCAL_PACK_MANIFEST.engineWarmupHint });
    }
    const cfg = getConfig();
    const info = readPackInfo(cfg);
    const rawText = typeof a.text === 'string' ? a.text : DEFAULT_PREVIEW_TEXT;
    const text = rawText.trim();
    if (!text) return fail('empty_text', '要试听的文字为空');
    const chars = Array.from(text).length;
    if (chars > cfg.maxChars) {
      return fail('text_too_long', `试听文字过长：${chars} 字，超过上限 ${cfg.maxChars} 字`, { chars, maxChars: cfg.maxChars });
    }
    const url = `http://${formatHost(info.host)}:${info.port}/v1/speak/file`;
    const headers = { 'content-type': 'application/json', accept: 'audio/wav, application/json' };
    const token = info.token || cfg.ttsApiKey;
    if (token) headers.authorization = `Bearer ${token}`;
    const body = { text, format: 'wav', cache: true };
    const requestedVoice = typeof a.voice === 'string' ? a.voice.trim() : '';
    let voice = info.voices.some((v) => v.id === cfg.ttsVoice) ? cfg.ttsVoice : (info.defaultVoice || cfg.ttsVoice || '');
    if (requestedVoice) {
      const available = info.voices.map((v) => v.id);
      if (!available.includes(requestedVoice)) {
        return fail('invalid_voice', `当前语音包没有这个音色：${requestedVoice}（可用：${available.join('、') || '无'}）`, { available });
      }
      voice = requestedVoice;
    }
    if (voice) body.voice = voice;
    // 显式 lang 优先；没给时含假名的日语句子按 ja 合成（否则 voxd 探测成 auto，IndexTTS worker 会回退 ZH，日文汉字读成中文）。
    const langIn = typeof a.lang === 'string' ? a.lang.trim() : '';
    if (langIn) body.lang = langIn;
    else if (looksJapanese(text)) body.lang = 'ja';

    const ctrl = new AbortController();
    const timer = setTimeout(() => { try { ctrl.abort(); } catch {} }, previewTimeoutMs);
    const t0 = clock();
    let res;
    try {
      if (typeof fetchFn !== 'function') {
        clearTimeout(timer);
        return fail('preview_unavailable', '当前环境没有可用的 fetch');
      }
      res = await fetchFn(url, { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal });
    } catch (e) {
      clearTimeout(timer);
      const aborted = e?.name === 'AbortError' || e?.code === 'ABORT_ERR' || /abort/i.test(String(e?.message || ''));
      if (aborted) {
        return fail('preview_timeout', `试听合成超时（>${Math.round(previewTimeoutMs / 1000)} 秒）`, { hint: '模型可能还在加载，稍后再试，或在设置页查看语音日志。' });
      }
      return fail('preview_network', `连接本地 voxd 失败：${String(e?.message || e).slice(0, 220)}`, { hint: '确认语音服务正在运行，再重试。' });
    }
    try {
      if (!res || typeof res !== 'object') return fail('preview_failed', 'voxd 没有返回有效响应');
      if (!res.ok) {
        let raw = '';
        try { raw = await res.text(); } catch {}
        const detail = parseHttpErrorBody(raw, `HTTP ${res.status || '非 2xx'}`);
        return fail('preview_failed', `语音合成失败（HTTP ${res.status}）${detail ? `：${detail}` : ''}`, { status: res.status });
      }
      let audio;
      try { audio = Buffer.from(await res.arrayBuffer()); }
      catch (e) { return fail('preview_failed', `读取合成音频失败：${String(e?.message || e).slice(0, 200)}`); }
      if (!audio || audio.length <= 44) return fail('preview_empty', 'voxd 返回了空音频');
      if (audio.toString('ascii', 0, 4) !== 'RIFF' || audio.toString('ascii', 8, 12) !== 'WAVE') {
        return fail('preview_bad_audio', 'voxd 返回的内容不是合法 WAV 音频');
      }
      let headerGet = () => '';
      try { headerGet = (name) => String(res.headers?.get?.(name) ?? ''); } catch {}
      const durationMs = Number(headerGet('x-duration-ms')) || wavDurationMs(audio);
      const cached = headerGet('x-cached') === '1';
      const ms = Math.max(0, clock() - t0);
      return {
        ok: true, audio, mime: 'audio/wav', format: 'wav', bytes: audio.length,
        durationMs, ms, cached, voice: String(body.voice || ''), text, port: info.port,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function testPack(args = {}) {
    const r = await preview(args);
    if (!r.ok) return r;
    const seconds = Number((r.durationMs / 1000).toFixed(2));
    return { ok: true, ms: r.ms, bytes: r.bytes, seconds, duration: seconds, durationMs: r.durationMs, cached: r.cached, voice: r.voice };
  }

  return {
    id: LOCAL_PACK_ID,
    defaultText: DEFAULT_PREVIEW_TEXT,
    getStatus,
    listPacks,
    getSummary,
    start,
    stop,
    selectModel,
    preview,
    testPack,
    dependencies: {
      fs: fsx, fetch: fetchFn, spawn: spawnImpl, probePort: probePortImpl,
      killPort: killPortImpl, terminateTree: terminateTreeImpl, sleep: sleepImpl,
    },
  };
}
