// 鲸小汐核心 · 人设成长与关系层：全部可调默认参数（对应设计文档 §6、§8）。
// 本文件只依赖 util.js，零第三方依赖。所有数值都能通过配置覆盖并实时重算。
import { deepClone, deepMerge, isPlainObject } from '../util.js';

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

/** 全部默认参数；结构自包含：{ ownerName, botName, timeZone, growth, relationship }。 */
export const PERSONA_DEFAULTS = deepFreeze({
  /** 人格文档变量 {{owner.name}} 的覆盖值；留空自动取主人 QQ 私聊昵称，再取不到用「主人」。 */
  ownerName: '',
  /** 人格文档变量 {{bot.name}} 的覆盖值；留空自动取 qq.botName，再取不到用「鲸小汐」。 */
  botName: '',
  /** 计算“天”和去重日界使用的时区（证据的 at 存 UTC 毫秒，天数由时区换算）。 */
  timeZone: 'Asia/Shanghai',
  growth: {
    enabled: true,
    /** suggest：达标后先入候选，主人确认才生效；auto：达标自动生效。 */
    mode: 'suggest',
    categories: {
      // 口癖 / 语气 / 相处方式（变得快，不用就淡）
      verbal: { halfLifeDays: 14, k: 3 },
      // 兴趣 / 常聊话题
      interest: { halfLifeDays: 30, k: 4 },
      // 自我认知 / 目标（最慢，要够分量证据）
      self: { halfLifeDays: 60, k: 5 },
    },
    thresholds: {
      candidate: 0.2, // S ≥ 0.2 入候选（只在设置页显示“苗头”）
      active: 0.5, // S ≥ 0.5 且满足次数/天数门槛才可生效（当前运行值见设置页 / config.json）
      dormant: 0.3, // 生效后 S < 0.3 转休眠（迟滞带 0.3~0.5）
      retire: 0.1, // S < 0.1 或 90 天无新证据转归档
    },
    activeMinOccurrences: 3, // 生效所需自动证据次数
    activeMinDistinctDays: 2, // 生效所需自动证据跨越天数
    maxAutoEvidencePerDay: 2, // 同一 trait 每日自动正证据基础分量上限 +2
    maxActive: 10, // 生效特质上限
    maxCandidates: 20, // 候选特质上限（多余按 S 淘汰）
    maxAutoPromotePerDay: 1, // 每天自动转正上限
    ownerWeight: 6, // 主人明说的基础分量（锁定不衰减）
    retireNoEvidenceDays: 90, // 无新证据归档天数
    evidenceLimit: 50, // 每个 trait 保留的最近证据流水条数
    tiers: {
      occasionalBelow: 0.65, // S < 0.65 → 偶尔/有点
      strongAt: 0.8, // S ≥ 0.8 → 很明显；中间 → 常常/挺
    },
    budget: {
      maxItems: 6, // 成长块最多注入条数
      maxChars: 260, // 成长块最多字符数
    },
  },
  relationship: {
    enabled: true,
    closeness: {
      halfLifeDays: 60,
      k: 6,
      ownerPriorHeat: 24, // 主人先验热度（24/(24+6)=0.80）
      strangerPriorHeat: 0, // 陌生人先验热度
      floor: 0.1, // 其他人的亲近度地板
      ownerFloor: 0.8, // 主人的亲近度保底
      tiers: {
        strangerBelow: 0.25, // < 0.25 陌生人/点头之交
        friendAt: 0.5, // 0.25~0.5 熟人；0.5~0.7 朋友
        closeAt: 0.7, // 0.7~0.85 亲近的人
        closestAbove: 0.85, // > 0.85 最亲近的人
      },
    },
    warmth: {
      halfLifeDays: 14,
      k: 3,
      ownerPriorPositiveHeat: 6, // 主人先验正热度（6/9≈+0.67）
      strangerPriorPositiveHeat: 0,
      tiers: {
        coldBelow: -0.3, // < -0.3 最近有点僵/在生气
        goodAt: 0.2, // -0.3~0.2 如常；0.2~0.6 聊得挺好
        closeAbove: 0.6, // > 0.6 最近很亲近
      },
    },
    /**
     * 各信号类别对 closeness / warmth 的基础权重（正负号即贡献方向；0 表示该维度不计）。
     * 严重冲突对 closeness 不走这里，由 conflict 规则按“跨天 ≥2 次才 −1/次每日最多一次”另算。
     */
    weights: {
      closeness: {
        quality_time: 1, // 认真聊一场 / 一起做了件事
        self_disclosure: 2, // 对方倾诉私事 / 情绪 / 秘密
        positive_affect: 0.5, // 被夸、被谢、表达喜欢
        playful: 0.3, // 互损玩梗
        owner_friend: 2, // 主人明确说“我们是朋友/关系很好”类强信号
        conflict: 0,
        displeasure: 0,
        apology: 0,
      },
      warmth: {
        quality_time: 0.3, // 一起玩 +0.3
        self_disclosure: 0.5, // 倾诉 +0.5
        positive_affect: 1, // 夸奖 / 谢谢 / 开心 +1
        playful: 0.5, // 玩笑互怼 +0.5
        conflict: -2, // 吵架 / 凶她 −2
        displeasure: -1, // 明显不满 −1
        apology: 1, // 道歉和好 +1（抵负；配置成负数则计入负面热度）
        owner_friend: 0,
      },
    },
    conflict: {
      closenessPenalty: 1, // 跨天 ≥ minDistinctDays 后，每个冲突日对亲近度热度扣 1
      minDistinctDays: 2, // 同一人跨天出现 ≥2 次才扣亲近度
      maxDailyApplications: 1, // 每日最多扣一次
    },
    traits: {
      categories: {
        topic: { halfLifeDays: 30, k: 4, minOccurrences: 3, minDistinctDays: 2 }, // 共同话题
        style: { halfLifeDays: 14, k: 3, minOccurrences: 3, minDistinctDays: 2 }, // 相处方式
        sensitivity: { halfLifeDays: 30, k: 4, minOccurrences: 4, minDistinctDays: 3 }, // 软敏感话题
      },
      thresholds: { candidate: 0.2, active: 0.5, dormant: 0.3, retire: 0.1 },
      tiers: { occasionalBelow: 0.65, strongAt: 0.8 },
      ownerWeight: 6, // 主人明说的关系特质权重
      maxAutoEvidencePerDay: 2, // 同一关系特质每日自动正证据上限
      maxActivePerPerson: 6, // 每人活跃关系特质 ≤ 6
      maxRetainedPerPerson: 40, // 每人保留的关系特质总数 ≤ 40（最弱的先进归档）
      maxInjected: 4, // 注入时最多取 4 条
      retireNoEvidenceDays: 90,
      evidenceLimit: 50,
    },
    evidenceLimit: 50, // 每人 closeness / warmth 各自保留的证据条数
    autoArchiveDays: 120, // 超过 120 天无互动且亲近度 < 0.25 且非主人/未固定 → 归档
    autoArchiveMaxCloseness: 0.25,
    budget: {
      maxChars: 220, // 关系块最多字符数
    },
  },
});

