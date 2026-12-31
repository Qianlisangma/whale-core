// 出处：移植自 dsh-qzone-agent 的 src/detector.js（MIT License；原版权归 dsh-qzone-agent contributors 所有）。
// 检测器：定时轮询 SnowLuma 的 QQ空间数据，把「新的、值得处理的动静」变成事件。
// 它不调用模型、不发送任何内容；是否评论/回复由之后的 agent 用工具决定。
import {
  authorAllowed, isFresh, normalizeUin, rankFeedCandidates, flattenPostComments,
} from './policy.js';
import { isPlainObject } from './config.js';
import { setEventStatus, rememberWatchedPost } from './state.js';

function openEvent(state, { id, kind, context, timeSec, payload, source, nowMs }) {
  if (state.events[id]) return null;
  const ev = {
    id, kind, context,
    status: 'open',
    createdAt: nowMs,
    updatedAt: nowMs,
    notifiedAt: 0,
    closedAt: 0,
    attempts: 0,
    timeSec: Number(timeSec) || 0,
    payload, source,
    result: null,
    error: '',
  };
  state.events[id] = ev;
  const rec = source?.type === 'seenFeeds' ? state.seenFeeds[source.key]
    : (source?.type === 'seenComments' ? state.seenComments[source.key] : null);
  if (rec) { rec.status = 'candidate'; rec.eventId = id; }
  return ev;
}

/** 过期清理：太旧还 open 的事件直接过期；太旧且没开事件的候选记录也标记。 */
function expireOpenEvents(state, cfg, nowMs) {
  for (const ev of Object.values(state.events)) {
    if (!ev || ev.status !== 'open') continue;
    const maxAge = ev.kind === 'post_comment' ? cfg.feeds?.maxPostAgeSec : cfg.replies?.maxCommentAgeSec;
    if (!isFresh(ev.timeSec, nowMs, maxAge)) setEventStatus(state, ev, 'expired', nowMs);
  }
  for (const rec of Object.values(state.seenFeeds)) {
    if (rec?.status === 'candidate' && !rec.eventId && !isFresh(rec.time, nowMs, cfg.feeds?.maxPostAgeSec)) {
      rec.status = 'expired';
      rec.processedAt = nowMs;
    }
  }
}

function isPendingRecord(state, rec) {
  if (!rec) return false;
  const ev = rec.eventId ? state.events[rec.eventId] : null;
  if (ev) return ['open', 'posting', 'unknown'].includes(ev.status);
  return rec.status === 'candidate';
}

function pruneSeenMap(state, map, maxEntries) {
  const keys = Object.keys(map || {});
  if (!maxEntries || keys.length <= maxEntries) return;
  const rows = keys.map((k) => ({
    k, rec: map[k] || {},
    t: Number(map[k]?.processedAt || map[k]?.closedAt || map[k]?.firstSeenAt || 0),
    pending: isPendingRecord(state, map[k]),
  })).sort((a, b) => Number(a.pending) - Number(b.pending) || a.t - b.t);
  let remove = keys.length - maxEntries;
  for (const row of rows) {
    if (remove <= 0) break;
    delete map[row.k];
    remove -= 1;
  }
}

function pruneEvents(state, maxEvents = 2000) {
  const entries = Object.values(state.events);
  if (entries.length <= maxEvents) return;
  const closed = entries.filter((e) => e && ['done', 'skipped', 'expired'].includes(e.status))
    .sort((a, b) => (a.closedAt || a.createdAt || 0) - (b.closedAt || b.createdAt || 0));
  let remove = entries.length - maxEvents;
  for (const ev of closed) {
    if (remove <= 0) break;
    delete state.events[ev.id];
    remove -= 1;
  }
}

/**
 * 一轮检测。不抛异常（各数据源失败记进 errors），会就地更新 state（由调用方负责 persist）。
 * @returns {{ok:boolean, at:number, opened:string[], events:object[], notes:string[], errors:string[]}}
 */
