// 人物/实体登记表（增强 1）：实体解析、平台账号、场景别名、群成员、合并/拆分与修订。
// 设计要点：
//  - 解析顺序：platform+account_id 精确 → 场景内 alias → 全局 alias → 新建；
//  - 绝不只凭同名合并：带账号的发送者遇到「已有账号的实体」的同名 alias 时不会认领，跨平台账号只能手动 link/merge；
//  - 只被提到、没有账号的新实体 needs_review=1；来自消息发送者的新实体带 account 绑定；
//  - 合并后旧 id 保留 merged_into，所有读路径重定向到存活实体；合并/拆分/绑定/别名变更写 memory_revisions（memory_id = `entity:<id>`）。
import { transaction } from '../db.js';
import { ensureMemorySchema } from './schema.js';
import { memoryConfig } from './defaults.js';
import { newId as makeId, normalizeAlias, safeJsonParse, toJson, tokenize } from '../util.js';

const ENTITY_TYPES = new Set(['person', 'group', 'pet', 'org', 'place', 'other']);

/** config 可能是完整插件配置（含 .memory）或已是 memory 段；统一成完整 memory 配置。 */
function pickMemoryConfig(config) {
  if (config && typeof config === 'object' && config.memory && typeof config.memory === 'object') {
    return memoryConfig(config);
  }
  return memoryConfig({ memory: config && typeof config === 'object' ? config : {} });
}

function parseEntityRow(row) {
  if (!row) return null;
  return {
    ...row,
    is_owner: !!row.is_owner,
    needs_review: !!row.needs_review,
    merged_into: row.merged_into || null,
  };
}

function parseAccountRow(row) {
  if (!row) return null;
  return { ...row, is_primary: !!row.is_primary };
}

function parseAliasRow(row) {
  if (!row) return null;
  return { ...row };
}

/** 把配置里的账号值拆成账号字符串数组（支持 逗号/空格/数组/数字）。 */
function accountValues(raw) {
  if (raw === null || raw === undefined) return [];
  if (Array.isArray(raw)) return raw.flatMap(accountValues);
  if (typeof raw === 'object') {
    const v = raw.accountId ?? raw.account_id ?? raw.id ?? raw.uid ?? raw.mid;
    return v === undefined ? [] : accountValues(v);
  }
  return String(raw).split(/[\s,，;；、]+/).map((s) => s.trim()).filter(Boolean);
}

function scenePlatform(sceneKey) {
  return String(sceneKey || '').split(':')[0] || '';
}

function isGroupScene(sceneKey) {
  return /(^|:)group(:|$)/.test(String(sceneKey || ''));
}

function minTime(a, b) {
  const list = [a, b].map(Number).filter((n) => Number.isFinite(n) && n > 0);
  return list.length ? Math.min(...list) : null;
}

function maxTime(a, b) {
  const list = [a, b].map(Number).filter((n) => Number.isFinite(n) && n > 0);
  return list.length ? Math.max(...list) : null;
}

/**
 * 创建实体登记表服务。
 * @param {object} deps
 * @param {import('node:sqlite').DatabaseSync} deps.db
 * @param {object} [deps.config] 插件完整配置或 memory 段
 * @param {object} [deps.logger]
 * @param {() => number|number} [deps.now]
 * @param {object} [deps.memory] memory 服务（用于 audit 与安装）
 * @param {object} [deps.hooks] { onMerge({db,fromId,toId,from,keeper,memory}) } 供关系层等外部模块同步重指
 */