function getPath(obj, path) {
  let cur = obj;
  for (const part of path.split('.')) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[part];
  }
  return cur;
}

function setPath(obj, path, value) {
  const parts = path.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (!isPlainObject(cur[p])) cur[p] = {};
    cur = cur[p];
  }
  cur[parts[parts.length - 1]] = value;
}

/** 只保留默认结构里存在的键，避免把完整插件配置里的无关字段带进来。 */
function pruneToShape(shape, value) {
  if (isPlainObject(shape)) {
    const out = {};
    const src = isPlainObject(value) ? value : {};
    for (const key of Object.keys(shape)) out[key] = pruneToShape(shape[key], src[key]);
    return out;
  }
  return value === undefined ? deepClone(shape) : deepClone(value);
}

// [路径, 最小值, 最大值, 是否整数]
const NUMERIC_RULES = [
  ['growth.categories.verbal.halfLifeDays', 1, 3650, false],
  ['growth.categories.verbal.k', 0.5, 50, false],
  ['growth.categories.interest.halfLifeDays', 1, 3650, false],
  ['growth.categories.interest.k', 0.5, 50, false],
  ['growth.categories.self.halfLifeDays', 1, 3650, false],
  ['growth.categories.self.k', 0.5, 50, false],
  ['growth.thresholds.candidate', 0, 1, false],
  ['growth.thresholds.active', 0, 1, false],
  ['growth.thresholds.dormant', 0, 1, false],
  ['growth.thresholds.retire', 0, 1, false],
  ['growth.activeMinOccurrences', 1, 200, true],
  ['growth.activeMinDistinctDays', 1, 200, true],
  ['growth.maxAutoEvidencePerDay', 1, 200, false],
  ['growth.maxActive', 1, 200, true],
  ['growth.maxCandidates', 1, 200, true],
  ['growth.maxAutoPromotePerDay', 1, 200, true],
  ['growth.ownerWeight', -10, 10, false],
  ['growth.retireNoEvidenceDays', 1, 3650, true],
  ['growth.evidenceLimit', 1, 200, true],
  ['growth.tiers.occasionalBelow', 0, 1, false],
  ['growth.tiers.strongAt', 0, 1, false],
  ['growth.budget.maxItems', 1, 200, true],
  ['growth.budget.maxChars', 0, 2000, true],

  ['relationship.closeness.halfLifeDays', 1, 3650, false],
  ['relationship.closeness.k', 0.5, 50, false],
  ['relationship.closeness.ownerPriorHeat', 0, 10000, false],
  ['relationship.closeness.strangerPriorHeat', 0, 10000, false],
  ['relationship.closeness.floor', 0, 1, false],
  ['relationship.closeness.ownerFloor', 0, 1, false],
  ['relationship.closeness.tiers.strangerBelow', 0, 1, false],
  ['relationship.closeness.tiers.friendAt', 0, 1, false],
  ['relationship.closeness.tiers.closeAt', 0, 1, false],
  ['relationship.closeness.tiers.closestAbove', 0, 1, false],
  ['relationship.warmth.halfLifeDays', 1, 3650, false],
  ['relationship.warmth.k', 0.5, 50, false],
  ['relationship.warmth.ownerPriorPositiveHeat', 0, 10000, false],
  ['relationship.warmth.strangerPriorPositiveHeat', 0, 10000, false],
  ['relationship.warmth.tiers.coldBelow', -1, 1, false],
  ['relationship.warmth.tiers.goodAt', -1, 1, false],
  ['relationship.warmth.tiers.closeAbove', -1, 1, false],
  ['relationship.weights.closeness.quality_time', -10, 10, false],
  ['relationship.weights.closeness.self_disclosure', -10, 10, false],
  ['relationship.weights.closeness.positive_affect', -10, 10, false],
  ['relationship.weights.closeness.playful', -10, 10, false],
  ['relationship.weights.closeness.owner_friend', -10, 10, false],
  ['relationship.weights.closeness.conflict', -10, 10, false],
  ['relationship.weights.closeness.displeasure', -10, 10, false],
  ['relationship.weights.closeness.apology', -10, 10, false],
  ['relationship.weights.warmth.quality_time', -10, 10, false],
  ['relationship.weights.warmth.self_disclosure', -10, 10, false],
  ['relationship.weights.warmth.positive_affect', -10, 10, false],
  ['relationship.weights.warmth.playful', -10, 10, false],
  ['relationship.weights.warmth.conflict', -10, 10, false],
  ['relationship.weights.warmth.displeasure', -10, 10, false],
  ['relationship.weights.warmth.apology', -10, 10, false],
  ['relationship.weights.warmth.owner_friend', -10, 10, false],
  ['relationship.conflict.closenessPenalty', 0, 10, false],
  ['relationship.conflict.minDistinctDays', 1, 200, true],
  ['relationship.conflict.maxDailyApplications', 1, 200, true],
  ['relationship.traits.categories.topic.halfLifeDays', 1, 3650, false],
  ['relationship.traits.categories.topic.k', 0.5, 50, false],
  ['relationship.traits.categories.topic.minOccurrences', 1, 200, true],
  ['relationship.traits.categories.topic.minDistinctDays', 1, 200, true],
  ['relationship.traits.categories.style.halfLifeDays', 1, 3650, false],
  ['relationship.traits.categories.style.k', 0.5, 50, false],
  ['relationship.traits.categories.style.minOccurrences', 1, 200, true],
  ['relationship.traits.categories.style.minDistinctDays', 1, 200, true],
  ['relationship.traits.categories.sensitivity.halfLifeDays', 1, 3650, false],
  ['relationship.traits.categories.sensitivity.k', 0.5, 50, false],
  ['relationship.traits.categories.sensitivity.minOccurrences', 1, 200, true],
  ['relationship.traits.categories.sensitivity.minDistinctDays', 1, 200, true],
  ['relationship.traits.thresholds.candidate', 0, 1, false],
  ['relationship.traits.thresholds.active', 0, 1, false],
  ['relationship.traits.thresholds.dormant', 0, 1, false],
  ['relationship.traits.thresholds.retire', 0, 1, false],
  ['relationship.traits.tiers.occasionalBelow', 0, 1, false],
  ['relationship.traits.tiers.strongAt', 0, 1, false],
  ['relationship.traits.ownerWeight', -10, 10, false],
  ['relationship.traits.maxAutoEvidencePerDay', 1, 200, false],
  ['relationship.traits.maxActivePerPerson', 1, 200, true],
  ['relationship.traits.maxRetainedPerPerson', 1, 200, true],
  ['relationship.traits.maxInjected', 1, 200, true],
  ['relationship.traits.retireNoEvidenceDays', 1, 3650, true],
  ['relationship.traits.evidenceLimit', 1, 200, true],
  ['relationship.evidenceLimit', 1, 200, true],
  ['relationship.autoArchiveDays', 1, 36500, true],
  ['relationship.autoArchiveMaxCloseness', 0, 1, false],
  ['relationship.budget.maxChars', 0, 2000, true],
];

