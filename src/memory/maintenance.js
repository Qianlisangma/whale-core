// 记忆整理器（maintenance）：L0 事件 → Pass1 候选抽取 → 确定性校验 → Pass2 复核 → 事务落库 → 标记 processed。
// 失败降级：LLM 不可用/超时/非法 JSON → 规则兜底（记住 / 第一次 / 别记 / 忘掉），其余事件保持未处理并指数退避。
import path from 'node:path';
import { newId, clamp, toJson, safeJsonParse, tokenize, truncateText } from '../util.js';
import { transaction } from '../db.js';
import { memoryConfig } from './defaults.js';
import { PROMPT_VERSIONS, buildExtractPrompt, buildVerifyPrompt } from './prompts.mjs';
import {
  evaluateOps, parseModelJson, INJECTION_PATTERN, VALID_ATTRIBUTIONS, normalizeEvent,
} from './eval.js';
import { eventActorRole } from './core-utils.js';
import { backupMemoryDatabase } from './backup.js';
import { installAudit } from './audit.js';

const ATTR_RANK = { inferred: 0, third_party: 1, self: 1, owner_self: 2 };

function nowValue(now) {
  if (typeof now === 'function') return Number(now());
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  return Date.now();
}

function modelLabel(model) {
  if (!model) return 'default';
  if (typeof model === 'string') return model;
  const p = String(model.provider || '').trim();
  const m = String(model.model || '').trim();
  return p && m ? `${p}:${m}` : (m || p || 'default');
}

function usageTokens(usage) {
  const u = usage || {};
  return {
    tin: Number(u.inputTokens ?? u.input_tokens ?? u.prompt_tokens ?? u.promptTokens ?? 0) || 0,
    tout: Number(u.outputTokens ?? u.output_tokens ?? u.completion_tokens ?? u.completionTokens ?? 0) || 0,
  };
}

function parseMaybe(row) {
  if (!row) return row;
  return {
    ...row,
    details: safeJsonParse(row.details_json, {}) || {},
    topics: safeJsonParse(row.topics_json, []) || [],
    sources: safeJsonParse(row.sources_json, []) || [],
    evidence: safeJsonParse(row.evidence_json, []) || [],
    metadata: safeJsonParse(row.metadata_json, {}) || {},
  };
}

function memorySceneKeys(m) {
  const keys = new Set();
  const meta = m.metadata || safeJsonParse(m.metadata_json, {}) || {};
  if (meta.sceneKey) keys.add(String(meta.sceneKey));
  const sources = Array.isArray(m.sources) ? m.sources : (safeJsonParse(m.sources_json, []) || []);
  for (const s of sources) if (s && s.sceneKey) keys.add(String(s.sceneKey));
  return keys;
}

function actorIdentifiers(ev) {
  const out = new Set();
  for (const v of [ev.actorEntity, ev.actorId, ev.actorName]) {
    const s = String(v ?? '').trim().toLowerCase();
    if (s) out.add(s);
  }
  if (ev.platform && ev.actorId) out.add(`${ev.platform}:${ev.actorId}`.toLowerCase());
  return out;
}

/**
 * 创建整理器服务（不自动启动调度）。
 * @param {{db:object, config?:object, logger?:object, now?:Function|number, llm?:object, memory:object}} args
 */
