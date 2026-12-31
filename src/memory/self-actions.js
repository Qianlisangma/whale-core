// 自我行为账本（self_actions）：第一人称行动记忆服务。
// - 在现有 schema 上工作；record 兼容 memory.recordSelfAction（若传入 memory 则复用其写入/去重）。
// - FTS 增强：把 content + intent + target_name + 附件 caption/description/transcript 一起进 terms。
// - 能力：record/get/list/timeline/recapBlock/dedupeCheck/markUnknownResolved/updateAction/deleteAction/enrichIntent。
// - 默认永久保留（retentionDays=0）；contentKeep=full|summary；可见性按场景默认，敏感内容不跨场景。
import { memoryConfig, MEMORY_DEFAULTS, mergeDefaults } from './defaults.js';
import { ensureMemorySchema } from './schema.js';
import { transaction } from '../db.js';
import {
  newId, toJson, safeJsonParse, truncateText, formatDateTime, dayString, isPlainObject, tokenize,
} from '../util.js';
import { defaultVisibilityFor, selfActionVisible, platformFromScene } from './core-utils.js';

const wrappedMemories = new WeakSet();

function resolveMemoryConfig(config) {
  if (config && typeof config === 'object' && config.memory && typeof config.memory === 'object') {
    return memoryConfig(config);
  }
  return mergeDefaults(MEMORY_DEFAULTS, config && typeof config === 'object' ? config : {});
}

function parseActionRow(row) {
  if (!row) return null;
  const payload = safeJsonParse(row.payload_json, {});
  return {
    ...row,
    sensitive: !!row.sensitive,
    payload,
    note: payload.note ?? null,
    attachments: safeJsonParse(row.attachments_json, []),
    linked_inbound: safeJsonParse(row.linked_inbound_json, []),
    linked_memories: safeJsonParse(row.linked_memories_json, []),
  };
}

function normalizeLine(text, max) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return max ? truncateText(s, max) : s;
}

function attachmentSearchText(attachments) {
  const list = Array.isArray(attachments) ? attachments : [];
  return list.map((a) => {
    if (!a) return '';
    if (typeof a === 'string') return a;
    return [a.caption, a.description, a.transcript, a.text, a.name, a.fileName, a.note]
      .filter((x) => x !== undefined && x !== null && String(x).trim())
      .map((x) => String(x))
      .join(' ');
  }).filter(Boolean).join(' ');
}

function extractLlmText(res) {
  if (res === null || res === undefined) return '';
  if (typeof res === 'string') return res;
  if (typeof res.text === 'string') return res.text;
  if (typeof res.content === 'string') return res.content;
  if (Array.isArray(res.content)) {
    return res.content.map((c) => (typeof c === 'string' ? c : (c?.text || ''))).join('');
  }
  return '';
}

