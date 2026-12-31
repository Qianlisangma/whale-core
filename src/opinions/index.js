// 意见箱模块公共出口：配置默认值、建表、提交/通知/管理/记忆写入服务、定时反思唤醒器。
export {
  OPINION_DEFAULTS,
  resolveOpinionConfig,
  normalizeOpinionConfig,
} from './defaults.js';

export {
  ensureOpinionSchema,
  OPINION_STATUSES,
  OPEN_STATUSES,
  CLOSED_STATUSES,
  NOTIFY_STATUSES,
  OPINION_CATEGORIES,
  OPINION_SOURCES,
  REFLECT_RUN_STATUSES,
  REFLECT_TRIGGERS,
} from './schema.js';

export {
  createOpinionService,
  OpinionError,
  TIER_LABELS,
  STATUS_LABELS,
  containsSensitive,
  redactText,
  normalizeFingerprintText,
  computeFingerprint,
} from './service.js';

export {
  createOpinionReflector,
  buildReflectionPrompt,
  computeNextRunAt,
  parseActiveHours,
  isWithinActiveHours,
} from './reflect.js';
