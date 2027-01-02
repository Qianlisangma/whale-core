// 表情语义向量索引：复用 memory.vector 的本地 bge 嵌入服务（OpenAI 兼容 /v1/embeddings）。
// 只负责：条目文本 → 向量（缓存落盘）/ 查询向量 / 状态；打分与融合在 service.js。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(5).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function toBase64(vec) {
  const f = vec instanceof Float32Array ? vec : Float32Array.from(vec);
  return Buffer.from(f.buffer, f.byteOffset, f.byteLength).toString('base64');
}

function fromBase64(b64) {
  try {
    const buf = Buffer.from(String(b64 || ''), 'base64');
    if (!buf.length || buf.length % 4 !== 0) return null;
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    return new Float32Array(ab);
  } catch { return null; }
}

export function vectorDigest(vec) {
  if (!vec || !vec.length) return '';
  try {
    const f = vec instanceof Float32Array ? vec : Float32Array.from(vec);
    return crypto.createHash('sha256').update(Buffer.from(f.buffer, f.byteOffset, f.byteLength)).digest('hex').slice(0, 16);
  } catch { return ''; }
}

export function createStickerVectorIndex({
  embedder = null, dataDir, logger = null, now = () => Date.now(),
  enabled = true, indexPath = 'state/stickers-semantic.json', batchSize = 16, queryPrefix = '',
} = {}) {
  const log = (level, ...args) => { try { logger?.[level]?.(...args); } catch {} };
  const filePath = path.resolve(String(dataDir || process.cwd()), indexPath);
  const state = {
    vectors: new Map(), // id -> { h: textHash, v: Float32Array }
    model: '', dim: 0, builtAt: 0,
    building: false, lastError: null, lastRunAt: 0,
    total: 0, indexed: 0, pending: 0,
  };

  function persist() {
    const entries = {};
    const stamp = new Date(Number(now()) || Date.now()).toISOString();
    for (const [id, item] of state.vectors) {
      if (!item || !item.v || !item.v.length) continue;
      entries[id] = { h: item.h, v: toBase64(item.v) };
    }
    const payload = { version: 1, model: state.model, dim: state.dim, builtAt: stamp, entries };
    writeAtomic(filePath, JSON.stringify(payload));
  }

  function load() {
    try {
      if (!fs.existsSync(filePath)) return;
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (!parsed || parsed.version !== 1 || !parsed.entries || typeof parsed.entries !== 'object') return;
      const probe = parsed.entries[Object.keys(parsed.entries)[0]];
      const dim = Number(parsed.dim) || (probe ? (fromBase64(probe.v)?.length || 0) : 0);
      state.model = String(parsed.model || '');
      state.dim = dim;
      state.builtAt = parsed.builtAt ? Date.parse(parsed.builtAt) || 0 : 0;
      for (const [id, item] of Object.entries(parsed.entries)) {
        if (!item || typeof item !== 'object') continue;
        const v = fromBase64(item.v);
        if (!v || (dim && v.length !== dim)) continue;
        state.vectors.set(id, { h: String(item.h || ''), v });
      }
      log('info', `表情语义索引已加载：${state.vectors.size} 条（${state.model || '?'}，${state.dim} 维）`);
    } catch (e) {
      log('warn', `读取表情语义索引失败（忽略，稍后重建）：${e?.message || e}`);
      state.vectors.clear();
    }
  }
  load();

  function status() {
    let st = {};
    try { st = embedder && typeof embedder.getStatus === 'function' ? embedder.getStatus() : {}; } catch {}
    return {
      enabled: enabled !== false,
      available: Boolean(enabled !== false && embedder && typeof embedder.embedTexts === 'function' && st.configured !== false),
      provider: st.provider || 'local',
      model: state.model || st.model || '',
      dim: state.dim || Number(st.dim) || 0,
      total: state.total,
      indexed: state.indexed,
      pending: state.pending,
      building: state.building,
      lastError: state.lastError,
      lastRunAt: state.lastRunAt || null,
      builtAt: state.builtAt || null,
      batches: state.batches || 0,
      indexFile: filePath,
      embedder: st,
    };
  }

  /**
   * 增量更新索引：items = [{id, text}]。
   * 文本 sha256 不变且向量存在则跳过；force=true 全部重算；不在 items 里的旧 id 会被清理。
   */
  async function ensureIndex(items, { force = false, onProgress = null } = {}) {
    if (enabled === false || !embedder || typeof embedder.embedTexts !== 'function') {
      state.lastError = 'embedder_unavailable';
      return status();
    }
    if (state.building) {
      // 已有构建进行中：等它结束（调用方只需要最终状态）
      if (state._inflight) { try { await state._inflight; } catch {} }
      return status();
    }
    const list = Array.isArray(items) ? items.filter((x) => x && x.id) : [];
    const ids = new Set(list.map((x) => x.id));
    for (const id of [...state.vectors.keys()]) if (!ids.has(id)) state.vectors.delete(id);
    const stNow = (() => { try { return embedder.getStatus?.() || {}; } catch { return {}; } })();
    const model = String(stNow.model || 'bge-small-zh-v1.5');
    const dim = Number(stNow.dim) || 0;
    if (state.model && (state.model !== model || (dim && state.dim && state.dim !== dim))) {
      state.vectors.clear();
    }
    state.model = model;
    state.dim = dim || state.dim;
    const todo = [];
    for (const it of list) {
      const h = sha256(it.text).slice(0, 24);
      const cur = state.vectors.get(it.id);
      if (!force && cur && cur.h === h && cur.v && (!dim || cur.v.length === dim)) continue;
      todo.push({ id: it.id, text: it.text, h });
    }
    state.total = list.length;
    state.pending = todo.length;
    state.indexed = list.length - todo.length;
    state.lastError = null;
    if (!todo.length) {
      state.lastRunAt = now();
      return status();
    }
    state.building = true;
    state.batches = 0;
    const run = (async () => {
      const size = Math.max(1, Math.min(128, Number(batchSize) || 16));
      let done = 0;
      try {
        for (let i = 0; i < todo.length; i += size) {
          const chunk = todo.slice(i, i + size);
          const vecs = await embedder.embedTexts(chunk.map((x) => x.text));
          if (!Array.isArray(vecs) || vecs.length !== chunk.length) throw new Error('embedding_count_mismatch');
          for (let k = 0; k < chunk.length; k += 1) {
            const v = vecs[k]; if (!Array.isArray(v) || !v.length) continue;
            const f = Float32Array.from(v);
            state.vectors.set(chunk[k].id, { h: chunk[k].h, v: f });
            if (!state.dim) state.dim = f.length;
          }
          done += chunk.length;
          state.indexed = Math.min(list.length, list.length - todo.length + done);
          state.pending = Math.max(0, todo.length - done);
          state.batches = (state.batches || 0) + 1;
          if (onProgress) { try { onProgress({ done, total: todo.length }); } catch {} }
        }
        state.builtAt = now();
        persist();
      } catch (e) {
        state.lastError = String(e?.message || e).slice(0, 300);
        log('warn', `表情语义索引构建失败（保留已有向量，检索退回哈希/情绪）：${state.lastError}`);
        // 已算出的部分仍落盘，下次增量继续
        try { persist(); } catch {}
      } finally {
        state.building = false;
        state.lastRunAt = now();
        state.pending = Math.max(0, list.length - [...state.vectors.keys()].filter((id) => ids.has(id)).length);
        state._inflight = null;
      }
    })();
    state._inflight = run;
    await run;
    return status();
  }

  async function embedQuery(text) {
    if (enabled === false || !embedder || typeof embedder.embedQuery !== 'function') return null;
    const q = `${queryPrefix || ''}${String(text ?? '')}`;
    const v = await embedder.embedQuery(q);
    return v ? Float32Array.from(v) : null;
  }

  function vecOf(id) { return state.vectors.get(String(id)) || null; }
  function size() { return state.vectors.size; }
  function clear() { state.vectors.clear(); state.builtAt = 0; try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch {} }

  return { enabled: enabled !== false, filePath, status, ensureIndex, embedQuery, vecOf, size, clear, _state: state };
}