export async function detectOnce({ cfg, state, snow, nowMs = Date.now() }) {
  const res = { ok: true, at: nowMs, opened: [], events: [], notes: [], errors: [] };
  const open = (spec) => {
    const ev = openEvent(state, { ...spec, nowMs });
    if (ev) { res.opened.push(ev.id); res.events.push(ev); }
    return ev;
  };
  if (!isPlainObject(state.seenFeeds)) state.seenFeeds = {};
  if (!isPlainObject(state.seenComments)) state.seenComments = {};
  if (!isPlainObject(state.postWatermarks)) state.postWatermarks = {};
  if (!isPlainObject(state.watchedForeignPosts)) state.watchedForeignPosts = {};
  if (!isPlainObject(state.events)) state.events = {};
  if (!isPlainObject(state.bootstrapped)) state.bootstrapped = { feeds: false, replies: false };

  // ── 1) 好友/主人新说说候选 ───────────────────────────────────────────────
  if (cfg.feeds?.enabled !== false) {
    let data = null;
    try {
      data = await snow.call('get_qzone_feeds', { page_num: Number(cfg.feeds.pageNum) || 1, count: Number(cfg.feeds.count) || 10 });
    } catch (e) {
      res.errors.push(`feeds: 拉取好友动态失败：${e?.message || e}`);
    }
    if (data !== null) {
      const feeds = Array.isArray(data?.feeds) ? data.feeds : (Array.isArray(data) ? data : []);
      const { ranked, filtered } = rankFeedCandidates(feeds, { feedsCfg: cfg.feeds, botUin: cfg.botUin });
      const firstRun = state.bootstrapped.feeds !== true;
      const baselineMode = firstRun && cfg.feeds.commentOnStart !== true;
      for (const { item, reason } of filtered) {
        if (!state.seenFeeds[item.tid]) {
          state.seenFeeds[item.tid] = {
            key: item.tid, uin: item.uin, nickname: item.nickname, time: item.time,
            content: item.content.slice(0, 200),
            status: firstRun ? 'baseline' : `ignored:${reason}`, firstSeenAt: nowMs,
          };
        }
      }
      for (const it of ranked) {
        if (!state.seenFeeds[it.tid]) {
          state.seenFeeds[it.tid] = {
            key: it.tid, uin: it.uin, nickname: it.nickname, time: it.time,
            content: it.content.slice(0, 200),
            status: baselineMode ? 'baseline' : 'candidate', firstSeenAt: nowMs,
          };
        }
      }
      if (baselineMode) {
        res.notes.push(`feeds: 首次启动只建立基线（当前 ${ranked.length} 条可评论候选），不评论旧说说`);
      } else {
        const chosen = new Map(ranked.filter((r) => r.chosen).map((r) => [r.tid, r]));
        for (const [tid, rec] of Object.entries(state.seenFeeds)) {
          if (!rec || rec.status !== 'candidate' || rec.eventId) continue;
          if (!chosen.has(tid)) continue;
          if (!isFresh(rec.time, nowMs, cfg.feeds.maxPostAgeSec)) { rec.status = 'expired'; rec.processedAt = nowMs; continue; }
          const it = chosen.get(tid);
          open({
            id: `feed:${tid}`, kind: 'post_comment', context: 'feed', timeSec: rec.time,
            source: { type: 'seenFeeds', key: tid },
            payload: { feed: { tid, uin: rec.uin, nickname: rec.nickname, time: rec.time, content: String(it.content || rec.content || ''), index: it.index } },
          });
        }
      }
      state.bootstrapped.feeds = true;
    }
  }

  // ── 2) 自己说说下的新评论 / 新回复 ─────────────────────────────────────────
  if (cfg.replies?.enabled !== false) {
    let list = null;
    try {
      list = await snow.call('get_qzone_msg_list', { pos: 0, num: Number(cfg.replies.watchPosts) || 10 });
    } catch (e) {
      res.errors.push(`replies: 拉取自己说说列表失败：${e?.message || e}`);
    }
    if (list !== null) {
      const rawPosts = Array.isArray(list?.msglist) ? list.msglist : (Array.isArray(list) ? list : []);
      const posts = rawPosts.filter((p) => p && p.tid);
      const firstRun = state.bootstrapped.replies !== true;
      const baselineMode = firstRun && cfg.replies.replyOnStart !== true;
      const maxAgeMs = (Number(cfg.replies.maxAgeHours) || 72) * 3600 * 1000;
      for (const post of posts) {
        if (nowMs - (Number(post.time) || 0) * 1000 > maxAgeMs) continue;
        const tid = String(post.tid);
        const count = Number(post.comment_num) || 0;
        const wm = state.postWatermarks[tid] || null;
        const countChanged = !wm || Number(wm.commentNum) !== count;
        const dueFull = !wm || cfg.replies.replyToReplies === true
          || (nowMs - (Number(wm.lastDetailAt) || 0)) >= (Number(cfg.replies.fullScanEveryMs) || 300000);
        if (count <= 0) {
          state.postWatermarks[tid] = { commentNum: 0, lastDetailAt: nowMs, content: String(post.content ?? '').slice(0, 200) };
          continue;
        }
        if (!(countChanged || dueFull || baselineMode)) continue;
        let detail;
        try {
          detail = await snow.call('get_qzone_msg_detail', { tid, pos: 0, num: Math.min(100, Math.max(1, Number(cfg.replies.maxCommentsPerPost) || 50)) });
        } catch (e) {
          res.errors.push(`replies: 读取说说 ${tid} 的评论失败：${e?.message || e}`);
          continue;
        }
        const postContent = String(detail?.content ?? post.content ?? '').slice(0, 400);
        state.postWatermarks[tid] = { commentNum: count, lastDetailAt: nowMs, content: postContent.slice(0, 200) };
        const entries = flattenPostComments(detail || { tid, comments: [] }, { replyToReplies: cfg.replies.replyToReplies === true });
        for (const en of entries) {
          if (state.seenComments[en.key]) continue;
          const base = { ...en, tid, postContent, firstSeenAt: nowMs };
          if (baselineMode) base.status = 'baseline';
          else if (!en.content) base.status = 'ignored:empty';
          else if (normalizeUin(en.uin) === normalizeUin(cfg.botUin)) base.status = 'ignored:self';
          else if (!isFresh(en.time, nowMs, cfg.replies.maxCommentAgeSec)) base.status = 'ignored:old';
          else if (!authorAllowed(en.uin, cfg.replies.authors, 'all')) base.status = 'ignored:author-filtered';
          else if (!en.parent_comment_id) base.status = 'ignored:no-comment-id';
          else base.status = 'candidate';
          state.seenComments[en.key] = base;
          if (base.status === 'candidate') {
            open({
              id: `reply:${en.key}`, kind: 'comment_reply', context: 'own_post', timeSec: en.time,
              source: { type: 'seenComments', key: en.key },
              payload: {
                tid, entry: { ...en },
                post: { tid, content: postContent, time: Number(post.time) || 0, own: true, authorName: '我', uin: normalizeUin(cfg.botUin) },
              },
            });
          }
        }
      }
      if (baselineMode) res.notes.push('replies: 首次启动只建立基线，不回复已有评论');
      state.bootstrapped.replies = true;
    }
  }

  // ── 3) 别人说说下：有人回复了机器人留的评论（楼中楼）──────────────────────
  const rcfg = cfg.replies || {};
  if (rcfg.enabled !== false && rcfg.watchRepliesToMyComments !== false && rcfg.replyToReplies === true) {
    for (const ev of Object.values(state.events)) {
      if (ev?.kind === 'post_comment' && ev.status === 'done' && ev.payload?.feed?.tid && !state.watchedForeignPosts[ev.payload.feed.tid]) {
        rememberWatchedPost(state, ev, ev.closedAt || ev.result?.at || nowMs);
      }
    }
    const maxPosts = Math.max(1, Number(rcfg.maxWatchedForeignPosts) || 30);
    const all = Object.values(state.watchedForeignPosts).sort((a, b) => (Number(b.engagedAt) || 0) - (Number(a.engagedAt) || 0));
    if (all.length > maxPosts) for (const old of all.slice(maxPosts)) delete state.watchedForeignPosts[old.tid];
    const watchMs = (Number(rcfg.foreignWatchHours) || 24) * 3600 * 1000;
    const num = Math.min(100, Math.max(1, Number(rcfg.maxCommentsPerPost) || 50));
    for (const fp of all.slice(0, maxPosts)) {
      if (!fp?.tid) continue;
      if (nowMs - (Number(fp.engagedAt) || 0) > watchMs) continue;
      let detail;
      try {
        const target = /^\d+$/.test(String(fp.uin)) ? Number(fp.uin) : fp.uin;
        detail = await snow.call('get_qzone_msg_detail', { tid: fp.tid, target_uin: target, pos: 0, num });
      } catch (e) {
        res.errors.push(`replies: 读取 ${fp.nickname || '好友'} 的说说 ${fp.tid} 评论失败：${e?.message || e}`);
        continue;
      }
      fp.lastDetailAt = nowMs;
      const comments = Array.isArray(detail?.comments) ? detail.comments : [];
      const botThreadRoots = new Set(comments
        .filter((c) => normalizeUin(c.uin) === normalizeUin(cfg.botUin))
        .map((c) => String(c.comment_id ?? '')));
      const postContent = String(detail?.content ?? fp.content ?? '').slice(0, 400);
      const entries = flattenPostComments(detail || { tid: fp.tid, comments: [] }, { replyToReplies: true });
      for (const en of entries) {
        if (state.seenComments[en.key]) continue;
        const base = {
          ...en, tid: fp.tid, postContent, authorName: fp.nickname || '好友', foreign: true, targetUin: fp.uin, firstSeenAt: nowMs,
        };
        if (en.kind !== 'reply') base.status = 'ignored:foreign-top';
        else if (!botThreadRoots.has(String(en.parent_comment_id))) base.status = 'ignored:not-my-thread';
        else if ((Number(en.time) || 0) * 1000 < (Number(fp.engagedAt) || 0) - 5000) base.status = 'ignored:before-engaged';
        else if (!en.content) base.status = 'ignored:empty';
        else if (normalizeUin(en.uin) === normalizeUin(cfg.botUin)) base.status = 'ignored:self';
        else if (!isFresh(en.time, nowMs, rcfg.maxCommentAgeSec)) base.status = 'ignored:old';
        else if (!authorAllowed(en.uin, rcfg.authors, 'all')) base.status = 'ignored:author-filtered';
        else if (!en.parent_comment_id) base.status = 'ignored:no-comment-id';
        else base.status = 'candidate';
        state.seenComments[en.key] = base;
        if (base.status === 'candidate') {
          open({
            id: `reply:${en.key}`, kind: 'comment_reply', context: 'foreign_thread', timeSec: en.time,
            source: { type: 'seenComments', key: en.key },
            payload: {
              tid: fp.tid, entry: { ...en, foreign: true, targetUin: fp.uin },
              post: { tid: fp.tid, content: postContent, time: Number(fp.postTime) || 0, own: false, authorName: fp.nickname || '好友', uin: fp.uin },
            },
          });
        }
      }
    }
  }

  expireOpenEvents(state, cfg, nowMs);
  pruneSeenMap(state, state.seenFeeds, Number(cfg.feeds?.maxSeenEntries) || 2000);
  pruneSeenMap(state, state.seenComments, Number(cfg.replies?.maxSeenEntries) || 5000);
  pruneEvents(state);

  res.ok = res.errors.length === 0;
  state.lastPollAt = nowMs;
  if (res.ok) state.lastSuccessAt = nowMs;
  state.lastError = res.errors[0] || null;
  return res;
}
