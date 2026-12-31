// 出处：移植自 dsh-qzone-agent 的 src/engine.js（MIT License；原版权归 dsh-qzone-agent contributors 所有）。
// 适配：新增 whale-core 模块入口 createQzoneModule（配置/dataDir/日志/端口注入），并保留 createSpaceEngine 兼容 API。
// 引擎：把「检测出新事件 → 写 L0 入站事件 → 组唤醒包 → 叫醒大脑（WakePort）」串起来，并提供状态摘要。
import fs from 'node:fs';
import path from 'node:path';
import { detectOnce } from './detector.js';
import { createToolService } from './tools.js';
import { buildWakePayload, summarizeEvent } from './wake.js';
import { quotaView } from './quota.js';
import { normalizeConfig } from './config.js';
import { emptyState, loadState, saveState } from './state.js';
import { createLogLine } from './log.js';

function makeSnowStub() {
  return {
    async call(action) {
      throw new Error(`未注入 SnowLuma 端口，无法执行 ${action}`);
    },
  };
}

/**
 * 原插件兼容 API：直接接收已归一化 cfg、state、snow、wake、memory（新记忆端口）。
 * 这里的 persist 仍是回调（默认不写盘），便于旧测试与自定义宿主使用；常规接入请用 createQzoneModule。
 */
export function createSpaceEngine({
  cfg, state = emptyState(), snow = null, snowluma = null, wake = null, memory = null,
  now = () => Date.now(), persist = () => {}, log = () => {}, timeZone,
}) {
  const tz = timeZone || cfg.timeZone || 'Asia/Shanghai';
  const logLine = (message) => { try { log(message); } catch {} };
  const candidates = [snow, snowluma];
  const snowPort = candidates.find((p) => p && typeof p.call === 'function') || makeSnowStub();
  const tools = createToolService({ cfg, state, snow: snowPort, memory, now, persist, log: logLine, timeZone: tz });
  const wakeFn = typeof wake === 'function'
    ? wake
    : (wake && typeof wake.wake === 'function' ? (payload) => wake.wake(payload) : null);

  function unnotifiedOpen() {
    return Object.values(state.events || {})
      .filter((ev) => ev && ev.status === 'open' && !ev.notifiedAt)
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  }

  async function pollOnce() {
    const nowMs = now();
    if (cfg.enabled === false) {
      return { ok: true, skipped: true, reason: '总开关 enabled=false', at: nowMs, opened: [], events: [], notes: [], errors: [], wake: null };
    }
    await tools.flushMemory();
    const res = await detectOnce({ cfg, state, snow: snowPort, nowMs });
    res.wake = null;
    // 为所有尚未写过 L0 的 open 事件补入站记录（含历史状态里 notifiedAt 已有值的情况）。
    const openForMemory = Object.values(state.events || {})
      .filter((ev) => ev && ev.status === 'open' && !ev.inboundRecordedAt)
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    for (const ev of openForMemory) {
      try {
        await tools.recordInboundEvent(ev, nowMs, { awaitAsync: true });
      } catch (e) {
        logLine(`[memory] 写入入站 L0 失败（流程继续）：${e?.message || e}`);
      }
    }
    const pending = unnotifiedOpen();
    if (pending.length > 0) {
      if (!wakeFn) {
        logLine(`[qzone] 发现 ${pending.length} 条新动静，但未配置 WakePort（保留为 open，等待接入）`);
      } else {
        const batch = pending.slice(0, 20);
        const payload = buildWakePayload({ opened: batch, cfg, state, nowMs, timeZone: tz });
        try {
          const wr = await wakeFn(payload);
          if (wr && wr.ok !== false) {
            for (const ev of batch) ev.notifiedAt = nowMs;
            res.wake = { ok: true, notified: batch.map((e) => e.id) };
            logLine(`[qzone] 已交由 WakePort 叫醒：${batch.length} 条新动静`);
          } else {
            res.wake = { ok: false, error: wr?.error || 'WakePort 未接受' };
            logLine(`[qzone] 叫醒未被接受：${res.wake.error}`);
          }
        } catch (e) {
          res.wake = { ok: false, error: String(e?.message || e) };
          logLine(`[qzone] 叫醒失败（下次轮询重试）：${res.wake.error}`);
        }
      }
    }
    persist();
    return res;
  }

  function status() {
    const nowMs = now();
    const events = Object.values(state.events || {});
    const byStatus = {};
    for (const ev of events) byStatus[ev.status] = (byStatus[ev.status] || 0) + 1;
    const open = events.filter((e) => e && e.status === 'open')
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
      .map((e) => summarizeEvent(e, nowMs));
    return {
      at: nowMs,
      enabled: cfg.enabled !== false,
      dryRun: cfg.dryRun === true,
      bootstrapped: state.bootstrapped,
      lastPollAt: state.lastPollAt,
      lastSuccessAt: state.lastSuccessAt,
      lastError: state.lastError,
      events: { total: events.length, byStatus, open },
      quota: quotaView(cfg, state.quota, nowMs, tz),
      watchedForeignPosts: Object.keys(state.watchedForeignPosts || {}).length,
      pendingMemory: (state.pendingMemory || []).length,
      recent: (state.recent || []).slice(-8),
    };
  }

  return { cfg, state, tools, pollOnce, status, flushMemory: tools.flushMemory };
}

