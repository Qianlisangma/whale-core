// B站视频评分系统：她的主观四维评分 + 喜好契合度 → 0~20 总分 → 评论/推荐/动态档位。
//
// 数学模型（所有参数来自 bili.scoring，可在设置中改）：
//   1) 主观分 taste = 2 × Σ(wᵢ·rᵢ) / Σwᵢ       （rᵢ∈[0,10]，结果映射到 0~20）
//      四个维度：quality 内容质量 / interest 兴趣共鸣 / emotion 情绪价值 / novelty 新鲜感
//   2) 喜好契合 raw = Σ(命中喜欢的权重×匹配度) − dislikePenalty × Σ(命中讨厌的权重×匹配度)
//      affinity = clamp(affinityBase + affinityGain × raw, 0, 20)
//      匹配度：整个词命中=1；复合词只命中一个分段=0.6；每个词只计一次。
//   3) 总分 score = (1 − affinityBlend) × taste + affinityBlend × affinity
//      默认 0.75 / 0.25：她自己的判断占大头，喜好在选片和评分里持续施加温和影响。
//   4) 档位是严格大于阈值（“超过”）：
//        score > commentThreshold   → 评论一条
//        score > recommendThreshold → 私信推荐给主人（同时已触发评论）
//        score > dynamicThreshold   → 发 B 站动态推荐（同时触发以上两档）
// 阈值会规范化成 comment ≤ recommend ≤ dynamic，避免“很高档比中档还低”的错位。
import { BILI_DEFAULTS } from './defaults.js';

export const RATING_KEYS = Object.freeze(['quality', 'interest', 'emotion', 'novelty']);
export const RATING_LABELS = Object.freeze({ quality: '内容质量', interest: '兴趣共鸣', emotion: '情绪价值', novelty: '新鲜感' });

export function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

export function clampNum(value, min, max, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function normalizeScoringConfig(raw = {}) {
  const d = BILI_DEFAULTS.scoring;
  const s = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const commentThreshold = round2(clampNum(s.commentThreshold, 0, 20, d.commentThreshold));
  const recommendThreshold = round2(Math.max(commentThreshold, clampNum(s.recommendThreshold, 0, 20, Math.max(commentThreshold, d.recommendThreshold))));
  const dynamicThreshold = round2(Math.max(recommendThreshold, clampNum(s.dynamicThreshold, 0, 20, Math.max(recommendThreshold, d.dynamicThreshold))));
  return {
    enabled: s.enabled !== false,
    weightQuality: clampNum(s.weightQuality, 0, 10, d.weightQuality),
    weightInterest: clampNum(s.weightInterest, 0, 10, d.weightInterest),
    weightEmotion: clampNum(s.weightEmotion, 0, 10, d.weightEmotion),
    weightNovelty: clampNum(s.weightNovelty, 0, 10, d.weightNovelty),
    affinityBlend: clampNum(s.affinityBlend, 0, 1, d.affinityBlend),
    affinityBase: clampNum(s.affinityBase, 0, 20, d.affinityBase),
    affinityGain: clampNum(s.affinityGain, 0, 10, d.affinityGain),
    dislikePenalty: clampNum(s.dislikePenalty, 0, 10, d.dislikePenalty),
    commentThreshold,
    recommendThreshold,
    dynamicThreshold,
  };
}

/**
 * 校验四维评分。每个维度 0~10（可小数）；四项都要给，缺一项返回明确错误。
 * @returns {{ok:true,ratings:object}|{ok:false,code:string,error:string,missing?:string[]}}
 */
export function validateRatings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, code: 'BILI_RATINGS_REQUIRED', error: '评分需要 ratings 对象：quality / interest / emotion / novelty 各 0~10 分' };
  }
  const missing = [];
  const out = {};
  for (const key of RATING_KEYS) {
    const raw = input[key];
    if (raw === undefined || raw === null || raw === '') { missing.push(key); continue; }
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0 || n > 10) {
      return { ok: false, code: 'BILI_INVALID_RATING', error: `${RATING_LABELS[key]}（${key}）必须是 0~10 的数字` };
    }
    out[key] = Math.round(n * 100) / 100;
  }
  if (missing.length) {
    return { ok: false, code: 'BILI_RATINGS_INCOMPLETE', error: `还缺评分维度：${missing.join('、')}（每个 0~10 分）`, missing };
  }
  return { ok: true, ratings: out };
}

function weightsOf(cfg) {
  const s = cfg.scoring;
  return { quality: s.weightQuality, interest: s.weightInterest, emotion: s.weightEmotion, novelty: s.weightNovelty };
}

