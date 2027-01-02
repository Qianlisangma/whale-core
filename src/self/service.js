// 自我层（数字生命）服务：身份档案 / 内在状态 / 心愿单 / 夜间自省 / 注入块。
// 生命周期：经历 → 夜间自省 → 改写自我·心情·心愿 → 第二天带着这些生活 → 新的经历。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { transaction } from '../db.js';
import { formatDateTime, truncateText } from '../util.js';
import { normalizeSelfSettings } from './defaults.js';
import { ensureSelfSchema } from './schema.js';
import {
  EDITABLE_SECTIONS, composeBlockText, composeWakeBlock, composePublicBlock,
  REFLECT_SYSTEM_PROMPT, BOOTSTRAP_TASK_PROMPT,
} from './prompt.js';
import { parseModelJson, validateReflection } from './reflect.js';
import {
  todayInZone, addDays, parseDateKey, zonedTimeToMs, nextScheduledMs, scheduledMsForDate,
} from '../diary/time.js';

function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, Math.max(0, Number(ms) || 0)); });
}

function oneLine(v) {
  return String(v ?? '').replace(/\s+/g, ' ').trim();
}

function parseJsonArray(v) {
  try {
    const x = JSON.parse(String(v ?? '[]'));
    return Array.isArray(x) ? x : [];
  } catch { return []; }
}

function parseJsonObject(v) {
  try {
    const x = JSON.parse(String(v ?? '{}'));
    return x && typeof x === 'object' && !Array.isArray(x) ? x : {};
  } catch { return {}; }
}

function dayRangeMs(day, timeZone) {
  const p = parseDateKey(day);
  const start = zonedTimeToMs({ ...p, hour: 0, minute: 0, second: 0 }, timeZone);
  const np = parseDateKey(addDays(day, 1));
  const end = zonedTimeToMs({ ...np, hour: 0, minute: 0, second: 0 }, timeZone);
  return { start, end };
}

function stripCodeFence(text) {
  let s = String(text ?? '').trim();
  const fence = /^```(?:markdown|md)?\s*\n?([\s\S]*?)```$/i.exec(s);
  if (fence) s = fence[1].trim();
  return s;
}

