// B站集成配置：归一化、读取（支持 whale-core 根配置的 `bili` 节或独立对象）。
//
// 路径规则（与 qzone 集成的约定一致）：
//   · 接受根配置 `{ bili: {...} }`（只取 bili 节）或直接的 bili 配置对象。
//   · `dataDir` 是 whale-core 数据根目录；相对路径（credentialsFile/stateDir/roleStateDir/logFile）
//     都相对它解析。`roleDir`（可选，即 paths.roleDir）存在时，角色级账本默认落在 `<roleDir>/bili`。
//   · 未传 dataDir 时回退到配置文件所在目录 / process.cwd()。
import fs from 'node:fs';
import path from 'node:path';
import { deepMerge } from '../../util.js';
import {
  BILI_DEFAULTS, BILI_SHARE_VIA,
} from './defaults.js';
import { parseClock, formatClock } from './time.js';
import { normalizeRoutineConfig } from './routine.js';
import { normalizeScoringConfig } from './scoring.js';

export { BILI_DEFAULTS };

export function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function resolvePath(p, baseDir) {
  const s = String(p ?? '').trim();
  if (!s) return '';
  return path.isAbsolute(s) ? s : path.resolve(baseDir, s);
}

function clampNum(value, fallback, min, max, { int = false } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.min(max, Math.max(min, n));
  return int ? Math.round(clamped) : clamped;
}

function normalizeToggle(value, fallback) {
  if (value === undefined || value === null) return fallback === true;
  return fallback === true ? value !== false : value === true;
}

function normalizeStringList(value, { max = 100, maxLen = 120 } = {}) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(value) ? value : []) {
    const text = String(item ?? '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
    if (!text || seen.has(text.toLowerCase())) continue;
    seen.add(text.toLowerCase());
    out.push(text);
    if (out.length >= max) break;
  }
  return out;
}

function normalizeWeights(value) {
  const out = {};
  if (!isPlainObject(value)) return out;
  for (const [k, v] of Object.entries(value)) {
    const key = String(k ?? '').trim().slice(0, 120);
    if (!key) continue;
    out[key] = clampNum(v, 1, 0, 5);
  }
  return out;
}

function normalizeMid(value) {
  const s = String(value ?? '').trim();
  return /^\d+$/.test(s) ? s : '';
}

function normalizeTimeZone(value, fallback) {
  const tz = String(value ?? '').trim() || fallback;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date(0));
    return tz;
  } catch {
    return fallback;
  }
}

/**
 * 归一化 B站配置。
 * @param {object} raw whale-core 根配置（含 bili 节）或直接的 bili 配置
 * @param {{dataDir?:string, roleDir?:string}} [opts]
 */
