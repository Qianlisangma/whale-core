// 表情包集成入口。
export { STICKERS_DEFAULTS, STICKER_EMOTIONS } from './defaults.js';
export { createStickerService } from './service.js';
export {
  EMOTION_KEYS,
  EMOTION_LABELS,
  EMOTION_NEIGHBORS,
  sanitizeStickerText,
  normalizeEmotionKey,
  isStickerEmotion,
  emotionLabel,
  parseStickerNumber,
  detectEmotions,
  tokenize,
  encodeText,
  stickerSearchText,
  stickerVector,
  clearStickerVectorCache,
  inferStickerMeta,
  ensureStickerIndex,
  rankStickers,
  buildStickerMatchHint,
  stickerUrlKey,
} from './semantics.js';
