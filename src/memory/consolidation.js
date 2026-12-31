// 睡眠整理（Sleep Consolidation）：把零碎 episode 归纳成摘要、合并重复 fact/槽位、
// 挑出 anchor 候选、给 overdue/stale 约定打标、清理过期候选。只归纳/合并/标记，不物理删原文，
// 每次 run 有 op 快照、memory_revisions 与整体 rollback。纯 Node 24、ESM、零第三方依赖。
import { transaction, getMeta, setMeta } from '../db.js';
import { parseMemoryRow } from './core-utils.js';
import { blobToFloats, cosineSimilarity } from './search.js';
import {
  newId, hashText, clamp, safeJsonParse, toJson, tokenize, normalizeAlias, formatDateTime,
  isPlainObject,
} from '../util.js';
import { memoryConfig } from './defaults.js';
import { CONSOLIDATION_PROMPT_VERSION, buildClusterPrompt } from './consolidation-prompts.js';

export class ConsolidationError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'ConsolidationError';
    this.code = code;
  }
}

const DAY_MS = 86400000;
const META_SCHEDULE_DAY = 'consolidation:last_schedule_day';
const ROLLBACK_TABLES = new Set(['memories', 'owner_profile_slots', 'review_queue']);
const TRIGGERS = new Set(['manual', 'scheduled', 'threshold']);
/** 写入钩子自动销账时写入的 resolution_note 前缀（见 gaps.autoResolveForMemory）；回滚只撤销这一类自动销账。 */
const AUTO_RESOLVED_NOTE_PREFIX = '由新记忆自动匹配';

