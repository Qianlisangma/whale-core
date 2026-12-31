// 意见箱配置默认值与归一化（覆盖设计文档第 6 节、第 8.5 节、第 9.5 节的全部可调项）。
// 集成挂载点：config.opinionBox；同时兼容设计文档里写作 config.opinion.* 的别名。
import { deepMerge, deepClone, isPlainObject } from '../util.js';

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

/** 意见箱全部默认值（冻结，禁止运行时改写）。 */
export const OPINION_DEFAULTS = deepFreeze({
  // ── 总开关与基础 ─────────────────────────────────────────────
  enabled: true,
  timezone: 'Asia/Shanghai',
  roleName: '鲸小汐',
  // 允许的档位（可逐档关闭）
  tiers: { 1: true, 2: true, 3: true },
  // 内容长度限制
  limits: {
    titleMax: 60,
    contentMax: 2000,
    evidenceMax: 1000,
    // 同指纹去重窗口（小时）；0 = 永久（同一未关闭项一直合并）
    dedupeWindowHours: 0,
  },
  // 每档每日新提交上限（超过返回错误提示，不写入）
  dailySubmitLimits: { 1: 3, 2: 5, 3: 3 },
  // 数据保留：关闭/归档的条目默认保留，可手动清空；autoPurgeDays=0 表示不自动清理
  retention: {
    keepClosed: true,
    autoPurgeDays: 0,
  },
  // ── 脱敏 ────────────────────────────────────────────────────
  redaction: {
    enabled: true,
    placeholder: '[已脱敏]',
    maskSecrets: true,
    maskPhones: true,
    maskLongDigits: true,
    maskPaths: true,
    // 写入短期记忆时也脱敏
    maskMemory: true,
    // 第 3 档通知正文脱敏
    maskNotification: true,
  },
  // ── 第 3 档 QQ 私聊通知 ─────────────────────────────────────
  notify: {
    enabled: true,
    // 仅主人 QQ（适配器由集成层注入，模块内不做任何网络/QQ 操作）
    ownerOnly: true,
    // 同一指纹成功通知后的冷却（分钟）
    cooldownMinutes: 1440,
    // 每日全站第 3 档通知上限
    dailyMax: 3,
    // 失败重试：重试次数与退避（分钟）
    retries: 3,
    backoffMinutes: [1, 5, 15],
    // 总尝试次数 = 首次 + 重试次数（resolve 时会按 retries 自动推导，除非显式覆盖）
    maxAttempts: 4,
    // QQ 通道不可用时的 pending 复查间隔（分钟），不消耗重试次数
    unavailableRetryMinutes: 1,
    // 通知总长上限 / 各段摘要上限（字）
    maxLength: 500,
    titleSummaryMax: 60,
    contentSummaryMax: 160,
    evidenceSummaryMax: 120,
    // 哪些来源的第 3 档允许自动进入通知流程（owner 手动添加默认不自动通知）
    sources: ['agent', 'monitor', 'agent_reflection'],
  },
  // 给她的工具开关（由集成层注册 MCP 工具时读取）
  tools: {
    submit: true,
    list: true,
  },
  // 系统监控自动写入规则：默认只开 DSH/桥接/插件加载严重故障→3 档、插件版本落后→2 档
  monitor: {
    enabled: true,
    rules: {
      dshHealthFailures: true,
      bridgeReconnectStorm: true,
      pluginLoadFailure: true,
      pluginOutdated: true,
      memoryDbError: false,
      schedulerFailures: false,
      channelUnavailable: false,
      mcpToolTimeout: false,
    },
  },
  // ── 写入短期记忆（第 9 节）──────────────────────────────────
  memory: {
    // 写日常库短期记忆（对应 opinion.writeToMemory）
    enabled: true,
    // 状态变化写一条很短的状态记忆（对应 opinion.writeStatusUpdate）
    statusUpdate: true,
    // 彻底删除意见时连带删记忆（对应 opinion.onDeleteCascadeMemory）
    deleteCascade: true,
    // owner | local（默认 owner：只在主人 1:1 场景可见/可召回）
    visibility: 'owner',
    // 各档 importance
    importance: { 1: 0.45, 2: 0.5, 3: 0.65 },
    // 状态更新短记忆的 importance
    statusImportance: 0.45,
    titlePrefix: '我给主人提的意见：',
    statusTitlePrefix: '主人看了我的意见：',
    titleMax: 60,
    contentMax: 200,
    summaryMax: 200,
  },
  // ── 定时反思唤醒（第 8 节）──────────────────────────────────
  reflect: {
    enabled: true,
    // 5~1440 分钟可调，默认 60
    intervalMinutes: 60,
    minIntervalMinutes: 5,
    maxIntervalMinutes: 1440,
    // 在间隔上 ± 随机分钟
    jitterMinutes: 3,
    // 活跃时段（含 start，end 所在分钟按设计 00:00–23:59 视为全天；24:00 等同日终）
    activeHours: '00:00-23:59',
    // 开：距上次无新事件/无新记忆/无系统异常 → skipped_idle；关：严格按周期叫醒
    skipIdle: false,
    // 模型与预算（model 为空 = 插件默认模型）
    model: '',
    temperature: 0.6,
    maxTokens: 800,
    maxTurns: 4,
    promptVersion: 'opinion-reflect-v1',
    // 专用会话
    sessionKey: 'opinion_box',
    sessionReset: {
      daily: true,
      maxWakes: 24,
    },
    // 意见箱专用会话可用工具白名单（只有意见工具 + 记忆只读工具，无发送类/本地工具）
    allowedTools: ['opinion_box_submit', 'opinion_box_list', 'memory_search', 'memory_read'],
    // 唤醒失败/不可用时的退避（分钟）；连续失败只记日志不骚扰
    failureBackoffMinutes: [5, 15, 30],
    // 唤醒包总字数上限（token 预算小）
    promptMaxChars: 3400,
    // 各段字数/条数上限
    sections: {
      personaMaxChars: 800,
      eventsMaxChars: 600,
      memoriesMaxChars: 300,
      selfActionsMaxChars: 200,
      healthMaxChars: 400,
      submittedMaxChars: 300,
      submittedMaxItems: 8,
      gapsMaxChars: 150,
      gapsMaxItems: 3,
    },
  },
});

function toNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function toIntInRange(value, min, max, fallback) {
  return Math.min(max, Math.max(min, Math.round(toNumber(value, fallback))));
}

function toNumberInRange(value, min, max, fallback) {
  return Math.min(max, Math.max(min, toNumber(value, fallback)));
}

const MODULE_KEYS = [
  'enabled', 'timezone', 'roleName', 'tiers', 'allowedTiers', 'limits', 'dailySubmitLimits',
  'retention', 'redaction', 'notify', 'tools', 'monitor', 'memory', 'reflect',
];

/** 从完整配置里取出意见箱配置片段（支持完整 config、config.opinionBox、模块级配置本身）。 */
function pickRawConfig(input) {
  if (!isPlainObject(input)) return {};
  if (isPlainObject(input.opinionBox)) return input.opinionBox;
  if (isPlainObject(input.opinion) && !MODULE_KEYS.some((k) => k in input)) return input.opinion;
  if (MODULE_KEYS.some((k) => k in input)) return input;
  return {};
}

function normalizeTiers(value, base) {
  const out = { 1: true, 2: true, 3: true };
  if (Array.isArray(value)) {
    const set = new Set(value.map((v) => Number(v)));
    for (const t of [1, 2, 3]) out[t] = set.has(t);
    return out;
  }
  if (isPlainObject(value)) {
    for (const t of [1, 2, 3]) {
      const v = value[t] !== undefined ? value[t] : value[String(t)];
      if (v !== undefined) out[t] = v !== false;
    }
    return out;
  }
  return base ? { ...base } : out;
}

/**
 * 归一化意见箱配置：deepMerge 默认值兜底 + 数值边界夹紧 + 设计文档别名兼容。
 * @param {object} input 完整插件配置（config.opinionBox / config.opinion）或意见箱模块配置本身
 */
