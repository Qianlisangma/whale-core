// 设置 schema 生成器：从统一 DEFAULTS 递归生成分组/字段清单，保证每个可调项都在设置页出现。
// 分组有序、字段带中文标签（常见键查词典，其余自动可读化）；前端按 schema 渲染，后端按 schema 校验。
import { DEFAULTS } from '../config.js';

export const SETTINGS_VERSION = 1;

const LABELS = {
  enabled: '启用', mode: '模式', model: '模型', provider: '服务商', temperature: '温度', maxTokens: '最大输出 Tokens',
  time: '时间', timeZone: '时区', timezone: '时区', intervalMinutes: '间隔（分钟）', minEvents: '最少事件数',
  maxBatch: '每批最多事件数', maxOpsPerBatch: '每批最多操作数', maxOps: '最多操作数', maxClusters: '最多聚类数',
  maxMinutes: '最长运行（分钟）', verify: '二次复核', reviewBelowConfidence: '低置信阈值', dedupeSimilarity: '去重相似度',
  kinds: '类型开关', retryBackoffMs: '失败退避（毫秒）', promptVersion: '提示词版本', sampleSize: '抽样条数',
  weakConfidenceDelta: '弱证据降置信幅度', goldenDir: '评测集目录', precisionMin: '精确率门槛', recallMin: '召回率门槛',
  attributionMin: '归属准确率门槛', falseMemoryRateMax: '错误记忆率上限', factHalfLifeDays: '事实半衰期（天）',
  episodeHalfLifeDays: '经历半衰期（天）', dormantThreshold: '休眠阈值', archiveThreshold: '归档阈值',
  protectImportance: '保护重要度', replayBoostInject: '注入回血', replayBoostUse: '使用回血', manualReadWakeUp: '手动读唤醒下限',
  nUseSaturation: '常用度饱和次数', maxDailyBoost: '每日回血上限', negativeConfidenceDelta: '负反馈降置信',
  negativeActivationDelta: '负反馈降激活', positiveConfirmationConfidence: '主人确认加置信', promiseOverdueDays: '约定逾期天数',
  promiseArchiveAfterDoneDays: '完成后归档天数', lexiconCandidateExpireDays: '黑话候选过期天数', needsConfirmAfterDays: '待确认提醒天数',
  autoDecay: '自动衰减', autoOwnerFacts: '自动收主人档案', autoPromises: '自动收约定', autoApprovedLexicon: '自动收已批黑话',
  autoAnchors: '自动收里程碑', promiseMinImportance: '约定自动永驻重要度门槛', promiseMinConfidence: '约定自动永驻置信门槛',
  ownerProfileMinConfidence: '主人档案置信门槛', thirdPartyConfidenceCap: '第三方置信上限',
  ownerSelfConfidenceFloor: '主人自述置信下限', residentPrompt: '永久库常驻提示', residentKinds: '常驻类型', weights: '权重',
  rel: '相关度', imp: '重要度', act: '激活值', use: '常用度', ent: '实体', minScore: '最低分', topK: '返回条数',
  candidateLimit: '候选数量', keywordColumns: '关键词列权重', title: '标题', terms: '分词', content: '内容',
  vectorWeight: '语义权重', keywordWeight: '关键词权重', contextMessages: '上下文条数', contextMaxChars: '上下文截断字数',
  factEpisodeBudgetChars: '事实/经历预算（字）', promiseBudgetChars: '约定预算（字）', promiseMax: '约定最多条数',
  pinnedFactBudgetChars: '置顶事实预算（字）', pinnedFactMax: '置顶事实最多条数', lexiconBudgetChars: '黑话预算（字）',
  lexiconMax: '黑话最多条数', totalBudgetChars: '总预算（字）', summaryMaxChars: '摘要长度', readMaxChars: '单次读取上限（字）',
  readMaxCallsPerTurn: '每轮读取次数', searchMaxCallsPerTurn: '每轮检索次数', totalToolOutputChars: '工具输出总上限（字）',
  includeArchivedDefault: '默认包含归档', queryContextMessages: '查询上下文条数', expandAliases: '别名扩展', expandLexicon: '黑话扩展',
  intentRouting: '意图路由', multiHop: '多跳检索', timelineEnabled: '时间线', rerank: '重排', fuzzy: '模糊匹配',
  searchDefaultScope: '默认检索范围', policy: '共享策略', defaults: '各来源默认可见性', ownerPrivate: '主人私聊', otherPrivate: '他人私聊',
  qqGroup: 'QQ 群', bili: 'B站', qzone: 'QQ 空间', manual: '手动添加', sensitiveNeverCrossScene: '敏感永不跨场景',
  dim: '维度', serviceUrl: '服务地址', token: '令牌', timeoutMs: '超时（毫秒）', batchSize: '批量大小', tickLimit: '每轮上限',
  queryInstruction: '检索指令前缀开关', queryInstructionPrefix: '检索指令前缀', transcriptAutoArchive: '聊天记录自动归档',
  chunkSize: '分块大小', chunkOverlap: '分块重叠', transcriptKeepDays: '聊天记录保留天数', limit: '返回条数',
  autoHint: '自动摘要提示', autoHintThreshold: '自动提示阈值', includeChunks: '包含分块', autoCreateUnknown: '自动建未知人物',
  needsReview: '标记待审', mergeSuggestionThreshold: '合并建议阈值', ownerAccounts: '主人账号', qq: 'QQ号', selfEntityId: '自我实体 id',
  ownerEntityId: '主人实体 id', autoExtract: '自动提取', highSensitiveAutoExtract: '高敏感自动提取', confirmAfterDays: '确认提醒天数',
  synonyms: '同义词映射', sameValueConfidenceStep: '同值置信步进', maxConfidence: '最高置信', multiSourceMinCount: '多来源最少人数',
  disputedInject: '存疑自动注入', defaultResolution: '默认裁决', turnJudge: '回合后自动判定', readCountsAsUse: '读取算使用',
  injectBoost: '注入回血', useBoost: '使用回血', dailyBoostCap: '每日回血上限', triggerNewMemories: '新记忆触发条数',
  windowDays: '窗口天数（天）', episodeClusterMin: '聚类最少条数', similarityThreshold: '相似度阈值', factDedupeSimilarity: '事实去重相似度',
  dryRunDefault: '默认干跑', protectedKinds: '受保护类型', lowConfidenceBelow: '低置信阈值', readOnlyBanner: '只读标记',
  injectionDetection: '注入检测', highSensitiveNotShared: '高敏感不共享', highSensitiveSlots: '高敏感槽位', auditRetentionDays: '审计保留天数',
  backupEncryption: '备份加密', keep: '保留份数', beforeMaintain: '整理前备份', beforeMigration: '迁移前备份', dir: '目录',
  captureOnMiss: '落空自动记录', noteTool: '模型上报工具', emptySlot: '空槽位记录', expireDays: '过期天数',
  dailyAutoMax: '每日自动上限', perScenePerHour: '每场景每小时上限', purposeAsk: '目的机制借机问', purposeMinImportance: '主动问最低重要度',
  purposeCooldownDays: '主动问冷却天数', inlineHint: '内联提示', inlineBudgetChars: '内联预算（字）', autoResolve: '自动解决',
  importance: '重要度', base: '基础', ownerAsked: '主人问加分', repeated: '重复加分', coreProfile: '核心档案加分', sensitiveCap: '敏感上限',
  tickSeconds: '轮询间隔（秒）', birthday: '生日提醒', importantDates: '重要纪念日', anchorAnniversary: '里程碑周年',
  promiseDue: '约定到期提醒', promiseOverdue: '约定逾期提醒', advanceDays: '提前天数', deliverScope: '投递范围',
  inlineMaxChars: '内联预算（字）', inlineMaxItems: '内联最多条数', dailyDateMax: '每日日期类上限', allowPurposeGreet: '允许目的机制主动问候',
  catchUpNextDay: '隔天补提醒', snoozeDays: '稍后提醒天数', reunion: '故人简报', gapDays: '间隔天数', maxChars: '最大字数',
  perPersonPerDay: '每人每天次数', promiseHint: '约定提示', maxItems: '最多条数', perScenePerDay: '每场景每天次数',
  scenes: '适用场景', eventsSinceSummary: '多少条事件后摘要', idleMinutes: '空闲摘要分钟', minSummaryIntervalMinutes: '最短摘要间隔（分钟）',
  topicsMax: '话题数', openThreadsMax: '未接话头数', recentTurns: '最近对话条数', injectNormalMaxChars: '常规注入字数',
  injectResetMaxChars: '接续包字数', activeHours: '活跃小时数', archiveDays: '归档天数', ttlHours: '过期小时数', manualEdit: '允许手动编辑',
  resetPackageOnNewSession: '新会话给接续包', captureOutbound: '捕获对外动作', captureDecisions: '捕获决策', captureWeb: '捕获联网动作',
  captureMemoryWrites: '捕获记忆写操作', captureMemorySearch: '捕获记忆检索', recapEnabled: '自动小回顾', recapHours: '回顾小时数',
  recapMaxItems: '回顾最多条数', recapMaxChars: '回顾字数上限', contentKeep: '内容保留方式', retentionDays: '保留天数',
  enrich: '意图/反思补全', dedupeCheck: '发送前查重', dedupeWindowMinutes: '查重时间窗（分钟）', searchScope: '检索范围',
  mediaCaptions: '媒体描述入索引', deleteWithMemory: '删记忆时删行动', dataDir: '数据目录（默认 ~/.dsh/whale-core）', roleId: '角色 ID', logLevel: '日志级别',
  host: '监听地址', port: '端口', maxRetries: '最大重试次数', retries: '重试次数', jitterMinutes: '抖动（分钟）',
  skipIdle: '空闲跳过', activeHours_: '活跃时段', ownerOnly: '仅通知主人', cooldownMinutes: '冷却（分钟）', dailyMax: '每日上限',
  backoffMinutes: '退避（分钟）', maxAttempts: '最大尝试次数', unavailableRetryMinutes: '通道不可用重试（分钟）', maxLength: '最大长度',
  titleSummaryMax: '标题摘要长度', contentSummaryMax: '内容摘要长度', evidenceSummaryMax: '证据摘要长度', sources: '适用来源',
  submit: '提交工具', list: '列表工具', monitor: '系统监控', keepClosed: '保留已关闭', autoPurgeDays: '自动清理天数',
  maskSecrets: '屏蔽密钥', maskPhones: '屏蔽手机号', maskLongDigits: '屏蔽长数字', maskPaths: '屏蔽路径', maskMemory: '记忆前脱敏',
  maskNotification: '通知前脱敏', placeholder: '脱敏占位符', statusUpdate: '状态变化再写短记忆', deleteCascade: '删除意见连带记忆',
  visibility: '可见性', statusImportance: '状态记忆重要度', titlePrefix: '标题前缀', statusTitlePrefix: '状态标题前缀',
  titleMax: '标题最大长度', contentMax: '内容最大长度', summaryMax: '摘要最大长度', sessionKey: '反思会话 key',
  sessionReset: '反思会话重置', allowedTools: '允许的工具', failureBackoffMinutes: '失败退避（分钟）', promptMaxChars: '提示词总字数',
  sections: '唤醒包各段上限', maxTurns: '最多轮数', roleName: '角色名', dryRun: '干跑（不真实发送）', botUin: '机器人 QQ',
  ownerUin: '主人 QQ', pollIntervalMs: '轮询间隔（毫秒）', stateFile: '状态文件', logFile: '日志文件',
  onebotConfigPath: 'OneBot 配置文件', url: '地址', actionTimeoutMs: '调用超时（毫秒）', pageNum: '页码', count: '拉取数量',
  order: '取第几条', authors: '作者名单', maxPostAgeSec: '最大时效（秒）', commentOnStart: '启动即评论旧说说',
  maxTotal: '累计上限', maxPerDay: '每日上限', minIntervalMs: '最小间隔（毫秒）', maxSeenEntries: '去重记录上限',
  watchPosts: '关注自己说说数', maxAgeHours: '最大时效（小时）', maxCommentsPerPost: '每帖评论数', replyToReplies: '回复楼中楼',
  watchRepliesToMyComments: '关注对我评论的回复', foreignWatchHours: '关注他人说说时长（小时）', maxWatchedForeignPosts: '关注帖子上限',
  replyOnStart: '启动即回复旧评论', maxCommentAgeSec: '评论最大时效（秒）', fullScanEveryMs: '全量扫描间隔（毫秒）',
  recordSkipped: '记录跳过决策', agentPreset: '空间会话预设', agentWorkspace: '空间会话工作区',
  baseUrl: 'DSH 地址', timeZone_: '时区', daily: '每日重置',
  wsUrl: 'WebSocket 地址', httpUrl: 'HTTP 地址', accessToken: '访问令牌（通用兜底）', wsAccessToken: 'WebSocket 访问令牌', httpAccessToken: 'HTTP 访问令牌', actionTimeoutMs: '动作超时（毫秒）',
  getMessageImages: '查看图片 / 表情包', media: '图片 / 音视频 / 文件读取', maxCount: '单条最多查看张数',
  getMessageMedia: '查看 / 转写语音、视频、文件、QQ小表情', recordImageMemory: '把图片画面写入视觉记忆',
  syncStickers: '同步 QQ 收藏表情', getStickerImage: '查看表情图片', collectSticker: '收藏对方表情到 QQ',
  stickerNote: '写表情本地备注 / 情绪 / 内容', deleteSticker: '删除表情包（仅主人要求）', sticker: '表情包收藏与同步', syncTtlMs: '表情同步缓存（毫秒）',
  syncThrottleMs: '表情强制同步最短间隔（毫秒）', collect: '表情收藏限制', maxPerMinute: '每分钟最多收藏',
  maxPerHour: '每小时最多收藏', maxRemarkChars: 'QQ 表情备注最大字数',
  maxAudioBytes: '音频最大字节', maxVideoBytes: '视频最大字节', maxFilePreviewBytes: '文件预览最大字节',
  maxFilePreviewChars: '文件预览最大字数', maxVideoFrames: '视频最多抽帧数', maxVideoSeconds: '视频最大处理时长（秒）', downloadTimeoutMs: '媒体下载超时（毫秒）',
  asrTimeoutMs: '本地转写超时（毫秒）', ffmpegTimeoutMs: 'ffmpeg 处理超时（毫秒）', ffmpegPath: 'ffmpeg 路径',
  ffprobePath: 'ffprobe 路径', asrPython: '本地转写 Python 路径', asrModelDir: 'FunASR 模型目录',
  asrScript: '本地转写脚本路径', allowedLocalRoots: '允许读取的本机媒体根目录', transcribeVoice: '语音本地转写',
  transcribeVideo: '视频音轨转写', videoFrames: '视频抽帧', gifFrames: 'GIF 动图多帧抽取', maxGifFrames: 'GIF 最多抽取帧数', imageMemoryEnabled: '图片视觉记忆',
  imageMemoryMaxChars: '视觉描述最大字数', imageMemoryTtlMinutes: '视觉记忆凭证有效期（分钟）', imageMemoryMaxTickets: '视觉记忆凭证上限',
  botName: '机器人昵称', allow: '白名单', deny: '黑名单', allowAllWhenEmpty: '空名单时放行全部（不推荐）',
  includePrivate: '启用私聊', includeGroups: '启用群聊', ownerPrivateAlwaysWake: '主人私聊总是唤醒',
  batchWindowMs: '合并唤醒窗口（毫秒）', atMention: '@ 我时唤醒', nameMention: '叫名字时唤醒', names: '唤醒名字',
  keywords: '唤醒关键词', ownerAlways: '主人发言总是唤醒', anyMessage: '任意消息都唤醒', probability: '随机唤醒概率',
  wakeMessageLimit: '唤醒包最多消息数', previousMessageLimit: '附带前情消息条数（0=关闭）', includePersona: '注入人格卡', includeMemory: '注入记忆',
  maxBurst: '一次最多发送条数', sendDelayMs: '多条发送间隔（毫秒）', recent: '保留最近消息数', unread: '未读池上限',
  seen: '去重记录上限', defaultTimeoutMs: '默认等待时长（毫秒）', maxTimeoutMs: '最长等待时长（毫秒）', afterReplyMs: '回复后跟话等待（毫秒，0=关闭）',
  closeRejectPendingQuestion: '对方提问时拒绝收尾', debounceMs: '落盘防抖（毫秒）',
  quietHours: '静默时段', start: '开始时间', end: '结束时间',
  minSilenceMinutes: '刚聊过不打扰（分钟）', basePerDay: '每日基准频率（次/天）',
  pauseHours: '未回暂停时长（小时）', maxMessages: '单次最多发送条数',
  extraPrivate: '额外联系账号（QQ号数组）', includeOwner: '包含主人账号', includeAllowedPrivate: '包含全部私聊白名单账号',
  overrides: '按账号单独覆盖（JSON）', dailyMessageMax: '每日消息条数上限', globalDailyMax: '全局每日联系轮次上限（0=不限）',
  globalMaxAttemptsPerDay: '全局每日唤醒尝试上限（0=不限）', attemptTimeoutMinutes: '等待发送回执超时（分钟）',
  noSendRetryMinutes: '同一由头未发送后重试冷却（分钟）', unansweredPauseAfter: '连续未回暂停阈值（轮）',
  credentialsFile: '凭据文件', stateDir: '状态目录', roleStateDir: '角色状态目录', logFile: '日志文件',
  self: '自己的账号', owner: '主人账号', mid: 'UID', like: '喜欢的', dislike: '不喜欢的', weights: '偏好权重',
  night: '生物钟', windows: '作息窗口', skipChance: '跳过概率', maxVideos: '每次最多看几个视频', minGapMin: '最短间隔（分钟）',
  maxWakesPerDay: '每日最多醒来次数', qualityDays: '质量统计天数', actions: '动作开关', watch: '看视频', likeAction: '点赞',
  coin: '投币', favorite: '收藏', comment: '评论', replyComment: '回复评论', dynamicPost: '发动态', shareVideo: '分享视频',
  dm: '私信', live: '直播间', quota: '每日上限', commentDaily: '每日评论上限', replyDaily: '每日回复上限',
  dynamicDaily: '每日动态上限', shareDaily: '每日分享上限', favoriteDaily: '每日收藏上限', likeDaily: '每日点赞上限',
  coinDaily: '每日投币上限', dmDaily: '每日私信上限', dmStrangerDaily: '每日陌生人私信上限', dmStrangerTotalDaily: '陌生人私信总上限',
  fish: '鱼群规则', sampleSize: '样本数', maxFishTopLevel: '一级评论鱼上限', maxFishMids: '鱼群 UID 上限',
  maxFishRatio: '鱼比例上限', minSample: '最少样本', gatherEnabled: '聚拢开关', forceGather: '强制聚拢',
  likeEnabled: '点赞开关', maxLikesPerDay: '每日最多点赞', maxLikesPerRun: '每次最多点赞', likeAfterCommentMs: '评论后点赞延迟（毫秒）',
  namePrefixes: '鱼名前缀', nameSuffixes: '鱼名后缀', nameContains: '鱼名包含', extraFishMids: '额外鱼群 UID', exemptNames: '豁免昵称', exemptMids: '豁免 UID',
  share: '分享调度', times: '时间点', catchUpMinutes: '补发窗口（分钟）', repeatDays: '重复天数',
  minScore: '最低分', cardMode: '分享卡模式', silenceAfterDays: '静默天数', silentStopDays: '静默停止天数',
  events: '记录事件', selfActions: '记录行动', summary: '记忆摘要', manualSummary: '手动摘要', maxSummaryChars: '摘要最大字数',
  automation: '自动化', shareSlots: '分享时段', browse: '刷视频', dynamics: '动态监听', commentListen: '评论监听',
  dmListen: '私信监听', liveListen: '直播监听', dynamicsSync: '动态同步', tickSeconds: '调度间隔（秒）',
  startupDelayMs: '启动延迟（毫秒）', timeoutMs: '超时（毫秒）', writeTimeoutMs: '写操作超时（毫秒）', retries: '重试次数',
  retryDelayMs: '重试间隔（毫秒）', userAgent: 'User-Agent', workspace: '工作区', includePrivate_: '启用私聊',
  private: '私聊白名单', groups: '群白名单', users: '用户黑名单',
  apiKey: 'API 密钥', language: '语言', region: '地区', maxCharsFetch: '抓取正文最大字数',
  prefer: '优先提供方', fetch: '网页抓取', blockPrivateIps: '拦截内网地址（SSRF 防护）', maxRedirects: '最多重定向次数',
  allowSchemes: '允许的协议', maxBytes: '最大响应字节', providers: '各提供方覆盖', endpoint: '接口地址',
  method: 'HTTP 方法', headers: '请求头', resultPaths: '结果字段映射', providerEnabled: '启用提供方',
  // ── B站完整引擎新增字段 ──
  interact: '互动总开关', aliases: '历史昵称', notify: '通知配置', shots: '视频缓存', maxCommentAgeDays: '可回复评论最大天数',
  template: '报文模板', cmd: '命令', timeoutMutes: '超时静默码', retentionDays: '文件保留天数', maxMB: '缓存最大 MB',
  autoReport: '其他自主发言报备（评论/动态走侧栏）',
  ownerTitle: '主人称呼', selfClaim: '自称', diaryTitle: 'B站日记标题', daily_: '普通评论每日上限',
  taDaily: '主动搭话每日上限', mineDaily: '动态回复每类每日上限', minePerPerson: '同人动态回复每日上限',
  perUpMin: '同 UP 冷却（分钟）', perVideoMin: '同视频冷却（分钟）', perThreadMin: '同楼评论冷却（分钟）', globalMin: '全局发言间隔（分钟）',
  gapMin: '动态间隔（分钟）', slot: '每天发布小时', minLen: '最少字数', maxLen: '最多字数', prefix: '固定开头',
  dynamicSyncIntervalSec: '动态同步间隔（秒）', gatherMaxReplies: '聚拢候选最多回复数', gatherMaxFishReplies: '鱼楼最多鱼回复数',
  gatherMaxAgeHours: '聚拢最大楼龄（小时）', gatherCooldownHours: '同楼聚拢冷却（小时）', likeFishReplies: '给鱼回复也点赞',
  likeGapMinMs: '点赞最小间隔（毫秒）', likeGapMaxMs: '点赞最大间隔（毫秒）', failedLikeCooldownHours: '点赞失败冷却（小时）',
  failCooldownMinutes: '风控熔断（分钟）', includeHotSample: '同时采样热评', decayPerDay: '沉默每日衰减上限',
  qqEnabled: '分享投递到 QQ', qqGroups: 'QQ 群号（空=用白名单）', qqGapMs: '群发送间隔（毫秒）', qqCard: '发送视频卡片',
  via: '分享通道', commentIntervalSec: '评论监听间隔（秒）', scope: '评论监听范围', oncePerPerson: '同人30天只回一次',
  allDay: '全天监听', dmIntervalSec: '私信监听间隔（秒）', dmScope: '私信监听范围', liveRoom: '直播间房间号',
  liveScope: '直播只回谁', liveIntervalSec: '直播监听间隔（秒）', best: '最高分动态（best）', game: '游戏二创（game）',
  anime: '动漫（anime）', gaming: '游戏区（gaming）', url_: '地址', qqNotify: 'QQ 通知',
  name: '名称', args: '参数', dd: '每日',
  dailySkipChance: '每日跳过概率（0=必看，1=必不看）', scheduleMode: '作息模式', windows: '详细时段（JSON）',
  intervalHours: '每隔几小时', intervalStart: '循环开始时间', intervalEnd: '循环结束时间', diceMin: '骰子下限（条）', diceMax: '骰子上限（条）',
  maxVideosPerDay: '全天最多看几条（0=不限）', graceMinutes: '时段宽限（分钟）', candidatesPerWake: '每次候选数',
  weightQuality: '内容质量权重', weightInterest: '兴趣共鸣权重', weightEmotion: '情绪价值权重', weightNovelty: '新鲜感权重',
  affinityBlend: '喜好契合占比（0~1）', affinityBase: '无命中中性分', affinityGain: '每点喜好净权重加分', dislikePenalty: '讨厌词扣分倍率',
  commentThreshold: '评论阈值（>此分）', recommendThreshold: '推荐主人阈值（>此分）', dynamicThreshold: '发动态阈值（>此分）',
  commentEnabled: '达线自动评论', ownerEnabled: '达线推荐主人', dynamicEnabled: '达线自动发动态', ownerChannel: '推荐主人通道',
  memoryEnabled: '联动记忆系统', memoryWeight: '记忆偏好总倍率', ownerSlotWeight: '主人档案槽位权重', ownerRelationWeight: '主人关系偏好权重',
  ownerMemoryWeight: '主人自述记忆权重', selfGrowthWeight: '她自己成长兴趣权重', selfMemoryWeight: '她自述记忆权重',
  memoryHalfLifeDays: '记忆偏好半衰期（天）', maxMemoryItems: '最多扫描记忆条数',
  dailyLimitYuan: '每日花费上限（元）', inputPerMillion: '输入（未缓存）元/百万token', cacheReadTokensPerMillion: '缓存读取元/百万token',
  cacheWriteTokensPerMillion: '缓存写入元/百万token', outputPerMillion: '输出元/百万token', retainDays: '计费账本保留天数', cancelOnLimit: '达上限取消当前回合',
  currency: '计费货币', usdToCny: '美元兑人民币汇率', modelsUrl: '模型单价接口地址', refreshHours: '单价刷新间隔（小时）',
};

