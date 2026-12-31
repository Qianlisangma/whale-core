// 鲸小汐核心 · 人设成长与关系层入口。
export { PERSONA_DEFAULTS, normalizePersonaParams, validatePersonaConfig, pickPersonaConfig, clonePersonaDefaults } from './defaults.js';
export { ensurePersonaSchema, PERSONA_TABLES, PERSONA_SCHEMA_VERSION } from './schema.js';
export { createPersonaService, PersonaError } from './service.js';
export {
  PERSONA_DOCS, PERSONA_DOC_KINDS, PERSONA_DOC_MAX_CHARS, PERSONA_DOC_BACKUP_KEEP,
  PersonaDocError, createPersonaDocStore, readPersonaDocContent, resolvePersonaVariables,
  renderPersonaTemplate, backupStamp, PERSONA_VARIABLES,
} from './docs.js';
export {
  DAY_MS, decayFactor, strengthFromHeat, contributionOf, heatBreakdown, computeHeat, warmthFromHeat,
} from './math.js';
export {
  GROWTH_CATEGORY_LABELS, REL_TRAIT_KIND_LABELS,
  resolveGrowthCategory, resolveRelCategory, resolveRelTraitKind,
  growthStrengthWord, closenessTierLabel, warmthTierLabel,
} from './helpers.js';