export function normalizeBiliConfig(raw, { dataDir, roleDir } = {}) {
  let input = raw;
  if (input === undefined || input === null) input = {};
  if (!isPlainObject(input)) input = {};
  if (isPlainObject(input.bili)) input = input.bili;

  const root = path.resolve(String(dataDir || process.cwd()));
  const merged = deepMerge(BILI_DEFAULTS, input);
  const cfg = merged;
  const warnings = [];

  // 总开关：只有显式 true 才启用（字符串 "true" 不算）。
  cfg.enabled = input.enabled === true;
  cfg.dryRun = input.dryRun === true;
  cfg.timeZone = normalizeTimeZone(merged.timeZone, 'Asia/Shanghai');

  // 路径
  cfg.roleDir = roleDir ? path.resolve(String(roleDir)) : '';
  cfg.credentialsFile = resolvePath(merged.credentialsFile || BILI_DEFAULTS.credentialsFile, root)
    || path.join(root, 'state', 'bili', 'credentials.json');
  cfg.stateDir = resolvePath(merged.stateDir || BILI_DEFAULTS.stateDir, root)
    || path.join(root, 'state', 'bili');
  const rawRoleStateDir = String(merged.roleStateDir ?? '').trim();
  cfg.roleStateDir = rawRoleStateDir
    ? resolvePath(rawRoleStateDir, root)
    : (cfg.roleDir ? path.join(cfg.roleDir, 'bili') : cfg.stateDir);
  cfg.logFile = String(merged.logFile ?? '').trim()
    ? resolvePath(merged.logFile, root)
    : path.join(cfg.stateDir, 'bili.log');
  cfg.ledgerFile = path.join(cfg.roleStateDir, 'bili-state.json');

  // 账号身份
  cfg.self = isPlainObject(cfg.self) ? cfg.self : { mid: '', name: '' };
  cfg.self.mid = normalizeMid(cfg.self.mid);
  cfg.self.name = String(cfg.self.name ?? '').trim().slice(0, 80);
  cfg.owner = isPlainObject(cfg.owner) ? cfg.owner : { mid: '', name: '主人' };
  cfg.owner.mid = normalizeMid(cfg.owner.mid);
  cfg.owner.name = String(cfg.owner.name ?? '').trim().slice(0, 80) || '主人';

  // 偏好
  const pref = isPlainObject(cfg.preferences) ? cfg.preferences : {};
  cfg.preferences = {
    like: normalizeStringList(pref.like, { max: 40 }),
    dislike: normalizeStringList(pref.dislike, { max: 40 }),
    keywords: normalizeStringList(pref.keywords, { max: 60 }),
    weights: normalizeWeights(pref.weights),
    memoryEnabled: normalizeToggle(pref.memoryEnabled, true),
    memoryWeight: clampNum(pref.memoryWeight, 1, 0, 5),
    ownerSlotWeight: clampNum(pref.ownerSlotWeight, 1.2, 0, 5),
    ownerRelationWeight: clampNum(pref.ownerRelationWeight, 1.2, 0, 5),
    ownerMemoryWeight: clampNum(pref.ownerMemoryWeight, 0.8, 0, 5),
    selfGrowthWeight: clampNum(pref.selfGrowthWeight, 1.2, 0, 5),
    selfMemoryWeight: clampNum(pref.selfMemoryWeight, 0.6, 0, 5),
    memoryHalfLifeDays: clampNum(pref.memoryHalfLifeDays, 180, 1, 3650),
    maxMemoryItems: clampNum(pref.maxMemoryItems, 120, 1, 500, { int: true }),
  };

  // 自由作息 / 评分 / 奖励 / 计费（旧 night、dynamics、定时 share 已废弃并丢弃）
  cfg.routine = normalizeRoutineConfig(isPlainObject(cfg.routine) ? cfg.routine : {});
  cfg.scoring = normalizeScoringConfig(isPlainObject(cfg.scoring) ? cfg.scoring : {});
  const rw = isPlainObject(cfg.reward) ? cfg.reward : {};
  const ownerChannel = ['auto', 'qq', 'bili_dm'].includes(String(rw.ownerChannel || '').trim()) ? String(rw.ownerChannel).trim() : 'auto';
  cfg.reward = {
    enabled: normalizeToggle(rw.enabled, true),
    commentEnabled: normalizeToggle(rw.commentEnabled, true),
    ownerEnabled: normalizeToggle(rw.ownerEnabled, true),
    dynamicEnabled: normalizeToggle(rw.dynamicEnabled, true),
    ownerChannel,
  };
  const bl = isPlainObject(cfg.billing) ? cfg.billing : {};
  cfg.billing = {
    enabled: normalizeToggle(bl.enabled, true),
    currency: String(bl.currency || 'CNY').trim().slice(0, 8) || 'CNY',
    dailyLimitYuan: clampNum(bl.dailyLimitYuan, 8, 0, 1e6),
    inputPerMillion: clampNum(bl.inputPerMillion, 2, 0, 100000),
    cacheReadTokensPerMillion: clampNum(bl.cacheReadTokensPerMillion, 0.5, 0, 100000),
    cacheWriteTokensPerMillion: clampNum(bl.cacheWriteTokensPerMillion, 2, 0, 100000),
    outputPerMillion: clampNum(bl.outputPerMillion, 8, 0, 100000),
    retainDays: clampNum(bl.retainDays, 31, 1, 3660, { int: true }),
    cancelOnLimit: normalizeToggle(bl.cancelOnLimit, true),
  };
  delete cfg.night;
  delete cfg.dynamics;

  // 动作
  const a = isPlainObject(cfg.actions) ? cfg.actions : {};
  const dfltA = BILI_DEFAULTS.actions;
  const via = String(a.shareVideo?.via ?? dfltA.shareVideo.via).trim().toLowerCase();
  cfg.actions = {
    watch: { enabled: normalizeToggle(a.watch?.enabled, true) },
    like: { enabled: normalizeToggle(a.like?.enabled, true) },
    coin: {
      enabled: normalizeToggle(a.coin?.enabled, false),
      defaultCount: clampNum(a.coin?.defaultCount, 1, 1, 2, { int: true }),
    },
    favorite: {
      enabled: normalizeToggle(a.favorite?.enabled, true),
      minReasonChars: clampNum(a.favorite?.minReasonChars, 6, 0, 200, { int: true }),
      repeatDays: clampNum(a.favorite?.repeatDays, 30, 0, 3650, { int: true }),
      allowUnfavorite: normalizeToggle(a.favorite?.allowUnfavorite, true),
    },
    comment: {
      enabled: normalizeToggle(a.comment?.enabled, true),
      maxChars: clampNum(a.comment?.maxChars, 1000, 1, 1000, { int: true }),
      allowDelete: normalizeToggle(a.comment?.allowDelete, true),
    },
    replyComment: {
      enabled: normalizeToggle(a.replyComment?.enabled, true),
      maxChars: clampNum(a.replyComment?.maxChars, 500, 1, 1000, { int: true }),
    },
    dynamicPost: {
      enabled: normalizeToggle(a.dynamicPost?.enabled, true),
      maxChars: clampNum(a.dynamicPost?.maxChars, 1000, 1, 2000, { int: true }),
      allowDelete: normalizeToggle(a.dynamicPost?.allowDelete, true),
    },
    shareVideo: {
      enabled: normalizeToggle(a.shareVideo?.enabled, true),
      via: BILI_SHARE_VIA.includes(via) ? via : 'dynamic',
      minScore: clampNum(a.shareVideo?.minScore, 13, 0, 20),
    },
    dm: {
      enabled: normalizeToggle(a.dm?.enabled, false),
      onlyOwner: normalizeToggle(a.dm?.onlyOwner, true),
      requireMutual: normalizeToggle(a.dm?.requireMutual, true),
      allowStrangers: normalizeToggle(a.dm?.allowStrangers, false),
      maxChars: clampNum(a.dm?.maxChars, 300, 1, 2000, { int: true }),
      strangerMaxChars: clampNum(a.dm?.strangerMaxChars, 200, 1, 2000, { int: true }),
    },
    live: {
      enabled: normalizeToggle(a.live?.enabled, false),
      room: String(a.live?.room ?? '').trim(),
      maxChars: clampNum(a.live?.maxChars, 30, 1, 100, { int: true }),
      danmakuDaily: clampNum(a.live?.danmakuDaily, 20, 0, 1000, { int: true }),
    },
  };

  // 每日上限
  const q = isPlainObject(cfg.quota) ? cfg.quota : {};
  cfg.quota = {
    commentDaily: clampNum(q.commentDaily, 30, 0, 10000, { int: true }),
    replyDaily: clampNum(q.replyDaily, 50, 0, 10000, { int: true }),
    dynamicDaily: clampNum(q.dynamicDaily, 4, 0, 10000, { int: true }),
    shareDaily: clampNum(q.shareDaily, 3, 0, 10000, { int: true }),
    favoriteDaily: clampNum(q.favoriteDaily, 3, 0, 10000, { int: true }),
    likeDaily: clampNum(q.likeDaily, 30, 0, 10000, { int: true }),
    coinDaily: clampNum(q.coinDaily, 5, 0, 10000, { int: true }),
    dmDaily: clampNum(q.dmDaily, 1, 0, 10000, { int: true }),
    dmStrangerDaily: clampNum(q.dmStrangerDaily, 3, 0, 10000, { int: true }),
    dmStrangerTotalDaily: clampNum(q.dmStrangerTotalDaily, 30, 0, 10000, { int: true }),
  };

  // 鱼群保护
  const f = isPlainObject(cfg.fish) ? cfg.fish : {};
  const dfltF = BILI_DEFAULTS.fish;
  cfg.fish = {
    ...f,
    enabled: normalizeToggle(f.enabled, true),
    sampleSize: clampNum(f.sampleSize, 40, 1, 100, { int: true }),
    maxFishTopLevel: clampNum(f.maxFishTopLevel, 3, 0, 100, { int: true }),
    maxFishMids: clampNum(f.maxFishMids, 3, 0, 100, { int: true }),
    maxFishRatio: clampNum(f.maxFishRatio, 0.4, 0, 1),
    minSample: clampNum(f.minSample, 8, 1, 100, { int: true }),
    gatherEnabled: normalizeToggle(f.gatherEnabled, true),
    forceGather: normalizeToggle(f.forceGather, true),
    gatherMaxReplies: clampNum(f.gatherMaxReplies, 6, 0, 100, { int: true }),
    gatherMaxFishReplies: clampNum(f.gatherMaxFishReplies, 2, 0, 50, { int: true }),
    gatherMaxAgeHours: clampNum(f.gatherMaxAgeHours, 72, 1, 24 * 30, { int: true }),
    gatherCooldownHours: clampNum(f.gatherCooldownHours, 12, 0, 24 * 30, { int: true }),
    likeEnabled: normalizeToggle(f.likeEnabled, true),
    maxLikesPerDay: clampNum(f.maxLikesPerDay, 6, 0, 100, { int: true }),
    maxLikesPerRun: clampNum(f.maxLikesPerRun, 4, 0, 100, { int: true }),
    likeFishReplies: normalizeToggle(f.likeFishReplies, true),
    likeGapMinMs: clampNum(f.likeGapMinMs, 1500, 0, 30000, { int: true }),
    likeGapMaxMs: clampNum(f.likeGapMaxMs, 4000, 0, 60000, { int: true }),
    likeAfterCommentMs: clampNum(f.likeAfterCommentMs, 12000, 0, 600000, { int: true }),
    failedLikeCooldownHours: clampNum(f.failedLikeCooldownHours, 24, 0, 24 * 30, { int: true }),
    failCooldownMinutes: clampNum(f.failCooldownMinutes, 60, 1, 1440, { int: true }),
    includeHotSample: normalizeToggle(f.includeHotSample, true),
    namePrefixes: normalizeStringList(f.namePrefixes, { max: 20, maxLen: 40 }),
    nameSuffixes: normalizeStringList(f.nameSuffixes, { max: 20, maxLen: 40 }),
    nameContains: normalizeStringList(f.nameContains, { max: 20, maxLen: 40 }),
    extraFishMids: normalizeStringList(f.extraFishMids, { max: 200, maxLen: 30 }),
    exemptNames: normalizeStringList(f.exemptNames, { max: 200, maxLen: 40 }),
    exemptMids: normalizeStringList(f.exemptMids, { max: 200, maxLen: 30 }),
  };
  if (!Array.isArray(cfg.fish.nameSuffixes)) cfg.fish.nameSuffixes = [...dfltF.nameSuffixes];
  if (!Array.isArray(cfg.fish.nameContains)) cfg.fish.nameContains = [...dfltF.nameContains];

  // 手动分享参数（定时分享已下线；仍供 bili_share_video 判重/门槛使用）
  const s = isPlainObject(cfg.share) ? cfg.share : {};
  const shareVia = String(s.via ?? 'dynamic').trim().toLowerCase();
  cfg.share = {
    enabled: normalizeToggle(s.enabled, true),
    via: BILI_SHARE_VIA.includes(shareVia) ? shareVia : 'dynamic',
    repeatDays: clampNum(s.repeatDays, 7, 0, 3650, { int: true }),
    minScore: clampNum(s.minScore, 13, 0, 20),
    qqGroups: normalizeStringList(s.qqGroups, { max: 100, maxLen: 30 }),
    qqGapMs: clampNum(s.qqGapMs, 4000, 0, 60000, { int: true }),
  };

  // 记忆
  const m = isPlainObject(cfg.memory) ? cfg.memory : {};
  const visRaw = String(m.visibility ?? '').trim();
  const visAllowed = ['', 'shared', 'platform:bili', 'local', 'owner'];
  cfg.memory = {
    enabled: normalizeToggle(m.enabled, true),
    events: normalizeToggle(m.events, true),
    recordEvents: normalizeToggle(m.events, true), // 兼容别名
    selfActions: normalizeToggle(m.selfActions, true),
    summary: normalizeToggle(m.summary, true),
    manualSummary: normalizeToggle(m.manualSummary, true),
    maxSummaryChars: clampNum(m.maxSummaryChars, 280, 40, 2000, { int: true }),
    visibility: visAllowed.includes(visRaw) ? visRaw : '',
  };
  delete cfg.memory.recordEvents;

  // 自动化
  const au = isPlainObject(cfg.automation) ? cfg.automation : {};
  const dfltAu = BILI_DEFAULTS.automation;
  cfg.automation = {
    commentListen: normalizeToggle(au.commentListen, false),
    dmListen: normalizeToggle(au.dmListen, false),
    liveListen: normalizeToggle(au.liveListen, false),
    dynamicsSync: normalizeToggle(au.dynamicsSync, false),
  };

  // 调度器
  const sc = isPlainObject(cfg.scheduler) ? cfg.scheduler : {};
  cfg.scheduler = {
    enabled: normalizeToggle(sc.enabled, false),
    tickSeconds: clampNum(sc.tickSeconds, 60, 5, 3600, { int: true }),
    startupDelayMs: clampNum(sc.startupDelayMs, 0, 0, 60000, { int: true }),
  };

  // HTTP
  const h = isPlainObject(cfg.http) ? cfg.http : {};
  cfg.http = {
    timeoutMs: clampNum(h.timeoutMs, 10000, 500, 120000, { int: true }),
    writeTimeoutMs: clampNum(h.writeTimeoutMs, 15000, 500, 120000, { int: true }),
    retries: clampNum(h.retries, 0, 0, 3, { int: true }),
    retryDelayMs: clampNum(h.retryDelayMs, 500, 0, 10000, { int: true }),
    userAgent: String(h.userAgent ?? '').trim(),
  };

  // DSH 唤醒
  const dsh = isPlainObject(cfg.dsh) ? cfg.dsh : {};
  cfg.dsh = {
    baseUrl: String(dsh.baseUrl ?? '').trim(),
    agentPreset: String(dsh.agentPreset ?? 'whale-core-bili').trim() || 'whale-core-bili',
    workspace: String(dsh.workspace ?? '').trim(),
  };
  cfg.agentPreset = String(cfg.agentPreset ?? '').trim() || cfg.dsh.agentPreset;

  // 引擎新增段：保留并做基本收敛（完整校验在设置 schema + 引擎 normalize 中）
  const inter = isPlainObject(cfg.interact) ? cfg.interact : {};
  cfg.interact = {
    enabled: normalizeToggle(inter.enabled, true),
    maxCommentAgeDays: clampNum(inter.maxCommentAgeDays, 14, 0, 365, { int: true }),
  };
  cfg.aliases = normalizeStringList(cfg.aliases, { max: 50, maxLen: 80 });
  const n = isPlainObject(cfg.notify) ? cfg.notify : {};
  const notifyTypes = ['none', 'desktop', 'qq', 'webhook', 'command', 'stdout', 'file'];
  const nt = String(n.type ?? 'none').trim().toLowerCase();
  cfg.notify = {
    ...n,
    type: notifyTypes.includes(nt) ? nt : 'none',
    autoReport: normalizeToggle(n.autoReport, true),
    url: String(n.url ?? '').trim(),
    template: String(n.template ?? 'text').trim() || 'text',
    cmd: String(n.cmd ?? '').trim(),
    args: Array.isArray(n.args) ? n.args.map(String).slice(0, 30) : [],
    timeoutMutes: Array.isArray(n.timeoutMutes) ? n.timeoutMutes.map(String).slice(0, 30) : [],
  };
  const sh = isPlainObject(cfg.shots) ? cfg.shots : {};
  cfg.shots = {
    dir: String(sh.dir ?? '').trim(),
    retentionDays: clampNum(sh.retentionDays, 7, 0, 3650, { int: true }),
    maxMB: clampNum(sh.maxMB, 0, 0, 1024 * 1024),
  };
  const per = isPlainObject(cfg.persona) ? cfg.persona : {};
  cfg.persona = {
    name: String(per.name ?? '').trim().slice(0, 80),
    ownerTitle: String(per.ownerTitle ?? '主人').trim().slice(0, 40) || '主人',
    selfClaim: String(per.selfClaim ?? '我').trim().slice(0, 20) || '我',
    diaryTitle: String(per.diaryTitle ?? '今日摘要').trim().slice(0, 80) || '今日摘要',
  };
  cfg.diary = { enabled: normalizeToggle(cfg.diary?.enabled, true) };

  const lim = isPlainObject(cfg.limits) ? cfg.limits : {};
  const limRules = {
    daily: [30, 0, 200], replyDaily: [50, 0, 500], taDaily: [15, 0, 200],
    mineDaily: [10, 0, 100], minePerPerson: [1, 0, 20], perUpMin: [10, 0, 1440],
    perVideoMin: [60, 0, 1440], perThreadMin: [1440, 0, 10080], globalMin: [2, 0, 120],
  };
  cfg.limits = {};
  for (const [key, [def, min, max]] of Object.entries(limRules)) {
    cfg.limits[key] = clampNum(lim[key], def, min, max, { int: true });
  }

  const lis = isPlainObject(cfg.listen) ? cfg.listen : {};
  const scope = String(lis.scope ?? 'both').trim().toLowerCase();
  const dmScope = String(lis.dmScope ?? 'owner').trim().toLowerCase();
  const liveScope = String(lis.liveScope ?? 'owner').trim().toLowerCase();
  cfg.listen = {
    commentIntervalSec: clampNum(lis.commentIntervalSec, 300, 60, 86400, { int: true }),
    scope: ['owner', 'all', 'both'].includes(scope) ? scope : 'both',
    oncePerPerson: normalizeToggle(lis.oncePerPerson, false),
    allDay: normalizeToggle(lis.allDay, false),
    dmIntervalSec: clampNum(lis.dmIntervalSec, 20, 5, 3600, { int: true }),
    dmScope: ['owner', 'any'].includes(dmScope) ? dmScope : 'owner',
    liveRoom: String(lis.liveRoom ?? '').trim(),
    liveScope: ['owner', 'mention'].includes(liveScope) ? liveScope : 'owner',
    liveIntervalSec: clampNum(lis.liveIntervalSec, 60, 10, 3600, { int: true }),
  };
  cfg.automation.dynamicsSyncIntervalSec = clampNum(au.dynamicsSyncIntervalSec, 180, 30, 3600, { int: true });

  cfg.warnings = warnings;
  delete cfg.__configPath;
  return cfg;
}

