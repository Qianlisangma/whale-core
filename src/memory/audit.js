// 夜间记忆审计：加权抽样 active 记忆 → LLM 逐条判定 → weak 降置信 / suspect 进待确认（不再自动注入）。
// LLM 失败或输出非法时不改动任何记忆数据（只返回 ok:false）。
import { newId, clamp, toJson, truncateText } from '../util.js';
import { transaction } from '../db.js';
import { PROMPT_VERSIONS, buildAuditPrompt } from './prompts.mjs';
import { parseModelJson } from './eval.js';

const VERDICTS = new Set(['supported', 'weak', 'contradicted', 'wrong_attribution']);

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
  const tin = Number(u.inputTokens ?? u.input_tokens ?? u.prompt_tokens ?? u.promptTokens ?? 0) || 0;
  const tout = Number(u.outputTokens ?? u.output_tokens ?? u.completion_tokens ?? u.completionTokens ?? 0) || 0;
  return { tin, tout };
}

async function callWithTimeout(llm, args, timeoutMs) {
  let timer = null;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error('模型调用超时');
        err.code = 'llm_timeout';
        reject(err);
      }, timeoutMs);
      timer.unref?.();
    });
    const res = await Promise.race([Promise.resolve().then(() => llm.complete(args)), timeout]);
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

// 加权无放回抽样。权重：近 7 天新写 / 低置信 / third_party / 从未被反馈过 优先。
export function sampleMemories(rows, weights, count, rng = Math.random) {
  const pool = rows.map((row, i) => ({ row, w: Math.max(0.05, Number(weights[i]) || 1) }));
  const out = [];
  const n = Math.max(0, Math.min(Number(count) || 0, pool.length));
  while (out.length < n && pool.length) {
    const total = pool.reduce((s, x) => s + x.w, 0);
    let t = (typeof rng === 'function' ? rng() : Math.random()) * total;
    let idx = 0;
    for (; idx < pool.length - 1; idx++) {
      t -= pool[idx].w;
      if (t <= 0) break;
    }
    out.push(pool.splice(idx, 1)[0].row);
  }
  return out;
}

/**
 * 运行一次夜间审计。
 * @param {{memory:object, now?:number|Function, llm?:object, sampleSize?:number, model?:object|string, rng?:Function}} args
 */
