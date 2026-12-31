// 主人档案结构化槽位（增强 2）：默认槽位定义、值归一化、来源优先级与冲突矩阵、时效标记、profileOps。
// 设计依据：whale-core-memory-enhancements.md §2（槽位）、§4（时间有效性）、§5（冲突矩阵）、§10（高敏感）。
//  - 单值槽位严格走 §5.2 矩阵：owner_self 新值取代旧（旧 valid_to=新时间、superseded）；third_party 对 owner 只 disputed 不取代；
//    双第三方各 ≥2 独立来源 → 双方 disputed + memory_conflicts open；同值 reinforce（+0.02，上限 0.98）。
//  - 多值槽位不同值并存；第三方「不再喜欢」不取代，只记冲突/存疑候选。
//  - inferred 不入库（只进 review_queue 待确认）；高敏感槽位第三方信息只待确认、不自动入永久库、不允许改 shared。
//  - 任何冲突写 memory_conflicts（kind='slot'，field=slot_key）；冲突裁决 resolveConflict 按主人裁决落槽位。
//  - 槽位可选生成/关联 fact 记忆（传入 memory 时），memory_id 回写槽位。
import { transaction, getMeta, setMeta } from '../db.js';
import { ensureMemorySchema } from './schema.js';
import { memoryConfig } from './defaults.js';
import { newId as makeId, clamp, toJson, safeJsonParse } from '../util.js';

function pickMemoryConfig(config) {
  if (config && typeof config === 'object' && config.memory && typeof config.memory === 'object') {
    return memoryConfig(config);
  }
  return memoryConfig({ memory: config && typeof config === 'object' ? config : {} });
}

function mkDef(slotKey, label, type, multi, visibility, sensitiveLevel, autoExtract, mutable) {
  return Object.freeze({ slotKey, label, type, multi, visibility, sensitiveLevel, autoExtract, mutable, confirmAfterDays: null, custom: false });
}

/** 默认槽位定义（严格按设计文档 2.1 表）。 */
export const DEFAULT_SLOT_DEFS = Object.freeze([
  mkDef('identity.real_name', '真实姓名', 'text', false, 'owner', 'high', false, false),
  mkDef('identity.birthday', '生日', 'date_md', false, 'owner', 'private', true, false),
  mkDef('identity.city', '常住地', 'text', false, 'owner', 'high', false, true),
  mkDef('identity.occupation', '职业/学校', 'text', false, 'owner', 'private', true, true),
  mkDef('identity.contact', '联系方式', 'text', true, 'owner', 'high', false, true),
  mkDef('likes', '喜欢的东西', 'text', true, 'shared', 'normal', true, true),
  mkDef('dislikes', '讨厌的东西', 'text', true, 'shared', 'normal', true, true),
  mkDef('foods.like', '爱吃的', 'text', true, 'shared', 'normal', true, true),
  mkDef('foods.dislike', '不爱吃的', 'text', true, 'shared', 'normal', true, true),
  mkDef('hobbies', '爱好', 'text', true, 'shared', 'normal', true, true),
  mkDef('habits', '作息/习惯', 'text', true, 'owner', 'private', true, true),
  mkDef('pets', '宠物', 'text', true, 'shared', 'normal', true, true),
  mkDef('important_people', '重要的人', 'text', true, 'owner', 'private', true, true),
  mkDef('important_dates', '重要日期', 'date_md', true, 'owner', 'private', true, false),
  mkDef('goals', '愿望/目标', 'text', true, 'owner', 'private', true, true),
]);

const HIGH_SENSITIVE = 'high';

function pad2(n) { return String(n).padStart(2, '0'); }

function validMd(mo, d) {
  if (!Number.isInteger(mo) || !Number.isInteger(d) || mo < 1 || mo > 12 || d < 1) return null;
  const max = new Date(Date.UTC(2000, mo, 0)).getUTCDate(); // 2000 是闰年，允许 02-29
  return d <= max ? `${pad2(mo)}-${pad2(d)}` : null;
}

function validYmd(y, mo, d) {
  if (!Number.isInteger(y) || y < 1900 || y > 2100) return null;
  const md = validMd(mo, d);
  if (!md) return null;
  if (mo === 2 && d === 29) {
    const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
    if (!leap) return null;
  }
  return `${y}-${md}`;
}

/**
 * 日期槽位归一化：'5月3日'→'05-03'；'1998年5月3日'/'1998-5-3'/'19980503'→'1998-05-03'。
 * 相对时间（下个月3号/明天等）无法落地 → 返回 null（不硬猜）。
 */
export function normalizeDateMd(input) {
  if (input === null || input === undefined) return null;
  const s = String(input).normalize('NFKC').trim();
  if (!s) return null;
  if (/(下个?月|下下周|明天|后天|昨天|前天|今天|上周|下周|上个月|这个月|月底|月初|去年|今年|明年|过几天|几天后)/.test(s)) return null;
  let m = s.match(/^(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?$/);
  if (m) return validYmd(Number(m[1]), Number(m[2]), Number(m[3]));
  m = s.match(/^(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?$/);
  if (m) return validMd(Number(m[1]), Number(m[2]));
  m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (m) return validYmd(Number(m[1]), Number(m[2]), Number(m[3]));
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})$/);
  if (m) return validMd(Number(m[1]), Number(m[2]));
  m = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) return validYmd(Number(m[1]), Number(m[2]), Number(m[3]));
  m = s.match(/^(\d{2})(\d{2})$/);
  if (m) return validMd(Number(m[1]), Number(m[2]));
  return null;
}

function normalizeDef(d = {}) {
  const sensitiveLevel = ['normal', 'private', 'high'].includes(d.sensitiveLevel) ? d.sensitiveLevel : 'normal';
  let visibility = d.visibility === 'shared' ? 'shared' : 'owner';
  let autoExtract = d.autoExtract === undefined ? sensitiveLevel !== 'high' : !!d.autoExtract;
  if (sensitiveLevel === 'high') { visibility = 'owner'; autoExtract = false; }
  const type = d.type === 'date_md' ? 'date_md' : 'text';
  return {
    slotKey: String(d.slotKey || ''), label: String(d.label || d.slotKey || ''),
    type, multi: !!d.multi, visibility, sensitiveLevel, autoExtract,
    mutable: d.mutable === undefined ? !!d.multi : !!d.mutable,
    confirmAfterDays: d.confirmAfterDays === null || d.confirmAfterDays === undefined ? null : Number(d.confirmAfterDays),
    custom: !!d.custom,
  };
}

function normValueText(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
}

/** 在已有数据库上幂等补列（不改 schema.js）。 */
function ensureSlotColumns(db) {
  for (const [col, ddl] of [
    ['needs_confirm', 'INTEGER NOT NULL DEFAULT 0'],
    ['needs_confirm_at', 'INTEGER'],
    ['meta_json', "TEXT NOT NULL DEFAULT '{}'"],
  ]) {
    try { db.exec(`ALTER TABLE owner_profile_slots ADD COLUMN ${col} ${ddl}`); } catch { /* 已存在 */ }
  }
  for (const [col, ddl] of [
    ['kind', "TEXT NOT NULL DEFAULT 'memory'"],
    ['resolution_note', 'TEXT'],
  ]) {
    try { db.exec(`ALTER TABLE memory_conflicts ADD COLUMN ${col} ${ddl}`); } catch { /* 已存在 */ }
  }
}

function normalizeSourcesLoose(rawSources, { attr, at, ensureOwner = false, note = '', ownerKey = 'ent_owner' } = {}) {
  const list = Array.isArray(rawSources) ? rawSources : (rawSources ? [rawSources] : []);
  const out = [];
  for (const s of list) {
    if (!s) continue;
    if (typeof s === 'string') { out.push({ quote: s, attribution: attr, at }); continue; }
    if (typeof s === 'object') {
      const item = { ...s };
      if (item.at === undefined && item.eventAt === undefined && item.event_at === undefined && item.time === undefined) item.at = at;
      out.push(item);
    }
  }
  if (ensureOwner) {
    const hasOwnerSource = out.some((s) => s && typeof s === 'object' && (
      s.attribution === 'owner_self' || s.entityId === ownerKey || s.entity_id === ownerKey
      || s.speakerEntity === ownerKey || s.speaker_entity === ownerKey || s.who === ownerKey
    ));
    if (!hasOwnerSource) out.push({ attribution: 'owner_self', entityId: ownerKey, at, note: note || '主人本人所述' });
  }
  return out;
}

