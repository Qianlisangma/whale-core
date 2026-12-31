// DSH 会话池：为 qzone / qq / opinion_box 等场景创建并复用独立的 DSH 会话（workspace + agentPreset），
// 通过本机 DSH Web API 唤醒；会话令牌保存在 whale-core 自己的 state/dsh-sessions.json，用于工具回连鉴权。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { NodeApiClient, unwrap } from './vendor/dsh-client.js';
import { discoverDshBaseUrl } from './vendor/dsh-port.js';

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''), 'utf8');
  const y = Buffer.from(String(b || ''), 'utf8');
  if (x.length !== y.length) return false;
  try { return crypto.timingSafeEqual(x, y); } catch { return false; }
}

/** 所有 QQ 会话（私聊/群聊）共用一个工作区，避免每个联系人一个工作区。 */
export function workspaceDirForKind(root, kind) {
  const k = String(kind || '');
  if (k.startsWith('qq:')) return path.join(path.resolve(root), 'state', 'dsh-workspaces', 'QQ');
  return path.join(path.resolve(root), 'state', 'dsh-workspaces', k.replace(/[^a-zA-Z0-9._-]/g, '_'));
}

/** QQ 会话标题：私聊 = QQ <号>，群聊 = QQ群 <群号>；其他场景保持默认标题。 */
export function sessionTitleForKind(kind) {
  const m = /^qq:(private|group):(.+)$/.exec(String(kind || ''));
  if (!m) return '';
  return m[1] === 'group' ? `QQ群 ${m[2]}` : `QQ ${m[2]}`;
}