export async function runNightlyAudit({ memory, now, llm = null, sampleSize, model = null, rng = Math.random } = {}) {
  const emptyCounts = { supported: 0, weak: 0, contradicted: 0, wrong_attribution: 0, unknown: 0 };
  if (!memory || !memory.db) return { ok: false, status: 'failed', error: 'missing_memory', sampled: 0, ...emptyCounts };
  const db = memory.db;
  const nowV = nowValue(now ?? memory.now);
  let cfg = {};
  try { cfg = memory.memoryConfig?.() || {}; } catch {}
  const auditCfg = cfg.audit || {};
  const size = Number(sampleSize ?? auditCfg.sampleSize ?? 20);
  const client = llm || memory.llm || null;
  const auditModel = model ?? auditCfg.model ?? {};
  const label = modelLabel(auditModel);
  if (!(size > 0)) {
    return { ok: true, status: 'skipped', reason: 'sample_size_zero', sampled: 0, ...emptyCounts };
  }

  // 取 active 样本与权重
  let rows = [];
  try {
    rows = db.prepare("SELECT id, created_at, confidence, attribution, n_use, n_inject FROM memories WHERE status = 'active'").all();
  } catch (e) {
    return { ok: false, status: 'failed', error: String(e?.message || e), sampled: 0, ...emptyCounts };
  }
  if (!rows.length) {
    return { ok: true, status: 'skipped', reason: 'no_active_memories', sampled: 0, ...emptyCounts };
  }
  const feedbackSet = new Set();
  try {
    for (const r of db.prepare('SELECT DISTINCT memory_id FROM memory_feedback').all()) feedbackSet.add(r.memory_id);
  } catch {}
  const weekAgo = nowV - 7 * 86400000;
  const weights = rows.map((r) => {
    let w = 1;
    if (Number(r.created_at || 0) >= weekAgo) w += 3;
    if (Number(r.confidence ?? 1) < 0.7) w += 2;
    if (r.attribution === 'third_party') w += 2;
    if (!feedbackSet.has(r.id) || (Number(r.n_use || 0) === 0 && Number(r.n_inject || 0) === 0)) w += 1.5;
    return w;
  });
  const sampledIds = sampleMemories(rows, weights, size, rng).map((r) => r.id);
  const samples = [];
  for (const id of sampledIds) {
    let m;
    try { m = memory.getMemory(id); } catch { m = null; }
    if (!m) continue;
    const evidence = [];
    for (const ev of (m.evidence || []).slice(0, 3)) {
      let eventText = '';
      try {
        const rowsEv = memory.getEventsByIds ? memory.getEventsByIds([ev.eventId]) : [];
        const e = rowsEv && rowsEv[0];
        if (e) eventText = String(e.text || '');
      } catch {}
      evidence.push({ eventId: ev.eventId || null, quote: ev.quote || '', eventText });
    }
    samples.push({
      id: m.id, kind: m.kind, title: m.title, content: truncateText(String(m.content || ''), 500),
      attribution: m.attribution || null, confidence: m.confidence, importance: m.importance,
      created_at: m.created_at, evidence,
    });
  }
  if (!samples.length) {
    return { ok: true, status: 'skipped', reason: 'no_samples', sampled: 0, ...emptyCounts };
  }

  if (!client || typeof client.complete !== 'function') {
    return { ok: false, status: 'failed', error: 'llm_unavailable', sampled: samples.length, model: label, ...emptyCounts };
  }

  const prompt = buildAuditPrompt({ samples, now: nowV });
  const timeoutMs = Math.max(1000, Number(cfg.maintain?.timeoutMs ?? auditCfg.timeoutMs ?? 60000) || 60000);
  let resp;
  let tin = 0; let tout = 0;
  try {
    resp = await callWithTimeout(client, {
      system: prompt.system, messages: prompt.messages, temperature: 0,
      maxTokens: Math.max(1000, samples.length * 120),
      provider: auditModel.provider || '', model: auditModel.model || '',
      purpose: prompt.purpose,
    }, timeoutMs);
    const u = usageTokens(resp.usage); tin = u.tin; tout = u.tout;
  } catch (e) {
    return {
      ok: false, status: 'failed', error: String(e?.code || e?.message || e), sampled: samples.length,
      model: label, ...emptyCounts,
    };
  }
  const parsed = parseModelJson(resp.text);
  if (!parsed.ok) {
    return { ok: false, status: 'failed', error: `invalid_json:${parsed.error}`, sampled: samples.length, model: label, ...emptyCounts };
  }
  const pv = parsed.value;
  const rawResults = Array.isArray(pv) ? pv : (Array.isArray(pv?.results) ? pv.results : (Array.isArray(pv?.items) ? pv.items : (Array.isArray(pv?.verdicts) ? pv.verdicts : null)));
  if (!rawResults) {
    return { ok: false, status: 'failed', error: 'invalid_verdicts_shape', sampled: samples.length, model: label, ...emptyCounts };
  }

  const sampleIds = new Set(samples.map((s) => s.id));
  const decided = new Map();
  const counts = { ...emptyCounts };
  for (const item of rawResults) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id ?? item.memoryId ?? item.memory_id ?? '');
    const verdict = String(item.verdict ?? item.result ?? '').trim().toLowerCase();
    if (!id || !sampleIds.has(id) || decided.has(id)) continue;
    if (!VERDICTS.has(verdict)) { counts.unknown += 1; continue; }
    decided.set(id, { verdict, reason: truncateText(String(item.reason ?? ''), 200) });
  }
  if (!decided.size && counts.unknown === 0) {
    return { ok: false, status: 'failed', error: 'no_matching_verdicts', sampled: samples.length, model: label, ...emptyCounts };
  }

  // 应用判定（单事务；失败整体回滚，不破坏数据）
  const rawWeakDelta = Number(auditCfg.weakConfidenceDelta ?? 0.1);
  const weakDelta = Number.isFinite(rawWeakDelta) && rawWeakDelta >= 0 ? rawWeakDelta : 0.1;
  let updated = 0; let reviewsAdded = 0;
  try {
    transaction(db, () => {
      for (const [id, d] of decided) {
        let m;
        try { m = memory.getMemory(id); } catch { m = null; }
        if (!m) continue;
        if (d.verdict === 'supported') {
          counts.supported += 1;
          continue;
        }
        if (d.verdict === 'weak') {
          const nextConf = clamp(Number(m.confidence ?? 0.5) - weakDelta);
          memory.updateMemory(id, { confidence: nextConf, quality_flag: 'weak' }, { reason: 'nightly_audit_weak', model: label, now: nowV });
          counts.weak += 1; updated += 1;
          continue;
        }
        // contradicted / wrong_attribution：status 不动，标 suspect，不再自动注入，并进 review_queue
        memory.updateMemory(id, { quality_flag: 'suspect' }, { reason: `nightly_audit_${d.verdict}`, model: label, now: nowV });
        counts[d.verdict] += 1; updated += 1;
        let existing = null;
        try {
          existing = db.prepare("SELECT id FROM review_queue WHERE ref_id = ? AND type = 'memory' AND status = 'pending' AND reason LIKE 'audit_%' LIMIT 1").get(id);
        } catch {}
        if (!existing) {
          db.prepare(`INSERT INTO review_queue (id, type, ref_id, payload_json, status, reason, created_at, expires_at)
            VALUES (?,?,?,?,?,?,?,?)`).run(
            newId('rv'), 'memory', id,
            toJson({ reason: 'audit_suspect', verdict: d.verdict, detail: d.reason, audit_at: nowV }, {}),
            'pending', `audit_${d.verdict}`, nowV, null,
          );
          reviewsAdded += 1;
        }
      }
    });
  } catch (e) {
    return {
      ok: false, status: 'failed', error: String(e?.message || e), sampled: samples.length, model: label,
      updated: 0, reviewsAdded: 0, ...emptyCounts,
    };
  }

  const summary = {
    sampled: samples.length, ...counts, updated, reviewsAdded, model: label,
    promptVersion: PROMPT_VERSIONS.audit, tokensIn: tin, tokensOut: tout, at: nowV,
    decisions: [...decided.entries()].map(([id, d]) => ({ id, verdict: d.verdict, reason: d.reason })),
  };
  try {
    if (typeof memory.audit === 'function') {
      memory.audit('nightly_audit', { actor: 'system', memoryIds: [...decided.keys()], detail: { ...summary, decisions: undefined } });
    }
  } catch {}
  const runId = newId('audit');
  return {
    ok: true, status: 'ok', runId, sampled: samples.length, model: label,
    ...counts, updated, reviewsAdded, tokensIn: tin, tokensOut: tout,
    promptVersion: PROMPT_VERSIONS.audit, summary,
  };
}

