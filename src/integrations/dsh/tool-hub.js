// 工具路由中心：把 MCP 工具调用（经本机 HTTP /tool、x-agent-token 鉴权）分发到记忆、意见箱、QQ空间、QQ 等模块。
// 每个会话令牌绑定一个场景（qzone / qq:private:<uin> / qq:group:<gid> / opinion_box），并按场景限制可用工具。
import { toJson } from '../../util.js';
import { isOwnerPrivateScene } from '../../memory/core-utils.js';
import { BILI_TOOL_NAMES } from '../bili/tools.js';

const MEMORY_TOOLS = [
  'memory_search', 'memory_read', 'memory_feedback', 'memory_note_gap', 'memory_timeline', 'memory_get_person',
];
const OPINION_TOOLS = ['opinion_box_submit', 'opinion_box_list'];
const WEB_TOOLS = ['web_search', 'web_fetch'];
const QZONE_METHODS = {
  qzone_list_pending: 'listPending',
  qzone_get_event: 'getEvent',
  qzone_get_post_detail: 'getPostDetail',
  qzone_comment_post: 'commentPost',
  qzone_reply_comment: 'replyComment',
  qzone_mark_event: 'markEvent',
  qzone_get_quota: 'getQuota',
};

export const ALL_TOOL_NAMES = [
  ...MEMORY_TOOLS, ...OPINION_TOOLS, ...WEB_TOOLS, ...Object.keys(QZONE_METHODS),
];

function sceneFromSession(session) {
  const kind = String(session?.kind || '');
  if (kind === 'qzone' || kind.startsWith('qzone')) return 'qzone:public';
  if (kind === 'bili' || kind.startsWith('bili:')) return 'bili:public';
  if (kind === 'opinion_box') return 'owner_private';
  if (kind.startsWith('qq:')) return kind;
  return '';
}

function errorResult(code, message) {
  return { ok: false, code, error: message || code };
}

function allowedToolsFor(session) {
  const kind = String(session?.kind || '');
  if (kind === 'qzone' || kind.startsWith('qzone')) return new Set([...Object.keys(QZONE_METHODS), ...MEMORY_TOOLS, ...WEB_TOOLS]);
  if (kind === 'opinion_box') return new Set(['opinion_box_submit', 'opinion_box_list', 'memory_search', 'memory_read', 'memory_get_person']);
  if (kind.startsWith('qq:')) return new Set(['qq_send_message', 'qq_send_burst', 'qq_reply', 'qq_send_poke', 'qq_send_sticker', 'qq_list_stickers', 'qq_send_voice', 'qq_list_voices', 'qq_get_message_images', 'qq_get_message_media', 'qq_record_image_memory', 'qq_sync_stickers', 'qq_get_sticker_image', 'qq_collect_sticker', 'qq_sticker_note', 'qq_delete_sticker', 'qq_wait_for_messages', 'qq_mark_read', 'qq_close_conversation', 'qq_set_wake_config', 'qq_get_recent_messages', 'qq_get_context_snapshot', ...MEMORY_TOOLS, ...WEB_TOOLS]);
  // B站会话：内容读取/互动走完整引擎 bili_cli，图像查看走 bili_view_image；
  // 自由作息的四维评分、额度扣减与分档奖励只有原生 bili_watch 提供（引擎的 watch 是盯评论楼），
  // 提示词还会用 bili_video_info / bili_search 查资料，因此这几个原生工具必须放行。
  // 其余原生 bili_* 写工具仍只给管理台/兼容脚本，避免会话绕过引擎的四本账、鱼群保护与出站身份闸。
  if (kind.startsWith('bili')) {
    return new Set([
      'bili_cli', 'bili_view_image', 'bili_credentials_status',
      'bili_search', 'bili_video_info', 'bili_watch',
      ...MEMORY_TOOLS, ...WEB_TOOLS,
    ]);
  }
  if (kind === 'owner_ui' || kind === 'main') return new Set(ALL_TOOL_NAMES);
  return new Set(MEMORY_TOOLS);
}

function jsonChars(value) {
  try { return toJson(value, {}).length; } catch { return 0; }
}