const SECTION_TITLES = {
  // memory
  general: '总开关', sources: '采集来源', events: '原始事件（L0）', maintain: '整理器', audit: '夜间审计', eval: '标准评测集',
  lifecycle: '生命周期与强度', permanent: '永久库', scoring: '检索打分', compose: '自动注入（每轮推送）', retrieval: '工具检索（按需拉取）',
  sharing: '可见性策略', vector: '向量检索（可选）', docs: '长内容存储', deepSearch: '深度检索', entities: '实体登记',
  ownerProfile: '主人档案槽位', conflicts: '冲突与纠正', feedback: '反馈信号（注入≠有用）', consolidation: '睡眠整理', review: '审阅队列',
  privacy: '隐私与防注入', backup: '备份', gaps: '记忆缺口', reminders: '主动回忆与提醒', workingMemory: '工作记忆',
  selfActions: '自我行为账本',
  // persona
  growth: '成长层（她自己）', relationship: '关系层（只对人）',
  // diary
  diaryBasic: '基本设置', diaryGen: '生成与续写', diaryCatchUp: '补写与覆盖',
  // opinions
  tiers: '三档开关', limits: '长度与去重', dailySubmitLimits: '每日新提交上限', retention: '清理与保留', redaction: '脱敏',
  notify: '第 3 档通知', tools: '工具开关', monitor: '系统监控', reflect: '定时反思唤醒',
  // qzone
  snowluma: 'SnowLuma 连接', feeds: '新说说评论', replies: '评论 / 楼中楼回复', reply: '回复长度', persona: '人格与记忆注入',
  agentPreset: '空间会话预设', dsh: 'DSH 连接', agentWorkspace: '空间会话工作区',
  // 目的机制（统一主动联系）
  targets: '联系对象与单独覆盖', impulse: '随机冲动来源',
  // QQ 聊天
  allow: '白名单', deny: '黑名单', reply: '发送限制', wake: '唤醒条件', tools: '工具开关', context: '上下文注入',
  limits: '去重与保留上限', wait: '等待消息', persist: '落盘', media: '图片 / 音视频 / 文件读取', sticker: '表情包收藏与同步',
  billing: '计费与限额',
  // B站
  self: '自己的账号', owner: '主人账号', preferences: '偏好', night: '生物钟', actions: '动作开关', quota: '每日上限',
  fish: '鱼群规则', share: '分享调度', automation: '自动化', scheduler: '调度器', http: 'HTTP 客户端',
  // 语音（小汐语音管家 + 本地 TTS）
  tts: 'TTS 合成', local: '本地语音包进程', cloud: '云端 TTS（预留）', send: '发送与频率', packs: '语音包管理', diagnostics: '诊断',
  // 其它
  basic: '通用', timeZone: '时区',
};

