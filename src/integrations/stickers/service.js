// 表情包知识库服务：本地目录（<dataDir>/state/stickers.json）的读写、查询与语义匹配。
//
// QQ 工具后续通过 searchByText / get / recordUse / list 接入即可。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { deepMerge, hashText, isPlainObject } from '../../util.js';
import { STICKERS_DEFAULTS } from './defaults.js';
import {
  STICKER_EMOTIONS,
  sanitizeStickerText,
  normalizeEmotionKey,
  emotionLabel,
  parseStickerNumber,
  stickerUrlKey,
  ensureStickerIndex,
  rankStickers,
  detectEmotions,
  stickerSearchText,
  stickerVector,
  encodeText,
  dot,
  tokenize,
  inferReplyTone,
  emotionSimilarity,
  keywordSimilarity,
  isSeriousText,
  fnv1a,
} from './semantics.js';
import { createStickerVectorIndex, vectorDigest } from './vector-index.js';

const DEFAULT_STAMP = () => new Date().toISOString();

function clamp01(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

function stickerError(code, message) {
  const err = new Error(message || code);
  err.name = 'StickerError';
  err.code = code;
  return err;
}

function normalizeEmotionTable(list) {
  if (!Array.isArray(list) || !list.length) return STICKER_EMOTIONS;
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (!isPlainObject(item)) continue;
    const key = String(item.key ?? '').trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({
      key,
      label: String(item.label ?? key).trim() || key,
      words: Array.isArray(item.words) ? item.words.map((w) => String(w ?? '').trim()).filter(Boolean) : [],
    });
  }
  return out.length ? out : STICKER_EMOTIONS;
}

function normalizeNeighborMap(map, emotions) {
  const keys = new Set(emotions.map((e) => e.key));
  const out = {};
  for (const [k, v] of Object.entries(isPlainObject(map) ? map : {})) {
    if (!keys.has(k) || !Array.isArray(v)) continue;
    const list = [];
    for (const x of v) {
      const key = String(x ?? '').trim();
      if (keys.has(key) && key !== k && !list.includes(key)) list.push(key);
    }
    out[k] = list;
  }
  return out;
}

function resolveConfig(config) {
  let raw = {};
  if (isPlainObject(config)) {
    if (isPlainObject(config.stickers)) raw = config.stickers;
    else if (isPlainObject(config.integrations) && isPlainObject(config.integrations.stickers)) raw = config.integrations.stickers;
    else if (isPlainObject(config.socialV2) && isPlainObject(config.socialV2.sticker)) raw = config.socialV2.sticker;
    else raw = config;
  }
  const merged = deepMerge(STICKERS_DEFAULTS, raw);
  merged.emotions = normalizeEmotionTable(merged.emotions);
  merged.emotionNeighbors = normalizeNeighborMap(merged.emotionNeighbors, merged.emotions);
  merged.defaultEmotion = normalizeEmotionKey(merged.defaultEmotion, merged.emotions) || merged.emotions[0]?.key || 'neutral';
  merged.catalogFile = String(merged.catalogFile || 'state/stickers.json').trim() || 'state/stickers.json';
  merged.maxCatalog = Math.max(1, Math.trunc(Number(merged.maxCatalog) || 2000));
  merged.maxNo = Math.max(1, Math.min(9999, Math.trunc(Number(merged.maxNo) || 9999)));
  merged.maxTextLength = Math.max(20, Math.trunc(Number(merged.maxTextLength) || 200));
  merged.autoSemantics = merged.autoSemantics !== false;
  merged.enabled = merged.enabled !== false;
  merged.corruptBackup = merged.corruptBackup !== false;
  merged.match = {
    ...STICKERS_DEFAULTS.match,
    ...(isPlainObject(merged.match) ? merged.match : {}),
  };
  const m = merged.match;
  const numOr = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
  m.topK = Math.max(1, Math.min(20, Math.trunc(numOr(m.topK, STICKERS_DEFAULTS.match.topK))));
  m.minScore = numOr(m.minScore, STICKERS_DEFAULTS.match.minScore);
  m.strongScore = numOr(m.strongScore, STICKERS_DEFAULTS.match.strongScore);
  m.searchMax = Math.max(1, Math.min(50, Math.trunc(numOr(m.searchMax, STICKERS_DEFAULTS.match.searchMax))));
  m.strongSemantic = numOr(m.strongSemantic, STICKERS_DEFAULTS.match.strongSemantic);
  m.strongContent = numOr(m.strongContent, STICKERS_DEFAULTS.match.strongContent);
  m.semFloor = numOr(m.semFloor, STICKERS_DEFAULTS.match.semFloor);
  m.semCeil = Math.max(m.semFloor + 0.01, numOr(m.semCeil, STICKERS_DEFAULTS.match.semCeil));
  const wRaw = isPlainObject(m.weights) ? m.weights : {};
  const wDef = STICKERS_DEFAULTS.match.weights;
  m.weights = {
    semantic: Math.max(0, numOr(wRaw.semantic, wDef.semantic)),
    emotion: Math.max(0, numOr(wRaw.emotion, wDef.emotion)),
    hash: Math.max(0, numOr(wRaw.hash, wDef.hash)),
    keyword: Math.max(0, numOr(wRaw.keyword, wDef.keyword)),
  };
  const wSum = m.weights.semantic + m.weights.emotion + m.weights.hash + m.weights.keyword;
  if (!(wSum > 0)) m.weights = { ...wDef };
  m.directStopwords = (Array.isArray(m.directStopwords) ? m.directStopwords : STICKERS_DEFAULTS.match.directStopwords)
    .map((x) => String(x ?? '').trim().toLowerCase()).filter(Boolean);
  merged.semantic = {
    ...STICKERS_DEFAULTS.semantic,
    ...(isPlainObject(merged.semantic) ? merged.semantic : {}),
  };
  merged.semantic.enabled = merged.semantic.enabled !== false;
  merged.semantic.indexPath = String(merged.semantic.indexPath || 'state/stickers-semantic.json').trim() || 'state/stickers-semantic.json';
  merged.semantic.tickSeconds = Math.max(5, Math.trunc(numOr(merged.semantic.tickSeconds, 30)));
  merged.semantic.batchSize = Math.max(1, Math.min(128, Math.trunc(numOr(merged.semantic.batchSize, 16))));
  return merged;
}

function makeLogger(logger) {
  return (level, ...args) => {
    try {
      if (logger && typeof logger === 'object' && typeof logger[level] === 'function') {
        logger[level](...args);
        return;
      }
      if (typeof logger === 'function') logger(level, ...args);
    } catch { /* 日志失败不影响业务 */ }
  };
}

function writeFileAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmp, 'w', 0o600);
    fs.writeFileSync(fd, text, 'utf8');
    try { fs.fsyncSync(fd); } catch { /* 某些文件系统不支持 fsync，忽略 */ }
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, file);
  } catch (err) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function pickRawId(raw) {
  if (!isPlainObject(raw)) return '';
  const id = raw.id ?? raw.emoji_id ?? raw.emojiId ?? raw.resId ?? raw.res_id ?? '';
  const s = String(id).trim();
  if (s) return s;
  const md5 = String(raw.md5 ?? '').trim().toUpperCase();
  return md5 || '';
}

