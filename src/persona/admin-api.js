// 鲸小汐核心 · 成长层 / 关系层 的侧栏管理接口（挂在既有 /dsh-whale-core/api 下，仅回环访问）。
// 只做参数整形、调用 persona.service、把 PersonaError 映射成 404/400；不直接写 SQL。
import { PersonaError } from './service.js';

const GROWTH_STATUSES = ['active', 'candidate', 'dormant', 'rejected', 'retired'];

function safeDecode(s) {
  try { return decodeURIComponent(String(s ?? '')); } catch { return String(s ?? ''); }
}

function isOwn(obj, key) {
  return !!obj && Object.prototype.hasOwnProperty.call(obj, key);
}

function clampNum(n, min, max) {
  const v = Number(n);
  if (!Number.isFinite(v)) return null;
  return Math.min(max, Math.max(min, v));
}

function enrichRelationship(rel, persona) {
  if (!rel) return rel;
  const p = persona.getParams();
  const tr = p.relationship?.traits || {};
  const traits = (rel.traits || []).map((t) => {
    const cfg = (tr.categories && tr.categories[t.kind]) || {};
    return {
      ...t,
      canApprove: t.status !== 'active'
        && Number(t.strength) >= Number(tr.thresholds?.active ?? 0.5)
        && Number(t.occurrences) >= Number(cfg.minOccurrences ?? 1)
        && Number(t.distinctDays) >= Number(cfg.minDistinctDays ?? 1),
    };
  });
  return { ...rel, traits };
}

/**
 * 处理 /persona/growth* 与 /persona/relationships* 路由。
 * @returns {Promise<boolean>} 是否已处理（已写出响应）。
 */
