// 出处：移植自 dsh-qzone-agent 的 src/tools.js（MIT License；原版权归 dsh-qzone-agent contributors 所有）。
// 适配：记忆写入改为注入的 memory 端口（入站 L0、self_actions、成功回执）；发送闸门/配额/防重复/文本校验逻辑保持原样。
// 工具服务：模型（经宿主 MCP / HTTP）能调用的全部动作。
// 所有「额度、时效、状态、防重复、文本安全」的硬约束都在这里强制执行，不依赖提示词自觉。
import {
  isFresh, validateCommentText, flattenPostComments,
} from './policy.js';
import { quotaBlock, recordQuota, quotaView } from './quota.js';
import {
  setEventStatus, syncEventToSource, pushRecent, rememberWatchedPost,
} from './state.js';
import {
  buildInboundEvent, buildSelfAction, buildSelfReceiptEvent, createMemoryPort,
} from './memory.js';
import { summarizeEvent } from './wake.js';

function fail(code, error, extra = {}) {
  return { ok: false, code, error, ...extra };
}

function targetUinParam(uin) {
  return /^\d+$/.test(String(uin)) ? Number(uin) : String(uin);
}

function isThenable(v) {
  return Boolean(v) && typeof v.then === 'function';
}

/**
 * @param {object} deps
 * @param {object} deps.cfg 归一化后的配置
 * @param {object} deps.state 可变状态对象
 * @param {{call:Function}} deps.snow SnowLumaPort
 * @param {{appendEvent?:Function,recordSelfAction?:Function}|null} [deps.memory] 新记忆端口
 * @param {()=>number} [deps.now] 时钟（测试注入）
 * @param {()=>void} [deps.persist] 落盘回调
 * @param {(line:string)=>void} [deps.log]
 * @param {string} [deps.timeZone]
 */
