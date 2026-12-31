// 记忆检索：FTS5 关键词 + 实体 + 可选向量，统一打分公式。
//   Score = w_rel*Rel + w_imp*I + w_act*A + w_use*U + w_ent*E
//   Rel（开向量）= 0.70*cosine + 0.30*关键词分；未开 = 关键词分
// 只读日常库的 compose 由 service.js 调用这里的 collectMemoryItems。
import { memoryConfig } from './defaults.js';
import {
  tokenizeForQuery, ftsQueryFromTokens, normalizeAlias, truncateText, clamp, dayString, formatDateTime,
} from '../util.js';
import {
  parseMemoryRow, visibilityAllows, docVisible, selfActionVisible, sourceNote,
} from './core-utils.js';

export const MEMORY_SCOPES = new Set(['all', 'daily', 'permanent', 'owner', 'promise', 'lexicon', 'anchor', 'archive']);
export const DOC_SCOPES = new Set(['doc', 'transcript']);
export const SELF_SCOPES = new Set(['self', 'actions']);
export const ALL_SCOPES = new Set([...MEMORY_SCOPES, ...DOC_SCOPES, ...SELF_SCOPES]);

export class SearchError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'SearchError';
    this.code = code;
  }
}

function toInt(v, fallback, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export function buildQueryPlan(query) {
  const clean = String(query ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600);
  const tokens = tokenizeForQuery(clean).slice(0, 24);
  const matchExpr = ftsQueryFromTokens(tokens);
  return { clean, tokens, matchExpr };
}

export function blobToFloats(blob, dim) {
  if (!blob) return null;
  try {
    const bytes = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
    if (dim && bytes.byteLength !== dim * 4) return null;
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return new Float32Array(copy.buffer);
  } catch {
    return null;
  }
}

export function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length || !a.length) return 0;
  let dot = 0; let na = 0; let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = Number(a[i]) || 0; const y = Number(b[i]) || 0;
    dot += x * y; na += x * x; nb += y * y;
  }
  if (!na || !nb) return 0;
  return dot / Math.sqrt(na * nb);
}

