// 文本安全工具：把递归结构里的孤立 UTF-16 代理项修成合法字符串。
// 还原自 dsh-client.js 的唯一用法 `deepWellFormed(payload)`（供应商副本原文未在日志中完整读出）。
// 说明：Node 24 原生支持 String.prototype.toWellFormed；同时保留手动兜底以兼容旧运行时。

function wellFormedString(s) {
  if (typeof s.toWellFormed === 'function') return s.toWellFormed();
  // 孤立高代理（后面不跟低代理）与孤立低代理（前面不是高代理）替换为 U+FFFD
  return s
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, '\uFFFD')
    .replace(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
}

export function deepWellFormed(value, seen = new WeakMap()) {
  if (typeof value === 'string') return wellFormedString(value);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    seen.set(value, out);
    for (let i = 0; i < value.length; i += 1) out[i] = deepWellFormed(value[i], seen);
    return out;
  }
  if (value instanceof Date || value instanceof RegExp || value instanceof Map || value instanceof Set) return value;
  const out = {};
  seen.set(value, out);
  for (const [k, v] of Object.entries(value)) {
    out[wellFormedString(k)] = deepWellFormed(v, seen);
  }
  return out;
}

export function truncateText(text, max) {
  const s = String(text ?? '');
  if (!Number.isFinite(max) || max <= 0) return '';
  if (s.length <= max) return s;
  return s.slice(0, Math.max(0, max - 1)) + '…';
}

export default { deepWellFormed, truncateText };
