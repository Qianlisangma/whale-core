// 长文分块：默认每块 600 字、相邻重叠 80 字；优先在段落/空行/句末切，避免切断句子。
export function splitIntoChunks(text, { size = 600, overlap = 80 } = {}) {
  const s = String(text ?? '');
  if (!s) return [];
  const chunkSize = Math.max(50, Math.floor(Number(size) || 600));
  const maxOverlap = Math.max(0, Math.min(Math.floor(Number(overlap) || 0), chunkSize - 1));
  const units = Array.from(s); // 按 Unicode 码点计数，避免切坏代理对
  const chunks = [];
  let start = 0;
  while (start < units.length) {
    let end = Math.min(units.length, start + chunkSize);
    if (end < units.length) {
      const tailStart = Math.max(start, end - Math.floor(chunkSize * 0.35));
      const window = units.slice(start, end).join('');
      let cut = -1;
      for (const sep of ['\n\n', '\n', '。', '！', '？', '；', '. ', '! ', '? ', '; ']) {
        const idx = window.lastIndexOf(sep);
        if (idx >= 0) {
          const absEnd = start + Array.from(window.slice(0, idx + sep.length)).length;
          if (absEnd > tailStart) { cut = absEnd; break; }
        }
      }
      if (cut > start) end = cut;
    }
    const piece = units.slice(start, end).join('').trim();
    if (piece) chunks.push({ idx: chunks.length, text: piece, charLen: piece.length, start, end });
    if (end >= units.length) break;
    const next = Math.max(start + 1, end - maxOverlap);
    start = next;
  }
  return chunks;
}

/** 摘要：取前 maxChars 个字符（防超长、保留省略号）。 */
export function summarizeText(text, maxChars = 120) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(0, maxChars - 1))}…`;
}