const GROUP_TITLES = {
  base: '基础', memory: '记忆', persona: '人设成长与关系', diary: '日记', opinionBox: '意见箱', qzone: 'QQ 空间',
  snowluma: 'SnowLuma', billing: '模型计费', qq: 'QQ 聊天', purpose: '目的机制', bili: 'B站',
  webSearch: '联网搜索',
  stickers: '表情包', slang: '黑话学习', voice: '语音',
};

const MEMORY_SECTION_ORDER = [
  'general', 'sources', 'events', 'maintain', 'audit', 'lifecycle', 'permanent', 'scoring', 'compose', 'retrieval',
  'sharing', 'vector', 'docs', 'deepSearch', 'entities', 'ownerProfile', 'conflicts', 'feedback', 'consolidation',
  'review', 'privacy', 'backup', 'gaps', 'reminders', 'workingMemory', 'selfActions', 'eval',
];

const GROUP_DESCRIPTIONS = {
  memory: '双库记忆：日常库会淡忘、永久库只增不淡；每轮自动只推日常库，永久库/长文/聊天记录按需检索。',
  persona: '人设系统：通用里可设「主人称呼」「角色称呼」，分别替换三份文档里的 {{owner.name}} / {{bot.name}}；核心人格卡、私聊规则、群聊规则可在左侧「人格与规则」中分别编辑，并按场景自动注入；成长层记录她自己长出来的口癖/兴趣/认知；关系层只对具体的人，不串台。',
  diary: '每天按设定时间写第一人称日记到 <目录>/YYYY-MM-DD.txt；只读记忆与人格，不写回记忆库。',
  opinionBox: '三档意见箱：只有第 3 档严重故障才允许私聊提醒主人；支持定时反思唤醒，提交的意见会写进短期记忆。',
  qzone: 'QQ 空间回复评论（检测→唤醒→工具→配额→记忆）；默认关闭，配置好之后在设置里打开。',
  snowluma: '启动 DSH 时自启动本机 SnowLuma（QQ / QQ 空间的本地 OneBot 网关）。已运行则不重复启动；关闭只影响下次自启，不会结束正在运行的 SnowLuma。',
  billing: 'QQ 与 B 站共用的模型单价：默认从 OpenCode Go 公开模型接口读取美元标价与高峰倍率，按汇率折算成人民币估算；关闭后回退到 QQ/B 站各自的手填单价。',
  qq: 'QQ 私聊/群聊：入站筛选→计费限额闸门→唤醒 DSH 会话→工具发言→发送闸门；按总账/账号/群分账，限额留空=不限制，达到即停聊；普通文本不会发到 QQ，必须调用工具；默认关闭。',
  purpose: '统一主动联系：一个调度器、按 QQ 号分桶，兼顾有具体由头的联系（提醒/约定、没答上来的旧问题、没聊完的话头）和随机“忽然想起你”的冲动。可联系主人及其他白名单私聊账号；每目标/全局预算、安静时段、未回暂停、单账号覆盖都可单独调，默认关闭+演练。',
  bili: 'B站：账号/工具/互动，以及自由作息（每日跳过骰 + 时段骰子额度）、喜好评分（设置+记忆联动）、分档评论/推荐/发动态、每日花费限制。',
  webSearch: '联网搜索与网页正文抓取（通过模型工具按需调用）；仅 http(s)，默认拦截内网/回环/元数据地址；不会空闲联网。',
  stickers: '表情包目录：读取/检索/语义标签/使用计数（不联网、不自动发图；QQ 表情发送工具后续接入）。',
  slang: '黑话学习：以新记忆 lexicon 为真相；群消息显式定义→候选→主人批准→永久库；默认不自动联网研究。',
  voice: '语音模块：本阶段聚焦本地语音（voxd + GPT-SoVITS）；语音包根目录 / 默认音色 / 发送开关都在这里。左侧「小汐语音管家」可选择默认音色、启停本地语音包与试听。',
};

