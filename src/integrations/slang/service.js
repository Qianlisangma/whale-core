// 黑话学习服务：以新记忆（memories kind='lexicon'）为唯一真相。
//
// 流程：
//   显式定义/人工提交 → learn() → memory.addMemory(kind='lexicon') → daily/candidate
//   → 同时进 review_queue 待审 → 人工 approve() → permanent/approved → memory.search/compose 自动命中。
// 轻量状态 state/slang.json 只记录候选元数据与计数，不承担真相职责。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { deepMerge, isPlainObject, clamp, newId } from '../../util.js';
import { SLANG_DEFAULTS } from './defaults.js';
import {
  cpLen,
  clipCodepoints,
  sanitizeSlangText,
  slangTermKey,
  cleanTerm,
  compilePatterns,
  extractDefinitions,
  normalizeCustomDefinitions,
  mergeDefinitionLists,
} from './extract.js';

function slangError(code, message) {
  const err = new Error(message || code);
  err.name = 'SlangError';
  err.code = code;
  return err;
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
    try { fs.fsyncSync(fd); } catch { /* 忽略不支持 fsync 的文件系统 */ }
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, file);
  } catch (err) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function resolveConfig(config) {
  let raw = {};
  if (isPlainObject(config)) {
    if (isPlainObject(config.slang)) raw = config.slang;
    else if (isPlainObject(config.integrations) && isPlainObject(config.integrations.slang)) raw = config.integrations.slang;
    else if (isPlainObject(config.slangLearner)) raw = config.slangLearner;
    else raw = config;
  }
  const merged = deepMerge(SLANG_DEFAULTS, raw);
  merged.enabled = merged.enabled !== false;
  merged.autoCapture = merged.autoCapture !== false;
  merged.autoResearch = merged.autoResearch === true;
  merged.minTermLen = Math.max(1, Math.trunc(Number(merged.minTermLen) || 2));
  merged.maxTermLen = Math.max(merged.minTermLen, Math.trunc(Number(merged.maxTermLen) || 20));
  merged.maxMeaningLen = Math.max(1, Math.trunc(Number(merged.maxMeaningLen) || 200));
  merged.maxExamples = Math.max(0, Math.trunc(Number(merged.maxExamples) || 0));
  merged.maxAliases = Math.max(0, Math.trunc(Number(merged.maxAliases) || 0));
  merged.maxEvidence = Math.max(0, Math.trunc(Number(merged.maxEvidence) || 0));
  merged.maxCandidates = Math.max(1, Math.trunc(Number(merged.maxCandidates) || 200));
  merged.maxCandidatesPerMessage = Math.max(1, Math.trunc(Number(merged.maxCandidatesPerMessage) || 5));
  merged.candidateTtlDays = Math.max(1, Number(merged.candidateTtlDays) || 30);
  merged.defaultConfidence = clamp(Number.isFinite(Number(merged.defaultConfidence)) ? Number(merged.defaultConfidence) : 0.55, 0, 1);
  merged.autoCaptureConfidence = clamp(Number.isFinite(Number(merged.autoCaptureConfidence)) ? Number(merged.autoCaptureConfidence) : merged.defaultConfidence, 0, 1);
  merged.importanceModel = Number.isFinite(Number(merged.importanceModel)) ? Number(merged.importanceModel) : 0.5;
  merged.defaultAttribution = ['third_party', 'self'].includes(merged.defaultAttribution) ? merged.defaultAttribution : 'third_party';
  merged.visibility = String(merged.visibility || 'shared');
  merged.defaultScope = sanitizeSlangText(merged.defaultScope || 'global', 120) || 'global';
  merged.stateFile = String(merged.stateFile || 'state/slang.json').trim() || 'state/slang.json';
  merged.maxStateItems = Math.max(10, Math.trunc(Number(merged.maxStateItems) || 1000));
  merged.explicitPatterns = Array.isArray(merged.explicitPatterns) ? merged.explicitPatterns : [];
  merged.research = { ...SLANG_DEFAULTS.research, ...(isPlainObject(merged.research) ? merged.research : {}) };
  return merged;
}

function defaultState() {
  return {
    version: 1,
    updatedAt: 0,
    lastTickAt: 0,
    items: {},
    actions: {
      learned: 0,
      merged: 0,
      autoCaptured: 0,
      approved: 0,
      rejected: 0,
      removed: 0,
      researched: 0,
      expired: 0,
      limitSkipped: 0,
    },
  };
}

function normalizeState(raw) {
  const base = defaultState();
  if (!isPlainObject(raw)) return base;
  const actions = { ...base.actions, ...(isPlainObject(raw.actions) ? raw.actions : {}) };
  for (const k of Object.keys(base.actions)) {
    actions[k] = Math.max(0, Math.trunc(Number(actions[k]) || 0));
  }
  const items = {};
  if (isPlainObject(raw.items)) {
    for (const [id, item] of Object.entries(raw.items)) {
      if (isPlainObject(item)) items[String(id)] = { ...item };
    }
  }
  return {
    version: 1,
    updatedAt: Number(raw.updatedAt) || 0,
    lastTickAt: Number(raw.lastTickAt) || 0,
    items,
    actions,
  };
}

function mergeUnique(list, max = Infinity) {
  const out = [];
  for (const x of Array.isArray(list) ? list : []) {
    if (x === undefined || x === null || x === '') continue;
    if (!out.includes(x)) out.push(x);
    if (out.length >= max) break;
  }
  return out;
}

function mergeAliases(existing, incoming, cfg) {
  if (!(cfg.maxAliases > 0)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of [...(Array.isArray(existing) ? existing : []), ...(Array.isArray(incoming) ? incoming : [])]) {
    const s = sanitizeSlangText(raw, Math.max(8, cfg.maxTermLen + 8));
    const key = slangTermKey(s);
    if (!s || !key || seen.has(key)) continue;
    seen.add(key);
    out.push(s);
    if (out.length >= cfg.maxAliases) break;
  }
  return out;
}

