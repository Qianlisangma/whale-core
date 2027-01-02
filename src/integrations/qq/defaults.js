// 鲸小汐核心 · QQ 聊天集成默认配置（纯 Node、零第三方依赖）。
// 所有可调项都集中在这里，未来设置页直接映射；默认值全部安全：
//   - enabled=false：不自动连接 SnowLuma、不处理入站、不发任何消息；
//   - allow 为空且 allowAllWhenEmpty=false：不放行任何私聊/群；
//   - dryRun=false 但只有显式在 allow 名单里的目标才允许发送。
// 计费与限额见 billing.js / billing 配置节；这里保留 QQ 连接、筛选、唤醒与发送限制。
import { QQ_BILLING_DEFAULTS, normalizeQqBillingConfig } from './billing.js';

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

/**
 * QQ 聊天的完整默认配置（深冻结）。
 * 集成层把它挂在 `config.qq` 下；`normalizeQqConfig` 既接受 `{ qq: {...} }` 也接受直接的 qq 配置对象。
 */
export const QQ_DEFAULTS = deepFreeze({
  // 总开关：默认关闭（不连 SnowLuma、不处理事件、不允许发送）。
  enabled: false,
  // 演练：校验全部通过后模拟成功，但不真的调用网关发送、不写成功回执。
  dryRun: false,
  // 机器人 QQ 号 / 主人 QQ 号（字符串，数字或字符串配置都可以）。
  botUin: '',
  ownerUin: '',
  // 角色名 / 机器人昵称：自发 L0 回执的 actorName。
  botName: '鲸小汐',
  // 唤醒 DSH 会话时使用的 agent preset（经注入的 wake(kind, { preset, prompt, meta }) 传递）。
  agentPreset: 'whale-core-qq',
  timeZone: 'Asia/Shanghai',

  // SnowLuma / OneBot v11 连接（默认只连本机；生产适配器用 @snowluma/sdk）。
  snowluma: {
    wsUrl: 'ws://127.0.0.1:3001',
    httpUrl: 'http://127.0.0.1:3000',
    accessToken: '',
    wsAccessToken: '',
    httpAccessToken: '',
    actionTimeoutMs: 30000,
  },

  // 白名单：私聊对象 / 群号（数字或字符串 QQ 号均可，归一化成去重字符串数组）。
  allow: {
    private: [],
    groups: [],
  },
  // 黑名单：永远优先于白名单。deny.users 针对发送者（群聊里某人被拉黑则整条消息不处理）。
  deny: {
    users: [],
    private: [],
    groups: [],
  },
  // 白名单为空时是否放行全部（默认 false = 空名单不放行）。
  allowAllWhenEmpty: false,
  // 是否处理私聊 / 群聊（都默认开启，但还受 enabled + 白名单约束）。
  includePrivate: true,
  includeGroups: true,
  // 主人的私聊消息是否无视 diving 配置始终唤醒（默认 true）。
  ownerPrivateAlwaysWake: true,

  // 发送限制（按 Unicode 码点计长度；超出 maxChars / maxBurst 直接拒绝，不截断）。
  reply: {
    maxChars: 500,
    maxBurst: 8,
    sendDelayMs: 300,
  },

  // 群聊/私聊的默认唤醒条件（会话首次创建时拷贝到 conv.wakeConfig.triggers，可由工具改）。
  wake: {
    batchWindowMs: 1200, // 同会话唤醒防抖窗口；0 = 立即唤醒
    atMention: true, // at 段指向 botUin
    nameMention: true, // 文本 / 对方群名片包含 names 里的名字
    names: ['鲸小汐'],
    question: false, // 含问号 / 吗 / 么
    keywords: [],
    ownerAlways: true, // 发送者是 ownerUin 时总是命中
    anyMessage: false, // 任意消息都唤醒
    probability: 0, // 0~1 随机唤醒概率
  },

  // 工具开关（逐项；false = 该工具直接返回 tool_disabled）。
  tools: {
    sendMessage: true,
    sendBurst: true,
    reply: true,
    poke: true,
    wait: true,
    close: true,
    setWakeConfig: true,
    recent: true,
    // 表情包（依赖运行时注入的 stickers 服务；目录来自 <dataDir>/state/stickers.json）
    sendSticker: true,
    listStickers: true,
    sendVoice: false,
    listVoices: true,
    // 查看当前 QQ 会话消息里的图片 / 表情包（下载后以图像内容给模型看）
    getMessageImages: true,
    // 查看/转写当前会话消息里的语音、视频、文件与 QQ 系统小表情
    getMessageMedia: true,
    // 模型看完图片后把画面描述写入视觉记忆（L0 + self_actions 派生观察）
    recordImageMemory: true,
    // 表情包生态：同步 QQ 收藏目录、查看目录表情图、收藏对方表情、写本地情绪/内容备注
    syncStickers: true,
    getStickerImage: true,
    collectSticker: true,
    stickerNote: true,
    // 删除表情包（仅主人私聊明确要求时执行）
    deleteSticker: true,
  },

  // 表情包列表与 QQ 收藏目录同步
  sticker: {
    maxListCount: 48,
    syncTtlMs: 60000,
    syncThrottleMs: 10000,
    // 表情包发送策略：off=不提示/不补图；optional=只给候选；encourage(默认)=默认鼓励+连续未发强提醒；required=每轮非严肃话题都要求配一张
    policy: 'encourage',
    // 连续多少轮没发表情后开始强提醒（encourage 生效）
    remindAfterMisses: 2,
    // 自动补图：off=关闭；shadow=只记录本来会发哪张（默认，不发送）；on=按小汐自己的回复文本匹配到强候选就自动跟一张
    autoFollowMode: 'shadow',
    collect: {
      enabled: true,
      maxPerMinute: 2,
      maxPerHour: 10,
      maxRemarkChars: 20,
    },
  },

  // 入站媒体读取：图片/表情包、语音转写、视频抽帧/转写、文件文本预览、图片视觉记忆
  media: {
    maxBytes: 8 * 1024 * 1024,
    maxCount: 10,
    maxAudioBytes: 16 * 1024 * 1024,
    maxVideoBytes: 50 * 1024 * 1024,
    maxFilePreviewBytes: 256 * 1024,
    maxFilePreviewChars: 2000,
    maxVideoFrames: 6,
    maxVideoSeconds: 300,
    // 动画 GIF 多帧抽取（静态 GIF 或抽取失败时仍按原始图片返回）
    gifFrames: true,
    maxGifFrames: 6,
    downloadTimeoutMs: 45000,
    asrTimeoutMs: 120000,
    ffmpegTimeoutMs: 30000,
    ffmpegPath: '',
    ffprobePath: '',
    // 相对路径按 dataDir 解析；默认指向随语音包/数据目录放置的本地转写运行时与模型
    asrPython: process.platform === 'win32'
      ? 'state/voice/packs/voice-local/.venv-gsv/Scripts/python.exe'
      : 'state/voice/packs/voice-local/.venv-gsv/bin/python',
    asrModelDir: 'models/seaco-paraformer',
    asrScript: '',
    // 允许 ffmpeg 读取的 SnowLuma 本地缓存根目录（默认空=拒绝本机路径，只接受 http(s)）
    allowedLocalRoots: [],
    transcribeVoice: true,
    transcribeVideo: true,
    videoFrames: true,
    imageMemoryEnabled: true,
    imageMemoryMaxChars: 240,
    imageMemoryTtlMinutes: 30,
    imageMemoryMaxTickets: 256,
  },

  // 唤醒 prompt 的上下文注入控制。
  context: {
    wakeMessageLimit: 12, // 唤醒包最多展示最近 N 条未读，更早的折叠成数量
    previousMessageLimit: 3, // 新消息之前附带几条聊天记录（含对方和自己）用于判断；0=关闭
    includePersona: true, // 是否把 buildContext 的人设部分拼进 prompt
    includeMemory: true, // 是否把 buildContext 的记忆部分拼进 prompt
  },

  // 会话状态上限（recent / unread / 去重 seen 各保留多少条）。
  limits: {
    recent: 50,
    unread: 30,
    seen: 100,
  },

  // qq_wait_for_messages 的超时默认值与上限。
  wait: {
    defaultTimeoutMs: 300000,
    maxTimeoutMs: 300000,
    afterReplyMs: 120000, // 私聊回复后的跟话窗口；0 = 关闭
  },

  // 收尾时若最新 unread 仍是明确提问/求助，是否拒绝（question_pending）。
  closeRejectPendingQuestion: true,

  // 状态落盘防抖（毫秒）；随时可以调用 flush() 立即落盘。
  persist: {
    debounceMs: 200,
  },

  // QQ 计费器：总账 + 每个私聊账号 / 每个群分账；限额留空 = 不限制。
  billing: QQ_BILLING_DEFAULTS,

});