const OPTION_LABELS = {
  source_default: '按来源默认',
  all_shared: '全部共享（敏感除外）',
  conservative: '保守',
  suggest: '先建议，主人确认才生效',
  auto: '自动生效',
  full: '保留全文',
  summary: '只保留摘要',
  skip: '已存在就跳过',
  overwrite: '已存在则覆盖',
  append: '已存在则追加',
  local: '内置本地',
  cloud: '云端',
  debug: 'debug',
  info: 'info',
  warn: 'warn',
  error: 'error',
  owner: '仅主人', any: '全部真人', all: '全部', both: '主人 + 其他人', mention: '只回 @ 我',
  dynamic: '发动态', dm: '私信', text: '纯文本', stdout: '仅打印', file: '写文件', webhook: 'Webhook',
  command: '自定义命令', qq: 'QQ 私聊', desktop: '桌面通知', none: '不通知',
  windows: '详细时段（xx点到xx点）', interval: '每隔 N 小时', bili_dm: 'B站私信',
};

function isPlainObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }

export function flattenLeaves(value, path = []) {
  if (Array.isArray(value) || value === null || typeof value !== 'object') return [{ path, value }];
  const entries = Object.entries(value);
  if (!entries.length) return [{ path, value }];
  const out = [];
  for (const [k, v] of entries) out.push(...flattenLeaves(v, [...path, k]));
  return out;
}

export function getByPath(obj, path) {
  let cur = obj;
  for (const seg of path) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[seg];
  }
  return cur;
}

export function setByPath(obj, path, value) {
  let cur = obj;
  for (let i = 0; i < path.length - 1; i++) {
    const seg = path[i];
    if (!isPlainObject(cur[seg] && typeof cur[seg] === 'object' && !Array.isArray(cur[seg]) ? cur[seg] : null)) {
      // 保留数字键对象或普通对象；数组不用于设置路径
      if (!cur[seg] || typeof cur[seg] !== 'object' || Array.isArray(cur[seg])) cur[seg] = {};
    }
    cur = cur[seg];
  }
  cur[path[path.length - 1]] = value;
  return obj;
}

