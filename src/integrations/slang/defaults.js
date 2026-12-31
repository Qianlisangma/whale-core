// 黑话学习模块默认配置。所有键都可由 config.slang（或直接传模块配置）覆盖。
//
// state/slang.json 只保存轻量统计/索引元数据。
export const SLANG_DEFAULTS = Object.freeze({
  // 总开关
  enabled: true,
  // 是否从 observeMessage 的显式定义自动捕获候选
  autoCapture: true,
  // 是否对新候选自动联网查释义（默认关；开启且注入了 webSearch 才会调用）
  autoResearch: false,
  // 候选未批准过期天数（元数据 / 待审队列 expires_at；实际清理由记忆库 lifecycle 配置决定）
  candidateTtlDays: 30,
  // 词条长度（按码点计，中文/emoji 都算 1 字）
  minTermLen: 2,
  maxTermLen: 20,
  // 释义长度上限
  maxMeaningLen: 200,
  maxExamples: 3,
  maxAliases: 8,
  maxEvidence: 5,
  // 同时存在的候选上限（超过后不再新建候选；已批准词条不受影响）
  maxCandidates: 200,
  // 单条消息最多捕获几个定义
  maxCandidatesPerMessage: 5,
  // 新学词条的默认置信度 / 自动捕获置信度
  defaultConfidence: 0.55,
  autoCaptureConfidence: 0.55,
  // 记忆归属：third_party（群友说的）或 self；默认第三方，置信度会被记忆库封顶
  defaultAttribution: 'third_party',
  importanceModel: 0.5,
  // 可见性默认 shared（群间共享学习；可在配置改 local/owner 等），scope 字段记录适用群
  visibility: 'shared',
  defaultScope: 'global',
  // 轻量状态文件（相对 dataDir；仅候选元数据/计数，记忆库才是真相）
  stateFile: 'state/slang.json',
  maxStateItems: 1000,
  // 显式定义提取正则：第 1 捕获组 = 词条，第 2 捕获组 = 释义；可整体替换/清空
  // 支持字符串或 { name, pattern, flags }，flags 默认 'u'（会补 'g'）
  explicitPatterns: Object.freeze([
    // XX=YY / XX＝YY / XX→YY
    { name: 'equals', pattern: '([^\\s=＝，。！？!?；;\\n]{2,16})\\s*(?:=|＝|=>|->|→)\\s*([^\\n；;]{1,160})' },
    // XX是YY的意思 / XX就是YY的含义
    { name: 'is_meaning', pattern: '([^\\s，。！？,.!?；;\\n]{2,16}?)\\s*(?:是|就是)\\s*([^\\n；;]{1,160}?)\\s*的(?:意思|含义)' },
    // XX的意思是YY / XX指的是YY
    { name: 'means', pattern: '([^\\s，。！？,.!?；;\\n]{2,16}?)\\s*(?:的意思是|意思是|指的是|指)\\s*([^\\n；;]{1,160})' },
    // XX什么意思→YY / XX啥意思：YY
    { name: 'what_means_arrow', pattern: '([^\\s，。！？,.!?；;\\n]{2,16}?)\\s*(?:是)?(?:什么|啥)(?:意思|梗)[？?]?\\s*(?:→|->|=>|[：:])\\s*([^\\n；;]{1,160})' },
    // XX，说人话：YY
    { name: 'say_human', pattern: '([^\\s，。！？,.!?；;\\n]{2,16})[，, \\t]+说人话[：:，, \\t]*(?:就是|是)?\\s*([^\\n；;]{1,160})' },
  ]),
  // 可选联网检索配置（仅描述查询方式；真正调用的是构造服务时注入的 webSearch 函数）
  research: Object.freeze({
    provider: '',
    queryTemplate: '{term} 是什么意思 网络用语 梗',
    maxResults: 3,
    maxPerMessage: 1,
    timeoutMs: 8000,
  }),
});