export function createToolService({
  cfg, state, snow, memory = null, now = () => Date.now(), persist = () => {}, log = () => {}, timeZone = 'Asia/Shanghai',
}) {
  const tz = timeZone;
  const logLine = (message) => { try { log(message); } catch {} };
  const memoryPort = createMemoryPort(memory, { log: logLine });
  const warned = new Set();
  const pendingQueue = () => {
    if (!Array.isArray(state.pendingMemory)) state.pendingMemory = [];
    return state.pendingMemory;
  };
  const warnOnce = (key, message) => {
    if (warned.has(key)) return;
    warned.add(key);
    logLine(message);
  };
  const quotaNow = () => quotaView(cfg, state.quota, now(), tz);

  // ── 记忆端口调用与失败补写队列 ─────────────────────────────────────────────
  // 队列项：{ type: 'appendEvent', event } 或 { type: 'recordSelfAction', action }。
  function queuePending(method, arg) {
    const queue = pendingQueue();
    queue.push(method === 'appendEvent' ? { type: 'appendEvent', event: arg } : { type: 'recordSelfAction', action: arg });
  }

  function invokeMemory(method, arg, { queueOnError = true, persistOnAsyncFailure = false } = {}) {
    if (!cfg.memory || cfg.memory.enabled === false) return { handed: false, status: 'disabled' };
    if (!memoryPort) {
      warnOnce('no-port', '[memory] 未提供记忆端口，跳过写入并继续（不影响检测与发送）');
      return { handed: false, status: 'no_port' };
    }
    const fn = memoryPort[method];
    if (typeof fn !== 'function') {
      warnOnce(`missing-${method}`, `[memory] 注入的记忆端口未实现 ${method}，已跳过该项写入`);
      return { handed: false, status: 'no_method' };
    }
    let ret;
    try {
      ret = fn(arg);
    } catch (e) {
      if (queueOnError) queuePending(method, arg);
      logLine(`[memory] 写入 ${method} 失败${queueOnError ? '，已入队稍后重试' : ''}：${e?.message || e}`);
      return { handed: true, status: 'queued', queued: true, error: e };
    }
    if (isThenable(ret)) {
      const promise = Promise.resolve(ret).then(
        (value) => ({ handed: true, status: 'ok', value }),
        (e) => {
          if (queueOnError) queuePending(method, arg);
          logLine(`[memory] 异步写入 ${method} 失败${queueOnError ? '，已入队稍后重试' : ''}：${e?.message || e}`);
          if (queueOnError && persistOnAsyncFailure) {
            try { persist(); } catch {}
          }
          return { handed: true, status: 'queued', queued: true, error: e };
        },
      );
      return { handed: true, status: 'pending', promise };
    }
    return { handed: true, status: 'ok', value: ret };
  }

  async function settle(handled) {
    if (handled?.promise) return await handled.promise;
    return handled;
  }

  function ensureInboundEvent(ev, nowMs, { awaitAsync = false } = {}) {
    if (!ev) return { handed: false, skipped: true };
    if (ev.inboundRecordedAt) return { handed: true, skipped: true };
    if (!cfg.memory || cfg.memory.enabled === false) return { handed: false, status: 'disabled' };
    const event = buildInboundEvent(cfg, ev, nowMs);
    if (!event) return { handed: false, skipped: true };
    const handled = invokeMemory('appendEvent', event, { queueOnError: true, persistOnAsyncFailure: true });
    if (handled.handed) ev.inboundRecordedAt = nowMs;
    if (awaitAsync && handled.promise) return settle(handled);
    return handled;
  }

  function recordSelfActionFor(ev, spec, { awaitAsync = false } = {}) {
    if (!cfg.memory || cfg.memory.enabled === false) return { handed: false, status: 'disabled' };
    const action = buildSelfAction({ cfg, ev, ...spec });
    if (!action) return { handed: false, skipped: true };
    const handled = invokeMemory('recordSelfAction', action, { queueOnError: true, persistOnAsyncFailure: true });
    if (awaitAsync && handled.promise) return settle(handled);
    return handled;
  }

  function appendSelfReceiptFor(ev, spec, { awaitAsync = false } = {}) {
    if (!cfg.memory || cfg.memory.enabled === false) return { handed: false, status: 'disabled' };
    const event = buildSelfReceiptEvent(cfg, ev, spec);
    if (!event) return { handed: false, skipped: true };
    const handled = invokeMemory('appendEvent', event, { queueOnError: true, persistOnAsyncFailure: true });
    if (handled.handed) ev.selfReceiptAt = spec?.nowMs || now();
    if (awaitAsync && handled.promise) return settle(handled);
    return handled;
  }

  function normalizePendingItem(item) {
    if (!item || typeof item !== 'object') return null;
    if (item.type === 'appendEvent' || item.method === 'appendEvent' || item.op === 'appendEvent') {
      const arg = item.event ?? item.arg ?? item.data;
      return arg ? { method: 'appendEvent', arg } : null;
    }
    if (item.type === 'recordSelfAction' || item.method === 'recordSelfAction' || item.op === 'recordSelfAction') {
      const arg = item.action ?? item.arg ?? item.data;
      return arg ? { method: 'recordSelfAction', arg } : null;
    }
    return null;
  }

  let flushInFlight = null;
  /**
   * 补写待处理记忆操作。
   * 同步端口返回普通对象 { flushed, dropped?, pending }；遇到异步端口时返回 Promise（调用方可 await）。
   */
  function flushMemory() {
    if (!cfg.memory || cfg.memory.enabled === false) {
      const n = pendingQueue().length;
      state.pendingMemory = [];
      return { flushed: 0, dropped: n, pending: 0 };
    }
    const queue = pendingQueue();
    if (queue.length === 0) return { flushed: 0, pending: 0 };
    if (!memoryPort) {
      warnOnce('no-port-flush', `[memory] 未提供记忆端口，${queue.length} 条待写记录保留`);
      return { flushed: 0, pending: queue.length };
    }
    if (flushInFlight) return flushInFlight;

    let flushed = 0;
    let dropped = 0;
    const finish = () => ({ flushed, dropped, pending: queue.length });
    const drain = () => {
      while (queue.length > 0) {
        const item = normalizePendingItem(queue[0]);
        if (!item) {
          queue.shift();
          dropped += 1;
          continue;
        }
        const fn = memoryPort[item.method];
        if (typeof fn !== 'function') {
          warnOnce(`missing-${item.method}`, `[memory] 注入的记忆端口未实现 ${item.method}，无法补写`);
          queue.shift();
          dropped += 1;
          continue;
        }
        let ret;
        try {
          ret = fn(item.arg);
        } catch (e) {
          logLine(`[memory] 补写 ${item.method} 失败，保留稍后重试：${e?.message || e}`);
          return { ...finish(), error: String(e?.message || e) };
        }
        if (isThenable(ret)) {
          const p = Promise.resolve(ret).then(
            () => {
              queue.shift();
              flushed += 1;
              return drain();
            },
            (e) => {
              logLine(`[memory] 补写 ${item.method} 失败，保留稍后重试：${e?.message || e}`);
              return { ...finish(), error: String(e?.message || e) };
            },
          ).finally(() => {
            if (flushInFlight === p) flushInFlight = null;
          });
          flushInFlight = p;
          return p;
        }
        queue.shift();
        flushed += 1;
      }
      return finish();
    };
    return drain();
  }

  function findEvent(eventId) {
    const id = String(eventId ?? '').trim();
    return id ? (state.events?.[id] || null) : null;
  }

  // ── 读类工具 ───────────────────────────────────────────────────────────────

  function listPending({ limit = 20 } = {}) {
    const max = Math.min(100, Math.max(1, Number(limit) || 20));
    const list = Object.values(state.events || {})
      .filter((e) => e && (e.status === 'open' || e.status === 'unknown'))
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
      .slice(0, max)
      .map((e) => summarizeEvent(e, now()));
    return { ok: true, events: list, quota: quotaNow() };
  }

  function getEvent({ eventId } = {}) {
    const ev = findEvent(eventId);
    if (!ev) return fail('not_found', `没有这个事件：${eventId}`);
    return { ok: true, event: { ...ev, summary: summarizeEvent(ev, now()) }, quota: quotaNow() };
  }

  async function getPostDetail({ tid, targetUin } = {}) {
    if (!tid) return fail('invalid_args', '缺少 tid');
    const params = {
      tid: String(tid), pos: 0,
      num: Math.min(100, Math.max(1, Number(cfg.replies?.maxCommentsPerPost) || 50)),
    };
    if (targetUin !== undefined && targetUin !== null && String(targetUin).trim() !== '') {
      params.target_uin = targetUinParam(targetUin);
    }
    try {
      const detail = await snow.call('get_qzone_msg_detail', params);
      const entries = flattenPostComments(detail || { tid: params.tid, comments: [] }, { replyToReplies: true });
      return { ok: true, detail: { tid: params.tid, content: String(detail?.content ?? ''), entries } };
    } catch (e) {
      return fail('snowluma_failed', `读取说说详情失败：${e?.message || e}`);
    }
  }

  function getQuota() {
    return { ok: true, quota: quotaNow() };
  }

  // ── 发送类工具共用的前置检查 ────────────────────────────────────────────────

  function precheck(ev, { mode, maxAgeSec, quotaCfg }) {
    const nowMs = now();
    const fresh = isFresh(ev.timeSec, nowMs, maxAgeSec);
    if (!fresh) {
      setEventStatus(state, ev, 'expired', nowMs);
      return { deny: fail('expired', '这件事已经过了可处理的时限（太旧了），不要再评论/回复'), nowMs };
    }
    const block = quotaBlock(quotaCfg, state.quota[mode], nowMs, tz);
    if (block) {
      return {
        deny: fail('quota', block.message, {
          retryAfterMs: block.retryAfterMs ?? null,
          quota: quotaNow(),
          hint: block.reason === 'minInterval' ? '间隔不够，稍后再试，或者用 mark_event 划掉' : '今天的额度用完了；可以划掉，明天再说',
        }),
        nowMs,
      };
    }
    return { nowMs };
  }

  // ── 评论说说（事件 kind=post_comment）───────────────────────────────────────

  async function commentPost({ eventId, text } = {}) {
    const ev = findEvent(eventId);
    if (!ev) return fail('not_found', `没有这个事件：${eventId}`);
    if (ev.kind !== 'post_comment') return fail('wrong_kind', '这个事件不是「新说说」，回复评论请用 reply_comment');
    if (ev.status !== 'open') return fail('not_open', `该事件当前状态是 ${ev.status}，不能再评论`);

    const v = validateCommentText(text, Number(cfg.reply?.maxChars) || 60);
    if (!v.ok) return fail('invalid_text', `评论内容不合法：${v.reason}`, { reason: v.reason, length: v.length });

    const pre = precheck(ev, { mode: 'feeds', maxAgeSec: cfg.feeds?.maxPostAgeSec, quotaCfg: cfg.feeds });
    if (pre.deny) { persist(); return pre.deny; }
    const nowMs = pre.nowMs;
    const feed = ev.payload.feed;
    const nowIso = nowMs;

    if (cfg.dryRun === true) {
      ev.result = { commentId: `dryrun-${nowMs}`, text: v.text, at: nowMs, dryRun: true };
      setEventStatus(state, ev, 'done', nowMs);
      pushRecent(state, { type: 'post_comment', eventId: ev.id, tid: feed.tid, outcome: 'dry-run', text: v.text, at: nowMs });
      persist();
      return { ok: true, dryRun: true, eventId: ev.id, commentId: ev.result.commentId, text: v.text, quota: quotaNow() };
    }

    // 先确保入站 L0 已交给记忆端口（失败会进 pendingMemory，不阻塞发送）。
    await ensureInboundEvent(ev, nowMs, { awaitAsync: true });

    // 先落「发送中」再调网络：崩溃后不会重复发。
    ev.status = 'posting';
    ev.attempts = (ev.attempts || 0) + 1;
    ev.postingAt = nowIso;
    ev.lastText = v.text;
    ev.updatedAt = nowMs;
    persist();
    let result;
    try {
      result = await snow.call('comment_qzone', { tid: String(feed.tid), content: v.text, target_uin: feed.uin });
    } catch (e) {
      const ambiguous = e?.ambiguous === true;
      ev.error = String(e?.message ?? e).slice(0, 300);
      ev.lastAttemptAt = nowMs;
      if (ambiguous) {
        setEventStatus(state, ev, 'unknown', nowMs);
      } else {
        ev.status = 'open';
        ev.updatedAt = nowMs;
        syncEventToSource(state, ev);
        pushRecent(state, { type: 'post_comment', eventId: ev.id, tid: feed.tid, outcome: 'error', error: ev.error, at: nowMs });
      }
      await recordSelfActionFor(ev, {
        actionType: 'comment_post',
        content: v.text,
        outcome: ambiguous ? 'unknown' : 'failed',
        resultRef: '',
        error: ev.error,
        nowMs,
      }, { awaitAsync: true });
      persist();
      logLine(`[qzone] 评论说说 ${feed.tid} ${ambiguous ? '结果不明（不自动重试）' : '失败'}：${ev.error}`);
      return fail(ambiguous ? 'send_unknown' : 'send_failed', ev.error, {
        hint: ambiguous ? '发送结果不明，不要自动重试，以免重复评论；需要人工确认' : '发送失败，可以稍后重试或划掉',
      });
    }
    const commentId = result && typeof result === 'object' ? String(result.comment_id ?? result.commentId ?? '') : '';
    ev.result = { commentId, text: v.text, at: nowMs };
    ev.error = '';
    setEventStatus(state, ev, 'done', nowMs);
    recordQuota(state.quota.feeds, nowMs, tz);
    rememberWatchedPost(state, ev, nowMs);
    pushRecent(state, { type: 'post_comment', eventId: ev.id, tid: feed.tid, outcome: 'done', text: v.text, commentId, at: nowMs });
    await recordSelfActionFor(ev, {
      actionType: 'comment_post',
      content: v.text,
      outcome: 'ok',
      resultRef: commentId,
      nowMs,
    }, { awaitAsync: true });
    await appendSelfReceiptFor(ev, {
      actionType: 'comment_post',
      text: v.text,
      resultRef: commentId,
      nowMs,
    }, { awaitAsync: true });
    persist();
    logLine(`[qzone] 已评论 ${feed.nickname || '好友'} 的说说 ${feed.tid}：${v.text}`);
    return { ok: true, eventId: ev.id, commentId, text: v.text, quota: quotaNow() };
  }

  // ── 回复评论（事件 kind=comment_reply，含自己的说说下 / 别人说说下楼中楼）───

  async function replyComment({ eventId, text } = {}) {
    const ev = findEvent(eventId);
    if (!ev) return fail('not_found', `没有这个事件：${eventId}`);
    if (ev.kind !== 'comment_reply') return fail('wrong_kind', '这个事件不是「评论/回复」，评论新说说请用 comment_post');
    if (ev.status !== 'open') return fail('not_open', `该事件当前状态是 ${ev.status}，不能再回复`);

    const v = validateCommentText(text, Number(cfg.reply?.maxChars) || 60);
    if (!v.ok) return fail('invalid_text', `回复内容不合法：${v.reason}`, { reason: v.reason, length: v.length });

    const pre = precheck(ev, { mode: 'replies', maxAgeSec: cfg.replies?.maxCommentAgeSec, quotaCfg: cfg.replies });
    if (pre.deny) { persist(); return pre.deny; }
    const nowMs = pre.nowMs;
    const entry = ev.payload.entry || {};
    const params = {
      tid: String(ev.payload.tid),
      content: v.text,
      comment_id: String(entry.parent_comment_id),
      comment_uin: Number(entry.parent_comment_uin),
    };
    if (entry.kind === 'reply') {
      params.reply_uin = Number(entry.reply_uin);
      params.reply_name = String(entry.reply_name ?? '');
    }
    const foreignTarget = ev.context === 'foreign_thread' ? ev.payload.post?.uin : (entry.foreign === true ? entry.targetUin : null);
    if (foreignTarget !== null && foreignTarget !== undefined && foreignTarget !== '') {
      params.target_uin = targetUinParam(foreignTarget);
    }

    if (cfg.dryRun === true) {
      ev.result = { commentId: `dryrun-${nowMs}`, text: v.text, at: nowMs, dryRun: true };
      setEventStatus(state, ev, 'done', nowMs);
      pushRecent(state, { type: 'comment_reply', eventId: ev.id, tid: params.tid, outcome: 'dry-run', text: v.text, at: nowMs });
      persist();
      return { ok: true, dryRun: true, eventId: ev.id, commentId: ev.result.commentId, text: v.text, quota: quotaNow() };
    }

    await ensureInboundEvent(ev, nowMs, { awaitAsync: true });

    ev.status = 'posting';
    ev.attempts = (ev.attempts || 0) + 1;
    ev.postingAt = nowMs;
    ev.lastText = v.text;
    ev.updatedAt = nowMs;
    persist();
    let result;
    try {
      result = await snow.call('comment_qzone', params);
    } catch (e) {
      const ambiguous = e?.ambiguous === true;
      ev.error = String(e?.message ?? e).slice(0, 300);
      ev.lastAttemptAt = nowMs;
      if (ambiguous) {
        setEventStatus(state, ev, 'unknown', nowMs);
      } else {
        ev.status = 'open';
        ev.updatedAt = nowMs;
        syncEventToSource(state, ev);
        pushRecent(state, { type: 'comment_reply', eventId: ev.id, tid: params.tid, outcome: 'error', error: ev.error, at: nowMs });
      }
      await recordSelfActionFor(ev, {
        actionType: 'reply_comment',
        content: v.text,
        outcome: ambiguous ? 'unknown' : 'failed',
        resultRef: '',
        error: ev.error,
        nowMs,
      }, { awaitAsync: true });
      persist();
      logLine(`[qzone] 回复评论（${ev.context}）${params.tid} ${ambiguous ? '结果不明（不自动重试）' : '失败'}：${ev.error}`);
      return fail(ambiguous ? 'send_unknown' : 'send_failed', ev.error, {
        hint: ambiguous ? '发送结果不明，不要自动重试，以免重复回复；需要人工确认' : '发送失败，可以稍后重试或划掉',
      });
    }
    const commentId = result && typeof result === 'object' ? String(result.comment_id ?? result.commentId ?? '') : '';
    ev.result = { commentId, text: v.text, at: nowMs };
    ev.error = '';
    setEventStatus(state, ev, 'done', nowMs);
    recordQuota(state.quota.replies, nowMs, tz);
    pushRecent(state, { type: 'comment_reply', eventId: ev.id, tid: params.tid, outcome: 'done', text: v.text, commentId, at: nowMs });
    await recordSelfActionFor(ev, {
      actionType: 'reply_comment',
      content: v.text,
      outcome: 'ok',
      resultRef: commentId,
      nowMs,
    }, { awaitAsync: true });
    await appendSelfReceiptFor(ev, {
      actionType: 'reply_comment',
      text: v.text,
      resultRef: commentId,
      nowMs,
    }, { awaitAsync: true });
    persist();
    logLine(`[qzone] 已回复 ${entry.name || '好友'} 的评论（${ev.context}）：${v.text}`);
    return { ok: true, eventId: ev.id, commentId, text: v.text, quota: quotaNow() };
  }

  // ── 划掉（不评论/不回复）────────────────────────────────────────────────────

  function markEvent({ eventId, action = 'skip', reason = '' } = {}) {
    if (action !== 'skip' && action !== 'seen') return fail('invalid_args', 'action 只能是 skip 或 seen');
    const ev = findEvent(eventId);
    if (!ev) return fail('not_found', `没有这个事件：${eventId}`);
    if (ev.status !== 'open') return fail('not_open', `该事件当前状态是 ${ev.status}，不能划掉`);
    const nowMs = now();
    ev.reason = String(reason ?? '').slice(0, 200);
    setEventStatus(state, ev, 'skipped', nowMs);
    pushRecent(state, { type: 'mark_event', eventId: ev.id, outcome: 'skipped', reason: ev.reason, at: nowMs });
    ensureInboundEvent(ev, nowMs);
    if (cfg.memory?.recordSkipped !== false) {
      const actionType = action === 'seen' ? 'mark_read' : 'skip';
      recordSelfActionFor(ev, {
        actionType,
        content: ev.reason || (action === 'seen' ? 'seen' : 'skip'),
        outcome: 'skipped',
        resultRef: '',
        reason: ev.reason,
        nowMs,
        payload: { decisionAction: action },
      });
    }
    persist();
    return { ok: true, eventId: ev.id, status: 'skipped' };
  }

  const tools = {
    listPending, getEvent, getPostDetail, getQuota,
    commentPost, replyComment, markEvent,
    flushMemory,
  };
  // 引擎内部使用：在新事件被检测到且尚未交给记忆端口时补写入站 L0；不属于 MCP 工具面。
  Object.defineProperty(tools, 'recordInboundEvent', {
    value: ensureInboundEvent,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return tools;
}
