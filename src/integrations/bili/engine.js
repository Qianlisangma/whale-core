// whale-core · B 站完整工具链执行器。
//
//   · 把根配置镜像为引擎配置；
//   · 注入 whale-core 自己的数据目录和私有通知令牌；
//   · 用参数数组 spawn（不经过 shell），并限制命令白名单；
//   · 把标准输出解析成纯文本 / JSON 结果。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { engineConfigFile, ownerCredentialsFile, writeEngineConfig } from './engine-config.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENGINE_DIR = path.join(HERE, 'engine');
const ENTRY = path.join(ENGINE_DIR, 'bili.mjs');

export const ENGINE_COMMANDS = Object.freeze([
  'session', 'thread', 'check-comment', 'check-dynamic', 'check-mention', 'watch',
  'comment-await', 'comment-digest', 'recon', 'video', 'subtitles', 'cache',
  'watch-video', 'debrief', 'feed', 'prefs', 'quota', 'fish-guard', 'watch-history',
  'likes', 'selftest', 'deps', 'diary', 'notify', 'attack', 'search', 'covers', 'whois', 'dm-await',
  'fav', 'dm', 'comment', 'reply-draft', 'comment-del', 'dynamic', 'dynamic-image',
  'dynamic-edit', 'danmaku', 'await',
]);

const ALLOWED = new Set(ENGINE_COMMANDS);
const WRITE_COMMANDS = new Set([
  'comment', 'dm', 'dynamic', 'dynamic-image', 'dynamic-edit', 'danmaku',
  'fav', 'reply-draft', 'comment-del', 'fish-guard',
]);
const OFFLINE_COMMANDS = new Set(['selftest', 'deps', 'cache', 'diary', 'watch-history']);
const DEFAULT_TIMEOUT_MS = 180000;
const LONG_COMMAND_TIMEOUT_MS = 600000;
const LONG_COMMANDS = new Set(['debrief', 'watch-video']);

/** 长视频 debrief / watch-video 需要下载 + 抽帧，默认给 10 分钟；其余命令仍为 3 分钟。 */
export function defaultBiliTimeoutMs(command) {
  return LONG_COMMANDS.has(String(command ?? '').trim()) ? LONG_COMMAND_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;
}

/**
 * 超时/溢出时杀掉整个进程树。bili.mjs 用 spawnSync 再起 commands/*.mjs，而命令里还会起 ffmpeg；
 * Windows 上 child.kill() 只杀直接子进程，孙进程会继续跑完并写观看历史（2026-12-28 实测）。
 */
function killChildTree(child) {
  if (!child || child.exitCode !== null || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      const killer = spawn(taskkill, ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.on('error', () => { try { child.kill(); } catch {} });
      killer.on('exit', (code) => { if (code !== 0) { try { child.kill(); } catch {} } });
      return;
    } catch { /* 回落到 child.kill */ }
  }
  try { child.kill('SIGKILL'); } catch { try { child.kill(); } catch {} }
}

function splitArgs(input) {
  if (Array.isArray(input)) return input.map((v) => String(v));
  const text = String(input ?? '').trim();
  if (!text) return [];
  const out = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = '';
      else if (ch === '\\' && quote === '"' && i + 1 < text.length) cur += text[++i];
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ''; }
      continue;
    }
    cur += ch;
  }
  if (quote) throw new Error('参数引号未闭合');
  if (cur) out.push(cur);
  return out;
}

