// 出处：移植自 dsh-qzone-agent 的 src/state.js（MIT License；原版权归 dsh-qzone-agent contributors 所有）。
// 状态：持久化的水位、候选、事件、配额与待补写记忆操作。原子写盘；不含任何密钥。
import fs from 'node:fs';
import path from 'node:path';
import { emptyQuota } from './quota.js';

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export const EVENT_STATUSES = ['open', 'posting', 'done', 'skipped', 'expired', 'unknown'];
export const TERMINAL_EVENT_STATUSES = ['done', 'skipped', 'expired', 'unknown'];

export function emptyState(nowMs = Date.now()) {
  return {
    version: 2,
    createdAt: nowMs,
    updatedAt: nowMs,
    bootstrapped: { feeds: false, replies: false },
    seenFeeds: {},
    seenComments: {},
    postWatermarks: {},
    watchedForeignPosts: {},
    events: {},
    quota: emptyQuota(),
    pendingMemory: [],
    recent: [],
    lastPollAt: 0,
    lastSuccessAt: 0,
    lastError: null,
  };
}

function normalizeQuotaOne(raw) {
  const base = { total: 0, byDay: {}, lastAt: 0 };
  if (!isPlainObject(raw)) return base;
  return {
    total: Number(raw.total) || 0,
    byDay: isPlainObject(raw.byDay) ? raw.byDay : {},
    lastAt: Number(raw.lastAt) || 0,
  };
}

export function normalizeState(raw, nowMs = Date.now()) {
  const base = emptyState(nowMs);
  if (!isPlainObject(raw)) return base;
  const st = { ...base, ...raw };
  st.version = 2;
  st.bootstrapped = { ...base.bootstrapped, ...(isPlainObject(raw.bootstrapped) ? raw.bootstrapped : {}) };
  for (const key of ['seenFeeds', 'seenComments', 'postWatermarks', 'watchedForeignPosts', 'events']) {
    st[key] = isPlainObject(raw[key]) ? raw[key] : {};
  }
  st.quota = {
    feeds: normalizeQuotaOne(raw.quota?.feeds),
    replies: normalizeQuotaOne(raw.quota?.replies),
  };
  // 新格式的待补写项是 { type: 'appendEvent' | 'recordSelfAction', ... }；
  // 保留原始元素内容，由 tools.flushMemory() 统一重试。
  st.pendingMemory = Array.isArray(raw.pendingMemory) ? raw.pendingMemory : [];
  st.recent = Array.isArray(raw.recent) ? raw.recent : [];
  st.lastPollAt = Number(raw.lastPollAt) || 0;
  st.lastSuccessAt = Number(raw.lastSuccessAt) || 0;
  st.lastError = raw.lastError ?? null;
  return st;
}

export function loadState(file, nowMs = Date.now()) {
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return normalizeState(JSON.parse(text), nowMs);
  } catch (e) {
    if (e?.code === 'ENOENT') return emptyState(nowMs);
    throw new Error(`读取状态文件失败 ${file}：${e.message}`);
  }
}

export function saveState(file, state, nowMs = Date.now()) {
  state.updatedAt = nowMs;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

/** 事件与它的去重源记录同步状态（seenFeeds / seenComments）。 */
export function syncEventToSource(state, ev) {
  const src = ev?.source;
  if (!src) return;
  const map = src.type === 'seenFeeds' ? state.seenFeeds : (src.type === 'seenComments' ? state.seenComments : null);
  const rec = map?.[src.key];
  if (!rec) return;
  rec.status = ev.status;
  if (ev.closedAt) rec.processedAt = ev.closedAt;
}

export function setEventStatus(state, ev, status, nowMs) {
  ev.status = status;
  ev.updatedAt = nowMs;
  if (TERMINAL_EVENT_STATUSES.includes(status)) {
    ev.closedAt = ev.closedAt || nowMs;
  }
  syncEventToSource(state, ev);
  return ev;
}

/** 一次成功的「评论别人说说」把帖子登记为参与过的帖子（之后才能发现别人对机器人评论的楼中楼回复）。 */
export function rememberWatchedPost(state, ev, nowMs) {
  const feed = ev?.payload?.feed;
  if (!feed?.tid) return;
  if (!isPlainObject(state.watchedForeignPosts)) state.watchedForeignPosts = {};
  state.watchedForeignPosts[String(feed.tid)] = {
    tid: String(feed.tid),
    uin: String(feed.uin ?? '').trim(),
    nickname: String(feed.nickname || '好友').slice(0, 40),
    content: String(feed.content || '').slice(0, 400),
    postTime: Number(feed.time) || 0,
    engagedAt: Number(nowMs) || Date.now(),
    lastDetailAt: 0,
  };
}

export function pushRecent(state, item, max = 100) {
  if (!Array.isArray(state.recent)) state.recent = [];
  state.recent.push(item);
  if (state.recent.length > max) state.recent.splice(0, state.recent.length - max);
}