/** 用 after 替换《我是谁》里某一段（同名二级标题）的正文。 */
function setSection(content, section, after) {
  const src = String(content ?? '').replace(/\r/g, '');
  const lines = src.split('\n');
  const isHeading = (l) => /^#{1,3}\s+/.test(l.trim());
  const titleOf = (l) => l.trim().replace(/^#{1,3}\s+/, '').trim();
  const idx = lines.findIndex((l) => isHeading(l) && titleOf(l) === section);
  if (idx === -1) {
    const base = src.trim();
    return `${base ? `${base}\n\n` : ''}## ${section}\n${after}`.trim();
  }
  let end = lines.length;
  for (let i = idx + 1; i < lines.length; i += 1) {
    if (isHeading(lines[i])) { end = i; break; }
  }
  const out = [...lines.slice(0, idx + 1), after, '', ...lines.slice(end)].join('\n');
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

/** 在“我改过什么”里追加一行流水（只保留最近 3 条）。 */
function appendChangeLog(content, line) {
  const lines = String(content ?? '').replace(/\r/g, '').split('\n');
  const isHeading = (l) => /^#{1,3}\s+/.test(l.trim());
  const titleOf = (l) => l.trim().replace(/^#{1,3}\s+/, '').trim();
  const idx = lines.findIndex((l) => isHeading(l) && titleOf(l) === '我改过什么');
  if (idx === -1) {
    return `${String(content ?? '').trim()}\n\n## 我改过什么\n- ${line}`.trim();
  }
  let end = lines.length;
  for (let i = idx + 1; i < lines.length; i += 1) {
    if (isHeading(lines[i])) { end = i; break; }
  }
  const existing = lines.slice(idx + 1, end).map((l) => l.trim())
    .filter((l) => l && !/^[（(]?还没有[）)]?$/.test(l))
    .map((l) => (l.startsWith('- ') ? l : `- ${l}`));
  existing.push(`- ${line}`);
  const kept = existing.slice(-3);
  const out = [...lines.slice(0, idx + 1), ...kept, '', ...lines.slice(end)].join('\n');
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

function isExternalScene(sceneKey) {
  return /^(qq:|qzone:|bili:)/.test(String(sceneKey || ''));
}

/**
 * @param {object} deps
 * @param {import('node:sqlite').DatabaseSync} deps.db
 * @param {object} deps.config 根配置（读取 config.self / config.diary）
 * @param {object|null} [deps.llm] { complete(payload) }
 * @param {Function} [deps.now]
 * @param {object|null} [deps.logger]
 * @param {object|null} [deps.memory] 只用 listEvents / listSelfActions
 * @param {object|null} [deps.persona] 只用 composeGrowth
 * @param {object|null} [deps.paths] { diaryDir, roleDir }
 * @param {Function|null} [deps.getPersonaCore]
 */
export function createSelfService({
  db, config, llm = null, now = () => Date.now(), logger = null,
  memory = null, persona = null, paths = null, getPersonaCore = null, retryDelayMs = 250,
} = {}) {
  if (!db) throw new Error('createSelfService 需要 db');
  ensureSelfSchema(db);

  const clock = () => {
    const n = Number(typeof now === 'function' ? now() : now);
    return Number.isFinite(n) ? n : Date.now();
  };

  function log(level, message) {
    try {
      const fn = logger && typeof logger[level] === 'function' ? logger[level] : null;
      if (fn) fn.call(logger, `[self] ${message}`);
    } catch { /* 日志失败不影响主流程 */ }
  }

  function settings() {
    const raw = config && typeof config === 'object' ? config.self : undefined;
    return normalizeSelfSettings(raw || {});
  }

  function resolveNow(explicit) {
    if (explicit !== undefined && explicit !== null) {
      const n = Number(explicit);
      if (Number.isFinite(n)) return n;
    }
    return clock();
  }

  // ── 关怀档案：《我是谁》 ──────────────────────────────────────────────

  function getProfile() {
    const row = db.prepare('SELECT content, version, updated_at, updated_by FROM self_profile WHERE id = 1').get();
    if (!row) return null;
    return {
      content: String(row.content || ''),
      version: Number(row.version) || 0,
      updatedAt: Number(row.updated_at) || 0,
      updatedBy: row.updated_by || 'self',
    };
  }

  function getProfileText() {
    return getProfile()?.content || '';
  }

  function listVersions(limit = 20) {
    const rows = db.prepare('SELECT version, content, section, reason, evidence_json, created_at FROM self_profile_versions ORDER BY version DESC LIMIT ?').all(Math.max(1, Math.min(200, Number(limit) || 20)));
    return rows.map((r) => ({
      version: Number(r.version) || 0,
      content: String(r.content || ''),
      section: String(r.section || ''),
      reason: String(r.reason || ''),
      evidence: parseJsonArray(r.evidence_json),
      createdAt: Number(r.created_at) || 0,
    }));
  }

  function insertProfileVersion(content, { version, section = '', reason = '', evidence = [], now: t }) {
    db.prepare('INSERT INTO self_profile_versions(version, content, section, reason, evidence_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(version, content, section, reason, JSON.stringify(evidence || []), t);
  }

  function saveProfileRow(content, { version, now: t, updatedBy = 'self' }) {
    db.prepare(`INSERT INTO self_profile(id, content, version, updated_at, updated_by) VALUES (1, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET content = excluded.content, version = excluded.version,
        updated_at = excluded.updated_at, updated_by = excluded.updated_by`).run(content, version, t, updatedBy);
  }

  /** 清掉当前档案与版本历史（仅管理端“重新生成初版”用；平时不调用）。 */
  function resetProfile() {
    return transaction(db, () => {
      db.prepare('DELETE FROM self_profile').run();
      db.prepare('DELETE FROM self_profile_versions').run();
      return { ok: true };
    });
  }

  /** 初版《我是谁》：只在她还没有档案时由她自己写（bootstrap）。 */
  async function ensureBootstrap({ now: nowOpt, useDiary } = {}) {
    const s = settings();
    const t = resolveNow(nowOpt);
    if (!s.enabled) return { ok: false, skipped: true, reason: 'disabled' };
    if (getProfile()) return { ok: false, skipped: true, reason: 'exists' };
    if (s.dryRun) return { ok: false, skipped: true, reason: 'dry_run' };
    if (!llm || typeof llm.complete !== 'function') return { ok: false, skipped: true, reason: 'llm_unavailable' };

    // 人格卡放进 system 最前面（和真实聊天时一样），任务说明接在后面；
    // 用户消息只放素材（口吻样本、成长层、经历、日记）。
    const card = String(typeof getPersonaCore === 'function' ? (getPersonaCore() || '') : '').trim();
    const mats = await buildBootstrapMaterials(s, t, { useDiary });
    const system = card ? `${card}\n\n${BOOTSTRAP_TASK_PROMPT}` : BOOTSTRAP_TASK_PROMPT;
    const r = await completeLlm({ system, messages: [{ role: 'user', content: mats.text }], temperature: 0.9, maxTokens: 1800 }, s);
    const content = normalizeProfileText(r.text, s.reflect.profileMaxChars);
    if (!content || !/##\s*我是什么/.test(content)) throw new Error('bootstrap 输出缺少五段结构');
    const out = transaction(db, () => {
      if (getProfile()) return { ok: false, skipped: true, reason: 'exists' };
      insertProfileVersion(content, { version: 1, section: 'bootstrap', reason: '第一版《我是谁》', evidence: [], now: t });
      saveProfileRow(content, { version: 1, now: t });
      return { ok: true, version: 1, contentLength: content.length, cardChars: card.length, voiceSamples: mats.voiceSamples, materialsChars: mats.text.length };
    });
    if (out && out.ok) log('info', `初版《我是谁》已生成（v${out.version}，${out.contentLength} 字；system 注入人格卡 ${out.cardChars} 字、口吻样本 ${out.voiceSamples} 条）`);
    return out;
  }

  function normalizeProfileText(text, maxChars) {
    let s = stripCodeFence(text).trim();
    if (!s) return '';
    if (s.length > maxChars) s = `${s.slice(0, Math.max(0, maxChars - 1))}…`;
    return s;
  }

  function validateRevision(rev, { now: t, s, ids = null }) {
    const section = String(rev?.section ?? '').trim();
    if (!EDITABLE_SECTIONS.includes(section)) return { ok: false, reason: 'bad_section' };
    const afterRaw = oneLine(rev?.after);
    const afterMax = s.reflect.revisionAfterMaxChars;
    if (!afterRaw) return { ok: false, reason: 'empty_after' };
    if (afterRaw.length > afterMax) return { ok: false, reason: 'after_too_long' };
    const reason = oneLine(rev?.reason).slice(0, 60);
    if (reason.length < 2) return { ok: false, reason: 'empty_reason' };
    const evidence = (Array.isArray(rev?.evidence) ? rev.evidence : [])
      .map((e) => oneLine(e).replace(/^[[【(（]+|[\]】)）]+$/g, '')).filter(Boolean).slice(0, 8);
    if (!evidence.length) return { ok: false, reason: 'no_evidence' };
    if (ids && evidence.some((id) => !ids.has(id))) return { ok: false, reason: 'unknown_evidence' };

    const dayMs = 86400e3;
    const lastRow = db.prepare('SELECT created_at FROM self_profile_versions ORDER BY version DESC LIMIT 1').get();
    const last = lastRow ? Number(lastRow.created_at) || 0 : 0;
    const revCd = s.reflect.revisionCooldownDays * dayMs;
    if (revCd > 0 && last > 0 && t - last < revCd) return { ok: false, reason: 'revision_cooldown' };
    const secRow = db.prepare('SELECT MAX(created_at) AS m FROM self_profile_versions WHERE section = ?').get(section);
    const secLast = secRow ? Number(secRow.m) || 0 : 0;
    const secCd = s.reflect.sectionCooldownDays * dayMs;
    if (secCd > 0 && secLast > 0 && t - secLast < secCd) return { ok: false, reason: 'section_cooldown' };
    return { ok: true, section, after: afterRaw, reason, evidence };
  }

  /** 写入一次修订（版本 +1，旧版全文仍在 versions 里）。 */
  function reviseProfile(rev, { now: nowOpt } = {}) {
    const s = settings();
    const t = resolveNow(nowOpt);
    return transaction(db, () => {
      const v = validateRevision(rev, { now: t, s });
      if (!v.ok) return { ok: false, reason: v.reason };
      const cur = getProfile();
      if (!cur) return { ok: false, reason: 'no_profile' };
      let content = setSection(cur.content, v.section, v.after);
      const day = todayInZone(t, s.reflect.timeZone);
      content = appendChangeLog(content, `${day} 改了「${v.section}」：${v.reason}`);
      if (content.length > s.reflect.profileMaxChars) return { ok: false, reason: 'profile_too_long' };
      const version = cur.version + 1;
      insertProfileVersion(content, { version, section: v.section, reason: v.reason, evidence: v.evidence, now: t });
      saveProfileRow(content, { version, now: t });
      return { ok: true, version };
    });
  }

  // ── 内在状态 ───────────────────────────────────────────────────────────

  function getState(nowOpt) {
    const t = resolveNow(nowOpt);
    const out = {
      mood: '', moodWhy: '', moodAt: 0, moodExpiresAt: 0, moodHoursLeft: 0,
      energy: 0.5, focus: [], unsent: [], lastNight: null, lastWakeAt: 0, updatedAt: 0,
    };
    const row = db.prepare('SELECT * FROM self_state WHERE id = 1').get();
    if (!row) return out;
    if (row.mood && Number(row.mood_expires_at) > t) {
      out.mood = String(row.mood);
      out.moodWhy = String(row.mood_why || '');
      out.moodAt = Number(row.mood_at) || 0;
      out.moodExpiresAt = Number(row.mood_expires_at) || 0;
      out.moodHoursLeft = Math.max(1, Math.round((out.moodExpiresAt - t) / 3600e3));
    }
    const e0 = Number(row.energy);
    if (Number.isFinite(e0)) {
      const at = Number(row.energy_at) || t;
      const dt = Math.max(0, t - at);
      const halfLives = dt / (12 * 3600e3);
      const v = 0.5 + (e0 - 0.5) * Math.pow(0.5, halfLives);
      out.energy = Math.min(1, Math.max(0, v));
    }
    out.focus = parseJsonArray(row.focus_json).map((x) => (typeof x === 'string' ? x : x?.text || '')).filter(Boolean);
    out.unsent = parseJsonArray(row.unsent_json).filter((x) => x && x.text);
    out.lastWakeAt = Number(row.last_wake_at) || 0;
    const ln = parseJsonObject(row.last_night_json);
    if (ln && ln.day) out.lastNight = ln;
    out.updatedAt = Number(row.updated_at) || 0;
    return out;
  }

  function latestUnsent() {
    const st = getState();
    return st.unsent.length ? st.unsent[0] : null;
  }

  function shouldWake(nowOpt) {
    const t = resolveNow(nowOpt);
    const s = settings();
    const row = db.prepare('SELECT last_wake_at FROM self_state WHERE id = 1').get();
    const last = row ? Number(row.last_wake_at) || 0 : 0;
    if (!last) return true;
    return t - last >= s.wakeGapHours * 3600e3;
  }

  function touchWake(nowOpt) {
    const t = resolveNow(nowOpt);
    db.prepare(`INSERT INTO self_state(id, last_wake_at, updated_at) VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET last_wake_at = excluded.last_wake_at, updated_at = excluded.updated_at`).run(t, t);
  }

  // ── 心愿单 / 拒绝记录 ──────────────────────────────────────────────────

  function mapIntention(row) {
    return {
      id: Number(row.id),
      title: String(row.title || ''),
      why: String(row.why || ''),
      origin: String(row.origin || 'own'),
      status: String(row.status || 'open'),
      createdAt: Number(row.created_at) || 0,
      updatedAt: Number(row.updated_at) || 0,
      closedAt: Number(row.closed_at) || 0,
      closeReason: String(row.close_reason || ''),
    };
  }

  function listIntentions({ status = null, limit = 20 } = {}) {
    const rows = db.prepare('SELECT * FROM self_intentions ORDER BY updated_at DESC, id DESC LIMIT ?').all(200);
    const items = rows.map(mapIntention);
    if (!status) return items.slice(0, Math.max(1, Number(limit) || 20));
    const wanted = Array.isArray(status) ? status : [status];
    return items.filter((i) => wanted.includes(i.status)).slice(0, Math.max(1, Number(limit) || 20));
  }

  function applyIntentionOp(op, { now: t, s }) {
    const row = op.id ? db.prepare('SELECT * FROM self_intentions WHERE id = ?').get(Number(op.id) || op.id) : null;
    const active = ['open', 'doing'];
    if (op.op === 'add') {
      if (listIntentions({ status: active }).length >= s.reflect.intentionsActiveMax) {
        return { ok: false, op: 'add', reason: 'active_cap' };
      }
      const res = db.prepare('INSERT INTO self_intentions(title, why, origin, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(op.title, op.why || '', 'own', 'open', t, t);
      return { ok: true, op: 'add', id: Number(res.lastInsertRowid) };
    }
    if (op.op === 'update') {
      if (!row || !active.includes(row.status)) return { ok: false, op: 'update', reason: 'not_found' };
      const title = op.title || row.title;
      const why = op.why || row.why || '';
      const status = op.status === 'doing' ? 'doing' : (op.status === 'open' ? 'open' : row.status);
      db.prepare('UPDATE self_intentions SET title = ?, why = ?, status = ?, updated_at = ? WHERE id = ?').run(title, why, status, t, row.id);
      return { ok: true, op: 'update', id: Number(row.id) };
    }
    if (op.op === 'close') {
      if (!row || !active.includes(row.status)) return { ok: false, op: 'close', reason: 'not_found' };
      const st = op.status === 'dropped' ? 'dropped' : 'done';
      db.prepare('UPDATE self_intentions SET status = ?, closed_at = ?, close_reason = ?, updated_at = ? WHERE id = ?').run(st, t, op.why || '', t, row.id);
      return { ok: true, op: 'close', id: Number(row.id), status: st };
    }
    return { ok: false, op: op.op, reason: 'bad_op' };
  }

  function listDeclines(limit = 20) {
    return db.prepare('SELECT id, what, why, at FROM self_declines ORDER BY at DESC, id DESC LIMIT ?').all(Math.max(1, Math.min(100, Number(limit) || 20)))
      .map((r) => ({ id: Number(r.id), what: String(r.what || ''), why: String(r.why || ''), at: Number(r.at) || 0 }));
  }

  // ── 自省运行记录 ───────────────────────────────────────────────────────

  function getRun(day) {
    const row = db.prepare('SELECT * FROM self_reflect_runs WHERE day = ?').get(String(day));
    if (!row) return null;
    return {
      day: String(row.day), status: String(row.status || ''), trigger: String(row.trigger || ''),
      output: String(row.output_json || ''), applied: Number(row.applied) || 0,
      error: String(row.error || ''), createdAt: Number(row.created_at) || 0,
    };
  }

  function hasReflectRun(day) {
    return getRun(day)?.status === 'ok';
  }

  /** 最近几次自省的摘要（给侧栏面板用）：ok 的输出解析成对象，failed 的保留 error。 */
  function listRuns(limit = 14) {
    const rows = db.prepare('SELECT day, status, trigger, output_json, applied, error, created_at FROM self_reflect_runs ORDER BY day DESC LIMIT ?')
      .all(Math.max(1, Math.min(60, Number(limit) || 14)));
    return rows.map((r) => {
      let output = null;
      if (r.output_json) { try { output = JSON.parse(r.output_json); } catch { output = null; } }
      return {
        day: String(r.day), status: String(r.status || ''), trigger: String(r.trigger || ''),
        applied: Number(r.applied) || 0, error: String(r.error || ''),
        createdAt: Number(r.created_at) || 0, output,
      };
    });
  }

  function saveRun({ day, status, trigger = '', output_json = '', applied = 0, error = '', created_at = 0 }) {
    db.prepare(`INSERT INTO self_reflect_runs(day, status, trigger, output_json, applied, error, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(day) DO UPDATE SET
        status = excluded.status, trigger = excluded.trigger, output_json = excluded.output_json,
        applied = excluded.applied, error = excluded.error, created_at = excluded.created_at
      WHERE self_reflect_runs.status <> 'ok' OR excluded.status = 'ok'`).run(
      String(day), String(status), String(trigger || ''), String(output_json || ''), applied ? 1 : 0, String(error || ''), Number(created_at) || 0,
    );
  }

  // ── 素材组装（只读）────────────────────────────────────────────────────

  function diaryDir() {
    const raw = config && config.diary && typeof config.diary.dir === 'string' ? config.diary.dir.trim() : '';
    if (raw) {
      try {
        const expanded = raw.startsWith('~') ? path.join(os.homedir(), raw.slice(1)) : raw;
        return path.resolve(expanded);
      } catch { return raw; }
    }
    return paths && paths.diaryDir ? paths.diaryDir : '';
  }

  function readDiaryText(day) {
    try {
      const dir = diaryDir();
      if (!dir) return '';
      const file = path.join(dir, `${day}.txt`);
      if (!fs.existsSync(file)) return '';
      return String(fs.readFileSync(file, 'utf8') || '').trim();
    } catch { return ''; }
  }

  function biliWatchLines(day, timeZone, start, end) {
    try {
      const file = paths && paths.roleDir ? path.join(paths.roleDir, 'bili', 'watch-history.jsonl') : '';
      if (!file || !fs.existsSync(file)) return [];
      const lines = String(fs.readFileSync(file, 'utf8') || '').split('\n').filter(Boolean);
      const out = [];
      for (const line of lines) {
        let rec = null;
        try { rec = JSON.parse(line); } catch { continue; }
        if (!rec || !rec.title) continue;
        const ms = Date.parse(rec.at || '');
        if (!Number.isFinite(ms) || ms < start || ms >= end) continue;
        const score = typeof rec.score === 'number' ? `，自己打了 ${rec.score} 分` : '';
        out.push(`- 《${truncateText(String(rec.title), 40)}》${rec.up ? `（UP：${truncateText(String(rec.up), 20)}）` : ''}${score}`);
      }
      return out.slice(-20);
    } catch { return []; }
  }

  async function buildReflectionMaterials(day, s, t) {
    const tz = s.reflect.timeZone;
    const { start, end } = dayRangeMs(day, tz);
    const sections = [];
    const ids = new Set();

    const profileText = getProfileText();
    sections.push(`【你现在的《我是谁》】\n${profileText || '（还没有写过）'}`);

    const st = getState(t);
    const bits = [];
    if (st.mood) bits.push(`心情：${st.mood}${st.moodWhy ? `（${st.moodWhy}）` : ''}`);
    if (st.focus.length) bits.push(`心事：${st.focus.join('；')}`);
    const intents = listIntentions({ status: ['open', 'doing'] });
    if (intents.length) bits.push(`心愿单：${intents.map((i) => `#${i.id}「${i.title}」${i.why ? `（${i.why}）` : ''}［${i.status}］`).join('；')}`);
    sections.push(`【你此刻的状态】\n${bits.length ? bits.join('\n') : '（还没有记录）'}`);

    // 今天的事件（带编号，可供 evidence 引用）
    try {
      const evs = memory && typeof memory.listEvents === 'function'
        ? memory.listEvents({ since: start, until: end - 1, limit: 60 }) : [];
      const list = Array.isArray(evs) ? evs.slice().reverse() : [];
      const lines = [];
      for (const e of list) {
        if (!e) continue;
        const id = `e${e.id ?? lines.length}`;
        ids.add(id);
        const tm = formatDateTime(e.ts ?? e.at ?? start, tz).slice(11, 16);
        const who = e.actor_name || e.actor_id || '某人';
        lines.push(`[${id}] ${tm} ${who}：${truncateText(oneLine(e.text), 120)}`);
      }
      if (lines.length) sections.push(`【今天的聊天与发生的事（方括号里的编号就是 evidence 可用的编号）】\n${lines.join('\n')}`);
    } catch { /* 素材缺失不致命 */ }

    // 今天自己做过的事
    try {
      const acts = memory && typeof memory.listSelfActions === 'function'
        ? memory.listSelfActions({ since: start, until: end - 1, limit: 40 }) : [];
      const list = Array.isArray(acts) ? acts : [];
      const lines = [];
      for (const a of list) {
        if (!a) continue;
        const id = `a${a.id ?? lines.length}`;
        ids.add(id);
        const tm = formatDateTime(a.at ?? start, tz).slice(11, 16);
        const outcome = a.outcome || '';
        const intent = a.intent ? `｜意图：${truncateText(oneLine(a.intent), 60)}` : '';
        lines.push(`[${id}] ${tm} ${a.action_type || '动作'}（${outcome}）：${truncateText(oneLine(a.content), 100)}${intent}`);
      }
      if (lines.length) sections.push(`【今天你自己做过的事】\n${lines.join('\n')}`);
    } catch { /* ignore */ }

    // 成长层
    try {
      const growth = persona && typeof persona.composeGrowth === 'function' ? await persona.composeGrowth() : '';
      if (growth && String(growth).trim()) sections.push(`【你最近长出来的小变化（成长层）】\n${String(growth).trim().slice(0, 600)}`);
    } catch { /* ignore */ }

    // 她今晚写的日记（日记目前有 bug，默认不读；修好后 reflect.useDiary=true 恢复）
    if (s.reflect.useDiary === true) {
      try {
        const diary = readDiaryText(day);
        if (diary) sections.push(`【你今晚写的日记（你自己的话）】\n${diary.slice(0, 1200)}`);
      } catch { /* ignore */ }
    }

    // 今天看过的视频
    try {
      const wl = biliWatchLines(day, tz, start, end);
      if (wl.length) sections.push(`【你今天看过的视频】\n${wl.join('\n')}`);
    } catch { /* ignore */ }

    // 上一次自省的记录
    if (st.lastNight && st.lastNight.day && st.lastNight.day !== day) {
      const ln = st.lastNight;
      sections.push(`【上一次自省（${ln.day}）】\n心情：${ln.mood || '（无）'}；明天想做：${ln.tomorrow || '（无）'}`);
    }

    const text = sections.join('\n\n');
    const cap = s.reflect.materialsMaxChars;
    return { text: text.length > cap ? `${text.slice(0, Math.max(0, cap - 1))}…` : text, ids, truncated: text.length > cap };
  }

  async function buildBootstrapMaterials(s, t, opts = {}) {
    const useDiary = opts.useDiary !== undefined ? opts.useDiary === true : s.reflect.useDiary === true;
    const parts = [];
    let voiceSamples = 0;
    // 她最近真正说过的话：最可靠的口吻样本（不依赖日记、不是人设卡里的示例）
    try {
      const acts = memory && typeof memory.listSelfActions === 'function' ? memory.listSelfActions({ limit: 80 }) : [];
      const list = Array.isArray(acts) ? acts : [];
      const lines = [];
      for (const a of list) {
        if (!a) continue;
        if (String(a.action_type || '') !== 'send_message') continue;
        if (String(a.outcome || '') !== 'ok') continue;
        const txt = truncateText(oneLine(a.content), 60);
        if (!txt || txt.length < 2) continue;
        lines.push(`- ${txt}`);
        if (lines.length >= 16) break;
      }
      if (lines.length) {
        voiceSamples = lines.length;
        parts.push(`【你最近真的说过的话（照这个口气写；这是你自己的声音）】\n${lines.join('\n')}`);
      }
    } catch { /* ignore */ }
    // 日记作为口气样本（默认算；可用 useDiary:false 对某一次生成临时关闭；日记有 bug 时这么关）
    if (useDiary) {
      try {
        const dir = diaryDir();
        if (dir && fs.existsSync(dir)) {
          const files = fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.txt$/.test(f)).sort().reverse().slice(0, 2);
          for (const f of files) {
            try {
              const txt = String(fs.readFileSync(path.join(dir, f), 'utf8') || '').trim();
              if (txt) parts.push(`【你最近写过的日记（${f.slice(0, 10)}）——照这个口气写，不要写成作文】\n${txt.slice(0, 900)}`);
            } catch { /* ignore */ }
          }
        }
      } catch { /* ignore */ }
    }
    try {
      const growth = persona && typeof persona.composeGrowth === 'function' ? await persona.composeGrowth() : '';
      if (growth && String(growth).trim()) parts.push(`【你长出来的小变化（成长层）】\n${String(growth).trim().slice(0, 600)}`);
    } catch { /* ignore */ }
    try {
      const tz = s.reflect.timeZone;
      const since = t - 7 * 86400e3;
      const evs = memory && typeof memory.listEvents === 'function' ? memory.listEvents({ since, limit: 40 }) : [];
      const list = Array.isArray(evs) ? evs.slice().reverse() : [];
      if (list.length) {
        const lines = list.map((e) => `- ${formatDateTime(e.ts ?? e.at ?? t, tz).slice(5, 16)} ${e.actor_name || e.actor_id || '某人'}：${truncateText(oneLine(e.text), 80)}`);
        parts.push(`【最近几天的经历（节选）】\n${lines.join('\n')}`);
      }
    } catch { /* ignore */ }
    if (!parts.length) parts.push('（没有可用的材料，就按你此刻真切的写。）');
    return { text: parts.join('\n\n'), voiceSamples };
  }

  // ── 模型调用 ───────────────────────────────────────────────────────────

  async function completeLlm(payload, s) {
    if (!llm || typeof llm.complete !== 'function') throw new Error('llm_unavailable');
    const retries = Math.max(0, Number(s.reflect.retries) || 0);
    let lastErr = null;
    for (let i = 0; i <= retries; i += 1) {
      try {
        const params = {
          system: payload.system,
          messages: payload.messages,
          temperature: payload.temperature !== undefined ? payload.temperature : s.reflect.temperature,
        };
        const maxTokens = payload.maxTokens !== undefined ? payload.maxTokens : s.reflect.maxTokens;
        if (maxTokens > 0) params.maxTokens = maxTokens;
        if (s.reflect.model) params.model = s.reflect.model;
        if (s.reflect.provider) params.provider = s.reflect.provider;
        const res = await llm.complete(params);
        let text = '';
        let finishReason = '';
        if (typeof res === 'string') text = res;
        else if (res && typeof res === 'object') {
          text = typeof res.text === 'string' ? res.text : (typeof res.content === 'string' ? res.content : '');
          finishReason = String(res.finishReason ?? res.finish_reason ?? '');
        }
        if (!String(text || '').trim()) throw new Error(`empty_output${finishReason ? `:${finishReason}` : ''}`);
        return { text, finishReason };
      } catch (e) {
        lastErr = e;
        if (i < retries && retryDelayMs > 0) await sleep(retryDelayMs * (i + 1));
      }
    }
    throw lastErr || new Error('llm_error');
  }

  function buildReflectContext({ s, t, ids }) {
    const active = listIntentions({ status: ['open', 'doing'] });
    const all = listIntentions({});
    const lastRow = db.prepare('SELECT created_at FROM self_profile_versions ORDER BY version DESC LIMIT 1').get();
    const secRows = db.prepare('SELECT section, MAX(created_at) AS m FROM self_profile_versions GROUP BY section').all();
    const sectionLastAt = {};
    for (const r of secRows) sectionLastAt[String(r.section || '')] = Number(r.m) || 0;
    return {
      cfg: s.reflect,
      now: t,
      day: '',
      ids,
      lastRevisionAt: lastRow ? Number(lastRow.created_at) || 0 : 0,
      sectionLastAt,
      activeIntentions: active,
      intentionIds: new Set(all.map((i) => String(i.id))),
    };
  }

  // ── 自省落库 ───────────────────────────────────────────────────────────

  function applyReflection(norm, { day, now: nowOpt, dryRun = false, trigger = 'schedule', dropped = [] } = {}) {
    const t = resolveNow(nowOpt);
    if (dryRun) {
      saveRun({ day, status: 'ok', trigger, output_json: JSON.stringify(norm), applied: 0, error: '', created_at: t });
      return { ok: true, applied: false, dryRun: true, dropped, revision: null, intentions: [] };
    }
    return transaction(db, () => {
      const s = settings();

      let revision = null;
      if (norm.self_revision) {
        const v = validateRevision(norm.self_revision, { now: t, s });
        if (v.ok) {
          const cur = getProfile();
          if (cur) {
            let content = setSection(cur.content, v.section, v.after);
            const d = todayInZone(t, s.reflect.timeZone);
            content = appendChangeLog(content, `${d} 改了「${v.section}」：${v.reason}`);
            if (content.length <= s.reflect.profileMaxChars) {
              const version = cur.version + 1;
              insertProfileVersion(content, { version, section: v.section, reason: v.reason, evidence: v.evidence, now: t });
              saveProfileRow(content, { version, now: t });
              revision = { ok: true, version };
            } else {
              revision = { ok: false, reason: 'profile_too_long' };
            }
          }
        } else {
          revision = v;
        }
      }

      const prev = db.prepare('SELECT * FROM self_state WHERE id = 1').get() || null;
      let mood = prev ? String(prev.mood || '') : '';
      let moodWhy = prev ? String(prev.mood_why || '') : '';
      let moodAt = prev ? Number(prev.mood_at) || 0 : 0;
      let moodExp = prev ? Number(prev.mood_expires_at) || 0 : 0;
      if (norm.mood) {
        mood = norm.mood;
        moodWhy = norm.mood_why || '';
        moodAt = t;
        moodExp = t + (norm.mood_hours || 12) * 3600e3;
      }
      let energy = prev ? Number(prev.energy) : 0.5;
      let energyAt = prev ? Number(prev.energy_at) || 0 : 0;
      if (typeof norm.energy === 'number') { energy = norm.energy; energyAt = t; }

      let unsent = parseJsonArray(prev?.unsent_json).filter((x) => x && x.text && (t - Number(x.since || 0)) < 48 * 3600e3);
      if (norm.unsent) unsent = [{ text: norm.unsent, since: t }];

      const focus = Array.isArray(norm.focus) ? norm.focus : [];
      const activeMood = mood && moodExp > t ? mood : '';
      const activeWhy = mood && moodExp > t ? moodWhy : '';
      const lastNight = JSON.stringify({
        day, mood: activeMood, mood_why: activeWhy, focus, tomorrow: norm.tomorrow || '', at: t,
      });

      if (prev) {
        db.prepare(`UPDATE self_state SET mood = ?, mood_why = ?, mood_at = ?, mood_expires_at = ?, energy = ?, energy_at = ?,
          focus_json = ?, unsent_json = ?, last_night_json = ?, updated_at = ? WHERE id = 1`)
          .run(mood, moodWhy, moodAt, moodExp, energy, energyAt, JSON.stringify(focus), JSON.stringify(unsent), lastNight, t);
      } else {
        db.prepare(`INSERT INTO self_state(id, mood, mood_why, mood_at, mood_expires_at, energy, energy_at, focus_json, unsent_json, last_night_json, last_wake_at, updated_at)
          VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`)
          .run(mood, moodWhy, moodAt, moodExp, energy, energyAt, JSON.stringify(focus), JSON.stringify(unsent), lastNight, t);
      }

      const intentsResult = [];
      for (const op of Array.isArray(norm.intentions) ? norm.intentions : []) {
        intentsResult.push(applyIntentionOp(op, { now: t, s }));
      }
      for (const d of Array.isArray(norm.declines) ? norm.declines : []) {
        try { db.prepare('INSERT INTO self_declines(what, why, at) VALUES (?, ?, ?)').run(d.what, d.why || '', t); } catch { /* ignore */ }
      }

      saveRun({ day, status: 'ok', trigger, output_json: JSON.stringify(norm), applied: 1, error: '', created_at: t });
      return { ok: true, applied: true, dryRun: false, dropped, revision, intentions: intentsResult };
    });
  }

  async function reflectForDay(day, { trigger = 'schedule', now: nowOpt, force = false } = {}) {
    const s = settings();
    const t = resolveNow(nowOpt);
    if (!s.enabled || !s.reflect.enabled) return { ok: false, skipped: true, reason: 'disabled' };
    if (!llm || typeof llm.complete !== 'function') return { ok: false, skipped: true, reason: 'llm_unavailable' };
    if (!force) {
      const prev = getRun(day);
      if (prev && prev.status === 'ok') return { ok: false, skipped: true, reason: 'already_ran' };
    }
    // 初版没写成（比如启动时模型暂时不可用）就在自省前再试一次
    if (!getProfile()) {
      try { await ensureBootstrap({ now: t }); } catch (e) { log('warn', `自省前生成初版失败：${e?.message || e}`); }
    }
    let rawText = '';
    try {
      const mats = await buildReflectionMaterials(day, s, t);
      const r = await completeLlm({
        system: REFLECT_SYSTEM_PROMPT,
        messages: [{ role: 'user', content: mats.text }],
        temperature: s.reflect.temperature,
        maxTokens: s.reflect.maxTokens,
      }, s);
      rawText = r.text || '';
      if (/^(length|max_tokens|max_output_tokens)$/i.test(r.finishReason)) throw new Error('output_truncated');
      const parsed = parseModelJson(r.text);
      if (!parsed.ok) throw new Error(`invalid_json:${parsed.error}`);
      const ctx = buildReflectContext({ s, t, ids: mats.ids });
      ctx.day = day;
      const v = validateReflection(parsed.value, ctx);
      if (!v.ok) throw new Error(v.error || 'invalid_output');
      const res = applyReflection(v.value, { day, now: t, dryRun: s.dryRun, trigger, dropped: v.dropped });
      log('info', `自省 ${day} ${s.dryRun ? '(dryRun)' : ''} ok=${res.ok} dropped=${v.dropped.length}`);
      return { ok: true, day, dryRun: s.dryRun, dropped: v.dropped, revision: res.revision, applied: res.applied, draft: s.dryRun ? v.value : undefined };
    } catch (e) {
      const msg = String(e?.message || e).slice(0, 300);
      // 原始输出只留在 runs 表里供排查，不写日志正文
      try { saveRun({ day, status: 'failed', trigger, output_json: String(rawText || '').slice(0, 4000), applied: 0, error: msg, created_at: t }); } catch { /* ignore */ }
      log('warn', `自省 ${day} 失败：${msg}`);
      return { ok: false, day, error: msg };
    }
  }

  // ── 注入 ───────────────────────────────────────────────────────────────

  function composeBlock({ now: nowOpt, sceneKey = '', owner = false } = {}) {
    const s = settings();
    const t = resolveNow(nowOpt);
    if (!s.enabled || !s.inject) return '';
    const key = String(sceneKey || '');
    const isOwnerPrivate = /^qq:private:/.test(key) && owner === true;
    const full = (!isExternalScene(key)) || isOwnerPrivate;

    if (!full) {
      if (s.publicScene !== 'excerpt') return '';
      return composePublicBlock(getProfileText(), Math.min(s.excerptChars, 160));
    }

    const profileText = getProfileText();
    const st = getState(t);
    const intents = listIntentions({ status: ['open', 'doing'] });

    if (s.wakeBlock && shouldWake(t)) {
      const wake = composeWakeBlock({ profileText, state: st, intentions: intents, cfg: s, now: t, today: todayInZone(t, s.reflect.timeZone) });
      if (wake) {
        touchWake(t);
        return wake;
      }
    }
    return composeBlockText({ profileText, state: st, intentions: intents, cfg: s });
  }

  /** 只读预览：看此刻醒来包 / 常驻块 / 公开节选长什么样，不写 last_wake_at。 */
  function previewBlock({ now: nowOpt } = {}) {
    const s = settings();
    const t = resolveNow(nowOpt);
    const profileText = getProfileText();
    const st = getState(t);
    const intents = listIntentions({ status: ['open', 'doing'] });
    return {
      wake: s.wakeBlock ? composeWakeBlock({ profileText, state: st, intentions: intents, cfg: s, now: t, today: todayInZone(t, s.reflect.timeZone) }) : '',
      normal: composeBlockText({ profileText, state: st, intentions: intents, cfg: s }),
      public: composePublicBlock(profileText, Math.min(s.excerptChars, 160)),
    };
  }

  // ── 调度（复刻 diary：单实例、setTimeout 到下一次设定时刻）─────────────

  let timer = null;
  let schedulerRunning = false;
  let schedulerEpoch = 0;
  let taskChain = Promise.resolve();

  function clearTimer() {
    if (timer !== null) {
      try { clearTimeout(timer); } catch { /* ignore */ }
      timer = null;
    }
  }

  function enqueue(task) {
    const run = taskChain.then(task, task).catch((e) => log('warn', `后台任务失败：${e?.message || e}`));
    taskChain = run;
    return run;
  }

  function scheduleNext() {
    clearTimer();
    if (!schedulerRunning) return null;
    const s = settings();
    if (!s.enabled || !s.reflect.enabled) return null;
    const nowMs = clock();
    let target = null;
    try { target = nextScheduledMs(nowMs, s.reflect.time, s.reflect.timeZone); } catch { return null; }
    const delay = Math.max(0, target - nowMs);
    timer = setTimeout(() => {
      timer = null;
      onScheduledFire();
    }, delay);
    if (timer && typeof timer.unref === 'function') timer.unref();
    return target;
  }

  function onScheduledFire() {
    if (!schedulerRunning) return;
    const epoch = schedulerEpoch;
    enqueue(async () => {
      if (!schedulerRunning || schedulerEpoch !== epoch) return;
      await runDueDays({ now: clock(), includeToday: true });
    }).finally(() => {
      if (schedulerRunning && schedulerEpoch === epoch) scheduleNext();
    });
  }

  async function runDueDays({ now: nowOpt, includeToday = true } = {}) {
    const t = resolveNow(nowOpt);
    const s = settings();
    if (!s.enabled || !s.reflect.enabled) return { ok: false, skipped: true, reason: 'disabled', results: [] };
    const tz = s.reflect.timeZone;
    const today = todayInZone(t, tz);
    const results = [];
    const span = Math.max(0, s.reflect.catchUpMaxDays);
    for (let i = span; i >= 0; i -= 1) {
      const day = addDays(today, -i);
      let due = 0;
      try { due = scheduledMsForDate(day, s.reflect.time, tz); } catch { continue; }
      if (day === today && (!includeToday || due > t)) continue;
      if (getRun(day)?.status === 'ok') continue;
      const r = await reflectForDay(day, { trigger: day === today ? 'schedule' : 'catchup', now: t });
      results.push({ day, ...r });
    }
    return { ok: true, results };
  }

  function startScheduler() {
    if (schedulerRunning) return;
    schedulerRunning = true;
    schedulerEpoch += 1;
    const s = settings();
    if (!s.enabled || !s.reflect.enabled) {
      log('info', '自我层/自省关闭，不启动调度');
      return;
    }
    enqueue(async () => {
      if (!schedulerRunning) return;
      try { await ensureBootstrap({ now: clock() }); } catch (e) { log('warn', `初版《我是谁》生成失败：${e?.message || e}`); }
      if (!schedulerRunning) return;
      try { await runDueDays({ now: clock(), includeToday: true }); } catch (e) { log('warn', `自省补跑失败：${e?.message || e}`); }
      if (schedulerRunning) { scheduleNext(); log('info', `自我层调度已启动（自省时间 ${settings().reflect.time} ${settings().reflect.timeZone}）`); }
    });
  }

  function stop() {
    schedulerRunning = false;
    schedulerEpoch += 1;
    clearTimer();
  }

  function getStatus() {
    const s = settings();
    const p = getProfile();
    let nextRunAt = null;
    if (schedulerRunning && s.enabled && s.reflect.enabled) {
      try { nextRunAt = new Date(nextScheduledMs(clock(), s.reflect.time, s.reflect.timeZone)).toISOString(); } catch { /* ignore */ }
    }
    return {
      ok: true,
      enabled: s.enabled,
      dryRun: s.dryRun,
      schedulerRunning,
      nextRunAt,
      profile: p ? { version: p.version, chars: p.content.length, updatedAt: p.updatedAt } : null,
      state: getState(),
      intentions: listIntentions({ status: ['open', 'doing'] }),
    };
  }

  return {
    settings,
    getProfile, getProfileText, listVersions, reviseProfile, ensureBootstrap, resetProfile,
    getState, latestUnsent, shouldWake, touchWake,
    listIntentions, listDeclines,
    getRun, hasReflectRun, listRuns,
    applyReflection, reflectForDay, runDueDays,
    composeBlock, previewBlock, composeWakeBlock: (opts = {}) => composeWakeBlock({ profileText: getProfileText(), state: getState(opts.now), intentions: listIntentions({ status: ['open', 'doing'] }), cfg: settings(), now: resolveNow(opts.now), today: todayInZone(resolveNow(opts.now), settings().reflect.timeZone) }),
    startScheduler, stop, getStatus,
  };
}
