// 鲸小汐核心（whale-core）· B站集成默认配置。
//
//
// 约定：
//   · 默认 `enabled: false`（不联网）；`dryRun: true` 时任何工具/调度都不会发出网络请求。
//   · 路径类字段相对 `<dataDir>` 解析；`stateDir` 是账号级运行态，角色级账本默认放
//     `<roleDir>/bili`（未传 roleDir 时回退到 stateDir）。
//   · `quota.*` 是每日互动次数上限；0 表示不限制。
//   · 自发看视频的节奏改由 `routine`（每日跳过骰 + 时段/每隔 N 小时 + 时段骰子额度）决定；
//     `scoring` 负责主观评分与喜好契合，`reward` 负责分档评论/推荐/动态，`billing` 负责 B 站会话花费限额。

export const BILI_CARD_MODES = Object.freeze(['off', 'text', 'miniapp']);
export const BILI_SHARE_VIA = Object.freeze(['dynamic', 'dm', 'text']);

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

/** B站集成的完整默认配置（全部可调，供未来设置页使用）。 */
export const BILI_DEFAULTS = deepFreeze({
  // ── 总开关 ────────────────────────────────────────────────────────────
  // enabled=false 时：工具返回 BILI_DISABLED，调度器 tick 直接跳过，绝不发网络请求。
  enabled: false,
  // dryRun=true 时：工具给出「将要做什么」的预览，不调用网络、不写记忆、不记额度。
  dryRun: false,
  timeZone: 'Asia/Shanghai',

  // ── 路径（相对 dataDir；绝对路径原样使用）────────────────────────────
  credentialsFile: 'state/bili/credentials.json',
  stateDir: 'state/bili',
  // 角色级账本目录；留空则：有 roleDir 时 <roleDir>/bili，否则回退 stateDir。
  roleStateDir: '',
  // 日志文件；留空 = <stateDir>/bili.log。
  logFile: '',

  // ── 账号身份（只用于展示 / 出站保护 / 默认 mid；凭据文件里的 mid 可兜底）──
  self: { mid: '', name: '' },
  owner: { mid: '', name: '主人' },

  // ── 互动与沉默逛（引擎：interact）────────────────────────────────────
  interact: {
    enabled: true,
    maxCommentAgeDays: 14,
  },

  // 历史昵称（引擎兜底识别用）
  aliases: [],

  // ── 通知（引擎 notify；qq 模式走宿主私有通知通道）────────────────────
  notify: {
    type: 'none', // none | desktop | qq | webhook | command | stdout | file
    // 评论/动态/回复/分享动态始终记入核心报备中心（DSH 侧栏「小汐报备」）；本开关只管其他自主发言（如私信回复）
    autoReport: true,
    url: '',
    template: 'text',
    cmd: '',
    args: [],
    timeoutMutes: [],
  },

  // ── 视频缓存（watch-video / debrief / subtitles 共用）────────────────
  shots: {
    dir: '', // 留空 = <whale-core>/shots
    retentionDays: 7,
    maxMB: 0,
  },

  // 角色虚影（引擎提示词用；真实人格仍来自 whale-core 人设系统）
  persona: {
    name: '',
    ownerTitle: '主人',
    selfClaim: '我',
    diaryTitle: '今日摘要',
  },

  // B 站文件日记开关（独立于 whale-core 主日记）
  diary: { enabled: true },

  // ── 偏好（选题与打分用）────────────────────────────────────────────────
  preferences: {
    like: ['AI 工具与插件', '鬼畜与怀旧向剪辑', '猫咪', 'Live2D/模型'],
    dislike: ['带货', '擦边', '标题党', '纯搬运'],
    // 额外关键词（默认权重 0.75，低于主偏好 1）
    keywords: [],
    // 每个关键词的权重 0~5；0 = 停用（不搜、不计分），仍保留在列表里
    weights: {},
    // ── 与记忆系统联动（主人档案/关系 + 她自己的成长兴趣/自述）──
    memoryEnabled: true,
    memoryWeight: 1.0,          // 记忆证据总倍率
    // 2026-12-31 调整：看视频时降低主人喜好占比，主人来源权重减半（原 1.2 / 1.2 / 0.8）
    ownerSlotWeight: 0.6,       // 主人档案槽位权重
    ownerRelationWeight: 0.6,   // 主人关系锁定偏好权重
    ownerMemoryWeight: 0.4,     // 主人自述记忆权重
    selfGrowthWeight: 1.2,      // 她自己成长层「兴趣」权重（再乘 strength）
    selfMemoryWeight: 0.6,      // 她自己自述记忆权重
    memoryHalfLifeDays: 180,    // 记忆偏好时间半衰期
    maxMemoryItems: 120,        // 每次最多扫描多少条记忆
  },

  // ── 自由作息：每日跳过概率 + 详细时段 / 每隔 N 小时 + 时段骰子（可看视频数）──
  routine: {
    enabled: true,
    // 每天不想看视频的概率；0 = 100% 会看（默认），1 = 每天都不看
    dailySkipChance: 0,
    scheduleMode: 'windows', // windows=详细时段；interval=每隔 N 小时
    windows: [
      { start: '12:00', end: '14:00' },
      { start: '20:00', end: '23:00' },
    ],
    intervalHours: 2,
    intervalStart: '08:00',
    intervalEnd: '24:00',
    // 每个时段掷一次，均匀整数 [diceMin, diceMax] → 本时段最多看几条
    diceMin: 1,
    diceMax: 3,
    // 全天可看总额（按时段骰子累计，超出部分截断）；0 = 不限
    maxVideosPerDay: 12,
    // 时段结束后多少分钟内仍允许扣本时段额度（防止看得晚了一点被判超时）
    graceMinutes: 15,
    // 每次唤醒给她多少条按喜好排过序的候选
    candidatesPerWake: 6,
  },

  // ── 视频评分系统（0~20）────────────────────────────────────────────────
  scoring: {
    enabled: true,
    // 她自己的四维评分权重（每维 0~10 分）
    weightQuality: 1.0,  // 内容质量
    weightInterest: 1.0, // 兴趣共鸣
    weightEmotion: 0.8,  // 情绪价值
    weightNovelty: 0.6,  // 新鲜感
    // 总分 = (1-亲和融合比例)×主观分 + 亲和融合比例×喜好契合分
    affinityBlend: 0.25,
    affinityBase: 10,    // 无命中时的中性分
    affinityGain: 2,     // 每 1.0 净偏好权重加多少分
    dislikePenalty: 1,   // 讨厌词命中时的扣分倍率
    // 严格大于（“超过”）这些分数才触发对应动作
    commentThreshold: 12,
    recommendThreshold: 15,
    dynamicThreshold: 18,
  },

  // ── 评分达标后的动作 ───────────────────────────────────────────────────
  reward: {
    enabled: true,
    commentEnabled: true,
    ownerEnabled: true,
    dynamicEnabled: true,
    ownerChannel: 'auto', // auto=优先 QQ 私聊，失败回落 B站私信；qq；bili_dm
  },

  // ── 各动作开关与单条限制（每日次数在 quota 里）──────────────────────────
  actions: {
    watch: { enabled: true },
    like: { enabled: true },
    coin: { enabled: false, defaultCount: 1 },
    favorite: { enabled: true, minReasonChars: 6, repeatDays: 30, allowUnfavorite: true },
    comment: { enabled: true, maxChars: 1000, allowDelete: true },
    replyComment: { enabled: true, maxChars: 500 },
    dynamicPost: { enabled: true, maxChars: 1000, allowDelete: true },
    shareVideo: { enabled: true, via: 'dynamic', minScore: 13 },
    dm: {
      // 私信默认关；打开后仍默认只发主人、必须互关
      enabled: false,
      onlyOwner: true,
      requireMutual: true,
      allowStrangers: false,
      maxChars: 300,
      strangerMaxChars: 200,
    },
    live: { enabled: false, room: '', maxChars: 30, danmakuDaily: 20 },
  },

  // ── 每日次数上限（普通计数器；0 = 不限制）────────────────────────────
  quota: {
    commentDaily: 30,
    replyDaily: 50,
    dynamicDaily: 4,
    shareDaily: 3,
    favoriteDaily: 3,
    likeDaily: 30,
    coinDaily: 5,
    dmDaily: 1,
    dmStrangerDaily: 3,
    dmStrangerTotalDaily: 30,
  },

  fish: {
    enabled: true,
    sampleSize: 40,
    maxFishTopLevel: 3,
    maxFishMids: 3,
    maxFishRatio: 0.4,
    minSample: 8,
    gatherEnabled: true,
    forceGather: true,
    gatherMaxReplies: 6,
    gatherMaxFishReplies: 2,
    gatherMaxAgeHours: 72,
    gatherCooldownHours: 12,
    likeEnabled: true,
    maxLikesPerDay: 6,
    maxLikesPerRun: 4,
    likeFishReplies: true,
    likeGapMinMs: 1500,
    likeGapMaxMs: 4000,
    likeAfterCommentMs: 12000,
    failedLikeCooldownHours: 24,
    failCooldownMinutes: 60,
    includeHotSample: true,
    namePrefixes: [],
    nameSuffixes: ['肥鱼', 'fish', '鱼'],
    nameContains: ['肥鱼'],
    extraFishMids: [],
    exemptNames: [],
    exemptMids: [],
  },

  // ── 手动分享参数（旧的定时分享/四类动态已下线）─────────────────────────
  share: {
    enabled: true,
    via: 'dynamic',
    // 同一个视频 N 天内不重复分享
    repeatDays: 7,
    // 低于该评分不分享（0~20）
    minScore: 13,
    // 动态同步到 QQ 群时使用的群列表（空=用 QQ 白名单群）
    qqGroups: [],
    qqGapMs: 4000,
  },

  // ── 四本账硬闸门（引擎 limits；普通限额，0 = 不限制）──────────────────
  limits: {
    daily: 30,
    replyDaily: 50,
    taDaily: 15,
    mineDaily: 10,
    minePerPerson: 1,
    perUpMin: 10,
    perVideoMin: 60,
    perThreadMin: 1440,
    globalMin: 2,
  },

  // ── 监听调参（开关在 automation.commentListen/dmListen/liveListen）────
  listen: {
    commentIntervalSec: 300,
    scope: 'both', // owner | all | both
    oncePerPerson: false,
    allDay: true,
    dmIntervalSec: 20,
    dmScope: 'owner', // owner | any
    liveRoom: '',
    liveScope: 'owner', // owner | mention
    liveIntervalSec: 60,
  },

  // ── 记忆对接 ──────────────────────────────────────────────────────────
  memory: {
    enabled: true,
    // 重要行为写 L0 摘要事件（watch / comment / dynamic / share …）
    events: true,
    // 写 self_actions 行动账本（失败 / 不明也会记）
    selfActions: true,
    // bili_watch 成功后写一条 L0 观看摘要事件
    summary: true,
    // bili_watch 成功后调用 memory.addManual 记一条 episode 摘要（若注入的 memory 支持）
    manualSummary: true,
    maxSummaryChars: 280,
    // '' = 交给记忆服务按 platform='bili' 的默认策略（默认 platform:bili，可配 shared）
    visibility: '',
  },

  // ── 自动化任务开关（tick 的决策项）────────────────────────────────────
  automation: {
    // 以下监听由 automation.js 在 B站总开关 + 调度器开启时常驻执行
    commentListen: true,
    dmListen: true,
    liveListen: false,
    dynamicsSync: false,
    dynamicsSyncIntervalSec: 180,
  },

  // ── 调度器（常驻定时器默认关；需要显式打开）─────────────────────────────
  scheduler: {
    // B站总开关 enabled=false 时仍然不会启动；打开 B站后自动化默认随总开关一起启用。
    enabled: true,
    tickSeconds: 60,
    startupDelayMs: 0,
  },

  // ── B站计费与每日花费限制（按 bili 会话 token 用量 × 可配置单价估算）──────
  billing: {
    enabled: true,
    currency: 'CNY',
    // 一天内花费达到/超过此金额（元）后不再允许看 B 站；可自定义
    dailyLimitYuan: 8,
    // 单价：元 / 百万 token（默认值仅为估算口径，可按实际模型账单修改）
    inputPerMillion: 2,
    cacheReadTokensPerMillion: 0.5,
    cacheWriteTokensPerMillion: 2,
    outputPerMillion: 8,
    // 账本保留天数
    retainDays: 31,
    // 达到上限时取消正在运行的 B站回合，止血后续 token
    cancelOnLimit: true,
  },

  // ── HTTP ─────────────────────────────────────────────────────────────
  http: {
    timeoutMs: 10000,
    writeTimeoutMs: 15000,
    retries: 0,
    retryDelayMs: 500,
    // 留空使用内置 Chrome UA
    userAgent: '',
  },

  // ── DSH 唤醒（自动化叫醒用；可留空）────────────────────────────────────
  dsh: {
    baseUrl: '',
    agentPreset: 'whale-core-bili',
    workspace: '',
  },
  // 顶层短写；dsh.agentPreset 优先
  agentPreset: 'whale-core-bili',
});

export default BILI_DEFAULTS;
