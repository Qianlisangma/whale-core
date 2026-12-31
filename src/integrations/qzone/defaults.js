// 出处：移植自 dsh-qzone-agent 的 src/config.js（MIT License；原版权归 dsh-qzone-agent contributors 所有）。
// 适配：鲸小汐核心（whale-core）独立 QQ 空间集成；默认值保持原插件规则，仅把运行态文件收拢到数据目录的 state/qzone/ 下。

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

/**
 * QQ 空间集成的完整默认配置。
 * 集成层可把它挂在 `config.qzone` 下；`normalizeConfig` 既接受 `{ qzone: {...} }` 也接受直接的 qzone 配置对象。
 * 记忆写入只通过注入的 memory 端口完成。
 */
export const QZONE_DEFAULTS = deepFreeze({
  enabled: true,
  dryRun: false,
  botUin: '',
  ownerUin: '',
  timeZone: 'Asia/Shanghai',
  pollIntervalMs: 20000,
  // 状态与日志默认放在 <dataDir>/state/qzone/ 下（dataDir 为 whale-core 数据根目录）。
  stateFile: 'state/qzone/state.json',
  logFile: 'state/qzone/qzone.log',
  snowluma: {
    // onebotConfigPath 指向 SnowLuma 的 onebot_<QQ>.json（取 networks.httpServers[0]）；
    // 也可以直接填 url / token 覆盖。HTTP 目标完全取自 whale-core 的这份配置。
    onebotConfigPath: '',
    url: '',
    token: '',
    actionTimeoutMs: 30000,
  },
  feeds: {
    enabled: true,
    pageNum: 1,
    count: 20,
    order: { nth: [1, 2, 3, 4, 5] },
    authors: { mode: 'allowlist', allow: [], deny: [] },
    maxPostAgeSec: 300,
    commentOnStart: false,
    maxTotal: 0,
    maxPerDay: 20,
    minIntervalMs: 300000,
    maxSeenEntries: 2000,
  },
  replies: {
    enabled: true,
    watchPosts: 10,
    maxAgeHours: 72,
    maxCommentsPerPost: 50,
    replyToReplies: true,
    watchRepliesToMyComments: true,
    foreignWatchHours: 24,
    maxWatchedForeignPosts: 30,
    replyOnStart: false,
    authors: { mode: 'all', allow: [], deny: [] },
    maxCommentAgeSec: 600,
    fullScanEveryMs: 300000,
    maxTotal: 0,
    maxPerDay: 50,
    minIntervalMs: 30000,
    maxSeenEntries: 5000,
  },
  reply: { maxChars: 60 },
  memory: {
    enabled: true,
    recordSkipped: true,
  },
  // whale-core 自己注册的空间会话预设；旧 dsh-qzone-agent 的 'qq-space-v2' 在本插件里不存在。
  agentPreset: 'whale-core-qzone',
  agentWorkspace: '',
  dsh: { baseUrl: '' },
});
