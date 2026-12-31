// 鲸小汐核心 · 公共导出（核心库，不含 DSH 宿主代码）
export * from './constants.js';
export * from './paths.js';
export * from './config.js';
export * from './logger.js';
export * from './http.js';
export * from './runtime.js';
export * from './bridge-server.mjs';

// 记忆 / 人设 / 日记 / 意见箱
export { createMemoryService, MemoryError } from './memory/service.js';
export * from './memory/defaults.js';
export { createPersonaService } from './persona/index.js';
export { createDiaryService } from './diary/service.js';
export * from './opinions/index.js';

// 平台模块
export {
  createQzoneModule, createSpaceEngine, QZONE_DEFAULTS, normalizeConfig as normalizeQzoneConfig, createSnowLumaPort,
} from './integrations/qzone/index.js';
export {
  createQqModule, createSnowLumaGateway, QQ_DEFAULTS, normalizeQqConfig, normalizeIncoming,
  QQ_TOOL_NAMES, QQ_TOOL_SCHEMAS, QQ_TOOL_FULL_NAMES,
} from './integrations/qq/index.js';
export {
  createBiliModule, BILI_DEFAULTS, normalizeBiliConfig, loadBiliConfig, createBiliTools, createBiliScheduler,
} from './integrations/bili/index.js';

// 设置
export { createSettingsManager } from './settings/service.js';
