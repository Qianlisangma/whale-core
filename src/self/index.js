export { SELF_DEFAULTS, normalizeSelfSettings } from './defaults.js';
export { ensureSelfSchema } from './schema.js';
export { createSelfService } from './service.js';
export {
  SELF_SECTIONS, EDITABLE_SECTIONS, parseProfileSections, composeSelfExcerpt,
  composeStateLine, composeBlockText, composeWakeBlock, composePublicBlock,
  REFLECT_SYSTEM_PROMPT, BOOTSTRAP_SYSTEM_PROMPT, BOOTSTRAP_TASK_PROMPT,
} from './prompt.js';
export { parseModelJson, validateReflection } from './reflect.js';