function parseJsonLoose(text) {
  const s = String(text ?? '').trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch {}
  const lines = s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line.startsWith('{') && !line.startsWith('[')) continue;
    try { return JSON.parse(line); } catch {}
  }
  const starts = [...s.matchAll(/[\[{]/g)].map((m) => m.index).filter((n) => n >= 0);
  for (let i = starts.length - 1; i >= 0; i -= 1) {
    try { return JSON.parse(s.slice(starts[i])); } catch {}
  }
  return null;
}

export function createBiliEngine({
  config, dataDir, roleDir = '', fetchImpl = null,
  notify = null, entry = ENTRY, env = process.env,
} = {}) {
  const cfg = config || {};
  const root = path.resolve(String(dataDir || process.cwd()));
  const configPath = engineConfigFile(cfg);
  const notifyToken = crypto.randomBytes(24).toString('hex');
  const children = new Set();

  function engineEnv() {
    return {
      ...env,
      WHALE_CORE_HOME: root,
      WHALE_CORE_BILI_ACCOUNT_DIR: cfg.stateDir,
      WHALE_CORE_BILI_ROLE_DIR: cfg.roleStateDir,
      WHALE_CORE_BILI_CONFIG: configPath,
      WHALE_CORE_BILI_FISH_CREDENTIALS: cfg.credentialsFile,
      WHALE_CORE_BILI_OWNER_CREDENTIALS: ownerCredentialsFile(cfg),
      // 引擎的旧 DSH_HOME 只用于独立运行时的兜底路径；whale-core 已通过 WHALE_* 接管。
      DSH_HOME: path.join(root, 'bili-home'),
      WHALE_CORE_NOTIFY_URL: notify?.url || '',
      WHALE_CORE_NOTIFY_TOKEN: notify?.token || notifyToken,
      WHALE_CORE_REPORT_URL: notify?.reportUrl || '',
      WHALE_CORE_NOTIFY_OWNER: String(cfg.owner?.mid || ''),
      ...(fetchImpl ? {} : {}),
    };
  }

  function prepare() {
    writeEngineConfig(cfg, { file: configPath });
  }

  async function run(command, rawArgs = [], opts = {}) {
    const cmd = String(command ?? '').trim();
    if (!ALLOWED.has(cmd)) {
      return { ok: false, code: 'BILI_UNKNOWN_COMMAND', error: `未知 B 站引擎命令：${cmd}`, commands: [...ENGINE_COMMANDS] };
    }
    if (cfg.enabled !== true && !OFFLINE_COMMANDS.has(cmd)) {
      return { ok: false, code: 'BILI_DISABLED', error: 'B站集成未启用（bili.enabled=false）：不联网。先在设置里配置凭据并打开 B站总开关。' };
    }
    let args;
    try { args = splitArgs(rawArgs); }
    catch (error) { return { ok: false, code: 'BILI_BAD_ARGS', error: String(error?.message || error) }; }
    if (cfg.dryRun === true && WRITE_COMMANDS.has(cmd) && !args.includes('--dry')) {
      if (args.includes('--go')) return { ok: false, code: 'BILI_DRY_RUN', error: 'bili.dryRun=true：拒绝 --go，先关闭 dryRun 再执行真实写操作。' };
      args = [...args, '--dry'];
    }
    const rawTimeout = Number(opts.timeoutMs ?? opts.timeout_ms);
    const requestedTimeout = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : defaultBiliTimeoutMs(cmd);
    const timeoutMs = Math.max(1000, Math.min(900000, requestedTimeout));
    try { prepare(); }
    catch (error) { return { ok: false, code: 'BILI_CONFIG_SYNC_FAILED', error: `引擎配置写入失败：${error?.message || error}` }; }

    const startedAt = Date.now();
    return await new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let overflow = false;
      let settled = false;
      const child = spawn(process.execPath, [entry, cmd, ...args], {
        cwd: ENGINE_DIR,
        env: engineEnv(),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      children.add(child);
      const timer = setTimeout(() => {
        timedOut = true;
        killChildTree(child);
      }, timeoutMs);
      timer.unref?.();
      const take = (chunk, which) => {
        if (overflow) return;
        const text = chunk.toString('utf8');
        if (which === 'out') stdout += text; else stderr += text;
        if (stdout.length + stderr.length > 12 * 1024 * 1024) {
          overflow = true;
          killChildTree(child);
        }
      };
      child.stdout.on('data', (c) => take(c, 'out'));
      child.stderr.on('data', (c) => take(c, 'err'));
      child.on('error', (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        children.delete(child);
        resolve({ ok: false, code: 'BILI_SPAWN_ERROR', command: cmd, error: String(error?.message || error) });
      });
      child.on('close', (code, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        children.delete(child);
        const out = stdout.trim();
        const err = stderr.trim();
        const json = parseJsonLoose(out) ?? parseJsonLoose(err);
        const ok = code === 0 && !timedOut && !overflow && json?.ok !== false;
        resolve({
          ok,
          command: cmd,
          args,
          exitCode: code,
          signal: signal || '',
          timedOut,
          overflow,
          durationMs: Date.now() - startedAt,
          ...(json !== null ? { json } : {}),
          stdout: out,
          stderr: err,
          ...(timedOut ? { code: 'BILI_ENGINE_TIMEOUT', error: `B 站引擎命令 ${cmd} 超时（${timeoutMs}ms）` } : {}),
          ...(overflow ? { code: 'BILI_OUTPUT_TOO_LARGE', error: `B 站引擎命令 ${cmd} 输出超过 12MB` } : {}),
          ...(!ok && !timedOut && !overflow ? { error: err || out || `B 站引擎命令 ${cmd} 退出码 ${code}` } : {}),
        });
      });
    });
  }

  function stopAll() {
    for (const child of [...children]) {
      killChildTree(child);
    }
    children.clear();
  }

  return {
    entry,
    engineDir: ENGINE_DIR,
    configPath,
    commands: [...ENGINE_COMMANDS],
    notifyToken,
    run,
    stopAll,
    prepare,
    env: engineEnv,
  };
}

export { parseJsonLoose, splitArgs };
export default createBiliEngine;