export function createEntityRegistry({ db, config = {}, logger = null, now = () => Date.now(), memory = null, hooks = {} } = {}) {
  if (!db) throw new Error('createEntityRegistry 需要 db（DatabaseSync）');
  ensureMemorySchema(db);

  const nowMs = () => {
    const v = typeof now === 'function' ? now() : now;
    const n = Number(v);
    return Number.isFinite(n) ? n : Date.now();
  };
  const cfg = () => pickMemoryConfig(config);
  const entCfg = () => cfg().entities || {};
  const ownerEntityId = () => String(entCfg().ownerEntityId || 'ent_owner');
  const selfEntityId = () => String(entCfg().selfEntityId || 'ent_self');

  // ── 通用小工具 ──────────────────────────────────────────────────
  const tableCols = new Map();
  function hasColumn(table, column) {
    if (!tableCols.has(table)) {
      try { tableCols.set(table, new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name))); }
      catch { tableCols.set(table, new Set()); }
    }
    return tableCols.get(table).has(column);
  }

  function writeRevision(memoryId, beforeRaw, afterRaw, reason = '') {
    try {
      db.prepare('INSERT INTO memory_revisions(id, memory_id, before_json, after_json, reason, evidence_ids_json, model, created_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(makeId('rev'), String(memoryId), beforeRaw ? JSON.stringify(beforeRaw) : null, afterRaw ? JSON.stringify(afterRaw) : null, String(reason || ''), '[]', null, nowMs());
    } catch (e) {
      logger?.debug?.(`实体修订记录失败：${e?.message || e}`);
    }
  }

  function audit(action, detail = {}) {
    try {
      if (memory && typeof memory.audit === 'function') { memory.audit(action, { actor: detail.actor || 'system', detail }); return; }
      db.prepare('INSERT INTO audit_log(at, scene_key, actor, action, query, memory_ids_json, detail_json) VALUES (?,?,?,?,?,?,?)')
        .run(nowMs(), '', 'system', String(action), '', '[]', toJson(detail, {}));
    } catch { /* 审计失败不影响主流程 */ }
  }

  function rawEntity(id) {
    return db.prepare('SELECT * FROM entities WHERE id = ?').get(String(id)) || null;
  }

  /** 读时重定向：沿 merged_into 链找到最终存活实体 id；环路/不存在返回 null。 */
  function resolveEntityId(id) {
    if (id && typeof id === 'object') id = id.id ?? id.entityId ?? id.entity_id ?? '';
    let cur = String(id || '');
    const seen = new Set();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const row = db.prepare('SELECT id, merged_into FROM entities WHERE id = ?').get(cur);
      if (!row) return null;
      if (!row.merged_into) return row.id;
      cur = String(row.merged_into);
    }
    return null;
  }

  function snapshotEntity(id) {
    const row = rawEntity(id);
    if (!row) return null;
    return {
      entity: { ...row },
      accounts: db.prepare('SELECT * FROM entity_accounts WHERE entity_id = ? ORDER BY platform, account_id').all(id).map((r) => ({ ...r })),
      aliases: db.prepare('SELECT * FROM entity_aliases WHERE entity_id = ? ORDER BY alias_norm, kind, scene_key').all(id).map((r) => ({ ...r })),
      memoryLinks: Number(db.prepare('SELECT COUNT(*) AS c FROM memory_entities WHERE entity_id = ?').get(id)?.c || 0),
      groupMembers: Number(db.prepare('SELECT COUNT(*) AS c FROM group_members WHERE entity_id = ? OR group_entity_id = ?').get(id, id)?.c || 0),
    };
  }

  // ── 实体读写 ────────────────────────────────────────────────────
  function getEntity(id) {
    const original = String(id ?? '');
    if (!original) return null;
    const targetId = resolveEntityId(original);
    if (!targetId) return null;
    const row = rawEntity(targetId);
    const accounts = db.prepare('SELECT * FROM entity_accounts WHERE entity_id = ? ORDER BY is_primary DESC, platform, account_id').all(targetId).map(parseAccountRow);
    const aliases = db.prepare('SELECT * FROM entity_aliases WHERE entity_id = ? ORDER BY alias_norm, kind, scene_key').all(targetId).map(parseAliasRow);
    return {
      ...parseEntityRow(row),
      accounts,
      aliases,
      redirectedFrom: targetId !== original ? original : null,
    };
  }

  function createEntity({ id, type = 'person', canonicalName, name, note = '', needsReview = false, isOwner = false, at } = {}) {
    const t = Number.isFinite(Number(at)) ? Number(at) : nowMs();
    const entType = ENTITY_TYPES.has(type) ? type : 'person';
    const canonical = String(canonicalName ?? name ?? '').trim() || (entType === 'group' ? '未命名群' : '未命名实体');
    const eid = id ? String(id) : makeId(`ent_${entType}`);
    transaction(db, () => {
      if (isOwner) db.prepare('UPDATE entities SET is_owner = 0 WHERE is_owner = 1').run();
      db.prepare('INSERT INTO entities(id, type, canonical_name, note, is_owner, merged_into, needs_review, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(eid, entType, canonical, String(note || ''), isOwner ? 1 : 0, null, needsReview ? 1 : 0, t, t);
      writeRevision(`entity:${eid}`, null, snapshotEntity(eid), 'entity_create');
    });
    return getEntity(eid);
  }

  // ── 别名 ────────────────────────────────────────────────────────
  function upsertAlias(entityId, alias, { kind = 'nickname', sceneKey = '', weight = 1, at } = {}) {
    const text = String(alias ?? '').trim();
    const aliasNorm = normalizeAlias(text);
    if (!aliasNorm) return null;
    const t = Number.isFinite(Number(at)) ? Number(at) : nowMs();
    const scene = String(sceneKey || '');
    const existing = db.prepare('SELECT * FROM entity_aliases WHERE entity_id = ? AND alias_norm = ? AND kind = ? AND scene_key = ?')
      .get(entityId, aliasNorm, kind, scene);
    if (existing) {
      db.prepare('UPDATE entity_aliases SET alias = ?, weight = MAX(COALESCE(weight, 0), ?), last_seen_at = ? WHERE entity_id = ? AND alias_norm = ? AND kind = ? AND scene_key = ?')
        .run(text, Number(weight) || 1, t, entityId, aliasNorm, kind, scene);
    } else {
      db.prepare('INSERT INTO entity_aliases(entity_id, alias, alias_norm, kind, scene_key, weight, first_seen_at, last_seen_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(entityId, text, aliasNorm, kind, scene, Number(weight) || 1, t, t);
    }
    return parseAliasRow(db.prepare('SELECT * FROM entity_aliases WHERE entity_id = ? AND alias_norm = ? AND kind = ? AND scene_key = ?').get(entityId, aliasNorm, kind, scene));
  }

  function addAlias(entityId, alias, opts = {}, sceneKeyArg) {
    if (typeof opts === 'string') opts = { kind: opts, sceneKey: sceneKeyArg ?? '' };
    if (!opts || typeof opts !== 'object') opts = {};
    const targetId = resolveEntityId(entityId);
    if (!targetId) return { ok: false, code: 'entity_not_found', error: `实体不存在：${entityId}` };
    const aliasNorm = normalizeAlias(alias);
    if (!aliasNorm) return { ok: false, code: 'invalid_alias', error: '别名为空（归一化后）' };
    const before = snapshotEntity(targetId);
    const row = upsertAlias(targetId, alias, {
      kind: String(opts.kind || 'nickname'), sceneKey: String(opts.sceneKey ?? opts.scene_key ?? ''),
      weight: opts.weight, at: opts.at,
    });
    writeRevision(`entity:${targetId}`, before, snapshotEntity(targetId), 'add_alias');
    return { ok: true, entityId: targetId, alias: row };
  }

  function removeAlias(entityId, alias, opts = {}, sceneKeyArg) {
    if (typeof opts === 'string') opts = { kind: opts, sceneKey: sceneKeyArg ?? '' };
    if (!opts || typeof opts !== 'object') opts = {};
    const targetId = resolveEntityId(entityId);
    if (!targetId) return { ok: false, code: 'entity_not_found', error: `实体不存在：${entityId}` };
    const aliasNorm = String(opts.aliasNorm ?? opts.alias_norm ?? normalizeAlias(alias));
    if (!aliasNorm) return { ok: false, code: 'invalid_alias', error: '别名为空（归一化后）' };
    const where = ['entity_id = ?', 'alias_norm = ?'];
    const params = [targetId, aliasNorm];
    if (opts.kind !== undefined) { where.push('kind = ?'); params.push(String(opts.kind)); }
    if (opts.sceneKey !== undefined || opts.scene_key !== undefined) { where.push('scene_key = ?'); params.push(String(opts.sceneKey ?? opts.scene_key ?? '')); }
    const before = snapshotEntity(targetId);
    const r = db.prepare(`DELETE FROM entity_aliases WHERE ${where.join(' AND ')}`).run(...params);
    const removed = Number(r.changes || 0);
    if (removed) writeRevision(`entity:${targetId}`, before, snapshotEntity(targetId), 'remove_alias');
    return { ok: true, entityId: targetId, removed };
  }

  /** 按 alias_norm 找候选实体（返回存活 id 去重列表）。sceneKey 由调用方决定是否传 ''。 */
  function aliasCandidateIds(alias, sceneKey) {
    const norm = normalizeAlias(alias);
    if (!norm) return [];
    const rows = db.prepare('SELECT entity_id FROM entity_aliases WHERE alias_norm = ? AND scene_key = ?').all(norm, String(sceneKey ?? ''));
    const ids = [];
    for (const r of rows) {
      const id = resolveEntityId(r.entity_id);
      if (id && !ids.includes(id)) ids.push(id);
    }
    return ids;
  }

  function hasAnyAccount(entityId) {
    return !!db.prepare('SELECT 1 AS x FROM entity_accounts WHERE entity_id = ? LIMIT 1').get(entityId);
  }

  function findEntitiesByAlias(alias, { sceneKey = '', includeGlobal = true } = {}) {
    const ids = aliasCandidateIds(alias, sceneKey);
    if (includeGlobal && sceneKey) for (const id of aliasCandidateIds(alias, '')) if (!ids.includes(id)) ids.push(id);
    return ids.map((id) => getEntity(id)).filter(Boolean);
  }

  // ── 平台账号 ────────────────────────────────────────────────────
  function findEntityByAccount(platform, accountId) {
    const plat = String(platform || '').trim().toLowerCase();
    const acct = String(accountId || '').trim();
    if (!plat || !acct) return null;
    const row = db.prepare('SELECT entity_id FROM entity_accounts WHERE platform = ? AND account_id = ?').get(plat, acct);
    if (!row) return null;
    return getEntity(resolveEntityId(row.entity_id) || row.entity_id);
  }

  function linkAccount(entityId, a, b, c) {
    let opts;
    if (a && typeof a === 'object') opts = { ...a, ...(b && typeof b === 'object' ? b : {}) };
    else opts = { ...(c || {}), platform: a, accountId: b };
    const targetId = resolveEntityId(entityId);
    if (!targetId) return { ok: false, code: 'entity_not_found', error: `实体不存在：${entityId}` };
    const platform = String(opts.platform ?? '').trim().toLowerCase();
    const accountId = String(opts.accountId ?? opts.account_id ?? '').trim();
    if (!platform || !accountId) return { ok: false, code: 'invalid_account', error: 'platform/accountId 不能为空' };
    const t = Number.isFinite(Number(opts.at)) ? Number(opts.at) : nowMs();
    const displayName = String(opts.displayName ?? opts.display_name ?? '').trim();
    const isPrimary = opts.isPrimary ?? opts.is_primary;
    const existing = db.prepare('SELECT * FROM entity_accounts WHERE platform = ? AND account_id = ?').get(platform, accountId);
    if (existing && existing.entity_id === targetId) {
      db.prepare('UPDATE entity_accounts SET display_name = CASE WHEN ? <> \'\' THEN ? ELSE display_name END, is_primary = COALESCE(?, is_primary), last_seen_at = ? WHERE platform = ? AND account_id = ?')
        .run(displayName, displayName, isPrimary === undefined ? null : (isPrimary ? 1 : 0), t, platform, accountId);
      return { ok: true, entityId: targetId, account: parseAccountRow(db.prepare('SELECT * FROM entity_accounts WHERE platform = ? AND account_id = ?').get(platform, accountId)), alreadyLinked: true };
    }
    if (existing && existing.entity_id !== targetId && !opts.force) {
      return { ok: false, code: 'account_bound', entityId: existing.entity_id, error: `账号 ${platform}:${accountId} 已绑定到 ${existing.entity_id}，跨实体绑定需要显式 force 或手动合并` };
    }
    transaction(db, () => {
      const beforeTarget = snapshotEntity(targetId);
      const beforeOld = existing ? snapshotEntity(existing.entity_id) : null;
      if (existing) {
        db.prepare('UPDATE entity_accounts SET entity_id = ?, display_name = CASE WHEN ? <> \'\' THEN ? ELSE display_name END, is_primary = COALESCE(?, is_primary), last_seen_at = ? WHERE platform = ? AND account_id = ?')
          .run(targetId, displayName, displayName, isPrimary === undefined ? null : (isPrimary ? 1 : 0), t, platform, accountId);
      } else {
        db.prepare('INSERT INTO entity_accounts(platform, account_id, entity_id, display_name, is_primary, first_seen_at, last_seen_at) VALUES (?,?,?,?,?,?,?)')
          .run(platform, accountId, targetId, displayName, isPrimary ? 1 : 0, t, t);
      }
      // 有真实账号绑定后，不再需要人工复核
      db.prepare('UPDATE entities SET needs_review = 0, updated_at = ? WHERE id = ? AND needs_review = 1').run(t, targetId);
      writeRevision(`entity:${targetId}`, beforeTarget, snapshotEntity(targetId), existing ? 'link_account_moved' : 'link_account');
      if (existing && beforeOld) writeRevision(`entity:${existing.entity_id}`, beforeOld, snapshotEntity(existing.entity_id), 'unlink_account_moved');
    });
    const account = parseAccountRow(db.prepare('SELECT * FROM entity_accounts WHERE platform = ? AND account_id = ?').get(platform, accountId));
    return { ok: true, entityId: targetId, account, movedFrom: existing && existing.entity_id !== targetId ? existing.entity_id : null };
  }

  // ── 实体解析 ────────────────────────────────────────────────────
  /**
   * 解析/登记实体。带 accountId 视为消息发送者（可绑定账号）；不带视为被提到（新建时 needs_review=1）。
   * 返回实体对象（含 matchedBy/created/boundAccount/ambiguous），无法解析时返回 null。
   */
  function resolveEntity(input = {}) {
    const platformIn = String(input.platform ?? '').trim().toLowerCase();
    const accountId = String(input.accountId ?? input.account_id ?? '').trim();
    const name = String(input.name ?? input.displayName ?? '').trim();
    const sceneKey = String(input.sceneKey ?? input.scene_key ?? '');
    const typeIn = ENTITY_TYPES.has(input.type) ? input.type : 'person';
    const platform = platformIn || scenePlatform(sceneKey) || (accountId ? 'manual' : '');
    const hasAccount = !!(platform && accountId);
    const t = Number.isFinite(Number(input.at)) ? Number(input.at) : nowMs();
    const sceneAliasKind = sceneKey ? (isGroupScene(sceneKey) ? 'group_card' : 'nickname') : 'nickname';

    // 0) 配置里的主人账号 → 永远归到 ent_owner
    if (hasAccount) {
      const ownerAccounts = entCfg().ownerAccounts || {};
      for (const [p, raw] of Object.entries(ownerAccounts)) {
        if (String(p).trim().toLowerCase() !== platform) continue;
        if (accountValues(raw).includes(accountId)) {
          ensureOwnerEntity();
          syncOwnerAccounts();
          const owner = getEntity(ownerEntityId());
          return { ...owner, created: false, matchedBy: 'owner_account' };
        }
      }
    }

    // 1) platform+account_id 精确
    if (hasAccount) {
      const acc = db.prepare('SELECT * FROM entity_accounts WHERE platform = ? AND account_id = ?').get(platform, accountId);
      if (acc) {
        const eid = resolveEntityId(acc.entity_id);
        if (eid) {
          db.prepare('UPDATE entity_accounts SET last_seen_at = ?, display_name = CASE WHEN ? <> \'\' THEN ? ELSE display_name END WHERE platform = ? AND account_id = ?')
            .run(t, name, name, platform, accountId);
          db.prepare('UPDATE entities SET needs_review = 0, updated_at = ? WHERE id = ? AND needs_review = 1').run(t, eid);
          if (name) upsertAlias(eid, name, { kind: sceneAliasKind, sceneKey, at: t });
          return { ...getEntity(eid), created: false, matchedBy: 'account' };
        }
      }
    }

    // 2) 场景内 alias → 3) 全局 alias
    let ambiguous = false;
    let nameCollision = false;
    let aliasMatchedBy = null;
    let matchedId = null;
    const norm = normalizeAlias(name);
    if (norm) {
      const steps = [];
      if (sceneKey) steps.push({ scene: sceneKey, by: 'scene_alias' });
      steps.push({ scene: '', by: 'global_alias' });
      for (const step of steps) {
        const allIds = aliasCandidateIds(name, step.scene);
        let ids = allIds;
        if (hasAccount) {
          // 安全护栏：带账号的发送者只能认领「尚无任何账号」的实体（例如之前只被提到过），
          // 已经绑定账号的实体绝不靠同名/同别名自动并号（跨平台也不自动并）。
          ids = allIds.filter((id) => !hasAnyAccount(id));
          // 同名撞上已有账号的实体：不合并，但新实体要标 needs_review 供人工确认
          if (!ids.length && allIds.length) nameCollision = true;
        }
        if (!ids.length) continue;
        if (ids.length > 1) { ambiguous = true; aliasMatchedBy = step.by; break; }
        matchedId = ids[0];
        aliasMatchedBy = step.by;
        break;
      }
    }
    if (matchedId) {
      if (hasAccount) {
        const bound = linkAccount(matchedId, { platform, accountId, displayName: name, isPrimary: true, at: t });
        if (!bound.ok) return null;
      }
      if (name) upsertAlias(matchedId, name, { kind: sceneAliasKind, sceneKey, at: t });
      db.prepare('UPDATE entity_aliases SET last_seen_at = ? WHERE entity_id = ? AND alias_norm = ?').run(t, matchedId, norm);
      return { ...getEntity(matchedId), created: false, matchedBy: aliasMatchedBy, boundAccount: hasAccount || undefined };
    }
    if (ambiguous && !hasAccount) {
      // 提取时歧义：不自动归并，交给上层进待确认
      return null;
    }

    // 4) 新建
    const autoCreate = input.autoCreate !== undefined ? !!input.autoCreate : (entCfg().autoCreateUnknown !== false);
    if (!hasAccount && !autoCreate) return null;
    const needsReview = !hasAccount || ambiguous || nameCollision || autoCreate === false;
    const canonical = name || (hasAccount ? `${platform}:${accountId}` : '未知人物');
    const id = makeId(`ent_${typeIn}`);
    transaction(db, () => {
      db.prepare('INSERT INTO entities(id, type, canonical_name, note, is_owner, merged_into, needs_review, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(id, typeIn, canonical, String(input.note || ''), 0, null, needsReview ? 1 : 0, t, t);
      if (hasAccount) {
        db.prepare('INSERT INTO entity_accounts(platform, account_id, entity_id, display_name, is_primary, first_seen_at, last_seen_at) VALUES (?,?,?,?,?,?,?)')
          .run(platform, accountId, id, name, 1, t, t);
      }
      if (name) upsertAlias(id, name, { kind: sceneAliasKind, sceneKey, at: t });
      writeRevision(`entity:${id}`, null, snapshotEntity(id), 'resolve_create');
    });
    audit('entity_create', { entityId: id, platform, name, sceneKey, needsReview, ambiguous, nameCollision });
    return { ...getEntity(id), created: true, matchedBy: 'created', ambiguous: !!(ambiguous || nameCollision), nameCollision };
  }

  // ── 主人 / 自我实体 ────────────────────────────────────────────
  function ensureSelfEntity() {
    const sid = selfEntityId();
    const t = nowMs();
    const existing = rawEntity(sid);
    if (!existing) {
      db.prepare('INSERT INTO entities(id, type, canonical_name, note, is_owner, merged_into, needs_review, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(sid, 'other', String(entCfg().selfName || '鲸小汐'), '鲸小汐的自我实体', 0, null, 0, t, t);
      writeRevision(`entity:${sid}`, null, snapshotEntity(sid), 'create_self');
    } else if (existing.merged_into) {
      db.prepare('UPDATE entities SET merged_into = NULL, updated_at = ? WHERE id = ?').run(t, sid);
    }
    return getEntity(sid);
  }

  function ensureOwnerEntity() {
    const oid = ownerEntityId();
    const t = nowMs();
    transaction(db, () => {
      let owner = rawEntity(oid);
      if (!owner) {
        // 兼容历史：若已有别的 is_owner=1 实体，先摘掉 owner 标记再并入 ent_owner
        const other = db.prepare('SELECT * FROM entities WHERE is_owner = 1 AND id <> ? LIMIT 1').get(oid);
        if (other) db.prepare('UPDATE entities SET is_owner = 0 WHERE id = ?').run(other.id);
        db.prepare('INSERT INTO entities(id, type, canonical_name, note, is_owner, merged_into, needs_review, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
          .run(oid, 'person', String(entCfg().ownerName || '主人'), '', 0, null, 0, t, t);
        if (other) mergeEntities(oid, other.id, { reason: 'owner_migrate' });
        db.prepare('UPDATE entities SET is_owner = 1, updated_at = ? WHERE id = ?').run(t, oid);
        if (!other) writeRevision(`entity:${oid}`, null, snapshotEntity(oid), 'create_owner');
      } else if (!owner.is_owner) {
        db.prepare('UPDATE entities SET is_owner = 0 WHERE is_owner = 1 AND id <> ?').run(oid);
        db.prepare('UPDATE entities SET is_owner = 1, updated_at = ? WHERE id = ?').run(t, oid);
      }
      // 主人实体永远是存活目标：即使曾被误合并也拉回
      db.prepare('UPDATE entities SET is_owner = 1, merged_into = NULL, updated_at = ? WHERE id = ? AND (is_owner = 0 OR merged_into IS NOT NULL)').run(t, oid);
      ensureSelfEntity();
    });
    return getEntity(oid);
  }

  function isOwnerAccount(platform, accountId) {
    const ownerAccounts = entCfg().ownerAccounts || {};
    for (const [p, raw] of Object.entries(ownerAccounts)) {
      if (String(p).trim().toLowerCase() === platform && accountValues(raw).includes(accountId)) return true;
    }
    return false;
  }

  /** 按 config.memory.entities.ownerAccounts 绑定主人账号（qq/bili/qzone 及任意其他平台键）。 */
  function syncOwnerAccounts() {
    const owner = ensureOwnerEntity();
    const accountsCfg = entCfg().ownerAccounts || {};
    const bound = [];
    transaction(db, () => {
      for (const [rawPlat, rawVal] of Object.entries(accountsCfg)) {
        const plat = String(rawPlat).trim().toLowerCase();
        if (!plat) continue;
        const ids = [...new Set(accountValues(rawVal))];
        let idx = 0;
        for (const acct of ids) {
          const r = linkAccount(owner.id, { platform: plat, accountId: acct, displayName: '主人', isPrimary: idx === 0 ? 1 : 0, force: true, at: nowMs() });
          if (r.ok) { bound.push(r.account); idx++; }
        }
      }
      db.prepare('UPDATE entities SET is_owner = 1, merged_into = NULL, updated_at = ? WHERE id = ?').run(nowMs(), owner.id);
      ensureSelfEntity();
    });
    return { ok: true, owner: getEntity(owner.id), self: getEntity(selfEntityId()), accounts: bound };
  }

  // ── 群成员 ──────────────────────────────────────────────────────
  function recordGroupMember(groupEntityId, entityId, opts = {}) {
    const gid = resolveEntityId(groupEntityId);
    if (!gid) return { ok: false, code: 'group_not_found', error: `群实体不存在：${groupEntityId}` };
    const eid = resolveEntityId(entityId);
    if (!eid) return { ok: false, code: 'entity_not_found', error: `成员实体不存在：${entityId}` };
    const t = Number.isFinite(Number(opts.at)) ? Number(opts.at) : nowMs();
    const role = String(opts.role || 'member');
    const sourceEvent = opts.sourceEvent ?? opts.source_event ?? null;
    const existing = db.prepare('SELECT * FROM group_members WHERE group_entity_id = ? AND entity_id = ?').get(gid, eid);
    if (existing) {
      db.prepare("UPDATE group_members SET last_seen_at = MAX(COALESCE(last_seen_at, 0), ?), source_event = COALESCE(?, source_event), role = CASE WHEN ? <> 'member' THEN ? ELSE role END WHERE group_entity_id = ? AND entity_id = ?")
        .run(t, sourceEvent, role, role, gid, eid);
    } else {
      db.prepare('INSERT INTO group_members(group_entity_id, entity_id, role, first_seen_at, last_seen_at, source_event) VALUES (?,?,?,?,?,?)')
        .run(gid, eid, role, t, t, sourceEvent);
    }
    return { ok: true, member: { ...db.prepare('SELECT * FROM group_members WHERE group_entity_id = ? AND entity_id = ?').get(gid, eid) } };
  }

  function listGroupMembers(groupEntityId) {
    const gid = resolveEntityId(groupEntityId);
    if (!gid) return [];
    return db.prepare(`SELECT gm.group_entity_id, gm.entity_id, gm.role, gm.first_seen_at, gm.last_seen_at, gm.source_event,
        e.canonical_name, e.type, e.is_owner
      FROM group_members gm LEFT JOIN entities e ON e.id = gm.entity_id
      WHERE gm.group_entity_id = ? ORDER BY gm.first_seen_at ASC, gm.entity_id ASC`).all(gid)
      .map((r) => ({ ...r, is_owner: !!r.is_owner }));
  }

  // ── 搜索 / 列表 ─────────────────────────────────────────────────
  function searchEntities(q, opts = {}) {
    const raw = String(q ?? '').trim();
    const limit = Math.min(100, Math.max(1, Number(opts.limit) || 20));
    if (!raw) return [];
    const norm = normalizeAlias(raw);
    const lower = raw.toLowerCase();
    const hits = new Map(); // targetId -> {score, matches:Set}
    const add = (entityId, score, by) => {
      const id = resolveEntityId(entityId);
      if (!id) return;
      const cur = hits.get(id) || { score: 0, matches: new Set() };
      if (score > cur.score) cur.score = score;
      cur.matches.add(by);
      hits.set(id, cur);
    };
    // id 精确
    add(raw, 200, 'id');
    // 主名
    for (const r of db.prepare('SELECT id, canonical_name FROM entities WHERE merged_into IS NULL').all()) {
      const cn = String(r.canonical_name || '');
      if (cn.toLowerCase() === lower) add(r.id, 100, 'name_exact');
      else if (cn.toLowerCase().includes(lower)) add(r.id, 70, 'name_contains');
      else if (norm && normalizeAlias(cn).includes(norm)) add(r.id, 65, 'name_contains_norm');
    }
    // 别名
    if (norm) {
      for (const r of db.prepare('SELECT entity_id FROM entity_aliases WHERE alias_norm = ?').all(norm)) add(r.entity_id, 90, 'alias_exact');
      for (const r of db.prepare('SELECT DISTINCT entity_id FROM entity_aliases WHERE instr(alias_norm, ?) > 0').all(norm)) add(r.entity_id, 60, 'alias_contains');
    }
    // 账号
    for (const r of db.prepare("SELECT entity_id, platform, account_id, display_name FROM entity_accounts WHERE lower(account_id) = ? OR instr(lower(account_id), ?) > 0 OR instr(lower(COALESCE(display_name, '')), ?) > 0").all(lower, lower, lower)) {
      if (String(r.account_id).toLowerCase() === lower) add(r.entity_id, 95, 'account_exact');
      else if (String(r.account_id).toLowerCase().includes(lower)) add(r.entity_id, 55, 'account_contains');
      else add(r.entity_id, 50, 'display_name_contains');
    }
    // 备注
    for (const r of db.prepare("SELECT id FROM entities WHERE merged_into IS NULL AND instr(lower(COALESCE(note, '')), ?) > 0").all(lower)) add(r.id, 30, 'note_contains');

    const out = [];
    for (const [id, h] of hits) {
      const ent = getEntity(id);
      if (!ent) continue;
      if (opts.type && ent.type !== opts.type) continue;
      out.push({ ...ent, score: h.score, matchedBy: [...h.matches][0], matches: [...h.matches] });
    }
    out.sort((a, b) => b.score - a.score || Number(b.updated_at || 0) - Number(a.updated_at || 0) || String(a.id).localeCompare(String(b.id)));
    return out.slice(0, limit);
  }

  function listEntities({ type, includeMerged = false, needsReview, owner, limit = 100, offset = 0 } = {}) {
    const where = [];
    const params = [];
    if (type) { where.push('e.type = ?'); params.push(String(type)); }
    if (!includeMerged) where.push('e.merged_into IS NULL');
    if (needsReview !== undefined) { where.push('e.needs_review = ?'); params.push(needsReview ? 1 : 0); }
    if (owner !== undefined) { where.push('e.is_owner = ?'); params.push(owner ? 1 : 0); }
    const lim = Math.min(500, Math.max(1, Number(limit) || 100));
    const off = Math.max(0, Number(offset) || 0);
    const sql = `SELECT e.*,
        (SELECT COUNT(*) FROM entity_accounts a WHERE a.entity_id = e.id) AS account_count,
        (SELECT COUNT(*) FROM entity_aliases al WHERE al.entity_id = e.id) AS alias_count
      FROM entities e ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY e.updated_at DESC, e.id ASC LIMIT ? OFFSET ?`;
    return db.prepare(sql).all(...params, lim, off).map((r) => ({ ...parseEntityRow(r), accountCount: Number(r.account_count || 0), aliasCount: Number(r.alias_count || 0) }));
  }

  // ── 合并 ────────────────────────────────────────────────────────
  function repointOptional(table, column, fromId, toId) {
    if (!hasColumn(table, column)) return 0;
    try { return Number(db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`).run(toId, fromId).changes || 0); }
    catch (e) { logger?.debug?.(`可选重指跳过 ${table}.${column}：${e?.message || e}`); return 0; }
  }

  /**
   * 把 b 合并进 a（a 存活，b.merged_into=a 留档）。若 b 是主人而 a 不是，自动改为保留 b。
   * 事务内重指 accounts/aliases/memory_entities/memories.subject|speaker/group_members 及其他已知引用列。
   */
  function mergeEntities(aArg, bArg, opts = {}) {
    const aId = resolveEntityId(aArg);
    const bId = resolveEntityId(bArg);
    if (!aId || !bId) return { ok: false, code: 'not_found', error: `实体不存在：${!aId ? aArg : bArg}` };
    if (aId === bId) return { ok: true, noop: true, into: aId };
    const aRow = rawEntity(aId);
    const bRow = rawEntity(bId);
    let keeperId = aId;
    let fromId = bId;
    if (bRow.is_owner && !aRow.is_owner) { keeperId = bId; fromId = aId; }
    const t = nowMs();
    const fromRow = rawEntity(fromId);
    const keeperRow = rawEntity(keeperId);
    const counts = { accounts: 0, aliases: 0, memoryEntities: 0, memories: 0, groupMembers: 0, optional: 0 };

    transaction(db, () => {
      const beforeKeeper = snapshotEntity(keeperId);
      const beforeFrom = snapshotEntity(fromId);

      // 账号（PK 是 platform+account_id，不涉及冲突）
      counts.accounts = Number(db.prepare('UPDATE entity_accounts SET entity_id = ? WHERE entity_id = ?').run(keeperId, fromId).changes || 0);

      // 别名（PK 含 entity_id，需处理同 alias/kind/scene 的重复）
      const fromAliases = db.prepare('SELECT * FROM entity_aliases WHERE entity_id = ?').all(fromId);
      for (const al of fromAliases) {
        const dup = db.prepare('SELECT * FROM entity_aliases WHERE entity_id = ? AND alias_norm = ? AND kind = ? AND scene_key = ?')
          .get(keeperId, al.alias_norm, al.kind, al.scene_key);
        if (dup) {
          db.prepare('UPDATE entity_aliases SET weight = ?, first_seen_at = ?, last_seen_at = ? WHERE entity_id = ? AND alias_norm = ? AND kind = ? AND scene_key = ?')
            .run(Math.max(Number(dup.weight) || 1, Number(al.weight) || 1), minTime(dup.first_seen_at, al.first_seen_at), maxTime(dup.last_seen_at, al.last_seen_at), keeperId, al.alias_norm, al.kind, al.scene_key);
          db.prepare('DELETE FROM entity_aliases WHERE entity_id = ? AND alias_norm = ? AND kind = ? AND scene_key = ?').run(fromId, al.alias_norm, al.kind, al.scene_key);
        } else {
          db.prepare('UPDATE entity_aliases SET entity_id = ? WHERE entity_id = ? AND alias_norm = ? AND kind = ? AND scene_key = ?').run(keeperId, fromId, al.alias_norm, al.kind, al.scene_key);
        }
        counts.aliases += 1;
      }
      // 被并入实体的主名也留作别名，保证之后按旧名还能搜到
      if (fromRow.canonical_name) upsertAlias(keeperId, fromRow.canonical_name, { kind: 'nickname', sceneKey: '', at: t });

      // 记忆↔实体
      counts.memoryEntities = Number(db.prepare('UPDATE OR IGNORE memory_entities SET entity_id = ? WHERE entity_id = ?').run(keeperId, fromId).changes || 0);
      db.prepare('DELETE FROM memory_entities WHERE entity_id = ?').run(fromId);

      // 记忆主体/说话人
      counts.memories += Number(db.prepare('UPDATE memories SET subject_entity = ? WHERE subject_entity = ?').run(keeperId, fromId).changes || 0);
      counts.memories += Number(db.prepare('UPDATE memories SET speaker_entity = ? WHERE speaker_entity = ?').run(keeperId, fromId).changes || 0);

      // 群成员（成员与群实体两个方向）
      counts.groupMembers += Number(db.prepare('UPDATE OR IGNORE group_members SET entity_id = ? WHERE entity_id = ?').run(keeperId, fromId).changes || 0);
      db.prepare('DELETE FROM group_members WHERE entity_id = ?').run(fromId);
      counts.groupMembers += Number(db.prepare('UPDATE OR IGNORE group_members SET group_entity_id = ? WHERE group_entity_id = ?').run(keeperId, fromId).changes || 0);
      db.prepare('DELETE FROM group_members WHERE group_entity_id = ?').run(fromId);

      // 其他已知引用列（表/列存在才重指）
      for (const [table, column] of [
        ['events', 'actor_entity'], ['memory_gaps', 'target_entity'], ['memory_gaps', 'asked_by_entity'],
        ['reminders', 'target_entity'], ['self_actions', 'target_entity'],
      ]) counts.optional += repointOptional(table, column, fromId, keeperId);

      // 外部关系层 hook（persona_* 等），在事务内执行
      if (hooks && typeof hooks.onMerge === 'function') {
        try { hooks.onMerge({ db, fromId, toId: keeperId, from: fromRow, keeper: keeperRow, memory }); }
        catch (e) { logger?.warn?.(`实体合并 hook 执行失败（不阻断合并）：${e?.message || e}`); }
      }

      // 留档：from.merged_into=keeper，keeper 清 needs_review（若有账号）并更新
      db.prepare('UPDATE entities SET merged_into = ?, needs_review = 0, updated_at = ? WHERE id = ?').run(keeperId, t, fromId);
      const keeperHasAccount = hasAnyAccount(keeperId);
      db.prepare('UPDATE entities SET updated_at = ?, needs_review = CASE WHEN ? = 1 THEN 0 ELSE needs_review END WHERE id = ?').run(t, keeperHasAccount ? 1 : 0, keeperId);

      writeRevision(`entity:${fromId}`, beforeFrom, snapshotEntity(fromId), String(opts.reason || 'merge_into:' + keeperId));
      writeRevision(`entity:${keeperId}`, beforeKeeper, snapshotEntity(keeperId), `merge_from:${fromId}`);
    });

    audit('entity_merge', { from: fromId, into: keeperId, counts });
    return { ok: true, into: keeperId, merged: fromId, counts };
  }

  // ── 拆分 ────────────────────────────────────────────────────────
  function parseAccountRef(a) {
    if (!a) return null;
    if (typeof a === 'string') {
      const idx = a.indexOf(':');
      if (idx <= 0) return null;
      return { platform: a.slice(0, idx).trim().toLowerCase(), accountId: a.slice(idx + 1).trim() };
    }
    if (Array.isArray(a)) return { platform: String(a[0] || '').trim().toLowerCase(), accountId: String(a[1] || '').trim() };
    return {
      platform: String(a.platform ?? a.plat ?? '').trim().toLowerCase(),
      accountId: String(a.accountId ?? a.account_id ?? a.account ?? '').trim(),
    };
  }

  /**
   * 从 entityId 拆出新实体：选中的 accounts / aliases / memoryIds / groupIds 重指到新实体。
   * spec: { id?, name?, type?, note?, needsReview?, accounts:[], aliases:[], memoryIds:[], groupIds:[] }
   */
  function splitEntity(entityId, spec = {}) {
    const oldId = resolveEntityId(entityId);
    if (!oldId) return { ok: false, code: 'not_found', error: `实体不存在：${entityId}` };
    const oldRow = rawEntity(oldId);
    const type = ENTITY_TYPES.has(spec.type) ? spec.type : oldRow.type;
    const t = nowMs();
    const newEntityId = spec.id ? String(spec.id) : makeId(`ent_${type}`);
    if (rawEntity(newEntityId)) return { ok: false, code: 'id_exists', error: `实体 id 已存在：${newEntityId}` };
    const canonical = String(spec.name ?? spec.canonicalName ?? spec.canonical_name ?? '').trim() || `${oldRow.canonical_name}（拆分）`;
    const accountRefs = (Array.isArray(spec.accounts) ? spec.accounts : []).map(parseAccountRef).filter((a) => a && a.platform && a.accountId);
    const aliasRefs = (Array.isArray(spec.aliases) ? spec.aliases : []).map((a) => {
      if (typeof a === 'string') return { aliasNorm: normalizeAlias(a) };
      if (!a || typeof a !== 'object') return null;
      return {
        aliasNorm: String(a.aliasNorm ?? a.alias_norm ?? normalizeAlias(a.alias ?? a.name ?? '')),
        kind: a.kind, sceneKey: a.sceneKey ?? a.scene_key,
      };
    }).filter((a) => a && a.aliasNorm);
    const memoryIds = (Array.isArray(spec.memoryIds) ? spec.memoryIds : (Array.isArray(spec.memories) ? spec.memories : [])).map(String).filter(Boolean);
    const groupIds = (Array.isArray(spec.groupIds) ? spec.groupIds : []).map((g) => resolveEntityId(g)).filter(Boolean);
    const moved = { accounts: 0, aliases: 0, memories: 0, memoryLinks: 0, groupMembers: 0 };

    transaction(db, () => {
      const beforeOld = snapshotEntity(oldId);
      db.prepare('INSERT INTO entities(id, type, canonical_name, note, is_owner, merged_into, needs_review, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(newEntityId, type, canonical, String(spec.note || ''), 0, null, spec.needsReview ? 1 : 0, t, t);

      for (const a of accountRefs) {
        moved.accounts += Number(db.prepare('UPDATE entity_accounts SET entity_id = ? WHERE platform = ? AND account_id = ? AND entity_id = ?').run(newEntityId, a.platform, a.accountId, oldId).changes || 0);
      }
      for (const a of aliasRefs) {
        const where = ['entity_id = ?', 'alias_norm = ?'];
        const params = [oldId, a.aliasNorm];
        if (a.kind !== undefined) { where.push('kind = ?'); params.push(String(a.kind)); }
        if (a.sceneKey !== undefined) { where.push('scene_key = ?'); params.push(String(a.sceneKey ?? '')); }
        moved.aliases += Number(db.prepare(`UPDATE entity_aliases SET entity_id = ? WHERE ${where.join(' AND ')}`).run(newEntityId, ...params).changes || 0);
      }
      for (const mid of memoryIds) {
        moved.memoryLinks += Number(db.prepare('UPDATE OR IGNORE memory_entities SET entity_id = ? WHERE memory_id = ? AND entity_id = ?').run(newEntityId, mid, oldId).changes || 0);
        db.prepare('DELETE FROM memory_entities WHERE memory_id = ? AND entity_id = ?').run(mid, oldId);
        db.prepare('UPDATE memories SET subject_entity = ? WHERE id = ? AND subject_entity = ?').run(newEntityId, mid, oldId);
        db.prepare('UPDATE memories SET speaker_entity = ? WHERE id = ? AND speaker_entity = ?').run(newEntityId, mid, oldId);
        moved.memories += 1;
      }
      for (const gid of groupIds) {
        moved.groupMembers += Number(db.prepare('UPDATE OR IGNORE group_members SET entity_id = ? WHERE group_entity_id = ? AND entity_id = ?').run(newEntityId, gid, oldId).changes || 0);
        db.prepare('DELETE FROM group_members WHERE group_entity_id = ? AND entity_id = ?').run(gid, oldId);
      }
      db.prepare('UPDATE entities SET updated_at = ? WHERE id = ?').run(t, oldId);
      writeRevision(`entity:${oldId}`, beforeOld, snapshotEntity(oldId), `split_to:${newEntityId}`);
      writeRevision(`entity:${newEntityId}`, null, snapshotEntity(newEntityId), `split_from:${oldId}`);
    });

    audit('entity_split', { from: oldId, newEntity: newEntityId, moved });
    return { ok: true, entity: getEntity(newEntityId), from: getEntity(oldId), moved };
  }

  // ── memory_entities 关联辅助 ─────────────────────────────────────
  /** 最小化重写 memories_fts 中单条记忆的索引（与 service.indexMemory 同构）。 */
  function reindexMemoryFts(memoryId) {
    try {
      db.prepare('DELETE FROM memories_fts WHERE id = ?').run(memoryId);
      const row = db.prepare('SELECT * FROM memories WHERE id = ?').get(memoryId);
      if (!row) return;
      const entNames = db.prepare('SELECT name FROM memory_entities WHERE memory_id = ?').all(memoryId).map((r) => r.name).filter(Boolean).join(' ');
      const d = safeJsonParse(row.details_json, {}) || {};
      const topics = safeJsonParse(row.topics_json, []) || [];
      const lex = [d.term, d.meaning, Array.isArray(d.examples) ? d.examples.join(' ') : ''].filter(Boolean).join(' ');
      const terms = tokenize([row.title, row.content, topics.join(' '), entNames, lex].filter(Boolean).join(' ')).join(' ');
      db.prepare('INSERT INTO memories_fts(id, title, terms, content) VALUES (?,?,?,?)').run(row.id, row.title, terms, row.content);
    } catch (e) { logger?.debug?.(`实体关联后重索引失败 ${memoryId}：${e?.message || e}`); }
  }

  function findUniqueEntityByName(name) {
    const text = String(name ?? '').trim();
    if (!text) return null;
    const norm = normalizeAlias(text);
    if (norm) {
      const rows = db.prepare('SELECT DISTINCT entity_id FROM entity_aliases WHERE alias_norm = ?').all(norm);
      const ids = [...new Set(rows.map((r) => resolveEntityId(r.entity_id)).filter(Boolean))];
      if (ids.length === 1) return ids[0];
      if (ids.length > 1) return null;
    }
    const exact = db.prepare('SELECT id FROM entities WHERE merged_into IS NULL AND lower(canonical_name) = lower(?)').all(text);
    return exact.length === 1 ? exact[0].id : null;
  }

  /**
   * 给记忆挂实体关联。list 元素可为 'ent_x'、实体名或 { entityId|entity_id|id, role, name, etype, eid }。
   * opts.replace=true 先清空该记忆的关联再写。
   */
  function linkMemoryEntities(memoryId, list = [], opts = {}) {
    const mid = String(memoryId || '');
    if (!mid) return { ok: false, code: 'invalid_memory_id', error: 'memoryId 不能为空' };
    const mem = db.prepare('SELECT id FROM memories WHERE id = ?').get(mid);
    if (!mem) return { ok: false, code: 'memory_not_found', error: `记忆不存在：${mid}` };
    const items = Array.isArray(list) ? list : [list];
    const rows = [];
    transaction(db, () => {
      if (opts.replace === true) db.prepare('DELETE FROM memory_entities WHERE memory_id = ?').run(mid);
      for (const x of items) {
        if (!x) continue;
        let item = null;
        if (typeof x === 'string') {
          const s = x.trim();
          if (!s) continue;
          if (s.startsWith('ent_')) item = { role: 'mentioned', entity_id: s, name: '', etype: null, eid: null };
          else item = { role: 'mentioned', entity_id: '', name: s, etype: null, eid: s };
        } else if (typeof x === 'object') {
          let entityId = String(x.entityId ?? x.entity_id ?? x.id ?? '');
          let eid = x.eid ?? null;
          let etype = x.etype ?? x.type ?? null;
          let name = String(x.name ?? x.canonical_name ?? '');
          if (entityId && !entityId.startsWith('ent_')) { if (!eid) eid = entityId; entityId = ''; }
          if (!entityId && (name || eid)) {
            const found = findUniqueEntityByName(name || eid);
            if (found) entityId = found;
          }
          item = { role: String(x.role || 'mentioned'), entity_id: entityId, name, etype, eid };
        }
        if (!item) continue;
        if (item.entity_id) {
          const target = resolveEntityId(item.entity_id);
          if (target) {
            item.entity_id = target;
            if (!item.name) { const e = rawEntity(target); if (e) item.name = e.canonical_name; }
          } else { item.entity_id = ''; }
        }
        if (!item.entity_id && !item.eid && !item.name) continue;
        db.prepare('INSERT OR REPLACE INTO memory_entities(memory_id, role, entity_id, etype, eid, name) VALUES (?,?,?,?,?,?)')
          .run(mid, item.role, item.entity_id || '', item.etype ?? null, item.eid ?? null, item.name || '');
        rows.push(item);
      }
      reindexMemoryFts(mid);
    });
    return { ok: true, memoryId: mid, linked: rows.length, entities: rows };
  }

  const registry = {
    db, memory, ensureOwnerEntity, ensureSelfEntity, syncOwnerAccounts,
    resolveEntity, linkAccount, findEntityByAccount, findEntitiesByAlias,
    addAlias, removeAlias, searchEntities, getEntity, createEntity, listEntities,
    recordGroupMember, listGroupMembers, mergeEntities, splitEntity,
    linkMemoryEntities, resolveEntityId,
  };
  return registry;
}

/** installEntityRegistry 复制到 memory 上的常用方法名。 */
export const ENTITY_METHODS = Object.freeze([
  'resolveEntity', 'linkAccount', 'addAlias', 'removeAlias', 'searchEntities', 'getEntity',
  'ensureOwnerEntity', 'ensureSelfEntity', 'syncOwnerAccounts', 'mergeEntities', 'splitEntity',
  'listEntities', 'recordGroupMember', 'listGroupMembers', 'linkMemoryEntities',
  'findEntityByAccount', 'findEntitiesByAlias', 'createEntity', 'resolveEntityId',
]);

/** 把实体登记服务挂到 memory 上（memory.entities + 常用方法副本），并初始化主人/自我实体与主人账号绑定。 */
export function installEntityRegistry(memory, opts = {}) {
  if (!memory || !memory.db) throw new Error('installEntityRegistry 需要 memory 服务（含 db）');
  const svc = createEntityRegistry({
    db: memory.db,
    config: memory.config || {},
    logger: memory.logger || null,
    now: typeof memory.now === 'function' ? memory.now : () => Date.now(),
    memory,
    hooks: opts.hooks || {},
  });
  memory.entities = svc;
  for (const name of ENTITY_METHODS) memory[name] = svc[name].bind(svc);
  try { svc.ensureOwnerEntity(); svc.syncOwnerAccounts(); }
  catch (e) { memory.logger?.warn?.(`实体登记初始化失败：${e?.message || e}`); }
  return svc;
}

/** 独立使用的 memory_entities 辅助：linkMemoryEntities(db, memoryId, [...], opts)。 */
export function linkMemoryEntities(db, memoryId, list = [], opts = {}) {
  if (!db) throw new Error('linkMemoryEntities 需要 db');
  const svc = createEntityRegistry({ db, config: opts.config || {}, logger: opts.logger || null, now: opts.now || (() => Date.now()), memory: opts.memory || null });
  return svc.linkMemoryEntities(memoryId, list, opts);
}