/**
 * 把夜间审计挂到 memory 上：memory.auditNightly 可调用，也可 .run() / .runNightlyAudit()。
 * @returns 可调用的审计函数
 */
export function installAudit(memory, opts = {}) {
  if (!memory) throw new Error('installAudit 需要 memory 服务');
  const fn = (args = {}) => runNightlyAudit({
    memory,
    now: args.now ?? opts.now ?? memory.now,
    llm: args.llm ?? opts.llm ?? memory.llm ?? null,
    sampleSize: args.sampleSize ?? opts.sampleSize,
    model: args.model ?? opts.model ?? null,
    rng: args.rng ?? opts.rng ?? Math.random,
  });
  fn.run = fn;
  fn.runNightlyAudit = fn;
  fn.startScheduler = (schedulerOpts = {}) => startAuditScheduler({ memory, audit: fn, ...schedulerOpts });
  memory.auditNightly = fn;
  return fn;
}

/** 计算下一次 Asia/Shanghai 墙钟的 HH:mm（返回毫秒时间戳）。 */
export function nextDailyAt(nowMs, timeStr = '03:30', timeZone = 'Asia/Shanghai') {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(timeStr || '').trim());
  const hh = m ? Math.min(23, Math.max(0, Number(m[1]))) : 3;
  const mm = m ? Math.min(59, Math.max(0, Number(m[2]))) : 30;
  if (timeZone === 'Asia/Shanghai') {
    const offset = 8 * 3600000;
    const local = new Date(nowMs + offset);
    let target = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), hh, mm, 0, 0) - offset;
    if (target <= nowMs) target += 86400000;
    return target;
  }
  const d = new Date(nowMs);
  let target = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hh, mm, 0, 0);
  if (target <= nowMs) target += 86400000;
  return target;
}

/**
 * 可选：每日审计定时器（默认不自动启动，由 runtime/其它模块按需调用）。
 * @returns {{stop:Function, runNow:Function, getNextRunAt:Function, nextRunAt:number|null}}
 */
export function startAuditScheduler({ memory, audit = null, now, logger = null } = {}) {
  const runner = typeof audit === 'function' ? audit : (typeof memory?.auditNightly === 'function' ? memory.auditNightly : null);
  if (!runner) throw new Error('startAuditScheduler 需要 audit 函数');
  const state = { timer: null, nextRunAt: null, stopped: false };
  const getNow = () => nowValue(now ?? memory?.now);
  const schedule = () => {
    if (state.stopped) return;
    let cfg = {};
    try { cfg = memory?.memoryConfig?.() || {}; } catch {}
    const timeStr = cfg.audit?.time || '03:30';
    state.nextRunAt = nextDailyAt(getNow(), timeStr);
    const delay = Math.max(1000, state.nextRunAt - getNow());
    state.timer = setTimeout(async () => {
      state.timer = null;
      try {
        let cfgNow = {};
        try { cfgNow = memory?.memoryConfig?.() || {}; } catch {}
        if (cfgNow.audit?.enabled !== false) await runner({ now: getNow() });
      } catch (e) {
        logger?.warn?.(`夜间审计执行失败：${e?.message || e}`);
      }
      schedule();
    }, delay);
    state.timer.unref?.();
  };
  schedule();
  return {
    get nextRunAt() { return state.nextRunAt; },
    getNextRunAt: () => state.nextRunAt,
    runNow: (args = {}) => runner({ now: getNow(), ...args }),
    stop: () => {
      state.stopped = true;
      if (state.timer) clearTimeout(state.timer);
      state.timer = null; state.nextRunAt = null;
      return { stopped: true };
    },
  };
}
