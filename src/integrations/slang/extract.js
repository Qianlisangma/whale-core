// 黑话显式定义提取与文本清洗（纯函数，无 I/O、无网络）。
//
// 只做轻量正则提取，不调用模型、不推断未审核词条的含义；提取结果一律作为候选交给 learn()。
import { SLANG_DEFAULTS } from './defaults.js';

const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\ufeff]/g;
const STOP_TERMS = new Set([
  '什么', '啥', '意思', '梗', '黑话', '说人话', '这个', '那个', '请问', '群友', '大家', '有人',
  '有没有', '是不是', '为什么', '怎么', '如何', '不知道', '一个', '没有', '可以', '不是', '了', '的', '吗', '呢', '吧',
]);

export function cpLen(value) {
  return Array.from(String(value ?? '')).length;
}

export function clipCodepoints(value, max = 200) {
  const limit = Math.max(1, Math.trunc(Number(max) || 200));
  const chars = Array.from(String(value ?? ''));
  return chars.length <= limit ? chars.join('') : `${chars.slice(0, Math.max(0, limit - 1)).join('')}…`;
}

/** 单行化不可信文本（去控制符/零宽字符，压缩空白），并按码点截断。 */
export function sanitizeSlangText(value, max = 200) {
  const cleaned = String(value ?? '')
    .replace(/\s+/g, ' ')
    .replace(CONTROL_RE, '')
    .trim();
  return clipCodepoints(cleaned, max);
}

export function slangTermKey(term) {
  return String(term ?? '').normalize('NFKC').trim().toLowerCase();
}

