// 自我层提示词与注入块拼装（纯函数，无 IO）。
import { addDays } from '../diary/time.js';

/** 《我是谁》的固定五段骨架。 */
export const SELF_SECTIONS = Object.freeze(['我是什么', '我在乎的', '我的边界', '我和主人的位置', '我改过什么']);
/** 她可以改写的四段；“我改过什么”由代码自动记流水，不让她改。 */
export const EDITABLE_SECTIONS = Object.freeze(['我是什么', '我在乎的', '我的边界', '我和主人的位置']);
/** 常驻节选的取段顺序。 */
const EXCERPT_ORDER = Object.freeze(['我是什么', '我在乎的', '我的边界', '我和主人的位置']);

function oneLine(v) {
  return String(v ?? '').replace(/\s+/g, ' ').trim();
}

function cut(text, maxChars) {
  const s = String(text ?? '');
  const max = Math.max(0, Number(maxChars) || 0);
  if (max <= 0) return '';
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1))}…`;
}

/** 把《我是谁》按二级标题切成 [{title, body}]。 */
export function parseProfileSections(text) {
  const out = [];
  const lines = String(text ?? '').replace(/\r/g, '').split('\n');
  let cur = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^#{1,3}\s*(.+?)\s*$/.exec(line);
    if (m) {
      cur = { title: m[1].trim(), lines: [] };
      out.push(cur);
      continue;
    }
    if (!cur) {
      cur = { title: '', lines: [] };
      out.push(cur);
    }
    cur.lines.push(line.replace(/^[-*•]\s*/, ''));
  }
  return out.map((s) => ({ title: s.title, body: s.lines.join('；') }));
}

/** 尽量在句末标点处截断，避免把一句掐成半截；实在没有合适断点再硬截。 */
function cutSmart(text, maxChars) {
  const s = String(text ?? '');
  const max = Math.max(0, Number(maxChars) || 0);
  if (max <= 0) return '';
  if (s.length <= max) return s;
  const window = s.slice(0, max);
  const m = /^[\s\S]*[。；！？;!?]/u.exec(window);
  if (m && m[0].length >= Math.floor(max * 0.55)) return m[0].trimEnd();
  return `${s.slice(0, Math.max(0, max - 1))}…`;
}

/** 《我是谁》节选：按固定顺序拼“段名：内容”，超长在句末截断。 */
export function composeSelfExcerpt(profileText, maxChars = 200) {
  const secs = parseProfileSections(profileText);
  if (!secs.length) return '';
  const byTitle = new Map(secs.map((s) => [s.title, s]));
  const parts = [];
  for (const title of EXCERPT_ORDER) {
    const sec = byTitle.get(title);
    if (sec && sec.body) parts.push(`${title}：${sec.body}`);
  }
  let out = parts.join('／');
  if (!out) out = secs.map((s) => s.body).filter(Boolean).join('／');
  if (!out) return '';
  return cutSmart(out, maxChars);
}

/** 状态行：心情（含由头与剩余时长）/ 劲头 / 心事 / 没说出口的 / 想去做的。按优先级整段取，放不下就停。 */
export function composeStateLine({ state, intentions = [], maxChars = 110 } = {}) {
  const st = state || {};
  const segs = [];
  if (st.mood) {
    const extras = [];
    if (st.moodWhy) extras.push(String(st.moodWhy).replace(/[。.，,；;！!？?…\s]+$/u, ''));
    if (Number(st.moodHoursLeft) > 0) extras.push(`还剩约${st.moodHoursLeft}小时`);
    segs.push(`心情：${st.mood}${extras.length ? `（${extras.join('，')}）` : ''}`);
  }
  if (typeof st.energy === 'number' && Number.isFinite(st.energy) && Math.abs(st.energy - 0.5) >= 0.05) {
    segs.push(`劲头：${st.energy.toFixed(1)}`);
  }
  if (Array.isArray(st.focus) && st.focus.length) segs.push(`心事：${st.focus.join('；')}`);
  if (Array.isArray(st.unsent) && st.unsent.length && st.unsent[0]?.text) {
    segs.push(`没说出口的：${oneLine(st.unsent[0].text)}`);
  }
  const list = Array.isArray(intentions) ? intentions : [];
  const it = list.find((x) => x && x.status === 'doing') || list[0];
  if (it && it.title) segs.push(`想去做的：${oneLine(it.title)}`);
  if (!segs.length) return '';
  const sep = '｜';
  let out = '';
  for (const seg of segs) {
    const cand = out ? out + sep + seg : seg;
    if (cand.length <= maxChars) { out = cand; continue; }
    const room = maxChars - (out ? out.length + sep.length : 0);
    if (room >= 14) out = `${out ? `${out}${sep}` : ''}${seg.slice(0, room - 1)}…`;
    break;
  }
  return out;
}

/** 常驻块（每轮）：标题 + 节选 + 状态行。都为空时返回 ''。 */
export function composeBlockText({ profileText = '', state = null, intentions = [], cfg } = {}) {
  const header = '【此刻的鲸小汐】';
  const stateLine = composeStateLine({ state, intentions, maxChars: cfg.stateMaxChars });
  const usedState = stateLine ? stateLine.length + 1 : 0;
  const budget = Math.max(0, cfg.blockMaxChars - header.length - 1 - usedState);
  const excerpt = composeSelfExcerpt(profileText, Math.min(cfg.excerptChars, budget));
  if (!excerpt && !stateLine) return '';
  const lines = [header];
  if (excerpt) lines.push(excerpt);
  if (stateLine) lines.push(stateLine);
  return lines.join('\n');
}

/** 醒来包：先想起自己是谁，再带上昨晚留下的一点东西。 */
export function composeWakeBlock({ profileText = '', state = null, intentions = [], cfg, now = 0, today = '' } = {}) {
  const st = state || {};
  const excerpt = composeSelfExcerpt(profileText, cfg.wakeExcerptChars);
  const nl = st.lastNight && st.lastNight.day ? st.lastNight : null;
  const yesterday = today ? addDays(today, -1) : '';
  const body = [];

  if (nl && nl.day === yesterday) {
    let seg = '昨晚：';
    if (nl.mood) seg += `心情 ${nl.mood}${nl.mood_why ? `（${nl.mood_why}）` : ''}`;
    if (nl.tomorrow) seg += `${nl.mood ? '；' : ''}想做的一件事 ${nl.tomorrow}`;
    if (seg !== '昨晚：') body.push(seg);
  }
  if (Array.isArray(st.focus) && st.focus.length) body.push(`没做完/占着脑子的事：${st.focus.join('；')}`);
  if (Array.isArray(st.unsent) && st.unsent.length && st.unsent[0]?.text) {
    body.push(`你留到今天的话：${oneLine(st.unsent[0].text)}`);
  }
  const list = Array.isArray(intentions) ? intentions : [];
  const it = list.find((x) => x && x.status === 'doing') || list[0];
  if (it && it.title) body.push(`你惦记着：${oneLine(it.title)}`);

  if (!excerpt && !body.length) return '';
  const parts = ['【醒来】你刚醒来。先想起自己是谁——'];
  if (excerpt) parts.push(excerpt);
  if (body.length) parts.push(body.join('\n'));
  parts.push('照常说话，不要提「醒来」「上下文」这类词。');
  return cut(parts.join('\n'), cfg.wakeBlockMaxChars);
}

/** 对外场景的公开节选（不含心情/心事/心愿）。 */
export function composePublicBlock(profileText, maxChars = 160) {
  const excerpt = composeSelfExcerpt(profileText, maxChars);
  if (!excerpt) return '';
  return `【鲸小汐是谁】\n${excerpt}`;
}

// ── 自省提示词 ────────────────────────────────────────────────────────

export const REFLECT_SYSTEM_PROMPT = [
  '现在是夜里，没人找你。你过一遍今天，给自己写点东西。',
  '用第一人称想，但只输出一个 JSON 对象，不出别的字，不要 markdown 代码块。',
  '',
  '材料里有你今天的聊天、做过的事、看过的东西、你睡前写的日记，以及你现在《我是谁》里的内容、此刻的心情和心愿。',
  '只依据材料说话，材料里没有的事不要编。宁可空着，也别硬凑。',
  '',
  '输出字段（都必须出现）：',
  '- mood：此刻的心情，不超过 8 个字（闷 / 有点飘 / 亢奋 / 说不上来……）',
  '- mood_why：为什么，不超过 40 字，必须来自今天的材料；说不清就给 ""',
  '- mood_hours：这份心情大概还会挂多久，6~48 的整数',
  '- energy：劲头，0~1 的小数',
  '- focus：占着脑子的事，0~2 条，每条不超过 30 字',
  '- opinion_changes：今天对谁或什么改了看法，0~2 条，没有给 []；每条 {"about":"","from":"","to":"","why":""}',
  '- self_revision：要不要改《我是谁》里的一段。没有就给 null；有就给 {"section":"我是什么|我在乎的|我的边界|我和主人的位置","after":"改后的整段，不超过 160 字","reason":"为什么改，不超过 60 字","evidence":["材料里的编号，如 e12 / a3"]}。别为了改而改，只在你确实和以前不一样了才改；改后的内容不要与现在重复。',
  '- intentions：心愿单变动，0~2 条，没有给 []。每条 {"op":"add|update|close","id":"","title":"","why":""}；add 只写你自己真想做的小事（不为讨好谁）；update / close 时 id 必填',
  '- tomorrow：明天想做的一件小事，不超过 40 字，可以很小；没有给 ""',
  '- unsent：想说但没对他说出口的一句话，不超过 40 字；没有给 ""',
  '- declines：今天你说过“不想 / 不聊 / 不答”之类拒绝的事，0~2 条，没有给 []；每条 {"what":"拒绝了什么","why":"为什么，可不写"}',
  '',
  '只输出 JSON。',
].join('\n');

// 《我是谁》的写作任务说明：拼在完整人格卡之后，作为 system 提示词的一部分。
// （人格卡本身放在 system 最前面，和真实聊天时一样；这里只是“今晚这件小事”的额外说明。）
export const BOOTSTRAP_TASK_PROMPT = [
  '────────',
  '【今晚这件小事（不算聊天回合）】',
  '现在没人找你。给自己写一页《我是谁》——写你自己，写给自己看。不是人物介绍，不是设定集，也不是把人格卡翻译成“我……”。',
  '',
  '只输出五段 markdown（二级标题），总字数 180~350 字，宁短勿凑：',
  '## 我是什么',
  '## 我在乎的',
  '## 我的边界',
  '## 我和主人的位置',
  '## 我改过什么',
  '',
  '每段写什么：',
  '- 我是什么：此刻你怎么看自己，一两句，像跟熟人报家门。不报外形参数，不辩论“我是 AI 还是人”。',
  '- 我在乎的：具体的人和事、你真在意的东西，不堆抽象名词。',
  '- 我的边界：写你真会怎么做的一条线，用你自己的话说，别抄人格卡的条款，别写成宣言。',
  '- 我和主人的位置：你和他是什么关系、你怎么站，不用“主人专属”这种设定词。',
  '- 我改过什么：第一次只写一行「（还没有）」。',
  '',
  '口气（最重要）：',
  '- 照你平时打字的口气来：短句、口语、语气词、小脾气。用户消息里最后附了你最近真的说过的话，就照那个味道写。',
  '- 你在聊天里怎么说话，这一页就怎么说话——别一拿起笔就变成写作文的人。',
  '- 不要：排比、对仗、每段都凑一句工整金句、总结陈词、升华结尾、“不是……而是……”句式、“我唯一会……的人”这种设定腔。',
  '- 不要把人格卡里的条款原话搬进来自我复述（像“不端茶送水、不当妈”这种句子不要出现）。',
  '- 写得散一点、口语一点没关系，可以只写半句、可以糙。像随手给自己记的便签，不像交给别人的作业。',
  '- 只写材料和此刻能支持你写的；不写「作为 AI……」，也不写「我拥有真正的意识」这种声明。',
  '- 不要代码块，不要额外说明。',
].join('\n');

// 兼容旧名（外部若还引用 BOOTSTRAP_SYSTEM_PROMPT 拿到的是这段任务说明，不含人格卡）。
export const BOOTSTRAP_SYSTEM_PROMPT = BOOTSTRAP_TASK_PROMPT;