function humanize(key) {
  return String(key)
    .replace(/_/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function labelFor(path) {
  const full = path.join('.');
  const last = String(path[path.length - 1]);
  const parent = String(path[path.length - 2] || '');
  const VOICE_LABELS = {
    'voice.enabled': '启用语音模块（AI 合成与发送）',
    'voice.dryRun': '语音演练模式（不联网、不发送）',
    'voice.packsDir': '语音包根目录（支持绝对路径）',
    'voice.activePack': '活动语音包 ID',
    'voice.tts.enabled': '允许 TTS 合成',
    'voice.tts.provider': 'TTS 通道',
    'voice.tts.endpoint': 'TTS 地址覆盖（留空用下方 host/port）',
    'voice.tts.apiKey': '语音鉴权密钥（可选）',
    'voice.tts.model': '云端模型名（本地不用）',
    'voice.tts.voice': '默认音色（可在语音管家中选择）',
    'voice.tts.timeoutMs': '合成超时（毫秒）',
    'voice.tts.format': '合成输出格式',
    'voice.tts.sampleRate': '采样率',
    'voice.tts.speed': '语速（0.5–2.0）',
    'voice.tts.volume': '发送音量（0–4）',
    'voice.tts.maxChars': '单次最长字数',
    'voice.tts.saveToOutbox': '另存合成音频到 outbox',
    'voice.tts.outboxDir': 'outbox 目录',
    'voice.local.host': '本地 voxd 主机',
    'voice.local.port': '本地 voxd 端口',
    'voice.local.autostart': '插件启动时自动拉起本地语音包',
    'voice.local.exePath': '本地引擎可执行文件（预留）',
    'voice.send.enabled': '允许向平台发送语音',
    'voice.send.maxPerMinute': '每分钟发送上限',
    'voice.send.maxPerHour': '每小时发送上限',
    'voice.packs.importEnabled': '允许导入语音包',
    'voice.packs.keepOld': '覆盖导入时保留旧包',
    'voice.diagnostics.enabled': '启用语音诊断',
  };
  if (VOICE_LABELS[full]) return VOICE_LABELS[full];
  const STICKER_SETTING_LABELS = {
    'qq.sticker.policy': '表情发送策略（off / optional / encourage / required）',
    'qq.sticker.remindAfterMisses': '连续多少轮未发后强提醒',
    'qq.sticker.autoFollowMode': '自动补图模式（off / shadow / on）',
    'stickers.match.strongSemantic': '强匹配语义分校准阈值',
    'stickers.match.strongContent': '强匹配哈希内容分阈值（仅无语义向量时）',
    'stickers.match.semFloor': 'bge 余弦→语义分下限',
    'stickers.match.semCeil': 'bge 余弦→语义分上限',
    'stickers.match.directStopwords': '字面直配停用词（不参与直配）',
    'stickers.match.weights.semantic': '融合权重·语义（bge）',
    'stickers.match.weights.emotion': '融合权重·情绪',
    'stickers.match.weights.hash': '融合权重·哈希内容',
    'stickers.match.weights.keyword': '融合权重·关键词',
    'stickers.semantic.enabled': '启用 bge 表情语义向量索引',
    'stickers.semantic.indexPath': '表情语义索引缓存文件',
    'stickers.semantic.tickSeconds': '语义索引增量刷新间隔（秒）',
    'stickers.semantic.batchSize': '语义索引批量嵌入条数',
  };
  if (STICKER_SETTING_LABELS[full]) return STICKER_SETTING_LABELS[full];
  if (/^\d+$/.test(last)) {
    if (parent === 'tiers') return `第 ${last} 档开关`;
    if (parent === 'dailySubmitLimits') return `第 ${last} 档每日上限`;
    if (parent === 'importance') return `第 ${last} 档重要度`;
    return `第 ${last} 项`;
  }
  if (full === 'memory.enabled') return '启用记忆模块';
  if (full === 'persona.ownerName') return '主人称呼（{{owner.name}}）';
  if (full === 'persona.botName') return '角色称呼（{{bot.name}}）';
  if (full === 'persona.growth.enabled') return '启用成长层';
  if (full === 'persona.relationship.enabled') return '启用关系层';
  if (full === 'memory.maintain.enabled') return '启用自动整理';
  if (full === 'memory.vector.enabled') return '启用向量检索';
  if (full === 'memory.consolidation.enabled') return '启用睡眠整理';
  if (full === 'memory.audit.enabled') return '启用夜间审计';
  if (full === 'memory.reminders.enabled') return '启用提醒';
  if (full === 'memory.gaps.enabled') return '启用记忆缺口';
  if (full === 'memory.workingMemory.enabled') return '启用工作记忆';
  if (full === 'memory.selfActions.enabled') return '启用自我行为账本';
  if (full === 'bili.dsh.agentPreset' || full === 'bili.agentPreset') return 'B站会话预设';
  if (full === 'bili.self.mid') return '鲸小汐 B站 UID';
  if (full === 'bili.self.name') return '鲸小汐 B站昵称';
  if (full === 'bili.owner.mid') return '主人 B站 UID';
  if (full === 'bili.owner.name') return '主人称呼';
  if (full === 'bili.persona.name') return '引擎称呼名';
  if (full === 'snowluma.autostart') return '启动 DSH 时自启动 SnowLuma';
  if (full === 'snowluma.dir') return 'SnowLuma 安装目录（留空自动查找）';
  return LABELS[last] || humanize(last);
}

function helpFor(path) {
  const full = path.join('.');
  const key = path[path.length - 1];
  const HELP = {
    'persona.ownerName': '三份文档里写 {{owner.name}} 会自动替换成这里的内容。留空则自动取主人 QQ 私聊昵称；取不到用「主人」。改这里就能全局换主人称呼，不需要改人格卡。',
    'persona.botName': '三份文档里写 {{bot.name}} 会自动替换成这里的内容。留空则自动取 QQ 聊天里的机器人昵称（qq.botName）；取不到用「鲸小汐」。',
    'memory.lifecycle.factHalfLifeDays': '日常库事实的半衰期；120 天 → 240 天休眠、720 天归档。',
    'memory.lifecycle.episodeHalfLifeDays': '日常库经历的半衰期；30 天 → 60 天休眠、180 天归档。',
    'memory.lifecycle.replayBoostInject': '被自动注入一次只加一点（默认 0.02），不代表有用；真正使用另算。',
    'memory.lifecycle.replayBoostUse': 'memory_read / feedback / 主人确认才加的激活值（默认 0.08）。',
    'memory.lifecycle.protectImportance': '重要度达到此值或 pinned 的日常库记忆永不自动休眠/归档。',
    'memory.permanent.thirdPartyConfidenceCap': '第三方说的主人档案事实，置信度封顶（默认 0.75），且未经主人确认。',
    'memory.permanent.residentPrompt': '永久库默认只搜索不自动注入；打开后可按常驻类型注入。',
    'memory.scoring.minScore': '检索分数低于此值不返回（默认 0.35）。',
    'memory.vector.enabled': '默认开；模型/服务未就绪或超时自动退回纯 FTS 全文检索。',
    'memory.maintain.reviewBelowConfidence': '低于此置信度的候选进待确认，不进提示词、不自动入永久库（0 关闭）。',
    'memory.retrieval.readMaxCallsPerTurn': '同一轮最多读取几次（默认 3）；每次读取默认最多 1200 字。',
    'memory.sharing.sensitiveNeverCrossScene': '硬规则：sensitive 内容永不跨场景，不可关。',
    'memory.events.keepDays': '原始事件保留天数；0 = 永久。被引用为证据的片段随记忆长期保留。',
    'diary.time': '每天写日记的时间（24 小时制 HH:MM，按设定的时区，默认 23:55）。',
    'diary.dir': '日记保存目录；留空使用默认 <数据目录>/diary。',
    'diary.writeEmptyDay': '当天没有任何素材时是否仍写一小段安静的日记。',
    'diary.catchUp': '启动后补写漏掉的日记。',
    'diary.catchUpMaxDays': '补写窗口最多几天（默认 3）。',
    'diary.includeGrowth': '写作时附上当前成长层；只在写当天日记时生效，补写过去日期不注入（避免用现在的心情改写过去）。',
    'diary.onExists': '同名日记已存在时：默认 skip（跳过，不重复写）；overwrite 覆盖。不再支持追加（同一天多份草稿会互相矛盾）。',
    'diary.dayMaterialsMaxChars': '当天素材包字符上限（默认 60000）。内置素材超限时会明示【素材不完整】；不会静默丢条。',
    'opinionBox.reflect.intervalMinutes': '定时反思唤醒的间隔（5~1440 分钟，默认 60）。',
    'opinionBox.notify.enabled': '是否允许第 3 档严重故障私聊提醒主人（1/2 档永远不会通知）。',
    'qzone.enabled': '打开后才会轮询 QQ 空间；需要先填好机器人 QQ、主人 QQ 与 SnowLuma 连接。',
    'vector.enabled': '向量检索开关（与 memory.vector.enabled 对应）。',
    'bili.enabled': 'B站总开关。关闭时 bili_cli 与 bili_* 联网命令返回 BILI_DISABLED，调度器和监听器都不会启动。',
    'bili.scheduler.enabled': '真实 B站自动化的总定时器开关。打开且 B站总开关也打开后，自由作息看视频、评论/私信/直播监听和动态同步才会运行。',
    'bili.dryRun': '打开后写操作只预览、不真实发送；bili_cli 遇到 --go 会直接拒绝。',
    'bili.dsh.agentPreset': 'B站自动化会话使用的 DSH 预设，默认 whale-core-bili（只允许 MCP 工具，没有本地 shell）。',
    'bili.interact.enabled': '关闭即“沉默逛”：不发评论/动态/私信/弹幕，只看和记。',
    'bili.automation.commentListen': '定时读取“回复我的 / @我的”，命中后唤醒 B站会话，由它决定是否回复。',
    'bili.automation.dmListen': '定时读取 B站私信会话；默认只监听主人，可改成任何真人。',
    'bili.automation.liveListen': '监听指定直播间的弹幕；在直播间里命中主人或 @鲸小汐 的弹幕后唤醒会话。',
    'bili.automation.dynamicsSync': '把自己新发的 B站动态同步到 QQ 群（需要 QQ 白名单/群列表）。',
    'bili.notify.type': 'B站通用通知通道（手动通知等）；评论、回复和动态的报备已移到 DSH 侧栏「小汐报备」，不走此通道，也不影响评分推荐主人的 QQ 私聊。',
    'bili.notify.autoReport': '仅影响其他自主发言（如陌生人私信回复）是否记入报备中心；B站评论、楼中楼回复和动态（含图文/分享动态、bili_watch 自动奖励）成功后始终记入 DSH 侧栏「小汐报备」。',
    'bili.shots.dir': '视频抽帧/封面/字幕缓存目录；留空= <数据目录>/shots。',
    'bili.diary.enabled': 'B站引擎自己的 whale-diary 文件日记开关，独立于主日记模块。',
    'voice.enabled': '人工智能语音总开关。关闭时模型调用 qq_send_voice 会返回 voice_disabled；“小汐语音管家”仍可手动启停本地语音包和试听。',
    'voice.packsDir': '语音包根目录：相对路径按数据目录解析（默认 <数据目录>/state/voice/packs），也可填任意绝对路径；不会复制或搬动语音包。',
    'voice.activePack': '当前活动语音包 ID；本地语音包填 voice-local。已有状态文件时以状态文件为准，可在语音管家中调用激活。',
    'voice.local.port': 'voxd 监听端口，默认 8765；与语音包 config.toml 不一致时，直接拉起 voxd 会使用这里的端口。',
    'voice.local.autostart': '仅在语音模块总开关打开时生效；插件启动后自动拉起本地语音包。语音服务不会因插件退出而被停止。',
    'voice.tts.voice': '可在左侧「小汐语音管家」点击音色卡片直接选择，也可在这里手填音色 ID。留空时由语音包 config.toml 的 default 决定；试听与 QQ 本地合成都会优先用这里。',
    'voice.tts.format': '本地 voxd 未配置 ffmpeg 时只能用 wav；wav 可直接交给 QQ 网关自动转 SILK，最稳。',
    'voice.send.enabled': '允许平台发送端口调用语音（例如 QQ 的 qq_send_voice）；仍需对应平台工具开关打开。',
    'voice.tts.endpoint': '留空时用本地 host/port；如果改填了 http(s) 地址，AI 合成会直接请求该地址，但语音管家仍管理本地 host/port 上的语音包。',
    'snowluma.autostart': '开启后：启动 DSH（加载核心宿主运行时）时，如果 SnowLuma 没在运行，就用它自带的 node.exe 在后台启动；已在运行则跳过。自动拉起的实例会启用 SnowLuma 官方的 QQ 自动挂载（SNOWLUMA_HOOK_AUTOLOAD=1，不修改 SnowLuma 配置），QQ 稍后登录也会自动挂上。保存设置开启时也会立即尝试一次。关闭只影响以后的自启动，不会结束正在运行的 SnowLuma。',
    'snowluma.dir': 'SnowLuma 安装目录（里面应有 index.mjs 与随包 node.exe）。留空默认先找 ~/SnowLuma2 → ~/SnowLuma；也可用环境变量 SNOWLUMA_DIR 覆盖。启动后按该目录 config/runtime.json 的 WebUI 端口（默认 5099）探测；不需要填写 QQ/OneBot 令牌。',
    'purpose.enabled': '统一目的机制总开关（默认关）。开启后仍需 QQ 启用且已连接；会先按 dryRun 演练。',
    'purpose.dryRun': '演练：照常选目标/由头、掷随机冲动骰并消耗尝试计数，但不唤醒 DSH、不发消息。',
    'purpose.dailyMax': '每个目标每天最多“联系轮次”（有实际或结果不明的消息发出才算一轮；一轮发多条仍算一轮）。0=禁止该来源联系。',
    'purpose.dailyMessageMax': '每个目标每天最多实际/结果不明的消息条数；单轮可发条数也会被剩余额度夹住。',
    'purpose.maxAttemptsPerDay': '每个目标每天最多唤醒尝试次数（无论最后有没有发出去）。',
    'purpose.globalDailyMax': '所有目标合计的每日联系轮次硬上限；默认 8，0=不设全局上限（仍受每目标上限约束）。',
    'purpose.globalMaxAttemptsPerDay': '所有目标合计的每日唤醒尝试上限；0=不设全局上限。',
    'purpose.unansweredPauseAfter': '任一目标连续多少轮主动联系（目的+随机合并计数）没有得到对方入站回复后，暂停对该目标的主动联系；对方一回复就清零并提前解除。',
    'purpose.pauseHours': '连续未回触发后的暂停小时数。',
    'purpose.minSilenceMinutes': '对方最近一次说话或她自己最近一次发言距今不足这么久时不打扰（安静时段/刚聊过在手动 force 时可越过）。',
    'purpose.minIntervalMinutes': '同一目标两次目的联系尝试之间的最小间隔。',
    'purpose.attemptTimeoutMinutes': '唤醒后等待真实发送回执的超时；超时记 no_send 并释放占用，可稍后重试。',
    'purpose.noSendRetryMinutes': '有具体由头的候选在“唤醒后没发/演练”之后，同一由头多久内不再选。',
    'purpose.targets.includeOwner': '是否把主人 QQ 作为一个联系目标。',
    'purpose.targets.extraPrivate': '额外开放的私聊 QQ 号数组（数字或数字字符串）。非主人号必须同时在 qq.allow.private 白名单且不在任何黑名单；可与主人使用不同预算/安静时段/来源（见 overrides）。',
    'purpose.targets.includeAllowedPrivate': '打开后把 qq.allow.private 里所有白名单账号也作为目标（仍排除黑名单、机器人自身、deny 与 overrides.enabled=false）。默认关，避免无意间扩大范围。',
    'purpose.targets.deny': '从目的机制目标中排除的 QQ 号数组（只影响本引擎，不影响 QQ 正常回复）。',
    'purpose.targets.overrides': '按 QQ 号单独覆盖的 JSON 对象，例如 {"123456789":{"dailyMax":1,"maxMessages":1,"minSilenceMinutes":120,"sources":{"reminders":false,"impulse":true},"quietHours":{"start":"22:00","end":"09:00"},"impulse":{"basePerDay":0.3}}}。可覆盖预算/间隔/来源/安静时段；enabled=false 可单独停掉某号。',
    'purpose.sources.impulse': '随机“忽然想起你”的冲动来源；只在没有可发的具体由头时才掷骰，与目的联系共享每目标预算和未回暂停。',
    'purpose.impulse.basePerDay': '随机冲动基础频率（次/天）；实际还乘时段权重与沉默因子并按概率触发，不是固定整点。',
  };
  return HELP[full] || '';
}

function inferField(path, value) {
  const key = String(path[path.length - 1]);
  const full = path.join('.');
  let type = 'string';
  let min;
  let max;
  if (typeof value === 'boolean') type = 'boolean';
  else if (typeof value === 'number') {
    type = 'number';
    if (Number.isInteger(value) && /(port|topK|limit|Items|Turns|Clusters|Count|Size|MaxItems|MaxClusters|MaxCalls)/.test(key)) { min = 0; max = key === 'port' ? 65535 : 100000; }
    else if (value >= 0 && value <= 1) { min = 0; max = 1; }
    else { min = 0; max = 1000000; }
  } else if (Array.isArray(value)) type = 'json';
  else if (isPlainObject(value)) type = 'json';
  else if (value === null) type = 'json';
  else {
    if (/^(time|fireTime|activeHours)$/i.test(key) || (typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value))) type = 'time';
    else if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) type = 'string';
    else if (typeof value === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(value)) type = 'string';
    else type = 'string';
  }
  // 枚举字段
  let options;
  let optionLabels;
  if (full === 'logLevel') options = ['debug', 'info', 'warn', 'error'];
  if (full === 'memory.sharing.policy') options = ['source_default', 'all_shared', 'conservative'];
  if (full === 'persona.growth.mode') options = ['suggest', 'auto'];
  if (full === 'memory.selfActions.contentKeep') options = ['full', 'summary'];
  if (full === 'diary.onExists') options = ['skip', 'overwrite'];
  if (full === 'memory.retrieval.searchDefaultScope') options = ['all', 'daily', 'permanent', 'owner', 'promise', 'lexicon', 'anchor', 'doc', 'transcript', 'self'];
  if (full === 'memory.vector.provider') options = ['local', 'cloud'];
  if (full === 'memory.consolidation.time' || full === 'memory.audit.time') type = 'time';
  if (full === 'bili.notify.type') options = ['none', 'desktop', 'qq', 'webhook', 'command', 'stdout', 'file'];
  if (full === 'bili.listen.scope') options = ['owner', 'all', 'both'];
  if (full === 'bili.listen.liveScope') options = ['owner', 'mention'];
  if (full === 'bili.listen.dmScope') options = ['owner', 'any'];
  if (full === 'bili.share.via' || full === 'bili.actions.shareVideo.via') options = ['dynamic', 'dm', 'text'];
  if (full === 'bili.routine.scheduleMode') options = ['windows', 'interval'];
  if (full === 'bili.reward.ownerChannel') options = ['auto', 'qq', 'bili_dm'];
  if (full === 'bili.notify.template') options = ['text', 'markdown'];
  if (full === 'voice.tts.provider') options = ['local', 'cloud'];
  if (full === 'voice.tts.format') options = ['wav', 'mp3', 'ogg', 'pcm'];
  if (options) {
    type = 'select';
    optionLabels = Object.fromEntries(options.map((o) => [o, OPTION_LABELS[o] || o]));
    if (full === 'voice.tts.provider') optionLabels = { local: '本地 voxd（当前阶段）', cloud: '云端（预留）' };
    if (full === 'voice.tts.format') optionLabels = { wav: 'wav（本地推荐）', mp3: 'mp3', ogg: 'ogg', pcm: 'pcm' };
  }
  // QQ 媒体/表情的字节与时长字段默认值可超过通用 1,000,000 上限；显式给出与 normalizeQqConfig 一致的边界。
  const QQ_NUMERIC_RANGES = {
    'qq.media.maxBytes': [256 * 1024, 20 * 1024 * 1024],
    'qq.media.maxAudioBytes': [256 * 1024, 64 * 1024 * 1024],
    'qq.media.maxVideoBytes': [1024 * 1024, 200 * 1024 * 1024],
    'qq.media.maxFilePreviewBytes': [4 * 1024, 1024 * 1024],
    'qq.media.maxFilePreviewChars': [100, 8000],
    'qq.media.maxVideoFrames': [1, 9],
    'qq.media.maxGifFrames': [1, 12],
    'qq.media.maxVideoSeconds': [10, 3600],
    'qq.media.downloadTimeoutMs': [1000, 180000],
    'qq.media.asrTimeoutMs': [5000, 600000],
    'qq.media.ffmpegTimeoutMs': [1000, 300000],
    'qq.media.imageMemoryMaxChars': [20, 1000],
    'qq.media.imageMemoryTtlMinutes': [1, 1440],
    'qq.media.imageMemoryMaxTickets': [16, 2048],
    'qq.media.maxCount': [1, 10],
    'qq.sticker.maxListCount': [1, 100],
    'qq.sticker.syncTtlMs': [0, 3600000],
    'qq.sticker.syncThrottleMs': [0, 600000],
    'qq.sticker.collect.maxPerMinute': [0, 60],
    'qq.sticker.collect.maxPerHour': [0, 600],
    'qq.sticker.collect.maxRemarkChars': [1, 100],
  };
  if (QQ_NUMERIC_RANGES[full]) {
    [min, max] = QQ_NUMERIC_RANGES[full];
  }
  const BILI_NUMERIC_RANGES = {
    'bili.routine.diceMin': [0, 50], 'bili.routine.diceMax': [0, 50], 'bili.routine.intervalHours': [1, 24],
    'bili.routine.maxVideosPerDay': [0, 500], 'bili.routine.graceMinutes': [0, 180], 'bili.routine.candidatesPerWake': [1, 20],
    'bili.scoring.weightQuality': [0, 10], 'bili.scoring.weightInterest': [0, 10], 'bili.scoring.weightEmotion': [0, 10], 'bili.scoring.weightNovelty': [0, 10],
    'bili.scoring.affinityBlend': [0, 1], 'bili.scoring.affinityBase': [0, 20], 'bili.scoring.affinityGain': [0, 10], 'bili.scoring.dislikePenalty': [0, 10],
    'bili.scoring.commentThreshold': [0, 20], 'bili.scoring.recommendThreshold': [0, 20], 'bili.scoring.dynamicThreshold': [0, 20],
    'bili.preferences.memoryWeight': [0, 5], 'bili.preferences.ownerSlotWeight': [0, 5], 'bili.preferences.ownerRelationWeight': [0, 5],
    'bili.preferences.ownerMemoryWeight': [0, 5], 'bili.preferences.selfGrowthWeight': [0, 5], 'bili.preferences.selfMemoryWeight': [0, 5],
    'bili.preferences.memoryHalfLifeDays': [1, 3650], 'bili.preferences.maxMemoryItems': [1, 500],
    'bili.billing.dailyLimitYuan': [0, 1000000], 'bili.billing.inputPerMillion': [0, 100000], 'bili.billing.cacheReadTokensPerMillion': [0, 100000],
    'bili.billing.cacheWriteTokensPerMillion': [0, 100000], 'bili.billing.outputPerMillion': [0, 100000], 'bili.billing.retainDays': [1, 3660],
  };
  if (BILI_NUMERIC_RANGES[full]) [min, max] = BILI_NUMERIC_RANGES[full];
  const BILLING_NUMERIC_RANGES = {
    'billing.usdToCny': [0.1, 100],
    'billing.refreshHours': [1, 168],
    'billing.timeoutMs': [1000, 60000],
  };
  if (BILLING_NUMERIC_RANGES[full]) [min, max] = BILLING_NUMERIC_RANGES[full];
  // 评分权重/价格/概率允许小数；其余默认整数的数字字段保持整数校验。
  const fractional = /^bili\.(routine\.dailySkipChance|scoring\.|billing\.(dailyLimitYuan|inputPerMillion|cacheReadTokensPerMillion|cacheWriteTokensPerMillion|outputPerMillion)|preferences\.(memoryWeight|ownerSlotWeight|ownerRelationWeight|ownerMemoryWeight|selfGrowthWeight|selfMemoryWeight|memoryHalfLifeDays))/.test(full)
    || full === 'purpose.impulse.basePerDay'
    || full === 'billing.usdToCny';
  const integer = typeof value === 'number' ? (Number.isInteger(value) && !fractional) : undefined;

  const advanced = /(promptVersion|temperature|maxTokens|weights|keywordColumns|queryInstructionPrefix|retryBackoffMs|backoffMinutes|failureBackoffMinutes|ttlHours|sensitiveCap|model$|provider$|sections|sessionReset|highSensitiveSlots|synonyms|authoritative)/.test(key)
    || path.length >= 6;
  return {
    key: full,
    path,
    label: labelFor(path),
    type,
    default: value,
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
    ...(options ? { options } : {}),
    ...(optionLabels ? { optionLabels } : {}),
    ...(integer !== undefined ? { integer } : {}),
    help: helpFor(path),
    advanced,
  };
}