export const DEFAULTS = QQ_DEFAULTS;

export function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function cloneValue(v) {
  if (Array.isArray(v)) return v.map(cloneValue);
  if (isPlainObject(v)) {
    const out = {};
    for (const [k, val] of Object.entries(v)) out[k] = cloneValue(val);
    return out;
  }
  return v;
}

/** 递归合并：base 提供默认值，over 覆盖；数组与原始值整体替换。 */
export function deepMerge(base, over) {
  if (!isPlainObject(base)) return over === undefined ? cloneValue(base) : cloneValue(over);
  const out = cloneValue(base);
  if (!isPlainObject(over)) return out;
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined) continue;
    if (isPlainObject(v) && isPlainObject(out[k])) out[k] = deepMerge(out[k], v);
    else if (Array.isArray(v)) out[k] = v.slice();
    else out[k] = cloneValue(v);
  }
  return out;
}

function normId(v) {
  const s = String(v ?? '').trim();
  return s;
}

function normIdList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const s = normId(raw);
    if (!s) continue;
    if (seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function normStringList(list, { max = 100, maxLen = 100 } = {}) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    if (raw === null || raw === undefined) continue;
    const s = String(raw).trim();
    if (!s) continue;
    const clipped = s.slice(0, maxLen);
    if (seen.has(clipped)) continue;
    seen.add(clipped);
    out.push(clipped);
    if (out.length >= max) break;
  }
  return out;
}