/** 确保睡眠整理自己的辅助表存在（不改 schema.js；幂等）。 */
function ensureConsolidationSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS consolidation_runs (
      run_id TEXT PRIMARY KEY,
      started_at INTEGER,
      finished_at INTEGER,
      status TEXT DEFAULT 'running',
      dry_run INTEGER NOT NULL DEFAULT 0,
      model TEXT,
      ops_count INTEGER DEFAULT 0,
      merged INTEGER DEFAULT 0,
      summarized INTEGER DEFAULT 0,
      archived INTEGER DEFAULT 0,
      rolled_back_at INTEGER,
      report_json TEXT NOT NULL DEFAULT '{}',
      error TEXT
    );
    CREATE TABLE IF NOT EXISTS consolidation_ops (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      op_type TEXT NOT NULL,
      source_ids_json TEXT NOT NULL DEFAULT '[]',
      target_id TEXT,
      decision TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      model_verdict TEXT,
      before_json TEXT,
      after_json TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_consolidation_ops_run ON consolidation_ops(run_id, created_at);
    CREATE TABLE IF NOT EXISTS sleep_reports (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      at INTEGER NOT NULL,
      text TEXT NOT NULL DEFAULT '',
      stats_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS idx_sleep_reports_run ON sleep_reports(run_id, at);
  `);
}

// ── 时区 / 每日调度时间（零依赖，基于 Intl）─────────────────────────────
const pad2 = (n) => String(n).padStart(2, '0');

function getZonedParts(ms, timeZone = 'Asia/Shanghai') {
  let fmt;
  try {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
  } catch {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
  }
  const parts = {};
  for (const p of fmt.formatToParts(new Date(ms))) if (p.type !== 'literal') parts[p.type] = Number(p.value);
  return { year: parts.year, month: parts.month, day: parts.day, hour: parts.hour % 24, minute: parts.minute, second: parts.second };
}

function zoneOffsetMs(ms, timeZone) {
  const p = getZonedParts(ms, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

function zonedTimeToMs({ year, month, day, hour = 0, minute = 0, second = 0 }, timeZone) {
  const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  let ms = wallAsUtc - zoneOffsetMs(wallAsUtc, timeZone);
  const ms2 = wallAsUtc - zoneOffsetMs(ms, timeZone);
  if (ms2 !== ms) ms = wallAsUtc - zoneOffsetMs(ms2, timeZone);
  return ms;
}

function dateKeyInZone(ms, timeZone) {
  const p = getZonedParts(ms, timeZone);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
}

function addDaysKey(key, days) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!m) return key;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

function parseTimeText(text) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text || '').trim());
  if (!m) return { hour: 4, minute: 30 };
  const hour = Math.min(23, Math.max(0, Number(m[1])));
  const minute = Math.min(59, Math.max(0, Number(m[2])));
  return { hour, minute };
}

function scheduledMsForDateKey(key, timeText, timeZone) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!m) return NaN;
  const { hour, minute } = parseTimeText(timeText);
  return zonedTimeToMs({ year: Number(m[1]), month: Number(m[2]), day: Number(m[3]), hour, minute, second: 0 }, timeZone);
}

function nextDailyMs(nowV, timeText, timeZone) {
  const today = dateKeyInZone(nowV, timeZone);
  const todayTarget = scheduledMsForDateKey(today, timeText, timeZone);
  if (Number.isFinite(todayTarget) && todayTarget > nowV) return todayTarget;
  return scheduledMsForDateKey(addDaysKey(today, 1), timeText, timeZone);
}

// ── 相似度辅助（无向量时用分词 Jaccard 近似 cosine）───────────────────────
function jaccard(a, b) {
  if (!a || !b || !a.size || !b.size) return 0;
  let inter = 0;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const x of small) if (big.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

function applySynonyms(text, synonyms) {
  let s = String(text ?? '');
  const keys = Object.keys(synonyms || {}).filter(Boolean).sort((a, b) => b.length - a.length);
  for (const k of keys) {
    const v = String(synonyms[k] ?? '');
    if (v && s.includes(k)) s = s.split(k).join(v);
  }
  return s;
}

function buildSynonymMap(synonyms) {
  const map = new Map();
  for (const [k, v] of Object.entries(synonyms || {})) {
    const nk = normalizeAlias(k);
    const nv = normalizeAlias(v);
    if (nk && nv) map.set(nk, nv);
  }
  return map;
}

function stemToken(token) {
  const s = String(token || '');
  if (!s) return '';
  if (/^[a-z]+$/.test(s) && s.length > 3) return s.replace(/(?:ingly|edly|ing|ed|es|s)$/i, '') || s;
  return s.replace(/[了过的地得吗呢啊吧呀哦嘛]+$/u, '') || s;
}

function tokenSet(text) {
  const s = String(text ?? '');
  let toks = tokenize(s, { removeStopwords: true });
  if (!toks.length) toks = tokenize(s);
  const out = new Set();
  for (const t of toks) { const st = stemToken(t); if (st) out.add(st); }
  return out;
}

function tokenizeWithSynonyms(text, synonyms) {
  return tokenSet(applySynonyms(text, synonyms));
}

// ── 防捏造：确定性校验（引号词组/中文人名/拉丁专名/数字必须出现在材料）──
const SURNAMES = new Set(Array.from('赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦尤许何吕施张孔曹严华金魏陶姜戚谢邹喻柏水窦章云苏潘葛奚范彭郎鲁韦昌马苗凤花方俞任袁柳酆鲍史唐费廉岑薛雷贺倪汤滕殷罗毕郝邬安常乐于时傅皮卞齐康伍余元卜顾孟平黄和穆萧尹姚邵湛汪祁毛禹狄米贝明臧计伏成戴谈宋茅庞熊纪舒屈项祝董梁杜阮蓝闵席季麻强贾路娄危江童颜郭梅盛林刁钟徐邱骆高夏蔡田樊胡凌霍虞万支柯昝管卢莫经房裘缪干解应宗丁宣贲邓郁单杭洪包诸左石崔吉钮龚程嵇邢滑裴陆荣翁荀羊於惠甄曲家封芮羿储靳汲邴糜松井段富巫乌焦巴弓牧隗山谷车侯宓蓬全郗班仰秋仲伊宫宁仇栾暴甘钭厉戎祖武符刘景詹束龙叶幸司韶郜黎蓟薄印宿白怀蒲邰从鄂索咸籍赖卓蔺屠蒙池乔阴郁胥能苍双闻莘党翟谭贡劳逄姬申扶堵冉宰郦雍却璩桑桂濮牛寿通边扈燕冀郏浦尚农温别庄晏柴瞿阎充慕连茹习宦艾鱼容向古易慎戈廖庾终暨居衡步都耿满弘匡国文寇广禄阙东欧殳沃利蔚越夔隆师巩厍聂晁勾敖融冷訾辛阚那简饶空曾毋沙乜养鞠须丰巢关蒯相查后荆红游竺权逯盖益桓公'));
const NON_NAME_WORDS = new Set([
  '小猫', '小狗', '小鱼', '小鸟', '小孩', '小时', '小声', '小心', '小学', '小吃', '小城', '小镇', '小事', '小组', '小数',
  '小气', '小偷', '小丑', '小鬼', '小朋友', '小伙子', '小笼包', '小日子', '小动物', '小游戏', '小礼物', '小故事', '小问题',
  '小东西', '小伙伴', '小猫咪', '小宝宝', '小可爱', '小哥哥', '小姐姐', '小姐', '小便', '小麦', '小米', '小暑', '小寒',
  '老板', '老师', '老实', '老乡', '老家', '老鼠', '老虎', '老伴', '老婆', '老公', '老人', '老大', '老二', '老是', '老远',
  '阿姨', '阿婆', '阿公', '阿妈', '阿爸',
  '高兴', '高速', '高度', '高级', '高手', '周末', '周年', '周期', '周围', '周一', '周二', '周三', '周四', '周五', '周六', '周日', '周天',
  '马上', '白天', '明白', '安全', '安排', '安静', '常常', '常见', '平常', '平时', '时间', '时候', '时刻', '时代',
  '方便', '方向', '方法', '方式', '方面', '江湖', '江南', '温度', '温柔', '温暖', '曾经', '于是', '关于', '关系', '关心',
  '石头', '程度', '花园', '花费', '黄色', '黄金', '金黄', '金额', '金属', '金色', '雷雨', '雷声', '米饭', '米粉', '贝壳',
  '许多', '许可', '何必', '何时', '任何', '任务', '车辆', '车站', '房子', '房间', '经常', '经过', '经理', '经验', '管理',
  '管道', '计划', '计时', '计算', '文字', '文章', '文化', '石油', '叶子', '田野', '龙年', '龙头', '毛病', '毛巾', '孙子', '孙女',
]);
const EN_STOPWORDS = new Set([
  'the', 'this', 'that', 'these', 'those', 'they', 'them', 'there', 'then', 'than', 'today', 'yesterday', 'tonight', 'tomorrow',
  'after', 'before', 'when', 'while', 'and', 'but', 'for', 'with', 'our', 'his', 'her', 'she', 'him', 'its', 'you', 'your',
  'summary', 'title', 'content', 'kind', 'json', 'null', 'true', 'false', 'yes', 'no', 'the', 'was', 'were', 'are', 'has',
  'have', 'had', 'not', 'all', 'any', 'can', 'will', 'would', 'should', 'could', 'about', 'into', 'from', 'over', 'under',
  'they', 'their', 'them', 'also', 'just', 'very', 'more', 'most', 'some', 'one', 'two', 'three',
]);

function normalizeForCheck(s) {
  return String(s ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
}

function looksLikeName(candidate) {
  if (!candidate || candidate.length < 2 || candidate.length > 4) return false;
  if (NON_NAME_WORDS.has(candidate)) return false;
  if (SURNAMES.has(candidate[0])) return true;
  if ((candidate[0] === '小' || candidate[0] === '老' || candidate[0] === '阿') && candidate.length <= 3) return true;
  return false;
}

function findNameCandidates(text) {
  const s = String(text || '');
  const out = new Set();
  const boundary = '(?=和|与|跟|同|一起|说|讲|聊|问|去|来|吃|玩|看|做|买|送|打|写|画|唱|跳|笑|哭|的|了|并|还|也|就|都|在|是|有|把|被|给|对|向|，|。|、|；|！|？|\\s|$)';
  try {
    const explicit = new RegExp(`(?:名叫|叫做|名字叫|昵称叫|昵称是|叫|认识了?|遇见了?|遇到了?|见到了?|碰到了?)([\\u4e00-\\u9fff]{2,4}?)${boundary}`, 'g');
    for (const m of s.matchAll(explicit)) if (looksLikeName(m[1])) out.add(m[1]);
  } catch {}
  try {
    const coord = new RegExp(`(?:还有|以及|和|与|跟|同|向|对|给|陪|帮|替|被|让|、)([\\u4e00-\\u9fff]{2,4}?)(?=一起|说|讲|聊|问|去|来|吃|玩|看|做|买|送|打|写|画|唱|跳|笑|哭|的|了|，|。|、|；|！|？|\\s|$)`, 'g');
    for (const m of s.matchAll(coord)) if (looksLikeName(m[1])) out.add(m[1]);
  } catch {}
  try {
    const subj = /([\u4e00-\u9fff]{2,3})(?=说|讲|问|答|告诉|觉得|认为|表示|昨天|今天|明天|后天|一起|也|还|就|已经|正在|把|被|给|来|去|到|回|找|等|让|叫)/g;
    for (const m of s.matchAll(subj)) if (looksLikeName(m[1])) out.add(m[1]);
  } catch {}
  try {
    // 句首/标点后的姓名：如「王小明和主人一起去…」「周末去…」（常见非人名词在 NON_NAME_WORDS 里排除）
    const start = new RegExp(`(?:^|[，。！？；、\\s])([\\u4e00-\\u9fff]{2,3}?)(?=和|与|跟|同|一起|说|讲|问|去|来|吃|玩|看|做|买|送|打|写|画|唱|跳|笑|哭|昨天|今天|明天|也|还|就|已经|正在|把|被|给|的|，|。|！|？|；|、|\\s|$)`, 'g');
    for (const m of s.matchAll(start)) if (looksLikeName(m[1])) out.add(m[1]);
  } catch {}
  return [...out];
}

/**
 * 校验模型输出里出现的引号词组、中文人名样式的词、拉丁专名、数字是否都能在材料文本里找到。
 * 返回违规列表；空数组表示通过。
 */
export function findUnsupportedReferences(outputText, entityNames, materialText) {
  const outNorm = normalizeForCheck(outputText);
  const matNorm = normalizeForCheck(materialText);
  const violations = [];
  const seen = new Set();
  const push = (type, value) => {
    const k = `${type}:${value}`;
    if (!value || seen.has(k)) return;
    seen.add(k);
    violations.push({ type, value });
  };

  // 1) 引号内词组 / 名字
  try {
    const quoteRe = /[“"「『‘]([^”"」』’]{1,60})[”"」』’]/g;
    for (const m of String(outputText || '').matchAll(quoteRe)) {
      const phrase = m[1].trim();
      if (phrase.length < 2) continue;
      if (!matNorm.includes(normalizeForCheck(phrase))) push('quote', phrase);
    }
  } catch {}

  // 2) 中文人名样式词（在明确的人名位置/主语位置）
  for (const name of findNameCandidates(outputText)) {
    if (name.length === 1) continue;
    if (!matNorm.includes(normalizeForCheck(name))) push('name', name);
  }

  // 3) 输出的 entities 列表
  if (Array.isArray(entityNames)) {
    for (const nm of entityNames) {
      const name = String(nm ?? '').trim();
      if (name.length < 2) continue;
      if (!matNorm.includes(normalizeForCheck(name))) push('entity', name);
    }
  }

  // 4) 拉丁专名（含大写字母的英文词）
  try {
    const latinRe = /[A-Za-z][A-Za-z0-9_-]{1,}/g;
    for (const m of String(outputText || '').matchAll(latinRe)) {
      const word = m[0];
      if (!/[A-Z]/.test(word)) continue;
      const low = word.toLowerCase();
      if (EN_STOPWORDS.has(low)) continue;
      if (!matNorm.includes(low)) push('latin', word);
    }
  } catch {}

  // 5) 数字 / 日期里的阿拉伯数字
  try {
    const numRe = /\d+(?:\.\d+)?/g;
    for (const m of outNorm.matchAll(numRe)) {
      const num = m[0];
      if (!matNorm.includes(num)) push('number', num);
    }
  } catch {}

  return violations;
}

// ── 严格 JSON 解析 ─────────────────────────────────────────────────────
function extractLlmText(res) {
  if (typeof res === 'string') return res;
  if (res && typeof res === 'object') {
    if (typeof res.text === 'string') return res.text;
    if (res.text && typeof res.text === 'object') return res.text;
    if (res.json && typeof res.json === 'object') return res.json;
    if (res.content && typeof res.content === 'string') return res.content;
  }
  return '';
}

function parseStrictJson(res) {
  let value = res;
  if (res && typeof res === 'object' && !Array.isArray(res) && !(res instanceof Uint8Array)) {
    if (res.text && typeof res.text === 'object' && !('summary' in res) && !('content' in res)) return { ok: true, value: res.text };
    if (res.json && typeof res.json === 'object' && !('summary' in res)) return { ok: true, value: res.json };
    if (typeof res.text === 'string') value = res.text;
    else if (typeof res.content === 'string') value = res.content;
    else if ('summary' in res || 'content' in res || 'title' in res || 'decision' in res) return { ok: true, value: res };
    else return { ok: false, error: 'empty' };
  }
  if (value && typeof value === 'object') {
    if (value instanceof Uint8Array) return { ok: false, error: 'empty' };
    return { ok: true, value };
  }
  let s = extractLlmText(value);
  if (s && typeof s === 'object') return { ok: true, value: s };
  s = String(s ?? '').trim();
  if (!s) return { ok: false, error: 'empty' };
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(s);
  if (fence) s = fence[1].trim();
  if (!s.startsWith('{') || !s.endsWith('}')) return { ok: false, error: 'not_json_only' };
  try {
    const v = JSON.parse(s);
    if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, error: 'not_object' };
    return { ok: true, value: v };
  } catch (e) {
    return { ok: false, error: `invalid_json:${e?.message || e}` };
  }
}

function finiteOr(v, fallback, min = -Infinity) {
  const n = Number(v);
  if (v === undefined || v === null || v === '' || !Number.isFinite(n)) return fallback;
  return Math.max(min, n);
}

function parseTimeValue(v) {
  if (v === null || v === undefined || v === '') return NaN;
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  const n = Number(v);
  if (Number.isFinite(n)) return n;
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? t : NaN;
}

function sourceKey(s) {
  return JSON.stringify([s?.eventId ?? null, s?.speakerId || '', s?.speakerName || '', s?.platform || '', s?.sceneKey || '', s?.at ?? null, s?.quote || '']);
}
function evidenceKey(e) {
  return JSON.stringify([e?.eventId ?? null, e?.selfActionId ?? null, e?.at ?? null, e?.quote || '', e?.source || '']);
}
function uniqBy(list, keyFn) {
  const seen = new Set();
  const out = [];
  for (const x of list || []) {
    if (!x) continue;
    const k = keyFn(x);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(x);
  }
  return out;
}
function uniqStrings(list) {
  const seen = new Set();
  const out = [];
  for (const x of list || []) {
    const s = String(x ?? '');
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function emptyStats() {
  return {
    opsPlanned: 0, opsApplied: 0, opsSkippedByLimit: 0, opsSkippedByTimeout: 0, opsSkippedStale: 0,
    projectedOps: 0, projectedSummaries: 0, projectedEpisodesMerged: 0,
    projectedFactGroups: 0, projectedFactsMerged: 0, projectedSlotGroups: 0, projectedSlotsSuperseded: 0,
    projectedAnchors: 0, projectedPromises: 0, projectedPromisesStale: 0, projectedQuality: 0,
    projectedLexiconExpired: 0, projectedReviewsExpired: 0,
    clustersFound: 0, clustersConsidered: 0, clustersKept: 0, clustersRejected: 0, clustersLimited: 0, clustersSkippedExisting: 0,
    summariesCreated: 0, episodesMerged: 0, merged: 0, summarized: 0, archived: 0,
    factGroupsMerged: 0, factsMerged: 0, slotGroupsMerged: 0, slotsSuperseded: 0, anchorsQueued: 0,
    promisesFlagged: 0, promisesOverdue: 0, promisesStale: 0, qualityReviewed: 0, lexiconExpired: 0, reviewsExpired: 0,
    rejects: 0,
  };
}

function summarizeOps(ops) {
  const s = { ops: 0, summaries: 0, episodesMerged: 0, factGroups: 0, factsMerged: 0, slotGroups: 0, slotsSuperseded: 0, anchors: 0, promises: 0, promisesStale: 0, quality: 0, lexiconExpired: 0, reviewsExpired: 0 };
  for (const op of ops || []) {
    s.ops++;
    if (op.opType === 'merge_episodes') { s.summaries++; s.episodesMerged += (op.sourceIds || []).length; }
    else if (op.opType === 'merge_facts') { s.factGroups++; s.factsMerged += (op.sourceIds || []).length; }
    else if (op.opType === 'merge_slots') { s.slotGroups++; s.slotsSuperseded += (op.sourceIds || []).length; }
    else if (op.opType === 'anchor_candidate') s.anchors++;
    else if (op.opType === 'mark_stale') { s.promises++; if (op.decision === 'mark_stale') s.promisesStale++; }
    else if (op.opType === 'mark_quality') s.quality++;
    else if (op.opType === 'expire_candidate') {
      if (op.decision === 'expire_lexicon') s.lexiconExpired++;
      else if (op.decision === 'expire_review') s.reviewsExpired++;
    }
  }
  return s;
}

export function createConsolidationService({ db, config = {}, logger = null, now, llm = null, memory, embedder = null } = {}) {
  if (!db) throw new ConsolidationError('missing_db', 'createConsolidationService 需要 db（DatabaseSync）');
  if (!memory) throw new ConsolidationError('missing_memory', 'createConsolidationService 需要 memory 服务');
  ensureConsolidationSchema(db);

  const cfgSource = config && typeof config === 'object' && Object.keys(config).length ? config : (memory.config || {});
  const baseNow = typeof now === 'function'
    ? now
    : (typeof now === 'number' ? () => now : (typeof memory.now === 'function' ? memory.now : () => Date.now()));
  const nowMs = () => Number(baseNow());
  const activeLlm = () => (llm || memory?.llm || null);
  const activeEmbedder = () => (embedder || memory?.embedder || null);
  let running = false;
  let activeCtx = null; // 当前 run 的上下文：{ runNow, runId, modelName, c }
  let tickRunning = false;
  const scheduler = { started: false, timer: null };

  function getC() {
    const m = memoryConfig(cfgSource);
    const c = m.consolidation || {};
    const overdueDays = Math.max(0, Number(c.promiseOverdueDays ?? m.lifecycle?.promiseOverdueDays ?? 30));
    const staleDays = Math.max(overdueDays, Number(c.promiseStaleDays ?? c.staleDays ?? overdueDays * 2));
    return {
      raw: c,
      enabled: c.enabled !== false,
      time: c.time || '04:30',
      timeZone: c.timeZone || c.timezone || 'Asia/Shanghai',
      idleMin: Math.max(0, Number(c.idleMin ?? 10)),
      windowDays: Math.max(0, Number(c.windowDays ?? 14)),
      minCluster: Math.max(2, Math.trunc(Number(c.episodeClusterMin ?? c.minCluster ?? 2))),
      similarityThreshold: clamp(Number(c.similarityThreshold ?? 0.80)),
      factDedupeSimilarity: clamp(Number(c.factDedupeSimilarity ?? c.dedupeSim ?? 0.90)),
      maxClusters: Math.max(0, Math.trunc(Number(c.maxClusters ?? 30))),
      maxOps: Math.max(0, Math.trunc(Number(c.maxOps ?? 200))),
      maxMinutes: Math.max(0, Number(c.maxMinutes ?? 20)),
      triggerNewMemories: Math.max(0, Number(c.triggerNewMemories ?? c.minNew ?? 100)),
      dryRunDefault: c.dryRunDefault === true,
      temperature: Number(c.temperature ?? 0.2),
      maxTokens: Number(c.maxTokens ?? 800),
      promiseOverdueDays: overdueDays,
      promiseStaleDays: staleDays,
      lexiconExpireDays: Math.max(0, Number(c.lexiconCandidateExpireDays ?? m.lifecycle?.lexiconCandidateExpireDays ?? 30)),
      synonyms: (m.ownerProfile && m.ownerProfile.synonyms) || {},
      vectorModel: String(m.vector?.model || ''),
      vectorEnabled: m.vector?.enabled !== false,
      modelCfg: c.model ?? m.maintain?.model ?? {},
      tickMs: Math.max(1000, Number(c.tickMs ?? 60000)),
      queryInstruction: m.vector?.queryInstruction !== false,
      queryInstructionPrefix: m.vector?.queryInstructionPrefix || '',
    };
  }

  function resolveModelName(c) {
    let name = '';
    if (typeof c.modelCfg === 'string') name = c.modelCfg;
    else if (c.modelCfg && typeof c.modelCfg === 'object') name = String(c.modelCfg.model || c.modelCfg.name || '');
    if (!name) {
      try {
        const sel = activeLlm()?.resolveSelection?.();
        if (sel?.model) name = String(sel.model);
      } catch {}
    }
    if (!name && activeLlm()?.model) name = String(activeLlm().model);
    return name || '';
  }

  // ── 行 / 事务辅助 ─────────────────────────────────────────────────
  const rawMemoryRow = (id) => db.prepare('SELECT * FROM memories WHERE id = ?').get(String(id)) || null;
  const getReviewRow = (id) => db.prepare('SELECT * FROM review_queue WHERE id = ?').get(String(id)) || null;
  const getSlotRow = (id) => db.prepare('SELECT * FROM owner_profile_slots WHERE id = ?').get(String(id)) || null;
  const getRunRow = (runId) => db.prepare('SELECT * FROM consolidation_runs WHERE run_id = ?').get(String(runId)) || null;

  function writeRev(memoryId, beforeRaw, afterRaw, { reason = '', model = '', evidenceIds = [] } = {}) {
    try {
      if (typeof memory._internals?.writeRevision === 'function') {
        memory._internals.writeRevision(memoryId, beforeRaw, afterRaw, { reason, model, evidenceIds });
        return;
      }
      db.prepare('INSERT INTO memory_revisions (id, memory_id, before_json, after_json, reason, evidence_ids_json, model, created_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(newId('rev'), String(memoryId), beforeRaw ? JSON.stringify(beforeRaw) : null, afterRaw ? JSON.stringify(afterRaw) : null,
          String(reason || ''), toJson(evidenceIds || [], []), model ? String(model) : null, nowMs());
    } catch (e) {
      logger?.debug?.(`睡眠整理写修订失败：${e?.message || e}`);
    }
  }

  function snapshotOf(table, row) { return { table, row: row ? { ...row } : null }; }

  function restoreRawRow(table, row) {
    if (!ROLLBACK_TABLES.has(table) || !row || !row.id) return false;
    const cols = Object.keys(row);
    if (!cols.length) return false;
    const exists = db.prepare(`SELECT 1 AS x FROM ${table} WHERE id = ?`).get(row.id);
    if (exists) {
      db.prepare(`UPDATE ${table} SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((c) => row[c]), row.id);
    } else {
      db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => row[c]));
    }
    return true;
  }

  function snapshotRowsEqual(current, expected) {
    if (!current || !expected) return false;
    const keys = new Set([...Object.keys(current), ...Object.keys(expected)]);
    for (const k of keys) {
      if (!Object.is(current[k], expected[k])) return false;
    }
    return true;
  }

  function rawMemUpdate(id, patchColumns, { reason = '', model = '', evidenceIds = [] } = {}) {
    const before = rawMemoryRow(id);
    if (!before) return null;
    const cols = Object.keys(patchColumns);
    if (!cols.length) return before;
    const sets = cols.map((c) => `${c} = ?`).join(', ');
    db.prepare(`UPDATE memories SET ${sets}, updated_at = ?, version = COALESCE(version, 1) + 1 WHERE id = ?`)
      .run(...cols.map((c) => patchColumns[c]), nowMs(), id);
    const after = rawMemoryRow(id);
    writeRev(id, before, after, { reason, model, evidenceIds });
    return after;
  }

  function collectEntities(memoryId) {
    try {
      return db.prepare('SELECT role, entity_id, etype, eid, name FROM memory_entities WHERE memory_id = ?').all(String(memoryId));
    } catch { return []; }
  }

  function loadEntityMap(ids) {
    const map = new Map();
    const list = [...new Set((ids || []).filter(Boolean).map(String))];
    for (let i = 0; i < list.length; i += 400) {
      const chunk = list.slice(i, i + 400);
      try {
        const rows = db.prepare(`SELECT memory_id, role, entity_id, etype, eid, name FROM memory_entities WHERE memory_id IN (${chunk.map(() => '?').join(',')})`).all(...chunk);
        for (const r of rows) {
          if (!map.has(r.memory_id)) map.set(r.memory_id, []);
          map.get(r.memory_id).push({ role: r.role, entity_id: r.entity_id, etype: r.etype, eid: r.eid, name: r.name });
        }
      } catch {}
    }
    return map;
  }

  function hasOpenConflict(aId, bId) {
    try {
      return !!db.prepare("SELECT 1 AS x FROM memory_conflicts WHERE status = 'open' AND ((old_id = ? AND new_id = ?) OR (old_id = ? AND new_id = ?)) LIMIT 1")
        .get(String(aId), String(bId), String(bId), String(aId));
    } catch { return false; }
  }

  function sceneGroupOf(m) {
    return String(m?.metadata?.sceneGroup || m?.metadata?.sceneKey || m?.sources?.[0]?.sceneKey || '');
  }

  function factSceneKeysOf(m) {
    const keys = new Set();
    for (const raw of [m?.metadata?.sceneGroup, m?.metadata?.sceneKey]) {
      const s = String(raw || '').trim();
      if (s) keys.add(s);
    }
    for (const s of m?.sources || []) {
      const sk = String(s?.sceneKey ?? s?.scene_key ?? '').trim();
      if (sk) keys.add(sk);
    }
    return [...keys].sort();
  }

  function isSensitiveFact(m) {
    const level = String(m?.sensitive_level ?? m?.sensitiveLevel ?? 'normal');
    return m?.sensitive === true || m?.sensitive === 1 || level === 'high' || level === 'private';
  }

  function isSceneScopedFact(m) {
    return String(m?.visibility || 'local') !== 'shared' || isSensitiveFact(m);
  }

  function factScenesMergeAllowed(memories) {
    const scoped = memories.filter(isSceneScopedFact);
    if (!scoped.length) return true;
    if (scoped.length !== memories.length) return false;
    const first = factSceneKeysOf(scoped[0]);
    if (!first.length) return false;
    const sig = first.join('\u0001');
    return scoped.every((m) => factSceneKeysOf(m).join('\u0001') === sig);
  }

  function episodeBoundaryKey(m) {
    return [m.bank, m.visibility || '', m.sensitive ? 1 : 0, m.sensitive_level || 'normal', m.subject_entity || '', m.subject_person || '', m.attribution || '', sceneGroupOf(m)].join('\u0001');
  }

  function factBoundaryKey(m) {
    return [m.bank, m.kind, m.visibility || '', m.sensitive ? 1 : 0, m.sensitive_level || 'normal', m.subject_entity || '', m.attribution || '', factSceneKeysOf(m).join(',')].join('\u0001');
  }

  const NEG_RE = /(不|没|没有|无|别|讨厌|拒绝|停止|不再)/;
  function polarityOf(m) { return NEG_RE.test(`${m.title || ''} ${m.content || ''}`) ? 1 : 0; }
  function numbersOf(m) { return new Set((`${m.title || ''} ${m.content || ''}`.match(/\d+(?:\.\d+)?/g) || [])); }
  function valuesConflict(a, b) {
    if (polarityOf(a) !== polarityOf(b)) return true;
    const na = numbersOf(a); const nb = numbersOf(b);
    if (na.size && nb.size) {
      for (const x of na) if (!nb.has(x)) return true;
      for (const y of nb) if (!na.has(y)) return true;
    }
    return false;
  }

  function strictestSensitiveLevel(levels) {
    const order = { normal: 0, private: 1, high: 2 };
    let best = 'normal';
    for (const lv of levels || []) {
      const s = String(lv || 'normal');
      if ((order[s] ?? 0) > (order[best] ?? 0)) best = s;
    }
    return best;
  }

  function loadVectors(memories, c) {
    return (async () => {
      const map = new Map();
      if (!memories || !memories.length) return map;
      try {
        const rows = db.prepare("SELECT object_id, model, dim, vector FROM embeddings WHERE object_type = 'memory'").all();
        const byId = new Map();
        for (const r of rows) {
          const vec = blobToFloats(r.vector, Number(r.dim));
          if (!vec || !vec.length) continue;
          if (!byId.has(r.object_id)) byId.set(r.object_id, []);
          byId.get(r.object_id).push({ model: String(r.model || ''), vec });
        }
        for (const m of memories) {
          const arr = byId.get(m.id);
          if (!arr || !arr.length) continue;
          const pick = (c.vectorModel && arr.find((x) => x.model === c.vectorModel)) || arr[0];
          if (pick && pick.vec && pick.vec.length) map.set(m.id, pick.vec);
        }
      } catch (e) {
        logger?.debug?.(`睡眠整理读取向量失败：${e?.message || e}`);
      }
      if (!c.vectorEnabled) return map;
      const emb = activeEmbedder();
      if (!emb) return map;
      for (const m of memories) {
        if (map.has(m.id)) continue;
        const text = `${m.title || ''}\n${m.content || ''}`.trim();
        if (!text) continue;
        try {
          let v = null;
          if (typeof emb.embed === 'function') v = await emb.embed(text);
          else if (typeof emb.embedTexts === 'function') { const arr = await emb.embedTexts([text]); v = Array.isArray(arr) ? arr[0] : arr; }
          else if (typeof emb.embedQuery === 'function') v = await emb.embedQuery(c.queryInstruction ? `${c.queryInstructionPrefix}${text}` : text);
          if (v && typeof v.length === 'number' && v.length > 0) map.set(m.id, v);
        } catch (e) {
          logger?.debug?.(`睡眠整理生成向量失败：${e?.message || e}`);
          break;
        }
      }
      return map;
    })();
  }

  function describeMemory(m, entities, c, synMap) {
    const text = [m.title || '', m.content || '', ...(Array.isArray(m.topics) ? m.topics : [])].join(' ');
    const tokens = tokenizeWithSynonyms(text, c.synonyms);
    const contentTokens = tokenizeWithSynonyms(m.content || '', c.synonyms);
    const et = new Set();
    for (const t of Array.isArray(m.topics) ? m.topics : []) {
      const n = normalizeAlias(String(t));
      if (n) et.add(`t:${n}`);
    }
    for (const e of entities || []) {
      const id = e.entity_id || e.eid || e.name;
      if (id) et.add(`e:${normalizeAlias(String(id))}`);
    }
    return { m, entities: entities || [], tokens, contentTokens, et, synMap };
  }

  function episodeSimilar(a, b, vectors, c) {
    if (polarityOf(a.m) !== polarityOf(b.m)) return false;
    const tok = jaccard(a.tokens, b.tokens);
    const ent = jaccard(a.et, b.et);
    const va = vectors.get(a.m.id); const vb = vectors.get(b.m.id);
    const vec = va && vb && va.length === vb.length ? clamp(cosineSimilarity(va, vb)) : null;
    const semantic = vec !== null ? vec : tok;
    const support = Math.max(ent, tok);
    const combined = 0.5 * semantic + 0.5 * support;
    const sim = Math.max(combined, vec !== null ? vec : 0, tok);
    return sim >= c.similarityThreshold;
  }

  function factSimilar(a, b, vectors) {
    const tok = Math.max(jaccard(a.tokens, b.tokens), jaccard(a.contentTokens, b.contentTokens));
    const va = vectors.get(a.m.id); const vb = vectors.get(b.m.id);
    const vec = va && vb && va.length === vb.length ? clamp(cosineSimilarity(va, vb)) : null;
    return vec !== null ? Math.max(tok, vec) : tok;
  }

  function loadEpisodes(runNow, c) {
    const cutoff = runNow - c.windowDays * DAY_MS;
    let rows = [];
    try {
      rows = db.prepare("SELECT * FROM memories WHERE kind = 'episode' AND bank = 'daily' AND status = 'active' AND deleted_at IS NULL").all();
    } catch { return []; }
    const out = [];
    for (const raw of rows) {
      const m = parseMemoryRow(raw);
      if (m.quality_flag === 'suspect') continue;
      const ref = Math.max(
        Number(m.created_at || 0), Number(m.updated_at || 0), Number(m.last_seen_at || 0),
        Number(m.event_at || 0), Number(m.valid_from || 0),
      );
      if (ref < cutoff) continue;
      out.push(m);
    }
    return out;
  }

  function loadFacts() {
    try {
      return db.prepare("SELECT * FROM memories WHERE kind = 'fact' AND status = 'active' AND deleted_at IS NULL").all()
        .map(parseMemoryRow).filter((m) => m.quality_flag !== 'suspect');
    } catch { return []; }
  }

  function clusterEpisodes(descs, vectors, c) {
    const buckets = new Map();
    for (const d of descs) {
      const k = episodeBoundaryKey(d.m);
      if (!buckets.has(k)) buckets.set(k, []);
      buckets.get(k).push(d);
    }
    const clusters = [];
    for (const arr of buckets.values()) {
      const remaining = [...arr].sort((a, b) => (Number(a.m.created_at || 0) - Number(b.m.created_at || 0)) || String(a.m.id).localeCompare(String(b.m.id)));
      while (remaining.length) {
        const seed = remaining.shift();
        const group = [seed];
        for (let i = 0; i < remaining.length;) {
          const cand = remaining[i];
          if (hasOpenConflict(seed.m.id, cand.m.id)) { i++; continue; }
          let ok = true;
          for (const g of group) {
            if (hasOpenConflict(g.m.id, cand.m.id) || !episodeSimilar(g, cand, vectors, c)) { ok = false; break; }
          }
          if (ok) { group.push(cand); remaining.splice(i, 1); } else i++;
        }
        if (group.length >= c.minCluster) clusters.push(group.map((d) => d.m));
      }
    }
    clusters.sort((a, b) => (b.length - a.length) || String(a[0].id).localeCompare(String(b[0].id)));
    return clusters;
  }

  function chooseFactCanonical(group) {
    const sorted = [...group].sort((a, b) => {
      const ao = a.owner_confirmed ? 1 : 0; const bo = b.owner_confirmed ? 1 : 0;
      if (ao !== bo) return bo - ao;
      const ac = Number(a.confidence || 0); const bc = Number(b.confidence || 0);
      if (ac !== bc) return bc - ac;
      const al = String(a.content || '').length; const bl = String(b.content || '').length;
      if (al !== bl) return al - bl;
      const at = Number(a.created_at || 0); const bt = Number(b.created_at || 0);
      if (at !== bt) return at - bt;
      return String(a.id).localeCompare(String(b.id));
    });
    return sorted[0];
  }

  function planFactMerges(factDescs, vectors, c) {
    const ops = [];
    const buckets = new Map();
    for (const d of factDescs) {
      const k = factBoundaryKey(d.m);
      if (!buckets.has(k)) buckets.set(k, []);
      buckets.get(k).push(d);
    }
    for (const arr of buckets.values()) {
      const remaining = [...arr].sort((a, b) => String(a.m.id).localeCompare(String(b.m.id)));
      while (remaining.length) {
        const seed = remaining.shift();
        const group = [seed];
        for (let i = 0; i < remaining.length;) {
          const cand = remaining[i];
          let ok = !hasOpenConflict(seed.m.id, cand.m.id) && !valuesConflict(seed.m, cand.m) && factSimilar(seed, cand, vectors) >= c.factDedupeSimilarity;
          if (ok) {
            for (const g of group) {
              if (hasOpenConflict(g.m.id, cand.m.id) || valuesConflict(g.m, cand.m) || factSimilar(g, cand, vectors) < c.factDedupeSimilarity) { ok = false; break; }
            }
          }
          if (ok) { group.push(cand); remaining.splice(i, 1); } else i++;
        }
        if (group.length >= 2) {
          const canonical = chooseFactCanonical(group.map((d) => d.m));
          const losers = group.map((d) => d.m).filter((m) => m.id !== canonical.id);
          ops.push({ opType: 'merge_facts', sourceIds: losers.map((m) => m.id), targetId: canonical.id, decision: 'merge', reason: 'fact_duplicate', plan: {} });
        }
      }
    }
    ops.sort((a, b) => String(a.targetId).localeCompare(String(b.targetId)));
    return ops;
  }

  function normalizeSlotValue(row, synMap) {
    const base = normalizeAlias(row.value_norm || row.value || '');
    if (!base) return '';
    return synMap.get(base) || synMap.get(normalizeAlias(row.value || '')) || base;
  }

  function planSlotMerges(c, synMap) {
    const ops = [];
    let rows = [];
    try { rows = db.prepare("SELECT * FROM owner_profile_slots WHERE status = 'active' AND valid_to IS NULL").all(); } catch { return ops; }
    const groups = new Map();
    for (const row of rows) {
      if (!row.slot_key) continue;
      const canonical = normalizeSlotValue(row, synMap);
      if (!canonical) continue;
      const key = [row.slot_key, canonical, row.sensitive_level || 'normal', row.visibility || '', row.attribution || ''].join('\u0001');
      if (!groups.has(key)) groups.set(key, { canonical, rows: [] });
      groups.get(key).rows.push(row);
    }
    for (const { canonical, rows: g } of groups.values()) {
      if (g.length < 2) continue;
      const sorted = [...g].sort((a, b) => {
        const ak = normalizeAlias(a.value_norm || '') === canonical ? 0 : 1;
        const bk = normalizeAlias(b.value_norm || '') === canonical ? 0 : 1;
        if (ak !== bk) return ak - bk;
        const oc = Number(b.owner_confirmed || 0) - Number(a.owner_confirmed || 0);
        if (oc) return oc;
        const cc = Number(b.confidence || 0) - Number(a.confidence || 0);
        if (cc) return cc;
        const ct = Number(a.created_at || 0) - Number(b.created_at || 0);
        if (ct) return ct;
        return String(a.id).localeCompare(String(b.id));
      });
      const keeper = sorted[0];
      const losers = sorted.slice(1);
      ops.push({ opType: 'merge_slots', sourceIds: losers.map((r) => r.id), targetId: keeper.id, decision: 'merge', reason: 'slot_synonym', plan: { canonical } });
    }
    ops.sort((a, b) => String(a.targetId).localeCompare(String(b.targetId)));
    return ops;
  }

  function isOwnerRelated(m) {
    if (m.subject_entity === 'ent_owner' || m.subject_person === 'ent_owner') return true;
    if (m.metadata?.ownerRelated === true) return true;
    if (/主人/.test(`${m.title || ''} ${m.content || ''}`)) return true;
    try {
      if (db.prepare("SELECT 1 AS x FROM memory_entities WHERE memory_id = ? AND entity_id = 'ent_owner' LIMIT 1").get(m.id)) return true;
    } catch {}
    return false;
  }

  const FIRST_TIME_RE = /第一次|初次|头一次|最早/;

  function planAnchors() {
    const ops = [];
    let rows = [];
    try {
      rows = db.prepare("SELECT * FROM memories WHERE kind IN ('episode','fact') AND status = 'active' AND deleted_at IS NULL ORDER BY created_at ASC, id ASC").all();
    } catch { return ops; }
    for (const raw of rows) {
      const m = parseMemoryRow(raw);
      const hay = `${m.title || ''} ${m.content || ''}`;
      const match = FIRST_TIME_RE.exec(hay);
      if (!match) continue;
      if (!isOwnerRelated(m)) continue;
      try {
        if (db.prepare("SELECT 1 AS x FROM review_queue WHERE type = 'anchor' AND ref_id = ? LIMIT 1").get(m.id)) continue;
      } catch {}
      const anchorKey = `anchor_${hashText(`${m.id}|${m.title}|${m.content}`, 12)}`;
      try {
        if (db.prepare("SELECT 1 AS x FROM memories WHERE kind = 'anchor' AND anchor_key = ?").get(anchorKey)) continue;
      } catch {}
      const ents = collectEntities(m.id).map((e) => e.name).filter(Boolean);
      const anchor = {
        kind: 'anchor_candidate', anchorKey, title: m.title, content: m.content,
        at: m.event_at ?? m.created_at ?? null, evidence: m.evidence || [], sources: m.sources || [],
        entities: ents, sourceMemoryId: m.id, matched: match[0],
      };
      ops.push({ opType: 'anchor_candidate', sourceIds: [m.id], decision: 'queue', reason: 'first_time_owner_related', plan: { anchor } });
    }
    return ops;
  }

  function planPromises(runNow, c) {
    const ops = [];
    let rows = [];
    try {
      rows = db.prepare("SELECT * FROM memories WHERE kind = 'promise' AND status = 'active' AND deleted_at IS NULL ORDER BY created_at ASC, id ASC").all();
    } catch { return ops; }
    for (const raw of rows) {
      const m = parseMemoryRow(raw);
      const d = m.details || {};
      if ((d.status || 'open') !== 'open') continue;
      const dueAt = parseTimeValue(d.dueAt ?? d.due_at);
      if (!Number.isFinite(dueAt)) continue;
      const diff = runNow - dueAt;
      if (diff <= c.promiseOverdueDays * DAY_MS) continue;
      const stale = diff > c.promiseStaleDays * DAY_MS;
      if (d.needsConfirm === true && (!stale || d.stale === true)) continue;
      ops.push({
        opType: 'mark_stale', sourceIds: [m.id], targetId: m.id, decision: stale ? 'mark_stale' : 'mark_overdue',
        reason: stale ? 'promise_stale' : 'promise_overdue',
        plan: { dueAt, stale, diffDays: Math.floor(diff / DAY_MS), overdueDayLimit: c.promiseOverdueDays },
      });
    }
    return ops;
  }

  function planQuality(runNow, c) {
    const ops = [];
    // weak / suspect → 进复核队列（不改原条状态，不自动注入）
    try {
      const badRows = db.prepare("SELECT * FROM memories WHERE status = 'active' AND deleted_at IS NULL AND quality_flag IN ('suspect','weak') ORDER BY created_at ASC, id ASC").all();
      for (const raw of badRows) {
        const exists = db.prepare("SELECT 1 AS x FROM review_queue WHERE type = 'quality' AND ref_id = ? AND status = 'pending' LIMIT 1").get(raw.id);
        if (exists) continue;
        ops.push({
          opType: 'mark_quality', sourceIds: [raw.id], targetId: raw.id, decision: 'review',
          reason: raw.quality_flag === 'suspect' ? 'quality_suspect' : 'quality_weak', plan: { quality: raw.quality_flag },
        });
      }
    } catch {}
    // 过期 review_queue
    try {
      const expired = db.prepare("SELECT * FROM review_queue WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at < ? ORDER BY created_at ASC, id ASC").all(runNow);
      for (const row of expired) {
        ops.push({ opType: 'expire_candidate', sourceIds: [row.id], targetId: row.id, decision: 'expire_review', reason: 'review_expired', plan: {} });
      }
    } catch {}
    // 过期黑话候选
    if (c.lexiconExpireDays > 0) {
      try {
        const cutoff = runNow - c.lexiconExpireDays * DAY_MS;
        const lexRows = db.prepare("SELECT * FROM memories WHERE kind = 'lexicon' AND status = 'candidate' AND created_at < ? ORDER BY created_at ASC, id ASC").all(cutoff);
        for (const row of lexRows) {
          ops.push({ opType: 'expire_candidate', sourceIds: [row.id], targetId: row.id, decision: 'expire_lexicon', reason: 'lexicon_candidate_expired', plan: {} });
        }
      } catch {}
    }
    return ops;
  }

  function materialTextOf(memories, entMap) {
    const parts = [];
    for (const m of memories) {
      parts.push(m.title || '', m.content || '');
      for (const t of m.topics || []) parts.push(String(t));
      for (const s of m.sources || []) parts.push(s.quote || '', s.speakerName || '', s.sceneKey || '');
      for (const e of m.evidence || []) parts.push(e.quote || '');
      for (const e of entMap.get(m.id) || []) parts.push(e.name || '');
    }
    return parts.filter(Boolean).join('\n');
  }

  function validateClusterOutput(out, group, materialText, c) {
    if (!out || typeof out !== 'object' || Array.isArray(out)) return { ok: false, reason: 'invalid_output' };
    const decision = out.decision === undefined ? 'merge' : String(out.decision);
    if (!['merge', 'keep', 'promote_fact'].includes(decision)) return { ok: false, reason: 'invalid_decision', detail: decision };
    if (decision === 'keep') return { ok: false, keep: true, reason: 'model_keep' };
    let kind = out.kind === undefined ? (decision === 'promote_fact' ? 'fact' : 'episode') : String(out.kind);
    if (decision === 'promote_fact') kind = 'fact';
    if (!['fact', 'episode'].includes(kind)) return { ok: false, reason: 'invalid_kind', detail: kind };
    const str = (v) => (typeof v === 'string' ? v.trim() : '');
    const summary = str(out.summary);
    let title = str(out.title);
    let content = str(out.content);
    if (!summary && !content) return { ok: false, reason: 'missing_content' };
    if (!content) content = summary;
    if (!summary) summary = content.slice(0, 120);
    if (!title) title = summary.slice(0, 30);
    if (!title) return { ok: false, reason: 'missing_title' };
    let entNames = [];
    if (out.entities !== undefined && out.entities !== null) {
      if (!Array.isArray(out.entities)) return { ok: false, reason: 'invalid_entities' };
      for (const e of out.entities) {
        if (typeof e === 'string') { if (e.trim()) entNames.push(e.trim()); continue; }
        if (e && typeof e === 'object') {
          const nm = e.name ?? e.canonical_name ?? e.text;
          if (typeof nm === 'string') { if (nm.trim()) entNames.push(nm.trim()); continue; }
        }
        return { ok: false, reason: 'invalid_entities' };
      }
      entNames = uniqStrings(entNames).slice(0, 30);
    }
    const impRaw = out.importance;
    let importance = (impRaw === undefined || impRaw === null || impRaw === '') ? NaN : Number(impRaw);
    importance = Number.isFinite(importance) ? clamp(importance) : null;
    const checkText = [title, summary, content, ...entNames].join('\n');
    const violations = findUnsupportedReferences(checkText, entNames, materialText);
    if (violations.length) return { ok: false, reason: 'fabrication_suspected', detail: violations.slice(0, 10) };
    const cleanTitle = title.replace(/\s+/g, ' ').slice(0, 30);
    return {
      ok: true,
      out: {
        decision, kind, summary: (summary || content).slice(0, 300), title: cleanTitle,
        content: content.slice(0, 200), importance, entities: entNames,
      },
    };
  }

  function findExistingSummary(sourceIds) {
    const want = [...sourceIds].map(String).sort().join('|');
    try {
      const rows = db.prepare("SELECT id, metadata_json, supersedes, evidence_json FROM memories WHERE kind IN ('fact','episode') AND status IN ('active','pending')").all();
      const sourceSet = new Set([...sourceIds].map(String));
      for (const r of rows) {
        const meta = safeJsonParse(r.metadata_json, {});
        const mf = meta?.merged_from;
        if (Array.isArray(mf) && mf.length && mf.map(String).sort().join('|') === want) return r.id;
        // supersedes 字段兼容（逗号分隔或 JSON 数组）
        if (r.supersedes) {
          let sup = [];
          if (String(r.supersedes).trim().startsWith('[')) sup = safeJsonParse(r.supersedes, []) || [];
          else sup = String(r.supersedes).split(',').map((x) => x.trim()).filter(Boolean);
          if (sup.length && sup.map(String).sort().join('|') === want) return r.id;
        }
        // 本模块此前创建的摘要 + 证据覆盖检查
        if (meta?.created_by_run && Array.isArray(meta?.merged_from)) {
          const ev = safeJsonParse(r.evidence_json, []);
          const ids = new Set((Array.isArray(ev) ? ev : []).map((e) => String(e?.eventId ?? '')).filter(Boolean));
          let covered = 0;
          for (const sid of sourceSet) {
            const src = rawMemoryRow(sid);
            if (!src) continue;
            const sev = safeJsonParse(src.evidence_json, []);
            const evIds = (Array.isArray(sev) ? sev : []).map((e) => String(e?.eventId ?? '')).filter(Boolean);
            if (evIds.length && evIds.every((id) => ids.has(id))) covered++;
          }
          if (covered === sourceSet.size) return r.id;
        }
      }
    } catch {}
    return null;
  }

  // ── 应用单个 op（均在 run 的外层事务内调用）────────────────────────────
  function applySummaryOp(op) {
    const { runNow, runId, modelName } = activeCtx;
    const sourceIds = (op.sourceIds || []).map(String);
    const currentRaws = sourceIds.map(rawMemoryRow);
    if (currentRaws.some((r) => !r || r.status !== 'active')) return { skipped: 'source_changed' };
    if (findExistingSummary(sourceIds)) return { skipped: 'summary_exists' };
    const currentSources = currentRaws.map(parseMemoryRow);
    const verdict = op.modelVerdict;
    if (!verdict) return { skipped: 'no_verdict' };
    const m0 = currentSources[0];
    const allSources = uniqBy(currentSources.flatMap((m) => m.sources || []), sourceKey);
    const allEvidence = uniqBy(currentSources.flatMap((m) => m.evidence || []), evidenceKey);
    const topics = uniqStrings(currentSources.flatMap((m) => m.topics || []));
    const occurrences = currentSources.reduce((a, m) => a + Math.max(1, Number(m.occurrences || 1)), 0);
    const maxSourceImportance = Math.max(...currentSources.map((m) => Number(m.importance || 0)));
    // 新摘要 importance：不低于原条最大值（合并规则 importance=max），同时允许模型给出更高的重要性。
    const importance = verdict.importance !== null && verdict.importance !== undefined
      ? Math.max(maxSourceImportance, Number(verdict.importance)) : maxSourceImportance;
    const confidence = clamp(Math.max(...currentSources.map((m) => Number(m.confidence ?? 0.7))));
    const firstSeen = Math.min(...currentSources.map((m) => Number(m.created_at || runNow)));
    const lastSeen = Math.max(...currentSources.map((m) => Number(m.last_seen_at || m.updated_at || m.created_at || runNow)));
    const eventAt = Math.max(...currentSources.map((m) => Number(m.event_at || m.created_at || 0))) || runNow;
    const sceneKey = sceneGroupOf(m0) || m0.metadata?.sceneKey || undefined;

    const entityInput = [];
    const seenEnt = new Set();
    const entMap = loadEntityMap(sourceIds);
    for (const m of currentSources) {
      for (const e of entMap.get(m.id) || []) {
        const k = `${e.role || 'mentioned'}|${e.entity_id || e.eid || e.name}`;
        if (seenEnt.has(k) || !e.name) continue;
        seenEnt.add(k);
        entityInput.push({ role: e.role || 'mentioned', entity_id: e.entity_id || '', etype: e.etype ?? null, eid: e.eid ?? null, name: e.name });
      }
    }
    for (const nm of verdict.entities || []) {
      const k = `mentioned||${nm}`;
      if (seenEnt.has(k)) continue;
      seenEnt.add(k);
      entityInput.push({ role: 'mentioned', name: nm });
    }

    const created = memory.addMemory({
      kind: verdict.kind === 'fact' ? 'fact' : 'episode',
      bank: 'daily',
      title: verdict.title,
      content: verdict.content,
      details: { subtype: 'consolidated_summary', summary: verdict.summary, merged_from: sourceIds, prompt_version: CONSOLIDATION_PROMPT_VERSION },
      topics,
      importance: clamp(importance),
      importanceFinal: true,
      confidence,
      visibility: m0.visibility,
      sensitive: currentSources.some((m) => m.sensitive === true),
      sensitiveLevel: strictestSensitiveLevel(currentSources.map((m) => m.sensitive_level || 'normal')),
      subjectEntity: m0.subject_entity || null,
      attribution: m0.attribution || null,
      ownerConfirmed: false,
      occurrences,
      eventAt,
      supersedes: sourceIds.join(','),
      promptVersion: CONSOLIDATION_PROMPT_VERSION,
      sources: allSources,
      evidence: allEvidence,
      entities: entityInput,
      sceneKey,
      metadata: {
        created_by_run: runId,
        merged_from: sourceIds,
        merged_at: runNow,
        summary: verdict.summary,
        prompt_version: CONSOLIDATION_PROMPT_VERSION,
        model: modelName,
        sceneGroup: sceneGroupOf(m0) || undefined,
        firstSeenAt: firstSeen,
        lastSeenAt: lastSeen,
        source_kind: m0.kind,
      },
    }, {
      manual: true, skipReview: true, reason: `consolidation:merge_episodes:${runId}`, model: modelName, now: runNow,
    });

    // addMemory 可能把 owner 相关 fact 自动升到永久库；这里强制留在日常库（daily 与 permanent 不互合）。
    const createdRaw1 = rawMemoryRow(created.id);
    db.prepare("UPDATE memories SET bank = 'daily', permanent_reason = NULL, last_seen_at = ?, updated_at = ?, version = COALESCE(version, 1) + 1 WHERE id = ?")
      .run(lastSeen, runNow, created.id);
    const createdRaw = rawMemoryRow(created.id);
    writeRev(created.id, createdRaw1, createdRaw, { reason: `consolidation:summary_finalize:${runId}`, model: modelName });

    const afterSources = [];
    for (const raw of currentRaws) {
      const meta = { ...safeJsonParse(raw.metadata_json, {}), merged_into: created.id, merged_at: runNow, merged_by_run: runId };
      db.prepare("UPDATE memories SET status = 'merged', superseded_by = ?, metadata_json = ?, updated_at = ?, version = COALESCE(version, 1) + 1 WHERE id = ?")
        .run(created.id, JSON.stringify(meta), runNow, raw.id);
      const afterRaw = rawMemoryRow(raw.id);
      writeRev(raw.id, raw, afterRaw, { reason: `consolidation:merge_episodes:${runId}`, model: modelName, evidenceIds: sourceIds });
      afterSources.push(afterRaw);
    }
    return {
      ok: true, targetId: created.id, decision: op.decision || 'merge',
      beforeEntries: currentRaws.map((r) => snapshotOf('memories', r)),
      afterEntries: [snapshotOf('memories', createdRaw), ...afterSources.map((r) => snapshotOf('memories', r))],
      created: [{ table: 'memories', id: created.id }],
    };
  }

  function applyFactMergeOp(op) {
    const { runNow, runId, modelName } = activeCtx;
    const targetId = String(op.targetId || '');
    const loserIds = (op.sourceIds || []).map(String);
    const raws = [targetId, ...loserIds].map(rawMemoryRow);
    if (raws.some((r) => !r || r.status !== 'active')) return { skipped: 'source_changed' };
    const parsed = raws.map(parseMemoryRow);
    if (!factScenesMergeAllowed(parsed)) return { skipped: 'scene_boundary_changed' };
    const target = parsed[0];
    const sources = uniqBy(parsed.flatMap((m) => m.sources || []), sourceKey);
    const evidence = uniqBy(parsed.flatMap((m) => m.evidence || []), evidenceKey);
    const topics = uniqStrings(parsed.flatMap((m) => m.topics || []));
    const occurrences = parsed.reduce((a, m) => a + Math.max(1, Number(m.occurrences || 1)), 0);
    const importance = Math.max(...parsed.map((m) => Number(m.importance || 0)));
    const confidence = Math.max(...parsed.map((m) => Number(m.confidence || 0)));
    const lastSeen = Math.max(...parsed.map((m) => Number(m.last_seen_at || m.updated_at || m.created_at || 0)));
    const meta = {
      ...(target.metadata || {}),
      merged_from: uniqStrings([...(Array.isArray(target.metadata?.merged_from) ? target.metadata.merged_from : []), ...loserIds]),
      merged_at: runNow, merged_by_run: runId,
    };
    db.prepare('UPDATE memories SET sources_json = ?, evidence_json = ?, topics_json = ?, occurrences = ?, importance = ?, confidence = ?, last_seen_at = ?, metadata_json = ?, updated_at = ?, version = COALESCE(version, 1) + 1 WHERE id = ?')
      .run(toJson(sources, []), toJson(evidence, []), toJson(topics, []), occurrences, importance, confidence, Math.max(lastSeen, Number(target.last_seen_at || 0)), JSON.stringify(meta), runNow, targetId);
    writeRev(targetId, raws[0], rawMemoryRow(targetId), { reason: `consolidation:merge_facts:${runId}`, model: modelName, evidenceIds: loserIds });
    const after = [rawMemoryRow(targetId)];
    for (const raw of raws.slice(1)) {
      const lmeta = { ...safeJsonParse(raw.metadata_json, {}), merged_into: targetId, merged_at: runNow, merged_by_run: runId };
      db.prepare("UPDATE memories SET status = 'merged', superseded_by = ?, metadata_json = ?, updated_at = ?, version = COALESCE(version, 1) + 1 WHERE id = ?")
        .run(targetId, JSON.stringify(lmeta), runNow, raw.id);
      writeRev(raw.id, raw, rawMemoryRow(raw.id), { reason: `consolidation:merge_facts:${runId}`, model: modelName, evidenceIds: [targetId] });
      after.push(rawMemoryRow(raw.id));
    }
    return {
      ok: true, targetId, decision: 'merge',
      beforeEntries: raws.map((r) => snapshotOf('memories', r)),
      afterEntries: after.map((r) => snapshotOf('memories', r)),
      created: [],
    };
  }

  function applySlotMergeOp(op) {
    const { runNow, runId, modelName } = activeCtx;
    const keeperId = String(op.targetId || '');
    const loserIds = (op.sourceIds || []).map(String);
    const raws = [keeperId, ...loserIds].map(getSlotRow);
    if (raws.some((r) => !r || r.status !== 'active')) return { skipped: 'source_changed' };
    const keeper = raws[0];
    const losers = raws.slice(1);
    const sources = uniqBy([...safeJsonParse(keeper.sources_json, []), ...losers.flatMap((r) => safeJsonParse(r.sources_json, []))], (x) => JSON.stringify(x));
    const confidence = Math.max(Number(keeper.confidence || 0), ...losers.map((r) => Number(r.confidence || 0)));
    const ownerConfirmed = [keeper, ...losers].some((r) => Number(r.owner_confirmed || 0) === 1) ? 1 : 0;
    const lastConfirmed = Math.max(0, ...[keeper, ...losers].map((r) => Number(r.last_confirmed_at || 0))) || null;
    const memoryId = keeper.memory_id || losers.find((r) => r.memory_id)?.memory_id || null;
    const valueNorm = op.plan?.canonical || keeper.value_norm;
    db.prepare('UPDATE owner_profile_slots SET value_norm = ?, sources_json = ?, confidence = ?, owner_confirmed = ?, last_confirmed_at = ?, memory_id = ?, updated_at = ? WHERE id = ?')
      .run(valueNorm, toJson(sources, []), confidence, ownerConfirmed, lastConfirmed, memoryId, runNow, keeperId);
    const after = [getSlotRow(keeperId)];
    writeRev(`slot:${keeperId}`, keeper, after[0], { reason: `consolidation:merge_slots:${runId}`, model: modelName });
    for (const l of losers) {
      db.prepare("UPDATE owner_profile_slots SET status = 'superseded', superseded_by = ?, valid_to = ?, updated_at = ? WHERE id = ?")
        .run(keeperId, runNow, runNow, l.id);
      const la = getSlotRow(l.id);
      writeRev(`slot:${l.id}`, l, la, { reason: `consolidation:merge_slots:${runId}`, model: modelName });
      after.push(la);
    }
    return {
      ok: true, targetId: keeperId, decision: 'merge',
      beforeEntries: raws.map((r) => snapshotOf('owner_profile_slots', r)),
      afterEntries: after.map((r) => snapshotOf('owner_profile_slots', r)),
      created: [],
    };
  }

  function applyAnchorOp(op) {
    const { runNow, runId } = activeCtx;
    const raw = rawMemoryRow(op.sourceIds?.[0]);
    if (!raw || raw.status !== 'active') return { skipped: 'source_changed' };
    const exists = db.prepare("SELECT 1 AS x FROM review_queue WHERE type = 'anchor' AND ref_id = ? LIMIT 1").get(raw.id);
    if (exists) return { skipped: 'anchor_exists' };
    const reviewId = newId('rv');
    const payload = { ...(op.plan?.anchor || {}), runId, memoryId: raw.id, createdAt: runNow };
    db.prepare("INSERT INTO review_queue (id, type, ref_id, payload_json, status, reason, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?)")
      .run(reviewId, 'anchor', raw.id, toJson(payload, {}), 'pending', 'first_time_owner_related', runNow, null);
    const row = getReviewRow(reviewId);
    return {
      ok: true, targetId: null, reviewId, decision: 'queue',
      beforeEntries: [], afterEntries: [snapshotOf('review_queue', row)],
      created: [{ table: 'review_queue', id: reviewId }],
    };
  }

  function applyPromiseOp(op) {
    const { runNow, runId, modelName, c } = activeCtx;
    const raw = rawMemoryRow(op.sourceIds?.[0]);
    if (!raw || raw.status !== 'active') return { skipped: 'source_changed' };
    const m = parseMemoryRow(raw);
    const d = m.details || {};
    if ((d.status || 'open') !== 'open') return { skipped: 'promise_not_open' };
    const dueAt = parseTimeValue(d.dueAt ?? d.due_at);
    if (!Number.isFinite(dueAt)) return { skipped: 'no_due' };
    const stale = !!op.plan?.stale;
    const overdueDays = Math.max(0, Number(op.plan?.overdueDayLimit ?? c.promiseOverdueDays));
    const newDetails = {
      ...d, needsConfirm: true, overdue: true,
      overdueDays: Math.floor((runNow - dueAt) / DAY_MS),
      overdueSince: d.overdueSince ?? dueAt + (op.plan?.overdueDayLimit ?? overdueDays) * DAY_MS,
    };
    if (stale) newDetails.stale = true;
    if (d.needsConfirm === true && (!stale || d.stale === true) && raw.quality_flag) return { skipped: 'already_flagged' };
    const newMeta = { ...(m.metadata || {}), needsConfirm: true, ...(stale ? { stale: true } : {}) };
    const flag = raw.quality_flag || 'needs_confirm';
    db.prepare('UPDATE memories SET details_json = ?, metadata_json = ?, quality_flag = ?, updated_at = ?, version = COALESCE(version, 1) + 1 WHERE id = ?')
      .run(toJson(newDetails, {}), JSON.stringify(newMeta), flag, runNow, raw.id);
    writeRev(raw.id, raw, rawMemoryRow(raw.id), { reason: `consolidation:promise_flag:${runId}`, model: modelName });
    return {
      ok: true, targetId: raw.id, decision: stale ? 'mark_stale' : 'mark_overdue',
      beforeEntries: [snapshotOf('memories', raw)], afterEntries: [snapshotOf('memories', rawMemoryRow(raw.id))], created: [],
    };
  }

  function applyQualityOp(op) {
    const { runNow, runId } = activeCtx;
    const raw = rawMemoryRow(op.sourceIds?.[0]);
    if (!raw || raw.status !== 'active') return { skipped: 'source_changed' };
    const exists = db.prepare("SELECT 1 AS x FROM review_queue WHERE type = 'quality' AND ref_id = ? AND status = 'pending' LIMIT 1").get(raw.id);
    if (exists) return { skipped: 'review_exists' };
    const reviewId = newId('rv');
    const payload = {
      kind: 'quality', memoryId: raw.id, quality: raw.quality_flag, title: raw.title,
      reason: op.reason || 'quality', runId, createdAt: runNow,
    };
    db.prepare("INSERT INTO review_queue (id, type, ref_id, payload_json, status, reason, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?)")
      .run(reviewId, 'quality', raw.id, toJson(payload, {}), 'pending', op.reason || 'quality', runNow, null);
    const row = getReviewRow(reviewId);
    return {
      ok: true, targetId: null, reviewId, decision: 'review',
      beforeEntries: [], afterEntries: [snapshotOf('review_queue', row)],
      created: [{ table: 'review_queue', id: reviewId }],
    };
  }

  function applyReviewExpireOp(op) {
    const { runNow } = activeCtx;
    const raw = getReviewRow(op.sourceIds?.[0]);
    if (!raw || raw.status !== 'pending') return { skipped: 'source_changed' };
    const newReason = raw.reason ? `${raw.reason} [expired]` : 'expired';
    db.prepare("UPDATE review_queue SET status = 'expired', resolved_at = ?, resolved_by = 'system', reason = ? WHERE id = ?")
      .run(runNow, newReason, raw.id);
    return {
      ok: true, targetId: raw.id, decision: 'expire_review',
      beforeEntries: [snapshotOf('review_queue', raw)], afterEntries: [snapshotOf('review_queue', getReviewRow(raw.id))], created: [],
    };
  }

  function applyLexiconExpireOp(op) {
    const { runNow, runId, modelName } = activeCtx;
    const raw = rawMemoryRow(op.sourceIds?.[0]);
    if (!raw || raw.kind !== 'lexicon' || raw.status !== 'candidate') return { skipped: 'not_candidate' };
    db.prepare("UPDATE memories SET status = 'expired', updated_at = ?, version = COALESCE(version, 1) + 1 WHERE id = ?").run(runNow, raw.id);
    writeRev(raw.id, raw, rawMemoryRow(raw.id), { reason: `consolidation:lexicon_expire:${runId}`, model: modelName });
    return {
      ok: true, targetId: raw.id, decision: 'expire_lexicon',
      beforeEntries: [snapshotOf('memories', raw)], afterEntries: [snapshotOf('memories', rawMemoryRow(raw.id))], created: [],
    };
  }

  function applyOp(op) {
    switch (op.opType) {
      case 'merge_episodes': return applySummaryOp(op);
      case 'merge_facts': return applyFactMergeOp(op);
      case 'merge_slots': return applySlotMergeOp(op);
      case 'anchor_candidate': return applyAnchorOp(op);
      case 'mark_stale': return applyPromiseOp(op);
      case 'mark_quality': return applyQualityOp(op);
      case 'expire_candidate': return op.decision === 'expire_review' ? applyReviewExpireOp(op) : applyLexiconExpireOp(op);
      default: return { skipped: 'unknown_op' };
    }
  }

  // ── 报告文本 ──────────────────────────────────────────────────────
  function buildReportText({ startedAt, timeZone, dryRun, stats, model, durationMs, status, rejects, timedOut }) {
    const dry = dryRun ? stats : null;
    const sum = dryRun ? {
      summaries: stats.projectedSummaries, episodesMerged: stats.projectedEpisodesMerged,
      factGroups: stats.projectedFactGroups, factsMerged: stats.projectedFactsMerged,
      slotGroups: stats.projectedSlotGroups, slotsSuperseded: stats.projectedSlotsSuperseded,
      anchors: stats.projectedAnchors, promisesOverdue: stats.projectedPromises, promisesStale: stats.projectedPromisesStale,
      quality: stats.projectedQuality, lexiconExpired: stats.projectedLexiconExpired, reviewsExpired: stats.projectedReviewsExpired,
    } : {
      summaries: stats.summariesCreated, episodesMerged: stats.episodesMerged,
      factGroups: stats.factGroupsMerged, factsMerged: stats.factsMerged,
      slotGroups: stats.slotGroupsMerged, slotsSuperseded: stats.slotsSuperseded,
      anchors: stats.anchorsQueued, promisesOverdue: stats.promisesOverdue, promisesStale: stats.promisesStale,
      quality: stats.qualityReviewed, lexiconExpired: stats.lexiconExpired, reviewsExpired: stats.reviewsExpired,
    };
    const lines = [];
    lines.push(`【睡眠整理 · ${formatDateTime(startedAt, timeZone)}】${dryRun ? '（干跑预览，不写业务数据）' : ''}`);
    lines.push(`- ${dryRun ? '预计' : ''}归并经历：${sum.summaries} 组 → ${sum.summaries} 条摘要（原文 ${sum.episodesMerged} 条标 merged；证据全保留）`);
    lines.push(`- ${dryRun ? '预计' : ''}合并重复事实：${sum.factsMerged} 条（${sum.factGroups} 组）`);
    lines.push(`- ${dryRun ? '预计' : ''}槽位同义归并：${sum.slotsSuperseded} 项（${sum.slotGroups} 组）`);
    lines.push(`- ${dryRun ? '预计' : ''}里程碑候选：${sum.anchors} 条 → 进待确认队列（不自动入永久库）`);
    lines.push(`- ${dryRun ? '预计' : ''}约定：${sum.promisesOverdue} 条标“待确认”，其中 ${sum.promisesStale} 条标 stale`);
    lines.push(`- ${dryRun ? '预计' : ''}质量清理：${sum.quality} 条进复核；黑话候选过期 ${sum.lexiconExpired} 条；过期待确认 ${sum.reviewsExpired} 条`);
    if (rejects?.length) lines.push(`- 被拒/跳过：${rejects.length} 条（不写库，原文保留）`);
    if (stats.opsSkippedByLimit) lines.push(`- 超出预算未处理：${stats.opsSkippedByLimit} 项（留待下一轮）`);
    if (timedOut) lines.push('- 本次超时提前结束（已完成部分保留，可回滚）');
    lines.push(`- ${dryRun ? '预计操作' : '实际 op'}：${dryRun ? stats.projectedOps : stats.opsApplied} 条；耗时 ${(durationMs / 1000).toFixed(1)}s；模型 ${model || '未使用'}；状态 ${status}${dryRun ? '' : '；可整体回滚'}`);
    return lines.join('\n');
  }

  function fillProjected(stats, withinBudget) {
    const s = summarizeOps(withinBudget);
    stats.projectedOps = s.ops;
    stats.projectedSummaries = s.summaries;
    stats.projectedEpisodesMerged = s.episodesMerged;
    stats.projectedFactGroups = s.factGroups;
    stats.projectedFactsMerged = s.factsMerged;
    stats.projectedSlotGroups = s.slotGroups;
    stats.projectedSlotsSuperseded = s.slotsSuperseded;
    stats.projectedAnchors = s.anchors;
    stats.projectedPromises = s.promises;
    stats.projectedPromisesStale = s.promisesStale;
    stats.projectedQuality = s.quality;
    stats.projectedLexiconExpired = s.lexiconExpired;
    stats.projectedReviewsExpired = s.reviewsExpired;
  }

  function fillApplied(stats, appliedInfo) {
    for (const a of appliedInfo) {
      stats.opsApplied++;
      if (a.opType === 'merge_episodes') {
        stats.summariesCreated++;
        stats.episodesMerged += (a.sourceIds || []).length;
      } else if (a.opType === 'merge_facts') {
        stats.factGroupsMerged++;
        stats.factsMerged += (a.sourceIds || []).length;
      } else if (a.opType === 'merge_slots') {
        stats.slotGroupsMerged++;
        stats.slotsSuperseded += (a.sourceIds || []).length;
      } else if (a.opType === 'anchor_candidate') {
        stats.anchorsQueued++;
      } else if (a.opType === 'mark_stale') {
        stats.promisesFlagged++;
        stats.promisesOverdue++;
        if (a.decision === 'mark_stale') stats.promisesStale++;
      } else if (a.opType === 'mark_quality') {
        stats.qualityReviewed++;
      } else if (a.opType === 'expire_candidate') {
        if (a.decision === 'expire_lexicon') stats.lexiconExpired++;
        else if (a.decision === 'expire_review') stats.reviewsExpired++;
      }
    }
    stats.merged = stats.episodesMerged + stats.factsMerged;
    stats.summarized = stats.summariesCreated;
    stats.archived = 0;
    stats.rejects = stats.rejects || 0;
  }

  function parseRunRow(row) {
    if (!row) return null;
    return {
      runId: row.run_id, startedAt: row.started_at, finishedAt: row.finished_at,
      status: row.status || 'running', dryRun: !!row.dry_run, model: row.model || '',
      opsCount: Number(row.ops_count || 0), merged: Number(row.merged || 0),
      summarized: Number(row.summarized || 0), archived: Number(row.archived || 0),
      rolledBackAt: row.rolled_back_at || null, report: safeJsonParse(row.report_json, {}) || {},
      error: row.error || null,
    };
  }

  function resultFromRow(row) {
    const run = parseRunRow(row);
    const report = run.report || {};
    return {
      ok: run.status === 'ok', runId: run.runId, status: run.status, dryRun: run.dryRun,
      trigger: report.trigger || null, startedAt: run.startedAt, finishedAt: run.finishedAt,
      durationMs: report.durationMs ?? 0, model: run.model || '', opsCount: run.opsCount,
      merged: run.merged, summarized: run.summarized, archived: run.archived,
      report, reportText: report.reportText || '', ops: report.ops || [], rejects: report.rejects || [],
      error: run.error || null, run, timedOut: run.status === 'timeout' || !!report.timedOut,
    };
  }

  async function callLlm(activeLlmObj, prompt, remaining, c) {
    let timer = null;
    const ac = new AbortController();
    if (Number.isFinite(remaining) && remaining > 0) {
      timer = setTimeout(() => { try { ac.abort(); } catch {} }, Math.max(1, Math.floor(remaining)));
      if (typeof timer.unref === 'function') timer.unref();
    }
    try {
      return await activeLlmObj.complete({
        system: prompt.system, messages: prompt.messages,
        temperature: prompt.temperature ?? c.temperature, maxTokens: prompt.maxTokens ?? c.maxTokens,
        signal: ac.signal, purpose: 'memory_consolidation',
      });
    } catch (e) {
      if (ac.signal.aborted) {
        const err = new Error('consolidation timeout');
        err.code = 'consolidation_timeout';
        throw err;
      }
      throw e;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function accumulateUsage(res, tokens) {
    try {
      const u = res?.usage || res?.usage_metadata || {};
      const inTok = Number(u.inputTokens ?? u.input_tokens ?? u.promptTokens ?? u.prompt_tokens ?? u.input ?? 0) || 0;
      const outTok = Number(u.outputTokens ?? u.output_tokens ?? u.completionTokens ?? u.completion_tokens ?? u.output ?? 0) || 0;
      tokens.in += inTok;
      tokens.out += outTok;
    } catch {}
  }

  // ── 一次整理的执行（run / preview 共用）─────────────────────────────
  async function execute(opts = {}, meta = { persistRun: true }) {
    const options = isPlainObject(opts) ? opts : {};
    const persistRun = meta.persistRun !== false;
    const c = getC();
    const dryRun = options.dryRun === undefined ? !!c.dryRunDefault : !!options.dryRun;
    const trigger = TRIGGERS.has(String(options.trigger)) ? String(options.trigger) : 'manual';
    const runNow = Number(options.now ?? nowMs());
    const maxClusters = Math.max(0, Math.trunc(finiteOr(options.maxClusters, c.maxClusters, 0)));
    const maxOps = Math.max(0, Math.trunc(finiteOr(options.maxOps, c.maxOps, 0)));
    const maxMinutes = Math.max(0, finiteOr(options.maxMinutes, c.maxMinutes, 0));
    const modelName = resolveModelName(c);

    if (running) {
      return { ok: false, busy: true, code: 'already_running', error: '睡眠整理正在运行，请稍后再试', runId: null };
    }
    running = true;

    let runId = persistRun ? (options.runId ? String(options.runId) : newId('consol')) : 'preview';
    let startedReal = Date.now();
    const tokens = { in: 0, out: 0 };
    const rejects = [];
    const skips = [];
    const warnings = [];
    const plannedOps = [];
    const stats = emptyStats();
    let timedOut = false;
    let appliedInfo = [];
    let activeLlmObj = activeLlm();

    try {
      // 同 runId 的重试/幂等
      if (persistRun) {
        // 跨实例单实例锁：同一时刻只允许一个 running 的整理（过期 running 行不阻塞）。
        const lockWindow = Math.max(maxMinutes * 60000, 30 * 60000);
        const activeRun = db.prepare("SELECT run_id FROM consolidation_runs WHERE status = 'running' AND started_at >= ? AND run_id != ? LIMIT 1")
          .get(runNow - lockWindow, runId);
        if (activeRun) {
          return { ok: false, busy: true, code: 'already_running', error: '睡眠整理正在运行，请稍后再试', runId: null };
        }
        const existing = options.runId ? getRunRow(runId) : null;
        if (existing) {
          if (existing.status === 'ok' || existing.status === 'timeout' || existing.status === 'rolled_back') {
            const cached = resultFromRow(existing);
            if (existing.status === 'rolled_back') { cached.ok = false; cached.code = 'run_rolled_back'; cached.idempotent = true; }
            else cached.idempotent = true;
            return cached;
          }
          // failed / running（上次崩溃）：重置 run 记录后重试（无历史 op 时安全）
          db.prepare("UPDATE consolidation_runs SET started_at = ?, finished_at = NULL, status = 'running', dry_run = ?, model = ?, ops_count = 0, merged = 0, summarized = 0, archived = 0, report_json = '{}', error = NULL WHERE run_id = ?")
            .run(runNow, dryRun ? 1 : 0, modelName, runId);
        } else {
          db.prepare('INSERT INTO consolidation_runs (run_id, started_at, status, dry_run, model, ops_count, merged, summarized, archived, report_json, error) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
            .run(runId, runNow, 'running', dryRun ? 1 : 0, modelName, 0, 0, 0, 0, '{}', null);
        }
      }

      const budgetMs = maxMinutes * 60000;
      const elapsedMs = () => Math.max(Date.now() - startedReal, Math.max(0, nowMs() - runNow));
      const remainingMs = () => budgetMs - elapsedMs();
      activeCtx = { runNow, runId, modelName, c };

      // Phase 0/1：取数 + 候选
      const epCandidates = loadEpisodes(runNow, c);
      const factCandidates = loadFacts();
      const epEntMap = loadEntityMap(epCandidates.map((m) => m.id));
      const factEntMap = loadEntityMap(factCandidates.map((m) => m.id));
      const synMap = buildSynonymMap(c.synonyms);
      const epDescs = epCandidates.map((m) => describeMemory(m, epEntMap.get(m.id) || [], c, synMap));
      const factDescs = factCandidates.map((m) => describeMemory(m, factEntMap.get(m.id) || [], c, synMap));
      const vectors = await loadVectors([...epCandidates, ...factCandidates], c);

      const epClusters = clusterEpisodes(epDescs, vectors, c);
      const clustersToProcess = epClusters.slice(0, maxClusters);
      stats.clustersFound = epClusters.length;
      stats.clustersLimited = Math.max(0, epClusters.length - clustersToProcess.length);

      // Phase 2：episode 簇 → LLM 归纳 + 校验
      if (remainingMs() <= 0) timedOut = true;
      for (const group of clustersToProcess) {
        if (timedOut) break;
        if (remainingMs() <= 0) { timedOut = true; break; }
        const sourceIds = group.map((m) => m.id);
        if (findExistingSummary(sourceIds)) { stats.clustersSkippedExisting++; continue; }
        if (!activeLlmObj || typeof activeLlmObj.complete !== 'function') {
          throw new ConsolidationError('llm_unavailable', '模型不可用，本次不修改任何记忆');
        }
        const prompt = buildClusterPrompt({
          memories: group.map((m) => ({ ...m, entities: epEntMap.get(m.id) || [] })),
          now: runNow, timeZone: c.timeZone, temperature: c.temperature, maxTokens: c.maxTokens,
        });
        let res;
        try {
          res = await callLlm(activeLlmObj, prompt, remainingMs(), c);
        } catch (e) {
          if (e?.code === 'consolidation_timeout' || remainingMs() <= 0) { timedOut = true; break; }
          const err = new ConsolidationError('llm_failed', `模型调用失败：${e?.message || e}`);
          err.cause = e;
          throw err;
        }
        accumulateUsage(res, tokens);
        const parsed = parseStrictJson(res);
        if (!parsed.ok) {
          rejects.push({ cluster: sourceIds, reason: 'invalid_json', detail: parsed.error });
          stats.clustersRejected++;
          continue;
        }
        const materialText = materialTextOf(group, epEntMap);
        const checked = validateClusterOutput(parsed.value, group, materialText, c);
        if (!checked.ok) {
          if (checked.keep) { stats.clustersKept++; continue; }
          rejects.push({ cluster: sourceIds, reason: checked.reason, detail: checked.detail ?? null });
          stats.clustersRejected++;
          continue;
        }
        stats.clustersConsidered++;
        plannedOps.push({
          opType: 'merge_episodes', sourceIds, targetId: null,
          decision: checked.out.decision || 'merge', reason: 'episode_cluster_summary',
          modelVerdict: checked.out,
        });
      }

      // 超时则不再规划后续确定性任务
      if (!timedOut) {
        if (remainingMs() <= 0) {
          timedOut = true;
        } else {
          // fact 去重合并
          plannedOps.push(...planFactMerges(factDescs, vectors, c));
          // 槽位同义合并
          plannedOps.push(...planSlotMerges(c, synMap));
          // anchor 候选
          plannedOps.push(...planAnchors());
          // promise overdue / stale
          plannedOps.push(...planPromises(runNow, c));
          // 质量清理
          plannedOps.push(...planQuality(runNow, c));
        }
      }

      stats.opsPlanned = plannedOps.length;
      const withinBudget = plannedOps.slice(0, maxOps);
      stats.opsSkippedByLimit = Math.max(0, plannedOps.length - withinBudget.length);
      fillProjected(stats, withinBudget);
      stats.rejects = rejects.length;

      // Phase 3：写库（单个事务；任一步异常整批回滚）
      if (!dryRun && withinBudget.length) {
        try {
          transaction(db, () => {
            for (let i = 0; i < withinBudget.length; i++) {
              if (!timedOut && remainingMs() <= 0) {
                timedOut = true;
                stats.opsSkippedByTimeout = withinBudget.length - i;
                break;
              }
              const op = withinBudget[i];
              const result = applyOp(op);
              if (!result || result.skipped) {
                stats.opsSkippedStale++;
                skips.push({ opType: op.opType, sourceIds: op.sourceIds || [], reason: result?.skipped || 'skipped' });
                continue;
              }
              const opId = newId('cop');
              const targetId = result.targetId ?? op.targetId ?? null;
              const decision = result.decision ?? op.decision ?? '';
              db.prepare('INSERT INTO consolidation_ops (id, run_id, op_type, source_ids_json, target_id, decision, reason, model_verdict, before_json, after_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
                .run(opId, runId, op.opType, toJson(op.sourceIds || [], []), targetId, String(decision || ''), String(op.reason || ''),
                  op.modelVerdict ? toJson(op.modelVerdict, {}) : null,
                  toJson({ entries: result.beforeEntries || [], created: result.created || [] }, {}),
                  toJson({ entries: result.afterEntries || [] }, {}), runNow);
              appliedInfo.push({
                id: opId, opType: op.opType, sourceIds: (op.sourceIds || []).map(String), targetId,
                reviewId: result.reviewId ?? null, decision: String(decision || ''), reason: String(op.reason || ''),
              });
            }
          });
        } catch (e) {
          // 外层事务已回滚；清空已记录应用信息
          appliedInfo = [];
          throw e;
        }
      }

      if (!dryRun) fillApplied(stats, appliedInfo);
      stats.merged = stats.episodesMerged + stats.factsMerged;
      stats.summarized = stats.summariesCreated;
      stats.archived = 0;

      const status = timedOut ? 'timeout' : 'ok';
      const error = timedOut ? 'timeout' : null;
      const finishedAt = Math.max(runNow, nowMs());
      const durationMs = Math.max(0, Math.round(elapsedMs()));

      const previewOps = withinBudget.map((op) => {
        const preview = { opType: op.opType, sourceIds: op.sourceIds || [], targetId: op.targetId ?? null, decision: op.decision || '', reason: op.reason || '', planned: true };
        if (op.opType === 'merge_episodes' && op.modelVerdict) {
          preview.target = { kind: op.modelVerdict.kind, title: op.modelVerdict.title, content: op.modelVerdict.content, summary: op.modelVerdict.summary, importance: op.modelVerdict.importance, entities: op.modelVerdict.entities || [] };
        } else if (op.opType === 'anchor_candidate') preview.anchor = op.plan?.anchor || null;
        else if (op.opType === 'merge_slots') preview.canonical = op.plan?.canonical || null;
        return preview;
      });
      const report = {
        runId: persistRun ? runId : null, trigger, dryRun, promptVersion: CONSOLIDATION_PROMPT_VERSION,
        model: modelName, startedAt: runNow, finishedAt, durationMs, status, error,
        tokens, stats, rejects, skips, warnings,
        ops: dryRun ? previewOps : appliedInfo,
        merged: stats.merged, summarized: stats.summarized, archived: stats.archived, opsCount: stats.opsApplied,
        timedOut, rollbackable: !dryRun && appliedInfo.length > 0,
        budget: {
          maxClusters, maxOps, maxMinutes, windowDays: c.windowDays, episodeClusterMin: c.minCluster,
          similarityThreshold: c.similarityThreshold, factDedupeSimilarity: c.factDedupeSimilarity,
        },
        reportText: '',
      };
      report.reportText = buildReportText({ startedAt: runNow, timeZone: c.timeZone, dryRun, stats, model: modelName, durationMs, status, rejects, timedOut });

      if (persistRun) {
        db.prepare('UPDATE consolidation_runs SET finished_at = ?, status = ?, model = ?, ops_count = ?, merged = ?, summarized = ?, archived = ?, report_json = ?, error = ? WHERE run_id = ?')
          .run(finishedAt, status, modelName, stats.opsApplied, stats.merged, stats.summarized, stats.archived, JSON.stringify(report), error, runId);
        if (status === 'ok' || status === 'timeout') {
          try {
            db.prepare('INSERT INTO sleep_reports (id, run_id, at, text, stats_json) VALUES (?,?,?,?,?)')
              .run(newId('slp'), runId, finishedAt, report.reportText, JSON.stringify({ status, trigger, dryRun, stats, tokens }));
          } catch (e) { logger?.debug?.(`睡眠报告写入失败：${e?.message || e}`); }
        }
        try { memory.audit?.('consolidation_run', { actor: 'system', detail: { runId, trigger, dryRun, status, ops: stats.opsApplied, merged: stats.merged, summarized: stats.summarized } }); } catch {}
      }

      return {
        ok: status === 'ok', runId: persistRun ? runId : null, status, dryRun, trigger,
        startedAt: runNow, finishedAt, durationMs, model: modelName,
        opsCount: stats.opsApplied, merged: stats.merged, summarized: stats.summarized, archived: stats.archived,
        report, reportText: report.reportText, ops: report.ops, rejects, error,
        timedOut, preview: !persistRun, busy: false,
      };
    } catch (e) {
      const errMsg = String(e?.message || e);
      const failedStatus = 'failed';
      logger?.warn?.(`睡眠整理失败：${errMsg}`);
      const finishedAt = Math.max(runNow, nowMs());
      const durationMs = Math.max(0, Math.round(Math.max(Date.now() - startedReal, 0)));
      const failStats = { ...emptyStats(), opsPlanned: plannedOps.length, rejects: rejects.length };
      const report = {
        runId: persistRun ? runId : null, trigger, dryRun, promptVersion: CONSOLIDATION_PROMPT_VERSION,
        model: modelName, startedAt: runNow, finishedAt, durationMs, status: failedStatus, error: errMsg,
        tokens, stats: failStats, rejects, skips, warnings, ops: [], timedOut: false, rollbackable: false,
        reportText: '',
      };
      report.reportText = buildReportText({ startedAt: runNow, timeZone: c.timeZone, dryRun, stats: failStats, model: modelName, durationMs, status: failedStatus, rejects, timedOut: false });
      if (persistRun) {
        try {
          db.prepare("UPDATE consolidation_runs SET finished_at = ?, status = 'failed', model = ?, ops_count = 0, merged = 0, summarized = 0, archived = 0, report_json = ?, error = ? WHERE run_id = ?")
            .run(finishedAt, modelName, JSON.stringify(report), errMsg, runId);
        } catch (e2) { logger?.warn?.(`睡眠整理失败状态写入失败：${e2?.message || e2}`); }
      }
      return {
        ok: false, runId: persistRun ? runId : null, status: failedStatus, dryRun, trigger,
        startedAt: runNow, finishedAt, durationMs, model: modelName,
        opsCount: 0, merged: 0, summarized: 0, archived: 0,
        report, reportText: report.reportText, ops: [], rejects, error: errMsg, timedOut: false, preview: !persistRun, busy: false,
      };
    } finally {
      activeCtx = null;
      running = false;
    }
  }

  async function run(opts = {}) { return execute(opts, { persistRun: true }); }
  async function preview(opts = {}) { return execute({ ...(opts || {}), dryRun: true }, { persistRun: false }); }

  // ── 整 run 回滚 ──────────────────────────────────────────────────
  function rollback(runIdRaw) {
    const id = String(runIdRaw || '');
    const runRow = getRunRow(id);
    if (!runRow) throw new ConsolidationError('not_found', `整理运行不存在：${id}`);
    if (runRow.rolled_back_at) {
      return { ok: true, runId: id, alreadyRolledBack: true, rolledBackAt: runRow.rolled_back_at, restored: 0, reopenedGaps: 0, skipped: [] };
    }
    if (runRow.status === 'running' && running) throw new ConsolidationError('run_running', '该整理仍在运行，无法回滚');
    const nowV = nowMs();
    const modelN = resolveModelName(getC());
    const ops = db.prepare('SELECT * FROM consolidation_ops WHERE run_id = ? ORDER BY rowid DESC').all(id);
    const skipped = [];
    let restored = 0;
    let reopenedGaps = 0;
    let needRebuildFts = false;
    transaction(db, () => {
      for (const op of ops) {
        const before = safeJsonParse(op.before_json, null);
        if (!before) continue;
        const after = safeJsonParse(op.after_json, null);
        const afterRows = new Map();
        for (const entry of after?.entries || []) {
          if (entry?.table && entry?.row?.id) afterRows.set(`${entry.table}:${entry.row.id}`, entry.row);
        }
        for (const created of before.created || []) {
          if (!created || !created.table || !created.id) continue;
          if (created.table === 'review_queue') {
            const cur = getReviewRow(created.id);
            if (!cur) continue;
            if (cur.status === 'pending') {
              db.prepare('DELETE FROM review_queue WHERE id = ?').run(cur.id);
              restored++;
            } else {
              skipped.push({ opId: op.id, table: 'review_queue', id: created.id, reason: 'review_resolved' });
            }
            continue;
          }
          if (created.table === 'memories') {
            const cur = rawMemoryRow(created.id);
            if (!cur) continue;
            // 定向修复先于 archived 判定：即便该记忆在 rollback 前已被手动归档，也要撤销写入钩子对其的自动销账；
            // 手动回答或已指向其它记忆的缺口不动，last_asked_at 保留（冷却仍生效）
            const reopened = db.prepare(`UPDATE memory_gaps SET status = 'open', resolution_memory_id = NULL, resolution_note = NULL,
              updated_at = ? WHERE resolution_memory_id = ? AND status = 'answered' AND resolution_note LIKE ?`)
              .run(nowV, cur.id, `${AUTO_RESOLVED_NOTE_PREFIX}%`);
            reopenedGaps += Number(reopened.changes || 0);
            if (cur.status === 'archived') continue;
            const meta = { ...safeJsonParse(cur.metadata_json, {}), rolled_back_by: id, rolled_back_at: nowV };
            db.prepare("UPDATE memories SET status = 'archived', metadata_json = ?, updated_at = ?, version = COALESCE(version, 1) + 1 WHERE id = ?")
              .run(JSON.stringify(meta), nowV, cur.id);
            writeRev(cur.id, cur, rawMemoryRow(cur.id), { reason: `consolidation:rollback:${id}`, model: modelN });
            restored++;
            continue;
          }
        }
        for (const entry of before.entries || []) {
          if (!entry || !entry.table || !entry.row || !entry.row.id) continue;
          const table = entry.table;
          const row = entry.row;
          if (!ROLLBACK_TABLES.has(table)) continue;
          const current = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(row.id) || null;
          const expectedAfter = afterRows.get(`${table}:${row.id}`) || null;
          if (!current || !expectedAfter || !snapshotRowsEqual(current, expectedAfter)) {
            skipped.push({
              opId: op.id, table, id: row.id,
              reason: !current ? 'missing_after_run' : (!expectedAfter ? 'missing_after_snapshot' : 'changed_after_run'),
              currentVersion: current?.version ?? null,
              afterVersion: expectedAfter?.version ?? null,
            });
            continue;
          }
          if (table === 'memories') {
            const ok = restoreRawRow('memories', row);
            if (!ok) continue;
            if (!current) needRebuildFts = true;
            writeRev(row.id, current, row, { reason: `consolidation:rollback:${id}`, model: modelN });
            restored++;
          } else if (table === 'owner_profile_slots') {
            const ok = restoreRawRow('owner_profile_slots', row);
            if (!ok) continue;
            writeRev(`slot:${row.id}`, current, row, { reason: `consolidation:rollback:${id}`, model: modelN });
            restored++;
          } else if (table === 'review_queue') {
            const ok = restoreRawRow('review_queue', row);
            if (ok) restored++;
          }
        }
      }
    });
    if (needRebuildFts) { try { memory.rebuildFts?.(); } catch {} }
    const prevReport = safeJsonParse(runRow.report_json, {}) || {};
    const rbInfo = { at: nowV, ops: ops.length, restored, reopenedGaps, skipped };
    const newReport = { ...prevReport, rolledBack: rbInfo };
    db.prepare("UPDATE consolidation_runs SET status = 'rolled_back', rolled_back_at = ?, report_json = ? WHERE run_id = ?")
      .run(nowV, JSON.stringify(newReport), id);
    try { memory.audit?.('consolidation_rollback', { actor: 'system', detail: { runId: id, restored, skipped: skipped.length, reopenedGaps } }); } catch {}
    return { ok: true, runId: id, alreadyRolledBack: false, rolledBackAt: nowV, restored, reopenedGaps, skipped, status: 'rolled_back' };
  }

  // ── 调度 / 状态 ──────────────────────────────────────────────────
  function lastActivityAt(nowV) {
    let t = 0;
    try { t = Math.max(t, Number(db.prepare('SELECT MAX(ts) AS t FROM events WHERE ts <= ?').get(nowV)?.t || 0)); } catch {}
    try { t = Math.max(t, Number(db.prepare('SELECT MAX(last_activity_at) AS t FROM working_states WHERE last_activity_at <= ?').get(nowV)?.t || 0)); } catch {}
    return t;
  }

  function isIdle(nowV, c) {
    if (!(c.idleMin > 0)) return true;
    const last = lastActivityAt(nowV);
    return !last || (nowV - last) >= c.idleMin * 60000;
  }

  function countNewActiveMemories() {
    let since = 0;
    try {
      const r = db.prepare("SELECT MAX(finished_at) AS t FROM consolidation_runs WHERE dry_run = 0 AND status IN ('ok','timeout')").get();
      since = Number(r?.t || 0);
    } catch {}
    try {
      return Number(db.prepare("SELECT COUNT(*) AS c FROM memories WHERE status = 'active' AND deleted_at IS NULL AND created_at > ?").get(since)?.c || 0);
    } catch { return 0; }
  }

  async function tick(nowOverride) {
    const c = getC();
    const nowV = nowOverride !== undefined ? Number(nowOverride) : nowMs();
    if (!c.enabled) return { ok: true, skipped: 'disabled', triggered: null };
    if (tickRunning) return { ok: false, skipped: 'tick_busy', triggered: null };
    if (running) return { ok: true, skipped: 'busy', triggered: null };
    if (!isIdle(nowV, c)) return { ok: true, skipped: 'not_idle', triggered: null };
    tickRunning = true;
    try {
      // 1) 每日定时（到点且今天尚未成功触发；当天补跑也走这里）
      const today = dateKeyInZone(nowV, c.timeZone);
      const scheduled = scheduledMsForDateKey(today, c.time, c.timeZone);
      const lastDay = getMeta(db, META_SCHEDULE_DAY, '');
      if (Number.isFinite(scheduled) && nowV >= scheduled && lastDay !== today) {
        const res = await execute({ now: nowV, trigger: 'scheduled' }, { persistRun: true });
        if (res && !res.busy && (res.status === 'ok' || res.status === 'timeout')) {
          try { setMeta(db, META_SCHEDULE_DAY, today); } catch {}
        }
        return { ok: !!res?.ok, triggered: 'scheduled', skipped: null, result: res };
      }
      // 2) 积压触发（≥ triggerNewMemories 条新增 active 记忆）
      if (c.triggerNewMemories > 0) {
        const cnt = countNewActiveMemories();
        if (cnt >= c.triggerNewMemories) {
          const res = await execute({ now: nowV, trigger: 'threshold' }, { persistRun: true });
          return { ok: !!res?.ok, triggered: 'threshold', newActiveMemories: cnt, skipped: null, result: res };
        }
      }
      return { ok: true, triggered: null, skipped: null, newActiveMemories: countNewActiveMemories() };
    } finally {
      tickRunning = false;
    }
  }

  function scheduleNext() {
    if (!scheduler.started) return;
    const c = getC();
    scheduler.timer = setTimeout(() => {
      tick().catch((e) => logger?.warn?.(`睡眠整理定时触发失败：${e?.message || e}`))
        .finally(() => { scheduleNext(); });
    }, c.tickMs);
    if (typeof scheduler.timer.unref === 'function') scheduler.timer.unref();
  }

  function startScheduler() {
    if (scheduler.started) return { ok: true, alreadyStarted: true };
    scheduler.started = true;
    scheduleNext();
    // 启动后立刻检查一次（补跑当天已过点 / 积压阈值）
    tick().catch((e) => logger?.warn?.(`睡眠整理启动检查失败：${e?.message || e}`));
    return { ok: true, started: true };
  }

  function stop() {
    scheduler.started = false;
    if (scheduler.timer) { try { clearTimeout(scheduler.timer); } catch {} }
    scheduler.timer = null;
    return { ok: true, stopped: true };
  }

  function getStatus(nowOverride) {
    const c = getC();
    const nowV = nowOverride !== undefined ? Number(nowOverride) : nowMs();
    let recentRuns = [];
    try {
      recentRuns = db.prepare('SELECT * FROM consolidation_runs ORDER BY started_at DESC, rowid DESC LIMIT 10').all().map(parseRunRow);
    } catch {}
    const count = (sql, ...params) => { try { return Number(db.prepare(sql).get(...params)?.c || 0); } catch { return 0; } };
    const nextMs = nextDailyMs(nowV, c.time, c.timeZone);
    return {
      ok: true, enabled: c.enabled, running, schedulerStarted: scheduler.started,
      time: c.time, timeZone: c.timeZone,
      nextRunAt: nextMs, nextRunAtMs: nextMs, nextRunAtIso: new Date(nextMs).toISOString(),
      lastRun: recentRuns[0] || null, recentRuns,
      pending: {
        newActiveMemories: countNewActiveMemories(),
        threshold: c.triggerNewMemories,
        pendingReview: count("SELECT COUNT(*) AS c FROM review_queue WHERE status = 'pending'"),
        pendingAnchors: count("SELECT COUNT(*) AS c FROM review_queue WHERE status = 'pending' AND type = 'anchor'"),
        openPromises: count("SELECT COUNT(*) AS c FROM memories WHERE kind = 'promise' AND status = 'active'"),
        lexiconCandidates: count("SELECT COUNT(*) AS c FROM memories WHERE kind = 'lexicon' AND status = 'candidate'"),
        suspectOrWeak: count("SELECT COUNT(*) AS c FROM memories WHERE status = 'active' AND quality_flag IN ('suspect','weak')"),
        activeEpisodes: count("SELECT COUNT(*) AS c FROM memories WHERE kind = 'episode' AND bank = 'daily' AND status = 'active'"),
      },
      config: {
        windowDays: c.windowDays, episodeClusterMin: c.minCluster, similarityThreshold: c.similarityThreshold,
        factDedupeSimilarity: c.factDedupeSimilarity, maxClusters: c.maxClusters, maxOps: c.maxOps,
        maxMinutes: c.maxMinutes, idleMin: c.idleMin, promptVersion: CONSOLIDATION_PROMPT_VERSION,
        promiseOverdueDays: c.promiseOverdueDays, promiseStaleDays: c.promiseStaleDays,
      },
      lastScheduledDay: (() => { try { return getMeta(db, META_SCHEDULE_DAY, ''); } catch { return ''; } })(),
    };
  }

  function listOps(runId) {
    try {
      return db.prepare('SELECT * FROM consolidation_ops WHERE run_id = ? ORDER BY rowid ASC').all(String(runId || ''))
        .map((r) => ({ ...r, sourceIds: safeJsonParse(r.source_ids_json, []), verdict: safeJsonParse(r.model_verdict, null), before: safeJsonParse(r.before_json, null), after: safeJsonParse(r.after_json, null) }));
    } catch { return []; }
  }

  return {
    run, preview, rollback, getStatus, tick, startScheduler, stop, listOps,
    ensureSchema: () => ensureConsolidationSchema(db),
    promptVersion: CONSOLIDATION_PROMPT_VERSION,
    get running() { return running; },
  };
}

/** 给 memory 服务挂上 memory.consolidation（llm 取 memory.llm，可在之后动态替换）。 */
export function installConsolidation(memory, overrides = {}) {
  if (!memory || !memory.db) throw new ConsolidationError('missing_memory', 'installConsolidation 需要 memory 服务');
  const svc = createConsolidationService({
    db: memory.db,
    config: overrides.config ?? memory.config ?? {},
    logger: overrides.logger ?? memory.logger ?? null,
    now: overrides.now ?? memory.now,
    // 不固化 memory.llm，便于之后动态注入/替换（activeLlm 每次取 llm || memory.llm）
    llm: overrides.llm ?? null,
    memory,
    embedder: overrides.embedder ?? memory.embedder ?? null,
  });
  memory.consolidation = svc;
  return svc;
}

export default createConsolidationService;