export function createMemorySearcher({ db, config = {}, mc, nowMs, getMemory, audit, embedder = null, logger = null }) {
  const getCfg = mc || (() => memoryConfig(config));

  function computeActivation(m, now, cfg = getCfg()) {
    if (!m) return 0;
    if (m.bank === 'permanent') return 1;
    if (m.kind === 'promise' || m.kind === 'lexicon' || m.kind === 'anchor') return 1;
    const lc = cfg.lifecycle;
    const half = m.kind === 'fact' ? lc.factHalfLifeDays : m.kind === 'episode' ? lc.episodeHalfLifeDays : 0;
    if (!(Number(half) > 0)) return 1;
    const base = clamp(Number(m.activate_a ?? 1));
    const touched = Number(m.last_touched_at || m.created_at || now);
    const days = Math.max(0, (now - touched) / 86400000);
    return clamp(base * Math.pow(2, -days / Number(half)));
  }

  function entityMatcher(queryText, currentPerson) {
    const q = String(queryText || '').toLowerCase();
    const qNorm = normalizeAlias(queryText || '');
    const ids = new Set();
    const names = [];
    if (currentPerson) {
      if (typeof currentPerson === 'string') {
        if (currentPerson.startsWith('ent_')) ids.add(currentPerson);
        else names.push(currentPerson.toLowerCase());
      } else if (typeof currentPerson === 'object') {
        if (currentPerson.entityId) ids.add(String(currentPerson.entityId));
        if (currentPerson.entity_id) ids.add(String(currentPerson.entity_id));
        if (currentPerson.id && String(currentPerson.id).startsWith('ent_')) ids.add(String(currentPerson.id));
        if (currentPerson.id) names.push(String(currentPerson.id).toLowerCase());
        if (currentPerson.name) names.push(String(currentPerson.name).toLowerCase());
        const accountId = currentPerson.accountId ?? currentPerson.account_id ?? currentPerson.personId ?? currentPerson.person_id;
        if (currentPerson.platform && accountId) {
          try {
            const row = db.prepare('SELECT entity_id FROM entity_accounts WHERE platform = ? AND account_id = ?')
              .get(String(currentPerson.platform), String(accountId));
            if (row) ids.add(row.entity_id);
          } catch {}
        }
      }
    }
    if (q) {
      try {
        for (const e of db.prepare('SELECT id, canonical_name FROM entities WHERE merged_into IS NULL').all()) {
          const nm = String(e.canonical_name || '').toLowerCase();
          if (nm && q.includes(nm)) ids.add(e.id);
        }
      } catch {}
      try {
        for (const a of db.prepare('SELECT entity_id, alias_norm, alias FROM entity_aliases').all()) {
          const an = String(a.alias_norm || normalizeAlias(a.alias) || '');
          if (an && qNorm.includes(an)) ids.add(a.entity_id);
        }
      } catch {}
    }
    return { ids, names, q, qNorm };
  }

  function isEntityHit(m, matcher, tokens) {
    try {
      for (const me of db.prepare('SELECT entity_id, name FROM memory_entities WHERE memory_id = ?').all(m.id)) {
        if (matcher.ids.has(me.entity_id)) return true;
        const nm = String(me.name || '').toLowerCase();
        if (nm && (matcher.q.includes(nm) || matcher.names.includes(nm))) return true;
      }
    } catch {}
    for (const name of matcher.names) {
      if (name && (String(m.title || '').toLowerCase().includes(name) || String(m.content || '').toLowerCase().includes(name))) return true;
    }
    for (const t of m.topics || []) {
      const tl = String(t || '').toLowerCase();
      if (tl && (matcher.q.includes(tl) || tokens.includes(tl))) return true;
    }
    return false;
  }

  function buildScopeClauses({ scope, kind, person, from, to, includeArchived, includeHistory }) {
    const where = [];
    const params = [];
    if (scope === 'daily') where.push("m.bank = 'daily'");
    else if (scope === 'permanent') where.push("m.bank = 'permanent'");
    else if (scope === 'owner') where.push("m.bank = 'permanent' AND (m.permanent_reason = 'owner_profile' OR (m.kind = 'fact' AND m.subject_entity = 'ent_owner'))");
    else if (scope === 'promise') where.push("m.kind = 'promise'");
    else if (scope === 'anchor') where.push("m.kind = 'anchor'");

    if (scope === 'lexicon') {
      where.push(includeArchived ? "m.kind = 'lexicon' AND m.status IN ('approved','archived')" : "m.kind = 'lexicon' AND m.status = 'approved'");
    } else {
      const statuses = ["'active'", "'approved'", "'disputed'"];
      if (includeArchived) statuses.push("'dormant'", "'archived'", "'merged'");
      if (includeHistory) statuses.push("'superseded'", "'retracted'");
      where.push(`m.status IN (${statuses.join(',')})`);
    }

    if (kind && scope !== 'lexicon') { where.push('m.kind = ?'); params.push(String(kind)); }
    if (person) {
      where.push('(m.subject_entity = ? OR m.id IN (SELECT memory_id FROM memory_entities WHERE entity_id = ?))');
      params.push(String(person), String(person));
    }
    if (from !== undefined && from !== null && from !== '') { where.push('COALESCE(m.event_at, m.created_at) >= ?'); params.push(Number(from)); }
    if (to !== undefined && to !== null && to !== '') { where.push('COALESCE(m.event_at, m.created_at) <= ?'); params.push(Number(to)); }
    return { where, params };
  }

  async function collectMemoryItems({
    query = '', plan = null, scope = 'all', kind, person, from, to,
    includeArchived = false, includeHistory = false, scene = '', owner = false,
    now = nowMs(), cfg = getCfg(), extraFilter = null, currentPerson = null,
  } = {}) {
    const queryPlan = plan || buildQueryPlan(query);
    const { tokens, matchExpr, clean } = queryPlan;
    const { where, params } = buildScopeClauses({ scope, kind, person, from, to, includeArchived, includeHistory });
    const whereSql = where.length ? where.join(' AND ') : '1=1';
    const rows = new Map();

    if (tokens.length && matchExpr) {
      const w = cfg.scoring.keywordColumns;
      try {
        const sql = `SELECT m.*, bm25(memories_fts, 0.0, ?, ?, ?) AS fts_rank
          FROM memories_fts JOIN memories m ON m.id = memories_fts.id
          WHERE memories_fts MATCH ? AND ${whereSql}
          ORDER BY fts_rank LIMIT 400`;
        for (const r of db.prepare(sql).all(w.title, w.terms, w.content, matchExpr, ...params)) rows.set(r.id, r);
      } catch (e) {
        logger?.debug?.(`记忆 FTS 查询失败，退回关键词兜底：${e.message}`);
      }
    }
    try {
      const baseSql = `SELECT m.* FROM memories m WHERE ${whereSql} ORDER BY m.importance DESC, m.updated_at DESC LIMIT ${rows.size ? 300 : 500}`;
      for (const r of db.prepare(baseSql).all(...params)) if (!rows.has(r.id)) rows.set(r.id, r);
    } catch (e) {
      logger?.warn?.(`记忆候选查询失败：${e.message}`);
    }

    let maxPos = 0;
    for (const r of rows.values()) {
      if (r.fts_rank !== undefined && r.fts_rank !== null) {
        maxPos = Math.max(maxPos, Math.max(0, -Number(r.fts_rank)));
      }
    }

    const matcher = entityMatcher(clean, currentPerson);

    // 可选向量：查询向量 + 库内已有向量（brute-force 余弦）
    let queryVec = null;
    if (cfg.vector.enabled && clean && embedder && typeof embedder.embedQuery === 'function') {
      try {
        const text = cfg.vector.queryInstruction ? `${cfg.vector.queryInstructionPrefix}${clean}` : clean;
        const v = await embedder.embedQuery(text);
        if (v) queryVec = Array.from(v);
      } catch (e) {
        logger?.debug?.(`向量查询失败，退回 FTS：${e.message}`);
      }
    }
    const vectorScores = new Map();
    if (queryVec && queryVec.length) {
      try {
        const embRows = db.prepare('SELECT object_id, vector, dim FROM embeddings WHERE object_type = ? AND model = ?').all('memory', String(cfg.vector.model));
        for (const er of embRows) {
          const vec = blobToFloats(er.vector, er.dim);
          if (!vec || vec.length !== queryVec.length) continue;
          vectorScores.set(er.object_id, Math.max(0, Math.min(1, cosineSimilarity(queryVec, vec))));
        }
      } catch (e) {
        logger?.debug?.(`读取向量失败：${e.message}`);
      }
    }
    // 语义候选：把余弦相似度最高的若干条补进候选池（纯关键词命中不到的也能被召回）。
    if (queryVec && queryVec.length && vectorScores.size) {
      const topK = Math.max(1, Math.min(100, Number(cfg.scoring.candidateLimit) || 40));
      const topVec = [...vectorScores.entries()].sort((a, b) => b[1] - a[1]).slice(0, topK);
      for (const [id, cos] of topVec) {
        if (rows.has(id)) continue;
        if (cos < 0.35) continue; // 太低相似度不硬塞，避免无关记忆被召回
        try {
          const r = db.prepare(`SELECT m.* FROM memories m WHERE m.id = ? AND ${whereSql}`).get(id, ...params);
          if (r) rows.set(id, r);
        } catch {}
      }
    }

    const w = cfg.scoring.weights;
    const items = [];
    for (const row of rows.values()) {
      const m = parseMemoryRow(row);
      if (!m) continue;
      if (extraFilter && !extraFilter(m)) continue;
      if (!visibilityAllows(m, { scene, owner, cfg })) continue;
      const hay = `${m.title} ${m.content} ${(m.topics || []).join(' ')}`.toLowerCase();
      let kwHeur = 0;
      if (tokens.length) {
        let hits = 0;
        for (const t of tokens) if (hay.includes(t)) hits++;
        kwHeur = Math.min(1, hits / tokens.length) * 0.9;
      }
      let kw = kwHeur;
      if (row.fts_rank !== undefined && row.fts_rank !== null) {
        const pos = Math.max(0, -Number(row.fts_rank));
        kw = maxPos > 0 ? Math.max(Math.min(1, pos / maxPos), kwHeur * 0.8) : (kwHeur || 1);
      }
      const cos = vectorScores.has(m.id) ? vectorScores.get(m.id) : null;
      const rel = cos !== null
        ? cfg.scoring.vectorWeight * cos + cfg.scoring.keywordWeight * kw
        : kw;
      const E = isEntityHit(m, matcher, tokens) ? 1 : 0;
      const A = computeActivation(m, now, cfg);
      const U = Math.min(1, Number(m.n_use || 0) / Math.max(1, Number(cfg.lifecycle.nUseSaturation) || 5));
      const score = w.rel * rel + w.imp * clamp(m.importance) + w.act * A + w.use * U + w.ent * E;
      items.push({
        itemType: 'memory',
        id: m.id,
        kind: m.kind,
        bank: m.bank,
        title: m.title,
        summary: truncateText(String(m.content).replace(/\s+/g, ' '), cfg.retrieval.summaryMaxChars),
        score,
        scores: {
          rel, keyword: kw, vector: cos, imp: clamp(m.importance), act: A, use: U, ent: E,
        },
        createdAt: m.created_at,
        updatedAt: m.updated_at,
        eventAt: m.event_at ?? m.created_at,
        status: m.status,
        visibility: m.visibility,
        attribution: m.attribution,
        ownerConfirmed: m.owner_confirmed,
        thirdPartyCap: m.attribution === 'third_party' ? cfg.permanent.thirdPartyConfidenceCap : undefined,
        confidence: m.confidence,
        qualityFlag: m.quality_flag,
        pinned: !!m.pinned,
        permanentReason: m.permanent_reason,
        sensitive: !!m.sensitive,
        sensitiveLevel: m.sensitive_level,
        sources: m.sources,
        sourceNote: sourceNote(m.sources, m.attribution, m.owner_confirmed),
        charLen: String(m.content).length,
        hasMore: String(m.content).length > cfg.retrieval.summaryMaxChars,
        memory: m,
      });
    }
    items.sort((a, b) => (b.score - a.score) || (Number(b.updatedAt || 0) - Number(a.updatedAt || 0)));
    return items;
  }

  function stripMemory(item) {
    const out = { ...item };
    delete out.memory;
    out.score = Math.round(item.score * 10000) / 10000;
    if (item.scores) {
      out.scores = Object.fromEntries(Object.entries(item.scores).map(([k, v]) => [k, typeof v === 'number' ? Math.round(v * 10000) / 10000 : v]));
    }
    return out;
  }

  function docItemFrom(d, chunkText, chunkId, score, cfg, scores = null) {
    return {
      itemType: 'document',
      id: d.doc_id,
      docKind: d.kind,
      title: d.title || '（无标题长文）',
      summary: truncateText(String(d.summary || chunkText || '').replace(/\s+/g, ' '), cfg.deepSearch.summaryMaxChars),
      excerpt: chunkText ? truncateText(String(chunkText).replace(/\s+/g, ' '), cfg.retrieval.summaryMaxChars) : undefined,
      bestChunkId: chunkId || undefined,
      score,
      scores,
      visibility: d.visibility,
      sensitive: !!d.sensitive,
      permanent: !!d.permanent,
      archived: !!d.archived,
      createdAt: d.created_at,
      updatedAt: d.updated_at,
      sceneKey: d.scene_key,
      charLen: chunkText ? String(chunkText).length : undefined,
    };
  }

  async function searchDocumentsInternal({ plan, scope, cfg, now, scene = '', owner = false, includeArchived = false }) {
    if (!cfg.docs.enabled) return [];
    const items = [];
    const kindClause = scope === 'doc' ? "AND d.kind != 'transcript'" : scope === 'transcript' ? "AND d.kind = 'transcript'" : '';
    const archivedClause = includeArchived ? '' : 'AND d.archived = 0';

    if (!plan.tokens.length) {
      try {
        const rows = db.prepare(`SELECT d.* FROM documents d WHERE 1=1 ${kindClause} ${archivedClause} ORDER BY d.created_at DESC LIMIT 50`).all();
        for (const d of rows) {
          if (!docVisible(d, { scene, owner, cfg })) continue;
          items.push(docItemFrom(d, null, null, 0.5, cfg));
        }
      } catch {}
      return items;
    }

    let rows = [];
    try {
      const sql = `SELECT d.*, c.chunk_id, c.text AS chunk_text, c.idx AS chunk_idx, c.char_len AS chunk_char_len,
          bm25(chunks_fts, 0.0, 0.0, 2.0, 1.0) AS fts_rank
        FROM chunks_fts JOIN chunks c ON c.chunk_id = chunks_fts.chunk_id
        JOIN documents d ON d.doc_id = c.doc_id
        WHERE chunks_fts MATCH ? ${kindClause} ${archivedClause}
        ORDER BY fts_rank LIMIT 200`;
      rows = db.prepare(sql).all(plan.matchExpr);
    } catch (e) {
      logger?.debug?.(`长文 FTS 查询失败：${e.message}`);
      return [];
    }

    // 1) FTS 候选：沿用原来的「每篇文档取 FTS 排名最好的一段」来定标尺
    const bestFts = new Map();
    for (const r of rows) {
      if (!docVisible(r, { scene, owner, cfg })) continue;
      const prev = bestFts.get(r.doc_id);
      if (!prev || Number(r.fts_rank) < Number(prev.fts_rank)) bestFts.set(r.doc_id, r);
    }
    let maxPos = 0;
    for (const r of bestFts.values()) maxPos = Math.max(maxPos, Math.max(0, -Number(r.fts_rank)));

    // 2) 查询向量 + 分块向量（brute-force 余弦）
    let queryVec = null;
    if (cfg.vector.enabled && plan.clean && embedder && typeof embedder.embedQuery === 'function') {
      try {
        const text = cfg.vector.queryInstruction ? `${cfg.vector.queryInstructionPrefix}${plan.clean}` : plan.clean;
        const v = await embedder.embedQuery(text);
        if (v) queryVec = Array.from(v);
      } catch (e) {
        logger?.debug?.(`文档向量查询失败，退回 FTS：${e.message}`);
      }
    }
    const chunkVectorScores = new Map();
    if (queryVec && queryVec.length) {
      try {
        const embRows = db.prepare('SELECT object_id, vector, dim FROM embeddings WHERE object_type = ? AND model = ?').all('chunk', String(cfg.vector.model));
        for (const er of embRows) {
          const vec = blobToFloats(er.vector, er.dim);
          if (!vec || vec.length !== queryVec.length) continue;
          chunkVectorScores.set(er.object_id, Math.max(0, Math.min(1, cosineSimilarity(queryVec, vec))));
        }
      } catch (e) {
        logger?.debug?.(`读取分块向量失败：${e.message}`);
      }
    }

    // 3) 候选分块：FTS 命中段 + 余弦 ≥ 0.35 的 Top 向量段（纯语义命中也能被召回）
    const candidates = new Map();
    for (const r of rows) if (docVisible(r, { scene, owner, cfg })) candidates.set(r.chunk_id, r);
    if (queryVec && queryVec.length && chunkVectorScores.size) {
      const topK = Math.max(1, Math.min(100, Number(cfg.scoring.candidateLimit) || 40));
      const topVec = [...chunkVectorScores.entries()]
        .filter(([, cos]) => cos >= 0.35)
        .sort((a, b) => b[1] - a[1])
        .slice(0, topK);
      for (const [cid] of topVec) {
        if (candidates.has(cid)) continue;
        try {
          const r = db.prepare(`SELECT d.*, c.chunk_id, c.text AS chunk_text, c.idx AS chunk_idx, c.char_len AS chunk_char_len, NULL AS fts_rank
            FROM chunks c JOIN documents d ON d.doc_id = c.doc_id
            WHERE c.chunk_id = ? ${kindClause} ${archivedClause}`).get(cid);
          if (r && docVisible(r, { scene, owner, cfg })) candidates.set(cid, r);
        } catch {}
      }
    }

    // 4) 每篇文档取融合分最高的一段
    const best = new Map();
    for (const r of candidates.values()) {
      const hasFts = r.fts_rank !== undefined && r.fts_rank !== null;
      const kw = hasFts ? (maxPos > 0 ? clamp(Math.max(0, -Number(r.fts_rank)) / maxPos) : 1) : 0;
      const cos = chunkVectorScores.has(r.chunk_id) ? chunkVectorScores.get(r.chunk_id) : null;
      const rel = cos !== null && queryVec
        ? cfg.scoring.vectorWeight * cos + cfg.scoring.keywordWeight * kw
        : kw;
      const prev = best.get(r.doc_id);
      if (!prev || rel > prev.rel) best.set(r.doc_id, { row: r, kw, cos, rel });
    }
    for (const { row: r, kw, cos, rel } of best.values()) {
      const days = Math.max(0, (now - Number(r.time_start || r.created_at || now)) / 86400000);
      const fresh = Math.pow(2, -days / 30);
      const hasSummary = r.summary ? 0.8 : 0.4;
      const score = 0.70 * rel + 0.15 * hasSummary + 0.15 * fresh;
      items.push(docItemFrom(r, r.chunk_text, r.chunk_id, score, cfg, {
        keyword: kw, ...(cos !== null ? { vector: cos } : {}), imp: hasSummary, fresh, act: fresh, use: 0, ent: 0,
      }));
    }
    return items;
  }

  function searchSelfActionsInternal({ plan, cfg, now, scene = '', owner = false, limit = 10, filters = {} }) {
    if (!cfg.selfActions.enabled) return [];
    const items = [];
    let rows = [];
    try {
      if (plan.tokens.length && plan.matchExpr) {
        const sql = `SELECT a.*, bm25(self_actions_fts, 0.0, 2.0, 1.0, 0.5, 0.5) AS fts_rank
          FROM self_actions_fts JOIN self_actions a ON a.id = self_actions_fts.id
          WHERE self_actions_fts MATCH ? ORDER BY fts_rank LIMIT 200`;
        rows = db.prepare(sql).all(plan.matchExpr);
      } else {
        rows = db.prepare('SELECT a.*, NULL AS fts_rank FROM self_actions a ORDER BY a.at DESC LIMIT 200').all();
      }
    } catch (e) {
      logger?.debug?.(`self_actions FTS 失败：${e.message}`);
      rows = [];
    }
    let maxPos = 0;
    for (const r of rows) if (r.fts_rank !== null && r.fts_rank !== undefined) maxPos = Math.max(maxPos, Math.max(0, -Number(r.fts_rank)));
    for (const r of rows) {
      if (!selfActionVisible(r, { scene, owner, cfg })) continue;
      if (filters.actionType && r.action_type !== filters.actionType) continue;
      if (filters.outcome && r.outcome !== filters.outcome) continue;
      if (filters.target && r.target_ref !== filters.target && r.target_entity !== filters.target) continue;
      if (filters.since && Number(r.at) < Number(filters.since)) continue;
      let kw = 0;
      if (r.fts_rank !== null && r.fts_rank !== undefined) {
        const pos = Math.max(0, -Number(r.fts_rank));
        kw = maxPos > 0 ? clamp(pos / maxPos) : 1;
      }
      const days = Math.max(0, (now - Number(r.at || now)) / 86400000);
      const fresh = Math.pow(2, -days / 30);
      const score = 0.55 * kw + 0.20 * 0.6 + 0.25 * fresh;
      items.push({
        itemType: 'self_action',
        id: r.id,
        actionType: r.action_type,
        outcome: r.outcome,
        at: r.at,
        platform: r.platform,
        sceneKey: r.scene_key,
        targetName: r.target_name || undefined,
        summary: truncateText(String(r.content || r.intent || '').replace(/\s+/g, ' '), cfg.retrieval.summaryMaxChars),
        score,
        scores: { keyword: kw, fresh },
      });
    }
    items.sort((a, b) => b.score - a.score);
    return items.slice(0, limit);
  }

  async function search(query = '', opts = {}) {
    const cfg = getCfg();
    const now = opts.now ?? nowMs();
    const scope = String(opts.scope || cfg.retrieval.searchDefaultScope || 'all');
    if (!ALL_SCOPES.has(scope)) throw new SearchError('invalid_scope', `未知的检索 scope：${scope}`);
    const plan = buildQueryPlan(query);
    const includeArchived = opts.includeArchived === true || opts.include_archived === true || scope === 'archive';
    const includeHistory = opts.includeHistory === true || opts.include_history === true;
    const owner = opts.owner === true;
    const scene = opts.scene || opts.sceneKey || '';
    const limit = toInt(opts.limit, cfg.deepSearch.limit || cfg.scoring.topK || 6, 1, 30);
    let items = [];

    if (MEMORY_SCOPES.has(scope)) {
      const memItems = await collectMemoryItems({
        plan, scope: scope === 'archive' ? 'all' : scope, kind: opts.kind, person: opts.person,
        from: opts.from, to: opts.to, includeArchived, includeHistory, scene, owner,
        now, cfg, extraFilter: opts.extraFilter || null, currentPerson: opts.currentPerson || null,
      });
      const minScore = opts.minScore !== undefined ? Number(opts.minScore) : Number(cfg.scoring.minScore);
      for (const it of memItems) {
        if (it.score >= minScore || minScore <= 0) items.push(it);
      }
    }
    if (scope === 'all' || DOC_SCOPES.has(scope)) {
      const docItems = await searchDocumentsInternal({ plan, scope, cfg, now, scene, owner, includeArchived });
      const minScore = opts.minScore !== undefined ? Number(opts.minScore) : Number(cfg.deepSearch.minScore);
      for (const it of docItems) if (it.score >= minScore || minScore <= 0) items.push(it);
    }
    if (SELF_SCOPES.has(scope)) {
      items.push(...searchSelfActionsInternal({
        plan, cfg, now, scene, owner, limit: 200,
        filters: { actionType: opts.actionType, outcome: opts.outcome, target: opts.target, since: opts.since },
      }));
    }

    items.sort((a, b) => (b.score - a.score) || Number(b.updatedAt || b.at || 0) - Number(a.updatedAt || a.at || 0));
    items = items.slice(0, limit);
    const outputItems = items.map((it) => (it.itemType === 'memory'
      ? stripMemory(opts.debug === true ? it : { ...it, scores: undefined })
      : it));

    try {
      audit?.('search', {
        scene, actor: opts.actor || 'model', query: plan.clean,
        memoryIds: items.filter((i) => i.itemType === 'memory').map((i) => i.id),
        detail: { scope, count: outputItems.length, minScore: opts.minScore },
      });
    } catch {}

    return { ok: true, query: plan.clean, scope, items: outputItems, count: outputItems.length, limit };
  }

  return {
    computeActivation,
    collectMemoryItems,
    search,
    searchDocumentsInternal,
    searchSelfActionsInternal,
    stripMemory,
    buildQueryPlan,
  };
}
