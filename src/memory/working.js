// 工作记忆（会话接续）：每个 scene_key 一行短时滚动状态。
// - 轻量更新：入站事件 / 自方出站动作 → recent_exchanges、events_since_summary、last_activity_at。
// - 摘要更新：按事件数/空闲/手动/收尾触发，调用注入的 llm.complete，严格 JSON + 确定性校验，
//   只允许使用输入材料中的信息（新实体/无依据人名拒绝），失败保留旧摘要。
// - 注入：常规块 ≤ injectNormalMaxChars；会话重建接续包 ≤ injectResetMaxChars；只属于当前 scene_key。
// - 生命周期：activeHours 内才常规注入；archiveDays 后归档；TTL 清理未了结话头；promise_ref 跟随 promise 状态。
import { memoryConfig, MEMORY_DEFAULTS, mergeDefaults } from './defaults.js';
import { ensureMemorySchema } from './schema.js';
import { transaction } from '../db.js';
import {
  newId, truncateText, toJson, safeJsonParse, dayString, formatDateTime, isPlainObject,
} from '../util.js';
import { parseMemoryRow, visibilityAllows } from './core-utils.js';
import { isStrategyLikeThreadText } from './thread-filter.js';

const ALLOWED_THREAD_TYPES = new Set([
  'unanswered_question', 'awaiting_reply', 'promise_ref', 'decision_pending', 'topic_open',
]);

const DECISION_ACTION_TYPES = new Set([
  'skip', 'mark_read', 'close_conversation', 'set_wake_config', 'follow_up', 'handoff',
]);

// 常见中文姓氏（用于确定性检测模型输出里“材料里没有的人名”）。
const SURNAMES = '王李张刘陈杨黄赵吴周徐孙马朱胡郭何高林罗郑梁谢宋唐许韩冯邓曹彭曾肖田董袁潘于蒋蔡余杜叶程苏魏吕丁任沈姚卢姜崔钟谭陆汪范金石廖贾夏韦付方白邹孟熊秦邱江尹薛闫段雷侯龙史陶黎贺顾毛郝龚邵万钱严覃武戴莫孔向汤';
const NAME_BLACKLIST = new Set([
  '小时', '小心', '小学', '小事', '小说', '小区', '小伙', '小姐', '小孩', '小朋', '小睡', '小段',
  '老板', '老师', '老家', '老实', '老人', '老乡', '老婆', '老妈', '老爸', '老早', '老样子',
  '阿姨', '阿婆', '阿哥', '阿姐', '阿妹',
  '周末', '高兴', '马上', '方向', '方便', '方面', '石头', '白色', '黄金', '钱包', '叶子', '程度',
  '苏州', '龙头', '史诗', '黎明', '谢谢', '唐山', '毛病', '钟头', '江边', '平地', '田地', '田间',
  '血管', '水平', '语言', '语气', '许多', '许可', '马路', '颜色', '诗歌', '陈述', '陆续', '陆地',
  '陆军', '雷雨', '雷声', '钟表', '钟点', '钱币', '纸币', '钢铁', '铁块', '汤圆', '汤水', '黄色',
  '黄河', '高山', '高原', '高楼', '林木', '森林', '白纸', '白云', '白天', '化石', '石油', '石板',
  '万一', '片刻', '常常', '往往', '刚刚', '石头', '万一',
]);

function resolveMemoryConfig(config) {
  if (config && typeof config === 'object' && config.memory && typeof config.memory === 'object') {
    return memoryConfig(config);
  }
  return mergeDefaults(MEMORY_DEFAULTS, config && typeof config === 'object' ? config : {});
}

/** 解析 scene_key → 平台与场景类型（private | group | qzone_thread | ...）。 */
export function parseSceneKey(sceneKey) {
  const s = String(sceneKey || '');
  const parts = s.split(':');
  const platform = (parts[0] || '').toLowerCase();
  let kind = parts[1] || '';
  if (platform === 'qzone' && kind === 'thread') kind = 'qzone_thread';
  if (s === 'owner_private') kind = 'owner_private';
  return { sceneKey: s, platform, sceneKind: kind };
}

/** scene_kind 对应设置页里的场景类型开关。 */
function sceneSwitchKey(platform, kind) {
  if (platform === 'qq' && kind === 'private') return 'qqPrivate';
  if (platform === 'qq' && kind === 'group') return 'qqGroup';
  if (platform === 'qzone' && (kind === 'qzone_thread' || kind === 'thread')) return 'qzoneThread';
  if (platform === 'bili') return 'bili';
  return null;
}

function sceneAllowed(cfg, platform, kind) {
  const key = sceneSwitchKey(platform, kind);
  if (!key) return true;
  return cfg.scenes?.[key] !== false;
}

function parseStateRow(row) {
  if (!row) return null;
  const sceneKey = String(row.scene_key || '');
  const lastActivityAt = row.last_activity_at ?? null;
  const lastSummarizedAt = row.last_summarized_at ?? null;
  const lastInjectedAt = row.last_injected_at ?? null;
  const eventsSinceSummary = Number(row.events_since_summary || 0);
  const openThreads = safeJsonParse(row.open_threads_json, []);
  const recentExchanges = safeJsonParse(row.recent_exchanges_json, []);
  const topics = safeJsonParse(row.topics_json, []);
  const ambient = safeJsonParse(row.ambient_json, {});
  const sourceEventIds = safeJsonParse(row.source_event_ids_json, []);
  return {
    ...row,
    archived: !!row.archived,
    // 解析后的常用字段（snake_case 与 camelCase 都保留，方便不同调用方）
    scene_key: sceneKey,
    sceneKey,
    scene_kind: row.scene_kind,
    sceneKind: row.scene_kind,
    topics,
    open_threads: openThreads,
    openThreads,
    recent_exchanges: recentExchanges,
    recentExchanges,
    ambient,
    events_since_summary: eventsSinceSummary,
    eventsSinceSummary,
    last_event_id: row.last_event_id ?? null,
    lastEventId: row.last_event_id ?? null,
    last_activity_at: lastActivityAt,
    lastActivityAt,
    last_summarized_at: lastSummarizedAt,
    lastSummarizedAt,
    last_injected_at: lastInjectedAt,
    lastInjectedAt,
    source_event_ids: sourceEventIds,
    sourceEventIds,
    updated_at: row.updated_at,
    updatedAt: row.updated_at,
  };
}