export function createMaintenanceService({ db, config = {}, logger = null, now = () => Date.now(), llm = null, memory = null } = {}) {
  if (!db) throw new Error('createMaintenanceService 需要 db');
  if (!memory) throw new Error('createMaintenanceService 需要 memory 服务');
  const getCfg = () => {
    try { if (typeof memory.memoryConfig === 'function') return memory.memoryConfig(); } catch {}
    return memoryConfig(config);
  };
  const nowMs = () => nowValue(now);
  const getLlm = () => llm || memory.llm || null;

  const state = {
    running: false,
    timer: null,
    nextRunAt: null,
    consecutiveFailures: 0,
    nextRetryAt: null,
    sceneFailures: new Map(),
    sceneCooldownUntil: new Map(),
    lastRun: null,
    lastBackup: null,
  };

  // ── LLM 调用（带超时；不抛给上层，由调用方处理）─────────────────────
  async function invokeLlm(args, timeoutMs, label) {
    const client = getLlm();
    if (!client || typeof client.complete !== 'function') {
      const err = new Error('模型服务不可用');
      err.code = 'llm_unavailable';
      throw err;
    }
    let timer = null;
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`${label} 模型调用超时`);
          err.code = 'llm_timeout';
          reject(err);
        }, timeoutMs);
        timer.unref?.();
      });
      const res = await Promise.race([Promise.resolve().then(() => client.complete(args)), timeout]);
      if (!res || typeof res !== 'object') {
        const err = new Error('模型返回为空');
        err.code = 'llm_empty_response';
        throw err;
      }
      return res;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // ── 运行记录 ─────────────────────────────────────────────────────────
  function insertRun(run) {
    try {
      db.prepare(`INSERT INTO maintenance_runs
        (run_id, started_at, batch_events, prompt_version, extract_model, verify_model, status, summary_json)
        VALUES (?,?,?,?,?,?,?,?)`).run(
        run.runId, run.startedAt, run.batchEvents, run.promptVersion, run.extractModel,
        run.verifyModel, run.status, '{}',
      );
    } catch (e) { logger?.warn?.(`维护运行记录写入失败：${e?.message || e}`); }
  }

  function updateRun(runId, patch) {
    const cols = ['finished_at', 'tokens_in', 'tokens_out', 'accepted', 'rejected', 'pending', 'errors', 'duration_ms', 'status', 'summary_json', 'prompt_version', 'extract_model', 'verify_model', 'batch_events'];
    const keys = Object.keys(patch).filter((k) => cols.includes(k));
    if (!keys.length) return;
    try {
      db.prepare(`UPDATE maintenance_runs SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE run_id = ?`)
        .run(...keys.map((k) => patch[k]), runId);
    } catch (e) { logger?.warn?.(`维护运行记录更新失败：${e?.message || e}`); }
  }

  // ── 上下文构造 ───────────────────────────────────────────────────────
  function loadKnownEntities(batch) {
    const map = new Map();
    try {
      for (const r of db.prepare('SELECT id, type, canonical_name FROM entities ORDER BY updated_at DESC LIMIT 30').all()) {
        map.set(r.id, { id: r.id, type: r.type, name: r.canonical_name });
      }
      for (const ev of batch) {
        const id = ev.actor_entity ?? ev.actorEntity ?? null;
        if (id && !map.has(id)) {
          const r = db.prepare('SELECT id, type, canonical_name FROM entities WHERE id = ?').get(String(id));
          if (r) map.set(r.id, { id: r.id, type: r.type, name: r.canonical_name });
        }
      }
    } catch {}
    return [...map.values()];
  }

  /**
   * 当前场景上下文（给抽取/复核模型看）：QQ 私聊时给出对方 QQ、昵称、是否主人私聊。
   * 私聊对象不一定是主人；没有这层信息模型会把「你」默认当成主人。
   */
  function buildSceneContext(batch, sceneKey, cfg) {
    const m = /^qq:private:(.+)$/.exec(String(sceneKey || ''));
    if (!m) return null;
    const partnerId = String(m[1] || '').trim();
    const ownerQq = String(cfg?.entities?.ownerAccounts?.qq || '').trim();
    const isOwnerScene = !!ownerQq && partnerId === ownerQq;
    let partnerName = '';
    try {
      const row = db.prepare("SELECT actor_name FROM events WHERE scene_key = ? AND actor_id = ? AND actor_name <> '' ORDER BY ts DESC LIMIT 1").get(sceneKey, partnerId);
      partnerName = String(row?.actor_name || '').trim();
    } catch {}
    if (!partnerName) {
      const ev = (batch || []).find((e) => String(e.actor_id ?? e.actorId ?? '') === partnerId && String(e.actor_name ?? e.actorName ?? '').trim());
      if (ev) partnerName = String(ev.actor_name ?? ev.actorName).trim();
    }
    if (!partnerName) {
      try {
        const acc = db.prepare('SELECT display_name FROM entity_accounts WHERE platform = ? AND account_id = ? LIMIT 1').get('qq', partnerId);
        partnerName = String(acc?.display_name || '').trim();
      } catch {}
    }
    if (isOwnerScene) partnerName = partnerName || '主人';
    return {
      scene_key: sceneKey, platform: 'qq', scene_kind: 'private',
      partner_id: partnerId, partner_name: partnerName || '（未知昵称）', is_owner_scene: isOwnerScene,
    };
  }

  function loadSimilarMemories(batch, sceneKey) {
    try {
      const text = batch.map((e) => String(e.text || '')).join(' ').slice(0, 2000);
      const terms = [...new Set(tokenize(text, { removeStopwords: true }))].slice(0, 40);
      if (!terms.length) return [];
      const rows = db.prepare("SELECT * FROM memories WHERE status = 'active' ORDER BY updated_at DESC LIMIT 400").all();
      const scored = [];
      for (const raw of rows) {
        const m = parseMaybe(raw);
        if (sceneKey) {
          const keys = memorySceneKeys(m);
          if (keys.size && !keys.has(sceneKey)) continue;
        }
        const hay = `${m.title} ${m.content} ${(m.topics || []).join(' ')}`.toLowerCase();
        let hits = 0;
        for (const t of terms) if (hay.includes(t.toLowerCase())) hits += 1;
        if (hits > 0) scored.push({ m, hits });
      }
      scored.sort((a, b) => b.hits - a.hits || Number(b.m.updated_at || 0) - Number(a.m.updated_at || 0));
      return scored.slice(0, 5).map(({ m }) => ({
        id: m.id, kind: m.kind, title: m.title, content: truncateText(String(m.content || ''), 200),
        confidence: m.confidence, status: m.status,
      }));
    } catch { return []; }
  }

  function findOldMemory(cand, sceneKey) {
    if (cand.memoryId) {
      let m = null;
      try { m = memory.getMemory(cand.memoryId); } catch { m = null; }
      if (!m) return null;
      if (sceneKey) {
        const keys = memorySceneKeys(m);
        if (keys.size && !keys.has(sceneKey)) return null; // 禁止跨场景合并
      }
      return m;
    }
    const query = `${cand.title || ''} ${cand.content || ''} ${(cand.evidence || []).map((e) => e.quote || '').join(' ')}`.trim();
    if (!query) return null;
    const terms = [...new Set(tokenize(query, { removeStopwords: true }))].filter((t) => t && t.length <= 12);
    if (!terms.length) return null;
    let rows = [];
    try {
      if (cand.kind) rows = db.prepare("SELECT * FROM memories WHERE status IN ('active','dormant','pending') AND kind = ? ORDER BY updated_at DESC LIMIT 300").all(cand.kind);
      else rows = db.prepare("SELECT * FROM memories WHERE status IN ('active','dormant','pending') ORDER BY updated_at DESC LIMIT 300").all();
    } catch { return null; }
    const need = terms.length <= 2 ? 1 : Math.max(1, Math.ceil(terms.length * 0.25));
    let best = null; let bestHits = 0;
    for (const raw of rows) {
      const m = parseMaybe(raw);
      if (sceneKey) {
        const keys = memorySceneKeys(m);
        if (keys.size && !keys.has(sceneKey)) continue;
      }
      const hay = `${m.title} ${m.content} ${(m.topics || []).join(' ')}`.toLowerCase();
      let hits = 0;
      for (const t of terms) if (hay.includes(t.toLowerCase())) hits += 1;
      if (hits >= need && (hits > bestHits || (hits === bestHits && best && Number(m.updated_at || 0) > Number(best.updated_at || 0)))) {
        best = m; bestHits = hits;
      }
    }
    return best;
  }

  function sourcesFromCandidate(cand, evMap) {
    const out = [];
    for (const evId of cand.sourceEventIds || []) {
      const ev = evMap.get(String(evId));
      if (!ev) continue;
      const e = (cand.evidence || []).find((x) => x.eventId === String(evId));
      out.push({
        speakerId: String(ev.actor_id ?? ev.actorId ?? ''),
        speakerName: String(ev.actor_name ?? ev.actorName ?? ''),
        platform: String(ev.platform || ''),
        sceneKey: String(ev.scene_key ?? ev.sceneKey ?? ''),
        eventId: String(evId),
        at: Number(ev.ts) || null,
        quote: String(e?.quote ?? '').slice(0, 120),
      });
    }
    return out;
  }

  function insertReview({ type = 'memory', refId = null, reason = '', payload = {}, nowV, expiresAt = null }) {
    try {
      db.prepare(`INSERT INTO review_queue (id, type, ref_id, payload_json, status, reason, created_at, expires_at)
        VALUES (?,?,?,?,?,?,?,?)`).run(newId('rv'), type, refId, toJson(payload, {}), 'pending', String(reason || ''), nowV, expiresAt);
      return true;
    } catch (e) { logger?.debug?.(`审阅项写入失败：${e?.message || e}`); return false; }
  }

  function pendingRequired(cand, ctx) {
    if (cand.forcePending === true) return true;
    if (cand.attribution === 'inferred') return true;
    if (cand.kind === 'lexicon') return true;
    if (ctx.reviewBelow > 0 && Number(cand.confidence) < ctx.reviewBelow) return true;
    return false;
  }

  function buildAddInput(cand, ctx) {
    const details = { ...(cand.details && typeof cand.details === 'object' ? cand.details : {}) };
    if (cand.slotKey) details.slotKey = cand.slotKey;
    const input = {
      kind: cand.kind,
      title: cand.title || truncateText(String(cand.content || ''), 40),
      content: cand.content,
      details,
      topics: cand.topics || [],
      entities: cand.entities || [],
      importance: cand.importance,
      confidence: cand.confidence,
      attribution: cand.attribution || undefined,
      subjectEntity: cand.subjectEntity || undefined,
      speakerEntity: cand.speakerEntity || undefined,
      visibility: cand.visibility || undefined,
      sensitive: cand.sensitive === true,
      sensitiveLevel: cand.sensitiveLevel || 'normal',
      evidence: cand.evidence,
      sources: ctx.sourcesByCandidate?.get(cand) || [],
      sceneKey: cand.sceneKey || ctx.sceneKey || undefined,
      promptVersion: PROMPT_VERSIONS.extract,
      explicitRemember: cand.explicitRemember === true,
    };
    // 复核阶段把误判的 promise 降级后，不再允许通过 owner_profile 等其他自动通道进永久库。
    if (cand.kindDowngradedFrom === 'promise') input.forceDaily = true;
    if (cand.eventAt !== null && cand.eventAt !== undefined) input.eventAt = Number(cand.eventAt);
    if (cand.validFrom !== null && cand.validFrom !== undefined) input.validFrom = cand.validFrom;
    if (cand.validTo !== null && cand.validTo !== undefined) input.validTo = cand.validTo;
    if (cand.kind === 'promise' && details.dueAt !== undefined) input.dueAt = details.dueAt;
    if (cand.kind === 'lexicon') {
      if (details.term !== undefined) input.term = details.term;
      if (details.meaning !== undefined) input.meaning = details.meaning;
      if (details.examples !== undefined) input.examples = details.examples;
      if (details.scope !== undefined) input.scope = details.scope;
    }
    return input;
  }

  function addNewMemory(cand, ctx, opts = {}) {
    const pend = pendingRequired(cand, ctx);
    const input = buildAddInput(cand, ctx);
    if (pend && cand.kind !== 'lexicon') {
      input.status = 'pending';
      input.qualityFlag = 'needs_confirm';
    }
    const m = memory.addMemory(input, {
      now: ctx.nowV, model: ctx.extractModel, reason: opts.reason || 'maintain_add', skipReview: false,
    });
    const isPending = m.status === 'pending' || (m.kind === 'lexicon' && m.status === 'candidate') || m.status === 'candidate';
    if (isPending) {
      let exists = null;
      try {
        exists = db.prepare("SELECT id FROM review_queue WHERE ref_id = ? AND type = 'memory' AND status = 'pending' LIMIT 1").get(m.id);
      } catch {}
      if (!exists) {
        const reason = m.attribution === 'inferred' ? 'inferred'
          : (cand.forcePending ? (cand.forcePendingReason || 'verify_unavailable')
            : (m.kind === 'lexicon' ? 'lexicon_candidate' : 'low_confidence'));
        insertReview({
          refId: m.id, reason,
          payload: { reason, confidence: m.confidence, attribution: m.attribution || null },
          nowV: ctx.nowV,
          expiresAt: m.kind === 'lexicon' ? ctx.nowV + 30 * 86400000 : null,
        });
      }
      return { outcome: 'pending', memoryId: m.id, reason: cand.forcePendingReason || m.quality_flag || 'pending' };
    }
    return { outcome: 'accepted', memoryId: m.id };
  }

  function applyCandidate(cand, ctx) {
    if (cand.op === 'reinforce') {
      const target = findOldMemory(cand, ctx.sceneKey);
      if (!target) {
        if (!cand.evidence || !cand.evidence.length) return { outcome: 'rejected', reason: 'target_not_found' };
        return addNewMemory(cand, ctx, { reason: 'maintain_reinforce_degraded_add' });
      }
      if (cand.selfOnlyEvidence && targetIsOwnerAttributed(target)) return { outcome: 'rejected', reason: 'self_event_cannot_modify_owner_memory' };
      memory.reinforceMemory(target.id, {
        evidence: cand.evidence, source: (ctx.sourcesByCandidate.get(cand) || [])[0],
        now: ctx.nowV, reason: 'maintain_reinforce', model: ctx.extractModel,
      });
      const allSources = ctx.sourcesByCandidate.get(cand) || [];
      if (allSources.length > 1) {
        try {
          const cur = memory.getMemory(target.id);
          const seen = new Set((cur.sources || []).map((s) => `${s.eventId}|${s.quote}`));
          const merged = [...(cur.sources || [])];
          for (const s of allSources.slice(1)) {
            const k = `${s.eventId}|${s.quote}`;
            if (!seen.has(k)) { seen.add(k); merged.push(s); }
          }
          if (merged.length > (cur.sources || []).length) {
            memory.updateMemory(target.id, { sources: merged }, { reason: 'maintain_reinforce_sources', model: ctx.extractModel, now: ctx.nowV });
          }
        } catch {}
      }
      return { outcome: 'accepted', memoryId: target.id, targetId: target.id };
    }

    if (cand.op === 'update') {
      const target = findOldMemory(cand, ctx.sceneKey);
      if (!target) return { outcome: 'rejected', reason: 'target_not_found' };
      if (cand.selfOnlyEvidence && targetIsOwnerAttributed(target)) return { outcome: 'rejected', reason: 'self_event_cannot_modify_owner_memory' };
      const cur = memory.getMemory(target.id) || target;
      const patch = {};
      if (cand.title) patch.title = cand.title;
      if (cand.content) patch.content = cand.content;
      if (cand.details && Object.keys(cand.details).length) patch.details = cand.details;
      if (cand.topics && cand.topics.length) patch.topics = cand.topics;
      if (cand.importance !== undefined) patch.importance = cand.importance;
      if (cand.confidence !== undefined) patch.confidence = cand.confidence;
      if (cand.attribution) patch.attribution = cand.attribution;
      if (cand.subjectEntity) patch.subject_entity = cand.subjectEntity;
      if (cand.speakerEntity) patch.speaker_entity = cand.speakerEntity;
      if (cand.visibility) patch.visibility = cand.visibility;
      const evSeen = new Set((cur.evidence || []).map((e) => `${e.eventId}|${e.quote}`));
      patch.evidence = [...(cur.evidence || [])];
      for (const e of cand.evidence || []) {
        const k = `${e.eventId}|${e.quote}`;
        if (!evSeen.has(k)) { evSeen.add(k); patch.evidence.push(e); }
      }
      const srcSeen = new Set((cur.sources || []).map((s) => `${s.eventId}|${s.quote}`));
      patch.sources = [...(cur.sources || [])];
      for (const s of ctx.sourcesByCandidate.get(cand) || []) {
        const k = `${s.eventId}|${s.quote}`;
        if (!srcSeen.has(k)) { srcSeen.add(k); patch.sources.push(s); }
      }
      const pend = pendingRequired(cand, ctx);
      if (pend) { patch.status = 'pending'; patch.quality_flag = 'needs_confirm'; }
      memory.updateMemory(target.id, patch, {
        reason: 'maintain_update', model: ctx.extractModel, now: ctx.nowV,
        evidenceIds: (cand.evidence || []).map((e) => e.eventId),
      });
      if (pend) {
        let exists = null;
        try { exists = db.prepare("SELECT id FROM review_queue WHERE ref_id = ? AND type = 'memory' AND status = 'pending' LIMIT 1").get(target.id); } catch {}
        if (!exists) {
          const reason = cand.forcePending ? (cand.forcePendingReason || 'verify_unavailable') : (cand.attribution === 'inferred' ? 'inferred' : 'low_confidence');
          insertReview({ refId: target.id, reason, payload: { reason, confidence: cand.confidence }, nowV: ctx.nowV });
        }
        return { outcome: 'pending', memoryId: target.id, targetId: target.id };
      }
      return { outcome: 'accepted', memoryId: target.id, targetId: target.id };
    }

    if (cand.op === 'supersede') {
      const target = findOldMemory(cand, ctx.sceneKey);
      if (cand.selfOnlyEvidence && targetIsOwnerAttributed(target)) return { outcome: 'rejected', reason: 'self_event_cannot_modify_owner_memory' };
      const added = addNewMemory(cand, ctx, { reason: 'maintain_supersede_add' });
      if (added.outcome === 'rejected') return added;
      if (target && added.memoryId) {
        if (added.outcome === 'accepted') {
          try {
            memory.supersedeMemory(target.id, added.memoryId, { at: ctx.nowV, reason: 'maintain_supersede' });
            return { outcome: 'accepted', memoryId: added.memoryId, targetId: target.id };
          } catch (e) {
            return { ...added, reason: `supersede_failed:${e?.code || 'error'}` };
          }
        }
        // 新条待确认时不取代旧条
        return { ...added, targetId: target.id, reason: 'superseded_by_pending' };
      }
      return { ...added, reason: 'target_not_found_degraded_add' };
    }

    if (cand.op === 'retract') {
      const target = findOldMemory(cand, ctx.sceneKey);
      if (!target) return { outcome: 'rejected', reason: 'target_not_found' };
      if (cand.selfOnlyEvidence && targetIsOwnerAttributed(target)) return { outcome: 'rejected', reason: 'self_event_cannot_modify_owner_memory' };
      memory.updateMemory(target.id, { status: 'retracted' }, {
        reason: cand.retractReason ? `maintain_retract:${cand.retractReason}` : 'maintain_retract',
        model: ctx.extractModel, now: ctx.nowV,
        evidenceIds: (cand.evidence || []).map((e) => e.eventId),
      });
      return { outcome: 'accepted', memoryId: target.id, targetId: target.id };
    }

    // add
    return addNewMemory(cand, ctx, { reason: 'maintain_add' });
  }

  // ── 规则兜底（模型不可用时）─────────────────────────────────────────
  function actorIsOwner(ev, cfg) {
    if (eventActorRole(ev) === 'self') return false;
    if (ev.actorEntity === 'ent_owner') return true;
    const accounts = cfg.entities?.ownerAccounts || {};
    const platform = String(ev.platform || '').toLowerCase();
    const actorId = String(ev.actorId || '');
    if (!actorId) return false;
    if ((platform === 'qq' || platform === 'qzone') && accounts.qq && String(accounts.qq) === actorId) return true;
    if (platform === 'qzone' && accounts.qzone && String(accounts.qzone) === actorId) return true;
    if (platform === 'bili' && accounts.bili && String(accounts.bili) === actorId) return true;
    return false;
  }

  function searchMemoriesByKeyword(kw, limit = 10) {
    const like = `%${String(kw).replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    try {
      return db.prepare(`SELECT id, title, content, status FROM memories
        WHERE status IN ('active','pending','dormant','archived') AND (title LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\')
        ORDER BY updated_at DESC LIMIT ?`).all(like, like, limit);
    } catch { return []; }
  }

  function applyRuleFallback(batch, ctx) {
    const applied = [];
    let accepted = 0; let pending = 0; let rejected = 0;
    const handled = [];
    const cfg = ctx.cfg;
    const injectionDetection = cfg.privacy?.injectionDetection !== false;

    for (const rawEv of batch) {
      const ev = {
        id: String(rawEv.id ?? ''),
        text: String(rawEv.text ?? ''),
        sceneKey: String(rawEv.scene_key ?? rawEv.sceneKey ?? ''),
        platform: String(rawEv.platform || String(rawEv.scene_key ?? '').split(':')[0] || ''),
        ts: Number(rawEv.ts ?? 0) || 0,
        actorId: String(rawEv.actor_id ?? rawEv.actorId ?? ''),
        actorName: String(rawEv.actor_name ?? rawEv.actorName ?? ''),
        actorEntity: rawEv.actor_entity ?? rawEv.actorEntity ?? null,
        actorRole: eventActorRole(rawEv),
        injectionSuspicious: !!(rawEv.injection_suspicious ?? rawEv.injectionSuspicious),
      };
      const text = ev.text.trim();
      if (!ev.id || !text) continue;
      if (injectionDetection && (ev.injectionSuspicious || INJECTION_PATTERN.test(text))) continue; // 注入文本绝不落为事实

      // 别记 → 标记 doNotMemorize
      if (/(别记这个|不要记住|别记住|不要记下|别记录|别记了|别记)/.test(text) && !/(忘掉|忘记)/.test(text)) {
        if (!ctx.dryRun) memory.markEventDoNotMemorize(ev.id, true);
        handled.push(ev.id);
        applied.push({ op: 'do_not_memorize', status: 'accepted', eventId: ev.id });
        continue;
      }

      // 忘掉 X → 搜索并归档相关记忆
      const forgetMatch = /(?:请|你)?(?:忘掉|忘记掉|忘记)[：:，,\s]*(.+)/.exec(text);
      if (forgetMatch) {
        const kw = forgetMatch[1].trim().replace(/[。.!！?？]+$/g, '').slice(0, 60);
        if (kw) {
          const hits = searchMemoriesByKeyword(kw, 10);
          let archived = 0;
          for (const m of hits) {
            if (!ctx.dryRun) {
              try { memory.archiveMemory(m.id, { reason: 'rule_forget', at: ctx.nowV }); archived += 1; } catch {}
            } else archived += 1;
          }
          if (!ctx.dryRun) memory.markEventDoNotMemorize(ev.id, true);
          handled.push(ev.id);
          applied.push({ op: 'forget', status: 'accepted', eventId: ev.id, archived });
          accepted += archived;
        }
        continue;
      }

      // 记住 xxx → manual fact
      const rememberMatch = /(?:请|你要|你)?(?:一定要|务必)?(?:记住|记下|记得)[：:，,\s]+(.+)/.exec(text)
        || /(?:请|你要|你)?(?:一定要|务必)?(?:记住|记下)(.{2,})/.exec(text);
      if (rememberMatch) {
        const content = rememberMatch[1].trim().replace(/[。\s]+$/g, '');
        if (content && content.length >= 2) {
          const isOwner = actorIsOwner(ev, cfg);
          const attribution = isOwner ? 'owner_self' : (ev.actorRole === 'self' ? 'self' : 'third_party');
          const evidence = [{ eventId: ev.id, quote: text.slice(0, 120), at: ev.ts || undefined }];
          const sources = [{
            speakerId: ev.actorId, speakerName: ev.actorName, platform: ev.platform, sceneKey: ev.sceneKey,
            eventId: ev.id, at: ev.ts || null, quote: text.slice(0, 120),
          }];
          if (ctx.dryRun) {
            handled.push(ev.id);
            applied.push({ op: 'remember', kind: 'fact', status: 'accepted', eventId: ev.id, dryRun: true });
            accepted += 1;
            continue;
          }
          try {
            const m = memory.addMemory({
              kind: 'fact', title: truncateText(content, 40), content,
              importance: 0.6, confidence: isOwner ? 0.9 : 0.75, attribution,
              subjectEntity: isOwner ? 'ent_owner' : (ev.actorEntity || ev.actorId || undefined),
              speakerEntity: ev.actorEntity || ev.actorId || ev.actorName || undefined,
              evidence, sources, sceneKey: ev.sceneKey || undefined, explicitRemember: true,
              promptVersion: PROMPT_VERSIONS.rules,
            }, { manual: true, skipReview: true, reason: 'rule_explicit_remember', now: ctx.nowV, model: 'rule' });
            handled.push(ev.id);
            const isPending = m.status === 'pending';
            applied.push({ op: 'remember', kind: 'fact', status: isPending ? 'pending' : 'accepted', memoryId: m.id, eventId: ev.id });
            if (isPending) pending += 1; else accepted += 1;
            continue;
          } catch (e) {
            ctx.ruleErrors += 1;
            logger?.warn?.(`规则兜底写入失败：${e?.message || e}`);
          }
        }
      }

      // 第一次… → anchor 候选进 review_queue（不自动 active）
      if (/(第一次|初次|头一次|最早)/.test(text)) {
        const payload = {
          source: 'rule', title: truncateText(text.replace(/\s+/g, ' '), 30), content: text,
          eventId: ev.id, sceneKey: ev.sceneKey, actorId: ev.actorId, actorName: ev.actorName, actorEntity: ev.actorEntity,
          evidence: [{ eventId: ev.id, quote: text.slice(0, 120), at: ev.ts || undefined }],
          at: ev.ts || ctx.nowV,
        };
        if (!ctx.dryRun) insertReview({ type: 'anchor_candidate', refId: null, reason: 'rule_first_time', payload, nowV: ctx.nowV });
        handled.push(ev.id);
        applied.push({ op: 'anchor_candidate', kind: 'anchor', status: 'pending', eventId: ev.id });
        pending += 1;
      }
    }
    return { applied, accepted, pending, rejected, handled };
  }

  // ── 场景选择 / 失败冷却 ──────────────────────────────────────────────
  function pruneExpiredCooldowns(tNow) {
    for (const [k, until] of state.sceneCooldownUntil) {
      if (!(until > tNow)) state.sceneCooldownUntil.delete(k);
    }
  }

  function refreshNextRetryAt() {
    let min = null;
    for (const until of state.sceneCooldownUntil.values()) {
      if (Number.isFinite(until) && (min === null || until < min)) min = until;
    }
    state.nextRetryAt = min;
  }

  function clearSceneFailure(sceneKey) {
    if (!sceneKey) return;
    state.sceneFailures.delete(sceneKey);
    state.sceneCooldownUntil.delete(sceneKey);
    refreshNextRetryAt();
  }

  function markSceneFailure(sceneKey, tNow) {
    const cfg = getCfg();
    const count = (state.sceneFailures.get(sceneKey) || 0) + 1;
    state.sceneFailures.set(sceneKey, count);
    const until = tNow + backoffMs(cfg.maintain || {}, count);
    state.sceneCooldownUntil.set(sceneKey, until);
    state.consecutiveFailures += 1;
    refreshNextRetryAt();
    return until;
  }

  function pendingByScene(pendingAll, maxBatch) {
    const groups = new Map();
    for (const ev of pendingAll) {
      const key = String(ev.scene_key ?? ev.sceneKey ?? '');
      let arr = groups.get(key);
      if (!arr) { arr = []; groups.set(key, arr); }
      if (arr.length < maxBatch) arr.push(ev);
    }
    return groups;
  }

  /**
   * 挑出本轮要处理的场景批次：按各场景最早未处理事件排序，跳过冷却中的场景。
   * 每个场景一轮只处理一批（≤ maxBatch），避免单个高频场景整轮霸占。
   */
  function pickSceneBatches({ pendingAll, sceneKey = '', maxScenes = 1, maxBatch, tNow, ignoreCooldown = false }) {
    const groups = pendingByScene(pendingAll, maxBatch);
    let keys = [...groups.keys()];
    if (sceneKey) keys = keys.filter((k) => k === sceneKey);
    if (!ignoreCooldown) keys = keys.filter((k) => !(state.sceneCooldownUntil.get(k) > tNow));
    keys.sort((a, b) => Number(groups.get(a)?.[0]?.ts || 0) - Number(groups.get(b)?.[0]?.ts || 0));
    const limit = Math.max(1, Math.min(20, Number(maxScenes) || 1));
    return keys.slice(0, limit).map((k) => ({ sceneKey: k, batch: groups.get(k) || [] }));
  }

  // ── 单场景单批整理（runOnce 的内部一步；state.running 由 runOnce 统一管）──
  async function runSceneBatch({ sceneKey, batch: initialBatch, trigger, manual, dryRun, tNow, cfg, maintainCfg, reviewBelow }) {
    let batch = initialBatch;
    const originalBatch = initialBatch;
    const maxOps = Math.max(0, Number(maintainCfg.maxOpsPerBatch) || 20);
    const sceneContext = buildSceneContext(batch, sceneKey, cfg);
    const runId = newId('mr');
    const startedPerf = Date.now();
    const extractModel = modelLabel(maintainCfg.model);
    const verifyEnabled = maintainCfg.verify?.enabled !== false;
    const verifyModel = modelLabel(maintainCfg.verify?.model || maintainCfg.model);
    const timeoutMs = Math.max(1000, Number(maintainCfg.timeoutMs ?? 60000) || 60000);
    let evMap = new Map(batch.map((e) => [String(e.id), e]));
    let similarMemories = [];

    insertRun({ runId, startedAt: tNow, batchEvents: batch.length, promptVersion: PROMPT_VERSIONS.extract, extractModel, verifyModel, status: 'running' });

    const summary = {
      kind: 'maintain', runId, trigger, manual: !!manual, dryRun: !!dryRun, sceneKey,
      batchEvents: batch.length, promptVersions: { extract: PROMPT_VERSIONS.extract, verify: PROMPT_VERSIONS.verify },
      verify: { enabled: verifyEnabled, mode: 'skipped' },
      retries: { pass1: 0, pass2: 0 },
      ops: {}, rejectedReasons: {}, ruleFallback: null, sideEffects: null, backup: null,
    };
    const errorsList = [];
    const rejectedList = [];
    const applied = [];
    let accepted = 0; let pending = 0; let errors = 0;
    let tokensIn = 0; let tokensOut = 0;
    let status = 'failed';
    let ok = false;

    const finish = (extra = {}) => {
      const durationMs = Math.max(0, Date.now() - startedPerf);
      summary.batchEvents = batch.length;
      summary.errors = errors + errorsList.length;
      summary.rejectedReasons = countReasons(rejectedList);
      updateRun(runId, {
        finished_at: tNow, batch_events: batch.length, tokens_in: tokensIn, tokens_out: tokensOut,
        accepted, rejected: rejectedList.length, pending, errors: errors + errorsList.length,
        duration_ms: durationMs, status, summary_json: toJson(summary, {}),
      });
      const result = {
        ok, status, runId, sceneKey, accepted, rejected: rejectedList.length, pending,
        errors: errors + errorsList.length, applied, dryRun: !!dryRun, batchEvents: batch.length,
        ...extra,
      };
      state.lastRun = { runId, status, at: tNow, accepted, rejected: rejectedList.length, pending, errors: result.errors };
      return result;
    };

    try {
      // 运行前可选备份
      if (!dryRun && cfg.backup?.beforeMaintain) {
        const dir = resolveBackupDir(cfg, db, memory);
        if (!dir) summary.backup = { ok: false, error: 'no_backup_dir' };
        else {
          const b = backupMemoryDatabase(db, { dir, keep: cfg.backup.keep ?? 14, now: tNow, label: 'memory' });
          summary.backup = b.ok ? { ok: true, name: path.basename(b.path), sizeBytes: b.sizeBytes } : { ok: false, error: b.error };
          if (b.ok) state.lastBackup = { path: b.path, at: tNow };
          else logger?.warn?.(`整理前备份失败：${b.error}`);
        }
      }

      // ── Pass 1（失败自动重试一次；多事件批次缩到前一半再试）────────────
      let validation = null;
      let pass1Error = null;
      for (let attempt = 1; attempt <= 2; attempt++) {
        const knownEntities = loadKnownEntities(batch);
        similarMemories = loadSimilarMemories(batch, sceneKey);
        const prompt1 = buildExtractPrompt({ events: batch, knownEntities, similarMemories, sceneKey, sceneContext, now: tNow });
        let resp1 = null;
        pass1Error = null;
        try {
          resp1 = await invokeLlm({
            system: prompt1.system, messages: prompt1.messages,
            temperature: Number(maintainCfg.model?.temperature ?? 0.2),
            maxTokens: Number(maintainCfg.model?.maxTokens ?? 2000),
            provider: maintainCfg.model?.provider || '', model: maintainCfg.model?.model || '',
            purpose: prompt1.purpose,
          }, timeoutMs, 'Pass1');
          const u = usageTokens(resp1.usage); tokensIn += u.tin; tokensOut += u.tout;
          if (!String(resp1.text || '').trim()) pass1Error = { code: 'empty_output', message: 'Pass1 模型输出为空' };
        } catch (e) {
          pass1Error = { code: String(e?.code || 'llm_error'), message: String(e?.message || e) };
        }

        validation = null;
        if (!pass1Error) {
          const parsed1 = parseModelJson(resp1.text);
          if (!parsed1.ok) pass1Error = { code: `invalid_json:${parsed1.error}`, message: 'Pass1 输出不是合法 JSON' };
          else {
            validation = evaluateOps({
              events: batch,
              output: parsed1.value,
              options: {
                sceneKey, kinds: maintainCfg.kinds, maxOps,
                reviewBelowConfidence: reviewBelow,
                injectionDetection: cfg.privacy?.injectionDetection !== false,
                slotKeys: collectSlotKeys(db),
                ownerAccounts: cfg.entities?.ownerAccounts || null,
                sceneContext,
              },
            });
            if (!validation.ok) pass1Error = { code: `invalid_json:${validation.parseError || 'parse'}`, message: 'Pass1 输出解析失败' };
          }
        }
        if (!pass1Error) break;

        if (attempt === 1) {
          summary.retries.pass1 += 1;
          logger?.warn?.(`记忆整理 Pass1 失败（${pass1Error.code}），准备重试一次：${pass1Error.message || ''}`);
          if (batch.length > 1) {
            // 缩小到前一半事件再试：降低超时/空输出概率，剩余事件留到下一轮
            batch = batch.slice(0, Math.max(1, Math.ceil(batch.length / 2)));
            evMap = new Map(batch.map((e) => [String(e.id), e]));
            summary.batchEvents = batch.length;
            updateRun(runId, { batch_events: batch.length });
          }
          continue;
        }
        logger?.warn?.(`记忆整理 Pass1 重试后仍失败（${pass1Error.code || 'unknown'}）：${pass1Error.message || ''}`);
      }

      // ── Pass 1 失败（已重试）：本场景冷却 + 规则兜底，不阻塞其它场景 ──────
      if (pass1Error || !validation) {
        errorsList.push(pass1Error?.code || 'pass1_failed');
        const retryUntil = markSceneFailure(sceneKey, tNow);
        // 重试若用了缩小批次仍失败，规则兜底仍按最初整批扫描，避免漏掉后半批的“记住/忘掉/别记”
        batch = originalBatch;
        // 规则兜底
        const ctx = {
          nowV: tNow, cfg, sceneKey, dryRun, reviewBelow, extractModel,
          sourcesByCandidate: new Map(), ruleErrors: 0,
        };
        try {
          transaction(db, () => {
            const rule = applyRuleFallback(batch, ctx);
            for (const a of rule.applied) applied.push(a);
            accepted += rule.accepted; pending += rule.pending;
            if (rule.handled.length && !dryRun) memory.markEventsProcessed(rule.handled, { runId });
            summary.ruleFallback = { applied: rule.applied.length, accepted: rule.accepted, pending: rule.pending, handledEvents: rule.handled.length, ruleErrors: ctx.ruleErrors };
          });
        } catch (e) {
          errorsList.push(`rule_fallback_failed:${e?.code || 'error'}`);
          logger?.warn?.(`规则兜底失败：${e?.message || e}`);
        }
        status = 'failed';
        ok = false;
        return finish({ error: pass1Error?.code || 'pass1_failed', nextRetryAt: retryUntil });
      }

      // 成功进入模型流程：清掉本场景的失败冷却（应用阶段若整体失败再重新计）
      clearSceneFailure(sceneKey);
      state.consecutiveFailures = 0;

      // ── Pass 2 复核 ─────────────────────────────────────────────────
      const candidates = validation.candidates;
      let verifyFallback = false;
      for (const r of validation.rejected) rejectedList.push(r);
      if (verifyEnabled && candidates.length > 0) {
        const oldForVerify = [...similarMemories];
        const oldIds = new Set(oldForVerify.map((m) => m.id));
        for (const c of candidates) {
          if (c.memoryId && !oldIds.has(c.memoryId)) {
            try {
              const m = memory.getMemory(c.memoryId);
              if (m) { oldIds.add(m.id); oldForVerify.push({ id: m.id, kind: m.kind, title: m.title, content: m.content, confidence: m.confidence, status: m.status }); }
            } catch {}
          }
        }
        let decisions = null;
        let verifyError = null;
        for (let attempt = 1; attempt <= 2; attempt++) {
          const prompt2 = buildVerifyPrompt({ candidates, events: batch, oldMemories: oldForVerify, sceneContext, now: tNow });
          let resp2 = null;
          verifyError = null;
          try {
            resp2 = await invokeLlm({
              system: prompt2.system, messages: prompt2.messages, temperature: 0,
              maxTokens: Math.max(800, candidates.length * 160),
              provider: maintainCfg.verify?.model?.provider || maintainCfg.model?.provider || '',
              model: maintainCfg.verify?.model?.model || maintainCfg.model?.model || '',
              purpose: prompt2.purpose,
            }, timeoutMs, 'Pass2');
            const u = usageTokens(resp2.usage); tokensIn += u.tin; tokensOut += u.tout;
          } catch (e) {
            verifyError = { code: String(e?.code || 'llm_error'), message: String(e?.message || e) };
          }
          decisions = null;
          if (!verifyError) {
            const parsed2 = parseModelJson(resp2.text);
            if (!parsed2.ok) verifyError = { code: `invalid_json:${parsed2.error}`, message: 'Pass2 输出不是合法 JSON' };
            else {
              const pv = parsed2.value;
              decisions = Array.isArray(pv) ? pv
                : (Array.isArray(pv.decisions) ? pv.decisions
                  : (Array.isArray(pv.results) ? pv.results : (Array.isArray(pv.verdicts) ? pv.verdicts : null)));
              if (!decisions) verifyError = { code: 'invalid_verify_shape', message: 'Pass2 输出缺少 decisions 数组' };
            }
          }
          if (!verifyError) break;
          if (attempt === 1) {
            summary.retries.pass2 += 1;
            logger?.warn?.(`记忆整理 Pass2 复核失败（${verifyError.code}），准备重试一次：${verifyError.message || ''}`);
            continue;
          }
        }
        if (verifyError) {
          verifyFallback = true;
          // 复核只是第二道保险：重试后仍失败时，不把 0.6~0.85 的正常候选都压进待审，
          // 只保留与正常置信度门槛一致的保底（低于 reviewBelow 才 pending）。
          const fallbackThreshold = reviewBelow > 0 ? reviewBelow : 0.6;
          summary.verify = { enabled: true, mode: 'fallback', error: verifyError.code, threshold: fallbackThreshold };
          logger?.warn?.(`记忆整理 Pass2 复核重试后仍失败，降级为阈值模式（${verifyError.code}，阈值 ${fallbackThreshold}）`);
          applyVerifyFallback(candidates, fallbackThreshold);
        } else {
          applyVerifyDecisions(candidates, decisions, reviewBelow);
          summary.verify = { enabled: true, mode: 'llm', decisions: decisions.length };
        }
      } else {
        summary.verify = { enabled: verifyEnabled, mode: verifyEnabled ? 'skipped' : 'disabled', decisions: 0 };
      }
      // 复核之后再做一次确定性归属守卫（Pass2 也可能把 self 事件改回 owner_self）。
      enforceSelfAttributionGuard(candidates, batch, { ownerAccounts: cfg.entities?.ownerAccounts || null, sceneContext });

      // 统计每个候选最终归类前先累计校验拒绝
      for (const c of candidates) {
        if (c.status === 'rejected') {
          rejectedList.push({ index: c.origIndex ?? c.index, op: c.op, kind: c.kind, reason: c.rejectReason || 'pass2_reject' });
        }
      }

      // ── 落库（事务）或干跑预览 ────────────────────────────────────────
      const sourcesByCandidate = new Map();
      for (const c of candidates) sourcesByCandidate.set(c, sourcesFromCandidate(c, evMap));
      const ctx = {
        nowV: tNow, cfg, sceneKey, dryRun, reviewBelow, extractModel,
        sourcesByCandidate, ruleErrors: 0, verifyFallback,
      };

      if (dryRun) {
        for (const c of candidates) {
          if (c.status === 'rejected') continue;
          const pend = pendingRequired(c, ctx);
          const willBe = pend ? 'pending' : 'accepted';
          applied.push({
            op: c.op, kind: c.kind, title: c.title, confidence: c.confidence, attribution: c.attribution,
            memoryId: c.memoryId || null, status: willBe, preview: true,
          });
          if (pend) pending += 1; else accepted += 1;
        }
        status = 'dry_run';
        ok = true;
        summary.dryRun = true;
        return finish({ preview: true });
      }

      let committed = false;
      try {
        transaction(db, () => {
          for (const c of candidates) {
            if (c.status === 'rejected') continue;
            let res;
            try { res = applyCandidate(c, ctx); }
            catch (e) {
              errorsList.push(`apply:${e?.code || 'failed'}`);
              logger?.warn?.(`记忆整理应用候选失败（${c.op}/${c.kind}）：${e?.message || e}`);
              res = { outcome: 'rejected', reason: e?.code || 'apply_failed' };
            }
            if (res.outcome === 'rejected') {
              rejectedList.push({ index: c.origIndex ?? c.index, op: c.op, kind: c.kind, reason: res.reason || 'rejected' });
              applied.push({ op: c.op, kind: c.kind, title: c.title, status: 'rejected', reason: res.reason || 'rejected' });
              continue;
            }
            summary.ops[c.op] = (summary.ops[c.op] || 0) + 1;
            applied.push({
              op: c.op, kind: c.kind, title: c.title, confidence: c.confidence, attribution: c.attribution,
              memoryId: res.memoryId || null, targetId: res.targetId || null, status: res.outcome,
              reason: res.reason || undefined,
            });
            if (res.outcome === 'pending') pending += 1; else accepted += 1;
          }
          memory.markEventsProcessed(batch.map((e) => e.id), { runId });
        });
        committed = true;
      } catch (e) {
        errorsList.push(`apply_transaction_failed:${e?.code || 'error'}`);
        logger?.warn?.(`记忆整理事务失败已回滚：${e?.message || e}`);
        // 事务已回滚：撤销本次统计
        accepted = 0; pending = 0; applied.length = 0; summary.ops = {};
        const retryUntil = markSceneFailure(sceneKey, tNow);
        status = 'failed'; ok = false;
        return finish({ error: `apply_transaction_failed:${e?.code || 'error'}`, nextRetryAt: retryUntil });
      }

      if (committed) {
        // 其它模块钩子（事务提交后调用；失败不影响已落库记忆）
        const side = { growthEvidence: { count: validation.growthEvidence.length }, relationshipSignals: { count: validation.relationshipSignals.length }, profileOps: { count: validation.profileOps.length } };
        const persona = memory.persona || null;
        if (validation.growthEvidence.length) {
          if (typeof persona?.recordGrowthEvidence === 'function') {
            try { side.growthEvidence.called = true; side.growthEvidence.result = summarizeHook(await persona.recordGrowthEvidence(validation.growthEvidence)); }
            catch (e) { errorsList.push('hook:growthEvidence'); side.growthEvidence.error = truncateText(String(e?.message || e), 160); }
          } else side.growthEvidence.called = false;
        }
        if (validation.relationshipSignals.length) {
          if (typeof persona?.recordRelationshipSignals === 'function') {
            try { side.relationshipSignals.called = true; side.relationshipSignals.result = summarizeHook(await persona.recordRelationshipSignals(validation.relationshipSignals)); }
            catch (e) { errorsList.push('hook:relationshipSignals'); side.relationshipSignals.error = truncateText(String(e?.message || e), 160); }
          } else side.relationshipSignals.called = false;
        }
        if (validation.profileOps.length) {
          const slots = memory.ownerSlots || memory.slots || null;
          if (typeof slots?.applyProfileOps === 'function') {
            try { side.profileOps.called = true; side.profileOps.result = summarizeHook(await slots.applyProfileOps(validation.profileOps, { now: tNow })); }
            catch (e) { errorsList.push('hook:profileOps'); side.profileOps.error = truncateText(String(e?.message || e), 160); }
          } else side.profileOps.called = false;
        }
        summary.sideEffects = side;
        status = 'ok'; ok = true;
      }
      return finish();
    } catch (e) {
      // 兜底：任何未预期异常都不向外抛
      errorsList.push(`unexpected:${e?.code || 'error'}`);
      logger?.warn?.(`记忆整理未预期异常：${e?.message || e}`);
      const retryUntil = markSceneFailure(sceneKey, tNow);
      status = 'failed'; ok = false;
      return finish({ error: String(e?.message || e), nextRetryAt: retryUntil });
    }
  }

  // ── 主流程：runOnce（一轮可处理多个场景，每场景一批；失败按场景冷却）──
  async function runOnce({ now: nowArg, manual = false, trigger = 'auto', dryRun = false, sceneKey: onlyScene = '', maxScenes } = {}) {
    const tNow = nowArg !== undefined ? nowValue(nowArg) : nowMs();
    const cfg = getCfg();
    const maintainCfg = cfg.maintain || {};
    const baseReturn = { ok: true, status: 'skipped', runId: null, accepted: 0, rejected: 0, pending: 0, errors: 0, applied: [], dryRun: !!dryRun, results: [] };

    if (state.running) return { ...baseReturn, ok: false, status: 'busy', reason: 'already_running' };
    if (!manual && maintainCfg.enabled === false) return { ...baseReturn, reason: 'disabled' };
    pruneExpiredCooldowns(tNow);

    const maxBatch = Math.min(500, Math.max(1, Number(maintainCfg.maxBatch) || 100));
    const reviewBelow = Number(maintainCfg.reviewBelowConfidence ?? 0.6) || 0;

    let pendingAll = [];
    try { pendingAll = memory.listPendingEvents(1000) || []; } catch (e) {
      return { ...baseReturn, ok: false, status: 'failed', errors: 1, error: String(e?.message || e) };
    }
    if (!pendingAll.length) {
      state.nextRetryAt = null;
      return { ...baseReturn, reason: 'no_events' };
    }

    const sceneLimit = Math.max(1, Math.min(20, Number(maxScenes ?? maintainCfg.scenesPerRun ?? 3) || 3));
    const effectiveLimit = dryRun ? 1 : sceneLimit;
    const targets = pickSceneBatches({
      pendingAll, sceneKey: String(onlyScene || ''), maxScenes: effectiveLimit, maxBatch, tNow,
      ignoreCooldown: manual,
    });
    if (!targets.length) {
      // 所有有待处理事件的场景都在失败冷却中
      refreshNextRetryAt();
      return { ...baseReturn, reason: 'backoff', nextRetryAt: state.nextRetryAt };
    }

    state.running = true;
    const results = [];
    try {
      for (const { sceneKey, batch } of targets) {
        try {
          const res = await runSceneBatch({ sceneKey, batch, trigger, manual, dryRun, tNow, cfg, maintainCfg, reviewBelow });
          results.push(res);
        } catch (e) {
          logger?.warn?.(`记忆整理场景批次异常：${e?.message || e}`);
          const retryUntil = markSceneFailure(sceneKey, tNow);
          results.push({ ...baseReturn, ok: false, status: 'failed', errors: 1, error: String(e?.message || e), sceneKey, nextRetryAt: retryUntil, results: [] });
        }
      }
    } finally {
      state.running = false;
    }

    if (results.length === 1) return { ...results[0], results };
    const okCount = results.filter((r) => r.ok).length;
    return {
      ok: okCount === results.length,
      status: okCount === results.length ? 'ok' : (okCount > 0 ? 'partial' : (results[0]?.status || 'failed')),
      runId: results[0]?.runId || null,
      accepted: results.reduce((n, r) => n + (Number(r.accepted) || 0), 0),
      rejected: results.reduce((n, r) => n + (Number(r.rejected) || 0), 0),
      pending: results.reduce((n, r) => n + (Number(r.pending) || 0), 0),
      errors: results.reduce((n, r) => n + (Number(r.errors) || 0), 0),
      applied: results.flatMap((r) => (Array.isArray(r.applied) ? r.applied : [])),
      dryRun: !!dryRun,
      batchEvents: results.reduce((n, r) => n + (Number(r.batchEvents) || 0), 0),
      sceneKey: results[0]?.sceneKey || null,
      scenes: results.map((r) => r.sceneKey),
      results,
    };
  }

  // ── 状态 / 调度 ─────────────────────────────────────────────────────
  function getStatus() {
    const cfg = getCfg();
    const tNow = nowMs();
    let recentRuns = [];
    try {
      recentRuns = db.prepare(`SELECT run_id, started_at, finished_at, batch_events, prompt_version, extract_model, verify_model,
        tokens_in, tokens_out, accepted, rejected, pending, errors, duration_ms, status, summary_json
        FROM maintenance_runs ORDER BY started_at DESC, rowid DESC LIMIT 10`).all()
        .map((r) => ({ ...r, summary: safeJsonParse(r.summary_json, {}) }));
    } catch {}
    let st = null;
    try { st = memory.stats ? memory.stats() : null; } catch {}
    let pendingEvents = Number(st?.pendingEvents || 0);
    if (!st) {
      try { pendingEvents = Number(db.prepare('SELECT COUNT(*) AS c FROM events WHERE processed_at IS NULL AND do_not_memorize = 0').get().c || 0); } catch {}
    }
    const intervalMinutes = Math.max(0.05, Number(cfg.maintain?.intervalMinutes ?? 1) || 1);
    return {
      enabled: cfg.maintain?.enabled !== false,
      running: state.running,
      promptVersion: PROMPT_VERSIONS.extract,
      verifyPromptVersion: PROMPT_VERSIONS.verify,
      intervalMinutes,
      scenesPerRun: Math.max(1, Number(cfg.maintain?.scenesPerRun ?? 3) || 3),
      pendingEvents,
      nextRunAt: state.nextRunAt,
      nextRetryAt: state.nextRetryAt,
      consecutiveFailures: state.consecutiveFailures,
      sceneCooldowns: Object.fromEntries(state.sceneCooldownUntil),
      lastRun: recentRuns[0] ? summarizeRunRow(recentRuns[0]) : null,
      recentRuns: recentRuns.map(summarizeRunRow),
      scheduler: { started: !!state.timer, intervalMinutes, nextRunAt: state.nextRunAt },
      backup: {
        beforeMaintain: !!cfg.backup?.beforeMaintain, keep: Number(cfg.backup?.keep ?? 14),
        dir: resolveBackupDir(cfg, db, memory),
      },
      lastBackup: state.lastBackup,
      stats: st,
    };
  }

  function startScheduler() {
    if (state.timer) return { started: true, already: true, nextRunAt: state.nextRunAt };
    const cfg = getCfg();
    const intervalMs = Math.max(1000, Number(cfg.maintain?.intervalMinutes ?? 1) * 60000 || 60000);
    state.nextRunAt = nowMs() + intervalMs;
    state.timer = setInterval(() => {
      state.nextRunAt = nowMs() + intervalMs;
      runOnce({ trigger: 'schedule' }).catch((e) => logger?.warn?.(`记忆整理定时执行异常：${e?.message || e}`));
    }, intervalMs);
    state.timer.unref?.();
    return { started: true, intervalMs, nextRunAt: state.nextRunAt };
  }

  function stop() {
    if (state.timer) clearInterval(state.timer);
    state.timer = null;
    state.nextRunAt = null;
    return { stopped: true };
  }

  async function maybeTriggerByEventCount() {
    const cfg = getCfg();
    if (cfg.maintain?.enabled === false) return { ok: true, status: 'skipped', reason: 'disabled' };
    let pendingCount = 0;
    try { pendingCount = Number(memory.stats?.().pendingEvents || 0); } catch {}
    const threshold = Math.max(1, Number(cfg.maintain?.minEvents) || 20);
    if (pendingCount >= threshold) return runOnce({ trigger: 'threshold' });
    return { ok: true, status: 'skipped', reason: 'below_threshold', pendingEvents: pendingCount, threshold };
  }

  return {
    runOnce, getStatus, startScheduler, stop, maybeTriggerByEventCount,
    promptVersions: PROMPT_VERSIONS,
    // 供测试/其它模块复用
    _internals: { findOldMemory, applyRuleFallback, loadSimilarMemories, loadKnownEntities },
  };
}

// ── 纯函数辅助 ─────────────────────────────────────────────────────────────

function summarizeRunRow(r) {
  return {
    ...r,
    summary: r.summary ?? safeJsonParse(r.summary_json, {}),
  };
}

function summarizeHook(r) {
  if (!r || typeof r !== 'object') return r ?? null;
  const out = {};
  for (const k of ['ok', 'added', 'accepted', 'skipped', 'applied', 'addedSignals', 'addedCloseness', 'addedWarmth', 'addedTraits']) {
    if (r[k] !== undefined) out[k] = r[k];
  }
  return out;
}

function countReasons(rejectedList) {
  const out = {};
  for (const r of rejectedList) out[r.reason] = (out[r.reason] || 0) + 1;
  return out;
}

function backoffMs(maintainCfg, failures) {
  const arr = Array.isArray(maintainCfg.retryBackoffMs) && maintainCfg.retryBackoffMs.length
    ? maintainCfg.retryBackoffMs : [30000, 300000, 1800000];
  const idx = Math.min(Math.max(0, Number(failures) - 1), arr.length - 1);
  const v = Number(arr[idx]);
  return Number.isFinite(v) && v > 0 ? v : 30000;
}

function collectSlotKeys(db) {
  const extra = new Set();
  try {
    for (const r of db.prepare('SELECT DISTINCT slot_key FROM owner_profile_slots').all()) {
      if (r?.slot_key) extra.add(String(r.slot_key));
    }
  } catch {}
  return extra;
}

function resolveBackupDir(cfg, db, memory) {
  const configured = String(cfg.backup?.dir || '').trim();
  if (configured) return configured;
  let dbPath = null;
  try {
    const loc = typeof db?.location === 'function' ? db.location() : null;
    if (loc && loc !== ':memory:') dbPath = loc;
  } catch {}
  if (!dbPath) {
    dbPath = memory?.paths?.roleMemoryDb || memory?.paths?.memoryDb || null;
  }
  if (!dbPath) return '';
  return path.join(path.dirname(dbPath), 'backups');
}

// ── Pass 2 决策应用 ────────────────────────────────────────────────────────
function conservativeAttribution(a, b) {
  const ra = ATTR_RANK[a] ?? 1; const rb = ATTR_RANK[b] ?? 1;
  return ra <= rb ? a : b;
}

function targetIsOwnerAttributed(target) {
  if (!target) return false;
  if (target.attribution === 'owner_self' || target.owner_confirmed === true || target.ownerConfirmed === true) return true;
  return target.kind === 'fact' && (target.subject_entity === 'ent_owner' || target.subjectEntity === 'ent_owner');
}

/**
 * 归属守卫（确定性、不可被提示词绕过）：
 * 1) 证据事件全部为 actor_role=self 时，候选只能是鲸小汐自己的记录（attribution='self'，
 *    主体/说话人 ent_self），不能带主人档案槽位；
 * 2) 证据不全是主人本人（actor_role=owner / ent_owner / 旧事件按 ownerAccounts 账号匹配）时，
 *    把误标成 owner_self 的候选降级为 third_party 并强制待确认（主体不能仍写成主人）。
 * Pass1 校验之后与 Pass2 复核之后各跑一次。
 */
export function enforceSelfAttributionGuard(candidates = [], events = [], options = {}) {
  const ownerAccounts = options && typeof options === 'object' && options.ownerAccounts && typeof options.ownerAccounts === 'object'
    ? options.ownerAccounts : null;
  const evMap = new Map();
  for (const ev of Array.isArray(events) ? events : []) {
    const id = String(ev?.id ?? ev?.eventId ?? '');
    if (id) evMap.set(id, ev);
  }
  const isOwnerEvent = (ev) => {
    const role = eventActorRole(ev);
    if (role === 'self') return false;
    if (role === 'owner') return true;
    if (role === 'other') return false;
    const ent = ev.actorEntity ?? ev.actor_entity;
    if (ent === 'ent_owner' || ent === '主人') return true;
    if (ownerAccounts) {
      const plat = String(ev.platform || '').toLowerCase();
      const expected = ownerAccounts[plat] || (plat === 'qzone' ? ownerAccounts.qq : '') || (plat === 'qq' ? ownerAccounts.qzone : '');
      const actorId = String(ev.actorId ?? ev.actor_id ?? '');
      if (expected && actorId === String(expected)) return true;
    }
    return false;
  };
  for (const c of candidates) {
    if (!c || c.status === 'rejected') continue;
    const evs = (c.sourceEventIds || []).map((id) => evMap.get(String(id))).filter(Boolean);
    if (!evs.length) continue;
    const roles = evs.map((e) => eventActorRole(e));
    const first = evs[0];
    // 非主人私聊：原文没写「主人」而候选写成「主人的…」→ 把聊天对象「你」误当主人，按 partner_name 还原。
    const sc = options && typeof options === 'object' ? options.sceneContext : null;
    if (sc && sc.is_owner_scene === false && sc.partner_name && String(sc.partner_name) !== '主人') {
      const quotes = (c.evidence || []).map((e) => String(e?.quote || '')).join('\n');
      if (!quotes.includes('主人')) {
        const pname = String(sc.partner_name);
        if (typeof c.title === 'string' && c.title.includes('主人')) c.title = c.title.replace(/主人/g, pname);
        if (typeof c.content === 'string' && c.content.includes('主人')) c.content = c.content.replace(/主人/g, pname);
      }
    }
    if (roles.every((r) => r === 'self')) {
      c.selfOnlyEvidence = true;
      c.attribution = 'self';
      const selfish = new Set([
        '', '我', 'ent_owner', '主人', 'ent_self', '鲸小汐', '鲸鱼',
        String(first.actorId ?? first.actor_id ?? ''),
        String(first.actorName ?? first.actor_name ?? ''),
        String(first.actorEntity ?? first.actor_entity ?? ''),
      ]);
      if (selfish.has(String(c.subjectEntity ?? ''))) c.subjectEntity = 'ent_self';
      if (selfish.has(String(c.speakerEntity ?? ''))) c.speakerEntity = 'ent_self';
      if (c.slotKey) {
        c.slotKey = null;
        if (c.details && typeof c.details === 'object') delete c.details.slotKey;
      }
      continue;
    }
    // 不是主人发的却标成「主人亲口说」：降级 third_party + 强制待确认，主体不能仍落在主人身上。
    if (!evs.every(isOwnerEvent) && c.attribution === 'owner_self') {
      c.attribution = 'third_party';
      c.forcePending = true;
      c.forcePendingReason = 'attribution_guard';
      c.ownerDowngraded = true;
      const subj = String(c.subjectEntity ?? '');
      if (!subj || subj === 'ent_owner' || subj === '主人' || subj === '我') {
        c.subjectEntity = String(first.actorEntity ?? first.actor_entity ?? first.actorId ?? first.actor_id ?? first.actorName ?? first.actor_name ?? '').trim() || null;
      }
      const actorLabel = String(first.actorName ?? first.actor_name ?? '').trim();
      if (actorLabel && !['主人', '我', '鲸小汐', '-'].includes(actorLabel)) {
        if (typeof c.title === 'string') c.title = c.title.replace(/主人/g, actorLabel);
        if (typeof c.content === 'string') c.content = c.content.replace(/主人/g, actorLabel);
      }
    }
  }
  return candidates;
}

export function applyVerifyDecisions(candidates, decisions, reviewBelow = 0.6) {
  const byIndex = new Map();
  const byCid = new Map();
  for (const d of Array.isArray(decisions) ? decisions : []) {
    if (!d || typeof d !== 'object') continue;
    const idxRaw = d.index ?? d.candidateIndex ?? d.candidate_index ?? d.i;
    const idx = idxRaw === undefined || idxRaw === null ? NaN : Number(idxRaw);
    if (Number.isInteger(idx)) byIndex.set(idx, d);
    const cid = d.candidateId ?? d.candidate_id ?? d.id;
    if (cid !== undefined && cid !== null) byCid.set(String(cid), d);
  }
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    const d = byIndex.get(i) ?? byCid.get(c.candidateId) ?? null;
    if (!d) {
      c.forcePending = true;
      c.forcePendingReason = 'verify_missing';
      continue;
    }
    const verdictRaw = d.verdict ?? d.decision ?? d.action;
    const verdict = verdictRaw === undefined || verdictRaw === null ? '' : String(verdictRaw).trim().toLowerCase();
    if (verdict === 'reject') { c.status = 'rejected'; c.rejectReason = 'pass2_reject'; c.verified = 'reject'; continue; }
    if (verdict === 'merge') {
      c.op = 'reinforce';
      if (d.memoryId ?? d.memory_id) c.memoryId = String(d.memoryId ?? d.memory_id);
    } else if (verdict === 'supersede') {
      c.op = 'supersede';
      if (d.memoryId ?? d.memory_id) c.memoryId = String(d.memoryId ?? d.memory_id);
    } else if (verdict === 'accept') {
      if (!c.memoryId && (d.memoryId ?? d.memory_id)) c.memoryId = String(d.memoryId ?? d.memory_id);
    } else if (verdict) {
      // 未知 verdict：按冲突处理 → 强制待确认
      c.verifyConflict = true;
    } else {
      // 有决策对象但没有有效 verdict，不能视为复核通过
      c.forcePending = true;
      c.forcePendingReason = 'verify_missing_verdict';
    }
    if (verdict) c.verified = verdict;

    // attribution 修正
    const attrIn = d.attribution;
    if (attrIn !== undefined && attrIn !== null && attrIn !== '' && VALID_ATTRIBUTIONS.has(String(attrIn))) {
      const next = String(attrIn);
      if (c.attribution && c.attribution !== next) {
        c.verifyConflict = true;
        c.attribution = conservativeAttribution(c.attribution, next);
      } else {
        c.attribution = next;
      }
    }
    // subject 修正
    const subj = d.subject_entity ?? d.subjectEntity;
    if (subj !== undefined && subj !== null && String(subj).trim() !== '') {
      const s = String(subj).trim();
      if (c.subjectEntity && c.subjectEntity !== s) c.verifyConflict = true;
      c.subjectEntity = s;
    }
    // 置信度：与 Pass1 冲突取低
    const dcRaw = d.confidence;
    if (dcRaw !== undefined && dcRaw !== null && dcRaw !== '') {
      const dc = Number(dcRaw);
      if (Number.isFinite(dc)) {
        const v = clamp(dc);
        if (c.confidence !== undefined && Number.isFinite(Number(c.confidence))) c.confidence = Math.min(Number(c.confidence), v);
        else c.confidence = v;
      }
    }
    // importance 可修正
    const diRaw = d.importance;
    if (diRaw !== undefined && diRaw !== null && diRaw !== '') {
      const di = Number(diRaw);
      if (Number.isFinite(di)) c.importance = clamp(di);
    }
    // Pass2 对“假约定”的降级：只允许 promise → fact/episode，不接受升级为约定或改成其它类型。
    const kindRaw = d.kind ?? d.corrected_kind ?? d.kind_suggestion;
    if (kindRaw !== undefined && kindRaw !== null && String(kindRaw).trim() !== '' && c.kind === 'promise') {
      const nextKind = String(kindRaw).trim().toLowerCase();
      if (nextKind === 'fact' || nextKind === 'episode') {
        c.kind = nextKind;
        c.kindDowngradedFrom = 'promise';
        if (c.details && typeof c.details === 'object') {
          delete c.details.status;
          delete c.details.dueAt;
          delete c.details.due_at;
        }
      }
    }
    if (d.reason !== undefined && d.reason !== null) c.verifyReason = truncateText(String(d.reason), 120);
    if (c.verifyConflict) {
      c.forcePending = true;
      c.forcePendingReason = 'verify_conflict';
      if (reviewBelow > 0) c.confidence = Math.min(Number(c.confidence ?? reviewBelow), Math.max(0, reviewBelow - 0.05));
    }
  }
  return candidates;
}

export function applyVerifyFallback(candidates, acceptThreshold = 0.85) {
  const th = Number.isFinite(Number(acceptThreshold)) ? Number(acceptThreshold) : 0.85;
  for (const c of candidates) {
    if (c.status === 'rejected') continue;
    if (Number(c.confidence) >= th) continue;
    c.forcePending = true;
    c.forcePendingReason = 'verify_unavailable';
  }
  return candidates;
}

/**
 * 把整理器挂到 memory 上：memory.maintenance = service。同时按需挂上 auditNightly（若尚未安装）。
 */
export function installMaintenance(memory, opts = {}) {
  if (!memory || !memory.db) throw new Error('installMaintenance 需要 memory 服务');
  if (memory.maintenance && opts.force !== true) return memory.maintenance;
  const service = createMaintenanceService({
    db: memory.db,
    config: opts.config ?? memory.config ?? {},
    logger: opts.logger ?? memory.logger ?? null,
    now: opts.now ?? memory.now ?? (() => Date.now()),
    llm: opts.llm ?? memory.llm ?? null,
    memory,
  });
  memory.maintenance = service;
  try { if (typeof memory.auditNightly !== 'function') installAudit(memory, opts.audit || {}); }
  catch (e) { memory.logger?.warn?.(`夜间审计挂载失败：${e?.message || e}`); }
  if (opts.autoStart === true) { try { service.startScheduler(); } catch {} }
  return service;
}