export function resolveOpinionConfig(input = {}) {
  const raw = pickRawConfig(input);
  let cfg = deepMerge(OPINION_DEFAULTS, raw);

  // 兼容设计文档第 9 节写作 opinion.* 的开关名（可挂在 config.opinion 或 opinionBox.memory 下）
  let alias = {};
  const op = isPlainObject(input) && isPlainObject(input.opinion) ? input.opinion : null;
  if (op) {
    if (op.writeToMemory !== undefined) alias = { ...alias, memory: { ...(alias.memory || {}), enabled: !!op.writeToMemory } };
    if (op.memoryVisibility !== undefined) alias = { ...alias, memory: { ...(alias.memory || {}), visibility: op.memoryVisibility } };
    if (op.writeStatusUpdate !== undefined) alias = { ...alias, memory: { ...(alias.memory || {}), statusUpdate: !!op.writeStatusUpdate } };
    if (op.onDeleteCascadeMemory !== undefined) alias = { ...alias, memory: { ...(alias.memory || {}), deleteCascade: !!op.onDeleteCascadeMemory } };
    if (isPlainObject(op.importance)) alias = { ...alias, memory: { ...(alias.memory || {}), importance: op.importance } };
    if (isPlainObject(op.reflect)) alias = { ...alias, reflect: deepMerge(alias.reflect || {}, op.reflect) };
  }
  if (Object.keys(alias).length) cfg = deepMerge(cfg, alias);

  const rawMemory = isPlainObject(raw.memory) ? raw.memory : {};
  if (rawMemory.writeToMemory !== undefined) cfg.memory.enabled = !!rawMemory.writeToMemory;
  if (rawMemory.writeStatusUpdate !== undefined) cfg.memory.statusUpdate = !!rawMemory.writeStatusUpdate;
  if (rawMemory.onDeleteCascadeMemory !== undefined) cfg.memory.deleteCascade = !!rawMemory.onDeleteCascadeMemory;
  if (rawMemory.memoryVisibility !== undefined) cfg.memory.visibility = rawMemory.memoryVisibility;

  const rawNotify = isPlainObject(raw.notify) ? raw.notify : {};
  if (Array.isArray(rawNotify.retryDelaysMinutes)) cfg.notify.backoffMinutes = rawNotify.retryDelaysMinutes;
  if (rawNotify.retryCount !== undefined && rawNotify.retries === undefined) cfg.notify.retries = rawNotify.retryCount;

  // ── 基础与档位 ──
  cfg.enabled = cfg.enabled !== false;
  cfg.roleName = String(cfg.roleName || '鲸小汐');
  cfg.timezone = String(cfg.timezone || 'Asia/Shanghai');
  const rawTiers = raw.tiers !== undefined ? raw.tiers : raw.allowedTiers;
  cfg.tiers = normalizeTiers(rawTiers, cfg.tiers);

  // ── 长度与每日上限 ──
  cfg.limits.titleMax = toIntInRange(cfg.limits.titleMax, 1, 500, 60);
  cfg.limits.contentMax = toIntInRange(cfg.limits.contentMax, 1, 20000, 2000);
  cfg.limits.evidenceMax = toIntInRange(cfg.limits.evidenceMax, 0, 20000, 1000);
  cfg.limits.dedupeWindowHours = toNumberInRange(cfg.limits.dedupeWindowHours, 0, 24 * 3650, 0);
  cfg.dailySubmitLimits = {
    1: toIntInRange(cfg.dailySubmitLimits?.[1], 0, 1000, 3),
    2: toIntInRange(cfg.dailySubmitLimits?.[2], 0, 1000, 5),
    3: toIntInRange(cfg.dailySubmitLimits?.[3], 0, 1000, 3),
  };
  cfg.retention.autoPurgeDays = toIntInRange(cfg.retention.autoPurgeDays, 0, 36500, 0);
  cfg.retention.keepClosed = cfg.retention.keepClosed !== false;

  // ── 脱敏 ──
  cfg.redaction.enabled = cfg.redaction.enabled !== false;
  cfg.redaction.placeholder = String(cfg.redaction.placeholder || '[已脱敏]');
  for (const k of ['maskSecrets', 'maskPhones', 'maskLongDigits', 'maskPaths', 'maskMemory', 'maskNotification']) {
    cfg.redaction[k] = cfg.redaction[k] !== false;
  }

  // ── 通知 ──
  cfg.notify.enabled = cfg.notify.enabled !== false;
  cfg.notify.ownerOnly = cfg.notify.ownerOnly !== false;
  cfg.notify.cooldownMinutes = toNumberInRange(cfg.notify.cooldownMinutes, 0, 60 * 24 * 365, 1440);
  cfg.notify.dailyMax = toIntInRange(cfg.notify.dailyMax, 0, 1000, 3);
  cfg.notify.retries = toIntInRange(cfg.notify.retries, 0, 10, 3);
  if (!Array.isArray(cfg.notify.backoffMinutes) || cfg.notify.backoffMinutes.length === 0) {
    cfg.notify.backoffMinutes = [1, 5, 15];
  }
  cfg.notify.backoffMinutes = cfg.notify.backoffMinutes.map((v) => toNumberInRange(v, 0.01, 60 * 24 * 30, 1));
  if (rawNotify.maxAttempts === undefined) cfg.notify.maxAttempts = cfg.notify.retries + 1;
  cfg.notify.maxAttempts = toIntInRange(cfg.notify.maxAttempts, 1, 20, 4);
  cfg.notify.unavailableRetryMinutes = toNumberInRange(cfg.notify.unavailableRetryMinutes, 0.1, 1440, 1);
  cfg.notify.maxLength = toIntInRange(cfg.notify.maxLength, 100, 2000, 500);
  cfg.notify.titleSummaryMax = toIntInRange(cfg.notify.titleSummaryMax, 1, 200, 60);
  cfg.notify.contentSummaryMax = toIntInRange(cfg.notify.contentSummaryMax, 1, 1000, 160);
  cfg.notify.evidenceSummaryMax = toIntInRange(cfg.notify.evidenceSummaryMax, 0, 1000, 120);
  if (!Array.isArray(cfg.notify.sources)) cfg.notify.sources = ['agent', 'monitor', 'agent_reflection'];

  // ── 记忆 ──
  cfg.memory.enabled = cfg.memory.enabled !== false;
  cfg.memory.statusUpdate = cfg.memory.statusUpdate !== false;
  cfg.memory.deleteCascade = cfg.memory.deleteCascade !== false;
  if (!['owner', 'local'].includes(cfg.memory.visibility)) cfg.memory.visibility = 'owner';
  cfg.memory.importance = {
    1: toNumberInRange(cfg.memory.importance?.[1], 0, 1, 0.45),
    2: toNumberInRange(cfg.memory.importance?.[2], 0, 1, 0.5),
    3: toNumberInRange(cfg.memory.importance?.[3], 0, 1, 0.65),
  };
  cfg.memory.statusImportance = toNumberInRange(cfg.memory.statusImportance, 0, 1, 0.45);
  cfg.memory.titleMax = toIntInRange(cfg.memory.titleMax, 10, 200, 60);
  cfg.memory.contentMax = toIntInRange(cfg.memory.contentMax, 20, 2000, 200);

  // ── 反思 ──
  const rf = cfg.reflect;
  rf.enabled = rf.enabled !== false;
  rf.minIntervalMinutes = toIntInRange(rf.minIntervalMinutes, 1, 1440, 5);
  rf.maxIntervalMinutes = toIntInRange(rf.maxIntervalMinutes, rf.minIntervalMinutes, 1440 * 7, 1440);
  rf.intervalMinutes = toIntInRange(rf.intervalMinutes, rf.minIntervalMinutes, rf.maxIntervalMinutes, 60);
  rf.jitterMinutes = toNumberInRange(rf.jitterMinutes, 0, Math.min(60, Math.max(0, rf.intervalMinutes - 1)), 3);
  rf.temperature = toNumberInRange(rf.temperature, 0, 2, 0.6);
  rf.maxTokens = toIntInRange(rf.maxTokens, 1, 32768, 800);
  rf.maxTurns = toIntInRange(rf.maxTurns, 1, 50, 4);
  rf.promptMaxChars = toIntInRange(rf.promptMaxChars, 1000, 20000, 3400);
  rf.sessionKey = String(rf.sessionKey || 'opinion_box');
  if (!Array.isArray(rf.allowedTools)) rf.allowedTools = ['opinion_box_submit', 'opinion_box_list', 'memory_search', 'memory_read'];
  // 硬白名单：只允许意见工具与记忆只读工具（防止配置误塞发送类/本地工具）
  const allowedPrefixes = ['opinion_box_', 'memory_search', 'memory_get', 'memory_list', 'memory_recall', 'memory_read'];
  rf.allowedTools = rf.allowedTools.filter((t) => allowedPrefixes.some((p) => t === p || t.startsWith(p)));
  if (!rf.allowedTools.includes('opinion_box_submit')) rf.allowedTools.unshift('opinion_box_submit');
  if (!rf.allowedTools.includes('opinion_box_list')) rf.allowedTools.splice(1, 0, 'opinion_box_list');
  if (!Array.isArray(rf.failureBackoffMinutes) || rf.failureBackoffMinutes.length === 0) {
    rf.failureBackoffMinutes = [5, 15, 30];
  }
  rf.failureBackoffMinutes = rf.failureBackoffMinutes.map((v) => toNumberInRange(v, 0.1, 1440, 5));
  const sec = rf.sections;
  sec.personaMaxChars = toIntInRange(sec.personaMaxChars, 50, 10000, 800);
  sec.eventsMaxChars = toIntInRange(sec.eventsMaxChars, 20, 10000, 600);
  sec.memoriesMaxChars = toIntInRange(sec.memoriesMaxChars, 20, 10000, 300);
  sec.selfActionsMaxChars = toIntInRange(sec.selfActionsMaxChars, 20, 10000, 200);
  sec.healthMaxChars = toIntInRange(sec.healthMaxChars, 20, 10000, 400);
  sec.submittedMaxChars = toIntInRange(sec.submittedMaxChars, 20, 10000, 300);
  sec.submittedMaxItems = toIntInRange(sec.submittedMaxItems, 1, 50, 8);
  sec.gapsMaxChars = toIntInRange(sec.gapsMaxChars, 20, 10000, 150);
  sec.gapsMaxItems = toIntInRange(sec.gapsMaxItems, 1, 20, 3);
  rf.sessionReset = {
    daily: rf.sessionReset?.daily !== false,
    maxWakes: toIntInRange(rf.sessionReset?.maxWakes, 1, 1000, 24),
  };

  return deepClone(cfg);
}

/** 别名：与 resolveOpinionConfig 等价。 */
export const normalizeOpinionConfig = resolveOpinionConfig;