function defaultSceneTitle(sceneKey, parsed, event = {}) {
  const title = event.sceneTitle ?? event.scene_title ?? event.metadata?.sceneTitle ?? event.metadata?.title;
  if (title) return truncateText(String(title).replace(/\s+/g, ' '), 60);
  const id = String(sceneKey).split(':')[2] || String(sceneKey).split(':')[1] || '';
  if (parsed.platform === 'qq' && parsed.sceneKind === 'private') {
    const who = event.actorName ?? event.actor_name ?? '';
    return who ? `和${who}的私聊` : `私聊 ${id}`;
  }
  if (parsed.platform === 'qq' && parsed.sceneKind === 'group') return `群 ${id}`;
  if (parsed.sceneKind === 'qzone_thread') return `说说线程 ${id}`;
  return String(sceneKey);
}

function normalizeLine(text, max) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return max ? truncateText(s, max) : s;
}

function appendPendingSourceId(row, id) {
  if (!id) return safeJsonParse(row.source_event_ids_json, []);
  const list = safeJsonParse(row.source_event_ids_json, []);
  const key = String(id);
  if (!list.includes(key)) list.push(key);
  return list.slice(-50);
}

function threadText(t) {
  return normalizeLine(t?.text ?? '');
}

// 确定性“新实体/人名”检测：抓取输出里像人名的片段，要求它们出现在输入材料原文中。
function findPersonCandidates(text) {
  const s = String(text || '');
  const out = new Set();
  // 英文/大写名
  for (const m of s.matchAll(/\b([A-Z][A-Za-z]{1,15})\b/g)) {
    if (!['OK', 'JSON', 'AI', 'QQ', 'URL', 'ID', 'APP', 'DSH'].includes(m[1])) out.add(m[1]);
  }
  const connectorsBefore = '和跟与对向给问告诉叫找让请被把同陪约见给帮';
  const verbsAfter = '说问答讲聊发回笑哭答应喜欢觉得是也都在要会想来去提约想要准备打算同意拒绝决定帮陪跟和吃喝玩看听写读做买送';
  const isHan = (ch) => /[\u4e00-\u9fff]/.test(ch || '');
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    const isSmall = ch === '小' || ch === '老' || ch === '阿';
    const isSurname = SURNAMES.includes(ch);
    if (!isSmall && !isSurname) continue;
    if (!isHan(s[i + 1])) continue;
    const candidates = isSmall ? [s.slice(i, i + 2)] : [s.slice(i, i + 2), s.slice(i, i + 3)];
    for (const cand of candidates) {
      if (!/^[\u4e00-\u9fff]{2,3}$/.test(cand)) continue;
      if (NAME_BLACKLIST.has(cand)) continue;
      const before = s[i - 1] || '';
      const after = s[i + (isSmall ? 2 : cand.length)] || '';
      const contextOk = (before !== '' && connectorsBefore.includes(before))
        || (after !== '' && verbsAfter.includes(after));
      if (!contextOk) continue;
      // 去掉明显不是名字的“X的/X了/X在”等助词结尾
      if (/[的了着过在是有和与]$/.test(cand)) continue;
      out.add(cand);
    }
  }
  // 引号里的短中文称呼也当作实体候选
  for (const m of s.matchAll(/[“「『"]([\u4e00-\u9fff]{2,4})[”」』"]/g)) {
    if (!NAME_BLACKLIST.has(m[1])) out.add(m[1]);
  }
  return [...out];
}

function ungroundedNames(outputText, inputText) {
  const src = String(inputText || '');
  return findPersonCandidates(outputText).filter((name) => !src.includes(name));
}

function renderNormal(st, activeThreads, cfg) {
  const budget = Math.max(60, Number(cfg.injectNormalMaxChars) || 200);
  const header = '【当前会话的接续 · 仅本场景有效】';
  const summary = truncateText(normalizeLine(st.summary), Number(cfg.summaryMaxChars) || 160);
  let text = `${header}\n- 刚才：${summary}`;
  const threads = (activeThreads || []).slice(0, Number(cfg.openThreadsMax) || 5);
  if (threads.length) {
    const prefix = '\n- 还没接上的：';
    let line = '';
    for (let i = 0; i < threads.length; i += 1) {
      const item = `${i + 1}) ${truncateText(threadText(threads[i]), 40)}`;
      const sep = line ? 1 : 0;
      const remain = budget - text.length - prefix.length - line.length - sep;
      if (remain <= 3) break;
      if (item.length <= remain) {
        line = line ? `${line} ${item}` : item;
      } else {
        const clipped = truncateText(item, remain);
        line = line ? `${line} ${clipped}` : clipped;
        break;
      }
    }
    if (line) text += prefix + line;
  }
  if (text.length > budget) text = truncateText(text, budget);
  return text;
}

function threadActive(db, t, nowV, cfg) {
  if (!t || !ALLOWED_THREAD_TYPES.has(String(t.type || ''))) return false;
  if (t.type === 'promise_ref') {
    const pid = t.promiseId ?? t.promise_id;
    if (pid) {
      try {
        const row = db.prepare('SELECT details_json, status FROM memories WHERE id = ?').get(String(pid));
        if (row) {
          const details = safeJsonParse(row.details_json, {});
          if (['done', 'dropped'].includes(String(details.status || ''))) return false;
        }
      } catch {}
    }
    return true;
  }
  const createdAt = Number(t.createdAt ?? t.created_at ?? 0) || 0;
  const ttl = ttlMsFor(t.type, cfg);
  if (ttl !== null && createdAt > 0 && nowV - createdAt >= ttl) return false;
  if (t.expiresAt !== null && t.expiresAt !== undefined && Number(t.expiresAt) > 0 && nowV >= Number(t.expiresAt)) return false;
  return true;
}

function renderResetAttempt(db, st, nowV, cfg, summaryMax, opts) {
  const dateMs = Number(st.last_summarized_at || st.last_activity_at || nowV);
  const dateStr = dayString(dateMs, 'Asia/Shanghai');
  const lines = [`【会话接续 · ${dateStr} · 仅本场景有效】`];
  const summaryNorm = normalizeLine(st.summary);
  lines.push(`- 刚才：${truncateText(summaryNorm, Math.max(4, summaryMax))}`);
  const rec = (st.recent_exchanges || []).slice(-opts.recentN);
  if (rec.length) {
    lines.push('- 最近说过：');
    for (const ex of rec) {
      const who = normalizeLine(ex?.who || (ex?.role === 'me' ? '我' : '对方'), 12) || (ex?.role === 'me' ? '我' : '对方');
      const content = truncateText(normalizeLine(ex?.text), opts.recentClip);
      lines.push(`  - ${who}：${content}`);
    }
  }
  const activeThreads = (st.open_threads || []).filter((t) => threadActive(db, t, nowV, cfg)).slice(0, opts.threadN);
  if (activeThreads.length && opts.threadClip > 0) {
    lines.push('- 还没接上的：');
    activeThreads.forEach((t, i) => {
      lines.push(`  ${i + 1}) ${truncateText(threadText(t), opts.threadClip)}`);
    });
  }
  lines.push('（以上是上次的接续；请像接着聊一样自然，不要复述这段）');
  return lines.join('\n');
}

