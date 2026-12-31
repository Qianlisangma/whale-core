// 记忆核心的纯工具/行解析/可见性规则（无副作用，便于测试与复用）。
import { safeJsonParse } from '../util.js';

/** 归一化 L0 事件的说话角色：self（鲸小汐自己）/ owner（主人）/ other（他人）/ null（未知）。 */
export function normalizeActorRole(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s) return null;
  if (s === 'self' || s === 'bot' || s === 'assistant') return 'self';
  if (s === 'owner' || s === 'master') return 'owner';
  if (s === 'other' || s === 'third_party' || s === 'third-party') return 'other';
  return null;
}

/**
 * 取事件的说话角色。优先读 actor_role/actorRole 列，其次 metadata.actorRole / metadata.isSelf，
 * 最后兜底旧数据：QQ 的 kind='self_message'、B 站回执（metadata.source=bili 且 actionType=bili_*）。
 * 旧事件在 actor_role 列回填之前也能正确判定为 self。
 */
export function eventActorRole(ev) {
  if (!ev || typeof ev !== 'object') return null;
  const direct = normalizeActorRole(ev.actorRole ?? ev.actor_role);
  if (direct) return direct;
  let meta = ev.metadata;
  if (!meta || typeof meta !== 'object') meta = safeJsonParse(ev.metadata_json, {}) || {};
  const fromMeta = normalizeActorRole(meta.actorRole ?? meta.actor_role);
  if (fromMeta) return fromMeta;
  if (meta.isSelf === true || meta.isSelf === 1 || meta.isSelf === 'true') return 'self';
  if (String(ev.kind ?? '') === 'self_message') return 'self';
  const platform = String(ev.platform ?? '').toLowerCase();
  const actorName = String(ev.actorName ?? ev.actor_name ?? '');
  if (platform === 'bili' && String(meta.source ?? '') === 'bili'
    && /^bili_/.test(String(meta.actionType ?? '')) && (actorName === '我' || actorName === '鲸小汐')) return 'self';
  return null;
}