const SYNC_LOCKED_FIELDS = [
  'no', 'emotion', 'emotionAlt', 'content', 'keywords', 'tags', 'localNote', 'usage',
  'useCount', 'usageCount', 'lastUsedAt', 'lastContext', 'enabled', 'createdAt', 'source',
];

function firstNonEmptyText(...values) {
  for (const value of values) {
    if (value === undefined || value === null) continue;
    const s = String(value).trim();
    if (s) return s;
  }
  return '';
}

/** QQ 表情 id 形如 `<uin>_0_0_0_<32hex>_0_0` 时，第 5 段就是 md5。 */
function qqMd5FromId(value) {
  const match = String(value ?? '').trim().match(/^[^_]+_0_0_0_([0-9a-fA-F]{32})_0_0$/);
  return match ? match[1].toUpperCase() : '';
}

function extractQqIdentity(raw) {
  if (!isPlainObject(raw)) return null;
  const emojiId = firstNonEmptyText(raw.emoji_id, raw.emojiId);
  const resIdField = firstNonEmptyText(raw.resId, raw.res_id);
  const idField = firstNonEmptyText(raw.id);
  const explicitMd5 = firstNonEmptyText(raw.md5).toUpperCase();
  const url = firstNonEmptyText(raw.url);
  const tokens = [emojiId, resIdField, idField].filter(Boolean);
  const md5 = explicitMd5 || tokens.map(qqMd5FromId).find(Boolean) || '';
  const urlKey = url ? stickerUrlKey(url) : '';
  const id = emojiId || resIdField || idField || md5 || (url ? `u_${hashText(url, 12)}` : '');
  if (!id) return null;
  const explicitResId = resIdField || emojiId || idField || '';
  const idTokens = [...new Set([id, ...tokens])];
  return { raw, id, explicitResId, md5, url, urlKey, idTokens };
}

function qqIdentityKeys(identity) {
  const keys = [];
  for (const token of identity.idTokens) keys.push(`id:${token}`);
  if (identity.md5) keys.push(`md5:${identity.md5}`);
  if (identity.urlKey) keys.push(`url:${identity.urlKey}`);
  return keys;
}

function mappingToEntries(map) {
  const out = [];
  for (const [key, value] of Object.entries(map)) {
    if (!isPlainObject(value)) continue;
    out.push({ ...value, id: pickRawId(value) || String(key) });
  }
  return out;
}

/** 兼容数组 / {stickers:[...]} / {entries|items|list|data:[...]} / 映射。 */
function entryListFromData(data) {
  if (Array.isArray(data)) return data;
  if (!isPlainObject(data)) throw new Error('表情目录不是数组或对象');
  for (const k of ['stickers', 'entries', 'items', 'list', 'data']) {
    if (Array.isArray(data[k])) return data[k];
    if (isPlainObject(data[k])) return mappingToEntries(data[k]);
  }
  const arrays = Object.values(data).filter((v) => Array.isArray(v));
  if (arrays.length) throw new Error('无法识别的表情目录结构');
  const objEntries = Object.entries(data).filter(([, v]) => isPlainObject(v));
  if (objEntries.length) return mappingToEntries(Object.fromEntries(objEntries));
  throw new Error('无法识别的表情目录结构');
}

