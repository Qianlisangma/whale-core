// 日记模块默认设置与归一化（键名与 whale-core-diary.md §8 一致）。
//
// 说明：
// - 本模块自包含，不直接改 src/config.js；集成层把 DIARY_DEFAULTS 挂到 config.diary 下即可
//   （例如 DEFAULTS.diary = DIARY_DEFAULTS，或运行时用 normalizeDiarySettings 兜底）。
// - dir 为空串表示“用 paths.diaryDir（默认 <dataDir>/diary，dataDir 默认 ~/.dsh/whale-core）”。
// - provider / model 为空串表示“用插件默认模型”；maxTokens=0 表示不设上限。
// - 兼容别名：tz → timeZone、maxDays → catchUpMaxDays、maxContinue → continueMaxTimes。
import { deepMerge, isPlainObject } from '../util.js';

export const DIARY_DEFAULTS = Object.freeze({
  // 总开关
  enabled: true,
  // 每天写日记的时间（HH:MM，配合 timeZone 判定）
  time: '23:00',
  // 日期与 23:00 判定使用的时区（IANA 名称）
  timeZone: 'Asia/Shanghai',
  // 保存文件夹；空串 = 使用 paths.diaryDir
  dir: '',
  // 日记专用模型；空串 = 由 LLM adapter 使用插件默认模型
  provider: '',
  model: '',
  // 采样与输出上限（maxTokens=0 表示不设上限，由模型/提供方决定）
  temperature: 0.7,
  maxTokens: 0,
  // 写作时是否附上成长层
  includeGrowth: true,
  // 当天会话接续摘要是否作为素材（传给 materials provider 的 ctx）
  includeWorkingMemory: true,
  // 当天没有任何素材时：true 写简短安静日记；false 跳过（skipped_empty）
  writeEmptyDay: true,
  // 启动补写
  catchUp: true,
  catchUpMaxDays: 3,
  // 已存在同名文件时的默认策略：skip / append / overwrite
  onExists: 'skip',
  // 当天素材包上限（字符数，超出由服务截断并注明）
  dayMaterialsMaxChars: 30000,
  // 模型输出被截断（finish_reason=length 或无结束标点）时是否自动续写，及最多续写次数
  continueOnTruncate: true,
  continueMaxTimes: 3,
  // 模型调用失败（抛错/空输出）时的额外重试次数（总尝试次数 = 1 + retries）
  retries: 2,
});

export const ON_EXISTS_VALUES = Object.freeze(['skip', 'append', 'overwrite']);

function toBool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

function toNonNegInt(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.trunc(n));
}

/** 校验 IANA 时区是否可用。 */
export function isValidTimeZone(timeZone) {
  if (typeof timeZone !== 'string' || !timeZone.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timeZone.trim() });
    return true;
  } catch {
    return false;
  }
}

/** 归一化 HH:MM；非法值回退到 fallback（默认 23:00）。 */
export function normalizeTimeText(value, fallback = '23:00') {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim());
  if (!m) return fallback;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return fallback;
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

/**
 * 把任意（可能不完整/非法的）diary 配置段归一化成完整设置。
 * 不修改传入对象；未知键原样保留（方便上层透传）。
 */
export function normalizeDiarySettings(raw = {}) {
  const input = isPlainObject(raw) ? { ...raw } : {};
  // 别名：仅在正式键缺省时生效
  if (input.timeZone === undefined && input.tz !== undefined) input.timeZone = input.tz;
  if (input.catchUpMaxDays === undefined && input.maxDays !== undefined) input.catchUpMaxDays = input.maxDays;
  if (input.continueMaxTimes === undefined && input.maxContinue !== undefined) input.continueMaxTimes = input.maxContinue;
  if (input.continueMaxTimes === undefined && input.continueTimes !== undefined) input.continueMaxTimes = input.continueTimes;
  // 兼容把 continueOnTruncate 直接写成数字（续写次数）的调用方
  if (typeof input.continueOnTruncate === 'number' && input.continueMaxTimes === undefined) {
    input.continueMaxTimes = input.continueOnTruncate;
    input.continueOnTruncate = input.continueOnTruncate > 0;
  }

  const s = deepMerge(DIARY_DEFAULTS, input);

  s.enabled = toBool(s.enabled, DIARY_DEFAULTS.enabled);
  s.time = normalizeTimeText(s.time, DIARY_DEFAULTS.time);
  s.timeZone = isValidTimeZone(s.timeZone) ? String(s.timeZone).trim() : DIARY_DEFAULTS.timeZone;
  s.dir = typeof s.dir === 'string' ? s.dir.trim() : '';
  s.provider = typeof s.provider === 'string' ? s.provider.trim() : '';
  s.model = typeof s.model === 'string' ? s.model.trim() : '';

  const temperature = s.temperature === null || s.temperature === '' ? NaN : Number(s.temperature);
  s.temperature = Number.isFinite(temperature)
    ? Math.min(2, Math.max(0, temperature))
    : DIARY_DEFAULTS.temperature;

  s.maxTokens = toNonNegInt(s.maxTokens, DIARY_DEFAULTS.maxTokens);
  s.includeGrowth = toBool(s.includeGrowth, DIARY_DEFAULTS.includeGrowth);
  s.includeWorkingMemory = toBool(s.includeWorkingMemory, DIARY_DEFAULTS.includeWorkingMemory);
  s.writeEmptyDay = toBool(s.writeEmptyDay, DIARY_DEFAULTS.writeEmptyDay);
  s.catchUp = toBool(s.catchUp, DIARY_DEFAULTS.catchUp);
  s.catchUpMaxDays = toNonNegInt(s.catchUpMaxDays, DIARY_DEFAULTS.catchUpMaxDays);

  const onExists = String(s.onExists ?? '').trim().toLowerCase();
  s.onExists = ON_EXISTS_VALUES.includes(onExists) ? onExists : DIARY_DEFAULTS.onExists;

  // 素材上限必须 >= 1，否则回退默认值
  const dm = Number(s.dayMaterialsMaxChars);
  s.dayMaterialsMaxChars = Number.isFinite(dm) && dm >= 1
    ? Math.trunc(dm)
    : DIARY_DEFAULTS.dayMaterialsMaxChars;

  s.continueOnTruncate = toBool(s.continueOnTruncate, DIARY_DEFAULTS.continueOnTruncate);
  s.continueMaxTimes = toNonNegInt(s.continueMaxTimes, DIARY_DEFAULTS.continueMaxTimes);
  s.retries = toNonNegInt(s.retries, DIARY_DEFAULTS.retries);

  return s;
}