export function parseEventRow(row) {
  if (!row) return null;
  let replyTo = row.reply_to;
  if (replyTo === 'null') replyTo = null; // 兼容历史上被序列化成字符串的 null
  if (typeof replyTo === 'string' && /^[\[{]/.test(replyTo.trim())) {
    replyTo = safeJsonParse(replyTo, replyTo);
  }
  return {
    ...row,
    reply_to: replyTo,
    replyTo,
    actor_role: row.actor_role ?? eventActorRole(row),
    actorRole: eventActorRole(row),
    sensitive: !!row.sensitive,
    do_not_memorize: !!row.do_not_memorize,
    injection_suspicious: !!row.injection_suspicious,
    participants: safeJsonParse(row.participants_json, []),
    attachments: safeJsonParse(row.attachments_json, []),
    metadata: safeJsonParse(row.metadata_json, {}),
  };
}

export function parseMemoryRow(row) {
  if (!row) return null;
  return {
    ...row,
    sensitive: !!row.sensitive,
    owner_confirmed: !!row.owner_confirmed,
    pinned: !!row.pinned,
    details: safeJsonParse(row.details_json, {}),
    topics: safeJsonParse(row.topics_json, []),
    sources: safeJsonParse(row.sources_json, []),
    evidence: safeJsonParse(row.evidence_json, []),
    metadata: safeJsonParse(row.metadata_json, {}),
  };
}

export function platformFromScene(sceneKey) {
  return String(sceneKey || '').split(':')[0] || '';
}

/** 场景是不是“主人 1:1 私有场景”。 */
export function isOwnerPrivateScene(sceneKey, cfg) {
  const s = String(sceneKey || '');
  if (!s) return false;
  if (s === 'owner_private' || s === 'owner' || s === 'manual:owner' || s === 'ui:owner') return true;
  const parts = s.split(':');
  if (parts[0] === 'qq' && parts[1] === 'private') {
    if (parts[2] === 'owner') return true;
    const ownerQq = String(cfg?.entities?.ownerAccounts?.qq ?? '').trim();
    return !!ownerQq && parts[2] === ownerQq;
  }
  if (parts[0] === 'manual' && parts[1] === 'owner') return true;
  return false;
}

export function sceneKind(sceneKey) {
  const s = String(sceneKey || '');
  const parts = s.split(':');
  if (s === 'owner_private') return 'owner_private';
  return parts[1] || '';
}

/** 按来源/共享策略给新记忆计算默认 visibility。 */
export function defaultVisibilityFor({ platform, sceneKey, kind }, cfg) {
  const plat = String(platform || platformFromScene(sceneKey) || 'manual').toLowerCase();
  const policy = cfg?.sharing?.policy || 'source_default';
  if (policy === 'all_shared') return 'shared';
  if (policy === 'conservative') {
    if (plat === 'manual' || plat === 'qzone') return 'shared';
    if (plat === 'bili') return 'platform:bili';
    return 'local';
  }
  const d = cfg.sharing.defaults;
  if (plat === 'manual') return d.manual;
  if (plat === 'qzone') return d.qzone;
  if (plat === 'bili') return d.bili;
  if (plat === 'qq') {
    const parts = String(sceneKey || '').split(':');
    if (parts[1] === 'private') return isOwnerPrivateScene(sceneKey, cfg) ? d.ownerPrivate : d.otherPrivate;
    if (parts[1] === 'group') return d.qqGroup;
    return 'local';
  }
  return d.otherPrivate || 'local';
}

/** 记忆来源涉及哪些场景（sensitive/local 可见性判断用）。 */
export function memorySceneKeys(mem) {
  const set = new Set();
  for (const s of mem?.sources || []) {
    const sk = s?.sceneKey ?? s?.scene_key;
    if (sk) set.add(String(sk));
  }
  for (const e of mem?.evidence || []) {
    const sk = e?.sceneKey ?? e?.scene_key;
    if (sk) set.add(String(sk));
  }
  const metaScene = mem?.metadata?.sceneKey ?? mem?.metadata?.scene_key;
  if (metaScene) set.add(String(metaScene));
  return [...set];
}

/**
 * 记忆在当前场景是否可见。
 * - sensitive=true 或 sensitiveLevel=high/private：只在来源场景可见（或主人界面 owner 模式）。
 * - visibility：shared 全部；owner 仅主人 1:1；local 仅来源场景；platform:x 仅该平台。
 * - 不传 scene 时只有 shared（且非敏感）可见。
 */
export function visibilityAllows(mem, { scene = '', owner = false, cfg } = {}) {
  if (owner) return true;
  const sc = String(scene || '');
  const sensitiveLevel = mem.sensitive_level || mem.sensitiveLevel || 'normal';
  const isSensitive = mem.sensitive === true || mem.sensitive === 1 || sensitiveLevel === 'high' || sensitiveLevel === 'private';
  const scenes = memorySceneKeys(mem);
  if (isSensitive) {
    if (!sc) return false;
    return scenes.includes(sc) || mem?.metadata?.ownerOnly === true;
  }
  const vis = String(mem.visibility || 'local');
  if (vis === 'shared') return true;
  if (!sc) return false;
  if (vis === 'owner') return isOwnerPrivateScene(sc, cfg);
  if (vis === 'local') return scenes.includes(sc);
  if (vis.startsWith('platform:')) return platformFromScene(sc) === vis.slice('platform:'.length);
  return false;
}

/** 文档（documents）可见性。 */
export function docVisible(doc, { scene = '', owner = false, cfg } = {}) {
  if (owner) return true;
  if (!doc) return false;
  const sc = String(scene || '');
  const level = doc.sensitive_level || 'normal';
  const isSensitive = !!doc.sensitive || level === 'high' || level === 'private';
  const sceneKeys = new Set();
  if (doc.scene_key) sceneKeys.add(String(doc.scene_key));
  for (const e of safeJsonParse(doc.entities_json, [])) {
    if (e && e.sceneKey) sceneKeys.add(String(e.sceneKey));
  }
  if (isSensitive) return !!sc && sceneKeys.has(sc);
  const vis = String(doc.visibility || 'local');
  if (vis === 'shared') return true;
  if (!sc) return false;
  if (vis === 'owner') return isOwnerPrivateScene(sc, cfg);
  if (vis === 'local') return sceneKeys.has(sc);
  if (vis.startsWith('platform:')) return platformFromScene(sc) === vis.slice('platform:'.length);
  return false;
}

/** 自我行为账本（self_actions）可见性。 */
export function selfActionVisible(action, { scene = '', owner = false, cfg } = {}) {
  if (owner) return true;
  const sc = String(scene || '');
  if (action.sensitive) return !!sc && action.scene_key === sc;
  const vis = String(action.visibility || 'local');
  if (vis === 'shared') return true;
  if (!sc) return false;
  if (vis === 'owner') return isOwnerPrivateScene(sc, cfg);
  if (vis === 'local') return action.scene_key === sc;
  if (vis.startsWith('platform:')) return platformFromScene(sc) === vis.slice('platform:'.length);
  return false;
}

/** 给 third_party 记忆拼一句来源说明（人话）。 */
export function sourceNote(sources, attribution, ownerConfirmed) {
  if (attribution === 'owner_self' || ownerConfirmed) return '（主人本人说）';
  if (attribution === 'third_party') {
    const s = Array.isArray(sources) && sources.length ? sources[0] : null;
    const who = s?.speakerName || s?.speakerId || '某人';
    const quote = s?.quote ? `：“${String(s.quote).slice(0, 50)}”` : '';
    return `（据「${who}」说${quote}，尚未经主人确认）`;
  }
  if (attribution === 'inferred') return '（推测，未经确认）';
  return '';
}

/** 英文/数字/中文混排截断（简单按 UTF-16 长度）。 */
export function clipLine(text, max) {
  const s = String(text ?? '');
  if (max <= 0) return '';
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1))}…`;
}