function renderReset(db, st, nowV, cfg) {
  const budget = Math.max(120, Number(cfg.injectResetMaxChars) || 400);
  const summaryMax = Math.min(Number(cfg.summaryMaxChars) || 160, normalizeLine(st.summary).length);
  const attempts = [
    { recentN: 4, recentClip: 40, threadN: 3, threadClip: 40 },
    { recentN: 4, recentClip: 28, threadN: 3, threadClip: 24 },
    { recentN: 3, recentClip: 24, threadN: 2, threadClip: 20 },
    { recentN: 2, recentClip: 20, threadN: 1, threadClip: 16 },
    { recentN: 1, recentClip: 16, threadN: 0, threadClip: 0 },
    { recentN: 0, recentClip: 0, threadN: 0, threadClip: 0 },
  ];
  const summaryCaps = [...new Set([summaryMax, Math.min(summaryMax, 120), Math.min(summaryMax, 80), Math.min(summaryMax, 60), Math.min(summaryMax, 40), Math.min(summaryMax, 20)])]
    .filter((n) => n >= 4)
    .sort((a, b) => b - a);
  for (const sm of summaryCaps) {
    for (const a of attempts) {
      const txt = renderResetAttempt(db, st, nowV, cfg, sm, a);
      if (txt.length <= budget) return txt;
    }
  }
  const fallback = renderResetAttempt(db, st, nowV, cfg, Math.min(summaryMax, 20), attempts[attempts.length - 1]);
  return truncateText(fallback, budget);
}

function ttlMsFor(type, cfg) {
  const ttl = cfg.ttlHours || {};
  if (type === 'unanswered_question') return Number(ttl.question ?? 24) * 3600000;
  if (type === 'awaiting_reply') return Number(ttl.awaiting ?? 48) * 3600000;
  if (type === 'decision_pending') return Number(ttl.decision ?? 72) * 3600000;
  return null;
}

function normalizeThreads(list, { nowV, cfg, existing = [] } = {}) {
  const oldById = new Map((existing || []).map((t) => [String(t?.id || ''), t]));
  const max = Math.max(1, Number(cfg.openThreadsMax) || 5);
  const out = [];
  const seenIds = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    if (!raw) continue;
    const type = String(raw.type || '');
    if (!ALLOWED_THREAD_TYPES.has(type)) continue;
    // 相处策略/应对规则不是「未了结话头」：topic_open 一律不得入库（模型输出、手动编辑、收尾写入都走这里）。
    if (type === 'topic_open' && isStrategyLikeThreadText(raw.text)) continue;
    const text = normalizeLine(raw.text, 40);
    if (!text) continue;
    let id = raw.id ? String(raw.id) : '';
    if (!id || seenIds.has(id)) id = newId('th');
    seenIds.add(id);
    const old = oldById.get(id);
    const createdAt = Number(raw.createdAt ?? raw.created_at ?? old?.createdAt ?? old?.created_at ?? nowV) || nowV;
    const ttl = ttlMsFor(type, cfg);
    const item = {
      id, type, text,
      createdAt,
      expiresAt: raw.expiresAt !== undefined ? raw.expiresAt : (old?.expiresAt ?? (ttl !== null ? createdAt + ttl : null)),
    };
    const targetEntity = raw.targetEntity ?? raw.target_entity ?? old?.targetEntity ?? old?.target_entity;
    if (targetEntity) item.targetEntity = String(targetEntity);
    const promiseId = raw.promiseId ?? raw.promise_id ?? old?.promiseId ?? old?.promise_id;
    if (promiseId) item.promiseId = String(promiseId);
    out.push(item);
    if (out.length >= max) break;
  }
  return out;
}

