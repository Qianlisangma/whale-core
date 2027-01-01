// 记忆模块全部默认参数（合并自 memory-design / retrieval-design / enhancements / 357 设计文档）。
// 所有值都可以在设置页调整；测试与运行时通过 deepMerge(MEMORY_DEFAULTS, config.memory) 取最终值。

export const MEMORY_DEFAULTS = Object.freeze({
  enabled: true,

  // ── 采集来源（逐项开关）──────────────────────────────────────────────
  sources: Object.freeze({
    qqPrivate: true,
    qqGroup: true,
    bili: true,
    qzone: true,
    manual: true,
  }),

  // ── L0 原始事件 ─────────────────────────────────────────────────────
  events: Object.freeze({
    keepDays: 180,                 // 0 = 永久
    autoRedact: true,              // 写前脱敏（密钥/手机号/证件号/链接等）
    injectionDetection: true,      // 注入式文本检测
  }),

  // ── 整理器 / 写入质量工程 ────────────────────────────────────────────
  maintain: Object.freeze({
    enabled: true,
    intervalMinutes: 1,
    scenesPerRun: 3,               // 每轮最多处理的场景数（每场景一批，避免单场景霸占）
    minEvents: 20,
    maxBatch: 100,
    maxOpsPerBatch: 20,
    model: Object.freeze({
      provider: '', model: '', temperature: 0.2, maxTokens: 2000,
    }),
    verify: Object.freeze({
      enabled: true,
      acceptThreshold: 0.60,       // Pass2 重试后仍不可用时的保底门槛（与 reviewBelowConfidence 对齐）
      model: Object.freeze({ provider: '', model: '' }),
    }),
    reviewBelowConfidence: 0.6,    // 低置信度进待确认（0 = 关）
    kinds: Object.freeze({
      fact: true, episode: true, promise: true, lexicon: true, anchor: true,
    }),
    dedupeSimilarity: 0.90,
    retryBackoffMs: Object.freeze([10000, 30000, 120000]),
    promptVersion: 'memory-extract-v6',
  }),

  // ── 夜间审计（抽样复核）──────────────────────────────────────────────
  audit: Object.freeze({
    enabled: true,
    time: '03:30',
    sampleSize: 20,
    model: Object.freeze({ provider: '', model: '' }),
    weakConfidenceDelta: 0.1,
  }),

  // ── 标准评测集 ───────────────────────────────────────────────────────
  eval: Object.freeze({
    goldenDir: 'evals/memory',
    precisionMin: 0.85,
    recallMin: 0.80,
    attributionMin: 0.95,
    falseMemoryRateMax: 0,
  }),

  // ── 生命周期 / 强度数学（只对日常库 fact/episode）─────────────────────
  lifecycle: Object.freeze({
    factHalfLifeDays: 120,
    episodeHalfLifeDays: 30,
    dormantThreshold: 0.25,
    archiveThreshold: 0.015625,
    protectImportance: 0.80,       // I ≥ 0.80 或 pinned 永不自动休眠/归档
    replayBoostInject: 0.02,       // 自动注入回血
    replayBoostUse: 0.08,          // 真正被用回血（memory_read / feedback / 确认）
    manualReadWakeUp: 0.30,        // 手动读/搜出展开的下限
    nUseSaturation: 5,
    maxDailyBoost: 0.15,           // 每日 A 增幅上限
    negativeConfidenceDelta: 0.2,  // 负反馈 confidence −0.2
    negativeActivationDelta: 0.1,  // 负反馈 A −0.1
    positiveConfirmationConfidence: 0.1,
    promiseOverdueDays: 30,
    promiseArchiveAfterDoneDays: 30,
    lexiconCandidateExpireDays: 30,
    needsConfirmAfterDays: 180,    // 可变槽位/事实超过这么多天未确认 → needs_confirm
    autoDecay: true,
  }),

  // ── 永久库规则 ───────────────────────────────────────────────────────
  permanent: Object.freeze({
    autoOwnerFacts: true,
    autoPromises: true,
    autoApprovedLexicon: true,
    autoAnchors: true,
    promiseMinImportance: 0.85,      // 自动抽取的 promise 升永久库的最低重要度（real 0~1）
    promiseMinConfidence: 0.85,      // 自动抽取的 promise 升永久库的最低置信度（real 0~1）
    ownerProfileMinConfidence: 0.6,
    thirdPartyConfidenceCap: 0.75,
    ownerSelfConfidenceFloor: 0.80,
    residentPrompt: false,         // 永久库常驻提示默认关
    residentKinds: Object.freeze([]),
  }),

  // ── 检索打分 ─────────────────────────────────────────────────────────
  scoring: Object.freeze({
    weights: Object.freeze({ rel: 0.50, imp: 0.20, act: 0.15, use: 0.15, ent: 0.10 }),
    minScore: 0.35,
    topK: 6,
    candidateLimit: 40,
    keywordColumns: Object.freeze({ title: 3, terms: 2, content: 1 }),
    vectorWeight: 0.70,
    keywordWeight: 0.30,
  }),

  // ── 每轮自动 compose（推，小）───────────────────────────────────────
  compose: Object.freeze({
    contextMessages: 4,
    contextMaxChars: 300,
    topK: 6,
    minScore: 0.35,
    factEpisodeBudgetChars: 600,
    promiseBudgetChars: 180,
    promiseMax: 5,
    pinnedFactBudgetChars: 150,
    pinnedFactMax: 3,
    lexiconBudgetChars: 120,
    lexiconMax: 3,
    totalBudgetChars: 900,
  }),

  // ── 工具检索（拉，大）───────────────────────────────────────────────
  retrieval: Object.freeze({
    summaryMaxChars: 100,
    readMaxChars: 1200,
    readMaxCallsPerTurn: 3,
    searchMaxCallsPerTurn: 4,
    totalToolOutputChars: 6000,
    includeArchivedDefault: false,
    queryContextMessages: 4,
    expandAliases: true,
    expandLexicon: true,
    intentRouting: true,
    multiHop: true,
    timelineEnabled: true,
    rerank: Object.freeze({ enabled: false, model: Object.freeze({ provider: '', model: '' }) }),
    fuzzy: Object.freeze({ enabled: true, maxEditDistance: 1 }),
    searchDefaultScope: 'all',
  }),

  // ── 可见性与共享策略 ────────────────────────────────────────────────
  sharing: Object.freeze({
    policy: 'source_default',      // source_default | all_shared | conservative
    defaults: Object.freeze({
      ownerPrivate: 'owner',
      otherPrivate: 'local',
      qqGroup: 'local',
      bili: 'platform:bili',
      qzone: 'shared',
      manual: 'shared',
    }),
    sensitiveNeverCrossScene: true, // 锁死
  }),

  // ── 向量（可选）─────────────────────────────────────────────────────
  vector: Object.freeze({
    enabled: true,
    provider: 'local',
    model: 'bge-small-zh-v1.5',
    dim: 512,
    serviceUrl: '',
    token: '',
    timeoutMs: 3000,               // 本地 CPU 批量回填（16 条长文本约 0.4s，留足余量；单条查询仍很快）
    batchSize: 16,
    tickLimit: 64,
    queryInstruction: true,
    queryInstructionPrefix: '为这个句子生成表示以用于检索相关文章：',
  }),

  // ── 长文 / 聊天记录（documents + chunks）─────────────────────────────
  docs: Object.freeze({
    enabled: true,
    transcriptAutoArchive: true,
    chunkSize: 600,
    chunkOverlap: 80,
    transcriptKeepDays: 180,
  }),

  deepSearch: Object.freeze({
    enabled: true,
    limit: 6,
    summaryMaxChars: 100,
    minScore: 0.35,
    autoHint: true,
    autoHintThreshold: 0.60,
    includeChunks: true,
  }),

  // ── 实体登记 ────────────────────────────────────────────────────────
  entities: Object.freeze({
    autoCreateUnknown: true,
    needsReview: true,
    mergeSuggestionThreshold: 0.85,
    ownerAccounts: Object.freeze({ qq: '', bili: '', qzone: '' }),
    selfEntityId: 'ent_self',
    ownerEntityId: 'ent_owner',
  }),

  // ── 主人档案槽位 ────────────────────────────────────────────────────
  ownerProfile: Object.freeze({
    autoExtract: true,
    highSensitiveAutoExtract: false,
    confirmAfterDays: 180,
    synonyms: Object.freeze({
      '猫咪': '猫', '喵': '猫', '猫猫': '猫',
      '咖啡': '咖啡', '美式咖啡': '美式',
    }),
  }),

  // ── 冲突与纠正 ──────────────────────────────────────────────────────
  conflicts: Object.freeze({
    thirdPartyConfidenceCap: 0.75,
    ownerSelfConfidenceFloor: 0.80,
    sameValueConfidenceStep: 0.02,
    maxConfidence: 0.98,
    multiSourceMinCount: 2,
    disputedInject: false,
    defaultResolution: 'keep_both',
  }),

  // ── 信号分离与反馈 ──────────────────────────────────────────────────
  feedback: Object.freeze({
    enabled: true,
    turnJudge: false,              // 回合后自动判定默认关
    readCountsAsUse: true,
    injectBoost: 0.02,
    useBoost: 0.08,
    dailyBoostCap: 0.15,
  }),

  // ── 睡眠整理 ────────────────────────────────────────────────────────
  consolidation: Object.freeze({
    enabled: true,
    time: '04:30',
    triggerNewMemories: 100,
    windowDays: 14,
    episodeClusterMin: 2,
    similarityThreshold: 0.80,
    factDedupeSimilarity: 0.90,
    maxClusters: 30,
    maxOps: 200,
    maxMinutes: 20,
    dryRunDefault: false,
    model: Object.freeze({ provider: '', model: '' }),
    protectedKinds: Object.freeze(['promise', 'anchor']),
  }),

  // ── 审阅队列 ────────────────────────────────────────────────────────
  review: Object.freeze({
    enabled: true,
    lowConfidenceBelow: 0.6,
  }),

  // ── 隐私与防注入 ────────────────────────────────────────────────────
  privacy: Object.freeze({
    readOnlyBanner: true,
    injectionDetection: true,
    highSensitiveNotShared: true,
    highSensitiveSlots: Object.freeze([
      'identity.real_name', 'identity.contact', 'identity.city', 'identity.occupation',
      'habits', 'important_people', 'important_dates', 'goals',
    ]),
    auditRetentionDays: 30,
    backupEncryption: false,
  }),

  // ── 备份 ────────────────────────────────────────────────────────────
  backup: Object.freeze({
    enabled: true,
    keep: 14,
    beforeMaintain: false,
    beforeMigration: true,
    dir: '',
  }),

  // ── 记忆缺口（7）────────────────────────────────────────────────────
  gaps: Object.freeze({
    enabled: true,
    captureOnMiss: true,
    captureMinScore: 0.35,
    dedupeHours: 24,
    noteTool: true,
    emptySlot: true,
    maxOpen: 200,
    expireDays: 90,
    dailyAutoMax: 30,
    perScenePerHour: 3,
    purposeAsk: false,
    purposeMinImportance: 0.5,
    purposeCooldownDays: 30,
    inlineHint: false,
    inlineBudgetChars: 80,
    autoResolve: true,
    importance: Object.freeze({ base: 0.3, ownerAsked: 0.3, repeated: 0.15, coreProfile: 0.15, sensitiveCap: 0.4 }),
  }),

  // ── 主动回忆与提醒（5）─────────────────────────────────────────────
  reminders: Object.freeze({
    enabled: true,
    tickSeconds: 60,
    timeZone: 'Asia/Shanghai',
    birthday: Object.freeze({ enabled: true, advanceDays: Object.freeze([1, 0]), time: '09:00' }),
    importantDates: Object.freeze({ enabled: true, advanceDays: Object.freeze([1, 0]), time: '09:00' }),
    anchorAnniversary: Object.freeze({ enabled: false, advanceDays: Object.freeze([0]), time: '09:00' }),
    promiseDue: Object.freeze({ enabled: true, advanceDays: Object.freeze([0]), time: '09:00' }),
    promiseOverdue: Object.freeze({ enabled: true, days: 30, repeatEveryDays: 7 }),
    custom: Object.freeze({ enabled: true }),
    deliverScope: 'owner_private',
    inlineMaxChars: 150,
    inlineMaxItems: 2,
    dailyDateMax: 3,
    allowPurposeGreet: false,
    catchUpNextDay: false,
    snoozeDays: Object.freeze([1, 3]),
    reunion: Object.freeze({ enabled: true, gapDays: 7, maxChars: 200, perPersonPerDay: 1 }),
    promiseHint: Object.freeze({ enabled: true, maxItems: 2, maxChars: 120, perScenePerDay: 1 }),
  }),

  // ── 工作记忆（3）────────────────────────────────────────────────────
  workingMemory: Object.freeze({
    enabled: true,
    scenes: Object.freeze({ qqPrivate: true, qqGroup: true, qzoneThread: true, bili: false }),
    eventsSinceSummary: 10,
    idleMinutes: 5,
    minSummaryIntervalMinutes: 3,
    model: Object.freeze({ provider: '', model: '', temperature: 0.2 }),
    summaryMaxChars: 160,
    topicsMax: 3,
    openThreadsMax: 5,
    recentTurns: 4,
    injectNormalMaxChars: 200,
    injectResetMaxChars: 400,
    activeHours: 48,
    archiveDays: 14,
    ttlHours: Object.freeze({ question: 24, awaiting: 48, decision: 72 }),
    manualEdit: true,
    resetPackageOnNewSession: true,
  }),

  // ── 自我行为账本（9）────────────────────────────────────────────────
  selfActions: Object.freeze({
    enabled: true,
    captureOutbound: true,
    captureDecisions: true,
    captureWeb: true,
    captureMemoryWrites: true,
    captureMemorySearch: false,
    recapEnabled: true,
    recapHours: 24,
    recapMaxItems: 4,
    recapMaxChars: 200,
    contentKeep: 'full',           // full | summary
    retentionDays: 0,              // 0 = 永久
    enrich: true,
    dedupeCheck: true,
    dedupeWindowMinutes: 5,
    searchScope: true,
    mediaCaptions: true,
    deleteWithMemory: false,       // 默认只解除关联，保留自己的行为记录
  }),
});

/** 取完整记忆配置：深合并默认值与用户覆盖（不修改入参）。 */
export function memoryConfig(config = {}) {
  const m = config && typeof config === 'object' ? config.memory : undefined;
  // 这里直接动态 import 会形成循环，所以用轻量本地深合并实现。
  return mergeDefaults(MEMORY_DEFAULTS, m && typeof m === 'object' ? m : {});
}

function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }

function clone(v) {
  if (Array.isArray(v)) return v.map(clone);
  if (isObj(v)) { const o = {}; for (const [k, x] of Object.entries(v)) o[k] = clone(x); return o; }
  return v;
}

export function mergeDefaults(base, override) {
  if (!isObj(base)) return override === undefined ? clone(base) : clone(override);
  const out = {};
  for (const [k, v] of Object.entries(base)) out[k] = clone(v);
  if (!isObj(override)) return out;
  for (const [k, v] of Object.entries(override)) {
    if (v === undefined) continue;
    if (isObj(v) && isObj(out[k])) out[k] = mergeDefaults(out[k], v);
    else out[k] = clone(v);
  }
  return out;
}
