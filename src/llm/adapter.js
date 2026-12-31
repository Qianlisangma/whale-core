// LLM 适配器：把 DSH Host 的 llm 服务包成记忆整理/日记/意见箱需要的 complete() 接口。
// 独立桥接进程没有 DSH 服务时会抛 llm_unavailable，由调用方降级（不阻塞聊天）。
function normalizeMessage(message) {
  if (typeof message === 'string') return { role: 'user', content: [{ type: 'text', text: message }] };
  const role = message?.role || 'user';
  if (typeof message?.content === 'string') return { role, content: [{ type: 'text', text: message.content }] };
  if (Array.isArray(message?.content)) return { role, content: message.content };
  return { role, content: [{ type: 'text', text: String(message?.content ?? '') }] };
}

export function createLlmAdapter({ getService = null, defaultModel = {}, logger = null, sessionId: defaultSessionId = 'whale-core-background' } = {}) {
  const defaultProvider = String(defaultModel?.provider || '');
  const defaultModelId = String(defaultModel?.model || '');

  function service(name) {
    try { return typeof getService === 'function' ? getService(name) : null; } catch { return null; }
  }

  function isAvailable() {
    return !!service('llm')?.stream;
  }

  function resolveSelection({ provider = '', model = '' } = {}) {
    let p = String(provider || '').trim();
    let m = String(model || '').trim();
    if (!p || !m) {
      try {
        const selection = service('agentDefaultModel')?.currentSelection?.();
        if (selection?.provider && selection?.model) {
          if (!p) p = String(selection.provider);
          if (!m && (!provider || provider === selection.provider)) m = String(selection.model);
        }
      } catch {}
    }
    if (!p) p = defaultProvider;
    if (!m) m = defaultModelId;
    if (!p || !m) {
      const err = new Error('没有可用的模型：请在设置里配置 provider/model，或在 DSH 中选择默认模型');
      err.code = 'llm_unconfigured';
      throw err;
    }
    return { provider: p, model: m };
  }

  async function complete({ system = '', messages = [], temperature, maxTokens, provider = '', model = '', signal, purpose, sessionId = '' } = {}) {
    const llm = service('llm');
    if (!llm || typeof llm.stream !== 'function') {
      const err = new Error('DSH llm 服务不可用（独立桥接进程没有模型服务）');
      err.code = 'llm_unavailable';
      throw err;
    }
    const selection = resolveSelection({ provider, model });
    const options = {
      provider: selection.provider,
      model: selection.model,
      messages: (Array.isArray(messages) ? messages : []).map(normalizeMessage),
    };
    if (system) options.system = String(system);
    if (temperature !== undefined && temperature !== null) options.temperature = Number(temperature);
    if (maxTokens !== undefined && maxTokens !== null && Number(maxTokens) > 0) options.maxTokens = Number(maxTokens);
    if (signal) options.signal = signal;
    if (purpose) options.purpose = purpose;
    // DSH 的 llm.stream 会把 sessionId 作为模型不可见的传输元数据交给 provider；
    // OpenCode 路由（如 opencode-go / pi-ai）依赖它生成 x-opencode-session 请求头。
    // 后台任务没有真实会话，使用按用途区分的稳定标识即可（同用途复用同一路由键，便于缓存）。
    const routeId = String(sessionId || (purpose ? `whale-core-${purpose}` : defaultSessionId) || '').trim();
    if (routeId) options.sessionId = routeId;

    let text = '';
    let finishReason = null;
    let usage = null;
    try {
      for await (const chunk of llm.stream(options)) {
        if (!chunk) continue;
        if (chunk.type === 'text-delta') text += chunk.text || '';
        else if (chunk.type === 'block-end' && chunk.block?.type === 'text' && !text) text = chunk.block.text || '';
        else if (chunk.type === 'usage') usage = chunk.usage || null;
        else if (chunk.type === 'finish') {
          finishReason = chunk.reason?.kind || chunk.reason || null;
          if (chunk.reason?.kind === 'error') {
            const err = new Error(chunk.reason.failure?.message || '模型调用失败');
            err.code = chunk.reason.failure?.code || 'llm_error';
            throw err;
          }
          if (chunk.reason?.kind === 'aborted') {
            const err = new Error(chunk.reason.failure?.message || '模型调用被中止');
            err.code = 'llm_aborted';
            throw err;
          }
        }
      }
    } catch (e) {
      logger?.warn?.(`LLM 调用失败：${e?.message || e}`);
      if (e?.code) throw e;
      const err = new Error(String(e?.message || e));
      err.code = 'llm_error';
      throw err;
    }
    return { text, finishReason, usage, provider: selection.provider, model: selection.model };
  }

  return { complete, isAvailable, resolveSelection };
}