const BOOLEAN_PATHS = ['growth.enabled', 'relationship.enabled'];
const STRING_PATHS = ['ownerName', 'botName'];

// 阈值组内部的大小关系；不满足时整组回退默认值。
const ORDER_GROUPS = [
  {
    path: 'growth.thresholds',
    check: (v) => v.retire < v.dormant && v.dormant < v.active && v.candidate < v.active,
    message: '必须满足 retire < dormant < active 且 candidate < active',
  },
  {
    path: 'growth.tiers',
    check: (v) => v.occasionalBelow < v.strongAt,
    message: '必须满足 occasionalBelow < strongAt',
  },
  {
    path: 'relationship.closeness.tiers',
    check: (v) => v.strangerBelow < v.friendAt && v.friendAt < v.closeAt && v.closeAt < v.closestAbove,
    message: '必须满足 strangerBelow < friendAt < closeAt < closestAbove',
  },
  {
    path: 'relationship.warmth.tiers',
    check: (v) => v.coldBelow < v.goodAt && v.goodAt < v.closeAbove,
    message: '必须满足 coldBelow < goodAt < closeAbove',
  },
  {
    path: 'relationship.traits.thresholds',
    check: (v) => v.retire < v.dormant && v.dormant < v.active && v.candidate < v.active,
    message: '必须满足 retire < dormant < active 且 candidate < active',
  },
  {
    path: 'relationship.traits.tiers',
    check: (v) => v.occasionalBelow < v.strongAt,
    message: '必须满足 occasionalBelow < strongAt',
  },
];