export async function handlePersonaAdmin({ req, res, url, suffix, persona, readJsonBody, sendJson: rawSendJson } = {}) {
  // 所有分支都靠返回值告诉 runtime「已处理」，统一包一层。
  const sendJson = (r, status, payload) => { rawSendJson(r, status, payload); return true; };
  const s = String(suffix || '');
  if (!s.startsWith('/persona/growth') && !s.startsWith('/persona/relationships')) return false;

  const method = String(req?.method || 'GET').toUpperCase();
  if (!persona) {
    sendJson(res, 503, { ok: false, error: 'persona_unavailable', message: '人设服务未启用' });
    return true;
  }

  const replyError = (e) => {
    if (e?.name === 'PersonaError') {
      const status = e.code === 'not_found' ? 404 : 400;
      sendJson(res, status, { ok: false, error: e.code || 'persona_error', message: String(e.message || e) });
      return true;
    }
    throw e;
  };

  try {
    // ── 成长层 ───────────────────────────────────────────────────────────
    if (s === '/persona/growth' || s === '/persona/growth/') {
      if (method === 'GET') {
        const statusFilter = String(url.searchParams.get('status') || '').trim();
        const q = String(url.searchParams.get('query') || url.searchParams.get('q') || '').trim().toLowerCase();
        const p = persona.getParams();
        const g = p.growth;
        const all = persona.listGrowth({});
        const stats = { total: all.length };
        for (const st of GROWTH_STATUSES) stats[st] = 0;
        for (const it of all) if (stats[it.status] !== undefined) stats[it.status] += 1;
        let items = all.map((it) => ({
          ...it,
          canApprove: it.status !== 'active'
            && it.strength >= g.thresholds.active
            && it.occurrences >= g.activeMinOccurrences
            && it.distinctDays >= g.activeMinDistinctDays,
        }));
        if (statusFilter && statusFilter !== 'all') items = items.filter((it) => it.status === statusFilter);
        if (q) {
          items = items.filter((it) => `${it.label} ${it.traitKey} ${it.key} ${it.description}`.toLowerCase().includes(q));
        }
        return sendJson(res, 200, {
          ok: true,
          enabled: g.enabled !== false,
          items,
          stats,
          thresholds: {
            active: g.thresholds.active,
            candidate: g.thresholds.candidate,
            dormant: g.thresholds.dormant,
            retire: g.thresholds.retire,
            activeMinOccurrences: g.activeMinOccurrences,
            activeMinDistinctDays: g.activeMinDistinctDays,
            maxActive: g.maxActive,
            maxCandidates: g.maxCandidates,
            budgetItems: g.budget?.maxItems ?? 6,
            budgetChars: g.budget?.maxChars ?? 260,
          },
          preview: persona.composeGrowth() || '',
        });
      }
      if (method === 'POST') {
        const body = await readJsonBody(req) || {};
        const out = persona.recordGrowthOwnerStatement({
          category: body.category,
          key: body.key,
          label: body.label,
          description: body.description,
          text: body.text,
          reason: body.reason,
        });
        return sendJson(res, 200, { ok: true, ...out });
      }
      return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    }

    if (s === '/persona/growth/recompute') {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const out = persona.recomputeGrowth();
      return sendJson(res, 200, { ...out, ok: true, traits: undefined });
    }

    let m = /^\/persona\/growth\/([^/]+)$/.exec(s);
    if (m) {
      const id = safeDecode(m[1]);
      if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const trait = persona.getGrowthTrait(id);
      if (!trait) return sendJson(res, 404, { ok: false, error: 'not_found', message: '成长特质不存在' });
      return sendJson(res, 200, { ok: true, trait });
    }

    m = /^\/persona\/growth\/([^/]+)\/(edit|approve|reject|lock|score|delete)$/.exec(s);
    if (m) {
      const id = safeDecode(m[1]);
      const action = m[2];
      if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const body = await readJsonBody(req) || {};
      if (action === 'edit') {
        const patch = {};
        for (const k of ['label', 'description', 'category', 'key', 'reason']) if (isOwn(body, k)) patch[k] = body[k];
        const trait = persona.editGrowthTrait(id, patch);
        return sendJson(res, 200, { ok: true, trait });
      }
      if (action === 'approve') {
        const trait = persona.approveGrowthTrait(id, { reason: body.reason });
        return sendJson(res, 200, { ok: true, trait });
      }
      if (action === 'reject') {
        const trait = persona.rejectGrowthTrait(id, { reason: body.reason });
        return sendJson(res, 200, { ok: true, trait });
      }
      if (action === 'lock') {
        const locked = body.locked !== false;
        const opts = { ...body };
        const trait = persona.setGrowthTraitLocked(id, locked, opts);
        return sendJson(res, 200, { ok: true, trait });
      }
      if (action === 'score') {
        const strength = isOwn(body, 'strength') ? body.strength : null;
        const trait = persona.setGrowthTraitScore(id, strength, { reason: body.reason });
        return sendJson(res, 200, { ok: true, trait });
      }
      if (action === 'delete') {
        const out = persona.deleteGrowthTrait(id);
        if (!out || out.ok === false) return sendJson(res, 404, { ok: false, error: 'not_found', message: '成长特质不存在' });
        return sendJson(res, 200, out);
      }
    }

    // ── 关系层 ───────────────────────────────────────────────────────────
    if (s === '/persona/relationships' || s === '/persona/relationships/') {
      if (method === 'GET') {
        const includeArchived = url.searchParams.get('includeArchived') !== '0';
        const p = persona.getParams();
        const items = persona.listRelationships({ includeArchived }).map((it) => enrichRelationship(it, persona));
        const all = includeArchived ? items : persona.listRelationships({ includeArchived: true });
        return sendJson(res, 200, {
          ok: true,
          enabled: p.relationship.enabled !== false,
          items,
          stats: { total: all.length, archived: all.filter((x) => x.archived).length },
        });
      }
      if (method === 'POST') {
        const body = await readJsonBody(req) || {};
        const opts = { reason: body.reason };
        if (isOwn(body, 'displayName')) opts.displayName = body.displayName;
        if (isOwn(body, 'isOwner')) opts.isOwner = body.isOwner === true;
        if (isOwn(body, 'pinned')) opts.pinned = body.pinned === true;
        const relationship = persona.ensureRelationship(body.platform || 'qq', body.personId, opts);
        return sendJson(res, 200, { ok: true, relationship });
      }
      return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    }

    // 关系的特质操作：/persona/relationships/:platform/:personId/traits/:traitRef/:action?
    m = /^\/persona\/relationships\/([^/]+)\/([^/]+)\/traits\/([^/]+)(?:\/([^/]+))?$/.exec(s);
    if (m) {
      const platform = safeDecode(m[1]);
      const personId = safeDecode(m[2]);
      const traitRef = safeDecode(m[3]);
      const action = m[4] || '';
      if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const body = await readJsonBody(req) || {};
      if (action === 'edit') {
        const patch = {};
        for (const k of ['kind', 'value', 'label', 'locked', 'reason']) if (isOwn(body, k)) patch[k] = body[k];
        const trait = persona.updateRelationshipTrait(platform, personId, traitRef, patch);
        return sendJson(res, 200, { ok: true, trait });
      }
      if (action === 'approve') {
        const trait = persona.approveRelationshipTrait(platform, personId, traitRef);
        return sendJson(res, 200, { ok: true, trait });
      }
      if (action === 'reject') {
        const trait = persona.rejectRelationshipTrait(platform, personId, traitRef, body.reason || '');
        return sendJson(res, 200, { ok: true, trait });
      }
      if (action === 'delete') {
        const out = persona.deleteRelationshipTrait(platform, personId, traitRef);
        return sendJson(res, 200, out && out.ok === false ? { ok: false, error: 'not_found', message: '关系特质不存在' } : out);
      }
      if (action === 'lock' || action === 'unlock') {
        const trait = persona.updateRelationshipTrait(platform, personId, traitRef, {
          locked: action === 'lock', reason: body.reason,
        });
        return sendJson(res, 200, { ok: true, trait });
      }
      if (action === 'score') {
        const strength = isOwn(body, 'strength') ? body.strength : null;
        const trait = persona.setRelTraitScore(platform, personId, traitRef, strength, { reason: body.reason });
        return sendJson(res, 200, { ok: true, trait });
      }
      return sendJson(res, 404, { ok: false, error: 'unknown_action', message: '未知操作' });
    }

    // 关系操作：/persona/relationships/:platform/:personId/:action
    m = /^\/persona\/relationships\/([^/]+)\/([^/]+)\/(edit|locks|pin|archive|reactivate|reset|forget|recompute|score)$/.exec(s);
    if (m) {
      const platform = safeDecode(m[1]);
      const personId = safeDecode(m[2]);
      const action = m[3];
      if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const body = await readJsonBody(req) || {};
      if (action === 'edit') {
        const opts = { reason: body.reason };
        if (isOwn(body, 'displayName')) opts.displayName = body.displayName;
        if (isOwn(body, 'isOwner')) opts.isOwner = body.isOwner === true;
        if (isOwn(body, 'pinned')) opts.pinned = body.pinned === true;
        const relationship = persona.ensureRelationship(platform, personId, opts);
        return sendJson(res, 200, { ok: true, relationship });
      }
      if (action === 'locks') {
        const patch = {};
        for (const k of ['address', 'boundaries', 'preferences', 'reason']) if (isOwn(body, k)) patch[k] = body[k];
        const relationship = persona.setRelationshipLocks(platform, personId, patch);
        return sendJson(res, 200, { ok: true, relationship });
      }
      if (action === 'pin') {
        const relationship = persona.pinRelationship(platform, personId, body.pinned !== false);
        return sendJson(res, 200, { ok: true, relationship });
      }
      if (action === 'archive') {
        const relationship = persona.archiveRelationship(platform, personId, { reason: body.reason });
        return sendJson(res, 200, { ok: true, relationship });
      }
      if (action === 'reactivate') {
        const relationship = persona.reactivateRelationship(platform, personId, { reason: body.reason });
        return sendJson(res, 200, { ok: true, relationship });
      }
      if (action === 'reset') {
        const relationship = persona.resetRelationship(platform, personId, {
          keepLocks: body.keepLocks === true, keepPinned: body.keepPinned !== false, keepOwner: body.keepOwner !== false, reason: body.reason,
        });
        return sendJson(res, 200, { ok: true, relationship });
      }
      if (action === 'forget') {
        const out = persona.forgetRelationship(platform, personId);
        if (!out || out.ok === false) return sendJson(res, 404, { ok: false, error: 'not_found', message: '关系不存在' });
        return sendJson(res, 200, out);
      }
      if (action === 'recompute') {
        const out = persona.recomputeRelationship(platform, personId);
        return sendJson(res, 200, { ok: true, ...out });
      }
      if (action === 'score') {
        const patch = {};
        if (isOwn(body, 'closeness')) patch.closeness = body.closeness;
        if (isOwn(body, 'warmth')) patch.warmth = body.warmth;
        const relationship = persona.setRelationshipScores(platform, personId, patch, { reason: body.reason });
        return sendJson(res, 200, { ok: true, relationship });
      }
    }

    // 关系详情：/persona/relationships/:platform/:personId
    m = /^\/persona\/relationships\/([^/]+)\/([^/]+)$/.exec(s);
    if (m) {
      const platform = safeDecode(m[1]);
      const personId = safeDecode(m[2]);
      if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const relationship = enrichRelationship(persona.getRelationship(platform, personId, { includeEvidence: true }), persona);
      if (!relationship) return sendJson(res, 404, { ok: false, error: 'not_found', message: '关系不存在' });
      const composed = persona.composeRelationship({ platform, personId }) || '';
      return sendJson(res, 200, { ok: true, relationship, composed });
    }

    return false;
  } catch (e) {
    if (e?.name === 'PersonaError') {
      const status = e.code === 'not_found' ? 404 : 400;
      sendJson(res, status, { ok: false, error: e.code || 'persona_error', message: String(e.message || e) });
      return true;
    }
    throw e;
  }
}
