// 核心运行时：在 DSH 宿主插件内和独立桥接进程里共用同一套状态与 HTTP 处理。
// 组装：记忆服务（memory.sqlite）、人设成长/关系、意见箱、日记；各平台模块由后续集成层挂载。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { APP_ID, APP_TITLE, API_PREFIX, VERSION } from './constants.js';
import { loadConfig, normalizeConfig } from './config.js';
import { ensureDataDirs, resolveDataDir, resolvePaths } from './paths.js';
import { createLogger } from './logger.js';
import { isLoopbackAddress, sendJson, sendBinary } from './http.js';
import { openDatabase } from './db.js';
import { safeJsonParse, formatDateTime, truncateText, dayString } from './util.js';
import { createMemoryService } from './memory/service.js';
import { createVectorIndexer } from './memory/vector-index.js';
import { createEmbedder } from './embedding/client.js';
import { createLocalEmbeddingLauncher } from './embedding/local-runtime.js';
import { createLlmAdapter } from './llm/adapter.js';
import { installEntityRegistry } from './memory/entities.js';
import { installOwnerSlots } from './memory/slots.js';
import { installWorkingMemory } from './memory/working.js';
import { installSelfActions } from './memory/self-actions.js';
import { installReminders } from './memory/reminders.js';
import { installGaps } from './memory/gaps.js';
import { installConsolidation } from './memory/consolidation.js';
import { installRetrievalEnhancements } from './memory/retrieval-enhance.js';
import { installMaintenance } from './memory/maintenance.js';
import { backupMemoryDatabase } from './memory/backup.js';
import { createPersonaService, createPersonaDocStore, readPersonaDocContent, resolvePersonaVariables } from './persona/index.js';
import { handlePersonaAdmin } from './persona/admin-api.js';
import { createDiaryService } from './diary/service.js';
import { createDiaryMaterials } from './integrations/diary-materials.js';
import { createSelfService } from './self/service.js';
import { createOpinionService, createOpinionReflector } from './opinions/index.js';
import { createSettingsManager } from './settings/service.js';
import {
  createQzoneModule, normalizeConfig as normalizeQzoneConfig, createSnowLumaPort,
} from './integrations/qzone/index.js';
import { createDshSessionPool } from './integrations/dsh/session-pool.js';
import { createPromptContextBuilder, nowLine } from './integrations/dsh/context-builder.js';
import { createToolHub } from './integrations/dsh/tool-hub.js';
import { createQqModule, createSnowLumaGateway } from './integrations/qq/index.js';
import { createPurposeService } from './purpose/index.js';
import { createQqBilling, parseSceneKey, normalizeQqBillingConfig, normalizeLimitValue } from './integrations/qq/billing.js';
import { createBiliModule } from './integrations/bili/index.js';
import { createWebSearchService } from './integrations/websearch/index.js';
import { createExtensionHost, createPlatformRegistry } from './extensions/index.js';
import { createStickerService } from './integrations/stickers/index.js';
import { createSlangLearner } from './integrations/slang/index.js';
import { createVoiceService } from './integrations/voice/index.js';
import { createSnowLumaLauncher } from './integrations/snowluma/index.js';
import { createReportService } from './reports/service.js';
import { createBillingPricing } from './billing/pricing.js';

const RUNTIME_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VOICE_ASSETS = Object.freeze({
  'whale-girl.png': { file: 'whale-girl.png', type: 'image/png' },
  'avatar-badge.png': { file: 'avatar-badge.png', type: 'image/png' },
});

/** 把本地语音运行时的业务错误码映射成面板接口的 HTTP 状态码。 */
function voiceErrorStatus(result) {
  const code = String(result?.code || '');
  if (code === 'invalid_id' || code === 'invalid_voice' || code === 'invalid_model' || code === 'empty_text' || code === 'text_too_long' || code === 'pack_incomplete') return 400;
  if (code === 'pack_not_found' || code === 'model_not_found') return 404;
  if (code === 'operation_in_progress' || code === 'voice_not_running' || code === 'voice_warming' || code === 'port_conflict' || code === 'stop_refused' || code === 'model_not_installed') return 409;
  if (code === 'start_timeout' || code === 'preview_timeout' || code === 'engine_start_timeout') return 504;
  return 502;
}

function readJsonBody(req, limit = 512 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('请求体过大'), { status: 413, code: 'payload_too_large' }));
        try { req.destroy(); } catch {}
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { status: 400, code: 'invalid_json' }));
      }
    });
    req.on('error', (e) => reject(e));
  });
}

function isRealDateKey(value) {
  const s = String(value || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** 把数据库/服务层的 snake_case 记忆投影成侧边栏面板使用的 camelCase 结构。 */
function projectPanelMemory(m) {
  if (!m) return null;
  return {
    id: m.id,
    bank: m.bank,
    kind: m.kind,
    title: m.title,
    content: m.content,
    importance: m.importance,
    confidence: m.confidence,
    status: m.status,
    pinned: !!m.pinned,
    visibility: m.visibility,
    sensitive: !!m.sensitive,
    sensitiveLevel: m.sensitive_level ?? 'normal',
    attribution: m.attribution ?? null,
    ownerConfirmed: !!m.owner_confirmed,
    qualityFlag: m.quality_flag ?? null,
    permanentReason: m.permanent_reason ?? null,
    topics: Array.isArray(m.topics) ? m.topics : [],
    details: m.details && typeof m.details === 'object' && !Array.isArray(m.details) ? m.details : {},
    createdAt: m.created_at ?? null,
    updatedAt: m.updated_at ?? null,
    eventAt: m.event_at ?? null,
    validFrom: m.valid_from ?? null,
    validTo: m.valid_to ?? null,
    version: m.version ?? null,
    occurrences: m.occurrences ?? null,
    nUse: m.n_use ?? 0,
    nInject: m.n_inject ?? 0,
    activateA: m.activate_a ?? null,
  };
}

/** 侧边栏手动编辑只允许安全字段，不开放内部生命周期/检索指标/来源元数据。 */
function normalizePanelMemoryPatch(raw, existing) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'invalid_patch', message: 'patch 必须是对象' };
  }
  const allowed = new Set(['title', 'content', 'importance', 'pinned', 'bank']);
  const keys = Object.keys(raw);
  if (!keys.length) return { error: 'invalid_patch', message: '没有要修改的字段' };
  for (const key of keys) {
    if (!allowed.has(key)) return { error: 'invalid_field', message: `不支持修改字段：${key}` };
  }
  const patch = {};
  if (raw.title !== undefined) {
    if (typeof raw.title !== 'string') return { error: 'invalid_title', message: '标题必须是文本' };
    const title = raw.title.replace(/\s+/g, ' ').trim();
    if (!title) return { error: 'invalid_title', message: '标题不能为空' };
    if (title.length > 120) return { error: 'invalid_title', message: '标题不能超过 120 字' };
    patch.title = title;
  }
  if (raw.content !== undefined) {
    if (typeof raw.content !== 'string') return { error: 'invalid_content', message: '内容必须是文本' };
    const content = raw.content.trim();
    if (!content) return { error: 'invalid_content', message: '记忆内容不能为空' };
    if (content.length > 50000) return { error: 'invalid_content', message: '记忆内容不能超过 50000 字' };
    patch.content = content;
  }
  if (raw.importance !== undefined) {
    if (typeof raw.importance !== 'number' || !Number.isFinite(raw.importance) || raw.importance < 0 || raw.importance > 1) {
      return { error: 'invalid_importance', message: '重要度必须是 0 到 1 之间的数字' };
    }
    patch.importance = raw.importance;
  }
  if (raw.pinned !== undefined) {
    if (typeof raw.pinned !== 'boolean') return { error: 'invalid_pinned', message: '置顶必须是布尔值' };
    patch.pinned = raw.pinned;
  }
  if (raw.bank !== undefined) {
    if (raw.bank !== 'daily' && raw.bank !== 'permanent') {
      return { error: 'invalid_bank', message: '所属库只能是日常库或永久库' };
    }
    patch.bank = raw.bank;
    // 从永久库移回日常库时清掉旧的手动/档案永久标记；约定/里程碑/已批黑话由服务层拒绝移回。
    if (raw.bank === 'daily') patch.permanentReason = null;
  }
  return { patch };
}

export function createDiaryPersonaProvider({ paths, persona, variables = null }) {
  return async function personaProvider({ includeGrowth } = {}) {
    let core = '';
    let name = '';
    try {
      const vars = typeof variables === 'function' ? variables() : variables;
      // 角色名取人格模板变量里的 bot.name（设置 > QQ 状态 > 默认“鲸小汐”），
      // 不能用 paths.roleId——那只是角色目录名（默认 default）。
      name = String(vars?.botName ?? vars?.values?.['bot.name'] ?? '').trim();
      core = readPersonaDocContent(paths, 'core', vars).trim();
    } catch {}
    let growth = '';
    if (includeGrowth !== false && persona && typeof persona.composeGrowth === 'function') {
      try { growth = await persona.composeGrowth(); } catch {}
    }
    return { name: name || String(paths.roleId || '').trim(), core, growth };
  };
}

function createOpinionMaterials({ memory, persona, paths, opinions, variables = null }) {
  return {
    async persona() {
      try {
        const p = await createDiaryPersonaProvider({ paths, persona, variables })({ includeGrowth: true });
        return [p.core, p.growth].filter(Boolean).join('\n\n').slice(0, 1200);
      } catch { return ''; }
    },
    async eventsSince(since) {
      try {
        const after = Number(since) || (Date.now() - 86400000);
        const events = memory.listEvents({ since: after, limit: 50 }).reverse();
        if (!events.length) return { text: '', hasNew: false };
        const text = events.map((e) => `${formatDateTime(e.ts).slice(5, 16)} ${e.actor_name || e.actor_id || '某人'}：${truncateText(e.text, 120)}`).join('\n');
        return { text, hasNew: true, lastEventId: events[events.length - 1]?.id };
      } catch { return ''; }
    },
    async newMemories(since) {
      try {
        const after = Number(since) || 0;
        const rows = memory.db.prepare('SELECT title, kind FROM memories WHERE created_at >= ? ORDER BY created_at DESC LIMIT 20').all(after);
        if (!rows.length) return '';
        return rows.map((r) => `- [${r.kind}] ${r.title}`).join('\n');
      } catch { return ''; }
    },
    async selfActions(since) {
      try {
        const after = Number(since) || 0;
        const acts = memory.listSelfActions({ since: after, limit: 15 });
        if (!acts.length) return '';
        return acts.map((a) => `- ${a.action_type}（${a.outcome}）：${truncateText(a.content, 80)}`).join('\n');
      } catch { return ''; }
    },
    async health() {
      try { memory.db.prepare('SELECT 1 AS x').get(); return { text: '鲸小汐核心运行正常，记忆与意见箱服务在线。', abnormal: false }; }
      catch (e) { return { text: `记忆数据库异常：${e?.message || e}`, abnormal: true }; }
    },
    async submittedList() {
      try {
        const r = await opinions.list({ limit: 8 });
        return (r.items || []).map((it) => `第${it.tier}档｜${it.title}｜${it.status}`);
      } catch { return ''; }
    },
    async gaps() {
      try {
        const items = typeof memory.gaps?.listGaps === 'function' ? memory.gaps.listGaps({ status: 'open', limit: 3 }) : [];
        return (Array.isArray(items) ? items : []).map((g) => g.question).filter(Boolean).join('\n');
      } catch { return ''; }
    },
  };
}

function createOpinionMemoryWriter(memory, logger) {
  function findExisting(opinionId, subtype, idempotencyKey) {
    try {
      const rows = memory.db.prepare("SELECT id, details_json, metadata_json FROM memories WHERE kind = 'episode' ORDER BY created_at ASC").all();
      if (idempotencyKey) {
        for (const r of rows) {
          const meta = safeJsonParse(r.metadata_json, {});
          if (meta.idempotencyKey === idempotencyKey) return r.id;
        }
      }
      if (idempotencyKey && subtype && subtype !== 'opinion') return null;
      for (const r of rows) {
        const d = safeJsonParse(r.details_json, {});
        if (d.opinionId === opinionId && (!subtype || d.subtype === subtype)) return r.id;
      }
    } catch {}
    return null;
  }
  return {
    async writeOpinionEpisode(payload = {}) {
      const opinionId = payload.opinionId ?? payload.details?.opinionId;
      if (!opinionId) return { ok: false, error: 'opinionId missing' };
      const subtype = payload.subtype || payload.details?.subtype || 'opinion';
      const existing = findExisting(opinionId, subtype, payload.idempotencyKey);
      if (existing) return { ok: true, id: existing, deduped: true };
      const attribution = payload.attribution === 'self' ? 'self' : (payload.attribution || 'self');
      const mem = memory.addMemory({
        kind: payload.kind || 'episode', bank: 'daily', title: payload.title, content: payload.content,
        importance: payload.importance, importanceFinal: true, attribution,
        visibility: payload.visibility || 'owner',
        details: { ...(payload.details || {}), subtype, opinionId, source: payload.source || 'self_opinion' },
        metadata: { idempotencyKey: payload.idempotencyKey || null, opinionId, subtype },
        promptVersion: 'opinion-v1',
      }, { manual: true, reason: 'opinion_episode' });
      return { ok: true, id: mem.id };
    },
    async updateOpinionEpisode({ memoryId, opinionId, content, detailsPatch } = {}) {
      if (!memoryId) return { ok: false, error: 'memoryId missing' };
      const m = memory.getMemory(memoryId);
      if (!m || m.status === 'archived') return { ok: true, updated: false, id: memoryId };
      memory.updateMemory(memoryId, { content: String(content ?? m.content), ...(detailsPatch && typeof detailsPatch === 'object' ? { details: detailsPatch } : {}) }, { reason: 'opinion_status_update' });
      return { ok: true, updated: true, id: memoryId };
    },
    async deleteOpinionEpisode({ memoryId } = {}) {
      if (!memoryId) return { ok: false, error: 'memoryId missing' };
      return memory.deleteMemory(memoryId, { reason: 'opinion_deleted', hard: true });
    },
    async archiveOpinionEpisode({ memoryId } = {}) {
      if (!memoryId) return { ok: false, error: 'memoryId missing' };
      if (!memory.getMemory(memoryId)) return { ok: true, updated: false };
      memory.archiveMemory(memoryId, { reason: 'opinion_deleted' });
      return { ok: true, updated: true };
    },
  };
}

function createOpinionSelfActionWriter(memory) {
  return {
    async record(payload = {}) {
      const res = memory.recordSelfAction({
        platform: 'system', scene_key: 'manual:owner',
        action_type: payload.actionType || payload.action_type || 'opinion_submit',
        target_ref: payload.targetRef || payload.target_ref || null,
        content: payload.content || '',
        cause_kind: payload.causeKind || payload.cause_kind || 'system',
        outcome: payload.outcome || 'ok',
        visibility: 'owner',
        dedupeKey: payload.idempotencyKey || `${payload.opinionId || ''}:self_action`,
        payload: { opinionId: payload.opinionId || null, tier: payload.tier ?? null },
      });
      return { ok: true, id: res.id, actionId: res.id };
    },
    async detachOpinion({ opinionId } = {}) {
      // 默认策略保留自己的行为记录，只解除关联（把 linked payload 标记为 detached）
      try {
        const rows = memory.db.prepare("SELECT id, payload_json FROM self_actions WHERE action_type = 'opinion_submit'").all();
        for (const r of rows) {
          const p = safeJsonParse(r.payload_json, {});
          if (p.opinionId === opinionId) {
            memory.db.prepare('UPDATE self_actions SET payload_json = ? WHERE id = ?').run(JSON.stringify({ ...p, detached: true }), r.id);
          }
        }
      } catch {}
      return { ok: true };
    },
  };
}