function normalizeList(value, maxItems, maxLen) {
  let arr = [];
  if (Array.isArray(value)) arr = value;
  else if (typeof value === 'string' && value.trim()) arr = value.split(/[,，、;；]+/);
  else return [];
  const out = [];
  for (const item of arr) {
    const s = sanitizeStickerText(typeof item === 'string' ? item : String(item ?? ''), maxLen);
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizeIso(value, fallback) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  const n = Number(value);
  if (Number.isFinite(n) && n > 0) {
    try { return new Date(n).toISOString(); } catch { /* ignore */ }
  }
  return fallback;
}

/**
 * - id / emoji_id / resId；no / 编号 / number
 * - url / file；desc / description；useCount / usageCount
 * - emotion / emotionAlt；keywords / tags；enabled
 */
function normalizeEntry(raw, cfg, { generateId = false, newIdPrefix = 'stk' } = {}) {
  const e = isPlainObject(raw) ? raw : {};
  const stamp = DEFAULT_STAMP();
  let id = String(e.id ?? e.emoji_id ?? e.emojiId ?? e.resId ?? e.res_id ?? '').trim();
  if (!id) id = String(e.md5 ?? '').trim().toUpperCase();
  const urlRaw = String(e.url ?? e.file ?? '').trim();
  if (!id && urlRaw) id = `u_${hashText(urlRaw, 12)}`;
  if (!id && generateId) {
    const hasSomething = e.desc || e.description || e.content || e.localNote || e.note || e.keywords || e.tags
      || e.emotion || e.no !== undefined || e.编号 !== undefined;
    if (hasSomething) id = `${newIdPrefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
  }
  if (!id) return null;
  const maxText = Math.max(20, Number(cfg.maxTextLength) || 200);
  const maxShort = Math.min(24, maxText);
  const desc = sanitizeStickerText(e.desc ?? e.description ?? '', maxText);
  const content = sanitizeStickerText(e.content ?? '', maxText);
  const localNote = sanitizeStickerText(e.localNote ?? e.note ?? '', maxText);
  const usage = sanitizeStickerText(e.usage ?? '', maxText);
  const keywords = normalizeList(e.keywords, 8, maxShort);
  const tags = normalizeList(e.tags, 20, maxShort);
  const emotions = cfg.emotions;
  const emotion = normalizeEmotionKey(e.emotion ?? '', emotions);
  const emotionAlt = normalizeList(e.emotionAlt, 4, maxShort)
    .map((k) => normalizeEmotionKey(k, emotions))
    .filter((k, i, arr) => k && k !== emotion && arr.indexOf(k) === i)
    .slice(0, 2);
  const useCount = Math.max(0, Math.trunc(Number(e.useCount ?? e.usageCount ?? e.use_count ?? e.usage_count ?? 0) || 0));
  const noRaw = e.no ?? e.编号 ?? e.number ?? '';
  let no = parseStickerNumber(noRaw);
  if (!no) {
    const n = Number(noRaw);
    if (Number.isInteger(n) && n > 0 && n <= cfg.maxNo) no = n;
  }
  const enabled = e.enabled === undefined
    ? e.disabled !== true
    : !(e.enabled === false || e.enabled === 0 || e.enabled === 'false' || e.enabled === '0');
  const createdStamp = normalizeIso(e.createdAt ?? e.created_at, stamp);
  const updatedStamp = normalizeIso(e.updatedAt ?? e.updated_at, createdStamp);
  return {
    id,
    no,
    resId: String(e.resId ?? e.res_id ?? e.emoji_id ?? id).trim() || id,
    url: urlRaw,
    file: String(e.file ?? '').trim(),
    md5: String(e.md5 ?? '').trim().toUpperCase(),
    desc,
    description: desc,
    localNote,
    emotion,
    emotionAlt,
    content,
    keywords,
    tags,
    usage,
    source: ['manual', 'ai', 'qq'].includes(e.source) ? e.source : 'qq',
    useCount,
    usageCount: useCount,
    enabled,
    lastUsedAt: Math.max(0, Number(e.lastUsedAt ?? e.last_used_at ?? 0) || 0),
    lastContext: sanitizeStickerText(e.lastContext ?? '', maxText),
    createdAt: createdStamp,
    updatedAt: updatedStamp,
  };
}

function cloneEntry(entry) {
  if (!entry) return entry;
  try { return structuredClone(entry); } catch { return JSON.parse(JSON.stringify(entry)); }
}

function indexOptions(cfg) {
  return {
    emotions: cfg.emotions,
    emotionNeighbors: cfg.emotionNeighbors,
    defaultEmotion: cfg.defaultEmotion,
    autoSemantics: cfg.autoSemantics,
    maxNo: cfg.maxNo,
  };
}

function dedupeById(list, log) {
  const seen = new Set();
  const out = [];
  for (const entry of list) {
    if (seen.has(entry.id)) {
      log('warn', `表情目录存在重复 id，已保留先出现的一条：${entry.id}`);
      continue;
    }
    seen.add(entry.id);
    out.push(entry);
  }
  return out;
}

export function createStickerService({ config = {}, dataDir, logger = null, now = () => Date.now(), embedder = null } = {}) {
  const cfg = resolveConfig(config);
  const log = makeLogger(logger);
  const nowMs = () => {
    const v = typeof now === 'function' ? Number(now()) : Number(now);
    return Number.isFinite(v) ? v : Date.now();
  };
  const nowIso = () => new Date(nowMs()).toISOString();
  const baseDir = path.resolve(String(dataDir || process.cwd()));
  const catalogPath = path.resolve(baseDir, cfg.catalogFile);
  const vecCfg = isPlainObject(config?.memory?.vector) ? config.memory.vector : {};
  const queryPrefix = vecCfg.queryInstruction === false ? '' : String(vecCfg.queryInstructionPrefix || '');
  const semantic = createStickerVectorIndex({
    embedder, dataDir: baseDir, indexPath: cfg.semantic.indexPath, enabled: cfg.semantic.enabled,
    batchSize: cfg.semantic.batchSize, logger: { info: (...a) => log('info', ...a), warn: (...a) => log('warn', ...a) },
    now: nowMs, queryPrefix,
  });
  let semanticTimer = null;
  let semanticKickTimer = null;
  let semanticKickBusy = false;

  let entries = [];
  let corruptRecovered = false;
  let lastBackupPath = null;

  function serialize(list) {
    return `${JSON.stringify(list, null, 2)}\n`;
  }

  function persist(list = entries) {
    writeFileAtomic(catalogPath, serialize(list));
  }

  function writeAndCommit(next) {
    persist(next);
    entries = next;
    try { semanticKick(); } catch {}
  }

  function recoverCorrupt(text, error) {
    let backupPath = null;
    if (cfg.corruptBackup) {
      const stamp = new Date(nowMs()).toISOString().replace(/[:.]/g, '-');
      backupPath = `${catalogPath}.corrupt-${stamp}`;
      let n = 1;
      while (fs.existsSync(backupPath)) backupPath = `${catalogPath}.corrupt-${stamp}-${n++}`;
      fs.mkdirSync(path.dirname(catalogPath), { recursive: true });
      fs.writeFileSync(backupPath, text, { encoding: 'utf8', mode: 0o600 });
    }
    log('warn', `表情目录损坏（${error?.message || error}），原文件已备份为 ${backupPath || '（未备份）'}，将重建空目录`);
    const rebuilt = [];
    writeFileAtomic(catalogPath, serialize(rebuilt));
    return { entries: rebuilt, recovered: true, backupPath, changed: false };
  }

  function loadFromDisk() {
    let text;
    try {
      text = fs.readFileSync(catalogPath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return { entries: [], recovered: false, backupPath: null, changed: false };
      log('error', `读取消表情目录失败：${error?.message || error}`);
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    } catch (error) {
      return recoverCorrupt(text, error);
    }
    let list;
    try {
      const raws = entryListFromData(parsed);
      const normalized = dedupeById(raws.map((r) => normalizeEntry(r, cfg)).filter(Boolean), log);
      const indexed = ensureStickerIndex(normalized, indexOptions(cfg));
      list = indexed.entries;
      return { entries: list, recovered: false, backupPath: null, changed: indexed.changed };
    } catch (error) {
      return recoverCorrupt(text, error);
    }
  }

  function reload() {
    const loaded = loadFromDisk();
    entries = loaded.entries;
    corruptRecovered = loaded.recovered;
    lastBackupPath = loaded.backupPath;
    if (loaded.changed) {
      try { persist(); } catch (error) { log('warn', `回写规范化表情目录失败：${error?.message || error}`); }
    }
    try { semanticKick(); } catch {}
    return entries.length;
  }

  // 初始化：读取目录并规范化（文件不存在 = 首次使用空库；损坏则备份重建）。
  reload();

  function nextFreeNo(used) {
    let max = 0;
    for (const n of used) if (n > max) max = n;
    if (max + 1 <= cfg.maxNo && !used.has(max + 1)) return max + 1;
    for (let i = 1; i <= cfg.maxNo; i += 1) if (!used.has(i)) return i;
    return 0;
  }

  function findEntry(ref) {
    const raw = String(ref ?? '').trim();
    if (!raw) return null;
    const upper = raw.toUpperCase();
    let hit = entries.find((e) => e.id === raw || e.resId === raw || (e.md5 && e.md5 === upper));
    if (hit) return hit;
    const no = parseStickerNumber(raw);
    if (no) {
      hit = entries.find((e) => e.no === no);
      if (hit) return hit;
    }
    const urlKey = stickerUrlKey(raw);
    if (urlKey) {
      hit = entries.find((e) => stickerUrlKey(e.url) === urlKey);
      if (hit) return hit;
    }
    hit = entries.find((e) => e.file && e.file === raw);
    return hit || null;
  }

  function sortedList() {
    return [...entries].sort((a, b) => (a.no || 99999) - (b.no || 99999) || String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  }

  function fullHaystack(e) {
    const label = emotionLabel(e.emotion, cfg.emotions);
    return [
      e.id, e.resId, e.md5,
      e.no ? `#${String(e.no).padStart(2, '0')}` : '', e.no || '',
      e.desc, e.description, e.localNote, e.content, e.usage,
      e.emotion, label, ...(e.emotionAlt || []), ...(e.keywords || []), ...(e.tags || []),
    ].filter((x) => x !== '' && x !== null && x !== undefined).join(' ').toLowerCase();
  }

  function keywordHaystack(e) {
    return [e.keywords, e.tags, e.desc, e.description, e.content, e.localNote, e.usage]
      .flat(Infinity).filter(Boolean).join(' ').toLowerCase();
  }

  /** 列出表情；默认包含禁用项（管理员视角），enabledOnly=true 时只看可发送的。 */
  function list({ emotion, keyword, query, enabledOnly = false } = {}) {
    let out = sortedList();
    if (enabledOnly) out = out.filter((e) => e.enabled !== false);
    if (emotion !== undefined && emotion !== null && String(emotion).trim() !== '') {
      const rawEmotion = String(emotion).trim();
      const key = normalizeEmotionKey(rawEmotion, cfg.emotions) || rawEmotion.toLowerCase();
      out = out.filter((e) => e.emotion === key || (e.emotionAlt || []).includes(key));
    }
    const kw = String(keyword ?? '').trim().toLowerCase();
    if (kw) out = out.filter((e) => keywordHaystack(e).includes(kw));
    const q = String(query ?? '').trim().toLowerCase();
    if (q) out = out.filter((e) => fullHaystack(e).includes(q));
    return out.map(cloneEntry);
  }

  /** 按 id / resId / md5 / 编号（#03、3、3号）/ URL / file 查找；禁用的也返回（管理员用）。 */
  function get(idOrNo) {
    return cloneEntry(findEntry(idOrNo));
  }

  function add(entry) {
    if (!isPlainObject(entry)) throw stickerError('invalid_entry', '表情条目必须是对象');
    if (entries.length >= cfg.maxCatalog) throw stickerError('catalog_full', `表情目录已达上限 ${cfg.maxCatalog}`);
    const hasContent = pickRawId(entry) || entry.url || entry.file || entry.desc || entry.description
      || entry.content || entry.localNote || entry.keywords || entry.tags || entry.emotion != null;
    if (!hasContent) throw stickerError('invalid_entry', '表情条目缺少 id 或可识别内容');
    const stamp = nowIso();
    const normalized = normalizeEntry({
      ...entry,
      createdAt: entry.createdAt ?? entry.created_at ?? stamp,
      updatedAt: entry.updatedAt ?? entry.updated_at ?? stamp,
    }, cfg, { generateId: true });
    if (!normalized) throw stickerError('invalid_entry', '无法解析表情条目');
    if (entries.some((e) => e.id === normalized.id)) {
      throw stickerError('sticker_exists', `表情已存在：${normalized.id}`);
    }
    const used = new Set(entries.map((e) => e.no).filter((n) => n > 0));
    let no = normalized.no;
    if (!no || used.has(no)) no = nextFreeNo(used);
    if (!no) throw stickerError('no_exhausted', `表情编号已达上限 ${cfg.maxNo}`);
    normalized.no = no;
    const indexed = ensureStickerIndex([normalized], indexOptions(cfg)).entries[0];
    writeAndCommit([...entries, indexed]);
    return cloneEntry(indexed);
  }

  function update(id, patch = {}) {
    const existing = findEntry(id);
    if (!existing) return null;
    if (!isPlainObject(patch)) throw stickerError('invalid_patch', '更新内容必须是对象');
    const cleanPatch = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    const raw = { ...existing, ...cleanPatch, id: existing.id, createdAt: existing.createdAt };
    if (cleanPatch.description !== undefined && cleanPatch.desc === undefined) raw.desc = cleanPatch.description;
    if (cleanPatch.desc !== undefined && cleanPatch.description === undefined) raw.description = cleanPatch.desc;
    if (cleanPatch.usageCount !== undefined && cleanPatch.useCount === undefined) raw.useCount = cleanPatch.usageCount;
    if (cleanPatch.useCount !== undefined && cleanPatch.usageCount === undefined) raw.usageCount = cleanPatch.useCount;
    const reqNoRaw = cleanPatch.no !== undefined ? cleanPatch.no
      : (cleanPatch.编号 !== undefined ? cleanPatch.编号 : cleanPatch.number);
    if (reqNoRaw !== undefined) {
      const parsed = parseStickerNumber(reqNoRaw);
      const n = Number(reqNoRaw);
      const reqNo = parsed || (Number.isInteger(n) && n > 0 && n <= cfg.maxNo ? n : 0);
      if (reqNo) {
        if (entries.some((e) => e.id !== existing.id && e.no === reqNo)) {
          throw stickerError('no_conflict', `编号已被占用：#${reqNo}`);
        }
        raw.no = reqNo;
      } else {
        raw.no = existing.no;
      }
    }
    raw.updatedAt = nowIso();
    const normalized = normalizeEntry(raw, cfg);
    if (!normalized) return null;
    const indexed = ensureStickerIndex([normalized], indexOptions(cfg)).entries[0];
    const idx = entries.findIndex((e) => e.id === existing.id);
    const next = entries.slice();
    next[idx] = indexed;
    writeAndCommit(next);
    return cloneEntry(indexed);
  }

  /** 删除一条表情；成功返回 true，找不到返回 false。 */
  function remove(id) {
    const found = findEntry(id);
    if (!found) return false;
    const next = entries.filter((e) => e.id !== found.id);
    writeAndCommit(next);
    return true;
  }

  /** 记录一次使用（useCount/usageCount 同步 +1）；找不到返回 null。 */
  function recordUse(id, context = '') {
    const found = findEntry(id);
    if (!found) return null;
    const tMs = nowMs();
    const idx = entries.findIndex((e) => e.id === found.id);
    const updated = normalizeEntry({
      ...found,
      useCount: (found.useCount || 0) + 1,
      usageCount: (found.useCount || 0) + 1,
      lastUsedAt: tMs,
      lastContext: sanitizeStickerText(context, cfg.maxTextLength),
      updatedAt: new Date(tMs).toISOString(),
    }, cfg);
    if (!updated) return null;
    const next = entries.slice();
    next[idx] = updated;
    writeAndCommit(next);
    return cloneEntry(updated);
  }

  function directStickerMatch(entry, lowered, hits) {
    if (!lowered) return false;
    const strongTerms = [entry.id, entry.resId, entry.md5, ...(entry.keywords || []), ...(entry.tags || [])]
      .map((x) => String(x ?? '').trim().toLowerCase())
      .filter((x) => x.length >= 2);
    for (const t of strongTerms) if (lowered.includes(t)) return true;
    if (entry.no) {
      const refs = [`#${String(entry.no).padStart(2, '0')}`, `#${entry.no}`, `${entry.no}号`];
      if (refs.some((r) => lowered.includes(r))) return true;
    }
    if (hits.some((h) => h.key === entry.emotion || (entry.emotionAlt || []).includes(h.key))) return true;
    const fields = [entry.desc, entry.description, entry.content, entry.localNote, entry.usage].filter(Boolean);
    for (const field of fields) {
      const f = String(field).toLowerCase();
      if (f.length >= 2 && lowered.includes(f)) return true;
      if (f.length > 12) {
        const segs = f.split(/[\s,，。.!！?？;；、]+/).map((s) => s.trim()).filter((s) => s.length >= 2);
        if (segs.some((s) => lowered.includes(s))) return true;
      }
    }
    const label = emotionLabel(entry.emotion, cfg.emotions);
    if (label && label.length >= 2 && lowered.includes(label.toLowerCase())) return true;
    return false;
  }

  /**
   * 按当前聊天文本挑选表情候选（供 QQ 发图/表情工具用）。
   * 同时使用本地语义索引（情绪 + 内容向量 + 关键词）与字面直配（keyword/emotion/desc/编号）；无匹配返回 []。
   */
  function searchByText(text, { max } = {}) {
    if (cfg.enabled === false) return [];
    const rawText = String(text ?? '').trim();
    if (!rawText) return [];
    const enabledEntries = entries.filter((e) => e.enabled !== false);
    if (!enabledEntries.length) return [];
    const limit = Math.max(1, Math.min(50, Math.trunc(Number(max) || Number(cfg.match.searchMax) || 5)));
    const lowered = rawText.toLowerCase();
    const hits = detectEmotions(rawText, cfg.emotions);
    const ranked = rankStickers(enabledEntries, rawText, {
      topK: Math.min(enabledEntries.length, Math.max(limit * 4, 20)),
      minScore: Number.isFinite(Number(cfg.match.minScore)) ? Number(cfg.match.minScore) : 0.34,
      now: nowMs(),
      emotions: cfg.emotions,
      emotionNeighbors: cfg.emotionNeighbors,
      maxTopK: 50,
    });
    const rankedById = new Map(ranked.map((r) => [r.id, r]));
    const floor = Number(cfg.searchDirectFloor) || 0.55;
    const boost = Number(cfg.searchDirectBoost) || 0.08;
    const candidates = [];
    for (const entry of enabledEntries) {
      const r = rankedById.get(entry.id) || null;
      const direct = directStickerMatch(entry, lowered, hits);
      if (!r && !direct) continue;
      let score = r ? r.score : 0;
      if (direct) score = clamp01(Math.max(score, floor) + boost);
      const reasons = [];
      if (r?.reason) reasons.push(r.reason);
      if (direct) reasons.push('关键词/描述直配');
      candidates.push({
        ...cloneEntry(entry),
        ref: entry.no ? `#${String(entry.no).padStart(2, '0')}` : '',
        emotionLabel: emotionLabel(entry.emotion, cfg.emotions),
        score: Math.round(score * 1000) / 1000,
        reason: [...new Set(reasons)].join('·') || '语义相近',
        direct,
        emotionScore: r?.emotionScore ?? 0,
        contentScore: r?.contentScore ?? 0,
        keywordScore: r?.keywordScore ?? 0,
      });
    }
    candidates.sort((a, b) => b.score - a.score
      || (b.useCount || 0) - (a.useCount || 0)
      || (a.no || 99999) - (b.no || 99999));
    return candidates.slice(0, limit);
  }

  // ── v2：语义（bge 向量）+ 哈希编码 + 回复语气情绪 + 关键词 的融合打分 ─────
  function normalizeMode(mode) {
    return String(mode || '').toLowerCase() === 'reply' ? 'reply' : 'incoming';
  }

  function buildQueryProfile(rawText, mode) {
    if (mode === 'reply') {
      const hits = detectEmotions(rawText, cfg.emotions);
      const toneHits = hits.map((h) => ({ key: h.key, label: h.label, weight: h.weight }));
      const userEmotions = hits.map((h) => ({ key: h.key, label: h.label, weight: Math.round(Number(h.weight || 0) * 1000) / 1000, words: h.words || [] }));
      return { userEmotions, toneHits, toneKeys: toneHits.map((h) => h.key), toneLabels: toneHits.map((h) => h.label) };
    }
    return inferReplyTone(rawText, cfg.emotions);
  }

  /** v2 字面直配：只用具体词（去掉泛词停用词），情绪命中不再算直配。 */
  function directMatchDetail(entry, lowered, stop) {
    if (!lowered) return { hit: false, term: '', kind: '' };
    const okTerm = (x) => {
      const t = String(x ?? '').trim().toLowerCase();
      return t.length >= 2 && !stop.has(t);
    };
    for (const kind of ['keywords', 'tags']) {
      for (const raw of (entry[kind] || [])) {
        if (!okTerm(raw)) continue;
        const t = String(raw).trim().toLowerCase();
        if (lowered.includes(t)) return { hit: true, term: t, kind };
      }
    }
    const ids = [entry.id, entry.resId, entry.md5].filter((x) => x && String(x).length >= 4);
    for (const idv of ids) {
      const t = String(idv).toLowerCase();
      if (lowered.includes(t)) return { hit: true, term: String(idv), kind: 'id' };
    }
    if (entry.no) {
      const refs = [`#${String(entry.no).padStart(2, '0')}`, `#${entry.no}`, `${entry.no}号`];
      const hitRef = refs.find((r) => lowered.includes(r));
      if (hitRef) return { hit: true, term: hitRef, kind: 'ref' };
    }
    const fields = [entry.desc, entry.description, entry.content, entry.localNote, entry.usage].filter(Boolean);
    for (const field of fields) {
      const f = String(field).trim().toLowerCase();
      if (f.length >= 4 && !stop.has(f) && lowered.includes(f)) return { hit: true, term: f.slice(0, 40), kind: 'text' };
      if (f.length > 12) {
        const segs = f.split(/[\s,，。.!！?？;；、]+/).map((s) => s.trim()).filter((s) => s.length >= 4 && !stop.has(s));
        const seg = segs.find((s) => lowered.includes(s));
        if (seg) return { hit: true, term: seg.slice(0, 40), kind: 'text' };
      }
    }
    return { hit: false, term: '', kind: '' };
  }

  function round3(v) { return Math.round(Number(v) * 1000) / 1000; }
  function round4(v) { return Math.round(Number(v) * 10000) / 10000; }
  function hex8(n) { return (Number(n) >>> 0).toString(16).padStart(8, '0'); }
  function cosFull(a, b) {
    let sum = 0; let na = 0; let nb = 0;
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i += 1) { sum += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
    const den = Math.sqrt(na) * Math.sqrt(nb);
    return den > 0 ? sum / den : 0;
  }

  async function querySemanticVector(rawText) {
    if (!cfg.semantic.enabled) return { vec: null, error: 'semantic_disabled' };
    if (!embedder || semantic.size() === 0) return { vec: null, error: 'semantic_index_empty' };
    try {
      const v = await semantic.embedQuery(rawText);
      if (!v || !v.length) return { vec: null, error: 'semantic_empty_vector' };
      return { vec: v, error: null };
    } catch (e) {
      return { vec: null, error: String(e?.message || e).slice(0, 200) };
    }
  }

  /**
   * v2 打分核心：返回按最终分排序的全部候选（已在 minScore 以上或直配/语义够格的）。
   * opts: { mode, semVec, nowMs }
   */
  function scoreV2(enabledEntries, rawText, { mode = 'incoming', semVec = null } = {}) {
    const items = [];
    if (!enabledEntries.length) return items;
    const profile = buildQueryProfile(rawText, mode);
    const lowered = rawText.toLowerCase();
    const stop = new Set(cfg.match.directStopwords);
    const w = cfg.match.weights;
    const qHashVec = encodeText(`${rawText} ${profile.toneLabels.join(' ')}`);
    const hasVec = !!(semVec && semVec.length);
    const floor = cfg.match.semFloor;
    const ceil = cfg.match.semCeil;
    const tNow = nowMs();
    for (const entry of enabledEntries) {
      const hVec = stickerVector(entry, { emotions: cfg.emotions });
      const contentScore = clamp01((dot(qHashVec, hVec) - 0.02) / 0.5);
      const emoScore = emotionSimilarity(entry, profile.toneHits, { emotions: cfg.emotions, emotionNeighbors: cfg.emotionNeighbors });
      const kwScore = keywordSimilarity(entry, lowered);
      let semRaw = null; let semScore = null; let sv = null;
      if (hasVec) {
        sv = semantic.vecOf(entry.id);
        if (sv && sv.v && sv.v.length === semVec.length) {
          // 注意：semantics.cosine 固定按哈希编码的 128 维点积，bge 是 512 维，必须全维点积
          semRaw = cosFull(semVec, sv.v);
          semScore = clamp01((semRaw - floor) / (ceil - floor));
        }
      }
      let score;
      if (hasVec && semScore !== null) {
        score = w.semantic * semScore + w.emotion * emoScore + w.hash * contentScore + w.keyword * kwScore;
      } else {
        score = 0.46 * emoScore + 0.38 * contentScore + 0.16 * kwScore;
      }
      score += Math.min(0.03, (Number(entry.useCount ?? entry.usageCount) || 0) * 0.01);
      const sinceUsed = tNow - (Number(entry.lastUsedAt) || 0);
      if (sinceUsed >= 0 && sinceUsed < 15 * 60 * 1000) score -= 0.08;
      else if (sinceUsed >= 0 && sinceUsed < 60 * 60 * 1000) score -= 0.03;
      score = clamp01(score);
      const directDetail = directMatchDetail(entry, lowered, stop);
      // 有 bge 语义时只看语义分；只有语义不可用（无向量）才退回 contentScore 判强
      const strong = semScore !== null
        ? semScore >= cfg.match.strongSemantic
        : contentScore >= cfg.match.strongContent;
      const include = score >= cfg.match.minScore || directDetail.hit || strong || (semScore !== null && semScore >= 0.5);
      if (!include) continue;
      const parts = [];
      if (semScore !== null) parts.push(`语义 ${semScore.toFixed(2)}（cos ${semRaw.toFixed(3)}）`);
      if (emoScore >= 0.5) parts.push(`情绪命中「${emotionLabel(entry.emotion, cfg.emotions)}」`);
      if (contentScore >= 0.3) parts.push('哈希内容相近');
      if (kwScore >= 0.5) parts.push('关键词命中');
      if (directDetail.hit) parts.push(`字面直配「${directDetail.term}」`);
      const textAll = stickerSearchText(entry, { emotions: cfg.emotions });
      items.push({
        ...cloneEntry(entry),
        ref: entry.no ? `#${String(entry.no).padStart(2, '0')}` : '',
        emotionLabel: emotionLabel(entry.emotion, cfg.emotions),
        score: round3(score),
        semanticScore: semScore === null ? null : round3(semScore),
        semanticRaw: semRaw === null ? null : round4(semRaw),
        contentScore: round3(contentScore),
        hashContentScore: round3(contentScore),
        emotionScore: round3(emoScore),
        keywordScore: round3(kwScore),
        direct: directDetail.hit,
        directDetail,
        strong: strong === true,
        reason: [...new Set(parts)].join('·') || '综合相近',
        hashKey: hex8(fnv1a(textAll)),
        vectorDigest: sv && sv.v ? vectorDigest(sv.v) : '',
        scoreMode: semScore === null ? 'hash_fallback' : 'semantic',
      });
    }
    items.sort((a, b) => b.score - a.score
      || (Number(b.semanticScore ?? -1) - Number(a.semanticScore ?? -1))
      || (b.useCount || 0) - (a.useCount || 0)
      || (a.no || 99999) - (b.no || 99999));
    return items;
  }

  /**
   * v2 异步检索（QQ 唤醒提示 / qq_list_stickers 用）。
   * mode='incoming'：入参是对方消息，情绪经 REPLY_TONE_MAP 映射成小汐的回复语气；
   * mode='reply'：入参是小汐准备回的文本，直接用文本自己的语气。
   */
  async function searchByTextAsync(text, { max, mode = 'incoming' } = {}) {
    if (cfg.enabled === false) return [];
    const rawText = String(text ?? '').trim();
    if (!rawText) return [];
    const enabledEntries = entries.filter((e) => e.enabled !== false);
    if (!enabledEntries.length) return [];
    const limit = Math.max(1, Math.min(50, Math.trunc(Number(max) || Number(cfg.match.searchMax) || 5)));
    let semVec = null;
    if (cfg.semantic.enabled && embedder && semantic.size() > 0) {
      try { semVec = await semantic.embedQuery(rawText); } catch { semVec = null; }
    }
    const all = scoreV2(enabledEntries, rawText, { mode: normalizeMode(mode), semVec });
    return all.slice(0, limit);
  }

  /** 侧栏调试：返回查询分析（哈希值/语义向量摘要/情绪）与全部候选分项。 */
  async function debugMatch(text, { mode = 'incoming', max = 8 } = {}) {
    const rawText = String(text ?? '').trim();
    const m = normalizeMode(mode);
    const limit = Math.max(1, Math.min(20, Math.trunc(Number(max) || 8)));
    const enabledEntries = entries.filter((e) => e.enabled !== false);
    const profile = rawText ? buildQueryProfile(rawText, m) : { userEmotions: [], toneHits: [], toneKeys: [], toneLabels: [] };
    const qHashVec = encodeText(`${rawText} ${profile.toneLabels.join(' ')}`);
    const sem = rawText ? await querySemanticVector(rawText) : { vec: null, error: null };
    const all = rawText ? scoreV2(enabledEntries, rawText, { mode: m, semVec: sem.vec }) : [];
    const w = cfg.match.weights;
    return {
      ok: true,
      text: rawText,
      mode: m,
      analysis: rawText ? {
        text: rawText,
        tokens: tokenize(rawText).slice(0, 40),
        hashKey: hex8(fnv1a(rawText)),
        hashVectorDigest: vectorDigest(qHashVec),
        hashVectorPreview: Array.from(qHashVec.slice(0, 12)).map((x) => round4(x)),
        semanticVectorDigest: sem.vec ? vectorDigest(sem.vec) : '',
        semanticVectorPreview: sem.vec ? Array.from(sem.vec.slice(0, 8)).map((x) => round4(x)) : [],
        semanticDim: sem.vec ? sem.vec.length : 0,
        semanticError: sem.error || null,
        userEmotions: profile.userEmotions,
        toneKeys: profile.toneKeys,
        toneLabels: profile.toneLabels,
        serious: isSeriousText(rawText),
      } : null,
      candidates: all.slice(0, limit).map((c, i) => ({ ...c, rank: i + 1, imageUrl: '' })),
      totalCandidates: all.length,
      config: {
        match: {
          minScore: cfg.match.minScore, strongSemantic: cfg.match.strongSemantic, strongContent: cfg.match.strongContent,
          semFloor: cfg.match.semFloor, semCeil: cfg.match.semCeil, weights: w,
          directStopwords: cfg.match.directStopwords, searchMax: cfg.match.searchMax,
        },
        formula: sem.vec
          ? `最终分 = ${w.semantic}×语义分 + ${w.emotion}×情绪分 + ${w.hash}×哈希内容分 + ${w.keyword}×关键词分（+使用次数/冷却修正）`
          : `无向量，退回旧权重：0.46×情绪分 + 0.38×哈希内容分 + 0.16×关键词分（+使用次数/冷却修正）`,
        strongRule: `有语义向量时：语义分 ≥ ${cfg.match.strongSemantic} 才算强匹配；无语义向量退回时：contentScore(哈希内容分) ≥ ${cfg.match.strongContent} 才算强；字面直配只进候选、不算强`,
        semanticScoreRule: `语义分 = clamp01((bge余弦 - ${cfg.match.semFloor}) / (${cfg.match.semCeil} - ${cfg.match.semFloor}))`,
        legacyStrongScore: cfg.match.strongScore,
        searchDirectFloor: cfg.searchDirectFloor, searchDirectBoost: cfg.searchDirectBoost,
      },
      semantic: getSemanticStatus(),
    };
  }

  function semanticItems() {
    return entries.filter((e) => e.enabled !== false).map((e) => ({ id: e.id, text: stickerSearchText(e, { emotions: cfg.emotions }) }));
  }

  async function refreshSemanticIndex({ force = false } = {}) {
    if (!cfg.semantic.enabled || !embedder) return getSemanticStatus();
    await semantic.ensureIndex(semanticItems(), { force });
    return getSemanticStatus();
  }

  function getSemanticStatus() {
    const st = semantic.status();
    const total = entries.filter((e) => e.enabled !== false).length;
    const indexed = entries.filter((e) => e.enabled !== false && semantic.vecOf(e.id)).length;
    return { ...st, total, indexed, pending: Math.max(0, total - indexed), embedderConfigured: Boolean(embedder) };
  }

  function semanticKick() {
    if (!cfg.semantic.enabled || !embedder) return;
    if (semanticKickBusy) return;
    if (semanticKickTimer) { try { clearTimeout(semanticKickTimer); } catch {} }
    semanticKickTimer = setTimeout(() => {
      semanticKickTimer = null;
      semanticKickBusy = true;
      refreshSemanticIndex().catch((e) => log('warn', `表情语义索引增量失败：${e?.message || e}`)).finally(() => { semanticKickBusy = false; });
    }, 250);
    try { semanticKickTimer.unref?.(); } catch {}
  }

  function startSemanticIndex() {
    if (semanticTimer || !cfg.semantic.enabled || !embedder) return;
    refreshSemanticIndex().catch((e) => log('warn', `表情语义索引首次构建失败：${e?.message || e}`));
    semanticTimer = setInterval(() => {
      refreshSemanticIndex().catch((e) => log('warn', `表情语义索引定时刷新失败：${e?.message || e}`));
    }, cfg.semantic.tickSeconds * 1000);
    try { semanticTimer.unref?.(); } catch {}
  }

  function stopSemanticIndex() {
    if (semanticTimer) { try { clearInterval(semanticTimer); } catch {} semanticTimer = null; }
    if (semanticKickTimer) { try { clearTimeout(semanticKickTimer); } catch {} semanticKickTimer = null; }
  }

  function stats() {
    const byEmotion = {};
    let enabled = 0;
    let disabled = 0;
    let used = 0;
    let totalUses = 0;
    let withKeywords = 0;
    for (const e of entries) {
      const key = e.emotion || 'unknown';
      byEmotion[key] = (byEmotion[key] || 0) + 1;
      if (e.enabled === false) disabled += 1; else enabled += 1;
      if ((e.useCount || 0) > 0) used += 1;
      totalUses += Number(e.useCount) || 0;
      if ((e.keywords || []).length || (e.tags || []).length) withKeywords += 1;
    }
    let catalogExists = false;
    let catalogSize = 0;
    try {
      const st = fs.statSync(catalogPath);
      catalogExists = st.isFile();
      catalogSize = st.size;
    } catch { /* 文件尚未创建 */ }
    return {
      total: entries.length,
      enabled,
      disabled,
      used,
      totalUses,
      withKeywords,
      byEmotion,
      catalogPath,
      catalogExists,
      catalogSize,
      maxCatalog: cfg.maxCatalog,
      corruptRecovered,
      lastBackupPath,
      semantic: getSemanticStatus(),
    };
  }

  function getCatalogPath() {
    return catalogPath;
  }

  function exportCatalog() {
    return sortedList().map(cloneEntry);
  }

  /** 导入目录；merge=true 时按 id 合并（保留已有本地字段与 createdAt），否则整体替换。 */
  function importCatalog(data, { merge = false } = {}) {
    let raws;
    try {
      raws = entryListFromData(data);
    } catch (error) {
      throw stickerError('invalid_catalog', `导入数据无法解析：${error?.message || error}`);
    }
    const next = merge ? entries.slice() : [];
    const indexById = new Map(next.map((e, i) => [e.id, i]));
    const stamp = nowIso();
    let added = 0;
    let updated = 0;
    let dropped = 0;
    for (const raw of raws) {
      if (!isPlainObject(raw)) continue;
      const rawId = pickRawId(raw);
      if (merge && rawId && indexById.has(rawId)) {
        const idx = indexById.get(rawId);
        const prev = next[idx];
        const patch = Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== undefined));
        const mergedRaw = { ...prev, ...patch, id: prev.id, createdAt: prev.createdAt };
        if (patch.description !== undefined && patch.desc === undefined) mergedRaw.desc = patch.description;
        if (patch.desc !== undefined && patch.description === undefined) mergedRaw.description = patch.desc;
        if (patch.usageCount !== undefined && patch.useCount === undefined) mergedRaw.useCount = patch.usageCount;
        if (patch.useCount !== undefined && patch.usageCount === undefined) mergedRaw.usageCount = patch.useCount;
        const normalized = normalizeEntry({ ...mergedRaw, updatedAt: stamp }, cfg);
        if (!normalized) continue;
        next[idx] = normalized;
        updated += 1;
        continue;
      }
      if (next.length >= cfg.maxCatalog) { dropped += 1; continue; }
      const createdStamp = normalizeIso(raw.createdAt ?? raw.created_at, stamp);
      const entry = normalizeEntry({
        ...raw,
        createdAt: createdStamp,
        updatedAt: normalizeIso(raw.updatedAt ?? raw.updated_at, createdStamp),
      }, cfg, { generateId: true });
      if (!entry) continue;
      if (indexById.has(entry.id)) {
        if (!merge) {
          const idx = indexById.get(entry.id);
          next[idx] = entry;
          updated += 1;
        } else {
          dropped += 1;
        }
        continue;
      }
      indexById.set(entry.id, next.length);
      next.push(entry);
      added += 1;
    }
    const ensured = ensureStickerIndex(next, indexOptions(cfg)).entries;
    writeAndCommit(ensured);
    return {
      ok: true,
      imported: raws.length,
      added,
      updated,
      dropped,
      total: ensured.length,
      replaced: !merge,
    };
  }

  /**
   * 把 SnowLuma `fetch_custom_face_detail` 返回的 QQ 收藏表情合并进本地目录。
   * - 匹配顺序：id/resId 精确 → md5（大写）→ URL key（忽略协议/query/尾斜杠）；
   *   命中但 id 不同时保留本地 id，只更新 resId/md5/url/desc 等身份与媒体字段。
   * - 本地认知字段（情绪、关键词、备注、使用计数、编号、来源等）永不覆盖。
   * - complete=true 时删除 source==='qq' 且不在本次抓取身份集合里的条目；manual/ai 永不删除。
   * - 仅在确有变化时调用一次 writeAndCommit；无变化不写盘、不刷新 updatedAt。
   */
  function syncFromQq(items, { complete = false } = {}) {
    if (!Array.isArray(items)) {
      throw stickerError('invalid_catalog', 'QQ 表情同步数据必须是数组');
    }
    const isComplete = complete === true;
    const stampMs = nowMs();
    const stamp = new Date(stampMs).toISOString();
    const working = entries.map(cloneEntry);
    const fetchedKeys = new Set();
    const seenKeys = new Set();
    const matchedIds = new Set();
    const pendingNew = [];
    let added = 0;
    let updated = 0;
    let unchanged = 0;
    let removed = 0;
    let dropped = 0;

    for (const raw of items) {
      const incoming = extractQqIdentity(raw);
      if (!incoming) continue;
      const keys = qqIdentityKeys(incoming);
      for (const k of keys) fetchedKeys.add(k);
      // 同一身份（id/resId/md5/urlKey 任一重叠）在本次抓取里只处理一次，先到先得。
      if (keys.some((k) => seenKeys.has(k))) continue;
      for (const k of keys) seenKeys.add(k);

      let hit = null;
      for (const token of incoming.idTokens) {
        hit = working.find((e) => e.id === token);
        if (hit) break;
      }
      if (!hit) {
        for (const token of incoming.idTokens) {
          hit = working.find((e) => e.resId === token);
          if (hit) break;
        }
      }
      if (!hit && incoming.md5) {
        hit = working.find((e) => e.md5 === incoming.md5) || null;
      }
      if (!hit && incoming.urlKey) {
        hit = working.find((e) => e.url && stickerUrlKey(e.url) === incoming.urlKey) || null;
      }

      if (hit) {
        if (matchedIds.has(hit.id)) continue;
        matchedIds.add(hit.id);
        const nextResId = incoming.explicitResId || hit.resId;
        const nextMd5 = incoming.md5 || hit.md5;
        const nextUrl = incoming.url || hit.url;
        const hasDesc = raw.desc !== undefined;
        const nextDesc = hasDesc
          ? sanitizeStickerText(String(raw.desc ?? ''), cfg.maxTextLength)
          : hit.desc;
        if (nextResId === hit.resId && nextMd5 === hit.md5 && nextUrl === hit.url && nextDesc === hit.desc) {
          unchanged += 1;
          continue;
        }
        const normalized = normalizeEntry({
          ...hit,
          id: hit.id,
          resId: nextResId,
          md5: nextMd5,
          url: nextUrl,
          desc: nextDesc,
          description: nextDesc,
          updatedAt: stamp,
        }, cfg);
        if (!normalized) {
          unchanged += 1;
          continue;
        }
        // 硬性保证：本地认知字段绝不因同步而改变（no/情绪/关键词/计数/时间/来源等）。
        normalized.id = hit.id;
        for (const field of SYNC_LOCKED_FIELDS) normalized[field] = cloneEntry(hit[field]);
        const idx = working.findIndex((e) => e.id === hit.id);
        working[idx] = normalized;
        updated += 1;
        continue;
      }

      const desc = raw.desc !== undefined
        ? sanitizeStickerText(String(raw.desc ?? ''), cfg.maxTextLength)
        : '';
      const candidate = normalizeEntry({
        id: incoming.id,
        resId: incoming.explicitResId || incoming.id,
        md5: incoming.md5,
        url: incoming.url,
        desc,
        source: 'qq',
        createdAt: stamp,
        updatedAt: stamp,
      }, cfg);
      if (candidate) pendingNew.push(candidate);
    }

    if (isComplete) {
      const removeIds = new Set();
      for (const e of working) {
        if (e.source !== 'qq' || matchedIds.has(e.id)) continue;
        const keep = fetchedKeys.has(`id:${e.id}`)
          || (e.resId && fetchedKeys.has(`id:${e.resId}`))
          || (e.md5 && fetchedKeys.has(`md5:${e.md5}`))
          || (e.url && fetchedKeys.has(`url:${stickerUrlKey(e.url)}`));
        if (!keep) removeIds.add(e.id);
      }
      if (removeIds.size) {
        const kept = working.filter((e) => !removeIds.has(e.id));
        removed = working.length - kept.length;
        working.length = 0;
        working.push(...kept);
      }
    }

    const acceptedNew = [];
    for (const candidate of pendingNew) {
      if (working.length + acceptedNew.length >= cfg.maxCatalog) {
        dropped += 1;
        continue;
      }
      acceptedNew.push(candidate);
    }
    added = acceptedNew.length;

    let next = working;
    if (acceptedNew.length) {
      const combined = [...working.map(cloneEntry), ...acceptedNew.map(cloneEntry)];
      const ensured = ensureStickerIndex(combined, indexOptions(cfg)).entries;
      next = [...working, ...ensured.slice(working.length)];
    }

    if (added || updated || removed) writeAndCommit(next);
    return {
      ok: true,
      total: next.length,
      added,
      updated,
      removed,
      unchanged,
      dropped,
      complete: isComplete,
      syncedAt: stampMs,
    };
  }

  return {
    config: cfg,
    getCatalogPath,
    list,
    get,
    add,
    update,
    remove,
    recordUse,
    searchByText,
    searchByTextAsync,
    debugMatch,
    refreshSemanticIndex,
    getSemanticStatus,
    startSemanticIndex,
    stopSemanticIndex,
    stats,
    exportCatalog,
    importCatalog,
    syncFromQq,
    reload,
  };
}
