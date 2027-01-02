// 自我层：自省输出的解析与确定性校验（纯函数，可单测）。
import { EDITABLE_SECTIONS } from './prompt.js';

/** 解析模型输出的 JSON（容忍 ``` 代码块与前后多余文字）。 */
export function parseModelJson(text) {
  let s = String(text ?? '').trim();
  if (!s) return { ok: false, error: 'empty' };
  const fence = /^```(?:json)?\s*([\s\S]*?)```$/i.exec(s);
  if (fence) s = fence[1].trim();
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a === -1 || b === -1 || b <= a) return { ok: false, error: 'no_json_object' };
  try {
    const value = JSON.parse(s.slice(a, b + 1));
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { ok: false, error: 'not_object' };
    }
    return { ok: true, value };
  } catch {
    return { ok: false, error: 'invalid_json' };
  }
}

function oneLine(v) {
  return String(v ?? '').replace(/\s+/g, ' ').trim();
}

function txt(v, max) {
  if (typeof v !== 'string') return '';
  return oneLine(v).slice(0, Math.max(1, max));
}

function clampInt(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function clampNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.min(1, Math.max(0, n));
}

/**
 * 校验并归一化自省输出。
 * ctx: { cfg, now, ids:Set<string>, lastRevisionAt:number, sectionLastAt:Record<string, number>,
 *        activeIntentions:Array<{id}>, intentionIds:Set<string> }
 * 返回 { ok:true, value, dropped:[{field, reason}] } 或 { ok:false, error }
 */
export function validateReflection(raw, ctx = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'not_object' };
  const cfg = ctx.cfg || {};
  const dropped = [];

  const value = {
    mood: txt(raw.mood, cfg.moodMaxChars || 12),
    mood_why: txt(raw.mood_why, cfg.moodWhyMaxChars || 60),
    mood_hours: clampInt(raw.mood_hours, 6, 48, 12),
    energy: clampNum(raw.energy),
    focus: [],
    opinion_changes: [],
    self_revision: null,
    intentions: [],
    tomorrow: txt(raw.tomorrow, cfg.unsentMaxChars || 40),
    unsent: txt(raw.unsent, cfg.unsentMaxChars || 40),
    declines: [],
  };

  // focus
  if (Array.isArray(raw.focus)) {
    const maxItems = cfg.focusMaxItems ?? 2;
    for (const item of raw.focus) {
      const s = txt(typeof item === 'string' ? item : item?.text, cfg.focusMaxChars || 40);
      if (s) value.focus.push(s);
      if (value.focus.length >= maxItems) break;
    }
  }

  // opinion_changes（只进 run 审计，不落业务表）
  if (Array.isArray(raw.opinion_changes)) {
    for (const item of raw.opinion_changes.slice(0, 2)) {
      if (!item || typeof item !== 'object') continue;
      const about = txt(item.about, 30);
      const to = txt(item.to, 80);
      if (!about && !to) continue;
      value.opinion_changes.push({
        about,
        from: txt(item.from, 80),
        to,
        why: txt(item.why, 60),
      });
    }
  }

  // self_revision
  const revRaw = raw.self_revision;
  if (revRaw && typeof revRaw === 'object' && !Array.isArray(revRaw)) {
    const drop = (reason) => dropped.push({ field: 'self_revision', reason });
    const section = oneLine(revRaw.section);
    const afterRaw = oneLine(revRaw.after);
    const reason = txt(revRaw.reason, 60);
    const afterMax = cfg.revisionAfterMaxChars || 160;
    const evidence = (Array.isArray(revRaw.evidence) ? revRaw.evidence : [])
      .map((e) => oneLine(e).replace(/^[[【(（]+|[\]】)）]+$/g, ''))
      .filter(Boolean)
      .slice(0, 8);

    if (!EDITABLE_SECTIONS.includes(section)) drop('bad_section');
    else if (!afterRaw) drop('empty_after');
    else if (afterRaw.length > afterMax) drop('after_too_long');
    else if (reason.length < 2) drop('empty_reason');
    else if (!evidence.length) drop('no_evidence');
    else if (ctx.ids && evidence.some((id) => !ctx.ids.has(id))) drop('unknown_evidence');
    else {
      const now = Number(ctx.now) || 0;
      const dayMs = 86400e3;
      const last = Number(ctx.lastRevisionAt) || 0;
      const revCd = (cfg.revisionCooldownDays ?? 7) * dayMs;
      const secCd = (cfg.sectionCooldownDays ?? 14) * dayMs;
      const secLast = Number(ctx.sectionLastAt?.[section]) || 0;
      if (revCd > 0 && last > 0 && now - last < revCd) drop('revision_cooldown');
      else if (secCd > 0 && secLast > 0 && now - secLast < secCd) drop('section_cooldown');
      else value.self_revision = { section, after: afterRaw, reason, evidence };
    }
    if (dropped.length) value.self_revision = null;
  } else if (revRaw !== null && revRaw !== undefined) {
    dropped.push({ field: 'self_revision', reason: 'bad_shape' });
  }

  // intentions
  if (Array.isArray(raw.intentions)) {
    const known = ctx.intentionIds instanceof Set ? ctx.intentionIds : new Set();
    let activeCount = Array.isArray(ctx.activeIntentions) ? ctx.activeIntentions.length : 0;
    const activeMax = cfg.intentionsActiveMax ?? 3;
    for (const item of raw.intentions.slice(0, 2)) {
      if (!item || typeof item !== 'object') continue;
      const op = oneLine(item.op).toLowerCase();
      if (op === 'add') {
        const title = txt(item.title, cfg.intentionTitleMaxChars || 40);
        if (!title) { dropped.push({ field: 'intentions', reason: 'add_empty_title' }); continue; }
        if (activeCount >= activeMax) { dropped.push({ field: 'intentions', reason: 'active_cap' }); continue; }
        activeCount += 1;
        value.intentions.push({ op: 'add', title, why: txt(item.why, cfg.intentionWhyMaxChars || 80), id: '' });
      } else if (op === 'update' || op === 'close') {
        const id = oneLine(item.id);
        if (!id || !known.has(id)) { dropped.push({ field: 'intentions', reason: `${op}_unknown_id` }); continue; }
        const entry = { op, id, title: txt(item.title, cfg.intentionTitleMaxChars || 40), why: txt(item.why, cfg.intentionWhyMaxChars || 80) };
        if (op === 'update' && (item.status === 'doing' || item.status === 'open')) entry.status = item.status;
        if (op === 'close' && item.status === 'dropped') entry.status = 'dropped';
        if (op === 'update' && !entry.title && !entry.why && !entry.status) {
          dropped.push({ field: 'intentions', reason: 'update_empty' });
          continue;
        }
        if (op === 'close') activeCount = Math.max(0, activeCount - 1);
        value.intentions.push(entry);
      } else {
        dropped.push({ field: 'intentions', reason: 'bad_op' });
      }
    }
  }

  // declines
  if (Array.isArray(raw.declines)) {
    for (const item of raw.declines.slice(0, 2)) {
      if (typeof item === 'string') {
        const what = txt(item, 60);
        if (what) value.declines.push({ what, why: '' });
      } else if (item && typeof item === 'object') {
        const what = txt(item.what, 60);
        if (what) value.declines.push({ what, why: txt(item.why, 60) });
      }
    }
  }

  return { ok: true, value, dropped };
}