function sourceKeyOf(s) {
  if (!s || typeof s !== 'object') return String(s);
  const who = s.entityId ?? s.entity_id ?? s.speakerEntity ?? s.speaker_entity ?? s.speakerId ?? s.speaker_id
    ?? s.speakerName ?? s.speaker_name ?? s.speaker ?? s.who ?? s.name ?? s.attribution ?? '';
  const quote = s.quote ?? s.text ?? s.note ?? '';
  const at = s.at ?? s.eventAt ?? s.event_at ?? s.time ?? '';
  const scene = s.sceneKey ?? s.scene_key ?? s.scene ?? '';
  if (!who && !quote && !at && !scene) return JSON.stringify(s);
  return `${who}|${scene}|${at}|${quote}`.slice(0, 500);
}

function mergeSources(oldList, newList) {
  const out = [...(Array.isArray(oldList) ? oldList : [])];
  const seen = new Set(out.map(sourceKeyOf));
  for (const s of Array.isArray(newList) ? newList : []) {
    if (!s) continue;
    const k = sourceKeyOf(s);
    if (!seen.has(k)) { seen.add(k); out.push(s); }
  }
  return out;
}

/** 独立来源数（按说话人 entity/昵称去重；无说话人时退回 attribution）。 */
function independentKeys(sources) {
  const set = new Set();
  for (const s of Array.isArray(sources) ? sources : []) {
    if (!s) continue;
    if (typeof s === 'string') { set.add('txt:' + s); continue; }
    const who = s.entityId ?? s.entity_id ?? s.speakerEntity ?? s.speaker_entity ?? s.speakerId ?? s.speaker_id
      ?? s.speakerName ?? s.speaker_name ?? s.speaker ?? s.who ?? s.name;
    if (who !== undefined && who !== null && String(who) !== '') set.add('who:' + String(who));
    else if (s.attribution) set.add('attr:' + String(s.attribution));
    else set.add('json:' + JSON.stringify(s));
  }
  return [...set];
}

/**
 * 创建主人档案槽位服务。
 * @param {object} deps
 * @param {import('node:sqlite').DatabaseSync} deps.db
 * @param {object} [deps.config]
 * @param {object} [deps.logger]
 * @param {() => number|number} [deps.now]
 * @param {object} [deps.memory] memory 服务（可选：写入槽位时生成/同步 fact 记忆）
 */
