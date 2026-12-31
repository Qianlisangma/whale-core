// 鲸小汐核心 · 向量索引器：给 memories 与长文/聊天记录分块（chunks）生成/更新 embeddings(object_type='memory'|'chunk')。
// - 存量回填 + 增量更新：按「记忆文本 sha256」判断是否需要重算（新增/修改自动重嵌）。
// - 只依赖注入的 embedder（HTTP /v1/embeddings），失败或无服务时不影响 FTS 检索（检索侧会退回关键词）。
import crypto from 'node:crypto';
import { transaction } from '../db.js';
import { memoryConfig } from './defaults.js';

export function embeddingTextOfMemory(row) {
  const parts = [];
  const title = String(row?.title ?? '').trim();
  const content = String(row?.content ?? '').trim();
  if (title) parts.push(title);
  if (content) parts.push(content);
  let topics = [];
  try {
    const raw = row?.topics_json ?? row?.topics;
    if (Array.isArray(raw)) topics = raw;
    else if (typeof raw === 'string' && raw.trim()) topics = JSON.parse(raw);
  } catch { topics = []; }
  if (Array.isArray(topics) && topics.length) {
    const t = topics.map((x) => String(typeof x === 'string' ? x : x?.text || '').trim()).filter(Boolean);
    if (t.length) parts.push(t.join(' '));
  }
  return parts.join('\n').slice(0, 8000);
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

export function createVectorIndexer({ db, config, embedder = null, logger = null, now = () => Date.now() } = {}) {
  const getVec = () => memoryConfig(config).vector || {};
  let timer = null;
  let running = false;
  let draining = false;
  let last = { at: 0, ok: null, model: '', embedded: 0, pending: 0, error: null };
  let lastWarnAt = 0;
  let lastWarnMsg = '';

  function collectStale(model, dim) {
    const rows = db.prepare(`
      SELECT m.id, m.title, m.content, m.topics_json, m.updated_at,
             e.text_hash AS old_hash, e.dim AS old_dim
      FROM memories m
      LEFT JOIN embeddings e
        ON e.object_type = 'memory' AND e.object_id = m.id AND e.model = ?
      WHERE m.status NOT IN ('deleted', 'rejected')
      ORDER BY m.updated_at DESC
    `).all(String(model));
    const out = [];
    for (const r of rows) {
      const text = embeddingTextOfMemory(r);
      if (!text) continue;
      const hash = sha256(text);
      if (r.old_hash === hash && Number(r.old_dim) === Number(dim)) continue;
      out.push({ id: r.id, text, hash });
    }
    return out;
  }

  /** 长文 / 聊天记录分块：按 chunk 文本 sha256 判断缺失或过期。 */
  function collectStaleChunks(model, dim) {
    const rows = db.prepare(`
      SELECT c.chunk_id AS id, c.text, c.char_len,
             e.text_hash AS old_hash, e.dim AS old_dim
      FROM chunks c
      LEFT JOIN embeddings e
        ON e.object_type = 'chunk' AND e.object_id = c.chunk_id AND e.model = ?
    `).all(String(model));
    const out = [];
    for (const r of rows) {
      const text = String(r.text ?? '').trim().slice(0, 8000);
      if (!text) continue;
      const hash = sha256(text);
      if (r.old_hash === hash && Number(r.old_dim) === Number(dim)) continue;
      out.push({ id: r.id, text, hash, objectType: 'chunk' });
    }
    return out;
  }

  function embeddingCount(model) {
    try {
      return db.prepare("SELECT COUNT(*) AS c FROM embeddings WHERE object_type IN ('memory','chunk') AND model = ?").get(String(model)).c;
    } catch { return 0; }
  }

  async function tick({ limit } = {}) {
    const v = getVec();
    const model = String(v.model || '');
    const dim = Number(v.dim) || 0;
    if (v.enabled === false) return { ok: true, skipped: true, reason: 'disabled' };
    if (!embedder || typeof embedder.embedTexts !== 'function') return { ok: true, skipped: true, reason: 'no_embedder' };
    if (!model || !(dim > 0)) return { ok: false, error: 'vector_model_or_dim_missing' };
    if (running) return { ok: true, skipped: true, reason: 'busy' };
    running = true;
    try {
      const memStale = collectStale(model, dim).map((x) => ({ ...x, objectType: 'memory' }));
      const chunkStale = collectStaleChunks(model, dim);
      const all = [...memStale, ...chunkStale];
      const max = Math.max(1, Math.min(512, Number(limit) || Number(v.tickLimit) || 64));
      const batchSize = Math.max(1, Math.min(64, Number(v.batchSize) || 16));
      if (!all.length) {
        // 顺手清理已被删除记忆 / 分块留下的孤儿向量
        try {
          db.prepare("DELETE FROM embeddings WHERE object_type = 'memory' AND model = ? AND object_id NOT IN (SELECT id FROM memories)").run(model);
          db.prepare("DELETE FROM embeddings WHERE object_type = 'chunk' AND model = ? AND object_id NOT IN (SELECT chunk_id FROM chunks)").run(model);
        } catch {}
        last = { at: now(), ok: true, model, embedded: 0, pending: 0, error: null };
        return { ok: true, embedded: 0, pending: 0, remaining: 0 };
      }
      const queue = all.slice(0, max);
      let embedded = 0;
      const upsert = db.prepare(`
        INSERT INTO embeddings (object_type, object_id, model, dim, vector, text_hash, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(object_type, object_id, model) DO UPDATE SET
          dim = excluded.dim, vector = excluded.vector, text_hash = excluded.text_hash, updated_at = excluded.updated_at
      `);
      for (let i = 0; i < queue.length; i += batchSize) {
        const chunk = queue.slice(i, i + batchSize);
        const vecs = await embedder.embedTexts(chunk.map((x) => x.text));
        if (!Array.isArray(vecs) || vecs.length !== chunk.length) throw new Error('vector_batch_count_mismatch');
        const at = now();
        transaction(db, () => {
          for (let j = 0; j < chunk.length; j++) {
            const vec = vecs[j];
            if (!vec || vec.length !== dim) throw new Error(`vector_dim_mismatch: ${vec?.length ?? 0} != ${dim}`);
            const f = new Float32Array(dim);
            for (let k = 0; k < dim; k++) f[k] = Number(vec[k]) || 0;
            const blob = Buffer.from(f.buffer, f.byteOffset, f.byteLength);
            upsert.run(chunk[j].objectType || 'memory', chunk[j].id, model, dim, blob, chunk[j].hash, at);
          }
        });
        embedded += chunk.length;
      }
      const remaining = Math.max(0, all.length - embedded);
      last = { at: now(), ok: true, model, embedded, pending: remaining, error: null };
      return { ok: true, embedded, pending: all.length, remaining };
    } catch (e) {
      const msg = String(e?.message || e);
      last = { at: now(), ok: false, model, embedded: 0, pending: 0, error: msg };
      // 同一种错误 5 分钟内只告警一次，避免服务未启动时刷日志
      if (msg !== lastWarnMsg || now() - lastWarnAt > 300000) {
        lastWarnMsg = msg;
        lastWarnAt = now();
        logger?.warn?.(`向量索引失败：${msg}`);
      }
      return { ok: false, error: msg };
    } finally {
      running = false;
    }
  }

  /** 连续处理积压（启动时回填用），直到没有待处理或出错。 */
  function kick() {
    if (draining) return;
    draining = true;
    (async () => {
      try {
        for (let i = 0; i < 80; i++) {
          const r = await tick();
          if (!r || r.ok === false || r.skipped || !r.embedded) break;
          if (!r.remaining) break;
          await new Promise((res) => setTimeout(res, 30));
        }
      } catch {}
      finally { draining = false; }
    })();
  }

  function start({ intervalMs = 20000 } = {}) {
    const ms = Math.max(2000, Number(intervalMs) || 20000);
    if (timer) return { ok: true, already: true, intervalMs: ms };
    timer = setInterval(() => { void kick(); }, ms);
    try { timer.unref?.(); } catch {}
    void kick();
    return { ok: true, intervalMs: ms };
  }

  function stop() {
    if (timer) { try { clearInterval(timer); } catch {} timer = null; }
  }

  function getStatus() {
      const v = getVec();
      const model = String(v.model || '');
      let pending = null;
      let memoryEmbeddings = 0;
      let chunkEmbeddings = 0;
      try { pending = collectStale(model, Number(v.dim) || 0).length + collectStaleChunks(model, Number(v.dim) || 0).length; } catch {}
      try {
        memoryEmbeddings = db.prepare("SELECT COUNT(*) AS c FROM embeddings WHERE object_type = 'memory' AND model = ?").get(model).c;
        chunkEmbeddings = db.prepare("SELECT COUNT(*) AS c FROM embeddings WHERE object_type = 'chunk' AND model = ?").get(model).c;
      } catch {}
      return {
      enabled: v.enabled !== false,
      provider: v.provider || 'local',
      model,
      dim: Number(v.dim) || 0,
      timerActive: !!timer,
      running,
      pending,
        embeddings: memoryEmbeddings + chunkEmbeddings,
        memoryEmbeddings,
        chunkEmbeddings,
      last: { ...last },
    };
  }

  return { tick, kick, start, stop, getStatus, collectStale, collectStaleChunks, embeddingCount };
}