function sectionsFromObject(obj, { groupId, sectionOrder = null, sectionTitleMap = {}, groupScalarsTitle = '通用' }) {
  const sections = [];
  const scalarFields = [];
  const keys = Object.keys(obj);
  const ordered = sectionOrder ? [...sectionOrder.filter((k) => k in obj), ...keys.filter((k) => !sectionOrder.includes(k))] : keys;
  for (const key of ordered) {
    const val = obj[key];
    const pathPrefix = [groupId, key];
    if (isPlainObject(val) && Object.keys(val).length > 0) {
      const sectionKey = key;
      const title = sectionTitleMap[key] || SECTION_TITLES[key] || humanize(key);
      const fields = flattenLeaves(val, pathPrefix).map(({ path, value }) => {
        const field = inferField(path, value);
        const subPath = path.slice(2, -1);
        if (subPath.length) field.subgroup = subPath.map(humanize).join(' / ');
        return field;
      });
      if (fields.length) sections.push({ id: sectionKey, title, fields });
    } else {
      const f = inferField(pathPrefix, val);
      // 对于名为 enabled 的直接标量，放到总开关
      scalarFields.push(f);
    }
  }
  if (scalarFields.length) sections.unshift({ id: groupScalarsTitle === '通用' ? 'general' : 'general', title: groupScalarsTitle, fields: scalarFields });
  return sections;
}