export function createToolHub(runtime) {
  function memoryCfg() { return runtime.config.memory || {}; }

  async function memoryTool(name, args, session) {
    const memory = runtime.memory;
    if (!memory) return errorResult('memory_unavailable', '记忆服务未初始化');
    const cfg = runtime.config.memory || {};
    const scene = sceneFromSession(session);
    const state = session.toolState || (session.toolState = { searchCalls: 0, readCalls: 0, outputChars: 0 });
    try {
      if (name === 'memory_search') {
        const query = String(args?.query ?? '');
        const askedByEntity = isOwnerPrivateScene(scene, cfg) ? 'ent_owner' : null;
        const result = await memory.search(query, {
          scope: args?.scope, kind: args?.kind, person: args?.person, from: args?.from, to: args?.to,
          limit: args?.limit, includeArchived: args?.includeArchived === true, includeHistory: args?.includeHistory === true,
          scene, owner: false, actor: session.kind, turnState: state,
        });
        try {
          if (typeof memory.gaps?.onSearchResult === 'function') {
            const gap = await memory.gaps.onSearchResult({
              query, scope: result.scope || args?.scope || 'all', items: result.items || [],
              sceneKey: scene, askedByEntity, minScore: result.minScore,
            });
            if (gap && typeof gap === 'object') {
              if (gap.gapKnown !== undefined) result.gapKnown = gap.gapKnown;
              if (gap.occurrence !== undefined) result.gapOccurrence = gap.occurrence;
              if (gap.gapId) result.gapId = gap.gapId;
            }
          }
        } catch {}
        return result;
      }
      if (name === 'memory_read') {
        const result = memory.read(String(args?.id ?? ''), {
          offset: args?.offset, maxChars: args?.maxChars, scene, owner: false,
          turnState: state, actor: session.kind,
        });
        return result;
      }
      if (name === 'memory_feedback') {
        const id = String(args?.memoryId ?? args?.memory_id ?? '');
        if (!id) return errorResult('invalid_args', '需要 memoryId');
        const updated = memory.feedback(id, { useful: args?.useful !== false, note: String(args?.note ?? ''), source: 'model' });
        return { ok: true, memoryId: id, useful: args?.useful !== false, confidence: updated?.confidence, qualityFlag: updated?.quality_flag ?? null };
      }
      if (name === 'memory_note_gap') {
        if (typeof memory.gaps?.noteGap !== 'function') return errorResult('gaps_unavailable', '记忆缺口模块未启用');
        const askedByEntity = isOwnerPrivateScene(scene, cfg) ? 'ent_owner' : null;
        return await memory.gaps.noteGap({ ...(args || {}), sceneKey: scene, askedByEntity });
      }
      if (name === 'memory_timeline') {
        if (typeof memory.timeline !== 'function') return errorResult('not_supported', '时间线不可用');
        return memory.timeline({ entity: args?.entity || null, from: args?.from || 0, to: args?.to, limit: args?.limit || 30, scene });
      }
      if (name === 'memory_get_person') {
        return memory.getPerson(String(args?.personId ?? args?.person_id ?? ''), { scene, personaService: runtime.persona });
      }
    } catch (e) {
      return errorResult(e?.code || 'memory_error', String(e?.message || e));
    }
    return errorResult('unknown_tool', `未知记忆工具：${name}`);
  }

  async function opinionTool(name, args, session) {
    const opinions = runtime.opinions;
    if (!opinions) return errorResult('opinions_unavailable', '意见箱服务未初始化');
    try {
      if (name === 'opinion_box_submit') {
        const source = session.kind === 'opinion_box' ? 'agent_reflection' : 'agent';
        const res = await opinions.submit({
          tier: args?.tier, category: args?.category, title: args?.title, content: args?.content,
          evidence: args?.evidence, source, reflectionRunId: args?.reflectionRunId ?? session?.lastMeta?.reflectionRunId,
        });
        return res;
      }
      if (name === 'opinion_box_list') {
        return { ok: true, items: await opinions.list({ tier: args?.tier, status: args?.status, limit: args?.limit, offset: args?.offset }) };
      }
    } catch (e) {
      return errorResult(e?.code || 'opinion_error', String(e?.message || e));
    }
    return errorResult('unknown_tool', `未知意见箱工具：${name}`);
  }

  async function qzoneTool(name, args) {
    const qzone = runtime.qzone;
    if (!qzone?.tools) return errorResult('qzone_unavailable', 'QQ 空间模块未初始化');
    const method = QZONE_METHODS[name];
    const fn = qzone.tools[method];
    if (typeof fn !== 'function') return errorResult('unknown_tool', `QQ 空间工具不可用：${name}`);
    try {
      const clean = { ...(args || {}) };
      delete clean.token;
      return await fn(clean);
    } catch (e) {
      return errorResult(e?.code || 'qzone_error', String(e?.message || e));
    }
  }

  async function qqTool(name, args, session) {
    const qq = runtime.qq;
    if (!qq) return errorResult('qq_unavailable', 'QQ 模块未初始化');
    try {
      if (typeof qq.executeTool === 'function') return await qq.executeTool(name, { ...(args || {}) }, { sceneKey: session.kind });
      return errorResult('not_supported', 'QQ 工具执行器未提供');
    } catch (e) {
      return errorResult(e?.code || 'qq_error', String(e?.message || e));
    }
  }

  async function biliTool(name, args) {
    const bili = runtime.bili;
    if (!bili?.tools?.execute) return errorResult('bili_unavailable', 'B站模块未初始化');
    try {
      const clean = { ...(args || {}) };
      delete clean.token;
      return await bili.tools.execute(name, clean);
    } catch (e) {
      return errorResult(e?.code || 'bili_error', String(e?.message || e));
    }
  }

  async function dispatch(tool, args, session) {
    const name = String(tool || '');
    const cleanArgs = args && typeof args === 'object' ? args : {};
    delete cleanArgs.token;
    const allowed = allowedToolsFor(session);
    if (!allowed.has(name)) return errorResult('tool_forbidden', `当前会话无权使用工具：${name}`);
    if (name.startsWith('memory_')) return memoryTool(name, cleanArgs, session);
    if (name.startsWith('opinion_box_')) return opinionTool(name, cleanArgs, session);
    if (name in QZONE_METHODS) return qzoneTool(name, cleanArgs);
    if (name.startsWith('qq_')) return qqTool(name, cleanArgs, session);
    if (name.startsWith('bili_')) return biliTool(name, cleanArgs);
    if (name === 'web_search' || name === 'web_fetch') {
      if (!runtime.webSearch?.executeTool) return errorResult('websearch_unavailable', '联网搜索服务未初始化');
      try { return await runtime.webSearch.executeTool(name, cleanArgs); }
      catch (e) { return errorResult(e?.code || 'websearch_error', String(e?.message || e)); }
    }
    return errorResult('unknown_tool', `未知工具：${name}`);
  }

  async function handleHttp(req, res) {
    const token = String(req.headers['x-agent-token'] || '').trim();
    const session = runtime.sessionPool?.findByToken(token) || null;
    if (!session) return { status: 401, body: errorResult('bad_token', '会话令牌无效') };
    if (!String(req.headers['content-type'] || '').toLowerCase().includes('application/json')) {
      return { status: 415, body: errorResult('invalid_content_type', '工具请求必须是 application/json') };
    }
    // 读取 JSON body（由调用方 rpc 适配器传入解析后的 body 亦可）
    let body = req.body;
    if (!body) {
      body = await new Promise((resolve, reject) => {
        let size = 0; const chunks = [];
        req.on('data', (c) => { size += c.length; if (size > 256 * 1024) { reject(Object.assign(new Error('请求体过大'), { status: 413 })); try { req.destroy(); } catch {} return; } chunks.push(c); });
        req.on('end', () => { try { const raw = Buffer.concat(chunks).toString('utf8').trim(); resolve(raw ? JSON.parse(raw) : {}); } catch { reject(Object.assign(new Error('请求体不是合法 JSON'), { status: 400 })); } });
        req.on('error', reject);
      });
    }
    const result = await dispatch(body?.tool, body?.args, session);
    return { status: 200, body: result };
  }

  return { dispatch, handleHttp, allowedToolsFor, ALL_TOOL_NAMES, sceneFromSession };
}