function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || !tz.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

function numericValid(value, min, max, int) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return false;
  if (int && !Number.isInteger(value)) return false;
  return value >= min && value <= max;
}

function describeRule(min, max, int) {
  return `必须是 ${min}~${max} 的${int ? '整数' : '数字'}`;
}

/**
 * 归一化 + 修复：与默认值深合并，单字段非法则回退该字段默认值，
 * 阈值大小关系非法则整组回退默认值；返回只含默认结构的新对象。
 */
export function normalizePersonaParams(override) {
  const raw = isPlainObject(override) ? override : {};
  let merged;
  try {
    merged = deepMerge(PERSONA_DEFAULTS, raw);
  } catch {
    merged = deepMerge(PERSONA_DEFAULTS, {});
  }
  const out = pruneToShape(PERSONA_DEFAULTS, merged);

  for (const [path, min, max, int] of NUMERIC_RULES) {
    if (!numericValid(getPath(out, path), min, max, int)) {
      setPath(out, path, deepClone(getPath(PERSONA_DEFAULTS, path)));
    }
  }
  for (const path of BOOLEAN_PATHS) {
    if (typeof getPath(out, path) !== 'boolean') setPath(out, path, getPath(PERSONA_DEFAULTS, path));
  }
  for (const path of STRING_PATHS) {
    if (typeof getPath(out, path) !== 'string') setPath(out, path, deepClone(getPath(PERSONA_DEFAULTS, path)));
  }
  if (out.growth.mode !== 'suggest' && out.growth.mode !== 'auto') out.growth.mode = PERSONA_DEFAULTS.growth.mode;
  if (!isValidTimeZone(out.timeZone)) out.timeZone = PERSONA_DEFAULTS.timeZone;

  for (const group of ORDER_GROUPS) {
    const value = getPath(out, group.path);
    if (!isPlainObject(value) || !group.check(value)) {
      setPath(out, group.path, deepClone(getPath(PERSONA_DEFAULTS, group.path)));
    }
  }
  return out;
}

