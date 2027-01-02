// 自我层（数字生命）默认配置与归一化。
// 集成层把 SELF_DEFAULTS 挂到 config.self 下；服务每次读取 config.self 实时归一化。
import { deepMerge, isPlainObject } from '../util.js';
import { isValidTimeZone, normalizeTimeText } from '../diary/defaults.js';

export const SELF_DEFAULTS = Object.freeze({
  // 总开关：关闭后不注入、不自省，已有数据保留
  enabled: false,
  // 演练：自省照跑、结果只写 self_reflect_runs，不落 profile/state
  dryRun: true,
  // 是否把自我块注入对话上下文
  inject: true,
  // 是否在“重新醒来”时注入醒来包
  wakeBlock: true,
  // 常驻块 / 节选 / 状态行的字符预算
  blockMaxChars: 320,
  excerptChars: 200,
  stateMaxChars: 110,
  wakeBlockMaxChars: 400,
  wakeExcerptChars: 220,
  // 距上次开口超过这么久，就算“重新醒来”
  wakeGapHours: 6,
  // 对外场景（群聊/空间/B站）只给公开节选；'none' 则什么都不给
  publicScene: 'excerpt',
  reflect: Object.freeze({
    enabled: true,
    time: '23:40',
    timeZone: 'Asia/Shanghai',
    provider: '',
    model: '',
    temperature: 0.6,
    maxTokens: 3000,
    retries: 2,
    catchUpMaxDays: 2,
    // 《我是谁》全文上限与单段改写上限
    profileMaxChars: 600,
    revisionAfterMaxChars: 160,
    // 修订冷却：全局 / 同一段
    revisionCooldownDays: 7,
    sectionCooldownDays: 14,
    // 心愿单活跃上限
    intentionsActiveMax: 3,
    // 自省素材总长上限
    materialsMaxChars: 3000,
    // 是否把日记当参考素材（口气样本 / 自省素材）。默认开；某次生成不想用时可传 useDiary:false
    useDiary: true,
    // 输出字段长度上限
    moodMaxChars: 12,
    moodWhyMaxChars: 60,
    focusMaxItems: 2,
    focusMaxChars: 40,
    unsentMaxChars: 40,
    intentionTitleMaxChars: 40,
    intentionWhyMaxChars: 80,
  }),
  purpose: Object.freeze({
    ownSource: false,
    minAgeHours: 6,
    priority: 45,
    unsentPriority: 30,
    unsentMinAgeHours: 8,
  }),
});

function toBool(v, fallback) {
  return typeof v === 'boolean' ? v : fallback;
}

function toNum(v, fallback, min, max) {
  const n = v === null || v === '' || v === undefined ? NaN : Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function toInt(v, fallback, min, max) {
  const n = toNum(v, fallback, min, max);
  return Math.trunc(n);
}

/** 把任意输入归一化成完整的 self 设置；不改传入对象。 */
export function normalizeSelfSettings(raw = {}) {
  const input = isPlainObject(raw) ? raw : {};
  const s = deepMerge(SELF_DEFAULTS, input);

  s.enabled = toBool(s.enabled, SELF_DEFAULTS.enabled);
  s.dryRun = toBool(s.dryRun, SELF_DEFAULTS.dryRun);
  s.inject = toBool(s.inject, SELF_DEFAULTS.inject);
  s.wakeBlock = toBool(s.wakeBlock, SELF_DEFAULTS.wakeBlock);

  s.blockMaxChars = toInt(s.blockMaxChars, SELF_DEFAULTS.blockMaxChars, 80, 2000);
  s.excerptChars = toInt(s.excerptChars, SELF_DEFAULTS.excerptChars, 20, 600);
  s.stateMaxChars = toInt(s.stateMaxChars, SELF_DEFAULTS.stateMaxChars, 20, 400);
  s.wakeBlockMaxChars = toInt(s.wakeBlockMaxChars, SELF_DEFAULTS.wakeBlockMaxChars, 120, 2000);
  s.wakeExcerptChars = toInt(s.wakeExcerptChars, SELF_DEFAULTS.wakeExcerptChars, 20, 600);
  s.wakeGapHours = toNum(s.wakeGapHours, SELF_DEFAULTS.wakeGapHours, 0.5, 72);

  s.publicScene = s.publicScene === 'none' ? 'none' : 'excerpt';

  const r = isPlainObject(s.reflect) ? s.reflect : {};
  const rd = SELF_DEFAULTS.reflect;
  s.reflect = {
    enabled: toBool(r.enabled, rd.enabled),
    time: normalizeTimeText(r.time, rd.time),
    timeZone: isValidTimeZone(r.timeZone) ? String(r.timeZone).trim() : rd.timeZone,
    provider: typeof r.provider === 'string' ? r.provider.trim() : '',
    model: typeof r.model === 'string' ? r.model.trim() : '',
    temperature: toNum(r.temperature, rd.temperature, 0, 2),
    maxTokens: toInt(r.maxTokens, rd.maxTokens, 200, 8000),
    retries: toInt(r.retries, rd.retries, 0, 10),
    catchUpMaxDays: toInt(r.catchUpMaxDays, rd.catchUpMaxDays, 0, 30),
    profileMaxChars: toInt(r.profileMaxChars, rd.profileMaxChars, 200, 2000),
    revisionAfterMaxChars: toInt(r.revisionAfterMaxChars, rd.revisionAfterMaxChars, 20, 600),
    revisionCooldownDays: toInt(r.revisionCooldownDays, rd.revisionCooldownDays, 0, 365),
    sectionCooldownDays: toInt(r.sectionCooldownDays, rd.sectionCooldownDays, 0, 365),
    intentionsActiveMax: toInt(r.intentionsActiveMax, rd.intentionsActiveMax, 0, 10),
    materialsMaxChars: toInt(r.materialsMaxChars, rd.materialsMaxChars, 500, 30000),
    useDiary: toBool(r.useDiary, rd.useDiary),
    moodMaxChars: toInt(r.moodMaxChars, rd.moodMaxChars, 2, 40),
    moodWhyMaxChars: toInt(r.moodWhyMaxChars, rd.moodWhyMaxChars, 10, 200),
    focusMaxItems: toInt(r.focusMaxItems, rd.focusMaxItems, 0, 5),
    focusMaxChars: toInt(r.focusMaxChars, rd.focusMaxChars, 5, 120),
    unsentMaxChars: toInt(r.unsentMaxChars, rd.unsentMaxChars, 5, 200),
    intentionTitleMaxChars: toInt(r.intentionTitleMaxChars, rd.intentionTitleMaxChars, 5, 120),
    intentionWhyMaxChars: toInt(r.intentionWhyMaxChars, rd.intentionWhyMaxChars, 10, 300),
  };

  const p = isPlainObject(s.purpose) ? s.purpose : {};
  const pd = SELF_DEFAULTS.purpose;
  s.purpose = {
    ownSource: toBool(p.ownSource, pd.ownSource),
    minAgeHours: toNum(p.minAgeHours, pd.minAgeHours, 0, 720),
    priority: toNum(p.priority, pd.priority, 0, 100),
    unsentPriority: toNum(p.unsentPriority, pd.unsentPriority, 0, 100),
    unsentMinAgeHours: toNum(p.unsentMinAgeHours, pd.unsentMinAgeHours, 0, 720),
  };

  return s;
}