function mergeSources(existing, sourceVal) {
  const out = [];
  const seen = new Set();
  const add = (v) => {
    if (v === undefined || v === null || v === '') return;
    const key = typeof v === 'string' ? v : JSON.stringify(v);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(v);
  };
  if (Array.isArray(existing)) for (const x of existing) add(x);
  else add(existing);
  add(sourceVal);
  return out.slice(-20);
}

function mergeEvidence(existing, incoming, max) {
  const out = [];
  const seen = new Set();
  const add = (x) => {
    if (!x) return;
    const key = typeof x === 'string' ? x : JSON.stringify(x);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(x);
  };
  for (const x of Array.isArray(existing) ? existing : []) add(x);
  for (const x of Array.isArray(incoming) ? incoming : []) add(x);
  return out.slice(-Math.max(1, max));
}

function mergeCandidateMeanings(existing, meaning, tNow, seedMeaning) {
  const out = [];
  const add = (text, count = 1, firstAt = tNow, lastAt = tNow) => {
    const key = slangTermKey(text);
    if (!key) return;
    const idx = out.findIndex((x) => slangTermKey(x.meaning) === key);
    if (idx >= 0) {
      out[idx].count = (Number(out[idx].count) || 1) + Math.max(1, Number(count) || 1);
      out[idx].lastAt = Number(lastAt) || tNow;
      if (!out[idx].firstAt) out[idx].firstAt = Number(firstAt) || tNow;
    } else {
      out.push({
        meaning: String(text),
        count: Math.max(1, Number(count) || 1),
        firstAt: Number(firstAt) || tNow,
        lastAt: Number(lastAt) || tNow,
      });
    }
  };
  if (Array.isArray(existing)) {
    for (const c of existing) {
      if (isPlainObject(c) && c.meaning) add(String(c.meaning), c.count, c.firstAt, c.lastAt);
    }
  }
  if (!out.length && seedMeaning) add(String(seedMeaning), 1, tNow, tNow);
  if (meaning) add(String(meaning), 1, tNow, tNow);
  return out.slice(0, 5);
}

function normalizeScopeMeta(meta) {
  if (!isPlainObject(meta)) return null;
  const out = {};
  for (const k of ['platform', 'groupId', 'groupName']) {
    const v = meta[k];
    if (v !== undefined && v !== null && String(v).trim()) out[k] = sanitizeSlangText(v, k === 'groupName' ? 120 : 64);
  }
  return Object.keys(out).length ? out : null;
}

function resolveScope(scope, cfg) {
  const raw = scope === undefined || scope === null || String(scope).trim() === '' ? cfg.defaultScope : scope;
  if (isPlainObject(raw)) {
    const key = sanitizeSlangText(raw.sceneKey ?? raw.scene_key ?? raw.key ?? '', 160)
      || (raw.platform && raw.groupId ? `${sanitizeSlangText(raw.platform, 40)}:group:${sanitizeSlangText(raw.groupId, 64)}` : '')
      || sanitizeSlangText(raw.groupId ?? raw.name ?? '', 120)
      || cfg.defaultScope;
    const value = {};
    for (const k of ['sceneKey', 'platform', 'groupId', 'groupName']) {
      const v = k === 'sceneKey' ? (raw.sceneKey ?? raw.scene_key) : raw[k];
      if (v !== undefined && v !== null && String(v).trim()) value[k] = sanitizeSlangText(v, 160);
    }
    return { value: Object.keys(value).length ? value : key, key };
  }
  const s = sanitizeSlangText(raw, 160) || cfg.defaultScope;
  return { value: s, key: s };
}

function normalizeSourceValue(source) {
  if (source === undefined || source === null || source === '') return null;
  if (typeof source === 'string') return sanitizeSlangText(source, 200) || null;
  if (isPlainObject(source)) {
    const out = {};
    for (const k of ['type', 'platform', 'sceneKey', 'groupId', 'groupName', 'label', 'messageId']) {
      if (source[k] !== undefined && source[k] !== null && String(source[k]).trim()) {
        out[k] = sanitizeSlangText(source[k], k === 'groupName' ? 120 : 160);
      }
    }
    return Object.keys(out).length ? out : null;
  }
  return sanitizeSlangText(String(source), 200) || null;
}

function stripTitlePrefix(title) {
  return String(title ?? '').replace(/^黑话\s*[:：]\s*/, '').trim();
}

function withTimeout(promise, ms, message) {
  const timeoutMs = Number(ms);
  if (!(timeoutMs > 0)) return promise;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message || '操作超时')), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function summarizeWebSearchResult(raw, maxResults = 3) {
  const limit = Math.max(1, Math.min(10, Number(maxResults) || 3));
  const parts = [];
  const add = (text, max = 300) => {
    const s = sanitizeSlangText(text, max);
    if (s && !parts.includes(s)) parts.push(s);
  };
  const addItem = (item) => {
    if (typeof item === 'string') { add(item, 300); return; }
    if (!isPlainObject(item)) return;
    const title = sanitizeSlangText(item.title ?? item.name ?? '', 100);
    const snippet = sanitizeSlangText(item.snippet ?? item.summary ?? item.content ?? item.description ?? '', 300);
    const url = sanitizeSlangText(item.url ?? item.link ?? '', 200);
    const line = [title, snippet].filter(Boolean).join('：');
    if (line) add(url ? `${line}（${url}）` : line, 420);
  };
  if (typeof raw === 'string') {
    add(raw, 600);
  } else if (Array.isArray(raw)) {
    for (const item of raw.slice(0, limit)) addItem(item);
  } else if (isPlainObject(raw)) {
    const direct = raw.summary ?? raw.answer ?? raw.text ?? raw.content;
    if (typeof direct === 'string' && direct.trim()) add(direct, 600);
    const list = Array.isArray(raw.results) ? raw.results : (Array.isArray(raw.items) ? raw.items : []);
    for (const item of list.slice(0, limit)) addItem(item);
  }
  return parts.join('；').slice(0, 600);
}