export function createWorkingMemoryService({
  db, config = {}, logger = null, now = () => Date.now(), llm = null, memory = null,
} = {}) {
  if (!db) throw new Error('createWorkingMemoryService 需要 db（DatabaseSync）');
  ensureMemorySchema(db);

  const nowMs = () => (typeof now === 'function' ? Number(now()) : Number(now));
  const mcFull = () => resolveMemoryConfig(config);
  const wc = () => mcFull().workingMemory;

  function rowOf(sceneKey) {
    return db.prepare('SELECT * FROM working_states WHERE scene_key = ?').get(String(sceneKey)) || null;
  }

  function getState(sceneKey) {
    return parseStateRow(rowOf(sceneKey));
  }

  function listStates({ includeArchived = false, limit = 200 } = {}) {
    const where = includeArchived ? '' : 'WHERE archived = 0';
    const lim = Math.min(1000, Math.max(1, Number(limit) || 200));
    return db.prepare(`SELECT * FROM working_states ${where} ORDER BY COALESCE(last_activity_at, updated_at) DESC LIMIT ?`)
      .all(lim).map(parseStateRow);
  }

  function ensureRow(sceneKey, ts, event = null) {
    let row = rowOf(sceneKey);
    if (row) return { row, created: false };
    const parsed = parseSceneKey(sceneKey);
    const title = defaultSceneTitle(sceneKey, parsed, event || {});
    db.prepare(`INSERT INTO working_states
      (scene_key, platform, scene_kind, title, summary, topics_json, open_threads_json, recent_exchanges_json,
       ambient_json, events_since_summary, last_event_id, version, last_activity_at, last_summarized_at,
       last_injected_at, archived, source_event_ids_json, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      sceneKey, parsed.platform, parsed.sceneKind, title, '', '[]', '[]', '[]', '{}', 0, null, 1,
      ts, null, null, 0, '[]', ts,
    );
    row = rowOf(sceneKey);
    return { row, created: true };
  }

  // ── 轻量更新 ──────────────────────────────────────────────────────
  function onInboundEvent(event = {}) {
    const cfg = wc();
    if (cfg.enabled === false) return { ok: false, reason: 'disabled' };
    const sceneKey = String(event.sceneKey ?? event.scene_key ?? '');
    if (!sceneKey) return { ok: false, reason: 'no_scene' };
    const parsed = parseSceneKey(sceneKey);
    if (!sceneAllowed(cfg, parsed.platform, parsed.sceneKind)) return { ok: false, reason: 'scene_disabled' };
    const nowV = Number(event.ts ?? event.at ?? nowMs());
    const id = event.id ? String(event.id) : null;
    const recentTurns = Math.max(1, Number(cfg.recentTurns) || 4);
    const text = normalizeLine(event.text ?? event.content ?? '', 60);
    const who = normalizeLine(event.actorName ?? event.actor_name ?? event.actorId ?? event.actor_id ?? event.who ?? '对方', 24) || '对方';
    let duplicate = false;
    transaction(db, () => {
      const { row } = ensureRow(sceneKey, nowV, event);
      if (id && row.last_event_id === id) { duplicate = true; return; }
      const recent = safeJsonParse(row.recent_exchanges_json, []);
      if (text) recent.push({ id: id || null, at: nowV, role: 'them', who, text });
      const trimmed = recent.slice(-recentTurns);
      const updates = {
        recent_exchanges_json: toJson(trimmed, []),
        source_event_ids_json: toJson(appendPendingSourceId(row, id), []),
        events_since_summary: Number(row.events_since_summary || 0) + 1,
        last_activity_at: Math.max(Number(row.last_activity_at || 0), nowV),
        last_event_id: id || row.last_event_id || null,
        archived: 0,
        updated_at: nowV,
      };
      const title = defaultSceneTitle(sceneKey, parsed, event);
      if (title && title !== row.title) updates.title = title;
      db.prepare(`UPDATE working_states SET ${Object.keys(updates).map((k) => `${k} = ?`).join(', ')} WHERE scene_key = ?`)
        .run(...Object.values(updates), sceneKey);
    });
    return { ok: true, duplicate, state: getState(sceneKey) };
  }

  function onSelfAction(action = {}) {
    const cfg = wc();
    if (cfg.enabled === false) return { ok: false, reason: 'disabled' };
    const sceneKey = String(action.sceneKey ?? action.scene_key ?? '');
    if (!sceneKey) return { ok: false, reason: 'no_scene' };
    const parsed = parseSceneKey(sceneKey);
    if (!sceneAllowed(cfg, parsed.platform, parsed.sceneKind)) return { ok: false, reason: 'scene_disabled' };
    const nowV = Number(action.at ?? action.ts ?? nowMs());
    const id = action.id ? String(action.id) : null;
    const recentTurns = Math.max(1, Number(cfg.recentTurns) || 4);
    const actionType = String(action.action_type ?? action.actionType ?? 'unknown');
    const outcome = String(action.outcome ?? 'ok');
    const text = normalizeLine(action.content ?? action.intent ?? action.action_type ?? '', 60);
    const canAppend = outcome === 'ok' && !!text && !DECISION_ACTION_TYPES.has(actionType);
    let duplicate = false;
    transaction(db, () => {
      const { row } = ensureRow(sceneKey, nowV, action);
      if (id && row.last_event_id === id) { duplicate = true; return; }
      const recent = safeJsonParse(row.recent_exchanges_json, []);
      if (canAppend) recent.push({ id: id || null, at: nowV, role: 'me', who: '我', text });
      const trimmed = recent.slice(-recentTurns);
      const updates = {
        recent_exchanges_json: toJson(trimmed, []),
        source_event_ids_json: toJson(appendPendingSourceId(row, id), []),
        events_since_summary: Number(row.events_since_summary || 0) + 1,
        last_activity_at: Math.max(Number(row.last_activity_at || 0), nowV),
        last_event_id: id || row.last_event_id || null,
        archived: 0,
        updated_at: nowV,
      };
      db.prepare(`UPDATE working_states SET ${Object.keys(updates).map((k) => `${k} = ?`).join(', ')} WHERE scene_key = ?`)
        .run(...Object.values(updates), sceneKey);
    });
    return { ok: true, duplicate, appended: canAppend, state: getState(sceneKey) };
  }

  function onCloseConversation({ sceneKey, summary, nextOpening, now: tNow } = {}) {
    const cfg = wc();
    if (cfg.enabled === false) return { ok: false, reason: 'disabled' };
    const key = String(sceneKey || '');
    if (!key) return { ok: false, reason: 'no_scene' };
    const parsed = parseSceneKey(key);
    if (!sceneAllowed(cfg, parsed.platform, parsed.sceneKind)) return { ok: false, reason: 'scene_disabled' };
    const nowV = Number(tNow ?? nowMs());
    const sum = truncateText(normalizeLine(summary), Number(cfg.summaryMaxChars) || 160);
    const opening = normalizeLine(nextOpening, 80);
    transaction(db, () => {
      const { row } = ensureRow(key, nowV);
      const existing = safeJsonParse(row.open_threads_json, []);
      const kept = existing.filter((t) => t?.type !== 'topic_open');
      const threads = normalizeThreads(
        opening ? [{ id: newId('th'), type: 'topic_open', text: opening, createdAt: nowV, expiresAt: null }, ...kept] : kept,
        { nowV, cfg, existing },
      );
      const updates = {
        summary: sum,
        open_threads_json: toJson(threads, []),
        last_summarized_at: nowV,
        last_activity_at: Math.max(Number(row.last_activity_at || 0), nowV),
        version: Number(row.version || 1) + 1,
        events_since_summary: 0,
        archived: 0,
        updated_at: nowV,
      };
      db.prepare(`UPDATE working_states SET ${Object.keys(updates).map((k) => `${k} = ?`).join(', ')} WHERE scene_key = ?`)
        .run(...Object.values(updates), key);
    });
    const state = getState(key);
    return { ok: true, state, summary: state?.summary || '' };
  }

  // ── 生命周期 ──────────────────────────────────────────────────────
  const threadActiveIn = (_st, t, nowV, cfg) => threadActive(db, t, nowV, cfg);

  function applyTtl({ now: tNow } = {}) {
    const cfg = wc();
    const nowV = Number(tNow ?? nowMs());
    const rows = db.prepare('SELECT * FROM working_states').all();
    let changed = 0; let removed = 0;
    transaction(db, () => {
      for (const row of rows) {
        const threads = safeJsonParse(row.open_threads_json, []);
        if (!Array.isArray(threads) || !threads.length) continue;
        const kept = threads.filter((t) => threadActiveIn(row, t, nowV, cfg));
        if (kept.length === threads.length) continue;
        removed += threads.length - kept.length;
        changed += 1;
        db.prepare('UPDATE working_states SET open_threads_json = ?, updated_at = ? WHERE scene_key = ?')
          .run(toJson(kept, []), nowV, row.scene_key);
      }
    });
    return { ok: true, changed, removed, now: nowV };
  }

  function archiveInactive({ now: tNow } = {}) {
    const cfg = wc();
    const nowV = Number(tNow ?? nowMs());
    const cutoff = nowV - Number(cfg.archiveDays ?? 14) * 86400000;
    const r = db.prepare('UPDATE working_states SET archived = 1, updated_at = ? WHERE archived = 0 AND COALESCE(last_activity_at, updated_at, 0) < ?')
      .run(nowV, cutoff);
    return { ok: true, archived: Number(r.changes || 0), cutoff };
  }

  function touchInjected(sceneKey, nowV) {
    try {
      db.prepare('UPDATE working_states SET last_injected_at = ? WHERE scene_key = ?').run(nowV, String(sceneKey));
    } catch {}
  }

  // ── 注入 ──────────────────────────────────────────────────────────
  function composeBlock({ sceneKey, now: tNow, mode = 'normal', respectConfig = true } = {}) {
    const cfg = wc();
    const nowV = Number(tNow ?? nowMs());
    const m = mode === 'reset' ? 'reset' : 'normal';
    const empty = { text: '', chars: 0, mode: m, state: null };
    const key = String(sceneKey || '');
    if (!key) return empty;
    if (respectConfig) {
      if (cfg.enabled === false) return empty;
      const parsed = parseSceneKey(key);
      if (!sceneAllowed(cfg, parsed.platform, parsed.sceneKind)) return empty;
    }
    const st = getState(key);
    if (!st) return empty;
    // 读时也检查归档，避免仅靠定时任务才标 archived
    const archiveCutoff = nowV - Number(cfg.archiveDays ?? 14) * 86400000;
    if (!st.archived && st.last_activity_at && Number(st.last_activity_at) < archiveCutoff) {
      try {
        db.prepare('UPDATE working_states SET archived = 1, updated_at = ? WHERE scene_key = ?').run(nowV, key);
        st.archived = true;
      } catch {}
    }
    empty.state = st;
    const summary = normalizeLine(st.summary);
    if (!summary) return empty;

    if (m === 'normal') {
      if (st.archived) return empty;
      const activeHz = Number(cfg.activeHours ?? 48);
      const lastAct = Number(st.last_activity_at || 0);
      if (!lastAct || nowV - lastAct > activeHz * 3600000) return empty;
      const activeThreads = (st.open_threads || []).filter((t) => threadActiveIn(st, t, nowV, cfg));
      const text = renderNormal({ ...st, summary }, activeThreads, cfg);
      if (!text) return empty;
      touchInjected(key, nowV);
      return { text, chars: text.length, mode: m, state: { ...st, last_injected_at: nowV } };
    }

    // reset：会话重建 / 上下文压缩 / 隔了很久再开（一次性接续包，带旧日期）
    if (respectConfig && cfg.resetPackageOnNewSession === false) return empty;
    const text = renderReset(db, { ...st, summary }, nowV, cfg);
    if (!text) return empty;
    touchInjected(key, nowV);
    return { text, chars: text.length, mode: m, state: { ...st, last_injected_at: nowV } };
  }

  // ── 摘要（受控调用模型）───────────────────────────────────────────
  const sceneLocks = new Map();
  function withSceneLock(sceneKey, fn) {
    const key = String(sceneKey);
    const prev = sceneLocks.get(key) || Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    const guard = run.catch(() => {}).finally(() => {
      if (sceneLocks.get(key) === guard) sceneLocks.delete(key);
    });
    sceneLocks.set(key, guard);
    return run;
  }

  function buildSummaryPrompt(cfg) {
    const sm = Number(cfg.summaryMaxChars) || 160;
    const tm = Number(cfg.topicsMax) || 3;
    const om = Number(cfg.openThreadsMax) || 5;
    return [
      '你是会话工作记忆摘要器。只允许使用用户给出的材料，不得补充材料中没有的事实、人名、日期或猜测。',
      '只输出一个 JSON 对象，不要 Markdown 代码块，不要解释。JSON 字段：',
      `- summary：字符串，≤${sm} 字，概述本场景刚才聊到什么、谁说了什么、我做了什么、还没接上什么；`,
      `- topics：字符串数组，≤${tm} 个，当前话题（每个≤20字）；`,
      `- open_threads：对象数组，≤${om} 条，每条 {id?, type, text, targetEntity?, promiseId?}，type 只能是 unanswered_question | awaiting_reply | promise_ref | decision_pending | topic_open，text≤40字；`,
      '- ambient：可选 {mood, note}；',
      '- stale_thread_ids：字符串数组，旧 open_threads 中已解决、应删除的 id。',
      '- open_threads 只记「还可以接着聊的具体话题、没答完的问题、约好要做的事」；严禁把相处策略、应对方式、态度规则写进去（例如“以后他再……就……”“只当朋友/按朋友接”“不接梗/顶回/冷处理”“继续撒娇卖萌”），那些不是话头，宁可不写；',
      '只能引用材料中出现的人名/实体；不确定的不要写。没有未了结话头时 open_threads 用空数组。',
    ].join('\n');
  }

  function collectMaterial(st, sceneKey, nowV, cfg, opts = {}) {
    const since = st.last_summarized_at ? Number(st.last_summarized_at) : 0;
    let events = [];
    try {
      events = since
        ? db.prepare('SELECT id, ts, actor_id, actor_name, kind, text FROM events WHERE scene_key = ? AND ts > ? ORDER BY ts DESC LIMIT 40').all(sceneKey, since)
        : db.prepare('SELECT id, ts, actor_id, actor_name, kind, text FROM events WHERE scene_key = ? ORDER BY ts DESC LIMIT 20').all(sceneKey);
    } catch {}
    events = events.slice().reverse();
    let actions = [];
    try {
      actions = since
        ? db.prepare('SELECT id, at, action_type, outcome, content, intent, target_name FROM self_actions WHERE scene_key = ? AND at > ? ORDER BY at DESC LIMIT 30').all(sceneKey, since)
        : db.prepare('SELECT id, at, action_type, outcome, content, intent, target_name FROM self_actions WHERE scene_key = ? ORDER BY at DESC LIMIT 15').all(sceneKey);
    } catch {}
    actions = actions.slice().reverse();

    let promises = [];
    try {
      const rows = db.prepare("SELECT * FROM memories WHERE kind = 'promise' AND status = 'active' LIMIT 200").all();
      promises = rows.map(parseMemoryRow)
        .filter((m) => m.details?.status === 'open' && visibilityAllows(m, { scene: sceneKey, owner: false, cfg: mcFull() }))
        .slice(0, 10);
    } catch {}

    const relationRaw = opts.relationLabel ?? opts.address ?? opts.relationTerms ?? opts.relation ?? '';
    const relation = typeof relationRaw === 'string'
      ? normalizeLine(relationRaw, 60)
      : (relationRaw && typeof relationRaw === 'object' ? normalizeLine(JSON.stringify(relationRaw).slice(0, 80), 80) : '');
    const recent = Array.isArray(st.recent_exchanges) ? st.recent_exchanges : [];

    const lines = [];
    lines.push(`【场景】${sceneKey}`);
    if (relation) lines.push(`【关系层称呼】${relation}`);
    lines.push(`【旧摘要】${normalizeLine(st.summary) || '（无）'}`);
    lines.push('【最近对话摘录】');
    for (const ex of recent.slice(-8)) {
      const who = ex?.role === 'me' ? '我' : normalizeLine(ex?.who || '对方', 16) || '对方';
      lines.push(`- ${who}：${normalizeLine(ex?.text, 80)}`);
    }
    if (events.length) {
      lines.push('【事件】');
      for (const e of events.slice(-30)) {
        lines.push(`- [${e.id}] ${e.actor_name || e.actor_id || '某人'}：${normalizeLine(e.text, 160)}`);
      }
    }
    if (actions.length) {
      lines.push('【出站动作】');
      for (const a of actions.slice(-20)) {
        lines.push(`- [${a.id}] ${a.action_type}(${a.outcome})：${normalizeLine(a.content || a.intent || '', 120)}`);
      }
    }
    if (promises.length) {
      lines.push('【本场景未了结的约定】');
      for (const p of promises) lines.push(`- [${p.id}] ${p.title}：${normalizeLine(p.content, 120)}`);
    }
    if (Array.isArray(st.open_threads) && st.open_threads.length) {
      lines.push('【旧未了结话头】');
      for (const t of st.open_threads) lines.push(`- [${t.id}] ${t.type}：${normalizeLine(t.text, 60)}`);
    }
    const prompt = lines.join('\n');
    const sourceIds = [...new Set([
      ...events.map((e) => e.id),
      ...actions.map((a) => a.id),
      ...recent.map((ex) => ex?.id).filter(Boolean),
      ...(Array.isArray(st.source_event_ids) ? st.source_event_ids : []),
    ].filter(Boolean).map(String))];
    const hasMaterial = !!normalizeLine(st.summary) || recent.length > 0 || events.length > 0 || actions.length > 0 || promises.length > 0;
    return { prompt, inputText: prompt, sourceIds, hasMaterial, relation };
  }

  function parseModelOutput(raw) {
    let value = raw;
    if (raw && typeof raw === 'object' && typeof raw.text === 'string') value = raw.text;
    else if (raw && typeof raw === 'object' && typeof raw.content === 'string') value = raw.content;
    if (value && typeof value === 'object' && !Array.isArray(value)) return { ok: true, value };
    let s = String(value ?? '').trim();
    if (!s) return { ok: false, reason: 'empty_output' };
    s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    const tryParse = (txt) => {
      try {
        const obj = JSON.parse(txt);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
      } catch {}
      return null;
    };
    let obj = tryParse(s);
    if (obj) return { ok: true, value: obj };
    const start = s.indexOf('{');
    const end = s.lastIndexOf('}');
    if (start >= 0 && end > start) {
      obj = tryParse(s.slice(start, end + 1));
      if (obj) return { ok: true, value: obj };
    }
    return { ok: false, reason: 'invalid_json' };
  }

  function validateModelOutput(obj, material, st, nowV, cfg) {
    const summaryMax = Number(cfg.summaryMaxChars) || 160;
    const topicsMax = Math.max(1, Number(cfg.topicsMax) || 3);
    const threadsMax = Math.max(1, Number(cfg.openThreadsMax) || 5);
    if (!isPlainObject(obj)) return { ok: false, reason: 'invalid_schema' };
    if (typeof obj.summary !== 'string') return { ok: false, reason: 'invalid_summary' };
    const summary = normalizeLine(obj.summary);
    if (!summary) return { ok: false, reason: 'empty_summary' };
    if (summary.length > summaryMax) return { ok: false, reason: 'summary_too_long', detail: { length: summary.length, max: summaryMax } };
    const badSummaryNames = ungroundedNames(summary, material.inputText);
    if (badSummaryNames.length) {
      return { ok: false, reason: 'ungrounded_entity', detail: { names: badSummaryNames } };
    }

    const staleIds = new Set(
      (Array.isArray(obj.stale_thread_ids) ? obj.stale_thread_ids : []).map((x) => String(x || '')).filter(Boolean),
    );

    // topics：接受字符串或 {text, lastAt}
    if (obj.topics !== undefined && !Array.isArray(obj.topics)) return { ok: false, reason: 'invalid_topics' };
    const oldTopics = new Map((st.topics || []).map((t) => [String(typeof t === 'string' ? t : t?.text || ''), Number(t?.lastAt ?? t?.last_at ?? 0)]));
    const topics = [];
    for (const raw of Array.isArray(obj.topics) ? obj.topics : []) {
      const text = normalizeLine(typeof raw === 'string' ? raw : (raw?.text ?? ''), 30);
      if (!text) continue;
      if (ungroundedNames(text, material.inputText).length) continue;
      if (topics.some((t) => t.text === text)) continue;
      topics.push({ text, lastAt: oldTopics.get(text) || nowV });
      if (topics.length >= topicsMax) break;
    }

    // open_threads：未提供则沿用旧列表（去掉 stale）；提供了则按输出校验/裁条数
    let threads;
    if (obj.open_threads === undefined) {
      threads = (st.open_threads || []).filter((t) => !staleIds.has(String(t?.id || '')));
    } else {
      if (!Array.isArray(obj.open_threads)) return { ok: false, reason: 'invalid_open_threads' };
      const cleaned = [];
      for (const raw of obj.open_threads) {
        if (!raw || typeof raw !== 'object') continue;
        const type = String(raw.type || '');
        if (!ALLOWED_THREAD_TYPES.has(type)) continue;
        const text = normalizeLine(raw.text, 40);
        if (!text) continue;
        if (raw.id && staleIds.has(String(raw.id))) continue;
        if (ungroundedNames(text, material.inputText).length) continue;
        cleaned.push(raw);
      }
      threads = normalizeThreads(cleaned, { nowV, cfg, existing: st.open_threads || [] }).filter((t) => !staleIds.has(t.id));
      threads = threads.slice(0, threadsMax);
    }

    let ambient = st.ambient || {};
    if (obj.ambient !== undefined) {
      if (isPlainObject(obj.ambient)) {
        ambient = {};
        if (obj.ambient.mood !== undefined) ambient.mood = normalizeLine(obj.ambient.mood, 20);
        if (obj.ambient.note !== undefined) ambient.note = normalizeLine(obj.ambient.note, 80);
      } else if (obj.ambient === null) ambient = {};
      else return { ok: false, reason: 'invalid_ambient' };
    }

    return {
      ok: true,
      value: { summary, topics, open_threads: threads, ambient, stale_thread_ids: [...staleIds] },
    };
  }

  async function maybeSummarize({ sceneKey, now: tNow, force = false, trigger = '', ...rest } = {}) {
    const cfg = wc();
    if (cfg.enabled === false) return { ok: false, reason: 'disabled' };
    const key = String(sceneKey || '');
    if (!key) return { ok: false, reason: 'no_scene' };
    const nowV = Number(tNow ?? nowMs());
    const parsedScene = parseSceneKey(key);
    if (!sceneAllowed(cfg, parsedScene.platform, parsedScene.sceneKind)) return { ok: false, reason: 'scene_disabled' };

    return withSceneLock(key, async () => {
      const st = getState(key);
      if (!st) return { ok: false, reason: 'no_state' };
      const capturedVersion = Number(st.version || 1);
      const capturedEvents = Number(st.events_since_summary || 0);
      const eventsCount = Number(st.events_since_summary || 0);
      const idleMs = nowV - Number(st.last_activity_at || st.last_summarized_at || nowV);
      const idleThreshold = Math.max(0, Number(cfg.idleMinutes ?? 5)) * 60000;
      const countThreshold = Math.max(1, Number(cfg.eventsSinceSummary) || 10);
      const forced = force === true || ['manual', 'force', 'close', 'reset'].includes(String(trigger || ''));
      let autoReason = '';
      if (eventsCount >= countThreshold) autoReason = 'events';
      else if (eventsCount > 0 && idleMs >= idleThreshold) autoReason = 'idle';
      if (!forced && !autoReason) {
        return { ok: false, skipped: true, reason: 'not_triggered', state: st };
      }

      const minIntervalMs = Math.max(0, Number(cfg.minSummaryIntervalMinutes ?? 3)) * 60000;
      if (st.last_summarized_at && (nowV - Number(st.last_summarized_at)) < minIntervalMs) {
        return {
          ok: false, skipped: true, reason: 'rate_limited',
          nextAllowedAt: Number(st.last_summarized_at) + minIntervalMs, state: st,
        };
      }
      if (!llm || typeof llm.complete !== 'function') {
        return { ok: false, skipped: true, reason: 'llm_unavailable', state: st };
      }

      const material = collectMaterial(st, key, nowV, cfg, rest);
      if (!material.hasMaterial) return { ok: false, skipped: true, reason: 'no_material', state: st };

      let raw;
      try {
        raw = await llm.complete({
          system: buildSummaryPrompt(cfg),
          messages: [{ role: 'user', content: material.prompt }],
          temperature: Number(cfg.model?.temperature ?? 0.2),
          maxTokens: 700,
        });
      } catch (e) {
        logger?.warn?.(`工作记忆摘要失败（保留旧摘要）：${e?.message || e}`);
        return { ok: false, reason: 'llm_error', error: String(e?.message || e), state: st };
      }
      const parsed = parseModelOutput(raw);
      if (!parsed.ok) return { ok: false, reason: parsed.reason, state: st };
      const checked = validateModelOutput(parsed.value, material, st, nowV, cfg);
      if (!checked.ok) return { ok: false, reason: checked.reason, detail: checked.detail, state: st };
      const v = checked.value;

      let updatedState;
      let stateChanged = false;
      transaction(db, () => {
        // 在锁内再确认一次状态仍存在，避免并发 clearScene 后写回幽灵行
        const row = rowOf(key);
        if (!row) return;
        if (Number(row.version || 1) !== capturedVersion) {
          stateChanged = true;
          return;
        }
        const currentEvents = Number(row.events_since_summary || 0);
        const remainingEvents = Math.max(0, currentEvents - capturedEvents);
        const materialSourceIds = [...new Set((material.sourceIds || []).map(String))];
        const materialSourceSet = new Set(materialSourceIds);
        const pendingSourceIds = (safeJsonParse(row.source_event_ids_json, []) || [])
          .map(String)
          .filter((id) => id && !materialSourceSet.has(id));
        const mergedSourceIds = [...new Set([...materialSourceIds, ...pendingSourceIds])];
        const updates = {
          summary: v.summary,
          topics_json: toJson(v.topics, []),
          open_threads_json: toJson(v.open_threads, []),
          ambient_json: toJson(v.ambient || {}, {}),
          events_since_summary: remainingEvents,
          last_summarized_at: nowV,
          last_activity_at: Math.max(Number(row.last_activity_at || 0), nowV),
          source_event_ids_json: toJson(mergedSourceIds, []),
          version: Number(row.version || 1) + 1,
          archived: 0,
          updated_at: nowV,
        };
        db.prepare(`UPDATE working_states SET ${Object.keys(updates).map((k) => `${k} = ?`).join(', ')} WHERE scene_key = ?`)
          .run(...Object.values(updates), key);
        updatedState = getState(key);
      });
      if (stateChanged) return { ok: false, skipped: true, reason: 'state_changed', state: getState(key) };
      if (!updatedState) return { ok: false, reason: 'state_removed', state: st };
      return {
        ok: true, updated: true, state: updatedState, summary: updatedState.summary,
        trigger: trigger || (forced ? 'manual' : autoReason),
      };
    });
  }

  // ── 设置页手动维护 ────────────────────────────────────────────────
  function editSummary(sceneKey, patch = {}) {
    const cfg = wc();
    if (cfg.manualEdit === false) return null;
    const key = String(sceneKey || '');
    const row = rowOf(key);
    if (!row) return null;
    const nowV = Number(patch.now ?? nowMs());
    const updates = { updated_at: nowV };
    const existingThreads = safeJsonParse(row.open_threads_json, []);
    if (patch.summary !== undefined) updates.summary = truncateText(normalizeLine(patch.summary), Number(cfg.summaryMaxChars) || 160);
    if (patch.topics !== undefined) {
      const oldTopics = new Map(safeJsonParse(row.topics_json, []).map((t) => [String(typeof t === 'string' ? t : t?.text || ''), Number(t?.lastAt ?? t?.last_at ?? 0)]));
      const topics = [];
      for (const raw of Array.isArray(patch.topics) ? patch.topics : []) {
        const text = normalizeLine(typeof raw === 'string' ? raw : (raw?.text ?? ''), 30);
        if (!text) continue;
        topics.push({ text, lastAt: Number(raw?.lastAt ?? raw?.last_at) || oldTopics.get(text) || nowV });
        if (topics.length >= (Number(cfg.topicsMax) || 3)) break;
      }
      updates.topics_json = toJson(topics, []);
    }
    if (patch.open_threads !== undefined) {
      const threads = Array.isArray(patch.open_threads)
        ? normalizeThreads(patch.open_threads, { nowV, cfg, existing: existingThreads })
        : [];
      updates.open_threads_json = toJson(threads, []);
    }
    if (patch.nextOpening !== undefined) {
      const opening = normalizeLine(patch.nextOpening, 80);
      const kept = existingThreads.filter((t) => t?.type !== 'topic_open');
      const threads = normalizeThreads(
        opening ? [{ id: newId('th'), type: 'topic_open', text: opening, createdAt: nowV, expiresAt: null }, ...kept] : kept,
        { nowV, cfg, existing: existingThreads },
      );
      updates.open_threads_json = toJson(threads, []);
    }
    if (patch.ambient !== undefined && isPlainObject(patch.ambient)) updates.ambient_json = toJson(patch.ambient, {});
    if (patch.recent_exchanges !== undefined || patch.recentExchanges !== undefined) {
      const list = Array.isArray(patch.recent_exchanges) ? patch.recent_exchanges : (Array.isArray(patch.recentExchanges) ? patch.recentExchanges : []);
      const recentTurns = Math.max(1, Number(cfg.recentTurns) || 4);
      const cleaned = list.map((ex) => ({
        at: Number(ex?.at ?? nowV),
        role: ex?.role === 'me' ? 'me' : 'them',
        who: normalizeLine(ex?.who || (ex?.role === 'me' ? '我' : '对方'), 24) || '对方',
        text: normalizeLine(ex?.text, 60),
      })).filter((ex) => ex.text).slice(-recentTurns);
      updates.recent_exchanges_json = toJson(cleaned, []);
    }
    if (Object.keys(updates).length <= 1) return getState(key);
    updates.version = Number(row.version || 1) + 1;
    db.prepare(`UPDATE working_states SET ${Object.keys(updates).map((k) => `${k} = ?`).join(', ')} WHERE scene_key = ?`)
      .run(...Object.values(updates), key);
    return getState(key);
  }

  function clearScene(sceneKey) {
    const r = db.prepare('DELETE FROM working_states WHERE scene_key = ?').run(String(sceneKey || ''));
    return { ok: true, deleted: Number(r.changes || 0) };
  }

  function clearAll() {
    const r = db.prepare('DELETE FROM working_states').run();
    return { ok: true, deleted: Number(r.changes || 0) };
  }

  // ── tick / 调度器 ─────────────────────────────────────────────────
  async function tick({ now: tNow } = {}) {
    const nowV = Number(tNow ?? nowMs());
    const cfg = wc();
    const ttl = applyTtl({ now: nowV });
    const arch = archiveInactive({ now: nowV });
    const summarized = [];
    if (cfg.enabled !== false && llm && typeof llm.complete === 'function') {
      const idleThreshold = Math.max(0, Number(cfg.idleMinutes ?? 5)) * 60000;
      const rows = db.prepare('SELECT scene_key FROM working_states WHERE archived = 0').all();
      for (const r of rows) {
        const st = getState(r.scene_key);
        if (!st || !st.events_since_summary) continue;
        if (nowV - Number(st.last_activity_at || 0) < idleThreshold) continue;
        try {
          const res = await maybeSummarize({ sceneKey: r.scene_key, now: nowV, trigger: 'idle' });
          summarized.push({ sceneKey: r.scene_key, ok: !!res.ok, reason: res.reason || null });
        } catch (e) {
          logger?.warn?.(`工作记忆 tick 摘要异常：${e?.message || e}`);
          summarized.push({ sceneKey: r.scene_key, ok: false, reason: 'exception' });
        }
      }
    }
    return { ok: true, now: nowV, ttl, archived: arch.archived, summarized };
  }

  let schedulerTimer = null;
  function startScheduler({ intervalMs = 60000 } = {}) {
    if (schedulerTimer) return { ok: true, already: true };
    const ms = Math.max(1, Number(intervalMs) || 60000);
    schedulerTimer = setInterval(() => {
      tick({ now: nowMs() }).catch((e) => logger?.warn?.(`工作记忆调度器异常：${e?.message || e}`));
    }, ms);
    if (typeof schedulerTimer.unref === 'function') schedulerTimer.unref();
    return { ok: true, intervalMs: ms };
  }

  function stopScheduler() {
    if (!schedulerTimer) return { ok: true, stopped: false };
    clearInterval(schedulerTimer);
    schedulerTimer = null;
    return { ok: true, stopped: true };
  }

  const service = {
    db, config, logger, llm, memory,
    now: nowMs,
    workingConfig: wc,
    onInboundEvent,
    onSelfAction,
    onCloseConversation,
    composeBlock,
    maybeSummarize,
    applyTtl,
    archiveInactive,
    tick,
    getState,
    listStates,
    editSummary,
    clearScene,
    clearAll,
    startScheduler,
    stop: stopScheduler,
    stopScheduler,
    // 导出供测试/集成使用的纯工具
    _internals: { parseSceneKey, parseStateRow, threadActiveIn, findPersonCandidates, ungroundedNames, renderNormal, renderReset },
  };
  return service;
}

/** 挂载到 memory 服务：memory.working = 工作记忆服务。不包装原方法（集成层在 appendEvent 后调用 onInboundEvent 等）。 */
export function installWorkingMemory(memory, existing = null) {
  if (!memory || !memory.db) throw new Error('installWorkingMemory 需要 memory 服务（含 db）');
  const svc = existing || createWorkingMemoryService({
    db: memory.db,
    config: memory.config,
    logger: memory.logger,
    now: memory.now,
    llm: memory.llm,
    memory,
  });
  memory.working = svc;
  return svc;
}