export function createOwnerSlotsService({ db, config = {}, logger = null, now = () => Date.now(), memory = null } = {}) {
  if (!db) throw new Error('createOwnerSlotsService 需要 db（DatabaseSync）');
  ensureMemorySchema(db);
  ensureSlotColumns(db);

  const nowMs = () => {
    const v = typeof now === 'function' ? now() : now;
    const n = Number(v);
    return Number.isFinite(n) ? n : Date.now();
  };
  const cfg = () => pickMemoryConfig(config);
  const ownerEntityId = () => String(cfg().entities?.ownerEntityId || 'ent_owner');
  const conflictsCfg = () => cfg().conflicts || {};
  const capThird = () => Number(conflictsCfg().thirdPartyConfidenceCap ?? 0.75);
  const floorOwner = () => Number(conflictsCfg().ownerSelfConfidenceFloor ?? 0.8);
  const stepConf = () => Number(conflictsCfg().sameValueConfidenceStep ?? 0.02);
  const maxConf = () => Number(conflictsCfg().maxConfidence ?? 0.98);
  const minMultiSources = () => Math.max(2, Number(conflictsCfg().multiSourceMinCount ?? 2));

  // ── 槽位定义（持久化在 meta.owner_slot_defs）────────────────────
  function readDefsState() {
    const raw = getMeta(db, 'owner_slot_defs', '');
    const parsed = raw ? safeJsonParse(raw, null) : null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return {
        version: 1,
        overrides: (parsed.overrides && typeof parsed.overrides === 'object') ? parsed.overrides : {},
        custom: Array.isArray(parsed.custom) ? parsed.custom : [],
      };
    }
    if (Array.isArray(parsed)) return { version: 1, overrides: {}, custom: parsed };
    return { version: 1, overrides: {}, custom: [] };
  }

  function saveDefsState(state) {
    setMeta(db, 'owner_slot_defs', JSON.stringify({ version: 1, overrides: state.overrides || {}, custom: state.custom || [] }));
  }

  function listDefs() {
    const state = readDefsState();
    const out = [];
    for (const base of DEFAULT_SLOT_DEFS) {
      const ov = state.overrides[base.slotKey] || {};
      out.push(normalizeDef({ ...base, ...ov, slotKey: base.slotKey, type: base.type, multi: base.multi, custom: false }));
    }
    for (const c of state.custom) {
      if (!c || !c.slotKey || !String(c.slotKey).startsWith('x.')) continue;
      if (out.some((d) => d.slotKey === c.slotKey)) continue;
      out.push(normalizeDef({ ...c, custom: true }));
    }
    return out;
  }

  function getSlotDef(slotKey) {
    return listDefs().find((d) => d.slotKey === String(slotKey)) || null;
  }

  function getSlotDefs() { return listDefs(); }

  function getEffectiveVisibility(slotKeyOrDef, row = null) {
    const def = typeof slotKeyOrDef === 'string' ? getSlotDef(slotKeyOrDef) : normalizeDef(slotKeyOrDef || {});
    if (!def || !def.slotKey) return null;
    if (def.sensitiveLevel === HIGH_SENSITIVE) return 'owner';
    const rowVis = row?.visibility;
    if (rowVis === 'shared' || rowVis === 'owner') return rowVis;
    return def.visibility;
  }

  function addCustomSlotDef(def = {}) {
    const key = String(def.slotKey ?? def.slot_key ?? '').trim();
    if (!/^x\.[a-z0-9_]+(?:\.[a-z0-9_]+)*$/i.test(key)) {
      return { ok: false, code: 'invalid_slot_key', error: '自定义槽位必须以 x. 开头，只能含字母数字下划线点（如 x.zodiac）' };
    }
    if (listDefs().some((d) => d.slotKey === key)) return { ok: false, code: 'exists', error: `槽位已存在：${key}` };
    const sensitiveLevel = ['normal', 'private', 'high'].includes(def.sensitiveLevel) ? def.sensitiveLevel : 'normal';
    const visibility = def.visibility === 'shared' ? 'shared' : 'owner';
    if (sensitiveLevel === 'high' && visibility === 'shared') return { ok: false, code: 'high_sensitive_not_shared', error: '高敏感槽位不允许设为 shared' };
    let autoExtract = def.autoExtract === undefined ? sensitiveLevel !== 'high' : !!def.autoExtract;
    if (sensitiveLevel === 'high') {
      if (autoExtract) return { ok: false, code: 'high_sensitive_no_auto_extract', error: '高敏感槽位不允许自动提取' };
      autoExtract = false;
    }
    const nd = normalizeDef({
      slotKey: key, label: def.label || key,
      type: def.type === 'date_md' ? 'date_md' : 'text',
      multi: !!def.multi, visibility, sensitiveLevel, autoExtract,
      mutable: def.mutable === undefined ? true : !!def.mutable,
      confirmAfterDays: def.confirmAfterDays ?? null, custom: true,
    });
    const state = readDefsState();
    state.custom.push(nd);
    saveDefsState(state);
    return { ok: true, def: nd };
  }

  function updateSlotDef(slotKey, patch = {}) {
    const key = String(slotKey || '');
    const cur = getSlotDef(key);
    if (!cur) return { ok: false, code: 'unknown_slot', error: `未知槽位：${key}` };
    const next = { ...cur };
    if (patch.label !== undefined) next.label = String(patch.label || key);
    if (patch.sensitiveLevel !== undefined) {
      if (!['normal', 'private', 'high'].includes(patch.sensitiveLevel)) return { ok: false, code: 'invalid_sensitive_level' };
      next.sensitiveLevel = patch.sensitiveLevel;
    }
    if (patch.visibility !== undefined) {
      if (!['owner', 'shared'].includes(patch.visibility)) return { ok: false, code: 'invalid_visibility' };
      next.visibility = patch.visibility;
    }
    if (patch.autoExtract !== undefined) next.autoExtract = !!patch.autoExtract;
    if (patch.confirmAfterDays !== undefined) next.confirmAfterDays = patch.confirmAfterDays === null ? null : Number(patch.confirmAfterDays);
    if (patch.mutable !== undefined) next.mutable = !!patch.mutable;
    if (patch.type !== undefined || patch.multi !== undefined) {
      if (!cur.custom) return { ok: false, code: 'immutable_field', error: '默认槽位的 type/multi 不允许修改（可新增 x.* 自定义槽位）' };
      if (patch.type !== undefined) {
        if (!['text', 'date_md'].includes(patch.type)) return { ok: false, code: 'invalid_type' };
        next.type = patch.type;
      }
      if (patch.multi !== undefined) next.multi = !!patch.multi;
    }
    if (next.sensitiveLevel === 'high') {
      if (next.visibility === 'shared') return { ok: false, code: 'high_sensitive_not_shared', error: '高敏感槽位不允许设为 shared' };
      if (next.autoExtract === true) return { ok: false, code: 'high_sensitive_no_auto_extract', error: '高敏感槽位不允许自动提取' };
      next.visibility = 'owner';
      next.autoExtract = false;
    }
    const normalized = normalizeDef({ ...next, custom: cur.custom });
    const state = readDefsState();
    if (cur.custom) {
      state.custom = state.custom.map((c) => (String(c.slotKey) === key ? normalized : c));
    } else {
      state.overrides[key] = {
        label: normalized.label, visibility: normalized.visibility, sensitiveLevel: normalized.sensitiveLevel,
        autoExtract: normalized.autoExtract, mutable: normalized.mutable, confirmAfterDays: normalized.confirmAfterDays,
      };
    }
    saveDefsState(state);
    try {
      db.prepare('UPDATE owner_profile_slots SET visibility = ?, sensitive_level = ?, updated_at = ? WHERE slot_key = ?')
        .run(normalized.visibility, normalized.sensitiveLevel, nowMs(), key);
    } catch (e) { logger?.debug?.(`槽位定义变更后同步行失败：${e?.message || e}`); }
    return { ok: true, def: normalized };
  }

  // ── 值归一化 ────────────────────────────────────────────────────
  function normalizeSlotValue(def, raw, cfgNow) {
    if (raw === null || raw === undefined) return { ok: false, code: 'empty_value', error: '槽位值不能为空' };
    if (def.type === 'date_md') {
      const v = normalizeDateMd(raw);
      if (!v) return { ok: false, code: 'invalid_date', error: `无法解析日期：${raw}（需为 MM-DD 可带 YYYY-，相对时间不算）` };
      return { ok: true, value: v, value_norm: v };
    }
    const rawText = String(raw).normalize('NFKC').trim().replace(/\s+/g, ' ');
    if (!rawText) return { ok: false, code: 'empty_value', error: '槽位值不能为空' };
    const syn = (cfgNow?.ownerProfile && cfgNow.ownerProfile.synonyms) || {};
    let canonical = rawText;
    for (const k of [rawText, rawText.toLowerCase(), rawText.replace(/\s+/g, '')]) {
      if (Object.prototype.hasOwnProperty.call(syn, k)) { canonical = String(syn[k]); break; }
    }
    return { ok: true, value: canonical, value_norm: normValueText(canonical) };
  }

  function normalizeAttr(opts) {
    let attribution = String(opts.attribution ?? opts.attr ?? '');
    if (!attribution) attribution = (opts.ownerConfirmed === true || opts.owner_confirmed === true) ? 'owner_self' : 'third_party';
    if (attribution === 'self') attribution = 'owner_self';
    if (!['owner_self', 'third_party', 'inferred'].includes(attribution)) attribution = 'third_party';
    let ownerConfirmed = opts.ownerConfirmed ?? opts.owner_confirmed;
    if (ownerConfirmed === undefined) ownerConfirmed = attribution === 'owner_self';
    ownerConfirmed = !!ownerConfirmed;
    if (ownerConfirmed) attribution = 'owner_self';
    return { attribution, ownerConfirmed };
  }

  // ── 行解析 / 基础写入 ───────────────────────────────────────────
  function slotRowById(id) {
    return db.prepare('SELECT * FROM owner_profile_slots WHERE id = ?').get(String(id)) || null;
  }

  function rowsByKey(slotKey) {
    return db.prepare('SELECT * FROM owner_profile_slots WHERE slot_key = ? ORDER BY created_at ASC, id ASC').all(String(slotKey));
  }

  function parseSources(row) {
    if (!row) return [];
    return safeJsonParse(row.sources_json, []) || [];
  }

  function parseSlot(row) {
    if (!row) return null;
    const def = getSlotDef(row.slot_key);
    const sources = safeJsonParse(row.sources_json, []) || [];
    const sensitiveLevel = row.sensitive_level || def?.sensitiveLevel || 'normal';
    const visibility = getEffectiveVisibility(row.slot_key, row);
    return {
      ...row,
      visibility,
      sensitive_level: sensitiveLevel,
      sensitiveLevel,
      owner_confirmed: !!row.owner_confirmed,
      ownerConfirmed: !!row.owner_confirmed,
      needs_confirm: !!row.needs_confirm,
      needsConfirm: !!row.needs_confirm,
      sources,
      meta: safeJsonParse(row.meta_json, {}) || {},
      slotKey: row.slot_key,
      valueNorm: row.value_norm,
      label: def?.label || row.slot_key,
      isMulti: !!def?.multi,
      isActive: row.status === 'active' && !row.valid_to,
    };
  }

  function parseConflict(row) {
    if (!row) return null;
    const oldSources = safeJsonParse(row.old_sources_json, []) || [];
    const newSources = safeJsonParse(row.new_sources_json, []) || [];
    return {
      ...row, kind: row.kind || 'memory',
      old_sources: oldSources, new_sources: newSources, oldSources, newSources,
    };
  }

  function writeRevision(memoryId, before, after, reason = '') {
    try {
      db.prepare('INSERT INTO memory_revisions(id, memory_id, before_json, after_json, reason, evidence_ids_json, model, created_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(makeId('rev'), String(memoryId), before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null, String(reason || ''), '[]', 'owner_slots', nowMs());
    } catch (e) {
      logger?.debug?.(`槽位修订记录失败：${e?.message || e}`);
    }
  }

  function isOwnerRow(row) {
    return !!row && (Number(row.owner_confirmed) === 1 || row.attribution === 'owner_self');
  }

  function initialConfidence(attribution, ownerConfirmed, input) {
    let c = clamp(input ?? ((attribution === 'owner_self' || ownerConfirmed) ? 0.9 : 0.6));
    if (attribution === 'third_party' && !ownerConfirmed) c = Math.min(c, capThird());
    if (attribution === 'owner_self' || ownerConfirmed) c = Math.max(c, floorOwner());
    return Math.min(maxConf(), c);
  }

  function updateRowFields(id, fields, at) {
    const entries = Object.entries(fields).filter(([, v]) => v !== undefined);
    if (!entries.length) return slotRowById(id);
    const t = Number.isFinite(Number(at)) ? Number(at) : nowMs();
    const all = [...entries, ['updated_at', t]];
    db.prepare(`UPDATE owner_profile_slots SET ${all.map(([k]) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...all.map(([, v]) => v), String(id));
    return slotRowById(id);
  }

  // ── 待确认队列（inferred / 高敏感第三方 / 未开自动提取）──────────
  function queuePending({ slotKey, value, valueNorm, attribution, ownerConfirmed, confidence, sources, reason, eventAt }) {
    try {
      const pendingRows = db.prepare("SELECT id, payload_json FROM review_queue WHERE type = 'profile_slot' AND status = 'pending'").all();
      for (const r of pendingRows) {
        const p = safeJsonParse(r.payload_json, {}) || {};
        if (p.slotKey === slotKey && p.attribution === attribution && (p.valueNorm === valueNorm || (p.valueNorm === undefined && normValueText(p.value) === valueNorm))) return null;
      }
      db.prepare('INSERT INTO review_queue(id, type, ref_id, payload_json, status, reason, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(makeId('rv'), 'profile_slot', null, toJson({
          slotKey, value, valueNorm, attribution, ownerConfirmed: !!ownerConfirmed,
          confidence: confidence ?? null, sources: sources || [], eventAt: eventAt ?? null,
        }, {}), 'pending', String(reason || 'needs_confirm'), nowMs(), null);
    } catch (e) { logger?.debug?.(`profile 待确认入队失败：${e?.message || e}`); }
    return null;
  }

  // ── 关联 fact 记忆（可选）───────────────────────────────────────
  function syncSlotMemory(rowId, { manual = false } = {}) {
    if (!memory || typeof memory.addMemory !== 'function' || typeof memory.updateMemory !== 'function') return null;
    const row = slotRowById(rowId);
    if (!row) return null;
    const def = getSlotDef(row.slot_key);
    if (!def) return null;
    try {
      if (row.memory_id) {
        const newSlotRow = row.superseded_by ? slotRowById(row.superseded_by) : null;
        const patch = {
          status: row.status,
          confidence: Number(row.confidence ?? 0.5),
          owner_confirmed: row.owner_confirmed ? 1 : 0,
          ownerConfirmed: !!row.owner_confirmed,
          attribution: row.attribution,
          quality_flag: row.status === 'disputed' ? 'disputed' : (row.needs_confirm ? 'needs_confirm' : null),
          valid_from: row.valid_from ?? null,
          valid_to: row.valid_to ?? null,
          superseded_by: newSlotRow?.memory_id ?? null,
          sources: parseSources(row),
          visibility: getEffectiveVisibility(row.slot_key, row),
          last_confirmed_at: row.last_confirmed_at ?? null,
        };
        memory.updateMemory(row.memory_id, patch, { reason: `slot_sync_${row.status}`, model: 'owner_slots' });
        return row.memory_id;
      }
      if (row.status !== 'active' && row.status !== 'disputed') return null;
      const label = def.label || def.slotKey;
      const sources = parseSources(row).map((s) => (typeof s === 'string' ? { quote: s } : s));
      const created = memory.addMemory({
        kind: 'fact', bank: 'permanent', permanentReason: 'owner_profile',
        title: `主人档案·${label}：${row.value}`.slice(0, 120),
        content: `关于主人（${def.slotKey}）：${label} ${row.value}`,
        subjectEntity: ownerEntityId(),
        attribution: row.attribution, ownerConfirmed: !!row.owner_confirmed,
        confidence: Number(row.confidence ?? 0.5),
        visibility: getEffectiveVisibility(row.slot_key, row),
        sensitiveLevel: row.sensitive_level || def.sensitiveLevel,
        sources,
        eventAt: row.valid_from ?? row.created_at ?? null,
        validFrom: row.valid_from ?? row.created_at ?? null,
        status: row.status === 'disputed' ? 'disputed' : 'active',
        qualityFlag: row.status === 'disputed' ? 'disputed' : (row.needs_confirm ? 'needs_confirm' : null),
        metadata: { slotId: row.id, slotKey: def.slotKey, source: 'owner_slot' },
      }, { skipReview: true, manual: manual === true, reason: `slot:${def.slotKey}`, model: 'owner_slots' });
      db.prepare('UPDATE owner_profile_slots SET memory_id = ?, updated_at = ? WHERE id = ?').run(created.id, nowMs(), row.id);
      return created.id;
    } catch (e) {
      logger?.warn?.(`槽位关联 fact 记忆失败：${e?.message || e}`);
      return row.memory_id || null;
    }
  }

  function insertSlotRow(def, ctx, overrides = {}) {
    const id = overrides.id || makeId('slot');
    const attribution = overrides.attribution ?? ctx.attribution;
    const ownerConfirmed = overrides.owner_confirmed !== undefined ? !!overrides.owner_confirmed : !!ctx.ownerConfirmed;
    const confidence = clamp(overrides.confidence !== undefined ? overrides.confidence : initialConfidence(attribution, ownerConfirmed, ctx.confidenceIn), 0, maxConf());
    const row = {
      id, slot_key: def.slotKey, value: overrides.value ?? ctx.value, value_norm: overrides.value_norm ?? ctx.value_norm,
      status: overrides.status || 'active', attribution, owner_confirmed: ownerConfirmed ? 1 : 0, confidence,
      sources_json: overrides.sources_json ?? toJson(ctx.sources || [], []), memory_id: ctx.memoryId ?? null,
      valid_from: ctx.validFrom, valid_to: overrides.valid_to ?? null,
      last_confirmed_at: (attribution === 'owner_self' || ownerConfirmed) ? ctx.at : null,
      supersedes: overrides.supersedes ?? null, superseded_by: null,
      visibility: getEffectiveVisibility(def), sensitive_level: def.sensitiveLevel,
      needs_confirm: 0, needs_confirm_at: null, meta_json: '{}',
      created_at: ctx.t, updated_at: ctx.t,
    };
    db.prepare(`INSERT INTO owner_profile_slots(id, slot_key, value, value_norm, status, attribution, owner_confirmed, confidence, sources_json, memory_id, valid_from, valid_to, last_confirmed_at, supersedes, superseded_by, visibility, sensitive_level, needs_confirm, needs_confirm_at, meta_json, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      row.id, row.slot_key, row.value, row.value_norm, row.status, row.attribution, row.owner_confirmed, row.confidence,
      row.sources_json, row.memory_id, row.valid_from, row.valid_to, row.last_confirmed_at, row.supersedes, row.superseded_by,
      row.visibility, row.sensitive_level, row.needs_confirm, row.needs_confirm_at, row.meta_json, row.created_at, row.updated_at,
    );
    const after = slotRowById(id);
    writeRevision(`slot:${id}`, null, after, `slot_create_${def.slotKey}_${row.status}`);
    syncSlotMemory(id, { manual: ctx.manual === true });
    return slotRowById(id);
  }

  function supersedeRow(row, { by = null, at, reason = 'slot_superseded' } = {}) {
    const t = nowMs();
    const when = Number.isFinite(Number(at)) ? Number(at) : t;
    const updated = updateRowFields(row.id, { status: 'superseded', valid_to: when, superseded_by: by, needs_confirm: 0, needs_confirm_at: null }, t);
    writeRevision(`slot:${row.id}`, row, updated, reason);
    syncSlotMemory(row.id);
    return updated;
  }

  // ── 冲突记录 ────────────────────────────────────────────────────
  function openConflict({ slotKey, oldRow = null, newRow = null, oldValue, newValue, oldSources, newSources, status = 'open', at, resolvedBy = null, note = null }) {
    const t = nowMs();
    const when = Number.isFinite(Number(at)) ? Number(at) : t;
    const oldId = oldRow?.id ?? null;
    const newId = newRow?.id ?? null;
    const field = String(slotKey || oldRow?.slot_key || newRow?.slot_key || '');
    const ov = oldValue !== undefined ? oldValue : (oldRow?.value ?? null);
    const nv = newValue !== undefined ? newValue : (newRow?.value ?? null);
    const os = oldSources !== undefined ? oldSources : parseSources(oldRow);
    const ns = newSources !== undefined ? newSources : parseSources(newRow);
    if (status === 'open') {
      const dup = db.prepare("SELECT * FROM memory_conflicts WHERE kind = 'slot' AND status = 'open' AND field = ? AND old_id IS ? AND new_id IS ?").get(field, oldId, newId);
      if (dup) {
        const merged = mergeSources(safeJsonParse(dup.new_sources_json, []) || [], ns || []);
        db.prepare('UPDATE memory_conflicts SET new_sources_json = ? WHERE id = ?').run(toJson(merged, []), dup.id);
        return dup.id;
      }
    }
    const id = makeId('conf');
    db.prepare(`INSERT INTO memory_conflicts(id, old_id, new_id, field, old_value, new_value, old_sources_json, new_sources_json, status, created_at, resolved_at, resolved_by, kind, resolution_note)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, oldId, newId, field, ov, nv, toJson(os || [], []), toJson(ns || [], []), status, when,
      status === 'open' ? null : when, status === 'open' ? null : (resolvedBy || null), 'slot', note,
    );
    return id;
  }

  function resolveOpenConflicts(rowId, { asOld = null, asNew = null, by = 'owner', at, note = null } = {}) {
    const t = Number.isFinite(Number(at)) ? Number(at) : nowMs();
    const rows = db.prepare("SELECT * FROM memory_conflicts WHERE kind = 'slot' AND status = 'open' AND (old_id = ? OR new_id = ?)").all(rowId, rowId);
    for (const c of rows) {
      let status = null;
      if (c.new_id === rowId && asNew) status = asNew;
      else if (c.old_id === rowId && asOld) status = asOld;
      if (!status) continue;
      db.prepare('UPDATE memory_conflicts SET status = ?, resolved_at = ?, resolved_by = ?, resolution_note = ? WHERE id = ?')
        .run(status, t, String(by || 'owner'), note, c.id);
    }
  }

  function resolvePairConflict(oldId, newId, status, by = 'owner', at, note = null) {
    const t = Number.isFinite(Number(at)) ? Number(at) : nowMs();
    const rows = db.prepare("SELECT * FROM memory_conflicts WHERE kind = 'slot' AND status = 'open' AND old_id IS ? AND new_id IS ?").all(oldId ?? null, newId ?? null);
    for (const c of rows) {
      db.prepare('UPDATE memory_conflicts SET status = ?, resolved_at = ?, resolved_by = ?, resolution_note = ? WHERE id = ?')
        .run(status, t, String(by || 'owner'), note, c.id);
    }
  }

  // ── 矩阵核心操作 ────────────────────────────────────────────────
  /** 主人确认/裁决某行：置 active、owner_self、加 owner 来源；单值槽位同时把其它 active/disputed 行 supersede。 */
  function activateAsOwner(row, ctx, def, { single = !def?.multi, supersedeOthers = true, by = 'owner', note = null, reason } = {}) {
    const useDef = def || { slotKey: row.slot_key, multi: true };
    const t = ctx.t ?? nowMs();
    const at = Number.isFinite(Number(ctx.at)) ? Number(ctx.at) : t;
    const merged = mergeSources(parseSources(row), ctx.sources || []);
    let base = Number(row.confidence ?? 0.5);
    const inp = ctx.confidenceIn;
    if (inp !== undefined && Number.isFinite(Number(inp))) base = Math.max(base, clamp(inp));
    const conf = Math.max(floorOwner(), Math.min(maxConf(), Math.max(base, 0.9) + stepConf()));
    const others = (single && supersedeOthers)
      ? rowsByKey(row.slot_key).filter((r) => r.id !== row.id && r.value_norm !== row.value_norm && ['active', 'disputed'].includes(r.status) && (r.status !== 'active' || !r.valid_to))
      : [];
    for (const o of others) supersedeRow(o, { by: row.id, at, reason: reason || 'owner_supersedes' });
    const updated = updateRowFields(row.id, {
      status: 'active', valid_to: null, superseded_by: null,
      attribution: 'owner_self', owner_confirmed: 1, confidence: conf,
      sources_json: toJson(merged, []), last_confirmed_at: at,
      needs_confirm: 0, needs_confirm_at: null,
    }, t);
    writeRevision(`slot:${row.id}`, row, updated, reason || `slot_confirm_${useDef.slotKey}`);
    if (single) for (const o of others) resolvePairConflict(o.id, row.id, 'resolved_new', by, at, note);
    resolveOpenConflicts(row.id, { asOld: 'resolved_old', asNew: 'resolved_new', by, at, note });
    syncSlotMemory(row.id);
    for (const o of others) syncSlotMemory(o.id);
    return slotRowById(row.id);
  }

  /** 同值 reinforce：加来源、置信 +step（封顶/下限）、更新 last_confirmed_at。 */
  function reinforceRow(row, ctx, def, { owner = false } = {}) {
    if (row.status === 'disputed') {
      if (owner || ctx.attribution === 'owner_self' || ctx.ownerConfirmed) return activateAsOwner(row, ctx, def);
      return addEvidenceToDisputed(row, ctx, def);
    }
    const ownerAuth = owner || ctx.attribution === 'owner_self' || ctx.ownerConfirmed;
    let conf = Math.min(maxConf(), Number(row.confidence ?? 0.5) + stepConf());
    let attribution = row.attribution || 'third_party';
    let ownerConfirmed = !!row.owner_confirmed;
    if (ownerAuth) {
      ownerConfirmed = true; attribution = 'owner_self'; conf = Math.max(conf, floorOwner());
    } else if (!isOwnerRow(row)) {
      conf = Math.min(conf, capThird());
    }
    const merged = mergeSources(parseSources(row), ctx.sources || []);
    const updated = updateRowFields(row.id, {
      confidence: conf, attribution, owner_confirmed: ownerConfirmed ? 1 : 0,
      sources_json: toJson(merged, []), last_confirmed_at: ctx.at,
      needs_confirm: 0, needs_confirm_at: null,
    }, ctx.t);
    writeRevision(`slot:${row.id}`, row, updated, ownerAuth ? `slot_confirm_${def.slotKey}` : `slot_reinforce_${def.slotKey}`);
    let others = [];
    if (ownerAuth) {
      if (!def.multi) {
        others = rowsByKey(row.slot_key).filter((r) => r.id !== row.id && r.value_norm !== row.value_norm && ['active', 'disputed'].includes(r.status));
        for (const o of others) supersedeRow(o, { by: row.id, at: ctx.at, reason: 'owner_same_value_supersedes' });
      }
      resolveOpenConflicts(row.id, { asOld: 'resolved_old', asNew: 'resolved_new', by: 'owner', at: ctx.at });
    }
    syncSlotMemory(row.id);
    for (const o of others) syncSlotMemory(o.id);
    return slotRowById(row.id);
  }

  /** 旧=disputed 时第三方追加证据；达到 P2 且对方不足 P2 且非主人确认 → 解决为该方。 */
  function addEvidenceToDisputed(row, ctx, def) {
    const merged = mergeSources(parseSources(row), ctx.sources || []);
    let conf = Math.min(maxConf(), Number(row.confidence ?? 0.5) + stepConf());
    if (!isOwnerRow(row)) conf = Math.min(conf, capThird());
    const updated = updateRowFields(row.id, {
      sources_json: toJson(merged, []), confidence: conf, last_confirmed_at: ctx.at,
      needs_confirm: 0, needs_confirm_at: null,
    }, ctx.t);
    writeRevision(`slot:${row.id}`, row, updated, `slot_disputed_evidence_${def.slotKey}`);
    let current = updated;
    if (!def.multi && !isOwnerRow(updated)) {
      const minCount = minMultiSources();
      const newCount = independentKeys(merged).length;
      const others = rowsByKey(row.slot_key).filter((r) => r.id !== row.id && r.value_norm !== row.value_norm && ['active', 'disputed'].includes(r.status));
      const anyOwnerOther = others.some(isOwnerRow);
      const oppActive = others.filter((r) => r.status === 'active');
      const oppMax = Math.max(0, ...others.map((r) => independentKeys(parseSources(r)).length));
      if (!anyOwnerOther && oppActive.length > 0 && newCount >= minCount && oppMax < minCount) {
        for (const o of others) supersedeRow(o, { by: row.id, at: ctx.at, reason: 'p2_consensus_supersedes' });
        current = updateRowFields(row.id, { status: 'active', valid_to: null, superseded_by: null }, ctx.t);
        writeRevision(`slot:${row.id}`, updated, current, `slot_p2_resolved_${def.slotKey}`);
        for (const o of others) resolvePairConflict(o.id, row.id, 'resolved_new', 'p2_consensus', ctx.at, '多来源一致（P2）');
        syncSlotMemory(row.id);
        for (const o of others) syncSlotMemory(o.id);
      }
    }
    syncSlotMemory(row.id);
    return slotRowById(row.id);
  }

  function applySingle(rows, def, ctx) {
    const owner = ctx.attribution === 'owner_self' || ctx.ownerConfirmed;
    const norm = ctx.value_norm;
    const isActive = (r) => r.status === 'active' && !r.valid_to;
    const sameActive = rows.find((r) => r.value_norm === norm && isActive(r));
    const sameDisputed = rows.find((r) => r.value_norm === norm && r.status === 'disputed');
    const activeOthers = rows.filter((r) => r.value_norm !== norm && isActive(r));
    const disputedOthers = rows.filter((r) => r.value_norm !== norm && r.status === 'disputed');

    // 同值（任何人）→ reinforce
    if (sameActive) {
      const updated = reinforceRow(sameActive, ctx, def, { owner });
      return { ok: true, slot: updated, action: 'reinforced' };
    }
    // 新值与该槽位一个存疑候选同值
    if (sameDisputed) {
      if (owner) return { ok: true, slot: activateAsOwner(sameDisputed, ctx, def), action: 'confirmed' };
      const updated = addEvidenceToDisputed(sameDisputed, ctx, def);
      return { ok: true, slot: updated, action: updated.status === 'active' ? 'resolved_p2' : 'evidence' };
    }
    // 已有 active 旧值且不同值
    if (activeOthers.length) {
      if (owner) {
        const created = insertSlotRow(def, ctx, { status: 'active', supersedes: activeOthers[activeOthers.length - 1]?.id ?? null });
        for (const o of activeOthers) supersedeRow(o, { by: created.id, at: ctx.at, reason: 'owner_supersedes' });
        for (const o of disputedOthers) supersedeRow(o, { by: created.id, at: ctx.at, reason: 'owner_supersedes_disputed' });
        for (const o of activeOthers.concat(disputedOthers)) {
          openConflict({ slotKey: def.slotKey, oldRow: o, newRow: created, status: 'resolved_new', at: ctx.at, resolvedBy: 'owner_self' });
        }
        return { ok: true, slot: slotRowById(created.id), action: 'superseded' };
      }
      // third_party 新值 vs 已有 active 旧值
      const minCount = minMultiSources();
      const newCount = independentKeys(ctx.sources).length;
      const oldHasOwner = activeOthers.some(isOwnerRow);
      const oldMax = Math.max(0, ...activeOthers.map((r) => independentKeys(parseSources(r)).length));
      const bothP2 = !oldHasOwner && newCount >= minCount && oldMax >= minCount;
      const created = insertSlotRow(def, ctx, { status: 'disputed' });
      for (const o of activeOthers) {
        if (bothP2 && !isOwnerRow(o)) {
          const d = updateRowFields(o.id, { status: 'disputed' }, ctx.t);
          writeRevision(`slot:${o.id}`, o, d, `slot_disputed_by_conflict_${def.slotKey}`);
          syncSlotMemory(o.id);
        }
        openConflict({ slotKey: def.slotKey, oldRow: o, newRow: created, status: 'open', at: ctx.at });
      }
      for (const o of disputedOthers) openConflict({ slotKey: def.slotKey, oldRow: o, newRow: created, status: 'open', at: ctx.at });
      return { ok: true, slot: slotRowById(created.id), action: 'disputed', conflict: true };
    }
    // 没有 active 旧值，只有其它 disputed 候选
    if (disputedOthers.length) {
      if (owner) {
        const created = insertSlotRow(def, ctx, { status: 'active', supersedes: disputedOthers[disputedOthers.length - 1]?.id ?? null });
        for (const o of disputedOthers) supersedeRow(o, { by: created.id, at: ctx.at, reason: 'owner_supersedes_disputed' });
        for (const o of disputedOthers) openConflict({ slotKey: def.slotKey, oldRow: o, newRow: created, status: 'resolved_new', at: ctx.at, resolvedBy: 'owner_self' });
        return { ok: true, slot: slotRowById(created.id), action: 'superseded' };
      }
      const created = insertSlotRow(def, ctx, { status: 'disputed' });
      for (const o of disputedOthers) openConflict({ slotKey: def.slotKey, oldRow: o, newRow: created, status: 'open', at: ctx.at });
      return { ok: true, slot: slotRowById(created.id), action: 'disputed', conflict: true };
    }
    // 首次出现：active（第三方也 active，但未确认且置信封顶）
    const created = insertSlotRow(def, ctx, { status: 'active' });
    return { ok: true, slot: slotRowById(created.id), action: 'added' };
  }

  function applyMulti(rows, def, ctx) {
    const owner = ctx.attribution === 'owner_self' || ctx.ownerConfirmed;
    const norm = ctx.value_norm;
    const isActive = (r) => r.status === 'active' && !r.valid_to;
    const sameActive = rows.find((r) => r.value_norm === norm && isActive(r));
    const sameDisputed = rows.find((r) => r.value_norm === norm && r.status === 'disputed');
    const sameSuperseded = rows.filter((r) => r.value_norm === norm && r.status === 'superseded')
      .sort((a, b) => Number(b.updated_at || 0) - Number(a.updated_at || 0))[0];
    if (sameActive) {
      const updated = reinforceRow(sameActive, ctx, def, { owner });
      return { ok: true, slot: updated, action: 'reinforced' };
    }
    if (sameDisputed) {
      if (owner) return { ok: true, slot: activateAsOwner(sameDisputed, ctx, def, { single: false }), action: 'confirmed' };
      const updated = addEvidenceToDisputed(sameDisputed, ctx, def);
      return { ok: true, slot: updated, action: 'evidence' };
    }
    if (sameSuperseded && !owner) {
      // 主人曾移除/替换过的值，第三方不能自动重新生效
      const created = insertSlotRow(def, ctx, { status: 'disputed', supersedes: sameSuperseded.id });
      openConflict({ slotKey: def.slotKey, oldRow: sameSuperseded, newRow: created, status: 'open', at: ctx.at });
      return { ok: true, slot: slotRowById(created.id), action: 'disputed', conflict: true };
    }
    // 多值槽位：不同值直接并存
    const created = insertSlotRow(def, ctx, { status: 'active', supersedes: sameSuperseded?.id ?? null });
    return { ok: true, slot: slotRowById(created.id), action: 'added' };
  }

  // ── 写入 API ────────────────────────────────────────────────────
  /**
   * 写入/设置槽位值（单值槽位走 §5.2 冲突矩阵；多值槽位按 value_norm 去重并存）。
   * 支持 setSlot({slotKey,value,...}) 或 setSlot(slotKey, value, opts)。
   */
  function setSlot(a, b, c) {
    let opts;
    if (a && typeof a === 'object' && !Array.isArray(a)) opts = { ...a };
    else opts = { ...(c || {}), slotKey: a, value: b };
    const slotKey = String(opts.slotKey ?? opts.slot_key ?? '').trim();
    const def = getSlotDef(slotKey);
    if (!def) return { ok: false, code: 'unknown_slot', error: `未知槽位：${slotKey}` };
    const normalized = normalizeSlotValue(def, opts.value, cfg());
    if (!normalized.ok) return normalized;
    const { attribution, ownerConfirmed } = normalizeAttr(opts);
    const t = nowMs();
    const eventAtRaw = opts.eventAt ?? opts.event_at;
    const at = Number.isFinite(Number(eventAtRaw)) ? Number(eventAtRaw) : t;
    const validFromRaw = opts.validFrom ?? opts.valid_from;
    const validFrom = Number.isFinite(Number(validFromRaw)) ? Number(validFromRaw) : at;
    const sources = normalizeSourcesLoose(opts.sources ?? opts.source ?? opts.evidence, {
      attr: attribution, at, ensureOwner: attribution === 'owner_self', note: opts.note ?? opts.reason,
    });
    const auto = opts.auto === true;
    const high = def.sensitiveLevel === HIGH_SENSITIVE;
    const blockedAuto = auto && !def.autoExtract && attribution !== 'owner_self' && !ownerConfirmed;
    // inferred 不入库；高敏感第三方只待确认；自动提取且槽位未开 autoExtract 的第三方值也只待确认
    if (attribution === 'inferred' || (high && attribution !== 'owner_self' && !ownerConfirmed) || blockedAuto) {
      const code = attribution === 'inferred' ? 'inferred' : (high ? 'high_sensitive_third_party' : 'auto_extract_disabled');
      queuePending({ slotKey, value: normalized.value, valueNorm: normalized.value_norm, attribution, ownerConfirmed, confidence: opts.confidence, sources, reason: code, eventAt: at });
      return { ok: true, pending: true, status: 'pending', slot: null, code, slotKey, value: normalized.value, valueNorm: normalized.value_norm };
    }
    const ctx = {
      slotKey, value: normalized.value, value_norm: normalized.value_norm, attribution, ownerConfirmed,
      confidenceIn: opts.confidence, sources, at, t, validFrom, memoryId: opts.memoryId ?? opts.memory_id ?? null,
      manual: opts.manual === true,
    };
    let result;
    transaction(db, () => {
      const rows = rowsByKey(slotKey);
      result = def.multi ? applyMulti(rows, def, ctx) : applySingle(rows, def, ctx);
    });
    return { ...result, slot: parseSlot(result.slot), slotKey, value: normalized.value, valueNorm: normalized.value_norm };
  }

  function addSlot(a, b, c) {
    const opts = (a && typeof a === 'object' && !Array.isArray(a)) ? { ...a } : { ...(c || {}), slotKey: a, value: b };
    return setSlot(opts);
  }

  /** 移除槽位值：主人（owner_self / confirmed）→ superseded；第三方 → 只记冲突/标 disputed，不取代。 */
  function removeSlot(a, b, c) {
    let opts;
    if (a && typeof a === 'object' && !Array.isArray(a)) opts = { ...a };
    else opts = { ...(c || {}), slotKey: a, value: b };
    const slotKey = String(opts.slotKey ?? opts.slot_key ?? '').trim();
    const def = getSlotDef(slotKey);
    if (!def) return { ok: false, code: 'unknown_slot', error: `未知槽位：${slotKey}` };
    const { attribution, ownerConfirmed } = normalizeAttr(opts);
    const owner = attribution === 'owner_self' || ownerConfirmed;
    const t = nowMs();
    const at = Number.isFinite(Number(opts.eventAt ?? opts.event_at)) ? Number(opts.eventAt ?? opts.event_at) : t;
    let valueNorm = null;
    if (opts.value !== undefined && opts.value !== null && String(opts.value).trim() !== '') {
      const n = normalizeSlotValue(def, opts.value, cfg());
      if (!n.ok) return n;
      valueNorm = n.value_norm;
    }
    const rows = rowsByKey(slotKey).filter((r) => ['active', 'disputed'].includes(r.status) && (valueNorm === null || r.value_norm === valueNorm));
    if (!rows.length) return { ok: false, code: 'not_found', error: '没有匹配的生效/存疑槽位值' };
    const newSources = normalizeSourcesLoose(opts.sources ?? opts.source ?? opts.evidence, {
      attr: attribution, at, ensureOwner: owner, note: opts.note ?? opts.reason,
    });
    const conflictIds = [];
    const touched = [];
    transaction(db, () => {
      if (owner) {
        for (const r of rows) {
          touched.push(supersedeRow(r, { by: opts.newSlotId ?? null, at, reason: 'owner_remove' }));
          resolveOpenConflicts(r.id, { asOld: 'resolved_old', asNew: 'resolved_new', by: 'owner', at, note: 'owner_remove' });
        }
        return;
      }
      for (const r of rows) {
        let cur = r;
        if (!isOwnerRow(r)) {
          if (r.status === 'active') {
            const conf = Math.max(0, Number(r.confidence ?? 0.5) - stepConf());
            cur = updateRowFields(r.id, { status: 'disputed', confidence: conf }, t);
            writeRevision(`slot:${r.id}`, r, cur, `slot_third_party_disputed_${slotKey}`);
            syncSlotMemory(r.id);
          }
        }
        conflictIds.push(openConflict({
          slotKey, oldRow: cur, newRow: null, oldValue: cur.value,
          newValue: opts.newValue ?? '（第三方称不再喜欢/不成立）',
          oldSources: parseSources(cur), newSources, status: 'open', at,
        }));
        touched.push(cur);
      }
    });
    return {
      ok: true, removed: owner ? touched.length : 0, disputed: owner ? 0 : touched.length,
      conflictIds, slots: touched.map((r) => parseSlot(slotRowById(r.id))),
    };
  }

  function findTargetRow(target, opts = {}) {
    let mergedOpts = opts;
    let id = null; let slotKey = null; let value;
    if (target && typeof target === 'object') {
      mergedOpts = { ...target, ...opts };
      id = target.id ?? null; slotKey = target.slotKey ?? target.slot_key ?? null; value = target.value;
    } else if (typeof target === 'string' && !(opts.slotKey || opts.slot_key || opts.value !== undefined)) {
      if (target.startsWith('slot_')) id = target; else slotKey = target;
    } else {
      slotKey = opts.slotKey ?? opts.slot_key ?? (typeof target === 'string' ? target : null);
      value = opts.value;
    }
    if (id) {
      const r = slotRowById(id);
      return { row: r, def: r ? getSlotDef(r.slot_key) : null, opts: mergedOpts, error: r ? null : { ok: false, code: 'not_found', error: `槽位不存在：${id}` } };
    }
    if (!slotKey) return { row: null, def: null, opts: mergedOpts, error: { ok: false, code: 'invalid_target', error: '需要槽位 id 或 slotKey' } };
    const def = getSlotDef(String(slotKey));
    if (!def) return { row: null, def: null, opts: mergedOpts, error: { ok: false, code: 'unknown_slot', error: `未知槽位：${slotKey}` } };
    let rows = rowsByKey(def.slotKey).filter((r) => ['active', 'disputed'].includes(r.status));
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      const n = normalizeSlotValue(def, value, cfg());
      if (!n.ok) return { row: null, def, opts: mergedOpts, error: n };
      rows = rows.filter((r) => r.value_norm === n.value_norm);
      const pick = rows.find((r) => r.status === 'active') || rows.find((r) => r.status === 'disputed') || null;
      return { row: pick, def, opts: mergedOpts, error: pick ? null : { ok: false, code: 'not_found', error: '没有匹配的槽位值' } };
    }
    if (rows.length === 1) return { row: rows[0], def, opts: mergedOpts, error: null };
    const disputed = rows.filter((r) => r.status === 'disputed');
    if (disputed.length === 1) return { row: disputed[0], def, opts: mergedOpts, error: null };
    return { row: null, def, opts: mergedOpts, error: { ok: false, code: rows.length ? 'ambiguous' : 'not_found', error: rows.length ? '匹配到多个槽位值，请指定 value 或 id' : '没有生效/存疑的槽位值' } };
  }

  /** 主人确认：追加 owner_self 来源、不删旧来源；同值 active → reinforce，disputed → 转正并取代冲突方。 */
  function confirmSlot(target, extra = {}) {
    const found = findTargetRow(target, extra);
    if (found.error) return found.error;
    const { row, def, opts } = found;
    if (!row || !def) return { ok: false, code: 'not_found', error: '槽位不存在或没有匹配的值' };
    const t = nowMs();
    const at = Number.isFinite(Number(opts.eventAt ?? opts.event_at)) ? Number(opts.eventAt ?? opts.event_at) : t;
    const sources = normalizeSourcesLoose(opts.sources ?? opts.source ?? opts.evidence, {
      attr: 'owner_self', at, ensureOwner: true, note: opts.note ?? opts.reason,
    });
    const ctx = {
      slotKey: row.slot_key, value: row.value, value_norm: row.value_norm,
      attribution: 'owner_self', ownerConfirmed: true, confidenceIn: opts.confidence,
      sources, at, t, validFrom: row.valid_from ?? at, memoryId: null,
    };
    let updated = null;
    transaction(db, () => {
      if (row.status === 'active') updated = reinforceRow(row, ctx, def, { owner: true });
      else if (row.status === 'disputed') updated = activateAsOwner(row, ctx, def, { single: !def.multi });
    });
    if (!updated) return { ok: false, code: 'invalid_status', error: `槽位状态为 ${row.status}，不能确认` };
    return { ok: true, slot: parseSlot(updated), slotKey: row.slot_key, value: row.value };
  }

  /** 标记存疑（不再默认注入）；如带 newValue 则写入 memory_conflicts 供裁决。 */
  function disputeSlot(target, extra = {}) {
    const found = findTargetRow(target, extra);
    if (found.error) return found.error;
    const { row, def, opts } = found;
    if (!row || !def) return { ok: false, code: 'not_found', error: '槽位不存在或没有匹配的值' };
    if (!['active', 'disputed'].includes(row.status)) return { ok: false, code: 'invalid_status', error: `槽位状态为 ${row.status}` };
    const t = nowMs();
    const at = Number.isFinite(Number(opts.eventAt ?? opts.event_at)) ? Number(opts.eventAt ?? opts.event_at) : t;
    const attribution = opts.attribution === 'owner_self' ? 'owner_self' : 'third_party';
    const sources = normalizeSourcesLoose(opts.sources ?? opts.source ?? opts.evidence, { attr: attribution, at, ensureOwner: attribution === 'owner_self' });
    let updated = row; let conflictId = null;
    transaction(db, () => {
      if (row.status === 'active') {
        updated = updateRowFields(row.id, { status: 'disputed', needs_confirm: 0, needs_confirm_at: null }, t);
        writeRevision(`slot:${row.id}`, row, updated, `slot_dispute_${row.slot_key}`);
        syncSlotMemory(row.id);
      }
      conflictId = openConflict({
        slotKey: row.slot_key, oldRow: updated, newRow: null, oldValue: updated.value,
        newValue: opts.newValue ?? '（存疑）', oldSources: parseSources(updated), newSources: sources, status: 'open', at,
      });
    });
    return { ok: true, slot: parseSlot(slotRowById(row.id)), conflictId };
  }

  // ── 读取 API ────────────────────────────────────────────────────
  function listSlots({ slotKey, includeInactive = false, status } = {}) {
    const rows = slotKey
      ? db.prepare('SELECT * FROM owner_profile_slots WHERE slot_key = ? ORDER BY created_at ASC, id ASC').all(String(slotKey))
      : db.prepare('SELECT * FROM owner_profile_slots ORDER BY slot_key ASC, created_at ASC, id ASC').all();
    const out = [];
    for (const r of rows) {
      if (!includeInactive && !(r.status === 'active' && !r.valid_to)) continue;
      if (status && status !== 'all' && r.status !== status) continue;
      out.push(parseSlot(r));
    }
    return out;
  }

  function getSlot(id) { return parseSlot(slotRowById(id)); }

  /** 按槽位分组的 active 值（含 attribution / 置信 / 来源 / 生效可见性）。 */
  function getOwnerProfile(opts = {}) {
    const items = listSlots({ includeInactive: false });
    const profile = {};
    for (const s of items) { if (!profile[s.slot_key]) profile[s.slot_key] = []; profile[s.slot_key].push(s); }
    const groups = {};
    for (const def of listDefs()) {
      const values = profile[def.slotKey] || [];
      if (!values.length && opts.includeEmpty !== true) continue;
      groups[def.slotKey] = { def, values };
    }
    return { ok: true, ownerEntityId: ownerEntityId(), profile, slots: profile, groups, items, count: items.length };
  }

  function listConflicts({ status, kind = 'all', field } = {}) {
    const where = [];
    const params = [];
    if (kind && kind !== 'all' && kind !== '*') { where.push('kind = ?'); params.push(String(kind)); }
    if (status && status !== 'all') { where.push('status = ?'); params.push(String(status)); }
    if (field) { where.push('field = ?'); params.push(String(field)); }
    const sql = `SELECT * FROM memory_conflicts ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC`;
    return db.prepare(sql).all(...params).map(parseConflict);
  }

  function resolveSlotConflict(conflict, status, { by = 'owner', note = null, t = nowMs() } = {}) {
    const oldRow = conflict.old_id ? slotRowById(conflict.old_id) : null;
    const newRow = conflict.new_id ? slotRowById(conflict.new_id) : null;
    if (!oldRow && !newRow) return;
    const slotKey = conflict.field || oldRow?.slot_key || newRow?.slot_key;
    const def = getSlotDef(slotKey);
    const ownerCtx = (row) => ({
      slotKey: row.slot_key, value: row.value, value_norm: row.value_norm,
      attribution: 'owner_self', ownerConfirmed: true, confidenceIn: undefined,
      sources: [{ attribution: 'owner_self', entityId: 'ent_owner', at: t, note: `主人裁决（${status}）` }],
      at: t, t, validFrom: row.valid_from ?? t, memoryId: null,
    });
    if (status === 'resolved_new') {
      if (newRow) activateAsOwner(newRow, ownerCtx(newRow), def, { single: !def?.multi, by, note, reason: 'conflict_resolved_new' });
      else if (oldRow) supersedeRow(oldRow, { by: null, at: t, reason: 'conflict_resolved_new' });
    } else if (status === 'resolved_old') {
      if (oldRow) activateAsOwner(oldRow, ownerCtx(oldRow), def, { single: !def?.multi, by, note, reason: 'conflict_resolved_old' });
    } else if (status === 'both_kept') {
      if (def?.multi) {
        for (const r of [oldRow, newRow]) {
          if (r && r.status === 'disputed') {
            const u = updateRowFields(r.id, { status: 'active', valid_to: null }, t);
            writeRevision(`slot:${r.id}`, r, u, 'conflict_both_kept');
            syncSlotMemory(r.id);
          }
        }
      }
    }
  }

  /** 裁决冲突：resolution = resolved_new | resolved_old | both_kept | ignored（也接受 new/old/keep_both/ignore 及 {status,by,note}）。 */
  function resolveConflict(id, resolution) {
    const conflict = db.prepare('SELECT * FROM memory_conflicts WHERE id = ?').get(String(id));
    if (!conflict) return { ok: false, code: 'not_found', error: `冲突不存在：${id}` };
    if (conflict.status !== 'open') return { ok: false, code: 'not_open', conflict: parseConflict(conflict) };
    let res = resolution; let by = 'owner'; let note = null;
    if (res && typeof res === 'object') {
      note = res.note ?? null;
      by = res.by ?? res.resolvedBy ?? res.resolved_by ?? 'owner';
      res = res.status ?? res.resolution ?? res.action;
    }
    const map = {
      new: 'resolved_new', resolved_new: 'resolved_new', use_new: 'resolved_new', new_wins: 'resolved_new',
      old: 'resolved_old', resolved_old: 'resolved_old', use_old: 'resolved_old', old_wins: 'resolved_old', keep_old: 'resolved_old',
      keep_both: 'both_kept', both_kept: 'both_kept', keep: 'both_kept',
      ignore: 'ignored', ignored: 'ignored',
    };
    const status = map[String(res || '').toLowerCase()];
    if (!status) return { ok: false, code: 'invalid_resolution', error: `未知裁决结果：${res}` };
    const t = nowMs();
    const isSlot = conflict.kind === 'slot' || String(conflict.old_id || '').startsWith('slot_') || String(conflict.new_id || '').startsWith('slot_');
    transaction(db, () => {
      if (isSlot) resolveSlotConflict(conflict, status, { by, note, t });
      db.prepare('UPDATE memory_conflicts SET status = ?, resolved_at = ?, resolved_by = ?, resolution_note = ? WHERE id = ?')
        .run(status, t, String(by || 'owner'), note, conflict.id);
      writeRevision(`slot:${conflict.old_id || conflict.new_id || conflict.field}`, conflict,
        { ...conflict, status, resolved_at: t, resolved_by: String(by || 'owner') }, `conflict_${status}`);
    });
    return { ok: true, conflict: parseConflict(db.prepare('SELECT * FROM memory_conflicts WHERE id = ?').get(conflict.id)) };
  }

  // ── 过期待确认 ──────────────────────────────────────────────────
  /**
   * 可变槽位超过 confirmAfterDays 未被主人确认/新证据 reinforce → needs_confirm=1（只标记，不改值、不改 active）。
   */
  function markStaleSlots(nowArg) {
    const t = Number.isFinite(Number(nowArg)) ? Number(nowArg) : nowMs();
    const defs = new Map(listDefs().map((d) => [d.slotKey, d]));
    const cfgDefault = Number(cfg().ownerProfile?.confirmAfterDays ?? 180);
    const rows = db.prepare("SELECT * FROM owner_profile_slots WHERE status = 'active' AND (valid_to IS NULL OR valid_to = 0) AND COALESCE(needs_confirm, 0) = 0").all();
    const ids = [];
    transaction(db, () => {
      for (const row of rows) {
        const def = defs.get(row.slot_key);
        if (!def || !def.mutable) continue;
        const days = Number.isFinite(Number(def.confirmAfterDays)) && def.confirmAfterDays !== null ? Number(def.confirmAfterDays) : cfgDefault;
        if (!(days > 0)) continue;
        const last = Number(row.last_confirmed_at ?? row.valid_from ?? row.created_at ?? 0);
        if (!last || t - last < days * 86400000) continue;
        const updated = updateRowFields(row.id, { needs_confirm: 1, needs_confirm_at: t }, t);
        writeRevision(`slot:${row.id}`, row, updated, `slot_needs_confirm_${row.slot_key}`);
        syncSlotMemory(row.id);
        ids.push(row.id);
      }
    });
    return { ok: true, marked: ids.length, ids, at: t };
  }

  // ── 整理器 profileOps ──────────────────────────────────────────
  function makeRevId(slot, slotKey) {
    return slot?.id ? `slot:${slot.id}` : `slot:${slotKey || 'unknown'}`;
  }

  /**
   * 批量应用整理器产出的 profileOps（set/add/remove/confirm/dispute）。
   * 每项都写 memory_revisions（memory_id = `slot:<id>`，无槽位时 `slot:<slotKey>`）。单项失败不中断整批。
   */
  function applyProfileOps(opsInput, opts = {}) {
    const list = Array.isArray(opsInput) ? opsInput
      : (Array.isArray(opsInput?.ops) ? opsInput.ops : (Array.isArray(opsInput?.profileOps) ? opsInput.profileOps : []));
    const t = Number.isFinite(Number(opts.now)) ? Number(opts.now) : nowMs();
    const auto = opts.auto !== undefined ? opts.auto !== false : true;
    const results = [];
    for (let i = 0; i < list.length; i++) {
      const op = (list[i] && typeof list[i] === 'object') ? list[i] : {};
      const kind = String(op.op ?? op.action ?? '').toLowerCase();
      const slotKey = String(op.slotKey ?? op.slot_key ?? '');
      const common = { ...op, auto, eventAt: op.eventAt ?? op.event_at ?? t };
      let r;
      try {
        if (kind === 'set') r = setSlot(common);
        else if (kind === 'add') r = addSlot(common);
        else if (kind === 'remove' || kind === 'retract') r = removeSlot(common);
        else if (kind === 'confirm') r = confirmSlot(common);
        else if (kind === 'dispute') r = disputeSlot(common);
        else r = { ok: false, code: 'unknown_op', error: `未知 profile op：${kind}` };
      } catch (e) {
        r = { ok: false, code: 'exception', error: String(e?.message || e) };
      }
      const slot = r?.slot || null;
      const revId = makeRevId(slot, slotKey);
      writeRevision(revId, null, {
        op: kind, index: i, slotKey, ok: !!r?.ok, pending: !!r?.pending,
        code: r?.code || null, slotId: slot?.id || null, value: slot?.value ?? op.value ?? null,
      }, `profile_op:${kind}`);
      results.push({
        index: i, op: kind, slotKey, ok: !!r?.ok, pending: !!r?.pending, code: r?.code || null,
        slot: slot || null, result: r,
      });
    }
    const applied = results.filter((x) => x.result?.ok && !x.result?.pending).length;
    const pending = results.filter((x) => x.result?.pending).length;
    const failed = results.filter((x) => !x.result?.ok).length;
    return { ok: failed === 0, results, applied, pending, failed };
  }

  return {
    db, memory,
    getSlotDefs, getSlotDef, addCustomSlotDef, updateSlotDef, getEffectiveVisibility,
    setSlot, addSlot, removeSlot, confirmSlot, disputeSlot, listSlots, getSlot, getOwnerProfile,
    listConflicts, resolveConflict, markStaleSlots, applyProfileOps,
  };
}

/** installOwnerSlots 复制到 memory 上的常用方法名。 */
export const SLOT_METHODS = Object.freeze([
  'getSlotDefs', 'getSlotDef', 'addCustomSlotDef', 'updateSlotDef', 'getEffectiveVisibility',
  'setSlot', 'addSlot', 'removeSlot', 'confirmSlot', 'disputeSlot', 'listSlots', 'getSlot', 'getOwnerProfile',
  'listConflicts', 'resolveConflict', 'markStaleSlots', 'applyProfileOps',
]);

/** 把槽位服务挂到 memory 上（memory.ownerSlots / memory.slots + 常用方法副本）。 */
export function installOwnerSlots(memory) {
  if (!memory || !memory.db) throw new Error('installOwnerSlots 需要 memory 服务（含 db）');
  const svc = createOwnerSlotsService({
    db: memory.db,
    config: memory.config || {},
    logger: memory.logger || null,
    now: typeof memory.now === 'function' ? memory.now : () => Date.now(),
    memory,
  });
  memory.ownerSlots = svc;
  memory.slots = svc;
  for (const name of SLOT_METHODS) memory[name] = svc[name].bind(svc);
  return svc;
}