function buildWhere(filters = {}) {
  const where = [];
  const params = [];
  const sceneKey = filters.sceneKey ?? filters.scene_key ?? filters.scene;
  if (sceneKey !== undefined && sceneKey !== null && sceneKey !== '') { where.push('scene_key = ?'); params.push(String(sceneKey)); }
  if (filters.platform) { where.push('platform = ?'); params.push(String(filters.platform).toLowerCase()); }
  const actionType = filters.actionType ?? filters.action_type;
  if (actionType) { where.push('action_type = ?'); params.push(String(actionType)); }
  if (filters.outcome) {
    const list = Array.isArray(filters.outcome) ? filters.outcome.map(String) : [String(filters.outcome)];
    where.push(`outcome IN (${list.map(() => '?').join(',')})`);
    params.push(...list);
  }
  if (filters.targetRef !== undefined && filters.targetRef !== null) { where.push('target_ref = ?'); params.push(String(filters.targetRef)); }
  if (filters.target_ref !== undefined && filters.target_ref !== null) { where.push('target_ref = ?'); params.push(String(filters.target_ref)); }
  const targetEntity = filters.targetEntity ?? filters.target_entity;
  if (targetEntity) { where.push('target_entity = ?'); params.push(String(targetEntity)); }
  if (filters.targetName) { where.push('target_name = ?'); params.push(String(filters.targetName)); }
  if (filters.target && filters.targetRef === undefined && filters.target_ref === undefined && !targetEntity) {
    where.push('(target_ref = ? OR target_entity = ? OR target_name = ?)');
    params.push(String(filters.target), String(filters.target), String(filters.target));
  }
  const promiseId = filters.promiseId ?? filters.promise_id;
  if (promiseId) { where.push('promise_id = ?'); params.push(String(promiseId)); }
  const causeKind = filters.causeKind ?? filters.cause_kind;
  if (causeKind) { where.push('cause_kind = ?'); params.push(String(causeKind)); }
  const causeRef = filters.causeRef ?? filters.cause_ref;
  if (causeRef) { where.push('cause_ref = ?'); params.push(String(causeRef)); }
  const from = filters.from ?? filters.since;
  if (from !== undefined && from !== null && Number(from) > 0) { where.push('at >= ?'); params.push(Number(from)); }
  const to = filters.to ?? filters.until;
  if (to !== undefined && to !== null && Number(to) > 0) { where.push('at <= ?'); params.push(Number(to)); }
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

export function createSelfActionsService({
  db, config = {}, logger = null, now = () => Date.now(), llm = null, memory = null,
} = {}) {
  if (!db) throw new Error('createSelfActionsService 需要 db（DatabaseSync）');
  ensureMemorySchema(db);

  const nowMs = () => (typeof now === 'function' ? Number(now()) : Number(now));
  const mcFull = () => resolveMemoryConfig(config);
  const saCfg = () => mcFull().selfActions;

  function get(id) {
    const row = db.prepare('SELECT * FROM self_actions WHERE id = ?').get(String(id));
    return parseActionRow(row);
  }

  /** 重建单条动作的 FTS 索引（含意图/对象名/附件描述/转写）。 */
  function reindex(id) {
    db.prepare('DELETE FROM self_actions_fts WHERE id = ?').run(String(id));
    const row = db.prepare('SELECT * FROM self_actions WHERE id = ?').get(String(id));
    if (!row) return { ok: false, notFound: true, id: String(id) };
    const attachments = safeJsonParse(row.attachments_json, []);
    const attText = attachmentSearchText(attachments);
    const terms = tokenize([
      row.content, row.intent, row.target_name, attText,
    ].filter(Boolean).join(' ')).join(' ');
    try {
      db.prepare('INSERT INTO self_actions_fts(id, content, terms, intent, target_name) VALUES (?,?,?,?,?)')
        .run(row.id, row.content || '', terms, row.intent || '', row.target_name || '');
      return { ok: true, id: row.id, terms: terms.split(' ').filter(Boolean).length };
    } catch (e) {
      logger?.warn?.(`self_actions FTS 索引失败：${e?.message || e}`);
      return { ok: false, id: row.id, error: String(e?.message || e) };
    }
  }

  function reindexAll() {
    let count = 0;
    transaction(db, () => {
      db.exec('DELETE FROM self_actions_fts');
      const rows = db.prepare('SELECT id FROM self_actions').all();
      for (const r of rows) { reindex(r.id); count += 1; }
    });
    return { ok: true, indexed: count };
  }

  // ── 写入（复用 memory.recordSelfAction 或自建）─────────────────────
  function ownRecord(action, cfg) {
    const sa = cfg.selfActions;
    const at = Number(action.at ?? nowMs());
    const actionType = String(action.action_type ?? action.actionType ?? 'unknown');
    const sceneKey = String(action.scene_key ?? action.sceneKey ?? '');
    const platform = String(action.platform || platformFromScene(sceneKey) || 'system').toLowerCase();
    const resultRef = action.result_ref ?? action.resultRef ?? null;
    const dedupeKey = action.dedupeKey ?? action.dedupe_key ?? (resultRef ? `${platform}|${resultRef}|${actionType}` : null);
    if (dedupeKey) {
      const ex = db.prepare('SELECT * FROM self_actions WHERE dedupe_key = ?').get(String(dedupeKey));
      if (ex) return { ok: true, id: ex.id, duplicate: true, action: parseActionRow(ex) };
    }
    const visibility = String(action.visibility || defaultVisibilityFor({ platform, sceneKey }, cfg));
    const sensitiveLevel = String(action.sensitive_level ?? action.sensitiveLevel ?? 'normal');
    const sensitive = action.sensitive === true || action.sensitive === 1 || sensitiveLevel === 'high' || sensitiveLevel === 'private';
    const payload = isPlainObject(action.payload) ? action.payload : safeJsonParse(action.payload_json, {});
    const attachments = Array.isArray(action.attachments) ? action.attachments : safeJsonParse(action.attachments_json, []);
    const id = action.id || newId('act');
    const nowV = nowMs();
    const row = {
      id, at, platform, scene_key: sceneKey, action_type: actionType,
      actor_entity: action.actor_entity ?? action.actorEntity ?? 'ent_self',
      target_entity: action.target_entity ?? action.targetEntity ?? null,
      target_ref: action.target_ref ?? action.targetRef ?? null,
      target_name: action.target_name ?? action.targetName ?? '',
      content: String(action.content ?? ''),
      content_kind: action.content_kind ?? action.contentKind ?? 'text',
      payload_json: toJson(payload, {}),
      attachments_json: toJson(attachments, []),
      cause_kind: action.cause_kind ?? action.causeKind ?? 'system',
      cause_ref: action.cause_ref ?? action.causeRef ?? null,
      intent: action.intent ?? null,
      outcome: String(action.outcome ?? 'unknown'),
      result_ref: resultRef ? String(resultRef) : null,
      error: action.error ? String(action.error).slice(0, 300) : null,
      reflexion: action.reflexion ?? null,
      promise_id: action.promise_id ?? action.promiseId ?? null,
      linked_inbound_json: toJson(action.linked_inbound ?? action.linkedInbound ?? [], []),
      linked_memories_json: toJson(action.linked_memories ?? action.linkedMemories ?? [], []),
      conversation_turn: action.conversation_turn ?? action.conversationTurn ?? null,
      visibility, sensitive: sensitive ? 1 : 0,
      dedupe_key: dedupeKey ? String(dedupeKey) : null,
      resolved_at: null,
      created_at: nowV, updated_at: nowV,
    };
    transaction(db, () => {
      const keys = Object.keys(row).filter((k) => row[k] !== undefined);
      db.prepare(`INSERT INTO self_actions (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
        .run(...keys.map((k) => row[k]));
      reindex(id);
    });
    void sa;
    return { ok: true, id, duplicate: false, action: get(id) };
  }

  function record(input = {}) {
    const cfg = mcFull();
    const sa = cfg.selfActions;
    if (sa.enabled === false) return { ok: false, reason: 'disabled' };
    const action = { ...input };
    // snake/camel 别名归一（memory.recordSelfAction 本身两种都认；这里主要服务 contentKeep 与自有写入）
    if (action.sceneKey !== undefined && action.scene_key === undefined) action.scene_key = action.sceneKey;
    if (action.actionType !== undefined && action.action_type === undefined) action.action_type = action.actionType;
    if (action.targetRef !== undefined && action.target_ref === undefined) action.target_ref = action.targetRef;
    if (action.targetEntity !== undefined && action.target_entity === undefined) action.target_entity = action.targetEntity;
    if (action.targetName !== undefined && action.target_name === undefined) action.target_name = action.targetName;
    if (action.resultRef !== undefined && action.result_ref === undefined) action.result_ref = action.resultRef;
    if (action.contentKind !== undefined && action.content_kind === undefined) action.content_kind = action.contentKind;
    if (action.causeKind !== undefined && action.cause_kind === undefined) action.cause_kind = action.causeKind;
    if (action.causeRef !== undefined && action.cause_ref === undefined) action.cause_ref = action.causeRef;
    if (action.linkedInbound !== undefined && action.linked_inbound === undefined) action.linked_inbound = action.linkedInbound;
    if (action.linkedMemories !== undefined && action.linked_memories === undefined) action.linked_memories = action.linkedMemories;
    if (action.promiseId !== undefined && action.promise_id === undefined) action.promise_id = action.promiseId;
    if (action.conversationTurn !== undefined && action.conversation_turn === undefined) action.conversation_turn = action.conversationTurn;
    if (action.actorEntity !== undefined && action.actor_entity === undefined) action.actor_entity = action.actorEntity;
    const sl = action.sensitiveLevel ?? action.sensitive_level;
    if (action.sensitive === undefined && (sl === 'high' || sl === 'private')) action.sensitive = true;

    if (String(sa.contentKeep || 'full') === 'summary' && typeof action.content === 'string') {
      action.content = truncateText(normalizeLine(action.content), 120);
    }

    let result;
    if (memory && typeof memory.recordSelfAction === 'function') {
      result = memory.recordSelfAction(action);
    } else {
      result = ownRecord(action, cfg);
    }
    if (result && result.id) {
      try { reindex(result.id); } catch {}
      const fresh = get(result.id);
      if (fresh) result.action = fresh;
    }
    return result;
  }

  // ── 查询 ──────────────────────────────────────────────────────────
  function list(filters = {}) {
    const { sql, params } = buildWhere(filters || {});
    const lim = Math.min(500, Math.max(1, Number(filters?.limit) || 50));
    const offset = Math.max(0, Number(filters?.offset) || 0);
    const order = String(filters?.order || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    return db.prepare(`SELECT * FROM self_actions ${sql} ORDER BY at ${order}, created_at ${order} LIMIT ? OFFSET ?`)
      .all(...params, lim, offset).map(parseActionRow);
  }

  function timeline({ sceneKey, scene_key, target, from = 0, to, limit = 100, actionType, action_type, outcome } = {}) {
    const nowV = nowMs();
    const filters = {
      sceneKey: sceneKey ?? scene_key,
      target,
      from: Number(from) || 0,
      to: to !== undefined && to !== null ? Number(to) : undefined,
      actionType: actionType ?? action_type,
      outcome,
      limit: Math.min(500, Math.max(1, Number(limit) || 100)),
      order: 'asc',
    };
    const items = list(filters);
    return { ok: true, items, count: items.length };
  }

  // ── 每轮自动小回顾（仅当前场景、可见、≤预算）───────────────────────
  function recapBlock({ sceneKey, now: tNow, maxChars, maxItems } = {}) {
    const cfg = mcFull();
    const sa = cfg.selfActions;
    if (sa.enabled === false || sa.recapEnabled === false) return '';
    const key = String(sceneKey || '');
    if (!key) return '';
    const nowV = Number(tNow ?? nowMs());
    const budget = Math.max(20, Number(maxChars ?? sa.recapMaxChars ?? 200) || 200);
    const limitItems = Math.max(1, Number(maxItems ?? sa.recapMaxItems ?? 4) || 4);
    const since = nowV - Number(sa.recapHours ?? 24) * 3600000;
    let rows = [];
    try {
      rows = db.prepare('SELECT * FROM self_actions WHERE scene_key = ? AND at >= ? AND at <= ? ORDER BY at DESC, created_at DESC LIMIT 100')
        .all(key, since, nowV);
    } catch { return ''; }
    const visible = rows.map(parseActionRow)
      .filter((a) => selfActionVisible(a, { scene: key, owner: false, cfg }));
    const chosen = visible.slice(0, limitItems).reverse();
    if (!chosen.length) return '';

    const header = '【我刚做过的事】';
    const lines = [];
    for (const a of chosen) {
      const at = Number(a.at || 0);
      const full = formatDateTime(at, 'Asia/Shanghai');
      const time = dayString(at, 'Asia/Shanghai') === dayString(nowV, 'Asia/Shanghai') ? full.slice(11, 16) : full.slice(5, 16);
      const rawText = normalizeLine(a.content || a.intent || a.target_name || '', 0);
      const text = truncateText(rawText, 40);
      const label = String(a.action_type || 'action');
      const outcome = String(a.outcome || 'unknown');
      lines.push({ time, line: `- ${time} ${label} · ${outcome}：${text}` });
    }
    let out = header;
    for (const { line } of lines) {
      if (out.length + 1 + line.length <= budget) {
        out += `\n${line}`;
      } else {
        const remain = budget - out.length - 1;
        if (remain > 8) out += `\n${truncateText(line, remain)}`;
        break;
      }
    }
    return out.length <= budget ? out : truncateText(out, budget);
  }

  // ── 发送前查重 / 结果不明 ─────────────────────────────────────────
  function dedupeCheck({ platform, targetRef, target_ref, actionType, action_type, now: tNow, windowMinutes } = {}) {
    const cfg = mcFull();
    const sa = cfg.selfActions;
    const tr = targetRef ?? target_ref;
    const at = actionType ?? action_type;
    const nowV = Number(tNow ?? nowMs());
    if (!platform || !tr || !at) {
      return { duplicate: false, unknown: false, lastAction: null, windowMinutes: null };
    }
    const minutes = windowMinutes !== undefined ? Number(windowMinutes) : Number(sa.dedupeWindowMinutes ?? 5);
    const win = Number.isFinite(minutes) && minutes > 0 ? minutes : 5;
    const since = nowV - win * 60000;
    const row = db.prepare(`SELECT * FROM self_actions
      WHERE platform = ? AND target_ref = ? AND action_type = ? AND at >= ? AND at <= ?
      ORDER BY at DESC, created_at DESC LIMIT 1`)
      .get(String(platform).toLowerCase(), String(tr), String(at), since, nowV);
    const lastAction = parseActionRow(row);
    const duplicate = !!lastAction;
    const unknown = !!lastAction && lastAction.outcome === 'unknown' && !lastAction.resolved_at;
    const result = { duplicate, unknown, lastAction, windowMinutes: win };
    if (unknown) result.message = '上次结果不明，建议先确认不要重发';
    else if (duplicate) result.message = `最近 ${win} 分钟内已对同一目标做过同类动作`;
    if (lastAction && lastAction.outcome === 'failed') result.retriable = true;
    return result;
  }

  function markUnknownResolved(id, { outcome = 'ok', resultRef, result_ref, now: tNow } = {}) {
    const oc = String(outcome || '');
    if (!['ok', 'failed'].includes(oc)) return { ok: false, reason: 'invalid_outcome' };
    const row = db.prepare('SELECT * FROM self_actions WHERE id = ?').get(String(id));
    if (!row) return { ok: false, notFound: true, id: String(id) };
    const nowV = Number(tNow ?? nowMs());
    const newRef = resultRef !== undefined ? resultRef : result_ref;
    const payload = safeJsonParse(row.payload_json, {});
    payload._resolution = { outcome: oc, resultRef: newRef !== undefined ? newRef : row.result_ref, at: nowV };
    db.prepare('UPDATE self_actions SET resolved_at = ?, result_ref = ?, payload_json = ?, updated_at = ? WHERE id = ?')
      .run(nowV, newRef !== undefined ? (newRef ? String(newRef) : null) : row.result_ref, toJson(payload, {}), nowV, String(id));
    return { ok: true, id: String(id), action: get(id) };
  }

  // ── 备注 / 反思 / 编辑 / 删除 ─────────────────────────────────────
  function updateAction(id, patch = {}) {
    const row = db.prepare('SELECT * FROM self_actions WHERE id = ?').get(String(id));
    if (!row) return null;
    const updates = {};
    if (patch.reflexion !== undefined) updates.reflexion = patch.reflexion === null ? null : String(patch.reflexion).slice(0, 500);
    if (patch.intent !== undefined) updates.intent = patch.intent === null ? null : String(patch.intent).slice(0, 300);
    if (patch.content !== undefined) updates.content = String(patch.content ?? '');
    if (patch.content_kind !== undefined) updates.content_kind = String(patch.content_kind);
    if (patch.contentKind !== undefined) updates.content_kind = String(patch.contentKind);
    if (patch.target_name !== undefined) updates.target_name = String(patch.target_name ?? '');
    if (patch.targetName !== undefined) updates.target_name = String(patch.targetName ?? '');
    if (patch.promise_id !== undefined) updates.promise_id = patch.promise_id === null ? null : String(patch.promise_id);
    if (patch.promiseId !== undefined) updates.promise_id = patch.promiseId === null ? null : String(patch.promiseId);
    if (patch.attachments !== undefined) updates.attachments_json = toJson(Array.isArray(patch.attachments) ? patch.attachments : [], []);
    if (patch.caption !== undefined) {
      const baseAttachments = patch.attachments !== undefined
        ? (Array.isArray(patch.attachments) ? patch.attachments : [])
        : safeJsonParse(row.attachments_json, []);
      const list = baseAttachments.map((a) => (a && typeof a === 'object' ? { ...a } : a));
      if (list.length && list[0] && typeof list[0] === 'object') list[0].caption = String(patch.caption ?? '');
      else list.unshift({ kind: 'image', caption: String(patch.caption ?? '') });
      updates.attachments_json = toJson(list, []);
    }

    let payload = safeJsonParse(row.payload_json, {});
    let payloadChanged = false;
    if (isPlainObject(patch.payload)) { payload = { ...payload, ...patch.payload }; payloadChanged = true; }
    const noteRaw = patch.note !== undefined ? patch.note : (patch.remark !== undefined ? patch.remark : patch['备注']);
    if (noteRaw !== undefined) {
      if (noteRaw === null || noteRaw === '') delete payload.note;
      else payload.note = String(noteRaw).slice(0, 500);
      payloadChanged = true;
    }
    if (payloadChanged) updates.payload_json = toJson(payload, {});
    if (!Object.keys(updates).length) return get(id);
    updates.updated_at = Number(patch.now ?? nowMs());
    transaction(db, () => {
      db.prepare(`UPDATE self_actions SET ${Object.keys(updates).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
        .run(...Object.values(updates), String(id));
      reindex(id);
    });
    return get(id);
  }

  function deleteAction(id) {
    let deleted = false;
    transaction(db, () => {
      db.prepare('DELETE FROM self_actions_fts WHERE id = ?').run(String(id));
      const r = db.prepare('DELETE FROM self_actions WHERE id = ?').run(String(id));
      deleted = Number(r.changes || 0) > 0;
    });
    return { ok: true, id: String(id), deleted };
  }

  // ── 意图补全（显式传入或可选 llm）────────────────────────────────
  async function enrichIntent(id, intent) {
    const row = db.prepare('SELECT * FROM self_actions WHERE id = ?').get(String(id));
    if (!row) return { ok: false, reason: 'not_found' };
    let text = typeof intent === 'string' ? intent : '';
    if (!text.trim()) {
      if (!llm || typeof llm.complete !== 'function') return { ok: false, reason: 'llm_unavailable' };
      try {
        const res = await llm.complete({
          system: '用一句不超过40字的中文说明这个动作的目的（为什么做），只输出这一句，不要解释。',
          messages: [{
            role: 'user',
            content: [
              `动作：${row.action_type}`,
              `对象：${row.target_name || row.target_ref || row.target_entity || ''}`,
              `内容：${truncateText(normalizeLine(row.content || ''), 300)}`,
              `结果：${row.outcome}`,
            ].join('\n'),
          }],
          temperature: 0.2,
          maxTokens: 80,
        });
        text = extractLlmText(res);
      } catch (e) {
        logger?.warn?.(`self_actions 意图补全失败：${e?.message || e}`);
        return { ok: false, reason: 'llm_error', error: String(e?.message || e) };
      }
    }
    const cleaned = truncateText(normalizeLine(text).replace(/^["“]|["”]$/g, ''), 100);
    if (!cleaned) return { ok: false, reason: 'empty_intent' };
    db.prepare('UPDATE self_actions SET intent = ?, updated_at = ? WHERE id = ?').run(cleaned, nowMs(), String(id));
    reindex(id);
    return { ok: true, id: String(id), intent: cleaned, action: get(id) };
  }

  /** 清理超过保留期的动作（retentionDays=0 时不做任何事；默认永久保留）。 */
  function pruneExpired({ now: tNow } = {}) {
    const cfg = mcFull();
    const days = Number(cfg.selfActions.retentionDays || 0);
    if (!(days > 0)) return { ok: true, deleted: 0, retentionDays: 0 };
    const nowV = Number(tNow ?? nowMs());
    const cutoff = nowV - days * 86400000;
    let deleted = 0;
    transaction(db, () => {
      const ids = db.prepare('SELECT id FROM self_actions WHERE at < ?').all(cutoff).map((r) => r.id);
      for (const id of ids) { db.prepare('DELETE FROM self_actions_fts WHERE id = ?').run(id); }
      const r = db.prepare('DELETE FROM self_actions WHERE at < ?').run(cutoff);
      deleted = Number(r.changes || 0);
    });
    return { ok: true, deleted, retentionDays: days, cutoff };
  }

  const service = {
    db, config, logger, llm, memory,
    now: nowMs,
    selfActionsConfig: saCfg,
    record, get, list, timeline, recapBlock,
    dedupeCheck, markUnknownResolved, updateAction, deleteAction, enrichIntent,
    reindex, reindexAll, indexAttachments: reindex, pruneExpired,
    _internals: { parseActionRow, attachmentSearchText, buildWhere },
  };
  return service;
}

/** 挂载到 memory：memory.selfActions = 服务；并包装 memory.recordSelfAction 在写入后增强 FTS（不改变原返回值/行为）。 */
export function installSelfActions(memory, existing = null) {
  if (!memory || !memory.db) throw new Error('installSelfActions 需要 memory 服务（含 db）');
  const svc = existing || createSelfActionsService({
    db: memory.db,
    config: memory.config,
    logger: memory.logger,
    now: memory.now,
    llm: memory.llm,
    memory,
  });
  memory.selfActions = svc;
  if (!wrappedMemories.has(memory) && typeof memory.recordSelfAction === 'function') {
    const original = memory.recordSelfAction.bind(memory);
    memory.recordSelfAction = function wrappedRecordSelfAction(input, ...rest) {
      const res = original(input, ...rest);
      if (res && res.id) {
        try { svc.reindex(res.id); } catch (e) { memory.logger?.warn?.(`self_actions 索引增强失败：${e?.message || e}`); }
      }
      return res;
    };
    wrappedMemories.add(memory);
  }
  return svc;
}
