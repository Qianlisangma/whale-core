// 表情包模块默认配置。所有键都可由 config.stickers（或直接传模块配置）覆盖。
//
// 说明：
// - emotions / emotionNeighbors 可在设置里整体替换，语义层会按新词表工作。
import { STICKER_EMOTIONS, EMOTION_NEIGHBORS } from './semantics.js';

export { STICKER_EMOTIONS };

export const STICKERS_DEFAULTS = Object.freeze({
  // 总开关：关闭后 QQ 侧不会主动用表情（searchByText 返回空），目录管理仍可用
  enabled: true,
  // 表情目录文件（相对 dataDir）
  catalogFile: 'state/stickers.json',
  // 目录容量上限
  maxCatalog: 2000,
  // 读取/新增/更新时自动补编号、情绪、内容描述兜底（显式标注永远优先）
  autoSemantics: true,
  maxNo: 9999,
  // 没有明显情绪时的兜底类别（需存在于 emotions 中）
  defaultEmotion: 'neutral',
  // 文本字段长度上限（desc/localNote/content/usage 等）
  maxTextLength: 200,
  // 目录损坏时是否先把原文件另存为 .corrupt-<时间戳> 再重建
  corruptBackup: true,
  // 情绪分类表（key 稳定英文，label 中文，words 识别词）
  emotions: STICKER_EMOTIONS,
  // 相邻情绪关系（只影响“情绪相近”的部分分）
  emotionNeighbors: EMOTION_NEIGHBORS,
  // 语境匹配参数
  match: Object.freeze({
    topK: 3,
    minScore: 0.34,
    strongScore: 0.55,
    searchMax: 5,
  }),
  // searchByText 的字面直配加权：命中关键词/标签/描述/情绪标签时保底分数与加分
  searchDirectFloor: 0.55,
  searchDirectBoost: 0.08,
});