/**
 * @param {object} [opts]
 * @param {object} [opts.config]     直接传入的配置对象（DSH 宿主插件）；不传则从磁盘读取
 * @param {string} [opts.configPath] 配置文件路径
 * @param {string} [opts.dataDir]    数据目录覆盖（CLI --data-dir）
 * @param {object} [opts.env]
 * @param {string} [opts.home]
 * @param {object} [opts.logger]
 * @param {() => number} [opts.now]
 * @param {(name:string)=>any} [opts.getService] DSH 服务访问器（宿主插件传入 ctx.get）
 * @param {boolean} [opts.startSchedulers] 是否启动日记/反思等定时器（默认关；宿主接线后再开）
 * @param {object} [opts.snowlumaLauncher] SnowLuma 自启动器覆盖（测试注入）
 * @param {number} [opts.platformWatchIntervalMs] 平台连接看门狗间隔（默认 5000ms；测试可缩短）
 * @param {Function|null} [opts.fetchPricing] 模型单价刷新用的 fetch（宿主传入；测试不传则不联网）
 */
export function createCoreRuntime({
  config: rawConfig,
  configPath,
  dataDir: dataDirOverride,
  env = process.env,
  home = os.homedir(),
  logger,
  now = () => Date.now(),
  getService = null,
  startSchedulers = false,
  llm,
  snowlumaLauncher = null,
  platformWatchIntervalMs = 5000,
  fetchPricing = null,
} = {}) {
  let loaded;
  if (rawConfig && typeof rawConfig === 'object') {
    const config = normalizeConfig(rawConfig);
    const effectiveDataDir = dataDirOverride
      ? path.resolve(String(dataDirOverride))
      : resolveDataDir({ configDataDir: config.dataDir, env, home });
    const file = configPath
      ? path.resolve(String(configPath))
      : (typeof env.WHALE_CORE_CONFIG === 'string' && env.WHALE_CORE_CONFIG.trim()
        ? path.resolve(env.WHALE_CORE_CONFIG)
        : path.join(effectiveDataDir, 'config.json'));
    loaded = { config, configPath: file, exists: fs.existsSync(file), dataDir: effectiveDataDir };
  } else {
    loaded = loadConfig({ configPath, dataDir: dataDirOverride, env, home });
  }

  const { config, dataDir } = loaded;
  const paths = resolvePaths({ dataDir, roleId: config.roleId, env, home });
  ensureDataDirs(paths);

  const log = logger || createLogger({
    file: path.join(paths.logsDir, 'whale-core.log'),
    level: config.logLevel,
  });

  const clock = () => Number(typeof now === 'function' ? now() : now);
  const embedder = createEmbedder({ config, logger: log, now: clock });
  const embeddingLauncher = createLocalEmbeddingLauncher({
    config, dataDir: paths.root, env, logger: log, now: clock,
  });
  const billingPricing = createBillingPricing({
    getConfig: () => config,
    dataDir: paths.root,
    logger: log,
    now: clock,
    fetchImpl: fetchPricing,
  });
  const db = openDatabase(paths.roleMemoryDb);
  const llmAdapter = llm || createLlmAdapter({ getService, defaultModel: config.memory?.maintain?.model || {}, logger: log });
  let snowluma = null;
  try {
    snowluma = snowlumaLauncher || createSnowLumaLauncher({
      dataDir: paths.root,
      getConfig: () => config,
      env,
      home,
      logger: log,
      now: clock,
    });
  } catch (e) {
    log.warn(`SnowLuma 自启动器初始化失败：${e?.message || e}`);
  }

  // ── 记忆（核心）─────────────────────────────────────────────────
  const memory = createMemoryService({ db, config, logger: log, paths, llm: llmAdapter, now: clock, embedder });
  let vectorIndex = null;
  try {
    vectorIndex = createVectorIndexer({ db, config, embedder, logger: log, now: clock });
    memory.vectorIndex = vectorIndex;
  } catch (e) { log.warn(`向量索引器初始化失败：${e?.message || e}`); }
  try { installEntityRegistry(memory); } catch (e) { log.error('实体登记安装失败（其余模块继续）', e); }
  try { installOwnerSlots(memory); } catch (e) { log.error('主人槽位安装失败（其余模块继续）', e); }
  try { installWorkingMemory(memory); } catch (e) { log.error('工作记忆安装失败（其余模块继续）', e); }
  try { installSelfActions(memory); } catch (e) { log.error('行动账本增强安装失败（其余模块继续）', e); }
  try { if (config.memory?.reminders?.enabled !== false) installReminders(memory); } catch (e) { log.error('提醒模块安装失败（其余模块继续）', e); }
  try { if (config.memory?.gaps?.enabled !== false) installGaps(memory); } catch (e) { log.error('记忆缺口安装失败（其余模块继续）', e); }

  // ── 人设成长 / 关系层 ────────────────────────────────────────────
  let persona = null;
  try {
    persona = createPersonaService({ db, config, logger: log, now: clock });
    memory.persona = persona;
  } catch (e) {
    log.error('人设服务初始化失败（其余模块继续）', e);
  }
  // 人格卡 / 私聊规则 / 群聊规则：三份文档的读写与自动备份，核心设置页直接编辑。
  const personaDocs = createPersonaDocStore({ paths, logger: log, now: clock });
  // 文档变量 {{owner.name}} / {{bot.name}} 的当前解析值（设置 > QQ 状态 > 默认值）。
  const personaVariables = () => resolvePersonaVariables({ config, paths });

  // 检索增强（包装 memory.search / memory.read：查询改写、意图路由、多跳 links、次数/预算）
  try { installRetrievalEnhancements(memory); } catch (e) { log.error('检索增强安装失败（其余模块继续）', e); }
  // 整理器 / 夜间审计（模型整理、Pass2 复核、规则兜底、eval、备份）
  try { installMaintenance(memory); } catch (e) { log.error('整理器安装失败（其余模块继续）', e); }
  // 睡眠整理（episode 聚类摘要、fact 合并、逾期标记、可回滚）
  try { installConsolidation(memory); } catch (e) { log.error('睡眠整理安装失败（其余模块继续）', e); }

  // ── 意见箱（通知/唤醒端口后续由平台层注入）───────────────────────
  let opinions = null;
  try {
    opinions = createOpinionService({
      db, config, logger: log, now: clock,
      notifier: null,
      memoryWriter: createOpinionMemoryWriter(memory, log),
      selfActionWriter: createOpinionSelfActionWriter(memory),
    });
  } catch (e) {
    log.error('意见箱服务初始化失败（其余模块继续）', e);
  }
  const opinionNotifier = {
    async notify(payload = {}) {
      const qq = runtime.qq;
      const ownerUin = String(runtime.config.qq?.ownerUin || runtime.config.qzone?.ownerUin || '').trim();
      if (!qq || typeof qq.sendPrivateText !== 'function' || !ownerUin) {
        return { ok: false, unavailable: true, error: 'QQ 私聊通道尚未就绪（需要启用 QQ 模块并配置 ownerUin）' };
      }
      const text = `${payload.title || '【鲸小汐核心 · 严重故障】'}\n${payload.text || ''}`.slice(0, 480);
      try {
        const res = await qq.sendPrivateText(ownerUin, text);
        if (res?.ok) return { ok: true };
        if (res?.code === 'disabled' || res?.code === 'owner_not_configured' || res?.code === 'not_configured') {
          return { ok: false, unavailable: true, error: res?.error || res?.code };
        }
        if (res?.outcome === 'unknown' || res?.code === 'send_unknown') {
          return { ok: false, ambiguous: true, code: 'send_unknown', error: res?.error || '发送结果未知，禁止自动重试' };
        }
        return { ok: false, error: res?.error || res?.code || 'send_failed' };
      } catch (e) {
        return { ok: false, error: String(e?.message || e) };
      }
    },
  };
  if (opinions && typeof opinions.setNotifier === 'function') {
    try { opinions.setNotifier(opinionNotifier); } catch {}
  }

  // ── 日记 ─────────────────────────────────────────────────────────
  let diary = null;
  try {
    diary = createDiaryService({
      config, paths, now: clock, llm: llmAdapter, logger: log,
      materials: createDiaryMaterials({ memory }),
      persona: createDiaryPersonaProvider({ paths, persona, variables: personaVariables }),
    });
  } catch (e) {
    log.error('日记服务初始化失败（其余模块继续）', e);
  }

  // ── 自我层（数字生命：我是谁 / 此刻心情 / 心愿单 / 夜间自省）──────────
  let self = null;
  try {
    self = createSelfService({
      db, config, llm: llmAdapter, now: clock, logger: log,
      memory, persona, paths,
      getPersonaCore: () => {
        try { return readPersonaDocContent(paths, 'core', personaVariables()); } catch { return ''; }
      },
    });
  } catch (e) {
    log.error('自我层初始化失败（其余模块继续）', e);
  }

  // ── DSH 会话池 / 场景上下文 / QQ 空间 ─────────────────────────────
  const getDshPort = () => {
    try { return Number(getService?.('webServer')?.port) || 0; } catch { return 0; }
  };
  const sessionPool = createDshSessionPool({ dataDir: paths.root, logger: log, getDshPort });
  const contextBuilder = createPromptContextBuilder({ memory, persona, paths, variables: personaVariables, self });
  // QQ 计费器：独立账本 + 限额器；用量来自 DSH session/history 的 tokenUsage 投影。
  const qqBilling = createQqBilling({
    getConfig: () => config,
    dataDir: paths.root,
    logger: log,
    now: clock,
    pricing: billingPricing,
  });
  qqBilling.setUsageSource((sceneKey) => sessionPool.readTokenUsage(sceneKey));

  let qzone = null;
  try {
    const qcfg = normalizeQzoneConfig(config, paths.root);
    const qzoneSnow = createSnowLumaPort(qcfg);
    async function wakeQzone(payload) {
      const preset = String(qcfg.agentPreset || 'whale-core-qzone');
      const first = payload?.items?.[0] || null;
      const currentPerson = first?.authorUin ? { platform: 'qq', personId: String(first.authorUin) } : null;
      const entry = await sessionPool.ensureSession('qzone', { preset });
      let ctx = '';
      try {
        ctx = await contextBuilder.buildContext({
          sceneKey: 'qzone:public', query: String(payload?.prompt || ''), currentPerson,
          recentContext: (payload?.items || []).slice(-4).map((it) => `[${it.label || ''}] ${it.author || ''}：${it.excerpt || ''}`),
        });
      } catch (e) { log.warn(`空间唤醒上下文拼装失败：${e?.message || e}`); }
      const lines = [
        '【QQ空间会话】你是活在 QQ 空间里的同一位角色；这次唤醒只处理 QQ 空间里的互动。',
        `【会话令牌】${entry.token}（调用 qzone 工具时作为 token 参数传入；不要发到任何地方、不要复述出来）`,
        nowLine(clock(), qcfg.timeZone || 'Asia/Shanghai'),
      ];
      if (ctx) lines.push(ctx);
      if (payload?.prompt) lines.push(payload.prompt);
      return sessionPool.wake('qzone', { preset, prompt: lines.join('\n\n'), meta: { sceneKey: 'qzone:public', eventIds: payload?.eventIds || [] } });
    }
    qzone = createQzoneModule({
      config, dataDir: paths.root, logger: log, snowluma: qzoneSnow, wake: wakeQzone, now: clock,
      memory: {
        appendEvent: (event) => memory.appendEvent(event),
        recordSelfAction: (action) => memory.recordSelfAction(action),
      },
    });
  } catch (e) {
    log.error('QQ 空间模块初始化失败（其余模块继续）', e);
  }

  // ── 表情包 / 语音（先建好，供 QQ 模块的发送工具注入）──────────────────
  let stickers = null;
  let voice = null;
  try { stickers = createStickerService({ config, dataDir: paths.root, logger: log, now: clock, embedder }); }
  catch (e) { log.error('表情包模块初始化失败（其余模块继续）', e); }
  try { voice = createVoiceService({ config, dataDir: paths.root, logger: log, now: clock }); }
  catch (e) { log.error('语音模块初始化失败（其余模块继续）', e); }

  // ── QQ 私聊 / 群聊（默认关闭；需要配置 SnowLuma 与白名单后启用）────────
  let qq = null;
  try {
    const qqGateway = createSnowLumaGateway({ ...(config.qq?.snowluma || {}), logger: log });
    async function wakeQq(sceneKey, payload = {}) {
      const preset = String(payload.preset || config.qq?.agentPreset || 'whale-core-qq');
      let entry; let isNew = false;
      try { ({ entry, isNew } = await sessionPool.ensureSessionWithMeta(sceneKey, { preset })); }
      catch (e) { return { ok: false, error: String(e?.message || e) }; }
      // 建好/重建会话后先固定基线并再次检查限额，防止新会话的第一轮漏计或在等待期间已超限。
      const billGate = await qqBilling.beforeWake(sceneKey, entry.sessionId, { fresh: isNew === true });
      if (!billGate.allowed) {
        return {
          ok: false, billingBlocked: true, code: billGate.code || 'billing_limit_exceeded',
          scope: billGate.scope || null, error: billGate.error || billGate.message || 'QQ 计费限额拦截',
        };
      }
      const prompt = [
        `【会话令牌】${entry.token}（调用 qq_* 与 memory_* 工具时作为 token 参数原样传入；不要泄露或复述）`,
        payload.prompt || '',
      ].join('\n\n');
      try {
        await sessionPool.wake(sceneKey, { preset, prompt, meta: payload.meta || {} });
        return { ok: true, sessionId: entry.sessionId };
      } catch (e) {
        return { ok: false, error: String(e?.message || e) };
      }
    }
    qq = createQqModule({
      config, dataDir: paths.root, logger: log, gateway: qqGateway, memory, wake: wakeQq, stickers, voice, billing: qqBilling,
      turnProbe: async (sceneKey) => sessionPool.isRunning(sceneKey),
      turnPollIntervalMs: 500,
      buildContext: async (opts = {}) => contextBuilder.buildContext(opts),
      now: clock,
    });
  } catch (e) {
    log.error('QQ 聊天模块初始化失败（其余模块继续）', e);
  }

  // ── 统一主动联系：目的机制（purposeful + impulse）──────────────────────────
  let purpose = null;
  try {
    if (qq) {
      purpose = createPurposeService({
        getConfig: () => config, memory, qq, dataDir: paths.root, logger: log, now: clock, self,
      });
      qq.setPurposeSentListener((evt) => purpose.noteSent(evt));
    }
  } catch (e) {
    log.error('目的机制调度器初始化失败（其余模块继续）', e);
  }

  function qqBillingSceneKeys() {
    const keys = new Set();
    try {
      for (const s of sessionPool.list()) if (String(s.kind || '').startsWith('qq:')) keys.add(s.kind);
    } catch {}
    try {
      for (const k of Object.keys(qq?.state?.conversations || {})) if (k.startsWith('qq:')) keys.add(k);
    } catch {}
    return [...keys];
  }

  function qqBillingSnapshot() {
    let conversations = [];
    try { conversations = qq?.status?.().conversations || []; } catch {}
    return qqBilling.snapshot({ conversations });
  }

  let billingPollBusy = false;
  let lastBillingPollAt = 0;
  async function pollQqBilling({ force = false } = {}) {
    if (billingPollBusy) return null;
    const nowMs = clock();
    const every = normalizeQqBillingConfig(config.qq?.billing).pollIntervalMs;
    if (!force && nowMs - lastBillingPollAt < every) return null;
    billingPollBusy = true;
    lastBillingPollAt = nowMs;
    try {
      return await qqBilling.refreshAll({ scenes: qqBillingSceneKeys() });
    } catch (e) {
      log.warn(`QQ 计费用量回读异常：${e?.message || e}`);
      return null;
    } finally {
      billingPollBusy = false;
    }
  }

  async function refreshBiliBilling() {
    if (!bili?.billing?.sync) return null;
    if (config.bili?.billing?.enabled === false) return null;
    try {
      return await bili.billing.sync();
    } catch (e) {
      log.warn(`B站计费用量回读异常：${e?.message || e}`);
      return null;
    }
  }

  function emptyUsageBuckets() {
    return { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
  }

  function biliBillingSnapshot() {
    try {
      if (bili?.billing?.snapshot) return bili.billing.snapshot();
      return {
        ok: false, available: false, enabled: false, tracked: false, currency: 'CNY',
        dailyLimit: 0, spent: 0, remaining: 0, canWatch: false, overLimit: false,
        tokensToday: emptyUsageBuckets(), chargesToday: 0, pricingMode: 'manual', pricing: null,
        today: { day: '', spent: 0, dailyLimit: 0, remaining: 0, canWatch: false, overLimit: false, tokens: emptyUsageBuckets(), charges: 0, lastChargeAt: 0 },
        retained: { days: 0, spent: 0, totalTokens: 0, tokens: emptyUsageBuckets(), charges: 0, rows: [] },
        totals: { spent: 0, totalTokens: 0, tokens: emptyUsageBuckets(), charges: 0 },
        retainDays: 0, lastSyncAt: 0, lastError: 'bili_billing_unavailable', ledgerPath: '',
      };
    } catch (e) {
      return {
        ok: false, available: false, enabled: false, tracked: false, currency: 'CNY',
        dailyLimit: 0, spent: 0, remaining: 0, canWatch: false, overLimit: false,
        tokensToday: emptyUsageBuckets(), chargesToday: 0, pricingMode: 'manual', pricing: null,
        today: { day: '', spent: 0, dailyLimit: 0, remaining: 0, canWatch: false, overLimit: false, tokens: emptyUsageBuckets(), charges: 0, lastChargeAt: 0 },
        retained: { days: 0, spent: 0, totalTokens: 0, tokens: emptyUsageBuckets(), charges: 0, rows: [] },
        totals: { spent: 0, totalTokens: 0, tokens: emptyUsageBuckets(), charges: 0 },
        retainDays: 0, lastSyncAt: 0, lastError: String(e?.message || e), ledgerPath: '',
      };
    }
  }

  function billingOverviewSnapshot() {
    return {
      ok: true,
      updatedAt: clock(),
      qq: qqBillingSnapshot(),
      bili: biliBillingSnapshot(),
      pricing: billingPricing.describe(clock()),
    };
  }

  // ── B站（默认关闭；工具/调度器在启用后启动）────────────────────────
  const reports = createReportService({ roleDir: paths.roleDir, now: clock, logger: log });
  let bili = null;
  let biliWatchStarted = false;
  let biliFingerprint = '';
  async function biliUsageProvider(kind = 'bili') {
    try {
      const r = await sessionPool.readTokenUsage(kind);
      if (r?.ok) return r;
      if (r?.code === 'session_not_found') return { ok: true, usage: null, sessionId: null };
      return r;
    } catch (e) { return { ok: false, error: String(e?.message || e) }; }
  }
  async function notifyBiliOwner(payload = {}) {
    try {
      const qq = runtime.qq;
      const ownerUin = String(config.qq?.ownerUin || config.qzone?.ownerUin || '').trim();
      if (!qq || typeof qq.sendPrivateText !== 'function' || !ownerUin) {
        return { ok: false, error: 'qq_private_unavailable' };
      }
      const title = String(payload.title || payload.bvid || '这条视频').slice(0, 80);
      const text = String(payload.text || '').trim().slice(0, 240);
      const url = String(payload.url || '').trim();
      const lines = [
        `主人～小鲸鱼在 B 站挖到宝啦！`,
        `《${title}》`,
        `我打了 ${payload.score}/20 分`,
        text || String(payload.reason || '').slice(0, 160),
        url,
      ].filter(Boolean);
      const res = await qq.sendPrivateText(ownerUin, lines.join('\n').slice(0, 600));
      if (res?.ok) return { ok: true, via: 'qq', messageId: res?.messageId || res?.result?.messageId || null };
      return { ok: false, error: res?.error || res?.code || 'qq_send_failed', ambiguous: res?.outcome === 'unknown' || res?.code === 'send_unknown' };
    } catch (e) { return { ok: false, error: String(e?.message || e) }; }
  }
  /**
   * B站评论/回复/动态成功后的报备：写入核心报备中心，在 DSH 侧栏「小汐报备」查看。
   * 不再往管理员 QQ 刷报备消息；向主人的推荐仍由 notifyBiliOwner 单独私聊 QQ，保持不变。
   */
  async function reportBiliOutbound(payload = {}) {
    try {
      if (!reports) return { ok: false, code: 'BILI_REPORT_UNAVAILABLE', error: '报备中心未初始化' };
      const entry = reports.add({
        title: payload.title, text: payload.text, kind: payload.kind || 'other',
        bvid: payload.bvid, rpid: payload.rpid, dynId: payload.dynId,
        url: payload.url || biliEntryUrl(payload), source: 'bili',
      });
      return { ok: true, via: 'panel', id: entry.id, reportId: entry.id, at: entry.at, title: entry.title, deduped: entry.deduped === true };
    } catch (e) {
      return { ok: false, code: e?.code || 'BILI_REPORT_FAILED', error: String(e?.message || e) };
    }
  }
  function biliEntryUrl(payload = {}) {
    const bvid = String(payload.bvid || '').trim();
    const rpid = String(payload.rpid || '').trim();
    const dynId = String(payload.dynId || '').trim();
    if (bvid && rpid) return `https://www.bilibili.com/video/${bvid}/#reply${rpid}`;
    if (bvid) return `https://www.bilibili.com/video/${bvid}/`;
    if (dynId) return `https://t.bilibili.com/${dynId}`;
    return '';
  }
  async function wakeBili(taskKind, payload = {}) {
      const preset = String(payload.preset || config.bili?.dsh?.agentPreset || config.bili?.agentPreset || 'whale-core-bili').trim();
      if (!preset) return { ok: false, error: '没有配置 B站 会话预设（bili.dsh.agentPreset）' };
      // 每日花费闸：唤醒前先同步真实 token 用量；达到上限/无法确认预算则不唤醒。
      if (config.bili?.billing?.enabled !== false) {
        try {
          const gate = await runtime.bili?.billing?.check?.();
          if (gate && !gate.canWatch) {
            return {
              ok: false,
              code: gate.reason === 'usage_unavailable' ? 'BILI_BUDGET_CHECK_FAILED' : 'BILI_BUDGET_EXCEEDED',
              error: gate.reason === 'usage_unavailable' ? '无法确认 B 站计费用量，预算闸已阻止本次唤醒。' : '今天的 B 站花费已达上限，今天不再唤醒看视频。',
              billing: gate.summary,
            };
          }
        } catch (e) { log.warn(`B站预算闸检查异常：${e?.message || e}`); }
      }
      let entry;
      try { entry = await sessionPool.ensureSession('bili', { preset }); }
      catch (e) { return { ok: false, error: String(e?.message || e) }; }
      let ctx = '';
      try { ctx = await contextBuilder.buildContext({ sceneKey: 'bili:public', query: String(payload.prompt || '') }); } catch {}
      const prompt = [
        '【B站会话】你在 B站 上以同一个角色的身份活动；这次唤醒只处理下面这件事。',
        `【会话令牌】${entry.token}（调用工具时作为 token 参数原样传入；不要泄露或复述）`,
        nowLine(clock(), config.bili?.timeZone || 'Asia/Shanghai'),
        ctx, payload.prompt || '',
      ].filter(Boolean).join('\n\n');
      try {
        await sessionPool.wake('bili', { preset, prompt, meta: { sceneKey: 'bili:public', taskKind, kind: taskKind } });
        return { ok: true, sessionId: entry.sessionId };
      } catch (e) {
        return { ok: false, error: String(e?.message || e) };
      }
    }
  async function updateBiliAccount(target, account) {
    const key = target === 'owner' ? 'owner' : 'self';
    const prev = config.bili?.[key] || {};
    const next = {
      ...prev,
      mid: String(account?.mid || ''),
      name: String(account?.name || prev.name || (key === 'owner' ? '主人' : '')),
    };
    try {
      if (runtime?.settings?.applyPatch) runtime.settings.applyPatch({ bili: { [key]: next } });
      else config.bili[key] = next;
    } catch (e) {
      config.bili[key] = next;
      log.warn(`B站账号绑定写入配置失败：${e?.message || e}`);
    }
  }
  function biliNotifyUrl() {
    const port = getDshPort();
    return port ? `http://127.0.0.1:${port}${API_PREFIX}/bili/notify-owner` : '';
  }
  function biliReportUrl() {
    const port = getDshPort();
    return port ? `http://127.0.0.1:${port}${API_PREFIX}/reports/ingest` : '';
  }
  function buildBiliModule() {
    return createBiliModule({
      config, dataDir: paths.root, roleDir: paths.roleDir, memory, persona, wake: wakeBili, logger: log, now: clock,
      getNotifyUrl: biliNotifyUrl, getReportUrl: biliReportUrl, updateAccount: updateBiliAccount,
      getQq: () => runtime.qq,
      usageProvider: biliUsageProvider, cancelTurn: (kind) => sessionPool.cancelTurn(kind),
      notifyOwner: notifyBiliOwner, reportOwner: reportBiliOutbound,
      pricing: billingPricing,
    });
  }
  function reloadBiliModule() {
    let nextFp = '';
    try { nextFp = JSON.stringify(config.bili || {}); } catch {}
    if (nextFp === biliFingerprint) return;
    try { bili?.login?.closeAll?.(); } catch {}
    try { bili?.stop?.(); } catch { try { bili?.scheduler?.stop?.(); } catch {} }
    try { bili?.engine?.stopAll?.(); } catch {}
    try {
      bili = buildBiliModule();
      biliFingerprint = nextFp;
      if (runtime) {
        runtime.bili = bili;
        if (runtime.services) runtime.services.bili = bili;
      }
      if (started && !stopped && config.bili?.enabled === true && config.bili?.scheduler?.enabled === true) {
        biliWatchStarted = Boolean(bili.start?.());
      } else {
        biliWatchStarted = false;
      }
    } catch (e) {
      log.error('B站模块重载失败（其余模块继续）', e);
    }
  }
  try {
    bili = buildBiliModule();
    biliFingerprint = JSON.stringify(config.bili || {});
  } catch (e) {
    log.error('B站模块初始化失败（其余模块继续）', e);
  }

  // ── 联网搜索 / 扩展位 ─────────────────────────────────────────────
  let webSearch = null;
  let extensionHost = null;
  const platformRegistry = createPlatformRegistry();
  try {
    webSearch = createWebSearchService({ config, logger: log });
    extensionHost = createExtensionHost({
      config, dataDir: paths.root, logger: log,
      services: { memory, persona, opinions, qzone, qq, bili, webSearch, platforms: platformRegistry },
    });
    try { extensionHost.scan(); } catch (e) { log.warn(`扫描扩展失败：${e?.message || e}`); }
  } catch (e) {
    log.error('联网搜索/扩展宿主初始化失败（其余模块继续）', e);
  }

  // ── 黑话学习（QQ 群入站事件自动捕获显式定义）─────────────────────────
  let slang = null;
  try {
    slang = createSlangLearner({ config, dataDir: paths.root, logger: log, now: clock, memory, webSearch });
    // QQ 群入站事件 → 黑话显式定义自动捕获（不改 QQ 模块；包装 memory.appendEvent 动态派发）
    const baseAppendEvent = memory.appendEvent.bind(memory);
    memory.appendEvent = (event) => {
      const result = baseAppendEvent(event);
      try {
        const sceneKey = String(event?.sceneKey ?? event?.scene_key ?? '');
        if (event && String(event.platform || '').toLowerCase() === 'qq' && sceneKey.startsWith('qq:group:') && event.text) {
          Promise.resolve(slang.observeMessage({ text: String(event.text), sceneKey, platform: 'qq', groupId: sceneKey.split(':')[2] || '' })).catch(() => {});
        }
      } catch {}
      return result;
    };
  } catch (e) { log.error('黑话学习模块初始化失败（其余模块继续）', e); }

  // ── 记忆整理：事件写入后按阈值提前触发（定时轮询仍保留；独立于黑话模块）──
  try {
    const prevAppendForMaintain = memory.appendEvent.bind(memory);
    let maintainKickTimer = null;
    memory.appendEvent = (event) => {
      const result = prevAppendForMaintain(event);
      try {
        if (result && !result.duplicate
          && config.memory?.maintain?.enabled !== false
          && typeof memory.maintenance?.maybeTriggerByEventCount === 'function') {
          if (!maintainKickTimer) {
            maintainKickTimer = setTimeout(() => {
              maintainKickTimer = null;
              try {
                Promise.resolve(memory.maintenance.maybeTriggerByEventCount())
                  .catch((e) => log.warn(`记忆整理阈值触发失败：${e?.message || e}`));
              } catch (e) { log.warn(`记忆整理阈值触发失败：${e?.message || e}`); }
            }, 1500);
            maintainKickTimer.unref?.();
          }
        }
      } catch {}
      return result;
    };
  } catch (e) { log.warn(`记忆整理阈值触发接线失败：${e?.message || e}`); }

  // ── 意见箱定时反思（专用 DSH 会话 opinion_box）────────────────────
  let opinionReflector = null;
  try {
    if (opinions) {
      async function opinionWake(payload = {}) {
        const preset = 'whale-core-opinion';
        if (payload.resetSession) sessionPool.invalidate('opinion_box');
        let entry;
        try { entry = await sessionPool.ensureSession('opinion_box', { preset }); }
        catch (e) { return { ok: false, error: String(e?.message || e) }; }
        const prompt = [
          `【会话令牌】${entry.token}（调用 opinion_box_* 与 memory_* 工具时作为 token 参数原样传入；不要泄露或复述）`,
          payload.prompt || '',
        ].join('\n\n');
        try {
          await sessionPool.wake('opinion_box', {
            preset, prompt, meta: { reflectionRunId: payload.runId || payload.reflectionRunId, source: 'agent_reflection' },
          });
          return { ok: true, sessionId: entry.sessionId };
        } catch (e) {
          return { ok: false, error: String(e?.message || e) };
        }
      }
      opinionReflector = createOpinionReflector({
        opinions, config, logger: log, now: clock, wake: opinionWake,
        materials: createOpinionMaterials({ memory, persona, paths, opinions, variables: personaVariables }),
      });
    }
  } catch (e) {
    log.error('意见箱反思调度初始化失败（其余模块继续）', e);
  }

  const startedAt = clock();
  let started = false;
  let stopped = false;
  let schedulersStarted = false;
  const timers = [];
  let kickQqConnection = null;

  function health() {
    return {
      ok: true,
      app: APP_ID,
      title: APP_TITLE,
      version: VERSION,
      pid: process.pid,
      startedAt,
      uptimeMs: Math.max(0, clock() - startedAt),
      running: started && !stopped,
    };
  }

  function status() {
    const modules = ['memory'];
    if (persona) modules.push('persona');
    if (opinions) modules.push('opinions');
    if (diary) modules.push('diary');
    if (qzone) modules.push('qzone');
    if (snowluma) modules.push('snowluma');
    if (qq) modules.push('qq');
    if (purpose) modules.push('purpose');
    if (bili) modules.push('bili');
    if (webSearch) modules.push('webSearch');
    if (extensionHost) modules.push('extensions');
    if (stickers) modules.push('stickers');
    if (slang) modules.push('slang');
    if (voice) modules.push('voice');
    let memoryStats = null;
    try { memoryStats = memory.stats(); } catch {}
    return {
      ...health(),
      dataDir: paths.root,
      roleId: paths.roleId,
      configPath: loaded.configPath,
      configExists: loaded.exists,
      logLevel: config.logLevel,
      bridge: { host: config.bridge.host, port: config.bridge.port },
      modules,
      memory: memoryStats,
      sessions: sessionPool.list(),
      qzone: (() => { try { return qzone?.status?.() || null; } catch { return null; } })(),
      snowluma: (() => { try { return snowluma?.getStatus?.() || null; } catch { return null; } })(),
      qq: (() => { try { return qq?.status?.() || null; } catch { return null; } })(),
      purpose: (() => { try { return purpose?.status?.() || null; } catch { return null; } })(),
      qqBilling: (() => {
        try {
          const snap = qqBillingSnapshot();
          return {
            totalTokens: snap.total.totalTokens, costMicros: snap.total.costMicros,
            blockedCount: snap.blockedCount, totalBlocked: snap.totalBlocked,
            accountCount: snap.accountCount, groupCount: snap.groupCount,
            status: snap.status,
          };
          } catch { return null; }
        })(),
      biliBilling: (() => {
        try {
          const snap = biliBillingSnapshot();
          return {
            today: snap.today, retained: { days: snap.retained?.days || 0, spent: snap.retained?.spent || 0 },
            totals: snap.totals, pricingMode: snap.pricingMode, pricing: snap.pricing,
            lastSyncAt: snap.lastSyncAt || 0, lastError: snap.lastError || '',
          };
        } catch { return null; }
      })(),
      pricing: (() => { try { return billingPricing.describe(clock()); } catch { return null; } })(),
      bili: (() => { try { return bili?.status?.() || null; } catch { return null; } })(),
      webSearch: (() => { try { return webSearch?.status?.() || null; } catch { return null; } })(),
      extensions: (() => { try { return extensionHost?.list?.() || []; } catch { return []; } })(),
      voice: (() => { try { return voice?.getStatus?.() || null; } catch { return null; } })(),
      vector: (() => {
        try {
          return {
            ...(vectorIndex?.getStatus?.() || {}),
            service: embedder.getStatus(),
            launcher: embeddingLauncher?.getStatus?.() || null,
          };
        } catch { return null; }
      })(),
    };
  }

  function writeRuntimeFile(port) {
    const p = Number(port) || 0;
    if (!p) return false;
    try {
      fs.writeFileSync(path.join(paths.root, 'runtime.json'), JSON.stringify({
        port: p, apiPrefix: API_PREFIX, pid: process.pid, dataDir: paths.root, updatedAt: Date.now(),
      }, null, 2), 'utf8');
      return true;
    } catch { return false; }
  }

  function start() {
    if (started && !stopped) return;
    started = true;
    stopped = false;
    if (startSchedulers && !schedulersStarted) {
      schedulersStarted = true;
      try {
        Promise.resolve(embeddingLauncher.ensure()).then((out) => {
          if (out && out.ok === false && !out.skipped) log.warn(`本地向量服务自动启动失败：${out.error || 'unknown'}`);
          else if (out && out.ok) { try { vectorIndex?.kick?.(); } catch {} }
        }).catch((e) => log.warn(`本地向量服务自动启动异常：${e?.message || e}`));
      } catch (e) { log.warn(`本地向量服务自动启动异常：${e?.message || e}`); }
      try { vectorIndex?.start?.(); } catch (e) { log.warn(`向量索引调度启动失败：${e?.message || e}`); }
      // 嵌入服务看门狗：进程意外退出后自动拉起，并立即续跑索引积压（每 60 秒探活一次，健康时开销极小）
      try {
        const embWatch = setInterval(() => {
          if (stopped || !started) return;
          if (config.memory?.vector?.enabled === false) return;
          Promise.resolve(embeddingLauncher.ensure()).then((out) => {
            if (out && out.ok && out.started) { try { vectorIndex?.kick?.(); } catch {} }
          }).catch(() => {});
        }, 60000);
        try { embWatch.unref?.(); } catch {}
        timers.push(embWatch);
      } catch {}
      try { diary?.startScheduler?.(); } catch (e) { log.error('日记调度启动失败', e); }
      try { self?.startScheduler?.(); } catch (e) { log.error('自我层调度启动失败', e); }
      try { if (schedulersStarted) stickers?.startSemanticIndex?.(); } catch (e) { log.warn(`表情语义索引启动失败：${e?.message || e}`); }
      try {
        if (config.purpose?.enabled === true) purpose?.start?.();
      } catch (e) { log.error('目的机制调度启动失败', e); }
      try { if (opinionReflector && config.opinionBox?.enabled !== false && config.opinionBox?.reflect?.enabled !== false) opinionReflector.start(); } catch (e) { log.error('意见箱反思调度启动失败', e); }
      try { Promise.resolve(extensionHost?.activateEnabled?.()).catch((e) => log.warn(`启用扩展失败：${e?.message || e}`)); } catch (e) { log.warn(`启用扩展失败：${e?.message || e}`); }
      try {
        if (voice && config.voice?.enabled === true && config.voice?.local?.autostart === true) {
          Promise.resolve(voice.startLocalPack?.()).then((out) => {
            if (out && out.ok === false) log.warn(`本地语音包自动启动失败：${out.error || out.code || 'unknown'}`);
          }).catch((e) => log.warn(`本地语音包自动启动异常：${e?.message || e}`));
        }
      } catch (e) { log.warn(`本地语音包自动启动异常：${e?.message || e}`); }
      let snowlumaStarting = false;
      let qqStarting = false;
      const ensureQqConnection = () => {
        if (stopped || !started || !qq || config.qq?.enabled !== true || qqStarting) return;
        let current = null;
        try { current = qq.status?.(); } catch {}
        if (current?.started === true) return;
        qqStarting = true;
        let startPromise;
        try { startPromise = Promise.resolve(qq.start?.()); } catch (e) { startPromise = Promise.reject(e); }
        startPromise.then((out) => {
          let st = null;
          try { st = qq.status?.(); } catch {}
          const startedOk = out?.ok !== false && (out?.started === true || st?.started === true);
          if (!startedOk) {
            const detail = out?.error || out?.code || st?.lastStartError?.error || '未连接';
            log.warn(`QQ 连接启动失败：${detail}；稍后重试`);
            return;
          }
          if (config.qq?.enabled === true) void pollQqBilling({ force: true });
        }).catch((e) => log.warn(`QQ 连接启动异常：${e?.message || e}；稍后重试`))
          .finally(() => { qqStarting = false; });
      };
      kickQqConnection = ensureQqConnection;
      try {
        if (snowluma && typeof snowluma.ensureRunning === 'function' && config.snowluma?.autostart === true) {
          snowlumaStarting = true;
          Promise.resolve(snowluma.ensureRunning()).then((out) => {
            if (out && out.ok === false) log.warn(`SnowLuma 自动启动失败：${out.error || out.code || out.status || 'unknown'}`);
          }).catch((e) => log.warn(`SnowLuma 自动启动异常：${e?.message || e}`))
            .finally(() => { snowlumaStarting = false; try { kickQqConnection?.(); } catch {} });
        } else {
          ensureQqConnection();
        }
      } catch (e) {
        snowlumaStarting = false;
        log.warn(`SnowLuma 自动启动异常：${e?.message || e}`);
        ensureQqConnection();
      }
      try {
        // 先回读/固定已有 QQ 会话基线（历史用量不计入新账本）；之后按配置间隔回读增量。
        if (config.qq?.enabled === true) void pollQqBilling({ force: true });
        const billingWatch = setInterval(() => {
          if (config.qq?.enabled === true) void pollQqBilling();
        }, 1000);
        billingWatch.unref?.(); timers.push(billingWatch);
      } catch (e) { log.warn(`QQ 计费定时回读启动失败：${e?.message || e}`); }
      try {
        if (config.bili?.billing?.enabled !== false) void refreshBiliBilling();
      } catch (e) { log.warn(`B站计费首次回读启动失败：${e?.message || e}`); }
      try {
        if (typeof fetchPricing === 'function') {
          const refreshPrices = () => {
            Promise.resolve(billingPricing.refreshIfStale()).catch((e) => log.warn(`模型单价刷新失败：${e?.message || e}`));
          };
          refreshPrices();
          const priceWatch = setInterval(refreshPrices, 3600 * 1000);
          priceWatch.unref?.(); timers.push(priceWatch);
        }
      } catch (e) { log.warn(`模型单价定时刷新启动失败：${e?.message || e}`); }
      try {
        if (bili && config.bili?.enabled === true && config.bili?.scheduler?.enabled === true) {
          biliWatchStarted = Boolean(bili.start?.());
        }
      } catch (e) { log.warn(`B站调度启动失败：${e?.message || e}`); }
      const watchMs = Number.isFinite(Number(platformWatchIntervalMs)) && Number(platformWatchIntervalMs) >= 10
        ? Number(platformWatchIntervalMs) : 5000;
      const platformWatch = setInterval(() => {
        try {
          if (!snowlumaStarting) ensureQqConnection();
        } catch {}
        try {
          if (!biliWatchStarted && bili && config.bili?.enabled === true && config.bili?.scheduler?.enabled === true) {
            biliWatchStarted = Boolean(bili.start?.());
          }
        } catch {}
      }, watchMs);
      platformWatch.unref?.(); timers.push(platformWatch);
      try { if (memory.maintenance && config.memory?.maintain?.enabled !== false) memory.maintenance.startScheduler?.(); } catch (e) { log.warn(`整理器调度启动失败：${e?.message || e}`); }
      try { if (memory.consolidation && config.memory?.consolidation?.enabled !== false) memory.consolidation.startScheduler?.(); } catch (e) { log.warn(`睡眠整理调度启动失败：${e?.message || e}`); }
      try { if (memory.auditNightly && config.memory?.audit?.enabled !== false) (memory.auditNightly.startScheduler || memory.auditNightly.startAuditScheduler || memory.auditNightly.start)?.call(memory.auditNightly); } catch (e) { log.warn(`夜间审计调度启动失败：${e?.message || e}`); }
      try { if (memory.working && config.memory?.workingMemory?.enabled !== false) memory.working.startScheduler?.(); } catch {}
      try { if (memory.reminders && config.memory?.reminders?.enabled !== false) memory.reminders.startScheduler?.(); } catch {}
      try { if (memory.selfActions && typeof memory.selfActions.pruneExpired === 'function') { const iv = setInterval(() => { try { memory.selfActions.pruneExpired({ now: clock() }); } catch {} }, 6 * 3600000); iv.unref?.(); timers.push(iv); } } catch {}
      try { if (slang?.tick) { const iv = setInterval(() => { try { slang.tick({ now: clock() }); } catch {} }, 6 * 3600000); iv.unref?.(); timers.push(iv); } } catch {}
      try {
        if (qzone) {
          // QQ空间轮询改为「自适应间隔」：
          // - 正常时按 config.qzone.pollIntervalMs 轮询（每次读取最新配置，设置保存后热生效）；
          // - 拉取失败（尤其 -10000「使用人数过多」限流）时指数退避，最高 10 分钟一次，
          //   恢复成功立即回到基础间隔；不再用固定 setInterval 在限流期间持续撞接口。
          const QZONE_BACKOFF_MAX_MS = 10 * 60 * 1000;
          const QZONE_BACKOFF_MAX_LEVEL = 4;
          const QZONE_RATE_LIMIT_RE = /-10000|使用人数过多|rate[- ]?limit|network busy|-10001/i;
          let polling = false;
          let backoffLevel = 0;
          let nextPollAt = Date.now() + 3000;
          const qzoneBaseEvery = () => Math.max(2000, Number(config.qzone?.pollIntervalMs) || 20000);
          const poll = async () => {
            if (polling || stopped || !qzone) return;
            if (config.qzone?.enabled !== true) { nextPollAt = Date.now() + qzoneBaseEvery(); return; }
            polling = true;
            try {
              const r = await qzone.pollOnce();
              const errors = Array.isArray(r?.errors) ? r.errors : [];
              if (errors.length) {
                log.warn(`QQ空间轮询有错误：${errors.slice(0, 3).join('；')}`);
                backoffLevel = Math.min(backoffLevel + 1, QZONE_BACKOFF_MAX_LEVEL);
                const wait = Math.min(qzoneBaseEvery() * 2 ** backoffLevel, QZONE_BACKOFF_MAX_MS);
                nextPollAt = Date.now() + wait;
                if (errors.some((s) => QZONE_RATE_LIMIT_RE.test(String(s || '')))) {
                  log.warn(`QQ空间接口限流/繁忙，轮询退避 ${Math.round(wait / 1000)} 秒后再试（第 ${backoffLevel} 级）`);
                }
              } else {
                backoffLevel = 0;
                nextPollAt = Date.now() + qzoneBaseEvery();
              }
            } catch (e) {
              log.warn(`QQ空间轮询异常：${e?.message || e}`);
              backoffLevel = Math.min(backoffLevel + 1, QZONE_BACKOFF_MAX_LEVEL);
              nextPollAt = Date.now() + Math.min(qzoneBaseEvery() * 2 ** backoffLevel, QZONE_BACKOFF_MAX_MS);
            }
            finally { polling = false; }
          };
          const qzIv = setInterval(() => { if (Date.now() >= nextPollAt) void poll(); }, 1000);
          qzIv.unref?.(); timers.push(qzIv);
        }
      } catch (e) { log.warn(`QQ空间调度启动失败：${e?.message || e}`); }
      try {
        if (opinions && config.opinionBox?.enabled !== false) {
          const iv = setInterval(() => {
            void (async () => {
              try { await opinions.processNotificationRetries?.({ now: clock() }); } catch {}
              try { await opinions.retryMemoryWrites?.({ now: clock() }); } catch {}
            })();
          }, 60000);
          iv.unref?.(); timers.push(iv);
        }
      } catch {}
    }
    log.info(`运行时启动：role=${paths.roleId} dataDir=${paths.root} config=${loaded.configPath}`);
  }

  function stop() {
    if (!started || stopped) return;
    stopped = true;
    kickQqConnection = null;
    for (const t of timers.splice(0)) { try { clearTimeout(t); clearInterval(t); } catch {} }
    try { if (schedulersStarted) diary?.stop?.(); } catch {}
    try { if (schedulersStarted) self?.stop?.(); } catch {}
    try { if (schedulersStarted) purpose?.stop?.(); } catch {}
    try { if (schedulersStarted) opinionReflector?.stop?.(); } catch {}
    try { if (schedulersStarted) memory.maintenance?.stop?.(); } catch {}
    try { if (schedulersStarted) memory.consolidation?.stop?.(); } catch {}
    try { stickers?.stopSemanticIndex?.(); } catch {}
    try { if (vectorIndex) vectorIndex.stop?.(); } catch {}
    try { if (schedulersStarted) (memory.auditNightly?.stop || memory.auditNightly?.stopScheduler)?.call(memory.auditNightly); } catch {}
    try { if (schedulersStarted) memory.working?.stopScheduler?.(); } catch {}
    try { if (schedulersStarted) memory.reminders?.stopScheduler?.(); } catch {}
    try { if (schedulersStarted) bili?.stop?.(); } catch { try { bili?.scheduler?.stop?.(); } catch {} }
    try { if (schedulersStarted) bili?.login?.closeAll?.(); } catch {}
    try { if (schedulersStarted) bili?.engine?.stopAll?.(); } catch {}
    biliWatchStarted = false;
    try { if (schedulersStarted) Promise.resolve(extensionHost?.deactivateAll?.()).catch(() => {}); } catch {}
    try { if (typeof runtime.qq?.stop === 'function') runtime.qq.stop(); } catch {}
    schedulersStarted = false;
    try { db.close(); } catch {}
    log.info('运行时停止');
  }

  // ── 小汐表情包库（侧栏管理）辅助：本地文件路径 / 情绪词表 / 面板投影 ──
  const STICKER_FILES_DIR = path.join(paths.root, 'state', 'stickers', 'files');
  function stickerLocalPathOf(entry) {
    const raw = String(entry?.file || '').trim();
    if (!raw || !/^file:\/\//i.test(raw)) return '';
    let p;
    try { p = fileURLToPath(raw); } catch { return ''; }
    const abs = path.resolve(p);
    const rel = path.relative(STICKER_FILES_DIR, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return '';
    try { if (!fs.statSync(abs).isFile()) return ''; } catch { return ''; }
    return abs;
  }
  function stickerMimeByExt(file) {
    const ext = path.extname(String(file || '')).toLowerCase();
    if (ext === '.png') return 'image/png';
    if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
    if (ext === '.gif') return 'image/gif';
    if (ext === '.webp') return 'image/webp';
    return '';
  }
  function stickerSplitList(v) {
    if (Array.isArray(v)) return v.map((x) => String(x ?? '').trim()).filter(Boolean);
    return String(v ?? '').split(/[,，、;；\n]+/).map((x) => x.trim()).filter(Boolean);
  }
  function stickerEmotionsTable() {
    try { return Array.isArray(stickers?.config?.emotions) ? stickers.config.emotions : []; } catch { return []; }
  }
  function stickerEmotionKey(raw) {
    const s = String(raw ?? '').trim();
    if (!s) return '';
    const table = stickerEmotionsTable();
    const hit = table.find((x) => x && (x.key === s.toLowerCase() || x.label === s || (x.label && s.includes(x.label))));
    return hit ? hit.key : '';
  }
  function stickerEmotionLabel(key) {
    const hit = stickerEmotionsTable().find((x) => x && x.key === key);
    return hit ? String(hit.label || key) : String(key || '');
  }
  function stickerPanelStats() {
    try {
      const all = stickers ? stickers.list({}) : [];
      const qqCount = all.filter((e) => e.source === 'qq').length;
      return { total: all.length, local: all.length - qqCount, qq: qqCount, disabled: all.filter((e) => e.enabled === false).length };
    } catch { return { total: 0, local: 0, qq: 0, disabled: 0 }; }
  }
  function stickerAdminView(entry) {
    if (!entry) return null;
    const localPath = stickerLocalPathOf(entry);
    const remote = /^https?:\/\//i.test(String(entry.url || '')) ? String(entry.url) : '';
    return {
      id: entry.id, no: entry.no ?? null, ref: entry.no ? `#${String(entry.no).padStart(2, '0')}` : String(entry.id || ''),
      source: entry.source === 'qq' ? 'qq' : 'manual', local: !!localPath,
      emotion: entry.emotion || '', emotionLabel: stickerEmotionLabel(entry.emotion),
      emotionAlt: Array.isArray(entry.emotionAlt) ? entry.emotionAlt : [],
      desc: entry.desc || '', content: entry.content || '', localNote: entry.localNote || '', usage: entry.usage || '',
      keywords: Array.isArray(entry.keywords) ? entry.keywords : [], tags: Array.isArray(entry.tags) ? entry.tags : [],
      useCount: Number(entry.useCount) || 0, enabled: entry.enabled !== false, md5: entry.md5 || '',
      createdAt: entry.createdAt || '', updatedAt: entry.updatedAt || '',
      imageUrl: `${API_PREFIX}/stickers/image?id=${encodeURIComponent(entry.id)}`,
      hasImage: !!(localPath || remote), remoteUrl: remote,
    };
  }

  async function handleRequest(req, res) {
    if (!isLoopbackAddress(req.socket?.remoteAddress)) {
      return sendJson(res, 403, { ok: false, error: 'forbidden', message: '只接受本机回环访问' });
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    let suffix = url.pathname;
    if (suffix === API_PREFIX) suffix = '/';
    else if (suffix.startsWith(`${API_PREFIX}/`)) suffix = suffix.slice(API_PREFIX.length);
    try { writeRuntimeFile(req.socket?.localPort); } catch {}

    try {
      if (suffix === '/health') {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return sendJson(res, 200, health());
      }
      if (suffix === '/status') {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return sendJson(res, 200, status());
      }
      if (suffix === '/snowluma/status' && req.method === 'GET') {
        if (!snowluma) return sendJson(res, 503, { ok: false, error: 'snowluma_launcher_unavailable' });
        const out = typeof snowluma.refreshStatus === 'function'
          ? await snowluma.refreshStatus()
          : (snowluma.getStatus?.() || {});
        return sendJson(res, 200, { ok: true, ...(out || {}) });
      }
      if (suffix === '/settings') {
        if (req.method === 'GET') return sendJson(res, 200, runtime.settings.payload());
        if (req.method === 'PUT' || req.method === 'POST') {
          const body = await readJsonBody(req);
          const patch = body && typeof body === 'object' ? (body.patch ?? body.values ?? body) : null;
          if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return sendJson(res, 400, { ok: false, error: 'invalid_setting', message: '需要 { patch: {...} }' });
          const values = runtime.settings.applyPatch(patch);
          return sendJson(res, 200, { ok: true, values, message: '设置已保存' });
        }
        return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      }
      if (suffix === '/settings/reset') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        const body = await readJsonBody(req);
        const scope = String(body?.scope || 'all');
        const values = runtime.settings.resetScope(scope);
        return sendJson(res, 200, { ok: true, values, scope, message: '已恢复默认' });
      }
      if (suffix === '/settings/preset') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        const body = await readJsonBody(req);
        const values = runtime.settings.applyPreset(String(body?.id || ''));
        return sendJson(res, 200, { ok: true, values, id: body?.id, message: '预设已应用' });
      }
      // ── 人格卡 / 私聊规则 / 群聊规则 · 设置页直接编辑 ─────────────
      if (suffix === '/persona/docs') {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return sendJson(res, 200, { ...personaDocs.readAll(), variables: personaVariables() });
      }
      const personaDocMatch = /^\/persona\/docs\/([^/]+)$/.exec(suffix);
      if (personaDocMatch) {
        const kind = personaDocMatch[1];
        if (req.method === 'GET') return sendJson(res, 200, personaDocs.read(kind));
        if (req.method === 'PUT' || req.method === 'POST') {
          // 每份最长 20 万字，给足请求体上限（默认 512 KiB 对中文长文不够用）。
          const body = await readJsonBody(req, 4 * 1024 * 1024);
          const out = personaDocs.save(kind, { content: body?.content, baseHash: body?.baseHash });
          return sendJson(res, 200, out);
        }
        return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      }
      const personaDocBackupMatch = /^\/persona\/docs\/([^/]+)\/backup$/.exec(suffix);
      if (personaDocBackupMatch) {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        const kind = personaDocBackupMatch[1];
        return sendJson(res, 200, personaDocs.readBackup(kind, url.searchParams.get('name') || ''));
      }
      // ── 成长层 / 关系层 · 侧栏面板接口 ──────────────────────────────────
      if (await handlePersonaAdmin({ req, res, url, suffix, persona, readJsonBody, sendJson })) return;
      // ── 自我层（数字生命）：只读状态 / 手动触发一次自省 ────────────────
      if (suffix === '/self/status') {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        if (!self) return sendJson(res, 503, { ok: false, error: 'self_unavailable' });
        const tz = config.self?.reflect?.timeZone || 'Asia/Shanghai';
        const today = dayString(clock(), tz);
        return sendJson(res, 200, {
          ok: true,
          ...self.getStatus(),
          profile: self.getProfile(),
          versions: self.listVersions(10).map((v) => ({ version: v.version, section: v.section, reason: v.reason, createdAt: v.createdAt })),
          declines: self.listDeclines(10),
          lastRun: self.getRun(today),
          preview: self.previewBlock(),
        });
      }
      if (suffix === '/self/reflect') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        if (!self) return sendJson(res, 503, { ok: false, error: 'self_unavailable' });
        const body = await readJsonBody(req);
        const tz = config.self?.reflect?.timeZone || 'Asia/Shanghai';
        const day = String(body?.day || dayString(clock(), tz)).trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return sendJson(res, 400, { ok: false, error: 'invalid_day' });
        const out = await self.reflectForDay(day, { trigger: 'manual', force: body?.force === true });
        return sendJson(res, 200, out);
      }
      if (suffix === '/self/panel') {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        if (!self) return sendJson(res, 503, { ok: false, error: 'self_unavailable' });
        try {
          const cfg = self.settings();
          return sendJson(res, 200, {
            ok: true,
            updatedAt: clock(),
            ...self.getStatus(),
            profile: self.getProfile(),
            versions: self.listVersions(30),
            runs: self.listRuns(20),
            intentions: self.listIntentions({ limit: 50 }),
            declines: self.listDeclines(20),
            preview: self.previewBlock(),
            config: {
              wakeGapHours: cfg.wakeGapHours,
              blockMaxChars: cfg.blockMaxChars,
              wakeBlockMaxChars: cfg.wakeBlockMaxChars,
              reflect: {
                time: cfg.reflect.time, timeZone: cfg.reflect.timeZone,
                profileMaxChars: cfg.reflect.profileMaxChars,
                revisionCooldownDays: cfg.reflect.revisionCooldownDays,
                sectionCooldownDays: cfg.reflect.sectionCooldownDays,
                intentionsActiveMax: cfg.reflect.intentionsActiveMax,
                useDiary: cfg.reflect.useDiary,
              },
            },
          });
        } catch (e) {
          return sendJson(res, 500, { ok: false, error: String(e?.message || e) });
        }
      }
      if (suffix === '/self/bootstrap') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        if (!self) return sendJson(res, 503, { ok: false, error: 'self_unavailable' });
        const body = await readJsonBody(req);
        if (body?.reset === true || body?.force === true) self.resetProfile();
        const out = await self.ensureBootstrap({ useDiary: typeof body?.useDiary === 'boolean' ? body.useDiary : undefined });
        return sendJson(res, 200, { ...out, profile: self.getProfile() });
      }
      if (suffix === '/overview') {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        const overview = { ok: true, ...status() };
        try { if (diary?.getStatus) overview.diary = await diary.getStatus(); } catch {}
        try { if (opinions?.stats) overview.opinions = opinions.stats(); } catch {}
        try { if (persona?.listGrowth) overview.growth = { active: (persona.listGrowth({ status: 'active' }) || []).length }; } catch {}
        return sendJson(res, 200, overview);
      }
      if (suffix === '/sidebar-summary' && req.method === 'GET') {
        const mem = memory.stats().memories;
        const op = opinions?.stats ? opinions.stats() : null;
        let diaries = [];
        try {
          if (diary?.listDiaries) diaries = await diary.listDiaries();
        } catch (e) {
          log.warn(`侧边栏日记计数失败：${e?.message || e}`);
        }
        diaries = diaries.slice().sort((a, b) => String(b.date).localeCompare(String(a.date)));
        let growthActive = 0;
        let growthCandidate = 0;
        let relTotal = 0;
        let relArchived = 0;
        try {
          if (persona?.listGrowth) {
            for (const t of persona.listGrowth({})) {
              if (t.status === 'active') growthActive += 1;
              else if (t.status === 'candidate') growthCandidate += 1;
            }
          }
        } catch (e) { log.warn(`侧边栏成长计数失败：${e?.message || e}`); }
        try {
          if (persona?.listRelationships) {
            const rels = persona.listRelationships({ includeArchived: true });
            relTotal = rels.length;
            relArchived = rels.filter((r) => r.archived === true).length;
          }
        } catch (e) { log.warn(`侧边栏关系计数失败：${e?.message || e}`); }
        return sendJson(res, 200, {
          ok: true,
          memory: { total: mem.total, daily: mem.daily, permanent: mem.permanent },
          opinions: { total: Number(op?.total) || 0, open: Number(op?.open) || 0 },
          diary: { total: diaries.length, latestDate: diaries[0]?.date ?? null },
          reports: reports.stats(),
          stickers: stickerPanelStats(),
          growth: { active: growthActive, candidate: growthCandidate },
          relationships: { total: relTotal, archived: relArchived },
        });
      }
      // ── 小汐报备 · 侧栏查看 / 已读 / 引擎内部写入 ─────────────────────
      if (suffix === '/reports' && req.method === 'GET') {
        const limit = Number(url.searchParams.get('limit')) || 100;
        const offset = Number(url.searchParams.get('offset')) || 0;
        const kind = String(url.searchParams.get('kind') || '');
        const group = String(url.searchParams.get('group') || '');
        const unread = url.searchParams.get('unread') === '1' || url.searchParams.get('unread') === 'true';
        const q = String(url.searchParams.get('q') || '');
        return sendJson(res, 200, { ok: true, ...reports.list({ limit, offset, kind, group, unread, q }) });
      }
      if (suffix === '/reports/read' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const out = reports.markRead({ id: body?.id, ids: body?.ids, all: body?.all === true });
        return sendJson(res, 200, { ok: true, ...out });
      }
      if (suffix === '/reports/ingest' && req.method === 'POST') {
        const token = String(req.headers['x-console-token'] || '').trim();
        const expected = String(runtime.bili?.engine?.notifyToken || '').trim();
        if (!expected || token !== expected) return sendJson(res, 403, { ok: false, error: 'bad_report_token' });
        const body = await readJsonBody(req);
        try {
          const entry = reports.add({
            title: body?.title, text: body?.message ?? body?.text, kind: body?.kind,
            bvid: body?.bvid, rpid: body?.rpid, dynId: body?.dynId, url: body?.url,
            source: body?.source || 'bili', at: body?.at,
          });
          return sendJson(res, 200, { ok: true, report: entry });
        } catch (e) {
          if (String(e?.code || '') === 'empty_report') return sendJson(res, 400, { ok: false, error: 'empty_message' });
          throw e;
        }
      }
      // ── 小汐表情包库 · 侧栏查看 / 编辑 / 增添 / 删除 / 同步 QQ 收藏 ─────
      if (suffix === '/stickers' && req.method === 'GET') {
        if (!stickers) return sendJson(res, 503, { ok: false, error: 'stickers_unavailable', message: '表情包服务未初始化' });
        const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit')) || 60));
        const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
        const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
        const emotion = String(url.searchParams.get('emotion') || '').trim();
        const source = String(url.searchParams.get('source') || '').trim();
        let arr = stickers.list({});
        if (source === 'local') arr = arr.filter((e) => e.source !== 'qq');
        else if (source === 'qq') arr = arr.filter((e) => e.source === 'qq');
        if (emotion) arr = arr.filter((e) => e.emotion === emotion);
        if (q) {
          arr = arr.filter((e) => {
            const hay = [e.id, e.desc, e.content, e.localNote, e.usage, String(e.no), e.emotion, ...(e.keywords || []), ...(e.tags || []), ...(e.emotionAlt || [])].join(' ').toLowerCase();
            return hay.includes(q);
          });
        }
        arr = arr.slice().sort((a, b) => (Number(a.no) || 0) - (Number(b.no) || 0) || String(a.id).localeCompare(String(b.id)));
        const total = arr.length;
        const items = arr.slice(offset, offset + limit).map(stickerAdminView);
        return sendJson(res, 200, { ok: true, total, offset, limit, items, stats: stickerPanelStats(), emotions: stickerEmotionsTable().map((x) => ({ key: x.key, label: x.label })) });
      }
      if (suffix === '/stickers/image' && req.method === 'GET') {
        if (!stickers) return sendJson(res, 503, { ok: false, error: 'stickers_unavailable' });
        const id = String(url.searchParams.get('id') || url.searchParams.get('ref') || '').trim();
        const entry = id ? stickers.get(id) : null;
        if (!entry) return sendJson(res, 404, { ok: false, error: 'sticker_not_found' });
        const lp = stickerLocalPathOf(entry);
        if (lp) {
          try {
            const buf = fs.readFileSync(lp);
            const mime = stickerMimeByExt(lp) || 'application/octet-stream';
            return sendBinary(res, 200, buf, mime, { 'Cache-Control': 'private, max-age=3600' });
          } catch { return sendJson(res, 404, { ok: false, error: 'sticker_image_missing' }); }
        }
        const remote = /^https?:\/\//i.test(String(entry.url || '')) ? String(entry.url) : '';
        if (remote) { res.writeHead(302, { Location: remote, 'Cache-Control': 'private, max-age=300' }); res.end(); return; }
        return sendJson(res, 404, { ok: false, error: 'sticker_no_image' });
      }
      if (suffix === '/stickers/update' && req.method === 'POST') {
        if (!stickers) return sendJson(res, 503, { ok: false, error: 'stickers_unavailable' });
        const body = await readJsonBody(req);
        const id = String(body?.id || '').trim();
        if (!id) return sendJson(res, 400, { ok: false, error: 'invalid_args', message: '缺少 id' });
        const entry = stickers.get(id);
        if (!entry) return sendJson(res, 404, { ok: false, error: 'sticker_not_found', message: '找不到这张表情' });
        const rp = body?.patch && typeof body.patch === 'object' ? body.patch : {};
        const patch = {};
        if ('desc' in rp) patch.desc = String(rp.desc ?? '').trim();
        if ('localNote' in rp) patch.localNote = String(rp.localNote ?? '').trim();
        else if ('note' in rp) patch.localNote = String(rp.note ?? '').trim();
        if ('content' in rp) patch.content = String(rp.content ?? '').trim();
        if ('usage' in rp) patch.usage = String(rp.usage ?? '').trim();
        if ('keywords' in rp) patch.keywords = stickerSplitList(rp.keywords).slice(0, 8);
        if ('tags' in rp) patch.tags = stickerSplitList(rp.tags).slice(0, 20);
        if ('enabled' in rp) patch.enabled = rp.enabled !== false;
        if ('emotion' in rp) {
          const raw = String(rp.emotion ?? '').trim();
          const key = stickerEmotionKey(raw);
          if (raw && !key) return sendJson(res, 400, { ok: false, error: 'invalid_emotion', message: `无效的情绪：${raw}` });
          patch.emotion = key || 'neutral';
        }
        if ('emotionAlt' in rp) {
          const keys = [];
          for (const item of stickerSplitList(rp.emotionAlt)) {
            const key = stickerEmotionKey(item);
            if (!key) return sendJson(res, 400, { ok: false, error: 'invalid_emotion', message: `无效的副情绪：${item}` });
            if (!keys.includes(key)) keys.push(key);
          }
          patch.emotionAlt = keys.slice(0, 2);
        }
        if (!Object.keys(patch).length) return sendJson(res, 400, { ok: false, error: 'invalid_args', message: '没有可保存的字段' });
        try {
          const updated = stickers.update(entry.id, patch);
          if (!updated) return sendJson(res, 404, { ok: false, error: 'sticker_not_found', message: '找不到这张表情' });
          return sendJson(res, 200, { ok: true, sticker: stickerAdminView(updated), message: '已保存' });
        } catch (e) {
          return sendJson(res, 400, { ok: false, error: e?.code || 'sticker_update_failed', message: String(e?.message || e) });
        }
      }
      if (suffix === '/stickers/delete' && req.method === 'POST') {
        if (!stickers) return sendJson(res, 503, { ok: false, error: 'stickers_unavailable' });
        const body = await readJsonBody(req);
        const id = String(body?.id || '').trim();
        if (!id) return sendJson(res, 400, { ok: false, error: 'invalid_args', message: '缺少 id' });
        const entry = stickers.get(id);
        if (!entry) return sendJson(res, 404, { ok: false, error: 'sticker_not_found', message: '找不到这张表情' });
        let qqDeleted = false;
        if (entry.source === 'qq') {
          if (!qq || typeof qq.adminDeleteSticker !== 'function') return sendJson(res, 503, { ok: false, error: 'qq_unavailable', message: 'QQ 模块未就绪，无法从 QQ 收藏删除' });
          const out = await qq.adminDeleteSticker(entry);
          if (!out?.ok) return sendJson(res, 502, { ok: false, error: out?.error || 'qq_delete_failed', message: `QQ 收藏删除失败：${out?.error || 'unknown'}` });
          qqDeleted = out.qqDeleted === true;
        }
        const lp = stickerLocalPathOf(entry);
        try { stickers.remove(entry.id); } catch (e) { return sendJson(res, 500, { ok: false, error: 'delete_failed', message: String(e?.message || e) }); }
        if (lp) { try { fs.unlinkSync(lp); } catch {} }
        return sendJson(res, 200, { ok: true, removed: true, qqDeleted, message: qqDeleted ? '已从 QQ 收藏和本地表情库删除' : '已从本地表情库删除' });
      }
      if (suffix === '/stickers/add' && req.method === 'POST') {
        if (!stickers) return sendJson(res, 503, { ok: false, error: 'stickers_unavailable' });
        const body = await readJsonBody(req, 16 * 1024 * 1024);
        const dataUrl = String(body?.dataUrl ?? '').trim();
        const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/.exec(dataUrl);
        if (!m) return sendJson(res, 400, { ok: false, error: 'invalid_image', message: '需要图片 dataUrl（PNG/JPEG/GIF/WebP）' });
        let buf;
        try { buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64'); } catch { return sendJson(res, 400, { ok: false, error: 'invalid_image', message: '图片 base64 解码失败' }); }
        let ext = '';
        if (buf.length > 11 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) ext = '.png';
        else if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) ext = '.jpg';
        else if (buf.slice(0, 6).toString('ascii') === 'GIF87a' || buf.slice(0, 6).toString('ascii') === 'GIF89a') ext = '.gif';
        else if (buf.length > 12 && buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') ext = '.webp';
        if (!ext) return sendJson(res, 400, { ok: false, error: 'invalid_image', message: '只支持 PNG / JPEG / GIF / WebP 图片' });
        const maxBytes = Math.max(256 * 1024, Math.min(20 * 1024 * 1024, Number(config?.media?.maxBytes) || 8 * 1024 * 1024));
        if (buf.length > maxBytes) return sendJson(res, 413, { ok: false, error: 'image_too_large', message: `图片过大（上限 ${Math.floor(maxBytes / 1024)} KB）` });
        const md5 = createHash('md5').update(buf).digest('hex').toUpperCase();
        const dup = stickers.list({}).find((e) => e.md5 && String(e.md5).toUpperCase() === md5);
        if (dup) return sendJson(res, 409, { ok: false, error: 'duplicate_sticker', message: `这张图已在表情库里（${dup.no ? '#' + String(dup.no).padStart(2, '0') : dup.id}）` });
        const emotionRaw = String(body?.emotion ?? '').trim();
        const emotion = emotionRaw ? stickerEmotionKey(emotionRaw) : '';
        if (emotionRaw && !emotion) return sendJson(res, 400, { ok: false, error: 'invalid_emotion', message: `无效的情绪：${emotionRaw}` });
        const altKeys = [];
        for (const item of stickerSplitList(body?.emotionAlt)) {
          const k = stickerEmotionKey(item);
          if (!k) return sendJson(res, 400, { ok: false, error: 'invalid_emotion', message: `无效的副情绪：${item}` });
          if (k !== emotion && !altKeys.includes(k)) altKeys.push(k);
        }
        try {
          fs.mkdirSync(STICKER_FILES_DIR, { recursive: true });
          const tag = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
          const id = `up_${tag}`;
          const abs = path.join(STICKER_FILES_DIR, `${id}${ext}`);
          fs.writeFileSync(abs, buf);
          const added = stickers.add({
            id, resId: id, source: 'manual', url: '', file: pathToFileURL(abs).href, md5,
            desc: String(body?.desc ?? '').trim(), content: String(body?.content ?? '').trim(),
            localNote: String(body?.localNote ?? body?.note ?? '').trim(), usage: String(body?.usage ?? '').trim(),
            emotion: emotion || undefined, emotionAlt: altKeys.slice(0, 2),
            keywords: stickerSplitList(body?.keywords).slice(0, 8), tags: stickerSplitList(body?.tags).slice(0, 20),
          });
          if (!added) { try { fs.unlinkSync(abs); } catch {} return sendJson(res, 500, { ok: false, error: 'sticker_add_failed', message: '写入表情库失败' }); }
          return sendJson(res, 200, { ok: true, sticker: stickerAdminView(added), message: `已增添（${added.no ? '#' + String(added.no).padStart(2, '0') : added.id}）` });
        } catch (e) {
          return sendJson(res, 400, { ok: false, error: e?.code || 'sticker_add_failed', message: String(e?.message || e) });
        }
      }
      if (suffix === '/stickers/sync' && req.method === 'POST') {
        if (!qq || typeof qq.syncStickersFromQq !== 'function') return sendJson(res, 503, { ok: false, error: 'qq_unavailable', message: 'QQ 模块未就绪' });
        const out = await qq.syncStickersFromQq({ force: true, count: 500, bypassThrottle: true });
        if (!out?.ok) return sendJson(res, 502, { ok: false, error: out?.error || 'sync_failed', message: `同步 QQ 收藏失败：${out?.error || 'unknown'}` });
        return sendJson(res, 200, { ok: true, ...out, message: `QQ 收藏同步完成：新增 ${Number(out.added) || 0}，更新 ${Number(out.updated) || 0}` });
      }
      // ── 表情匹配调试（侧栏「小汐表情调试」）────────────────────────────────
      if (suffix === '/stickers/semantic' && req.method === 'GET') {
        if (!stickers) return sendJson(res, 503, { ok: false, error: 'stickers_unavailable', message: '表情包服务未初始化' });
        return sendJson(res, 200, { ok: true, semantic: stickers.getSemanticStatus() });
      }
      if (suffix === '/stickers/semantic/rebuild' && req.method === 'POST') {
        if (!stickers) return sendJson(res, 503, { ok: false, error: 'stickers_unavailable', message: '表情包服务未初始化' });
        try {
          const st = await stickers.refreshSemanticIndex({ force: true });
          return sendJson(res, 200, { ok: true, semantic: st, message: `表情语义索引已重建：${st.indexed}/${st.total}` });
        } catch (e) {
          return sendJson(res, 500, { ok: false, error: 'semantic_rebuild_failed', message: String(e?.message || e).slice(0, 300) });
        }
      }
      if (suffix === '/stickers/debug' && req.method === 'GET') {
        if (!stickers) return sendJson(res, 503, { ok: false, error: 'stickers_unavailable', message: '表情包服务未初始化' });
        const text = url.searchParams.get('text') || '';
        const mode = url.searchParams.get('mode') === 'reply' ? 'reply' : 'incoming';
        const max = Number(url.searchParams.get('max')) || 8;
        const sceneKey = String(url.searchParams.get('sceneKey') || '').trim();
        try {
          const out = await stickers.debugMatch(text, { mode, max });
          out.candidates = (out.candidates || []).map((c) => ({
            ...c,
            imageUrl: `${API_PREFIX}/stickers/image?id=${encodeURIComponent(c.id)}`,
          }));
          out.pacing = sceneKey && qq?.getStickerPacing ? qq.getStickerPacing(sceneKey) : null;
          out.pacingAll = qq?.getStickerPacing ? qq.getStickerPacing('') : null;
          out.sceneKey = sceneKey;
          out.policyConfig = {
            defaultPolicy: config.qq?.sticker?.policy || 'encourage',
            remindAfterMisses: config.qq?.sticker?.remindAfterMisses ?? 2,
            autoFollowMode: config.qq?.sticker?.autoFollowMode || 'shadow',
          };
          return sendJson(res, 200, out);
        } catch (e) {
          return sendJson(res, 500, { ok: false, error: 'stickers_debug_failed', message: String(e?.message || e).slice(0, 300) });
        }
      }
      if (suffix === '/stickers/policy' && req.method === 'POST') {
        if (!qq || typeof qq.setStickerPolicy !== 'function') return sendJson(res, 503, { ok: false, error: 'qq_unavailable', message: 'QQ 模块未就绪' });
        const body = await readJsonBody(req);
        const out = qq.setStickerPolicy(String(body?.sceneKey || ''), String(body?.policy ?? ''));
        return sendJson(res, out?.ok ? 200 : 400, out);
      }
      // ── 小汐语音管家 · 本地语音包状态 / 启停 / 试听 / 素材 ──────────────
      if (suffix.startsWith('/voice/assets/') && req.method === 'GET') {
        const name = suffix.slice('/voice/assets/'.length);
        const asset = Object.prototype.hasOwnProperty.call(VOICE_ASSETS, name) ? VOICE_ASSETS[name] : null;
        if (!asset) return sendJson(res, 404, { ok: false, error: 'not_found' });
        // 外挂资源包安装后的位置优先（<dataDir>/state/voice/assets），兼容旧版随包自带的 assets/voice。
        const candidates = [
          path.join(paths.root, 'state', 'voice', 'assets', asset.file),
          path.join(RUNTIME_ROOT, 'assets', 'voice', asset.file),
        ];
        for (const file of candidates) {
          try {
            const data = fs.readFileSync(file);
            return sendBinary(res, 200, data, asset.type, { 'Cache-Control': 'private, max-age=3600' });
          } catch {}
        }
        return sendJson(res, 404, { ok: false, error: 'asset_not_found' });
      }
      if (suffix === '/voice' || suffix.startsWith('/voice/')) {
        const svc = runtime.voice || voice;
        if (!svc) return sendJson(res, 503, { ok: false, error: 'voice_unavailable', message: '语音模块未初始化' });
        const voiceMeta = () => {
          try {
            const s = svc.getStatus();
            return {
              enabled: !!s.enabled,
              sendEnabled: !!(s.send && s.send.enabled),
              provider: s.provider || '',
              activePack: s.activePack || '',
              ttsVoice: s.tts?.voice || '',
              format: s.tts?.format || '',
              dryRun: !!s.dryRun,
            };
          } catch { return null; }
        };
        const sendVoiceResult = (result) => sendJson(res, result?.ok === false ? voiceErrorStatus(result) : 200, result);

        if (suffix === '/voice/status') {
          if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          const id = url.searchParams.get('id') || undefined;
          const st = await svc.getLocalStatus(id);
          if (!st || st.ok === false) return sendVoiceResult(st || { ok: false, code: 'status_failed', error: '无法读取语音状态' });
          return sendJson(res, 200, { ...st, voice: voiceMeta() });
        }
        if (suffix === '/voice/summary') {
          if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          return sendVoiceResult(await svc.getLocalSummary());
        }
        if (suffix === '/voice/packs') {
          if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          const out = await svc.listLocalPacks();
          if (!out || out.ok === false) return sendVoiceResult(out || { ok: false, code: 'status_failed', error: '无法读取语音包列表' });
          return sendJson(res, 200, { ...out, voice: voiceMeta() });
        }
        if (suffix === '/voice/packs/start') {
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          const body = await readJsonBody(req);
          return sendVoiceResult(await svc.startLocalPack(body?.id || undefined));
        }
        if (suffix === '/voice/packs/stop') {
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          const body = await readJsonBody(req);
          return sendVoiceResult(await svc.stopLocalPack(body?.id || undefined));
        }
        if (suffix === '/voice/packs/activate') {
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          const body = await readJsonBody(req);
          const out = svc.activate(String(body?.id ?? ''));
          if (!out || out.ok === false) return sendJson(res, 400, out || { ok: false, code: 'activate_failed', error: '激活语音包失败' });
          return sendJson(res, 200, out);
        }
        if (suffix === '/voice/packs/test') {
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          const body = await readJsonBody(req);
          const testArgs = { id: body?.id, text: body?.text, lang: body?.lang };
          if (typeof body?.voice === 'string' && body.voice.trim()) testArgs.voice = body.voice.trim();
          return sendVoiceResult(await svc.testLocalPack(testArgs));
        }
        if (suffix === '/voice/select') {
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          const body = await readJsonBody(req);
          const requested = typeof body?.voice === 'string' ? body.voice.trim() : '';
          if (!requested) {
            return sendJson(res, 400, { ok: false, code: 'invalid_voice', error: '请选择一个音色（voice）' });
          }
          const st = await svc.getLocalStatus();
          if (!st || st.ok === false) {
            return sendVoiceResult(st || { ok: false, code: 'status_failed', error: '无法读取本地音色列表' });
          }
          const voices = Array.isArray(st.voices) ? st.voices.filter((v) => v && typeof v.id === 'string') : [];
          const picked = voices.find((v) => v.id === requested);
          if (!picked) {
            const available = voices.map((v) => v.id);
            return sendJson(res, 400, {
              ok: false,
              code: 'invalid_voice',
              error: voices.length
                ? `当前语音包没有这个音色：${requested}（可用：${available.join('、')}）`
                : '还没有可用的本地音色，请先安装并启用本地语音包',
              available,
            });
          }
          const label = picked.label || requested;
          const previous = String(runtime.config?.voice?.tts?.voice || '');
          if (previous === requested) {
            return sendJson(res, 200, { ok: true, voice: requested, label, previous, unchanged: true });
          }
          if (!runtime.settings || typeof runtime.settings.applyPatch !== 'function') {
            return sendJson(res, 503, { ok: false, code: 'settings_unavailable', error: '设置服务尚未就绪，无法保存所选音色' });
          }
          try {
            runtime.settings.applyPatch({ voice: { tts: { voice: requested } } });
          } catch (e) {
            log.warn(`保存默认音色失败：${e?.message || e}`);
            return sendJson(res, 500, { ok: false, code: 'voice_save_failed', error: `保存默认音色失败：${e?.message || e}` });
          }
          return sendJson(res, 200, { ok: true, voice: requested, label, previous });
        }
        if (suffix === '/voice/models/select') {
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          const body = await readJsonBody(req);
          const requested = typeof body?.model === 'string' ? body.model.trim().toLowerCase() : '';
          if (!requested) {
            return sendJson(res, 400, { ok: false, code: 'invalid_model', error: '请选择一个模型（model）' });
          }
          if (typeof svc.selectLocalModel !== 'function') {
            return sendJson(res, 503, { ok: false, code: 'model_switch_unavailable', error: '当前语音服务不支持模型切换' });
          }
          const st = await svc.getLocalStatus();
          if (!st || st.ok === false) return sendVoiceResult(st || { ok: false, code: 'status_failed', error: '无法读取本地模型列表' });
          const models = Array.isArray(st.models) ? st.models : [];
          const picked = models.find((m) => m && m.id === requested);
          if (!picked) {
            const available = models.map((m) => m.id);
            return sendJson(res, 400, { ok: false, code: 'model_not_found', error: `没有这个模型：${requested}（可用：${available.join('、') || '无'}）`, available });
          }
          const out = await svc.selectLocalModel(requested);
          if (!out || out.ok === false) return sendVoiceResult(out || { ok: false, code: 'model_switch_failed', error: '切换模型失败' });
          // 切换成功后，把默认音色换到当前角色在新模型下的孪生音色（同一角色、不同引擎）
          let voiceInfo = null;
          let voiceWarning = '';
          try {
            const st2 = await svc.getLocalStatus();
            const voices = Array.isArray(st2?.voices) ? st2.voices.filter((v) => v && typeof v.id === 'string') : [];
            const current = String(runtime.config?.voice?.tts?.voice || '');
            const curVoice = voices.find((v) => v.id === current);
            const engineOf = (v) => String(v?.engine || '').toLowerCase();
            if (curVoice && engineOf(curVoice) !== requested) {
              const character = String(curVoice.character || curVoice.id);
              let target = voices.find((v) => engineOf(v) === requested && String(v.character || v.id) === character) || null;
              let why = '';
              if (!target) {
                target = voices.find((v) => engineOf(v) === requested) || null;
                why = target ? `当前音色「${curVoice.label || curVoice.id}」在「${picked.label || requested}」下没有孪生音色，已换用该模型的第一个音色` : '';
              }
              if (target) {
                if (!runtime.settings || typeof runtime.settings.applyPatch !== 'function') {
                  voiceWarning = '设置服务尚未就绪，未能自动切换默认音色；请在音色卡片里手动选一个';
                } else {
                  try {
                    runtime.settings.applyPatch({ voice: { tts: { voice: target.id } } });
                    voiceInfo = { voice: target.id, voiceLabel: target.label || target.id, previousVoice: current };
                    if (why) voiceWarning = why;
                  } catch (e) {
                    voiceWarning = `默认音色自动切换失败：${e?.message || e}`;
                  }
                }
              } else {
                voiceWarning = `「${picked.label || requested}」下还没有可用音色，请在音色列表里选择`;
              }
            }
          } catch (e) {
            voiceWarning = `自动切换默认音色失败：${e?.message || e}`;
          }
          return sendJson(res, 200, {
            ...out,
            ...(voiceInfo || {}),
            ...(voiceWarning ? { voiceWarning } : {}),
          });
        }
        if (suffix === '/voice/preview') {
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          const body = await readJsonBody(req);
          const previewArgs = { id: body?.id, text: body?.text, lang: body?.lang };
          if (typeof body?.voice === 'string' && body.voice.trim()) previewArgs.voice = body.voice.trim();
          const out = await svc.previewLocal(previewArgs);
          if (!out || out.ok === false) return sendVoiceResult(out || { ok: false, code: 'preview_failed', error: '试听合成失败' });
          return sendBinary(res, 200, out.audio, out.mime || 'audio/wav', {
            'Cache-Control': 'no-store',
            'X-Voice-Duration-Ms': String(Math.max(0, Math.round(Number(out.durationMs) || 0))),
            'X-Voice-Synth-Ms': String(Math.max(0, Math.round(Number(out.ms) || 0))),
            'X-Voice-Cached': out.cached ? '1' : '0',
            'X-Voice-Voice': encodeURIComponent(String(out.voice || '')),
            'X-Voice-Format': String(out.format || 'wav'),
          });
        }
        return sendJson(res, 404, { ok: false, error: 'not_found' });
      }
      if (suffix === '/tool') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        if (!runtime.toolHub) return sendJson(res, 503, { ok: false, error: 'tool_hub_unavailable' });
        const out = await runtime.toolHub.handleHttp(req, res);
        return sendJson(res, out.status, out.body);
      }
      // ── 设置页快捷动作 / 管理面板 API ─────────────────────────────
      if (suffix === '/actions/maintain' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (!memory.maintenance?.runOnce) return sendJson(res, 503, { ok: false, error: 'maintenance_unavailable' });
        const result = await memory.maintenance.runOnce({ now: clock(), manual: true, trigger: 'manual', dryRun: body?.dryRun === true });
        return sendJson(res, 200, result);
      }
      if (suffix === '/actions/consolidation' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (!memory.consolidation?.run) return sendJson(res, 503, { ok: false, error: 'consolidation_unavailable' });
        const result = await memory.consolidation.run({ now: clock(), dryRun: body?.dryRun !== false, trigger: 'manual' });
        return sendJson(res, 200, result);
      }
      if (suffix === '/actions/backup' && req.method === 'POST') {
        const out = backupMemoryDatabase(db, {
          dir: paths.backupsDir, keep: Number(config.memory?.backup?.keep) || 14, now: clock(), label: 'memory',
        });
        return sendJson(res, 200, { ok: true, ...out });
      }
      if (suffix === '/actions/diary' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (!diary) return sendJson(res, 503, { ok: false, error: 'diary_unavailable' });
        const action = String(body?.action || 'today');
        if (action === 'today') return sendJson(res, 200, await diary.generateToday({ trigger: 'manual' }));
        if (action === 'catchup') return sendJson(res, 200, { ok: true, results: await diary.catchUp({ maxDays: Number(body?.maxDays) || Number(config.diary?.catchUpMaxDays) || 3, trigger: 'manual' }) });
        if (action === 'regenerate') return sendJson(res, 200, await diary.regenerate(String(body?.date || '')));
        return sendJson(res, 400, { ok: false, error: 'invalid_action' });
      }
      if (suffix === '/diary' && req.method === 'GET') {
        if (!diary) return sendJson(res, 503, { ok: false, error: 'diary_unavailable' });
        const raw = await diary.listDiaries();
        const items = raw
          .map((it) => ({ date: it.date, fileName: it.fileName, bytes: it.bytes, mtimeMs: it.mtimeMs }))
          .sort((a, b) => String(b.date).localeCompare(String(a.date)));
        return sendJson(res, 200, { ok: true, items, total: items.length });
      }
      if (suffix === '/diary/item' && req.method === 'GET') {
        if (!diary) return sendJson(res, 503, { ok: false, error: 'diary_unavailable' });
        const date = String(url.searchParams.get('date') || '').trim();
        if (!isRealDateKey(date)) {
          return sendJson(res, 400, { ok: false, error: 'invalid_date', message: '日期必须是有效的 YYYY-MM-DD' });
        }
        const content = await diary.readDiary(date);
        if (content === null || content === undefined) {
          return sendJson(res, 404, { ok: false, error: 'not_found', message: '这一天还没有日记' });
        }
        let mtimeMs = null;
        try { mtimeMs = fs.statSync(diary.getDiaryPath(date)).mtimeMs; } catch {}
        return sendJson(res, 200, {
          ok: true, date, content,
          bytes: Buffer.byteLength(content, 'utf8'),
          chars: [...content].length,
          mtimeMs,
        });
      }
      if (suffix === '/opinions' && req.method === 'GET') {
        if (!opinions) return sendJson(res, 503, { ok: false, error: 'opinions_unavailable' });
        const tier = url.searchParams.get('tier');
        const status = url.searchParams.get('status');
        const search = String(url.searchParams.get('search') || '').trim();
        const list = await opinions.list({
          ...(tier ? { tier: Number(tier) } : {}), ...(status ? { status } : {}),
          ...(search ? { search } : {}),
          limit: Math.min(200, Number(url.searchParams.get('limit')) || 50), offset: Number(url.searchParams.get('offset')) || 0,
        });
        return sendJson(res, 200, { ok: true, ...list, stats: opinions.stats() });
      }
      if (suffix === '/opinions/update' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (!opinions) return sendJson(res, 503, { ok: false, error: 'opinions_unavailable' });
        const res2 = await opinions.updateStatus(String(body?.id || ''), String(body?.status || ''), { ownerReply: body?.ownerReply, actor: 'owner' });
        return sendJson(res, res2?.ok === false ? 400 : 200, res2);
      }
      if (suffix === '/opinions/reply' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (!opinions) return sendJson(res, 503, { ok: false, error: 'opinions_unavailable' });
        const res2 = await opinions.reply(String(body?.id || ''), String(body?.text || ''), { actor: 'owner' });
        return sendJson(res, res2?.ok === false ? 400 : 200, res2);
      }
      if (suffix === '/opinions/resend' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (!opinions) return sendJson(res, 503, { ok: false, error: 'opinions_unavailable' });
        const res2 = await opinions.resendNotification(String(body?.id || ''));
        return sendJson(res, res2?.ok === false ? 400 : 200, res2);
      }
      if (suffix === '/memories' && req.method === 'GET') {
        if (typeof memory.listMemories !== 'function') return sendJson(res, 503, { ok: false, error: 'memory_list_unavailable' });
        const list = memory.listMemories({
          query: url.searchParams.get('query') || '',
          bank: url.searchParams.get('bank') || undefined,
          kind: url.searchParams.get('kind') || undefined,
          status: url.searchParams.get('status') || undefined,
          sort: url.searchParams.get('sort') || undefined,
          limit: Number(url.searchParams.get('limit')) || 50,
          offset: Number(url.searchParams.get('offset')) || 0,
        });
        return sendJson(res, 200, { ok: true, ...list, stats: memory.stats() });
      }
      if (suffix === '/memories/update' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return sendJson(res, 400, { ok: false, error: 'invalid_body', message: '请求体必须是对象' });
        }
        const id = String(body.id || '').trim();
        if (!id) return sendJson(res, 400, { ok: false, error: 'invalid_id', message: '缺少记忆 id' });
        const existing = memory.getMemory(id);
        if (!existing) return sendJson(res, 404, { ok: false, error: 'not_found', message: '记忆不存在' });
        const parsed = normalizePanelMemoryPatch(body.patch, existing);
        if (parsed.error) return sendJson(res, 400, { ok: false, error: parsed.error, message: parsed.message });
        const updated = memory.updateMemory(id, parsed.patch, { reason: 'owner_manual_edit' });
        return sendJson(res, 200, { ok: true, memory: projectPanelMemory(updated) });
      }
      if (suffix === '/memories/review' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, items: memory.listReviewQueue({ status: url.searchParams.get('status') || 'pending', limit: Number(url.searchParams.get('limit')) || 100 }) });
      }
      if (suffix === '/memories/review/resolve' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const out = memory.resolveReview(String(body?.id || ''), { approve: body?.approve !== false, by: 'owner' });
        return sendJson(res, 200, out);
      }
      if (suffix === '/memories/gaps' && req.method === 'GET') {
        if (!memory.gaps?.listGaps) return sendJson(res, 200, { ok: true, items: [] });
        return sendJson(res, 200, { ok: true, items: memory.gaps.listGaps({ status: url.searchParams.get('status') || undefined, limit: Number(url.searchParams.get('limit')) || 100 }) });
      }
      if (suffix === '/memories/gaps/answer' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (!memory.gaps?.answerGap) return sendJson(res, 503, { ok: false, error: 'gaps_unavailable' });
        const out = await memory.gaps.answerGap({ id: String(body?.id || ''), answer: String(body?.answer || ''), slotKey: body?.slotKey, answeredBy: 'owner' });
        return sendJson(res, 200, out);
      }
      if (suffix === '/memories/action' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const action = String(body?.action || ''); const id = String(body?.id || '');
        if (action === 'pin') return sendJson(res, 200, { ok: true, memory: memory.setPinned(id, true) });
        if (action === 'unpin') return sendJson(res, 200, { ok: true, memory: memory.setPinned(id, false) });
        if (action === 'archive') return sendJson(res, 200, { ok: true, memory: memory.archiveMemory(id, { reason: 'owner_archive' }) });
        if (action === 'revive') return sendJson(res, 200, { ok: true, memory: memory.reviveMemory(id) });
        if (action === 'delete') return sendJson(res, 200, memory.deleteMemory(id, { reason: 'owner_delete', hard: true }));
        if (action === 'approve') return sendJson(res, 200, memory.approveCandidate(id));
        return sendJson(res, 400, { ok: false, error: 'invalid_action' });
      }
      // ── B站：账号/扫码/内部通知 ─────────────────────────────────────────
      if (suffix === '/bili/notify-owner' && req.method === 'POST') {
        const token = String(req.headers['x-console-token'] || '').trim();
        const expected = String(runtime.bili?.engine?.notifyToken || '').trim();
        if (!expected || token !== expected) return sendJson(res, 403, { ok: false, error: 'bad_notify_token' });
        if (!runtime.qq || typeof runtime.qq.sendPrivateText !== 'function') {
          return sendJson(res, 503, { ok: false, error: 'QQ 私聊通道尚未就绪' });
        }
        const ownerUin = String(config.qq?.ownerUin || config.qzone?.ownerUin || '').trim();
        if (!ownerUin) return sendJson(res, 503, { ok: false, error: '未配置主人 QQ' });
        const body = await readJsonBody(req);
        const title = String(body?.title || '鲸小汐 · B站通知').slice(0, 120);
        const message = String(body?.message || '').slice(0, 4000);
        if (!message.trim()) return sendJson(res, 400, { ok: false, error: 'empty_message' });
        const out = await runtime.qq.sendPrivateText(ownerUin, `${title}\n${message}`.slice(0, 4000));
        if (out?.ok) return sendJson(res, 200, { ok: true, messageId: out?.messageId || out?.result?.messageId || null });
        return sendJson(res, 502, { ok: false, error: out?.error || out?.code || 'qq_send_failed', ambiguous: out?.outcome === 'unknown' });
      }
      if (suffix === '/bili/accounts' && req.method === 'GET') {
        if (!runtime.bili?.login) return sendJson(res, 503, { ok: false, error: 'bili_unavailable' });
        const accounts = runtime.bili.login.accountsStatus();
        return sendJson(res, 200, {
          ...accounts,
          expected: { self: { ...(config.bili?.self || {}) }, owner: { ...(config.bili?.owner || {}) } },
        });
      }
      if (suffix === '/bili/qr/start' && req.method === 'POST') {
        if (!runtime.bili?.login) return sendJson(res, 503, { ok: false, error: 'bili_unavailable' });
        const body = await readJsonBody(req);
        const target = String(body?.target || 'self') === 'owner' ? 'owner' : 'self';
        const out = await runtime.bili.login.startQrLogin({
          target, allowSameAsOwner: body?.allowSameAsOwner === true,
          expectedMid: body?.expectedMid, expectedName: body?.expectedName,
        });
        return sendJson(res, out?.ok ? 200 : 503, out?.ok ? out : { ...out, code: 'bili.qr-start-failed' });
      }
      if (suffix === '/bili/qr/poll' && req.method === 'GET') {
        if (!runtime.bili?.login) return sendJson(res, 503, { ok: false, error: 'bili_unavailable' });
        const id = String(url.searchParams.get('id') || '').trim();
        if (!/^qr_[0-9a-f-]{36}$/i.test(id)) return sendJson(res, 400, { ok: false, error: 'invalid_qr_id' });
        return sendJson(res, 200, await runtime.bili.login.pollQrLogin(id));
      }
      if (suffix === '/bili/qr/cancel' && req.method === 'POST') {
        if (!runtime.bili?.login) return sendJson(res, 503, { ok: false, error: 'bili_unavailable' });
        const body = await readJsonBody(req);
        return sendJson(res, 200, runtime.bili.login.cancelQrLogin(String(body?.id || '')));
      }
      if (suffix === '/bili/account/verify' && req.method === 'POST') {
        if (!runtime.bili?.login) return sendJson(res, 503, { ok: false, error: 'bili_unavailable' });
        const body = await readJsonBody(req);
        const target = String(body?.target || 'self') === 'owner' ? 'owner' : 'self';
        try { return sendJson(res, 200, await runtime.bili.login.verifyStoredCredentials(target)); }
        catch (e) { return sendJson(res, 500, { ok: false, target, code: 'bili.verify-failed', error: String(e?.message || e) }); }
      }
      if (suffix === '/bili/account/reset' && req.method === 'POST') {
        if (!runtime.bili?.login) return sendJson(res, 503, { ok: false, error: 'bili_unavailable' });
        const body = await readJsonBody(req);
        const target = String(body?.target || 'self');
        const targets = target === 'both' ? ['self', 'owner'] : [target === 'owner' ? 'owner' : 'self'];
        const removed = targets.map((t) => runtime.bili.login.removeAccount(t));
        try {
          const patch = { bili: {} };
          for (const t of targets) patch.bili[t] = { mid: '', name: t === 'owner' ? '主人' : '' };
          runtime.settings?.applyPatch?.(patch);
        } catch (e) { log.warn(`清除 B站 账号配置失败：${e?.message || e}`); }
        return sendJson(res, 200, {
          ok: removed.every((r) => r.ok), targets,
          archived: removed.filter((r) => r.removed).map((r) => r.file),
        });
      }
      if (suffix === '/bili/pending' && req.method === 'GET') {
        const bcfg = runtime.bili?.cfg;
        if (!bcfg) return sendJson(res, 503, { ok: false, error: 'bili_unavailable' });
        const file = path.join(bcfg.roleStateDir, 'pending-replies.json');
        try {
          const raw = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { items: [] };
          return sendJson(res, 200, { ok: true, items: Array.isArray(raw?.items) ? raw.items : [] });
        } catch (e) {
          return sendJson(res, 500, { ok: false, error: 'pending_file_corrupt', message: String(e?.message || e) });
        }
      }
      if (suffix === '/bili/pending' && req.method === 'POST') {
        const bcfg = runtime.bili?.cfg;
        const engine = runtime.bili?.engine;
        if (!bcfg || !engine) return sendJson(res, 503, { ok: false, error: 'bili_unavailable' });
        const body = await readJsonBody(req);
        const id = String(body?.id || '').trim();
        const action = String(body?.action || '').trim();
        if (!id) return sendJson(res, 400, { ok: false, error: 'missing_id' });
        const file = path.join(bcfg.roleStateDir, 'pending-replies.json');
        let db = null;
        try { db = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { items: [] }; }
        catch (e) { return sendJson(res, 500, { ok: false, error: 'pending_file_corrupt', message: String(e?.message || e) }); }
        const item = (Array.isArray(db?.items) ? db.items : []).find((x) => String(x.id) === id);
        if (!item) return sendJson(res, 404, { ok: false, error: 'pending_not_found' });
        if (action === 'reject') {
          const out = await engine.run('reply-draft', ['drop', id], { timeoutMs: 60000 });
          return sendJson(res, out.ok ? 200 : 500, out.ok ? { ok: true, removed: id } : out);
        }
        if (action !== 'approve') return sendJson(res, 400, { ok: false, error: 'invalid_action' });
        const args = [
          '--type', '1', '--oid', String(item.oid || ''), '--root', String(item.root || ''),
          '--parent', String(item.parent || ''), ...(item.bvid ? ['--bvid', String(item.bvid)] : []),
          '--message', String(item.message || ''), '--auto', '--go',
        ];
        const out = await engine.run('comment', args, { timeoutMs: 180000 });
        if (!out.ok) return sendJson(res, 200, { ok: false, stage: 'comment', error: out.error || '评论发送失败，草稿已保留可重试', stdout: out.stdout, stderr: out.stderr });
        const dropped = await engine.run('reply-draft', ['drop', id], { timeoutMs: 60000 });
        return sendJson(res, 200, { ok: true, sent: true, removed: dropped.ok, stdout: out.stdout });
      }
      if (suffix === '/bili/attacks' && req.method === 'GET') {
        const bcfg = runtime.bili?.cfg;
        if (!bcfg) return sendJson(res, 503, { ok: false, error: 'bili_unavailable' });
        const file = path.join(bcfg.roleStateDir, 'attacks.json');
        try {
          const raw = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
          const items = [];
          for (const [date, day] of Object.entries(raw || {})) {
            for (const it of (Array.isArray(day?.items) ? day.items : [])) items.push({ ...it, date });
          }
          items.sort((a, b) => String(b.date).localeCompare(String(a.date)) || Number(b.seq) - Number(a.seq));
          return sendJson(res, 200, { ok: true, items: items.slice(0, 100) });
        } catch (e) {
          return sendJson(res, 500, { ok: false, error: 'attacks_file_corrupt', message: String(e?.message || e) });
        }
      }
      if (suffix === '/bili/attacks' && req.method === 'POST') {
        const engine = runtime.bili?.engine;
        if (!engine) return sendJson(res, 503, { ok: false, error: 'bili_unavailable' });
        const body = await readJsonBody(req);
        const action = String(body?.action || '');
        const seq = Number(body?.seq);
        if (!['approve', 'reject'].includes(action) || !Number.isFinite(seq)) return sendJson(res, 400, { ok: false, error: 'invalid_attack_action' });
        const out = await engine.run('attack', [action, String(seq)], { timeoutMs: 60000 });
        return sendJson(res, out.ok ? 200 : 400, out);
      }
      if (suffix === '/bili/notify-test' && req.method === 'POST') {
        const engine = runtime.bili?.engine;
        if (!engine) return sendJson(res, 503, { ok: false, error: 'bili_unavailable' });
        const out = await engine.run('notify', ['--test'], { timeoutMs: 60000 });
        return sendJson(res, out.ok ? 200 : 502, out);
      }
      // ── QQ 计费器：总账/分账快照、限额编辑、重置账本 ─────────────────────
      if (suffix === '/billing/overview' && req.method === 'GET') {
        if (url.searchParams.get('refresh') === '1') {
          await Promise.allSettled([pollQqBilling({ force: true }), refreshBiliBilling()]);
        }
        return sendJson(res, 200, billingOverviewSnapshot());
      }
      if (suffix === '/bili/billing' && req.method === 'GET') {
        if (url.searchParams.get('refresh') === '1') await refreshBiliBilling();
        return sendJson(res, 200, biliBillingSnapshot());
      }
      if (suffix === '/billing/pricing/refresh' && req.method === 'POST') {
        const out = await billingPricing.refresh({ force: true });
        return sendJson(res, out?.ok ? 200 : 502, {
          ok: out?.ok === true, result: out, pricing: billingPricing.describe(clock()),
        });
      }
      if (suffix === '/qq/billing' && req.method === 'GET') {
        if (url.searchParams.get('refresh') === '1') await pollQqBilling({ force: true });
        return sendJson(res, 200, qqBillingSnapshot());
      }
      if (suffix === '/qq/billing/limit' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const target = String(body?.target ?? '').trim();
        const unit = qqBilling.config.unit;
        let limitStr = '';
        if (body?.limit !== null && body?.limit !== undefined) {
          if (typeof body.limit !== 'string' && typeof body.limit !== 'number') {
            return sendJson(res, 400, { ok: false, error: 'invalid_limit', message: '限额必须是数字或留空' });
          }
          const raw = String(body.limit).trim().replace(/,/g, '');
          if (raw !== '') {
            const canonical = normalizeLimitValue(raw);
            if (canonical === '') {
              return sendJson(res, 400, { ok: false, error: 'invalid_limit', message: '限额必须是非负数字；留空表示不限制' });
            }
            if (unit === 'tokens' && canonical.includes('.')) {
              return sendJson(res, 400, { ok: false, error: 'invalid_limit', message: 'Token 限额必须是整数（留空表示不限制）' });
            }
            if (unit === 'cny' && /\.\d{7,}/.test(canonical)) {
              return sendJson(res, 400, { ok: false, error: 'invalid_limit', message: '金额限额最多保留 6 位小数' });
            }
            limitStr = canonical;
          }
        }
        const current = normalizeQqBillingConfig(config.qq?.billing);
        const limits = {
          total: current.limits.total,
          accounts: { ...current.limits.accounts },
          groups: { ...current.limits.groups },
        };
        if (target === 'total') {
          limits.total = limitStr;
        } else {
          const scene = parseSceneKey(target);
          if (!scene) return sendJson(res, 400, { ok: false, error: 'invalid_target', message: 'target 只能是 total 或 qq:private:<QQ号> / qq:group:<群号>' });
          const bucket = scene.kind === 'private' ? limits.accounts : limits.groups;
          if (limitStr === '') {
            delete bucket[scene.id];
          } else {
            bucket[scene.id] = limitStr;
          }
        }
        runtime.settings.applyPatch({ qq: { billing: { limits } } });
        return sendJson(res, 200, { ...qqBillingSnapshot(), message: limitStr === '' ? '限额已清空（不限制）' : '限额已保存' });
      }
      if (suffix === '/qq/billing/reset' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const out = await qqBilling.reset({ confirm: body?.confirm === true });
        if (!out.ok) return sendJson(res, 400, out);
        return sendJson(res, 200, { ...qqBillingSnapshot(), message: 'QQ 计费账本已清零（限额设置保留）' });
      }
      // ── 统一主动联系（目的机制）：状态 / 预览 / 手动触发 ─────────────────────
      if ((suffix === '/purpose/status' || suffix === '/purpose') && req.method === 'GET') {
        if (!purpose) return sendJson(res, 503, { ok: false, error: 'purpose_unavailable' });
        return sendJson(res, 200, purpose.status());
      }
      if ((suffix === '/purpose/preview' || suffix === '/purpose/candidates') && req.method === 'GET') {
        if (!purpose) return sendJson(res, 503, { ok: false, error: 'purpose_unavailable' });
        return sendJson(res, 200, purpose.preview({}));
      }
      if (suffix === '/purpose/trigger' && req.method === 'POST') {
        if (!purpose) return sendJson(res, 503, { ok: false, error: 'purpose_unavailable' });
        let body = {};
        try { body = await readJsonBody(req); } catch (e) { if (Number(e?.status) === 413) throw e; body = {}; }
        const out = await purpose.triggerNow({
          force: body?.force === true,
          targetId: typeof body?.targetId === 'string' || typeof body?.targetId === 'number' ? body.targetId : '',
          sceneKey: typeof body?.sceneKey === 'string' ? body.sceneKey : '',
          candidateKey: typeof body?.candidateKey === 'string' ? body.candidateKey : '',
          dryRunPreview: body?.dryRun === true || body?.dryRunPreview === true,
        });
        const httpStatus = out?.ok ? 200 : (out?.fired ? 502 : 409);
        return sendJson(res, httpStatus, out);
      }
      return sendJson(res, 404, { ok: false, error: 'not_found' });
    } catch (e) {
      if (e?.name === 'PersonaDocError') {
        return sendJson(res, Number(e.status) || 400, { ok: false, error: e.code || 'persona_doc_error', message: String(e.message || e) });
      }
      if (e?.name === 'MemoryError' || e?.name === 'OpinionError') {
        const notFound = String(e.code || '').toLowerCase() === 'not_found';
        return sendJson(res, notFound ? 404 : 400, { ok: false, error: e.code || 'invalid_request', message: String(e.message || e) });
      }
      if (e?.status && Number(e.status) < 500) {
        return sendJson(res, Number(e.status), { ok: false, error: e.code || 'bad_request', message: String(e.message || e) });
      }
      log.error('HTTP 处理异常', e);
      return sendJson(res, 500, { ok: false, error: 'internal_error' });
    }
  }

  const runtime = {
    appId: APP_ID,
    version: VERSION,
    config,
    paths,
    configPath: loaded.configPath,
    get configExists() { return fs.existsSync(loaded.configPath); },
    dataDir: paths.root,
    logger: log,
    services: { db, llm: llmAdapter, memory, persona, personaDocs, opinions, diary, self, reports, qzone, snowluma, qq, purpose, qqBilling, billingPricing, bili, webSearch, extensionHost, platforms: platformRegistry, stickers, slang, voice, opinionReflector },
    db, llm: llmAdapter, memory, persona, personaDocs, opinions, diary, self, reports, qzone, snowluma, qq, purpose, qqBilling, billingPricing, bili, webSearch, extensionHost, platformRegistry, stickers, slang, voice, opinionReflector, opinionNotifier, sessionPool, contextBuilder,
    health,
    status,
    start,
    stop,
    handleRequest,
    writeRuntimeFile,
    get running() { return started && !stopped; },
  };
  runtime.toolHub = createToolHub(runtime);
  runtime.settings = createSettingsManager(runtime);
  // 设置保存后把新配置推给持快照/排期的模块（opinions、反思器、日记调度器）。
  // qzone 支持 updateConfig 热更新检测/回复参数；QQ 连接参数仍按设置页提示在重载插件后生效。
  runtime.onConfigApplied = () => {
    try { qzone?.updateConfig?.(config); } catch (e) { log.warn(`QQ空间配置热更新失败：${e?.message || e}`); }
    try { opinions?.updateConfig?.(config); } catch (e) { log.warn(`意见箱配置热更新失败：${e?.message || e}`); }
    try { opinionReflector?.updateConfig?.(config); } catch (e) { log.warn(`意见箱反思配置热更新失败：${e?.message || e}`); }
    try { diary?.refreshScheduler?.(); } catch (e) { log.warn(`日记调度器热更新失败：${e?.message || e}`); }
    try { reloadBiliModule(); } catch (e) { log.warn(`B站模块热更新失败：${e?.message || e}`); }
    try { voice?.updateConfig?.(config); } catch (e) { log.warn(`语音配置热更新失败：${e?.message || e}`); }
    try {
      if (started && !stopped && schedulersStarted) {
        if (config.purpose?.enabled === true) {
          if (purpose && purpose.status?.().started !== true) purpose.start?.();
        } else purpose?.stop?.();
      }
    } catch (e) { log.warn(`目的机制调度热更新失败：${e?.message || e}`); }
    try {
      if (started && !stopped && schedulersStarted && snowluma) {
        if (config.snowluma?.autostart === true && typeof snowluma.ensureRunning === 'function') {
          Promise.resolve(snowluma.ensureRunning({ reason: 'settings' })).then((out) => {
            if (out && out.ok === false) log.warn(`SnowLuma 自动启动失败：${out.error || out.code || out.status || 'unknown'}`);
          }).catch((e) => log.warn(`SnowLuma 自动启动异常：${e?.message || e}`))
            .finally(() => { try { kickQqConnection?.(); } catch {} });
        } else if (typeof snowluma.refreshStatus === 'function') {
          void Promise.resolve(snowluma.refreshStatus()).catch(() => {});
        }
      }
    } catch (e) { log.warn(`SnowLuma 配置热更新失败：${e?.message || e}`); }
  };
  return runtime;
}
