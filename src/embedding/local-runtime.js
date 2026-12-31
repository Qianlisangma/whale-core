// 鲸小汐核心 · 本地嵌入服务自启动（只负责把本机回环的 bge 服务拉起来；不杀进程）。
// 只在 memory.vector.provider=local 且 serviceUrl 指向回环地址时生效；外部 URL 一律不碰。
import fs from 'node:fs';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { memoryConfig } from '../memory/defaults.js';
import { resolveEmbeddingEndpoint, resolveEmbeddingHealthUrl } from './client.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createLocalEmbeddingLauncher({
  config,
  dataDir,
  env = process.env,
  logger = null,
  now = () => Date.now(),
  spawnImpl = null,
  fetchImpl = null,
  rootDir = REPO_ROOT,
} = {}) {
  let pending = null;
  let last = { at: 0, ok: null, error: null, pid: null };
  const getVec = () => memoryConfig(config).vector || {};
  const doFetch = (...args) => (typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch)(...args);

  function plan(c) {
    if (c.enabled === false) return { ok: false, skipped: true, reason: 'disabled' };
    if ((c.provider || 'local') !== 'local') return { ok: false, skipped: true, reason: 'provider_not_local' };
    let endpoint;
    let healthUrl;
    try {
      endpoint = resolveEmbeddingEndpoint(c);
      healthUrl = resolveEmbeddingHealthUrl(c);
    } catch (e) {
      return { ok: false, skipped: true, reason: String(e?.message || e) };
    }
    let u;
    try { u = new URL(endpoint); } catch { return { ok: false, skipped: true, reason: 'bad_endpoint' }; }
    if (!LOOPBACK_HOSTS.has(u.hostname)) return { ok: false, skipped: true, reason: 'not_loopback' };
    const port = Number(u.port) || 8770;
    const host = u.hostname === 'localhost' ? '127.0.0.1' : u.hostname.replace(/^\[|\]$/g, '');
    return { ok: true, endpoint, healthUrl, host, port, cfg: c };
  }

  async function isHealthy(healthUrl) {
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => { try { ctl.abort(); } catch {} }, 1500);
      try {
        const res = await doFetch(healthUrl, { method: 'GET', signal: ctl.signal });
        if (!res.ok) return false;
        const j = await res.json().catch(() => null);
        return !!(j && j.ok === true);
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return false;
    }
  }

  // 优先用同环境的 pythonw.exe（Windows GUI 子系统）：不创建、也不附着控制台窗口，后台常驻看不到命令窗。
  function preferWindowless(p) {
    try {
      if (/python\.exe$/i.test(p)) {
        const w = p.replace(/python\.exe$/i, 'pythonw.exe');
        if (fs.existsSync(w)) return w;
      }
    } catch {}
    return p;
  }

  function findPython(e) {
    const cands = [
      e?.WHALE_EMBEDDING_PYTHON,
      path.join(dataDir, 'state', 'embedding', '.venv', 'Scripts', 'python.exe'),
      path.join(dataDir, 'state', 'voice', 'packs', 'voice-local', '.venv-gsv', 'Scripts', 'python.exe'),
    ].filter(Boolean);
    for (const p of cands) {
      try { if (fs.existsSync(p)) return preferWindowless(p); } catch {}
    }
    return '';
  }

  function findModelDir(c, e) {
    const model = String(c.model || 'bge-small-zh-v1.5');
    const cands = [
      String(e?.WHALE_EMBEDDING_MODEL_DIR || '').trim(),
      path.join(dataDir, 'state', 'embedding', 'models', model),
      path.join(rootDir, 'assets', 'embedding', 'models', model), // 核心发行版随包自带的嵌入模型
    ].filter(Boolean);
    for (const dir of cands) {
      try { if (fs.existsSync(path.join(dir, 'config.json'))) return dir; } catch {}
    }
    return '';
  }

  async function ensure() {
    const c = getVec();
    const p = plan(c);
    if (!p.ok) return { ok: false, skipped: true, reason: p.reason };
    if (await isHealthy(p.healthUrl)) {
      last = { at: now(), ok: true, error: null, pid: last.pid ?? null };
      return { ok: true, alreadyRunning: true };
    }
    if (pending) return pending;
    pending = (async () => {
      try {
        const envObj = env && typeof env === 'object' ? env : process.env;
        const py = findPython(envObj);
        if (!py) {
          last = { at: now(), ok: false, error: 'python_not_found', pid: null };
          return { ok: false, error: 'python_not_found' };
        }
        const modelDir = findModelDir(c, envObj);
        if (!modelDir) {
          last = { at: now(), ok: false, error: 'embedding_model_missing', pid: null };
          return { ok: false, error: 'embedding_model_missing' };
        }
        const script = path.join(rootDir, 'src', 'embedding', 'server.py');
        if (!fs.existsSync(script)) {
          last = { at: now(), ok: false, error: 'embedding_server_script_missing', pid: null };
          return { ok: false, error: 'embedding_server_script_missing' };
        }
        let fd = null;
        try {
          fs.mkdirSync(path.join(dataDir, 'logs'), { recursive: true });
          fd = fs.openSync(path.join(dataDir, 'logs', 'embedding.log'), 'a');
        } catch { fd = null; }
        const spawnFn = typeof spawnImpl === 'function' ? spawnImpl : nodeSpawn;
        let child;
        try {
          child = spawnFn(py, [
            script, '--host', p.host, '--port', String(p.port),
            '--model-dir', modelDir, '--model-name', String(c.model || 'bge-small-zh-v1.5'),
          ], {
            cwd: rootDir,
            env: { ...process.env, ...envObj, CUDA_VISIBLE_DEVICES: '', EMBED_TOKEN: String(c.token || '') },
            detached: true,
            windowsHide: true,
            stdio: fd !== null ? ['ignore', fd, fd] : 'ignore',
          });
        } finally {
          if (fd !== null) { try { fs.closeSync(fd); } catch {} }
        }
        try { child?.unref?.(); } catch {}
        const pid = child?.pid ?? null;
        logger?.info?.(`本地向量服务已拉起（pid=${pid ?? '?'}，端口 ${p.port}），等待就绪…`);
        const deadline = Date.now() + 45000;
        while (Date.now() < deadline) {
          await sleep(700);
          if (await isHealthy(p.healthUrl)) {
            last = { at: now(), ok: true, error: null, pid };
            logger?.info?.('本地向量服务已就绪');
            return { ok: true, started: true, pid };
          }
          if (child && child.exitCode !== null && child.exitCode !== undefined) break;
        }
        last = { at: now(), ok: false, error: 'embedding_start_timeout', pid };
        logger?.warn?.('本地向量服务未在时限内就绪（稍后由索引器自动重试）');
        return { ok: false, error: 'embedding_start_timeout', pid };
      } catch (e) {
        const msg = String(e?.message || e);
        last = { at: now(), ok: false, error: msg, pid: null };
        logger?.warn?.(`本地向量服务启动异常：${msg}`);
        return { ok: false, error: msg };
      } finally {
        pending = null;
      }
    })();
    return pending;
  }

  function getStatus() {
    const c = getVec();
    const p = plan(c);
    return {
      eligible: p.ok === true,
      reason: p.ok ? null : p.reason,
      endpoint: p.ok ? p.endpoint : null,
      healthUrl: p.ok ? p.healthUrl : null,
      starting: !!pending,
      last: { ...last },
    };
  }

  return { ensure, getStatus };
}