/**
 * 设置页保存前校验：不修复，返回全部错误列表。
 * @returns {{ ok: boolean, errors: Array<{ path: string, message: string }> }}
 */
export function validatePersonaConfig(input) {
  const errors = [];
  if (input !== undefined && input !== null && !isPlainObject(input)) {
    return { ok: false, errors: [{ path: '', message: '人设配置必须是一个对象' }] };
  }
  const warp = (input && isPlainObject(input.persona)) ? input.persona : (input || {});
  let merged;
  try {
    merged = deepMerge(PERSONA_DEFAULTS, warp);
  } catch (e) {
    return { ok: false, errors: [{ path: '', message: `配置结构非法：${e.message}` }] };
  }
  for (const [path, min, max, int] of NUMERIC_RULES) {
    const v = getPath(merged, path);
    if (!numericValid(v, min, max, int)) {
      errors.push({ path, message: `${path} ${describeRule(min, max, int)}，当前为 ${JSON.stringify(v)}` });
    }
  }
  for (const path of BOOLEAN_PATHS) {
    if (typeof getPath(merged, path) !== 'boolean') {
      errors.push({ path, message: `${path} 必须是布尔值` });
    }
  }
  for (const path of STRING_PATHS) {
    const v = getPath(merged, path);
    if (typeof v !== 'string') errors.push({ path, message: `${path} 必须是字符串` });
    else if (v.length > 80) errors.push({ path, message: `${path} 不能超过 80 个字符` });
  }
  if (merged?.growth?.mode !== 'suggest' && merged?.growth?.mode !== 'auto') {
    errors.push({ path: 'growth.mode', message: 'growth.mode 只能是 suggest 或 auto' });
  }
  if (typeof merged?.timeZone !== 'string' || !isValidTimeZone(merged.timeZone)) {
    errors.push({ path: 'timeZone', message: `timeZone 不是合法时区：${JSON.stringify(merged?.timeZone)}` });
  }
  for (const group of ORDER_GROUPS) {
    const v = getPath(merged, group.path);
    if (isPlainObject(v) && Object.values(v).every((x) => typeof x === 'number') && !group.check(v)) {
      errors.push({ path: group.path, message: `${group.path} ${group.message}` });
    }
  }
  return { ok: errors.length === 0, errors };
}

/** 把“完整插件配置”或“persona 子对象”统一取成 persona 原始配置对象。 */
export function pickPersonaConfig(rawConfig) {
  if (!isPlainObject(rawConfig)) return {};
  if (isPlainObject(rawConfig.persona)) return rawConfig.persona;
  return rawConfig;
}

/** 导出默认值的可编辑副本（给设置页“恢复默认”用）。 */
export function clonePersonaDefaults() {
  return deepClone(PERSONA_DEFAULTS);
}

export { NUMERIC_RULES, ORDER_GROUPS };