function buildBaseGroup() {
  const base = {
    dataDir: DEFAULTS.dataDir, roleId: DEFAULTS.roleId, logLevel: DEFAULTS.logLevel,
    bridge: DEFAULTS.bridge,
  };
  const fields = flattenLeaves(base, []).map(({ path, value }) => {
    const field = inferField(path, value);
    field.key = path.join('.');
    return field;
  }).map((f) => ({
    ...f,
    key: f.path.length === 1 ? f.path[0] : f.path.join('.'),
    label: ({ dataDir: '数据目录（留空默认 ~/.dsh/whale-core）', roleId: '角色 ID', logLevel: '日志级别', host: '桥接监听地址', port: '桥接端口' }[f.path[f.path.length - 1]] || f.label),
  }));
  return { id: 'base', title: GROUP_TITLES.base, description: '插件数据目录（默认在 <DSH_HOME>/whale-core，可自定义）、当前角色与独立桥接进程。修改数据目录后需重启插件。', sections: [{ id: 'basic', title: '通用', fields }] };
}

function buildMemoryGroup() {
  const mem = DEFAULTS.memory;
  const sections = sectionsFromObject(mem, {
    groupId: 'memory', sectionOrder: MEMORY_SECTION_ORDER, sectionTitleMap: SECTION_TITLES, groupScalarsTitle: '总开关',
  });
  // 总开关 section 的 id 改成 general
  for (const s of sections) if (s.title === '总开关') s.id = 'general';
  return { id: 'memory', title: GROUP_TITLES.memory, description: GROUP_DESCRIPTIONS.memory, sections };
}

function buildPersonaGroup() {
  const p = DEFAULTS.persona;
  const sections = [];
  const scalarFields = [];
  for (const [k, v] of Object.entries(p)) {
    if (isPlainObject(v)) {
      const fields = flattenLeaves(v, ['persona', k]).map(({ path, value }) => {
        const f = inferField(path, value);
        const sub = path.slice(2, -1);
        if (sub.length) f.subgroup = sub.map(humanize).join(' / ');
        return f;
      });
      sections.push({ id: k, title: SECTION_TITLES[k] || humanize(k), fields });
    } else {
      scalarFields.push(inferField(['persona', k], v));
    }
  }
  if (scalarFields.length) sections.unshift({ id: 'general', title: '通用', fields: scalarFields });
  return { id: 'persona', title: GROUP_TITLES.persona, description: GROUP_DESCRIPTIONS.persona, sections };
}

function buildDiaryGroup() {
  const d = DEFAULTS.diary;
  const buckets = { basic: [], gen: [], catchUp: [] };
  for (const [k, v] of Object.entries(d)) {
    const f = inferField(['diary', k], v);
    if (['enabled', 'time', 'timeZone', 'dir', 'provider', 'model', 'temperature', 'maxTokens'].includes(k)) buckets.basic.push(f);
    else if (['catchUp', 'catchUpMaxDays', 'onExists'].includes(k)) buckets.catchUp.push(f);
    else buckets.gen.push(f);
  }
  const sections = [];
  if (buckets.basic.length) sections.push({ id: 'diaryBasic', title: SECTION_TITLES.diaryBasic, fields: buckets.basic });
  if (buckets.gen.length) sections.push({ id: 'diaryGen', title: SECTION_TITLES.diaryGen, fields: buckets.gen });
  if (buckets.catchUp.length) sections.push({ id: 'diaryCatchUp', title: SECTION_TITLES.diaryCatchUp, fields: buckets.catchUp });
  return { id: 'diary', title: GROUP_TITLES.diary, description: GROUP_DESCRIPTIONS.diary, sections };
}

function buildGenericGroup(groupId, title, description, sectionTitleMap, scalarTitle = '通用') {
  return {
    id: groupId, title, description,
    sections: sectionsFromObject(DEFAULTS[groupId], { groupId, sectionTitleMap, groupScalarsTitle: scalarTitle }),
  };
}

