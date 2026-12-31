// B站分享文案 / 卡片 ARK / 动态文本 / 定时分享提示词（纯函数，可单测）。
//
//   · `src/share-mode.js`（CARD_MODES / normalizeCardMode / buildBiliShareText）
//   · `src/bili-card.js`（httpsifyImage / buildBiliCardArk）
//   · `src/bili-dynamics.js`（formatDynamicMessage）
//   · `src/bili-share-scheduler.js`（buildSharePrompt）
// 历史结论保留：SnowLuma 发送端发不了 structmsg 卡片、B站小程序卡已下架 → 默认用纯文本「【B站】标题 + 链接」。

export const CARD_MODES = Object.freeze(['off', 'text', 'miniapp']);

/** 把分享配置收敛成模式：off | text | miniapp（card:false → off；cardMode:'link' → text）。 */
export function normalizeCardMode(share) {
  const raw = String(share?.cardMode ?? '').trim().toLowerCase();
  if (raw === 'text' || raw === 'link') return 'text';
  if (raw === 'off' || raw === 'miniapp') return raw;
  return share?.card === false ? 'off' : 'text';
}

function clampText(text, max) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** B站图床经常给 http://，QQ 客户端对混合内容不友好，统一升级成 https。 */
export function httpsifyImage(url) {
  const text = String(url ?? '').trim();
  if (!text) return '';
  return text.replace(/^http:\/\//i, 'https://');
}

/** 分享文本：第一行标题，第二行链接（QQ 会把链接识别成可点）。 */
export function buildBiliShareText({ title, jumpUrl } = {}) {
  const cleanTitle = clampText(title, 120) || 'B站视频';
  const url = String(jumpUrl ?? '').trim();
  return `【B站】${cleanTitle}${url ? `\n${url}` : ''}`;
}

/**
 * 拼 `com.tencent.structmsg` 新闻卡 ARK（保留给诊断/以后 QQ 支持时使用；生产默认走纯文本）。
 * @param {{bvid?:string,title?:string,desc?:string,pic?:string,jumpUrl?:string,uin?:number,ctime?:number}} input
 */
export function buildBiliCardArk(input = {}) {
  const bvid = String(input.bvid ?? '').trim();
  const title = clampText(input.title, 120) || (bvid ? `B站视频 ${bvid}` : 'B站视频');
  const desc = clampText(input.desc, 120) || title;
  const pic = httpsifyImage(input.pic);
  const jumpUrl = String(input.jumpUrl ?? '').trim() || `https://www.bilibili.com/video/${bvid}`;
  const uin = Number(input.uin) || 0;
  const ctime = Math.floor((Number(input.ctime) || Date.now()) / 1000);
  const news = {
    action: '',
    android_pkg_name: 'tv.danmaku.bili',
    app_type: 1,
    appid: 100951776,
    ctime,
    desc,
    jumpUrl,
    preview: pic,
    source_icon: 'https://www.bilibili.com/favicon.ico',
    tag: '哔哩哔哩',
    title,
    uin,
  };
  return {
    app: 'com.tencent.structmsg',
    config: { autosize: true, ctime, forward: true, type: 'normal' },
    desc: '新闻',
    extra: {
      app_type: 1, appid: 1, uin, title, desc, preview: pic, jumpUrl,
      tag: '哔哩哔哩', source: '哔哩哔哩',
    },
    meta: { news },
    prompt: `[分享] ${title}`,
    ver: '0.0.0.1',
    view: 'news',
  };
}

export function formatDynamicMessage(item, { selfName = '' } = {}) {
  const text = String(item?.text ?? '').trim();
  const title = String(item?.title ?? '').trim();
  const url = String(item?.url ?? '').trim();
  const lines = [`【B站动态】${String(selfName || '').trim() || 'B站账号'}刚在B站发了一条动态～`];
  if (text) lines.push(clampText(text, 420));
  else if (title) lines.push(clampText(title, 160));
  else if ((item?.images ?? []).length) lines.push(`（图片动态，${item.images.length} 张图）`);
  else lines.push('（这条动态没有文字）');
  if (url && !lines.some((line) => line.includes(url))) lines.push(url);
  return lines.join('\n');
}

/**
 * @param {{title?:string,url?:string,reason?:string,text?:string,quote?:string}} card
 * @param {string} timeLabel HH:MM
 * @param {{mode?:string, cardSent?:boolean}} [opts]
 */
export function buildSharePrompt(card, timeLabel, { mode = 'chat', cardSent = false } = {}) {
  const title = String(card?.title ?? '').trim() || '一条B站视频';
  const url = String(card?.url ?? '').trim();
  const cleanBody = (s) => String(s ?? '')
    .replace(/记了\s*\d+\s*分[^。]*。/g, '')
    .replace(/今天目前最高[。]?/g, '')
    .replace(/今天评论\s*\d+\s*\/\s*\d+/g, '')
    .replace(/[（(]?rpid\s*\d+[^）)]*[）)]?/gi, '')
    .replace(/@[^\s@，。,.!?！？]{1,20}/g, (mention) => mention.slice(1))
    .replace(/看了条新的[：:]\s*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const body = cleanBody(card?.reason || card?.text || '');
  const quote = cleanBody(card?.quote || '');
  const lines = [];
  lines.push(`【B站分享·定时任务】现在是 ${timeLabel}，请主动分享一件你最近在B站碰到的有趣的事。`);
  if (cardSent) {
    lines.push('分享内容（标题 + 链接）已经由系统发出去了：这一轮你只需要补 2~3 句短评，不要再发链接、BV 号或复述完整标题。');
  }
  lines.push('这一轮只做分享：不要回应其他消息，也不要提“定时/任务/素材/记忆库”。');
  lines.push('');
  lines.push('素材（你真实看过/发过；细节以素材为准，不要编）：');
  lines.push(`- 标题/内容：${title}`);
  if (url) lines.push(`- 链接：${url}`);
  if (body && body !== title) lines.push(`- 你当时的判断/记录：${body.slice(0, 300)}`);
  if (quote) lines.push(`- 你当时的公开评论：「${quote.slice(0, 160)}」`);
  lines.push('');
  lines.push('要求：');
  lines.push('1. 用你自己的口吻（按角色卡），像随口分享，不要像新闻播报，也不要照抄素材原文。');
  if (cardSent) {
    lines.push('2. 只写 2~3 句短评，合计 50~100 字；不要重复卡片上的标题，也不要再发链接/BV 号。');
  } else {
    lines.push('2. 先用一句话说清是什么（带 BV 号或链接），再写 2~3 句短评；短评合计 50~100 字。');
  }
  lines.push('3. 不用 Markdown，不 @ 人。');
  lines.push('4. 不聊政治、时政、娱乐圈/明星八卦，只分享好玩的内容。');
  if (String(mode) === 'reserved2') {
    lines.push('5. 文本不会自动发送：请调用发送工具把这段内容发到当前会话，messages 用字符串（一条即可），不要只输出文本。');
  } else {
    lines.push('5. 只输出要发出去的内容，不要输出 [SILENT]，不要解释，不要加引号。');
  }
  return lines.join('\n');
}

/** 组装一条视频分享动态的正文（纯文本 + 链接；转发卡片时不需要链接，但保留也无害）。 */
export function buildShareDynamicText({ title = '', bvid = '', comment = '', withLink = true } = {}) {
  const bv = String(bvid ?? '').trim();
  const url = bv ? `https://www.bilibili.com/video/${bv}/` : '';
  const parts = [];
  const note = String(comment ?? '').trim();
  if (note) parts.push(note);
  if (withLink) parts.push(shareHead(title, url));
  return parts.filter(Boolean).join('\n').trim();
}

function shareHead(title, url) {
  const t = String(title ?? '').trim();
  if (t && url) return `${t}\n${url}`;
  return t || url || 'B站视频';
}

export { clampText };