export function createSlangLearner({ config = {}, dataDir, logger = null, now = () => Date.now(), memory, webSearch = null } = {}) {
  if (!memory || typeof memory !== 'object') throw new Error('createSlangLearner 需要 memory 服务');
  const cfg = resolveConfig(config);
  const log = makeLogger(logger);
  const nowMs = () => {
    const v = typeof now === 'function' ? Number(now()) : Number(now);
    return Number.isFinite(v) ? v : Date.now();
  };
  const baseDir = path.resolve(String(dataDir || process.cwd()));
  const statePath = path.resolve(baseDir, cfg.stateFile);
  const compiledPatterns = compilePatterns(cfg.explicitPatterns, log);
  if (cfg.explicitPatterns.length && !compiledPatterns.length) {
    log('warn', '黑话显式提取正则全部无效，observeMessage 将只依赖自定义 extract');
  }

  function trimStateItems(items) {
    const entries = Object.entries(items || {});
    if (entries.length <= cfg.maxStateItems) return Object.fromEntries(entries);
    entries.sort((a, b) => (Number(b[1]?.lastAt) || 0) - (Number(a[1]?.lastAt) || 0));
    return Object.fromEntries(entries.slice(0, cfg.maxStateItems));
  }

  function loadState() {
    let text;
    try {
      text = fs.readFileSync(statePath, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') log('warn', `读取黑话状态文件失败（以记忆库为准继续）：${error?.message || error}`);
      return defaultState();
    }
    try {
      const parsed = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
      if (!isPlainObject(parsed)) throw new Error('顶层不是对象');
      return normalizeState(parsed);
    } catch (error) {
      try {
        const stamp = new Date(nowMs()).toISOString().replace(/[:.]/g, '-');
        const backup = `${statePath}.corrupt-${stamp}`;
        fs.mkdirSync(path.dirname(statePath), { recursive: true });
        fs.writeFileSync(backup, text, { encoding: 'utf8', mode: 0o600 });
        log('warn', `黑话状态文件损坏，已备份为 ${backup} 并重建（记忆库不受影响）：${error?.message || error}`);
      } catch { /* 备份失败也不影响记忆库 */ }
      return defaultState();
    }
  }

  let state = loadState();

  function saveState() {
    state.updatedAt = nowMs();
    state.items = trimStateItems(state.items);
    try {
      writeFileAtomic(statePath, `${JSON.stringify(state, null, 2)}\n`);
    } catch (error) {
      log('warn', `保存黑话状态文件失败（记忆库仍为准）：${error?.message || error}`);
    }
  }

  // ── 记忆查询辅助 ──────────────────────────────────────────────────────
  function getLexiconMemory(id) {
    try {
      const m = memory.getMemory(id);
      return m && m.kind === 'lexicon' ? m : null;
    } catch { return null; }
  }

  function listLexiconIds(status) {
    const db = memory?.db;
    if (db && typeof db.prepare === 'function') {
      try {
        if (status) {
          return db.prepare("SELECT id FROM memories WHERE kind = 'lexicon' AND status = ? ORDER BY updated_at DESC LIMIT 2000")
            .all(String(status)).map((r) => r.id);
        }
        return db.prepare("SELECT id FROM memories WHERE kind = 'lexicon' ORDER BY updated_at DESC LIMIT 2000")
          .all().map((r) => r.id);
      } catch (error) {
        log('warn', `查询黑话记忆失败：${error?.message || error}`);
      }
    }
    const ids = Object.keys(state.items || {});
    return status ? ids.filter((id) => state.items[id]?.status === status) : ids;
  }

  function listLexicon(status) {
    const seen = new Set();
    const out = [];
    for (const id of listLexiconIds(status)) {
      if (seen.has(id)) continue;
      seen.add(id);
      const m = getLexiconMemory(id);
      if (!m) continue;
      if (status && m.status !== status) continue;
      out.push(m);
    }
    return out;
  }

  function termOfMemory(m) {
    return String(m?.details?.term || stripTitlePrefix(m?.title) || '').trim();
  }

  function toEntry(m) {
    if (!m) return null;
    const d = isPlainObject(m.details) ? m.details : {};
    return {
      id: m.id,
      memoryId: m.id,
      term: termOfMemory(m),
      meaning: String(d.meaning || m.content || '').trim(),
      examples: Array.isArray(d.examples) ? d.examples : [],
      aliases: Array.isArray(d.aliases) ? d.aliases : [],
      scope: d.scope ?? '',
      scopeMeta: d.scopeMeta || null,
      source: d.source ?? null,
      sources: Array.isArray(d.sources) ? d.sources : [],
      evidence: Array.isArray(d.evidence) ? d.evidence : [],
      candidates: Array.isArray(d.candidates) ? d.candidates : [],
      research: d.research || null,
      status: m.status,
      approved: m.status === 'approved',
      bank: m.bank,
      permanentReason: m.permanent_reason ?? null,
      confidence: m.confidence,
      occurrences: m.occurrences,
      topics: Array.isArray(m.topics) ? m.topics : [],
      attribution: m.attribution || null,
      createdAt: m.created_at,
      updatedAt: m.updated_at,
      lastSeenAt: m.last_seen_at ?? null,
    };
  }

  function statusRank(status) {
    if (status === 'approved') return 0;
    if (status === 'candidate') return 1;
    if (status === 'expired') return 2;
    if (status === 'rejected') return 3;
    return 4;
  }

  function findByTerm(term) {
    const key = slangTermKey(term);
    if (!key) return null;
    const matches = listLexicon().filter((m) => slangTermKey(termOfMemory(m)) === key);
    if (!matches.length) return null;
    matches.sort((a, b) => statusRank(a.status) - statusRank(b.status) || (Number(b.updated_at) || 0) - (Number(a.updated_at) || 0));
    return matches[0];
  }

  /** 按记忆 id 或词条名（忽略大小写/全半角）查找；找不到返回 null。 */
  function get(termOrId) {
    const raw = String(termOrId ?? '').trim();
    if (!raw) return null;
    const byId = getLexiconMemory(raw);
    if (byId) return toEntry(byId);
    // 允许直接传待审项 id（review_queue.id）定位对应黑话记忆
    const db = memory?.db;
    if (db && typeof db.prepare === 'function') {
      try {
        const review = db.prepare("SELECT ref_id FROM review_queue WHERE id = ? AND type = 'memory' LIMIT 1").get(raw);
        if (review?.ref_id) {
          const m = getLexiconMemory(review.ref_id);
          if (m) return toEntry(m);
        }
      } catch { /* ignore */ }
    }
    const key = slangTermKey(raw);
    const matches = listLexicon().filter((m) => slangTermKey(termOfMemory(m)) === key);
    if (matches.length) {
      matches.sort((a, b) => statusRank(a.status) - statusRank(b.status) || (Number(b.updated_at) || 0) - (Number(a.updated_at) || 0));
      return toEntry(matches[0]);
    }
    // 别名回退
    const byAlias = listLexicon().filter((m) => (Array.isArray(m.details?.aliases) ? m.details.aliases : []).some((a) => slangTermKey(a) === key));
    if (byAlias.length) {
      byAlias.sort((a, b) => statusRank(a.status) - statusRank(b.status) || (Number(b.updated_at) || 0) - (Number(a.updated_at) || 0));
      return toEntry(byAlias[0]);
    }
    return null;
  }

  function assertTerm(raw) {
    const term = sanitizeSlangText(raw, cfg.maxTermLen + 60);
    const len = cpLen(term);
    if (!term || len < cfg.minTermLen || len > cfg.maxTermLen) {
      throw slangError('invalid_term', `黑话词条长度需在 ${cfg.minTermLen}~${cfg.maxTermLen} 字之间`);
    }
    if (!/[\p{L}\p{N}]/u.test(term)) throw slangError('invalid_term', '黑话词条需包含文字或数字');
    return term;
  }

  function assertMeaning(raw) {
    const meaning = sanitizeSlangText(raw, cfg.maxMeaningLen + 80);
    if (!meaning) throw slangError('invalid_meaning', '黑话释义不能为空');
    if (cpLen(meaning) > cfg.maxMeaningLen) throw slangError('invalid_meaning', `黑话释义不能超过 ${cfg.maxMeaningLen} 字`);
    return meaning;
  }

  function normalizeExamples(value) {
    if (!(cfg.maxExamples > 0)) return [];
    const rawList = Array.isArray(value) ? value : (typeof value === 'string' && value.trim() ? [value] : []);
    const out = [];
    for (const x of rawList) {
      const s = sanitizeSlangText(x, Math.min(200, cfg.maxMeaningLen));
      if (s && !out.includes(s)) out.push(s);
      if (out.length >= cfg.maxExamples) break;
    }
    return out;
  }

  function normalizeAliases(value) {
    if (!(cfg.maxAliases > 0)) return [];
    const rawList = Array.isArray(value)
      ? value
      : (typeof value === 'string' && value.trim() ? value.split(/[,，、;；\n]+/) : []);
    const out = [];
    const seen = new Set();
    for (const x of rawList) {
      const s = sanitizeSlangText(x, Math.max(8, cfg.maxTermLen + 8));
      const key = slangTermKey(s);
      if (!s || !key || seen.has(key)) continue;
      seen.add(key);
      out.push(s);
      if (out.length >= cfg.maxAliases) break;
    }
    return out;
  }

  function normalizeEvidence(value, tNow) {
    if (!(cfg.maxEvidence > 0)) return [];
    const rawList = Array.isArray(value) ? value : (value ? [value] : []);
    const out = [];
    for (const item of rawList) {
      let obj = null;
      if (typeof item === 'string') {
        obj = { text: sanitizeSlangText(item, 200), at: tNow };
      } else if (isPlainObject(item)) {
        obj = { text: sanitizeSlangText(item.text ?? item.quote ?? '', 200), at: Number(item.at ?? item.ts) || tNow };
        for (const k of ['sceneKey', 'platform', 'groupId', 'groupName']) {
          if (item[k] !== undefined && item[k] !== null && String(item[k]).trim()) {
            obj[k] = sanitizeSlangText(item[k], k === 'groupName' ? 120 : 160);
          }
        }
      }
      if (!obj || (!obj.text && !obj.sceneKey)) continue;
      if (!out.some((x) => JSON.stringify(x) === JSON.stringify(obj))) out.push(obj);
      if (out.length >= cfg.maxEvidence) break;
    }
    return out;
  }

  function buildMemorySource(sourceVal, scopeKey, scopeMeta, evidence, tNow) {
    const obj = isPlainObject(sourceVal) ? sourceVal : {};
    const sceneKey = sanitizeSlangText(obj.sceneKey || (String(scopeKey).includes(':') ? scopeKey : '') || '', 160);
    const platform = sanitizeSlangText(obj.platform || (sceneKey ? sceneKey.split(':')[0] : '') || '', 40);
    const quote = clipCodepoints(evidence?.[0]?.text || (typeof sourceVal === 'string' ? sourceVal : '') || '', 300);
    if (!platform && !sceneKey && !quote) return null;
    return {
      platform,
      sceneKey,
      speakerId: '',
      speakerName: sanitizeSlangText(obj.groupName || scopeMeta?.groupName || '', 80),
      quote,
      at: tNow,
    };
  }

  // ── 待审队列 ──────────────────────────────────────────────────────────
  function ensureReviewRow(mem, tNow) {
    if (!mem || mem.status !== 'candidate') return false;
    const db = memory?.db;
    if (!db || typeof db.prepare !== 'function') return false;
    try {
      const existing = db.prepare("SELECT id FROM review_queue WHERE ref_id = ? AND type = 'memory' AND status = 'pending' LIMIT 1").get(mem.id);
      if (existing) return true;
      const expiresAt = Number(tNow) + Number(cfg.candidateTtlDays || 30) * 86400000;
      const payload = JSON.stringify({ term: termOfMemory(mem), reason: 'slang_candidate' });
      db.prepare(`INSERT INTO review_queue (id, type, ref_id, payload_json, status, reason, created_at, expires_at)
        VALUES (?, 'memory', ?, ?, 'pending', 'lexicon_candidate', ?, ?)`)
        .run(newId('rv'), mem.id, payload, Number(mem.created_at) || Number(tNow), expiresAt);
      return true;
    } catch (error) {
      log('warn', `写入黑话待审队列失败：${error?.message || error}`);
      return false;
    }
  }

  function pendingReviewFor(memId) {
    const db = memory?.db;
    if (!db || typeof db.prepare !== 'function') return null;
    try {
      return db.prepare("SELECT * FROM review_queue WHERE ref_id = ? AND type = 'memory' AND status = 'pending' ORDER BY created_at DESC LIMIT 1").get(memId) || null;
    } catch { return null; }
  }

  // ── 轻量状态 ──────────────────────────────────────────────────────────
  function touchState(mem, { action, tNow, auto = false }) {
    if (!mem) return;
    const prev = state.items[mem.id] || {};
    const d = isPlainObject(mem.details) ? mem.details : {};
    state.items[mem.id] = {
      term: termOfMemory(mem),
      status: mem.status,
      firstAt: (prev.firstAt ?? Number(mem.created_at)) || tNow,
      lastAt: tNow,
      seen: (Number(prev.seen) || 0) + 1,
      source: d.source ?? prev.source ?? null,
    };
    if (action === 'created') state.actions.learned += 1;
    else if (action === 'merged') state.actions.merged += 1;
    if (auto && action === 'created') state.actions.autoCaptured += 1;
    saveState();
  }

  // ── 学习（唯一写入口）─────────────────────────────────────────────
  /**
   * 学习/合并一条黑话。新词条一律先成为 candidate（daily + review_queue）；不会自动 approved。
   * @returns {{ok:boolean, action:string, created:boolean, reinforced?:boolean, entry:object|null, memory?:object, reason?:string}}
   */
  function learn(input = {}) {
    if (!isPlainObject(input)) throw slangError('invalid_input', 'learn 需要对象参数');
    const term = assertTerm(input.term);
    const meaning = assertMeaning(input.meaning);
    const tNow = nowMs();
    const examplesIn = normalizeExamples(input.examples);
    const aliasesIn = normalizeAliases(input.aliases);
    const scopeInfo = resolveScope(input.scope, cfg);
    const scopeMeta = normalizeScopeMeta(input.scopeMeta);
    const sourceVal = normalizeSourceValue(input.source);
    const evidenceIn = normalizeEvidence(input.evidence, tNow);
    const existing = findByTerm(term);

    if (existing) {
      if (!['approved', 'candidate'].includes(existing.status)) {
        return {
          ok: false,
          action: 'skipped',
          reason: `existing_${existing.status}`,
          created: false,
          entry: toEntry(existing),
          memory: existing,
        };
      }
      const d = isPlainObject(existing.details) ? existing.details : {};
      const existingSource = d.source ?? null;
      const mergedDetails = {
        ...d,
        term: d.term || term,
        meaning: d.meaning || existing.content || meaning,
        examples: cfg.maxExamples > 0
          ? mergeUnique([...(Array.isArray(d.examples) ? d.examples : []), ...examplesIn], cfg.maxExamples)
          : [],
        aliases: mergeAliases(d.aliases, aliasesIn, cfg),
        scope: d.scope !== undefined && d.scope !== null && d.scope !== '' ? d.scope : scopeInfo.value,
        source: existingSource ?? sourceVal,
        sources: mergeSources(mergeSources(d.sources, existingSource), sourceVal),
        evidence: mergeEvidence(d.evidence, evidenceIn, cfg.maxEvidence),
        candidates: mergeCandidateMeanings(d.candidates, meaning, tNow, d.meaning || existing.content),
      };
      if (cfg.maxAliases === 0) mergedDetails.aliases = [];
      const mergedMeta = { ...(isPlainObject(d.scopeMeta) ? d.scopeMeta : {}), ...(scopeMeta || {}) };
      if (Object.keys(mergedMeta).length) mergedDetails.scopeMeta = mergedMeta;
      const topics = mergeUnique([...(Array.isArray(existing.topics) ? existing.topics : []), 'slang', scopeInfo.key].filter(Boolean));
      let updated = memory.updateMemory(existing.id, { details: mergedDetails, topics }, { reason: 'slang_merge' });
      const memorySource = buildMemorySource(sourceVal, scopeInfo.key, mergedMeta, evidenceIn, tNow);
      if (typeof memory.reinforceMemory === 'function') {
        updated = memory.reinforceMemory(existing.id, {
          reason: 'slang_reinforce',
          ...(memorySource ? { source: memorySource } : {}),
        });
      }
      ensureReviewRow(updated, tNow);
      touchState(updated, { action: 'merged', tNow });
      return { ok: true, action: 'merged', created: false, reinforced: true, entry: toEntry(updated), memory: updated };
    }

    // 候选容量上限
    const candidateCount = listLexiconIds('candidate').length;
    if (candidateCount >= cfg.maxCandidates) {
      state.actions.limitSkipped = (Number(state.actions.limitSkipped) || 0) + 1;
      saveState();
      log('warn', `黑话候选已达上限 ${cfg.maxCandidates}，跳过新词「${term}」`);
      return { ok: false, action: 'limit', reason: 'max_candidates', created: false, entry: null };
    }

    const confidenceRaw = Number(input.confidence);
    const confidence = clamp(Number.isFinite(confidenceRaw) ? confidenceRaw : cfg.defaultConfidence, 0, 1);
    const attribution = ['third_party', 'self'].includes(input.attribution)
      ? input.attribution
      : cfg.defaultAttribution;
    const details = {
      term,
      meaning,
      examples: examplesIn,
      aliases: aliasesIn,
      scope: scopeInfo.value,
      ...(scopeMeta ? { scopeMeta } : {}),
      source: sourceVal,
      sources: mergeSources([], sourceVal),
      evidence: evidenceIn,
      candidates: mergeCandidateMeanings([], meaning, tNow, null),
    };
    const topics = mergeUnique(['slang', scopeInfo.key].filter(Boolean));
    const memorySource = buildMemorySource(sourceVal, scopeInfo.key, scopeMeta, evidenceIn, tNow);
    const created = memory.addMemory({
      kind: 'lexicon',
      title: `黑话：${term}`,
      content: meaning,
      details,
      topics,
      attribution,
      confidence,
      importanceModel: Number(cfg.importanceModel),
      visibility: String(input.visibility || cfg.visibility || 'shared'),
      ...(memorySource ? { sources: [memorySource] } : {}),
    }, { reason: 'slang_learn' });
    if (created.status !== 'candidate') {
      log('warn', `新黑话记忆状态异常（期望 candidate，实际 ${created.status}），仍按记忆库状态处理`);
    }
    ensureReviewRow(created, tNow);
    touchState(created, { action: 'created', tNow });
    return { ok: true, action: 'created', created: true, reinforced: false, entry: toEntry(created), memory: created };
  }

  function listCandidates() {
    return listLexicon('candidate').map(toEntry);
  }

  function listApproved() {
    return listLexicon('approved').map(toEntry);
  }

  /** 批准候选（可按词条名、记忆 id 或待审项 id）；可同时修正释义。 */
  function approve(termOrId, { meaning } = {}) {
    const found = get(termOrId);
    if (!found) throw slangError('not_found', `黑话不存在：${termOrId}`);
    let mem = getLexiconMemory(found.id);
    if (!mem) throw slangError('not_found', `黑话记忆不存在：${found.id}`);
    const wasApproved = mem.status === 'approved' && mem.bank === 'permanent';
    const tNow = nowMs();
    if (meaning !== undefined && meaning !== null && String(meaning).trim() !== '') {
      const newMeaning = assertMeaning(meaning);
      if (newMeaning !== String(mem.details?.meaning || mem.content || '').trim()) {
        const d = isPlainObject(mem.details) ? mem.details : {};
        const updatedDetails = {
          ...d,
          meaning: newMeaning,
          candidates: mergeCandidateMeanings(d.candidates, newMeaning, tNow, d.meaning || mem.content),
        };
        mem = memory.updateMemory(mem.id, { content: newMeaning, details: updatedDetails }, { reason: 'slang_approve_meaning' });
      }
    }
    let res;
    if (isApprovedAndPermanent(mem)) {
      res = { ok: true, alreadyApproved: true, memory: mem };
    } else {
      res = memory.approveCandidate(mem.id);
      if (res && res.code === 'already_resolved') {
        // 待审项被外部处理过：直接强制更新记忆状态，保证 approved/permanent
        res = { ok: true, memory: memory.updateMemory(mem.id, { status: 'approved', bank: 'permanent', permanent_reason: 'lexicon', quality_flag: null }, { reason: 'approve' }) };
      }
    }
    const outMem = res?.memory || getLexiconMemory(mem.id);
    if (!outMem) throw slangError('approve_failed', `批准黑话失败：${termOrId}`);
    const item = state.items[outMem.id] || {};
    state.items[outMem.id] = {
      ...item,
      term: termOfMemory(outMem),
      status: outMem.status,
      firstAt: (item.firstAt ?? Number(outMem.created_at)) || tNow,
      lastAt: tNow,
      seen: Number(item.seen) || Number(outMem.occurrences) || 1,
      source: outMem.details?.source ?? item.source ?? null,
    };
    if (!wasApproved && outMem.status === 'approved') state.actions.approved += 1;
    saveState();
    return { ok: true, alreadyApproved: !!res?.alreadyApproved || wasApproved, entry: toEntry(outMem), memory: outMem };
  }

  function isApprovedAndPermanent(mem) {
    return !!mem && mem.status === 'approved' && mem.bank === 'permanent' && mem.permanent_reason === 'lexicon';
  }

  /** 拒绝候选（或在已批准词条上标记 rejected）；同时清理待审队列状态。 */
  function reject(termOrId, reason = '') {
    const found = get(termOrId);
    if (!found) throw slangError('not_found', `黑话不存在：${termOrId}`);
    const mem = getLexiconMemory(found.id);
    if (!mem) throw slangError('not_found', `黑话记忆不存在：${found.id}`);
    const cleanReason = sanitizeSlangText(reason, 200) || 'slang_rejected';
    const tNow = nowMs();
    const review = pendingReviewFor(mem.id);
    let res;
    if (review && typeof memory.resolveReview === 'function') {
      res = memory.resolveReview(review.id, { approve: false, by: 'owner', reason: cleanReason });
      if (res && res.code === 'already_resolved') {
        res = { ok: true, memory: memory.updateMemory(mem.id, { status: 'rejected', quality_flag: 'rejected' }, { reason: 'slang_reject' }) };
      }
    } else {
      res = { ok: true, memory: memory.updateMemory(mem.id, { status: 'rejected', quality_flag: 'rejected' }, { reason: 'slang_reject' }) };
    }
    const outMem = res?.memory || getLexiconMemory(mem.id);
    const item = state.items[outMem.id] || {};
    state.items[outMem.id] = {
      ...item,
      term: termOfMemory(outMem),
      status: outMem.status,
      firstAt: (item.firstAt ?? Number(outMem.created_at)) || tNow,
      lastAt: tNow,
      seen: Number(item.seen) || Number(outMem.occurrences) || 1,
      source: outMem.details?.source ?? item.source ?? null,
      rejectReason: cleanReason,
    };
    state.actions.rejected += 1;
    saveState();
    return { ok: true, entry: toEntry(outMem), memory: outMem };
  }

  /** 从记忆库彻底删除词条（连带清理待审队列行）。 */
  function remove(termOrId) {
    const found = get(termOrId);
    if (!found) return { ok: true, deleted: false, notFound: true };
    const res = memory.deleteMemory(found.id, { reason: 'slang_remove', hard: true });
    if (res?.deleted) {
      delete state.items[found.id];
      state.actions.removed += 1;
      saveState();
    }
    return { ...res, id: found.id, term: found.term, entry: found };
  }

  /** 重建 FTS 与轻量状态索引（不改变任何记忆内容/状态）。 */
  function reindex() {
    let fts = null;
    if (typeof memory.rebuildFts === 'function') {
      try { fts = memory.rebuildFts(); } catch (error) { log('warn', `重建记忆 FTS 失败：${error?.message || error}`); }
    }
    const all = listLexicon();
    const items = {};
    for (const m of all) {
      const prev = state.items[m.id] || {};
      items[m.id] = {
        term: termOfMemory(m),
        status: m.status,
        firstAt: (prev.firstAt ?? Number(m.created_at)) || 0,
        lastAt: (prev.lastAt ?? Number(m.updated_at)) || 0,
        seen: Number(prev.seen) || Number(m.occurrences) || 1,
        source: m.details?.source ?? prev.source ?? null,
      };
    }
    state.items = trimStateItems(items);
    saveState();
    const counts = { total: all.length, candidates: 0, approved: 0, rejected: 0, expired: 0, other: 0 };
    for (const m of all) {
      const key = m.status === 'candidate' ? 'candidates' : m.status;
      if (counts[key] !== undefined) counts[key] += 1; else counts.other += 1;
    }
    return { ok: true, ...counts, fts };
  }

  /** 让超期未批准的候选过期（调用记忆库 expireLexiconCandidates），同步待审队列与状态。 */
  function tick(opts = {}) {
    const tickNow = opts?.now;
    const tNow = Number.isFinite(Number(tickNow)) ? Number(tickNow) : nowMs();
    const before = listLexiconIds('candidate');
    const res = typeof memory.expireLexiconCandidates === 'function'
      ? memory.expireLexiconCandidates(tNow)
      : { ok: true, expired: 0 };
    let queueExpired = 0;
    const db = memory?.db;
    if (db && typeof db.prepare === 'function') {
      try {
        const r = db.prepare(`UPDATE review_queue SET status = 'expired', resolved_at = ?
          WHERE type = 'memory' AND status = 'pending'
          AND ref_id IN (SELECT id FROM memories WHERE kind = 'lexicon' AND status = 'expired')`).run(tNow);
        queueExpired = Number(r?.changes || 0);
      } catch (error) {
        log('warn', `同步过期黑话待审项失败：${error?.message || error}`);
      }
    }
    const stillCandidate = new Set(listLexiconIds('candidate'));
    const expiredIds = before.filter((id) => !stillCandidate.has(id));
    for (const id of expiredIds) {
      if (state.items[id]) state.items[id] = { ...state.items[id], status: 'expired', lastAt: tNow };
    }
    if (expiredIds.length) state.actions.expired += expiredIds.length;
    state.lastTickAt = tNow;
    saveState();
    const totalExpired = Math.max(Number(res?.expired) || 0, expiredIds.length);
    return {
      ok: true,
      expired: totalExpired,
      expiredIds,
      queueExpired,
      remainingCandidates: stillCandidate.size,
      at: tNow,
    };
  }

  // ── 可选联网研究（默认关；仅注入 webSearch 且开启时调用）──────────────
  async function research(termOrId, { query } = {}) {
    if (typeof webSearch !== 'function') return { ok: false, skipped: 'no_web_search' };
    const found = get(termOrId);
    if (!found) return { ok: false, skipped: 'not_found' };
    if (found.status !== 'candidate') return { ok: false, skipped: 'not_candidate' };
    const mem = getLexiconMemory(found.id);
    if (!mem) return { ok: false, skipped: 'not_found' };
    const tNow = nowMs();
    const template = String(cfg.research.queryTemplate || '{term} 是什么意思');
    const q = sanitizeSlangText(query || template.replaceAll('{term}', found.term), 200);
    let raw;
    try {
      raw = await withTimeout(
        Promise.resolve().then(() => webSearch(q, {
          maxResults: Number(cfg.research.maxResults) || 3,
          provider: cfg.research.provider || undefined,
          timeoutMs: Number(cfg.research.timeoutMs) || 8000,
        })),
        Number(cfg.research.timeoutMs) || 8000,
        '黑话检索超时',
      );
    } catch (error) {
      log('warn', `检索黑话「${found.term}」失败：${error?.message || error}`);
      return { ok: false, error: error?.message || String(error) };
    }
    const summary = summarizeWebSearchResult(raw, Number(cfg.research.maxResults) || 3);
    const d = isPlainObject(mem.details) ? mem.details : {};
    const researchData = {
      query: q,
      provider: cfg.research.provider || 'injected',
      summary,
      at: tNow,
    };
    // 只补充资料，绝不据此自动批准候选
    const updated = memory.updateMemory(mem.id, { details: { ...d, research: researchData } }, { reason: 'slang_research' });
    state.actions.researched += 1;
    if (state.items[mem.id]) state.items[mem.id] = { ...state.items[mem.id], lastResearchAt: tNow };
    saveState();
    return { ok: true, entry: toEntry(updated), research: researchData };
  }

  /**
   * 观察一条消息：只在显式定义正则命中（或自定义 extract 返回定义）时捕获候选。
   * 结果一律进入 candidate；已知候选/已批准词条走合并强化，不新建重复记忆。
   */
  async function observeMessage(message = {}, options = {}) {
    if (!cfg.enabled) return { ok: true, captured: [], results: [], skipped: 'disabled' };
    if (!cfg.autoCapture) return { ok: true, captured: [], results: [], skipped: 'auto_capture_off' };
    const msg = isPlainObject(message) ? message : {};
    const rawText = String(msg.text ?? msg.plain ?? '').trim();
    if (!rawText) return { ok: true, captured: [], results: [], skipped: 'empty' };
    const text = clipCodepoints(rawText.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ''), 2000);
    const sceneKey = sanitizeSlangText(msg.sceneKey ?? '', 160);
    const platform = sanitizeSlangText(msg.platform ?? '', 40);
    const groupId = msg.groupId !== undefined && msg.groupId !== null ? sanitizeSlangText(msg.groupId, 64) : '';
    const groupName = sanitizeSlangText(msg.groupName ?? '', 120);
    const scopeKey = sceneKey
      || (platform && groupId ? `${platform}:group:${groupId}` : '')
      || (groupId ? `group:${groupId}` : '')
      || groupName || cfg.defaultScope;
    const scopeMeta = normalizeScopeMeta({ platform, groupId, groupName });

    let defs = [];
    if (options.extract !== false) {
      defs = extractDefinitions(text, compiledPatterns, {
        minTermLen: cfg.minTermLen,
        maxTermLen: cfg.maxTermLen,
        maxMeaningLen: cfg.maxMeaningLen,
        maxResults: 30,
      });
    }
    if (typeof options.extract === 'function') {
      try {
        const custom = await options.extract(text, { sceneKey, platform, groupId, groupName, scope: scopeKey });
        const normalized = normalizeCustomDefinitions(custom, {
          minTermLen: cfg.minTermLen,
          maxTermLen: cfg.maxTermLen,
          maxMeaningLen: cfg.maxMeaningLen,
        });
        defs = mergeDefinitionLists(defs, normalized);
      } catch (error) {
        log('warn', `自定义黑话提取失败：${error?.message || error}`);
      }
    }
    defs = defs.slice(0, cfg.maxCandidatesPerMessage);
    if (!defs.length) return { ok: true, captured: [], results: [], skipped: 'no_explicit_definition' };

    const evidenceItem = {
      text: clipCodepoints(rawText, 200),
      sceneKey,
      ...(platform ? { platform } : {}),
      ...(groupId ? { groupId } : {}),
      ...(groupName ? { groupName } : {}),
      at: nowMs(),
    };
    const results = [];
    for (const def of defs) {
      let r;
      try {
        r = learn({
          term: def.term,
          meaning: def.meaning,
          examples: def.examples,
          aliases: def.aliases,
          scope: scopeKey,
          scopeMeta,
          source: sceneKey || platform || 'observed',
          evidence: [evidenceItem],
          confidence: Number.isFinite(Number(def.confidence)) ? Number(def.confidence) : cfg.autoCaptureConfidence,
          attribution: def.attribution === 'self' ? 'self' : 'third_party',
        });
      } catch (error) {
        r = { ok: false, action: 'error', reason: error?.code || 'error', error: error?.message || String(error), created: false, entry: null };
      }
      r = { ...r, term: cleanTerm(def.term, cfg.maxTermLen + 8) };
      results.push(r);
    }
    const autoCreated = results.filter((r) => r.created && r.ok).length;
    if (autoCreated) {
      state.actions.autoCaptured += autoCreated;
      saveState();
    }
    const captured = results.filter((r) => r.entry).map((r) => r.entry);
    const skipped = captured.length ? null : (results.some((r) => r.action === 'limit') ? 'max_candidates' : null);

    const researchResults = [];
    if (cfg.autoResearch && typeof webSearch === 'function') {
      const targets = results.filter((r) => r.created && r.ok && r.entry)
        .slice(0, Math.max(1, Number(cfg.research.maxPerMessage) || 1));
      for (const r of targets) {
        try {
          researchResults.push(await research(r.entry.id));
        } catch (error) {
          log('warn', `自动查黑话释义失败：${error?.message || error}`);
        }
      }
    }
    return {
      ok: true,
      captured,
      results,
      skipped,
      ...(researchResults.length ? { research: researchResults } : {}),
    };
  }

  function stats() {
    const all = listLexiconIds();
    const counts = { total: 0, candidates: 0, approved: 0, rejected: 0, expired: 0, other: 0 };
    for (const id of all) {
      const m = getLexiconMemory(id);
      if (!m) continue;
      counts.total += 1;
      const key = m.status === 'candidate' ? 'candidates' : m.status;
      if (counts[key] !== undefined) counts[key] += 1; else counts.other += 1;
    }
    let pendingReview = 0;
    const db = memory?.db;
    if (db && typeof db.prepare === 'function') {
      try {
        pendingReview = Number(db.prepare(`SELECT COUNT(*) AS c FROM review_queue
          WHERE type = 'memory' AND status = 'pending'
          AND ref_id IN (SELECT id FROM memories WHERE kind = 'lexicon')`).get()?.c || 0);
      } catch { /* ignore */ }
    }
    return {
      ...counts,
      pendingReview,
      candidateLimit: cfg.maxCandidates,
      actions: { ...state.actions },
      lastTickAt: state.lastTickAt || 0,
      updatedAt: state.updatedAt || 0,
    };
  }

  return {
    config: cfg,
    getStatePath: () => statePath,
    learn,
    listCandidates,
    listApproved,
    get,
    approve,
    reject,
    remove,
    reindex,
    stats,
    tick,
    observeMessage,
    research,
  };
}
