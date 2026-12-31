//
// 用法（待接入设置页/工具 hub/调度时）：
//   const mod = createBiliModule({ config: rootConfig, dataDir, roleDir, memory, wake, logger });
//   await mod.tools.execute('bili_search', { keyword: '猫' });
//   await mod.scheduler.tick();
// 默认 enabled=false：不联网。
import path from 'node:path';
import { normalizeBiliConfig, loadBiliConfig } from './config.js';
import { createBiliTools } from './tools.js';
import { createBiliScheduler } from './scheduler.js';
import { createBiliEngine } from './engine.js';
import { createBiliLogin } from './login.js';
import { createBiliAutomation } from './automation.js';
import { createBiliBilling } from './billing.js';
import { createRoutineManager } from './routine.js';
import { createBiliPreferenceService } from './preferences.js';

export * from './defaults.js';
export * from './time.js';
export * from './credentials.js';
export * from './config.js';
export * from './state.js';
export * from './api.js';
export * from './share.js';
export * from './memory-port.js';
export * from './tools.js';
export {
  createBiliScheduler, buildBrowsePrompt, buildPreferenceEntries, scoreCandidates,
} from './scheduler.js';
export { createBiliEngine } from './engine.js';
export { createBiliLogin, validateQrAccount, findEdge } from './login.js';
export { createBiliAutomation } from './automation.js';
export * from './engine-config.js';
export * from './preferences.js';
export * from './scoring.js';
export * from './billing.js';
export * from './routine.js';

/**
 * 便捷组装：配置 → 客户端/工具/账本 → 调度器。各部件也可单独使用（测试里常用单独部件）。
 */
export function createBiliModule({
  config = {}, dataDir, roleDir, memory = null, wake = null,
  logger = null, log = null, now = () => Date.now(), random = Math.random,
  fetch = null, bili = null, getNotifyUrl = null, getReportUrl = null, updateAccount = null, getQq = null,
  persona = null, usageProvider = null, cancelTurn = null, notifyOwner = null, reportOwner = null,
  pricing = null,
} = {}) {
  const root = path.resolve(String(dataDir || process.cwd()));
  const cfg = normalizeBiliConfig(config, { dataDir: root, roleDir });
  const logFn = typeof log === 'function'
    ? log
    : (typeof logger === 'function' ? logger : (msg) => { try { if (typeof logger?.info === 'function') logger.info(msg); else if (typeof logger?.warn === 'function') logger.warn(msg); } catch {} });
  const engine = createBiliEngine({
    config: cfg, dataDir: root, roleDir,
    notify: (getNotifyUrl || getReportUrl)
      ? {
        get url() { try { return String(getNotifyUrl?.() || ''); } catch { return ''; } },
        get reportUrl() { try { return String(getReportUrl?.() || ''); } catch { return ''; } },
      }
      : null,
  });
  const billing = createBiliBilling({
    cfg, file: path.join(cfg.roleStateDir, 'bili-billing.json'), usageProvider, cancelTurn, now, log: logFn, pricing,
  });
  const routine = createRoutineManager({
    cfg, file: path.join(cfg.roleStateDir, 'routine-state.json'), now, random, log: logFn,
  });
  const preferences = createBiliPreferenceService({ cfg, memory, persona, now, log: logFn });
  const tools = createBiliTools({
    config: cfg, dataDir: root, roleDir, memory, now, logger, log, fetch, engine, persona,
    billing, routine, preferences, notifyOwner, reportOwner, ...(bili ? { bili } : {}),
  });
  const scheduler = createBiliScheduler({
    config: cfg, dataDir: root, roleDir, memory, persona, wake, logger, log, now, random, fetch, bili: tools.api, tools,
    billing, routine, preferences,
  });
  const automation = createBiliAutomation({
    cfg, api: tools.api, engine, wake, getQq, dataDir: root, roleDir, logger, log, now,
  });
  const login = createBiliLogin({
    getConfig: () => normalizeBiliConfig(config, { dataDir: root, roleDir }),
    dataDir: root,
    updateAccount,
  });
  return {
    cfg, config: cfg, client: tools.api, api: tools.api, tools, scheduler, automation, engine, login, store: tools.store,
    billing, routine, preferences,
    memoryPort: tools.memoryPort,
    start: () => {
      const a = Boolean(scheduler.start());
      const b = Boolean(automation.start());
      return a || b;
    },
    stop: () => { try { scheduler.stop(); } catch {} try { automation.stop(); } catch {} },
    status: () => ({ ...tools.status(), scheduler: scheduler.status(), automation: automation.status(), accounts: login.accountsStatus() }),
  };
}

export default createBiliModule;