/** 清洗提取出的词条：去引用符号、首尾引号/括号、首尾空白。 */
export function cleanTerm(value, max = 32) {
  let s = sanitizeSlangText(value, Math.max(8, Number(max) || 32) + 20);
  s = s.replace(/^[#＃@＠]+/, '');
  s = s.replace(/^[「『“"'《【\[（(]+/, '').replace(/[」』”"'》】\]）)]+$/, '');
  s = s.replace(/^(?:另外|还有|然后|所以|但是|而且|不过|对了|以及|或者|顺便|话说|群友们?|家人们?|兄弟们?|姐妹们?|各位|请问|问一下|那个|这个)\s*[，,]?\s*/u, '');
  s = s.replace(/\s+/g, ' ').trim();
  return clipCodepoints(s, Math.max(8, Number(max) || 32));
}

/** 清洗提取出的释义：去首尾标点/引号，压缩空白。 */
export function cleanMeaning(value, max = 200) {
  const limit = Math.max(8, Number(max) || 200);
  let s = String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  s = s.replace(/^[：:，,、\s]+/, '');
  s = s.replace(/^[「『“"'《【\[]+/, '').replace(/[」』”"'》】\]]+$/, '');
  s = s.replace(/[。.!！~～，,；;：:?？\s]+$/g, '');
  return clipCodepoints(s.trim(), limit);
}

function looksLikeBadTerm(term) {
  if (!term || STOP_TERMS.has(term)) return true;
  if (/[=＝→]/.test(term)) return true;
  if (/(?:什么|啥)(?:意思|梗)|意思/.test(term)) return true;
  if (/[吗呢吧]$/.test(term) && cpLen(term) <= 4) return true;
  if (/^(?:请问|问一下|有没有人|有人知道)/.test(term)) return true;
  return false;
}

/** 把配置里的正则数组编译成 [{ name, re }]；无效正则记日志后跳过。 */
export function compilePatterns(patterns, log = null) {
  const out = [];
  if (!Array.isArray(patterns)) return out;
  patterns.forEach((item, index) => {
    let name = `pattern_${index + 1}`;
    let pattern = '';
    let flags = 'u';
    if (typeof item === 'string') {
      pattern = item;
    } else if (item && typeof item === 'object') {
      name = String(item.name || name);
      pattern = item.pattern ?? item.regex ?? '';
      flags = String(item.flags || 'u');
    }
    if (typeof pattern !== 'string' || !pattern) return;
    let finalFlags = flags;
    if (!finalFlags.includes('g')) finalFlags += 'g';
    if (!finalFlags.includes('u') && !finalFlags.includes('v')) finalFlags += 'u';
    try {
      out.push({ name, re: new RegExp(pattern, finalFlags) });
    } catch (error) {
      try { log?.('warn', `黑话提取正则无效（${name}）：${error?.message || error}`); } catch { /* ignore */ }
    }
  });
  return out;
}

function normalizeCustomDef(item, { minTermLen, maxTermLen, maxMeaningLen }) {
  if (!item || typeof item !== 'object') return null;
  const term = cleanTerm(item.term ?? item.content ?? '', maxTermLen + 8);
  const meaning = cleanMeaning(item.meaning ?? '', maxMeaningLen + 8);
  const len = cpLen(term);
  if (!term || len < minTermLen || len > maxTermLen) return null;
  if (looksLikeBadTerm(term)) return null;
  if (!meaning || cpLen(meaning) > maxMeaningLen) return null;
  return {
    ...item,
    term,
    meaning,
    examples: item.examples,
    aliases: item.aliases,
    confidence: item.confidence,
    attribution: item.attribution,
  };
}

function mergeDefs(list, incoming) {
  const out = list.slice();
  const index = new Map(out.map((d, i) => [slangTermKey(d.term), i]));
  for (const def of incoming) {
    if (!def) continue;
    const key = slangTermKey(def.term);
    if (!key) continue;
    if (index.has(key)) {
      const i = index.get(key);
      const prev = out[i];
      out[i] = {
        ...prev,
        ...def,
        term: prev.term,
        meaning: cpLen(def.meaning) > cpLen(prev.meaning) ? def.meaning : prev.meaning,
      };
    } else {
      index.set(key, out.length);
      out.push(def);
    }
  }
  return out;
}

/**
 * 从一条消息里提取显式定义。
 * @param {string} text 消息文本
 * @param {Array} patterns 编译后的 [{name,re}] 或配置里的原始正则数组
 * @param {{minTermLen?:number,maxTermLen?:number,maxMeaningLen?:number,maxResults?:number,log?:Function}} opts
 * @returns {{term:string,meaning:string,pattern?:string}[]}
 */
export function extractDefinitions(text, patterns, opts = {}) {
  const minTermLen = Math.max(1, Number(opts.minTermLen) || SLANG_DEFAULTS.minTermLen);
  const maxTermLen = Math.max(minTermLen, Number(opts.maxTermLen) || SLANG_DEFAULTS.maxTermLen);
  const maxMeaningLen = Math.max(1, Number(opts.maxMeaningLen) || SLANG_DEFAULTS.maxMeaningLen);
  const maxResults = Math.max(1, Math.min(100, Number(opts.maxResults) || 20));
  const compiled = Array.isArray(patterns) && patterns.every((p) => p && p.re instanceof RegExp)
    ? patterns
    : compilePatterns(patterns === undefined ? SLANG_DEFAULTS.explicitPatterns : patterns, opts.log);
  let source = String(text ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .slice(0, 2000);
  if (!source.trim()) return [];
  const defs = [];
  for (const { name, re } of compiled) {
    if (defs.length >= maxResults) break;
    try { re.lastIndex = 0; } catch { /* ignore */ }
    let match;
    let steps = 0;
    while ((match = re.exec(source)) && steps < 30 && defs.length < maxResults) {
      steps += 1;
      if (!match[0]) { try { re.lastIndex += 1; } catch { break; } continue; }
      // 「abc=def 是什么意思？」更像提问而不是定义：等号形式里带问号的匹配不当候选
      if (name === 'equals' && /[?？]\s*$/.test(match[0])) continue;
      const term = cleanTerm(match[1], maxTermLen + 8);
      const meaning = cleanMeaning(match[2], maxMeaningLen + 8);
      const len = cpLen(term);
      if (!term || len < minTermLen || len > maxTermLen) continue;
      if (looksLikeBadTerm(term)) continue;
      if (!meaning || cpLen(meaning) > maxMeaningLen) continue;
      const existingIdx = defs.findIndex((d) => slangTermKey(d.term) === slangTermKey(term));
      if (existingIdx >= 0) {
        const prev = defs[existingIdx];
        if (cpLen(meaning) > cpLen(prev.meaning)) defs[existingIdx] = { ...prev, meaning, pattern: name };
      } else {
        defs.push({ term, meaning, pattern: name });
      }
    }
  }
  return defs.slice(0, maxResults);
}

/** 合并自定义提取器（options.extract）返回的定义；清洗 + 去重。 */
export function normalizeCustomDefinitions(list, opts = {}) {
  const minTermLen = Math.max(1, Number(opts.minTermLen) || SLANG_DEFAULTS.minTermLen);
  const maxTermLen = Math.max(minTermLen, Number(opts.maxTermLen) || SLANG_DEFAULTS.maxTermLen);
  const maxMeaningLen = Math.max(1, Number(opts.maxMeaningLen) || SLANG_DEFAULTS.maxMeaningLen);
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    const def = normalizeCustomDef(item, { minTermLen, maxTermLen, maxMeaningLen });
    if (def) out.push(def);
  }
  return out;
}

export function mergeDefinitionLists(a, b) {
  return mergeDefs(Array.isArray(a) ? a : [], Array.isArray(b) ? b : []);
}