function asInt(v, fallback) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? n : fallback;
}

function clampInt(v, min, max, fallback) {
  const n = asInt(v, fallback);
  return Math.min(max, Math.max(min, n));
}

function clampNum(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function normBool(v, fallback) {
  if (v === undefined) return fallback;
  return v === true;
}

function normBoolDefaultTrue(v) {
  return v !== false;
}

/**
 * 归一化 QQ 配置：接受 whale-core 根配置（含 `.qq` 节）或直接的 qq 配置对象，深合并 QQ_DEFAULTS 兜底。
 * @param {object} raw
 * @returns {object} 归一化后的配置（新对象，可直接修改）
 */
export function normalizeQqConfig(raw = {}) {
  let input = raw;
  if (!isPlainObject(input)) input = {};
  if (isPlainObject(input.qq)) input = input.qq;

  const cfg = deepMerge(QQ_DEFAULTS, input);

  cfg.enabled = normBool(cfg.enabled, false);
  cfg.dryRun = normBool(cfg.dryRun, false);
  cfg.botUin = normId(cfg.botUin);
  cfg.ownerUin = normId(cfg.ownerUin);
  cfg.botName = String(cfg.botName ?? '').trim() || QQ_DEFAULTS.botName;
  cfg.agentPreset = String(cfg.agentPreset ?? '').trim() || QQ_DEFAULTS.agentPreset;
  cfg.timeZone = String(cfg.timeZone ?? '').trim() || QQ_DEFAULTS.timeZone;

  const sl = isPlainObject(cfg.snowluma) ? cfg.snowluma : {};
  cfg.snowluma = {
    wsUrl: String(sl.wsUrl ?? '').trim() || QQ_DEFAULTS.snowluma.wsUrl,
    httpUrl: String(sl.httpUrl ?? '').trim(),
    accessToken: String(sl.accessToken ?? ''),
    wsAccessToken: String(sl.wsAccessToken ?? ''),
    httpAccessToken: String(sl.httpAccessToken ?? ''),
    actionTimeoutMs: clampInt(sl.actionTimeoutMs, 1000, 600000, QQ_DEFAULTS.snowluma.actionTimeoutMs),
  };

  const allow = isPlainObject(cfg.allow) ? cfg.allow : {};
  cfg.allow = {
    private: normIdList(allow.private),
    groups: normIdList(allow.groups),
  };
  const deny = isPlainObject(cfg.deny) ? cfg.deny : {};
  cfg.deny = {
    users: normIdList(deny.users),
    private: normIdList(deny.private),
    groups: normIdList(deny.groups),
  };

  cfg.allowAllWhenEmpty = normBool(cfg.allowAllWhenEmpty, false);
  cfg.includePrivate = normBoolDefaultTrue(cfg.includePrivate);
  cfg.includeGroups = normBoolDefaultTrue(cfg.includeGroups);
  cfg.ownerPrivateAlwaysWake = normBoolDefaultTrue(cfg.ownerPrivateAlwaysWake);
  cfg.closeRejectPendingQuestion = normBoolDefaultTrue(cfg.closeRejectPendingQuestion);

  const reply = isPlainObject(cfg.reply) ? cfg.reply : {};
  cfg.reply = {
    maxChars: clampInt(reply.maxChars, 1, 10000, QQ_DEFAULTS.reply.maxChars),
    maxBurst: clampInt(reply.maxBurst, 1, 100, QQ_DEFAULTS.reply.maxBurst),
    sendDelayMs: clampInt(reply.sendDelayMs, 0, 600000, QQ_DEFAULTS.reply.sendDelayMs),
  };

  const wake = isPlainObject(cfg.wake) ? cfg.wake : {};
  cfg.wake = {
    batchWindowMs: clampInt(wake.batchWindowMs, 0, 3600000, QQ_DEFAULTS.wake.batchWindowMs),
    atMention: normBoolDefaultTrue(wake.atMention),
    nameMention: normBoolDefaultTrue(wake.nameMention),
    names: normStringList(wake.names, { max: 20, maxLen: 40 }),
    question: normBool(wake.question, false),
    keywords: normStringList(wake.keywords, { max: 100, maxLen: 80 }),
    ownerAlways: normBoolDefaultTrue(wake.ownerAlways),
    anyMessage: normBool(wake.anyMessage, false),
    probability: clampNum(wake.probability, 0, 1, 0),
  };

  const tools = isPlainObject(cfg.tools) ? cfg.tools : {};
  const toolKeys = [
    'sendMessage', 'sendBurst', 'reply', 'poke', 'wait', 'close', 'setWakeConfig', 'recent',
    'sendSticker', 'listStickers', 'sendVoice', 'listVoices', 'getMessageImages',
    'getMessageMedia', 'recordImageMemory', 'syncStickers', 'getStickerImage', 'collectSticker', 'stickerNote', 'deleteSticker',
  ];
  cfg.tools = {};
  for (const k of toolKeys) {
    cfg.tools[k] = typeof tools[k] === 'boolean' ? tools[k] : QQ_DEFAULTS.tools[k] !== false;
  }

  const sticker = isPlainObject(cfg.sticker) ? cfg.sticker : {};
  const collect = isPlainObject(sticker.collect) ? sticker.collect : {};
  cfg.sticker = {
    maxListCount: clampInt(sticker.maxListCount, 1, 100, QQ_DEFAULTS.sticker.maxListCount),
    syncTtlMs: clampInt(sticker.syncTtlMs, 0, 3600000, QQ_DEFAULTS.sticker.syncTtlMs),
    syncThrottleMs: clampInt(sticker.syncThrottleMs, 0, 600000, QQ_DEFAULTS.sticker.syncThrottleMs),
    policy: ['off', 'optional', 'encourage', 'required'].includes(String(sticker.policy || ''))
      ? String(sticker.policy) : QQ_DEFAULTS.sticker.policy,
    remindAfterMisses: clampInt(sticker.remindAfterMisses, 1, 10, QQ_DEFAULTS.sticker.remindAfterMisses),
    autoFollowMode: ['off', 'shadow', 'on'].includes(String(sticker.autoFollowMode || ''))
      ? String(sticker.autoFollowMode) : QQ_DEFAULTS.sticker.autoFollowMode,
    collect: {
      enabled: normBool(collect.enabled, true),
      maxPerMinute: clampInt(collect.maxPerMinute, 0, 60, QQ_DEFAULTS.sticker.collect.maxPerMinute),
      maxPerHour: clampInt(collect.maxPerHour, 0, 600, QQ_DEFAULTS.sticker.collect.maxPerHour),
      maxRemarkChars: clampInt(collect.maxRemarkChars, 1, 100, QQ_DEFAULTS.sticker.collect.maxRemarkChars),
    },
  };

  const media = isPlainObject(cfg.media) ? cfg.media : {};
  cfg.media = {
    maxBytes: clampInt(media.maxBytes, 256 * 1024, 20 * 1024 * 1024, QQ_DEFAULTS.media.maxBytes),
    maxCount: clampInt(media.maxCount, 1, 10, QQ_DEFAULTS.media.maxCount),
    maxAudioBytes: clampInt(media.maxAudioBytes, 256 * 1024, 64 * 1024 * 1024, QQ_DEFAULTS.media.maxAudioBytes),
    maxVideoBytes: clampInt(media.maxVideoBytes, 1024 * 1024, 200 * 1024 * 1024, QQ_DEFAULTS.media.maxVideoBytes),
    maxFilePreviewBytes: clampInt(media.maxFilePreviewBytes, 4 * 1024, 1024 * 1024, QQ_DEFAULTS.media.maxFilePreviewBytes),
    maxFilePreviewChars: clampInt(media.maxFilePreviewChars, 100, 8000, QQ_DEFAULTS.media.maxFilePreviewChars),
    maxVideoFrames: clampInt(media.maxVideoFrames, 1, 9, QQ_DEFAULTS.media.maxVideoFrames),
    maxVideoSeconds: clampInt(media.maxVideoSeconds, 10, 3600, QQ_DEFAULTS.media.maxVideoSeconds),
    gifFrames: normBool(media.gifFrames, true),
    maxGifFrames: clampInt(media.maxGifFrames, 1, 12, QQ_DEFAULTS.media.maxGifFrames),
    downloadTimeoutMs: clampInt(media.downloadTimeoutMs, 1000, 180000, QQ_DEFAULTS.media.downloadTimeoutMs),
    asrTimeoutMs: clampInt(media.asrTimeoutMs, 5000, 600000, QQ_DEFAULTS.media.asrTimeoutMs),
    ffmpegTimeoutMs: clampInt(media.ffmpegTimeoutMs, 1000, 300000, QQ_DEFAULTS.media.ffmpegTimeoutMs),
    ffmpegPath: String(media.ffmpegPath ?? '').trim(),
    ffprobePath: String(media.ffprobePath ?? '').trim(),
    asrPython: String(media.asrPython ?? '').trim(),
    asrModelDir: String(media.asrModelDir ?? '').trim(),
    asrScript: String(media.asrScript ?? '').trim(),
    allowedLocalRoots: normStringList(media.allowedLocalRoots, { max: 20, maxLen: 500 }),
    transcribeVoice: normBool(media.transcribeVoice, true),
    transcribeVideo: normBool(media.transcribeVideo, true),
    videoFrames: normBool(media.videoFrames, true),
    imageMemoryEnabled: normBool(media.imageMemoryEnabled, true),
    imageMemoryMaxChars: clampInt(media.imageMemoryMaxChars, 20, 1000, QQ_DEFAULTS.media.imageMemoryMaxChars),
    imageMemoryTtlMinutes: clampInt(media.imageMemoryTtlMinutes, 1, 1440, QQ_DEFAULTS.media.imageMemoryTtlMinutes),
    imageMemoryMaxTickets: clampInt(media.imageMemoryMaxTickets, 16, 2048, QQ_DEFAULTS.media.imageMemoryMaxTickets),
  };

  const context = isPlainObject(cfg.context) ? cfg.context : {};
  cfg.context = {
    wakeMessageLimit: clampInt(context.wakeMessageLimit, 1, 100, QQ_DEFAULTS.context.wakeMessageLimit),
    previousMessageLimit: clampInt(context.previousMessageLimit, 0, 20, QQ_DEFAULTS.context.previousMessageLimit),
    includePersona: normBoolDefaultTrue(context.includePersona),
    includeMemory: normBoolDefaultTrue(context.includeMemory),
  };

  const limits = isPlainObject(cfg.limits) ? cfg.limits : {};
  cfg.limits = {
    recent: clampInt(limits.recent, 1, 100, QQ_DEFAULTS.limits.recent),
    unread: clampInt(limits.unread, 1, 100, QQ_DEFAULTS.limits.unread),
    seen: clampInt(limits.seen, 1, 500, QQ_DEFAULTS.limits.seen),
  };

  const wait = isPlainObject(cfg.wait) ? cfg.wait : {};
  const maxTimeoutMs = clampInt(wait.maxTimeoutMs, 0, 300000, QQ_DEFAULTS.wait.maxTimeoutMs);
  cfg.wait = {
    defaultTimeoutMs: clampInt(wait.defaultTimeoutMs, 0, maxTimeoutMs, Math.min(QQ_DEFAULTS.wait.defaultTimeoutMs, maxTimeoutMs)),
    maxTimeoutMs,
    afterReplyMs: clampInt(wait.afterReplyMs, 0, maxTimeoutMs, Math.min(QQ_DEFAULTS.wait.afterReplyMs, maxTimeoutMs)),
  };

  const persist = isPlainObject(cfg.persist) ? cfg.persist : {};
  cfg.persist = {
    debounceMs: clampInt(persist.debounceMs, 0, 60000, QQ_DEFAULTS.persist.debounceMs),
  };

  cfg.billing = normalizeQqBillingConfig(cfg.billing);

  return cfg;
}