/**
 * whale-core 集成入口。
 * @param {object} opts
 * @param {object} [opts.config] whale-core 根配置（含 `.qzone`）或直接的 qzone 配置
 * @param {string} [opts.dataDir] whale-core 数据根目录；状态/日志默认写 <dataDir>/state/qzone/
 * @param {object|Function} [opts.logger] whale-core logger（info 方法）或函数
 * @param {{call:Function}} [opts.snowluma] SnowLumaPort（call(action, params)）
 * @param {{wake?:Function}|Function} [opts.wake] 唤醒端口（wake(payload) 或对象 {wake}）
 * @param {{appendEvent:Function,recordSelfAction?:Function}} [opts.memory] 新记忆端口
 * @param {()=>number} [opts.now]
 * @param {string} [opts.timeZone]
 */
export function createQzoneModule({
  config = {}, dataDir = '', logger = null, snowluma = null, wake = null, memory = null,
  now = () => Date.now(), timeZone,
} = {}) {
  const root = path.resolve(String(dataDir || process.cwd()));
  const cfg = normalizeConfig(config, root);
  if (timeZone !== undefined && timeZone !== null && String(timeZone).trim()) {
    cfg.timeZone = String(timeZone).trim();
  }
  const log = createLogLine({ logger, file: cfg.logFile });
  const logForEngine = (message) => { try { log(message, cfg.timeZone); } catch {} };

  let state;
  try {
    state = loadState(cfg.stateFile, now());
  } catch (e) {
    logForEngine(`[qzone] 状态文件损坏，改名备份后重新开始：${e?.message || e}`);
    try { fs.renameSync(cfg.stateFile, `${cfg.stateFile}.corrupt-${Date.now()}`); } catch {}
    state = emptyState(now());
  }
  const persist = () => {
    try {
      saveState(cfg.stateFile, state, now());
    } catch (e) {
      logForEngine(`[qzone] 保存状态失败：${e?.message || e}`);
    }
  };

  const snowPort = (snowluma && typeof snowluma.call === 'function') ? snowluma : makeSnowStub();
  const wakePort = wake
    ? (typeof wake === 'function' ? { wake } : (typeof wake.wake === 'function' ? wake : null))
    : null;
  const engine = createSpaceEngine({
    cfg, state, snow: snowPort, wake: wakePort, memory, now, persist, log: logForEngine, timeZone: cfg.timeZone,
  });

  // 配置热更新：设置页保存后把最新 qzone 配置并入同一个 cfg 对象（detector/tools 都读它）。
  function updateConfig(nextRootConfig) {
    const fresh = normalizeConfig(nextRootConfig, root);
    for (const key of Object.keys(cfg)) if (!(key in fresh)) delete cfg[key];
    Object.assign(cfg, fresh);
  }

  return {
    engine,
    cfg,
    config: cfg,
    state,
    tools: engine.tools,
    pollOnce: engine.pollOnce,
    status: engine.status,
    flushMemory: engine.flushMemory,
    updateConfig,
    persist,
    dataDir: root,
    log: logForEngine,
    wake: wakePort,
    snowluma: snowPort,
  };
}