/** 她的主观四维评分 → 0~20。 */
export function tasteScore(ratings, cfg) {
  const w = weightsOf(cfg);
  let sumW = 0;
  let sum = 0;
  for (const key of RATING_KEYS) {
    const wi = Math.max(0, Number(w[key]) || 0);
    sumW += wi;
    sum += wi * Number(ratings[key] || 0);
  }
  if (sumW <= 0) return 0;
  return Math.min(20, Math.max(0, 2 * sum / sumW));
}

function normText(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
}

function latinBoundaryHit(text, token) {
  let from = 0;
  while (from <= text.length - token.length) {
    const i = text.indexOf(token, from);
    if (i < 0) return false;
    const before = i > 0 ? text[i - 1] : '';
    const after = text[i + token.length] ?? '';
    if (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)) return true;
    from = i + 1;
  }
  return false;
}

function tokenHit(text, token) {
  if (!token) return false;
  if (/^[a-z0-9][a-z0-9+#._-]*$/.test(token)) return latinBoundaryHit(text, token);
  return text.includes(token);
}

/** 单个偏好词对文本的匹配度：整词 1.0；仅命中复合词分段 0.6；没命中 0。 */
export function matchStrength(textNorm, label) {
  const whole = normText(label).trim();
  if (!whole) return 0;
  if (tokenHit(textNorm, whole)) return 1;
  if (/[\s·,，、/|+]+/.test(whole)) {
    const parts = whole.split(/[\s·,，、/|+]+/).map((x) => x.trim()).filter((x) => x && (x.length >= 2 || /[^\x00-\x7F]/.test(x)));
    if (parts.some((p) => tokenHit(textNorm, p))) return 0.6;
  }
  return 0;
}

/** 喜好契合度：0~20，10 为中性。 */
export function affinityForText(text, profile, cfg) {
  const s = cfg.scoring;
  const t = normText(text);
  const likeHits = [];
  const dislikeHits = [];
  let likeSum = 0;
  let dislikeSum = 0;
  for (const item of profile?.likes || []) {
    const strength = matchStrength(t, item.label);
    if (strength > 0) {
      const contribution = Number(item.weight || 0) * strength;
      likeSum += contribution;
      likeHits.push({ label: item.label, weight: item.weight, strength, contribution: round2(contribution), sources: item.sources || [] });
    }
  }
  for (const item of profile?.dislikes || []) {
    const strength = matchStrength(t, item.label);
    if (strength > 0) {
      const contribution = Number(item.weight || 0) * strength;
      dislikeSum += contribution;
      dislikeHits.push({ label: item.label, weight: item.weight, strength, contribution: round2(contribution), sources: item.sources || [] });
    }
  }
  const raw = likeSum - s.dislikePenalty * dislikeSum;
  const score = Math.min(20, Math.max(0, s.affinityBase + s.affinityGain * raw));
  return { score: round2(score), raw: Math.round(raw * 1000) / 1000, likeHits, dislikeHits, likeSum: round2(likeSum), dislikeSum: round2(dislikeSum) };
}

export function tiersForScore(score, cfg) {
  const s = cfg.scoring;
  if (!s.enabled) return { comment: false, recommend: false, dynamic: false, highest: 'none' };
  const n = Number(score);
  const comment = n > s.commentThreshold;
  const recommend = n > s.recommendThreshold;
  const dynamic = n > s.dynamicThreshold;
  return { comment, recommend, dynamic, highest: dynamic ? 'dynamic' : recommend ? 'recommend' : comment ? 'comment' : 'none' };
}

/** 完整评分：ratings + 视频文本（标题/简介/分区）+ 有效喜好向量 + 配置。 */
export function scoreVideo({ ratings, text = '', profile = { likes: [], dislikes: [] }, cfg = {} } = {}) {
  const check = validateRatings(ratings);
  if (!check.ok) return check;
  const s = normalizeScoringConfig(cfg.scoring || {});
  const taste = tasteScore(check.ratings, { scoring: s });
  const affinity = affinityForText(text, profile, { scoring: s });
  const finalRaw = (1 - s.affinityBlend) * taste + s.affinityBlend * affinity.score;
  const score = round2(Math.min(20, Math.max(0, finalRaw)));
  const tiers = tiersForScore(score, { scoring: s });
  return {
    ok: true,
    score,
    tasteScore: round2(taste),
    affinityScore: affinity.score,
    ratings: check.ratings,
    affinity: { raw: affinity.raw, likeSum: affinity.likeSum, dislikeSum: affinity.dislikeSum, likes: affinity.likeHits, dislikes: affinity.dislikeHits },
    weights: weightsOf({ scoring: s }),
    formula: { affinityBlend: s.affinityBlend, tasteShare: round2(1 - s.affinityBlend), affinityShare: s.affinityBlend },
    thresholds: { comment: s.commentThreshold, recommend: s.recommendThreshold, dynamic: s.dynamicThreshold },
    tiers,
  };
}

export default scoreVideo;
