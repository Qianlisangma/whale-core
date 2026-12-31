// 鲸小汐核心 · 向量嵌入 HTTP 客户端（OpenAI 兼容 /v1/embeddings，默认本地 bge-small-zh-v1.5）。
// 不缓存向量：调用方（检索 / 索引器 / 睡眠整理）自行决定用途与存储。
import { memoryConfig } from '../memory/defaults.js';

function vecCfgOf(config) {
  if (!config || typeof config !== 'object') return {};
  if (config.memory && typeof config.memory === 'object') {
    try {
      const m = memoryConfig(config);
      if (m && m.vector) return m.vector;
    } catch {}
  }
  return config.vector || config.embedding || {};
}

/** 把配置里的 serviceUrl 规范成完整的 /v1/embeddings 端点；未配置时抛出 vector_service_not_configured。 */
export function resolveEmbeddingEndpoint(c) {
  const base = String(c?.serviceUrl || '').trim().replace(/\/+$/, '');
  if (!base) throw new Error('vector_service_not_configured');
  let u;
  try {
    u = new URL(base);
  } catch {
    throw new Error('vector_service_url_invalid');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('vector_service_url_invalid');
  let pathname = u.pathname.replace(/\/+$/, '');
  if (/\/embeddings$/i.test(pathname)) {
    // 已经是完整端点
  } else if (/\/v1$/i.test(pathname)) {
    pathname += '/embeddings';
  } else {
    pathname += '/v1/embeddings';
  }
  u.pathname = pathname;
  u.hash = '';
  return u.toString();
}

/** 由嵌入端点推导健康检查地址（/health）。 */
export function resolveEmbeddingHealthUrl(c) {
  const u = new URL(resolveEmbeddingEndpoint(c));
  u.pathname = u.pathname.replace(/\/(?:v1\/)?embeddings$/i, '/health');
  u.search = '';
  return u.toString();
}

export function createEmbedder({ config, logger = null, fetchImpl = null, now = () => Date.now() } = {}) {
  const stats = { calls: 0, errors: 0, lastError: null, lastLatencyMs: null, lastAt: null };
  const getCfg = () => vecCfgOf(config);
  const doFetch = (...args) => (typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch)(...args);

  function endpoint() {
    return resolveEmbeddingEndpoint(getCfg());
  }

  async function requestBatch(chunk, c) {
    const url = resolveEmbeddingEndpoint(c);
    const timeoutMs = Math.max(50, Number(c.timeoutMs) || 800);
    const ctl = new AbortController();
    const timer = setTimeout(() => { try { ctl.abort(); } catch {} }, timeoutMs);
    const started = Date.now();
    stats.calls += 1;
    stats.lastAt = now();
    try {
      const headers = { 'content-type': 'application/json' };
      if (c.token) headers.authorization = `Bearer ${String(c.token)}`;
      let res;
      try {
        res = await doFetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify({ model: String(c.model || 'bge-small-zh-v1.5'), input: chunk }),
          signal: ctl.signal,
        });
      } catch (e) {
        const aborted = e?.name === 'AbortError' || e?.code === 'ABORT_ERR';
        throw new Error(aborted ? `vector_timeout(${timeoutMs}ms)` : `vector_network_error: ${e?.message || e}`);
      }
      const text = await res.text();
      if (!res.ok) throw new Error(`vector_http_${res.status}: ${String(text).slice(0, 200)}`);
      let data;
      try { data = JSON.parse(text); } catch { throw new Error('vector_bad_json'); }
      const arr = data?.data;
      if (!Array.isArray(arr) || arr.length !== chunk.length) throw new Error('vector_bad_response');
      const sorted = arr.slice().sort((a, b) => Number(a?.index ?? 0) - Number(b?.index ?? 0));
      const dim = Number(c.dim) || 0;
      return sorted.map((d) => {
        const v = d?.embedding;
        if (!Array.isArray(v) && !ArrayBuffer.isView(v)) throw new Error('vector_bad_embedding');
        const out = Array.from(v, Number);
        if (dim > 0 && out.length !== dim) throw new Error(`vector_dim_mismatch: got ${out.length}, want ${dim}`);
        return out;
      });
    } catch (e) {
      stats.errors += 1;
      stats.lastError = String(e?.message || e);
      throw e;
    } finally {
      clearTimeout(timer);
      stats.lastLatencyMs = Date.now() - started;
    }
  }

  /** 批量嵌入（按配置 batchSize 自动切批），返回与输入等长的向量数组。调用方负责决定是否加检索指令前缀。 */
  async function embedTexts(texts) {
    if (!Array.isArray(texts)) throw new Error('vector_texts_must_be_array');
    if (!texts.length) return [];
    const c = getCfg();
    if (c.enabled === false) throw new Error('vector_disabled');
    const batchSize = Math.max(1, Math.min(128, Number(c.batchSize) || 16));
    const out = [];
    for (let i = 0; i < texts.length; i += batchSize) {
      const chunk = texts.slice(i, i + batchSize).map((t) => String(t ?? ''));
      const vecs = await requestBatch(chunk, c);
      out.push(...vecs);
    }
    return out;
  }

  /** 单条查询向量。检索/整理调用方会自行加 queryInstruction 前缀（这里不再重复加）。 */
  async function embedQuery(text) {
    const arr = await embedTexts([String(text ?? '')]);
    return arr[0];
  }

  async function healthCheck() {
    try {
      const c = getCfg();
      const url = resolveEmbeddingHealthUrl(c);
      const ctl = new AbortController();
      const timer = setTimeout(() => { try { ctl.abort(); } catch {} }, 1500);
      try {
        const res = await doFetch(url, { method: 'GET', signal: ctl.signal });
        if (!res.ok) return { ok: false, error: `health_http_${res.status}` };
        const j = await res.json().catch(() => null);
        return j && j.ok === true ? { ok: true, info: j } : { ok: false, error: 'health_bad_body' };
      } finally {
        clearTimeout(timer);
      }
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  }

  function getStatus() {
    const c = getCfg();
    let ep = '';
    try { ep = endpoint(); } catch {}
    return {
      configured: !!String(c.serviceUrl || '').trim(),
      provider: c.provider || 'local',
      model: c.model || '',
      dim: Number(c.dim) || 0,
      endpoint: ep,
      ...stats,
    };
  }

  return { embedTexts, embedQuery, healthCheck, endpoint, getStatus, _kind: 'whale-embedder' };
}