/**
 * 读取并归一化配置。
 * 优先级：显式 `config` 对象 > `file` 文件 > 环境变量 WHALE_CORE_CONFIG（仅当未给 config/file 时兜底）。
 * @param {{ file?:string, config?:object, dataDir?:string, roleDir?:string, env?:object }} [opts]
 */
export function loadBiliConfig({ file, config, dataDir, roleDir, env = process.env } = {}) {
  let raw = null;
  let configPath = '';
  if (config !== undefined && config !== null) {
    raw = config;
  } else {
    const target = file || (typeof env?.WHALE_CORE_CONFIG === 'string' && env.WHALE_CORE_CONFIG.trim() ? env.WHALE_CORE_CONFIG : '');
    if (target) {
      configPath = path.resolve(String(target));
      let text = fs.readFileSync(configPath, 'utf8');
      if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
      try {
        raw = JSON.parse(text);
      } catch (error) {
        throw new Error(`读不到或解析不了配置文件 ${configPath}：${error?.message ?? error}`);
      }
    } else {
      raw = {};
    }
  }
  const root = dataDir || (configPath ? path.dirname(configPath) : process.cwd());
  const cfg = normalizeBiliConfig(raw, { dataDir: root, roleDir });
  if (configPath) cfg.__configPath = configPath;
  return cfg;
}

/** 把 config 文件里 `bili` 节写回（供设置页/CLI 保存；原子写；不触碰其它顶层键）。 */
export function saveBiliConfigSection(file, biliSection, { now = () => Date.now() } = {}) {
  const target = path.resolve(String(file));
  let root = {};
  try {
    const text = fs.readFileSync(target, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(text);
    if (isPlainObject(parsed)) root = parsed;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw new Error(`读取现有配置失败：${error?.message ?? error}`);
  }
  root.bili = isPlainObject(biliSection) ? biliSection : {};
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(root, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, target);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
  return { ok: true, file: target, savedAt: new Date(now()).toISOString() };
}

export { parseClock, formatClock };