export function createDshSessionPool({ dataDir, logger = null, getDshPort = () => 0, dshBaseUrl = '', apiClient = null } = {}) {
  if (!dataDir) throw new Error('createDshSessionPool 需要 dataDir');
  const statePath = path.join(path.resolve(dataDir), 'state', 'dsh-sessions.json');
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  let state = { sessions: {} };
  try {
    if (fs.existsSync(statePath)) {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8').replace(/^\uFEFF/, ''));
      if (parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object') state = parsed;
    }
  } catch (e) {
    logger?.warn?.(`读取 DSH 会话状态失败，将重新开始：${e?.message || e}`);
    state = { sessions: {} };
  }

  function persist() {
    try {
      const tmp = `${statePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, statePath);
    } catch (e) {
      logger?.warn?.(`保存 DSH 会话状态失败：${e?.message || e}`);
    }
  }

  let api = null;
  let apiBase = '';
  let sessionListCache = null; // { at, items }：同一轮工具调用里多次回读时复用 session.list

  async function resolveBase() {
    const port = Number(typeof getDshPort === 'function' ? getDshPort() : 0);
    let base = '';
    if (port > 0) base = `http://127.0.0.1:${port}`;
    if (!base) base = String(process.env.DSH_WEB_URL || dshBaseUrl || '').trim();
    if (!base) {
      try { base = (await discoverDshBaseUrl()) || ''; } catch {}
    }
    if (!base) throw new Error('找不到正在运行的 DSH Web 地址（本机端口/DSH_WEB_URL 均不可用）');
    return String(base).replace(/\/+$/, '');
  }

  async function getApi() {
    if (apiClient) return apiClient;
    const base = await resolveBase();
    if (!api || apiBase !== base) {
      api = new NodeApiClient(base, undefined, {});
      apiBase = base;
    }
    return api;
  }

  async function availablePresets() {
    try {
      const ag = await getApi();
      const { presets } = unwrap(await ag.agentPresets.list({}), 'agentPresets.list');
      return (Array.isArray(presets) ? presets : []).map((p) => String(p?.id ?? p?.presetId ?? p?.name ?? '')).filter(Boolean);
    } catch (e) {
      logger?.warn?.(`读取 DSH 预设列表失败：${e?.message || e}`);
      return [];
    }
  }

  async function ensureSessionWithMeta(kind, { preset, workspaceDir } = {}) {
    const k = String(kind || '');
    if (!k) throw new Error('session kind 不能为空');
    const wantedPreset = String(preset || '');
    if (!wantedPreset) throw new Error(`会话 ${k} 缺少 agentPreset`);
    const wsDir = workspaceDir || workspaceDirForKind(dataDir, k);
    const existing = state.sessions[k];
    if (existing && existing.sessionId && existing.token && existing.preset === wantedPreset) {
      const existingDir = existing.workspaceDir ? path.resolve(String(existing.workspaceDir)) : '';
      if (existingDir === path.resolve(wsDir) && fs.existsSync(wsDir)) return { entry: existing, isNew: false };
      logger?.warn?.(`DSH 会话 ${k} 的工作目录已失效或迁移（${existing.workspaceDir || '空'} → ${wsDir}），重建会话`);
    }

    const presets = await availablePresets();
    if (presets.length > 0 && !presets.includes(wantedPreset)) {
      throw new Error(`DSH 还没有加载 whale-core 的会话预设 "${wantedPreset}"（请确认 whale-core bundle 已安装并重载）`);
    }
    fs.mkdirSync(wsDir, { recursive: true });
    const ag = await getApi();
    const wsValue = unwrap(await ag.workspace.create({ path: wsDir }), 'workspace.create');
    const value = unwrap(await ag.sessions.create({ workspaceId: wsValue.workspace.workspaceId, agentPreset: wantedPreset }), 'sessions.create');
    const sessionId = value.sessionId;
    if (!sessionId) throw new Error('DSH sessions.create 没有返回 sessionId');
    const title = sessionTitleForKind(k);
    if (title && typeof ag.sessions?.rename === 'function') {
      try {
        unwrap(await ag.sessions.rename({ sessionId, title }), 'sessions.rename');
      } catch (e) {
        logger?.warn?.(`DSH 会话 ${k} 重命名失败：${e?.message || e}`);
      }
    }
    const entry = {
      kind: k, sessionId, token: crypto.randomBytes(16).toString('hex'), preset: wantedPreset,
      workspaceDir: wsDir, title, createdAt: Date.now(), toolState: { searchCalls: 0, readCalls: 0, outputChars: 0 },
    };
    state.sessions[k] = entry;
    sessionListCache = null;
    persist();
    logger?.info?.(`已创建 DSH 会话 ${k}: ${sessionId}（预设 ${wantedPreset}）`);
    return { entry, isNew: true };
  }

  async function ensureSession(kind, opts = {}) {
    return (await ensureSessionWithMeta(kind, opts)).entry;
  }

  /**
   * 唤醒场景会话：发送一段 prompt（queue 模式）；自动建会话/失效重建一次。
   * @returns {{ok:boolean, sessionId:string, kind:string}}
   */
  async function wake(kind, { preset, prompt, workspaceDir, meta = {} } = {}) {
    if (!prompt || !String(prompt).trim()) throw new Error('wake 需要非空 prompt');
    let entry = await ensureSession(kind, { preset, workspaceDir });
    // 每次唤醒重置本轮工具配额
    entry.toolState = { searchCalls: 0, readCalls: 0, outputChars: 0, startedAt: Date.now(), ...(meta.turnState || {}) };
    entry.lastMeta = { ...(meta || {}) };
    entry.lastWakeAt = Date.now();
    persist();

    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const ag = await getApi();
        const accepted = await ag.sessions.prompt({ sessionId: entry.sessionId, mode: 'queue', content: [{ type: 'text', text: String(prompt) }] });
        if (accepted?.result?.ok === false) {
          const err = accepted.result.error || {};
          throw new Error(`${err.code || 'prompt-failed'}: ${err.message || 'session.prompt 被拒绝'}`);
        }
        logger?.info?.(`已唤醒 DSH 会话 ${kind}（${entry.sessionId}）`);
        return { ok: true, sessionId: entry.sessionId, kind };
      } catch (e) {
        lastErr = e;
        const msg = String(e?.message || e);
        if (attempt === 0 && /not.?found|no such session|未知会话|不存在/i.test(msg)) {
          logger?.warn?.(`会话 ${kind} 已失效（${msg}），重建一次`);
          delete state.sessions[kind];
          persist();
          entry = await ensureSession(kind, { preset, workspaceDir });
          entry.toolState = { searchCalls: 0, readCalls: 0, outputChars: 0, startedAt: Date.now() };
          persist();
          continue;
        }
        break;
      }
    }
    throw lastErr || new Error('唤醒 DSH 会话失败');
  }

  /** 按会话令牌查当前场景（常量时间比较）。 */
  function findByToken(token) {
    const given = String(token || '');
    if (!given) return null;
    for (const entry of Object.values(state.sessions)) {
      if (entry && entry.token && safeEqual(entry.token, given)) return entry;
    }
    return null;
  }

  function get(kind) { return state.sessions[String(kind || '')] || null; }
  function list() {
    return Object.values(state.sessions).map((e) => ({
      kind: e.kind, sessionId: e.sessionId, preset: e.preset, createdAt: e.createdAt, lastWakeAt: e.lastWakeAt || null,
      workspaceDir: e.workspaceDir, toolState: e.toolState || null,
    }));
  }
  function invalidate(kind) {
    const k = String(kind || '');
    if (!state.sessions[k]) return false;
    delete state.sessions[k];
    persist();
    return true;
  }
  function invalidateAll() { state.sessions = {}; persist(); }

  function tokenOf(kind) { return state.sessions[String(kind || '')]?.token || ''; }

  /**
   * 读取某个 QQ 场景会话的供应商 Token 累计投影。
   * 首选 DSH session.list 摘要里的 projections.values.tokenUsage（DSH 0.4 起 live 可用）；
   * 旧版宿主没有该投影时回退到 session.history 尾页投影。
   * 只读、不唤醒模型、不修改会话状态；未建会话返回 session_not_found（计费层按用量 0 处理）。
   */
  async function readTokenUsage(kind) {
    const k = String(kind || '');
    const entry = state.sessions[k];
    if (!entry?.sessionId) return { ok: false, code: 'session_not_found', error: 'DSH 会话尚未建立' };
    try {
      const ag = await getApi();
      let usage = null;
      let lastError = null;
      if (typeof ag.sessions?.list === 'function') {
        try {
          const nowMs = Date.now();
          let items;
          if (sessionListCache && nowMs - sessionListCache.at < 500) {
            items = sessionListCache.items;
          } else {
            const listValue = unwrap(await ag.sessions.list({}), 'session.list');
            items = Array.isArray(listValue?.items) ? listValue.items : [];
            sessionListCache = { at: nowMs, items };
          }
          const summary = items.find((it) => String(it?.sessionId || '') === entry.sessionId);
          if (!summary) return { ok: false, code: 'session_not_found', error: 'DSH 会话列表里找不到该会话（可能已删除）' };
          usage = summary?.projections?.values?.tokenUsage || null;
        } catch (e) {
          lastError = e;
        }
      }
      if (!usage && typeof ag.sessions?.history === 'function') {
        try {
          const value = unwrap(await ag.sessions.history({ sessionId: entry.sessionId, maxMessages: 20 }), 'session.history');
          usage = value?.projections?.values?.tokenUsage || null;
        } catch (e) {
          lastError = e;
        }
      }
      if (!usage || typeof usage !== 'object') {
        if (lastError) {
          return { ok: false, code: 'billing_usage_failed', error: String(lastError?.message || lastError).slice(0, 300) };
        }
        return {
          ok: false, code: 'billing_usage_unavailable',
          error: 'DSH 会话没有返回 tokenUsage 投影（需要 dsh-token-meter）',
        };
      }
      return {
        ok: true,
        sessionId: entry.sessionId,
        usage: {
          uncachedInputTokens: Number(usage.uncachedInputTokens) || 0,
          outputTokens: Number(usage.outputTokens) || 0,
          cacheReadTokens: Number(usage.cacheReadTokens) || 0,
          cacheWriteTokens: Number(usage.cacheWriteTokens) || 0,
        },
      };
    } catch (e) {
      return { ok: false, code: 'billing_usage_failed', error: String(e?.message || e).slice(0, 300) };
    }
  }

  /**
   * 查询某场景的 DSH 会话当前是否正在跑回合。
   * 返回 true/false；查询失败返回 null（调用方不要把 null 当成空闲，避免误唤醒进 queue）。
   */
  async function isRunning(kind) {
    const entry = state.sessions[String(kind || '')];
    if (!entry?.sessionId) return false;
    try {
      const ag = await getApi();
      const listValue = unwrap(await ag.sessions.list({}), 'session.list');
      const items = Array.isArray(listValue?.items) ? listValue.items : [];
      const summary = items.find((it) => String(it?.sessionId || '') === entry.sessionId);
      if (!summary) return false;
      return summary.running === true;
    } catch (e) {
      logger?.warn?.(`读取 DSH 会话 ${kind} 运行状态失败：${String(e?.message || e).slice(0, 200)}`);
      return null;
    }
  }

  /** 取消某场景当前正在跑的 turn（预算熔断用；不清队列、不归档）。 */
  async function cancelTurn(kind) {
    const entry = state.sessions[String(kind || '')];
    if (!entry || !entry.sessionId) return { ok: true, gone: true };
    try {
      const ag = await getApi();
      return await ag.cancelTurn(entry.sessionId);
    } catch (error) {
      return { ok: false, error: String(error?.message || error) };
    }
  }

  return { statePath, wake, ensureSession, ensureSessionWithMeta, findByToken, get, list, invalidate, invalidateAll, tokenOf, availablePresets, readTokenUsage, isRunning, cancelTurn };
}
