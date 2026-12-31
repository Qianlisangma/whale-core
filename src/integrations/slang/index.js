// 黑话学习集成入口。
export { SLANG_DEFAULTS } from './defaults.js';
export { createSlangLearner } from './service.js';
export {
  extractDefinitions,
  compilePatterns,
  normalizeCustomDefinitions,
  mergeDefinitionLists,
  cleanTerm,
  cleanMeaning,
  sanitizeSlangText,
  slangTermKey,
  clipCodepoints,
} from './extract.js';