const QQ_BILLING_FIELD_META = {
  'qq.billing.unit': {
    label: '计费单位', subgroup: '计量口径',
    help: '决定限额按什么单位比较：Token = 用量计数；金额（元）= 按下方模型单价估算的金额。切换单位不会自动换算已填的限额数值，保存后请检查并重填。',
  },
  'qq.billing.prices.inputPerMillion': {
    label: '未缓存输入单价（元 / 百万 Token）', subgroup: '模型单价（用于估算金额与金额限额）',
    help: '手填单价仅用于覆盖模型计价。四项都为 0 时按「模型计费」里的模型单价自动估算；填了任意非零单价后改为手填价。',
  },
  'qq.billing.prices.outputPerMillion': {
    label: '输出单价（元 / 百万 Token）', subgroup: '模型单价（用于估算金额与金额限额）',
    help: '供应商对输出 Token 的单价。',
  },
  'qq.billing.prices.cacheReadPerMillion': {
    label: '缓存读取单价（元 / 百万 Token）', subgroup: '模型单价（用于估算金额与金额限额）',
    help: '供应商对命中缓存读取 Token 的单价；没有缓存计费可填 0。',
  },
  'qq.billing.prices.cacheWritePerMillion': {
    label: '缓存写入单价（元 / 百万 Token）', subgroup: '模型单价（用于估算金额与金额限额）',
    help: '供应商对缓存写入 Token 的单价；没有缓存计费可填 0。',
  },
  'qq.billing.limits.total': {
    label: '总限额（留空 = 不限制）', subgroup: '限额（按当前计费单位；留空 = 不限制）',
    help: '所有 QQ 私聊账号与群合计的累计上限。留空 = 不限制；填 0 表示立即停止全部 QQ 聊天。达到或超过即停。',
  },
  'qq.billing.limits.accounts': {
    label: '账号限额（QQ号 → 限额，缺省 = 不限制）', subgroup: '限额（按当前计费单位；留空 = 不限制）',
    help: '每个私聊账号一条，例如 {"20001": "100000"}；留空或删除该 QQ 号 = 不限制。主计费面板保存时会自动同步这里。',
  },
  'qq.billing.limits.groups': {
    label: '群限额（群号 → 限额，缺省 = 不限制）', subgroup: '限额（按当前计费单位；留空 = 不限制）',
    help: '每个群一条，例如 {"50005": "2.5"}；留空或删除该群号 = 不限制。主计费面板保存时会自动同步这里。',
  },
  'qq.billing.pollIntervalMs': {
    label: '用量回读间隔（毫秒）', subgroup: '计量口径',
    help: '后台定期回读 DSH 会话 tokenUsage 投影的间隔（1000~600000）。每次入站、唤醒和发送前也会即时回读。',
  },
};

function decorateQqBillingSection(qqGroup) {
  const sec = qqGroup.sections.find((s) => s.id === 'billing');
  if (!sec) return;
  const order = [
    'qq.billing.unit', 'qq.billing.prices.inputPerMillion', 'qq.billing.prices.outputPerMillion',
    'qq.billing.prices.cacheReadPerMillion', 'qq.billing.prices.cacheWritePerMillion',
    'qq.billing.limits.total', 'qq.billing.limits.accounts', 'qq.billing.limits.groups', 'qq.billing.pollIntervalMs',
  ];
  sec.subtitle = undefined;
  for (const f of sec.fields) {
    const meta = QQ_BILLING_FIELD_META[f.key];
    if (meta) {
      f.label = meta.label;
      f.help = meta.help;
      if (meta.subgroup) f.subgroup = meta.subgroup;
    }
    if (f.key === 'qq.billing.unit') {
      f.type = 'select';
      f.options = ['tokens', 'cny'];
      f.optionLabels = { tokens: 'Token 用量', cny: '金额（元）' };
    } else if (f.key.startsWith('qq.billing.prices.')) {
      f.min = 0; f.max = 1000000;
    } else if (f.key === 'qq.billing.pollIntervalMs') {
      f.min = 1000; f.max = 600000; f.advanced = true;
    } else if (f.key === 'qq.billing.limits.total') {
      f.advanced = false;
    } else if (f.key === 'qq.billing.limits.accounts' || f.key === 'qq.billing.limits.groups') {
      f.type = 'json'; f.advanced = true;
    }
  }
  sec.fields.sort((a, b) => {
    const ia = order.indexOf(a.key); const ib = order.indexOf(b.key);
    return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
  });
}

export function buildSettingsSchema(defaults = DEFAULTS) {
  const biliGroup = buildGenericGroup('bili', GROUP_TITLES.bili, GROUP_DESCRIPTIONS.bili, SECTION_TITLES, '通用');
  const biliSectionTitles = {
    self: '鲸小汐的 B站账号', owner: '主人账号（只读）', preferences: 'B站喜好（显式设置 × 记忆联动）',
    routine: '自由作息（每日跳过骰 + 时段骰子额度）', scoring: '视频评分系统（四维主观分 + 喜好契合）',
    reward: '评分达标动作（评论 / 推荐主人 / 发动态）', billing: 'B站计费与每日花费限制',
    actions: '动作开关（原生工具）', quota: '每日上限（原生工具）', fish: '鱼群保护', share: '手动分享参数',
    automation: '自动化与监听开关', scheduler: '调度器', http: 'HTTP 客户端', interact: '互动与沉默逛',
    notify: '通知与自动报备', shots: '视频缓存', persona: '引擎称呼', diary: 'B站文件日记', limits: '四本账硬闸门',
    listen: '监听参数', memory: '记忆与行动账本', dsh: 'DSH 唤醒',
  };
  for (const s of biliGroup.sections) if (biliSectionTitles[s.id]) s.title = biliSectionTitles[s.id];
  const biliBilling = biliGroup.sections.find((s) => s.id === 'billing');
  if (biliBilling) {
    const labels = {
      'bili.billing.enabled': '启用 B 站计费',
      'bili.billing.dailyLimitYuan': '每日花费上限（元）',
      'bili.billing.inputPerMillion': '未缓存输入单价（手填覆盖项）',
      'bili.billing.cacheReadTokensPerMillion': '缓存读取单价（手填覆盖项）',
      'bili.billing.cacheWriteTokensPerMillion': '缓存写入单价（手填覆盖项）',
      'bili.billing.outputPerMillion': '输出单价（手填覆盖项）',
      'bili.billing.retainDays': '计费账本保留天数',
      'bili.billing.cancelOnLimit': '达上限取消当前回合',
    };
    for (const f of biliBilling.fields) {
      if (labels[f.key]) f.label = labels[f.key];
      if (f.key.startsWith('bili.billing.') && f.key.includes('PerMillion')) {
        f.help = '仅在把 B 站单价改为非默认值后作为手填覆盖项生效；默认值 (2 / 0.5 / 2 / 8) 会被视为旧版默认价，自动改用「模型计费」的模型单价。';
      }
    }
  }
  const qqGroup = buildGenericGroup('qq', GROUP_TITLES.qq, GROUP_DESCRIPTIONS.qq, SECTION_TITLES, '通用');
  decorateQqBillingSection(qqGroup);
  const snowlumaGroup = buildGenericGroup('snowluma', GROUP_TITLES.snowluma, GROUP_DESCRIPTIONS.snowluma, SECTION_TITLES, '启动设置');
  const groups = [
    buildBaseGroup(),
    buildMemoryGroup(),
    buildPersonaGroup(),
    buildDiaryGroup(),
    buildGenericGroup('opinionBox', GROUP_TITLES.opinionBox, GROUP_DESCRIPTIONS.opinionBox, SECTION_TITLES, '通用'),
    buildGenericGroup('qzone', GROUP_TITLES.qzone, GROUP_DESCRIPTIONS.qzone, SECTION_TITLES, '通用'),
    snowlumaGroup,
    qqGroup,
    buildGenericGroup('purpose', GROUP_TITLES.purpose, GROUP_DESCRIPTIONS.purpose, SECTION_TITLES, '通用'),
    biliGroup,
    buildGenericGroup('billing', GROUP_TITLES.billing, GROUP_DESCRIPTIONS.billing, SECTION_TITLES, '通用'),
    buildGenericGroup('webSearch', GROUP_TITLES.webSearch, GROUP_DESCRIPTIONS.webSearch, SECTION_TITLES, '通用'),
    buildGenericGroup('stickers', GROUP_TITLES.stickers, GROUP_DESCRIPTIONS.stickers, SECTION_TITLES, '通用'),
    buildGenericGroup('slang', GROUP_TITLES.slang, GROUP_DESCRIPTIONS.slang, SECTION_TITLES, '通用'),
    buildGenericGroup('voice', GROUP_TITLES.voice, GROUP_DESCRIPTIONS.voice, SECTION_TITLES, '通用'),
  ];
  // 以后新增的平台模块（qq / bili / stickers / slang / webSearch / voice / extensions）自动成组
  const known = new Set(['memory', 'persona', 'diary', 'opinionBox', 'qzone', 'snowluma', 'billing', 'qq', 'purpose', 'bili', 'webSearch', 'stickers', 'slang', 'voice', 'dataDir', 'roleId', 'logLevel', 'bridge']);
  for (const [k, v] of Object.entries(defaults)) {
    if (known.has(k) || !isPlainObject(v)) continue;
    groups.push({
      id: k, title: humanize(k), description: '',
      sections: sectionsFromObject(v, { groupId: k, sectionTitleMap: SECTION_TITLES, groupScalarsTitle: '通用' }),
    });
  }
  return { version: SETTINGS_VERSION, groups };
}

export function flattenFieldMap(schema) {
  const map = new Map();
  for (const g of schema.groups) {
    for (const s of g.sections) {
      for (const f of s.fields) map.set(f.key, { field: f, group: g, section: s });
    }
  }
  return map;
}

export const PRESETS = [
  { id: 'default', title: '推荐默认', description: '所有模块按设计文档默认值。', patch: {} },
  {
    id: 'high_recall', title: '高召回', description: '向量开、topK 8、最低分 0.3、语义权重 0.75、自动注入预算 800 字、查询上下文 4 条。',
    patch: { memory: { vector: { enabled: true }, scoring: { topK: 8, minScore: 0.30, vectorWeight: 0.75 }, compose: { factEpisodeBudgetChars: 800 }, retrieval: { queryContextMessages: 4 } } },
  },
  {
    id: 'low_resource', title: '省资源', description: '向量关、工具读取上限 1000 字、合并/审计频率减半。',
    patch: { memory: { vector: { enabled: false }, retrieval: { readMaxChars: 1000 }, consolidation: { triggerNewMemories: 200 }, audit: { sampleSize: 10 } } },
  },
];

export { GROUP_TITLES, SECTION_TITLES };
