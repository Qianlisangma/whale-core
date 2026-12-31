// B站工具层：biliTools（也提供 executeBiliTool(name, args) 等价的统一分发器）。
//
// 每个工具都返回 `{ ok:true, ... }` 或 `{ ok:false, code, error, ... }`，不抛异常。
// 约定：
//   · `config.enabled=false`：除 `bili_credentials_status` 外全部返回 BILI_DISABLED，绝不联网。
//   · `config.dryRun=true`：做参数/开关/额度检查后返回 `{ ok:true, dryRun:true, planned:{...} }`，
//     不调用 fetch、不写记忆、不记额度。
//   · 真正发出写请求：成功 → 写 self_action(outcome='ok') + 回执 L0 事件（私信除外）+ 记额度；
//     明确失败 → self_action(outcome='failed')；超时/断网/5xx 等不明状态 → outcome='unknown'。
//   · 凭据值绝不出现在返回值/错误/日志里。
//
import fs from 'node:fs';
import path from 'node:path';
import { normalizeBiliConfig, loadBiliConfig, isPlainObject } from './config.js';
import { loadCredentials, credentialStatus } from './credentials.js';
import { createBiliClient, BV_RE, BILI_CODE_HINTS } from './api.js';
import { createBiliStore, quotaBlock, recordQuota, quotaSnapshot } from './state.js';
import { dateKey, localClock } from './time.js';
import { buildBiliShareText, buildShareDynamicText } from './share.js';
import { createBiliPreferenceService } from './preferences.js';
import { scoreVideo, validateRatings } from './scoring.js';
import { buildCommentReport, buildDynamicReport } from './engine/lib/report-style.mjs';
import {
  createBiliMemoryPort, buildWatchEvent, buildSummaryManual, buildSelfAction, buildReceiptEvent,
  sceneKeyForVideo, sceneKeyForDynamic, sceneKeyForDm, biliActionType,
} from './memory-port.js';

export const BILI_TOOL_NAMES = Object.freeze([
  'bili_search', 'bili_video_info', 'bili_comments', 'bili_watch',
  'bili_comment', 'bili_reply_comment', 'bili_delete_comment',
  'bili_like', 'bili_coin', 'bili_favorite',
  'bili_dynamic_post', 'bili_share_video', 'bili_dm_send',
  'bili_me', 'bili_credentials_status', 'bili_billing', 'bili_cli', 'bili_view_image',
]);

/** 工具描述（给未来的工具 hub / MCP schema 生成用；纯数据，无行为）。 */
export const BILI_TOOL_SPECS = Object.freeze([
  { name: 'bili_search', description: '按关键词搜 B 站视频（WBI 签名）。', args: ['keyword', 'page'] },
  { name: 'bili_video_info', description: '取单条视频的公开信息（标题/UP/简介/统计）。', args: ['bvid'] },
  { name: 'bili_comments', description: '读一条视频/动态的评论区（登录态下更完整）。', args: ['bvid', 'oid', 'aid', 'pn', 'ps', 'sort', 'type'] },
  { name: 'bili_watch', description: '记录一次观看并由评分系统算分。新评分：ratings={quality,interest,emotion,novelty} 各 0~10（可小数），系统算 0~20 总分并按阈值自动评论/推荐主人/发动态；可附 commentText/recommendText/dynamicText。旧 score(0~20) 仅兼容手动记录，不触发奖励。', args: ['bvid', 'ratings', 'reason', 'quote', 'title', 'favorite', 'commentText', 'recommendText', 'dynamicText'] },
  { name: 'bili_comment', description: '发一条视频/动态评论（受开关与每日上限约束）。', args: ['bvid', 'oid', 'aid', 'message', 'type', 'root', 'parent'] },
  { name: 'bili_reply_comment', description: '楼中楼回复一条评论（需要 root，可带 parent）。', args: ['bvid', 'oid', 'aid', 'root', 'parent', 'message', 'type'] },
  { name: 'bili_delete_comment', description: '删除自己发的一条评论。', args: ['bvid', 'oid', 'aid', 'rpid', 'type'] },
  { name: 'bili_like', description: '给视频点赞（传 bvid）或给评论点赞（传 rpid + oid/bvid）。', args: ['bvid', 'oid', 'rpid', 'type', 'like'] },
  { name: 'bili_coin', description: '给视频投币（默认关闭，需 actions.coin.enabled）。', args: ['bvid', 'count', 'selectLike'] },
  { name: 'bili_favorite', description: '收藏/取消收藏视频（收藏需理由并受每日上限/重复天数限制）。', args: ['bvid', 'reason', 'mediaId', 'add'] },
  { name: 'bili_dynamic_post', description: '发一条文字动态（可带视频链接）。', args: ['text', 'bvid'] },
  { name: 'bili_share_video', description: '分享视频：发动态（默认）或私信给主人；via=text 只返回分享文案。', args: ['bvid', 'comment', 'score', 'via', 'toMid'] },
  { name: 'bili_dm_send', description: '发私信（默认只发主人且必须互关；陌生人回复通道默认关闭）。', args: ['toMid', 'message'] },
  { name: 'bili_me', description: '查看当前登录的 B 站账号（nav）。', args: [] },
  { name: 'bili_credentials_status', description: '查看凭据配置状态（本地，不联网，不含明文）。', args: [] },
  { name: 'bili_billing', description: '同步并查看今天的 B 站会话花费、每日上限、剩余预算和当前单价。', args: [] },
  {
    name: 'bili_cli',
    description: [
    '执行鲸小汐完整 B 站工具链（引擎命令）。',
      '参数：command 是命令名，args 是字符串数组（不要经过 shell）；也可传 timeoutMs。',
      '只读/内容：session, thread, check-comment, check-dynamic, check-mention, watch, recon, video, subtitles, cache, watch-video, debrief, feed, prefs, quota, fish-guard, watch-history, likes, selftest, deps, diary, attack, search, covers, whois, comment-digest, comment-await, dm-await, dyn-keywords, dyn-page。',
      '写操作（一般先 --dry 再 --go）：comment, comment-del, dm, dynamic, dynamic-image, dynamic-edit, danmaku, fav, reply-draft, fish-guard like。await 是只读直播弹幕监听。旧 daily/gamefeed/score/share-dynamic/night 已随规律作息一起下线。',
      'B站总开关关闭时拒绝联网命令；bili.dryRun=true 时拒绝 --go。',
    ].join(''),
    args: ['command', 'args', 'timeoutMs'],
  },
  {
    name: 'bili_view_image',
    description: '查看 B 站视频理解生成的本地图片（debrief/watch-video 的 SHEET、SUBS、封面等）。只允许 whale-core 的 shots 与 B 站状态目录内、8MB 以下的 PNG/JPEG/GIF/WebP。',
    args: ['path'],
  },
]);

function fail(code, error, extra = {}) {
  return { ok: false, code, error, ...extra };
}

function isWriteResultAmbiguous(r) {
  return r?.ambiguous === true || r?.code === 'TIMEOUT' || r?.code === 'NETWORK' || r?.code === 'BILI_WEB_UNKNOWN';
}

function clip(text, max = 200) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function nowMsOf(now) {
  const v = Number(typeof now === 'function' ? now() : now);
  return Number.isFinite(v) ? v : Date.now();
}

/**
 * @param {{
 *   config?: object, dataDir?: string, roleDir?: string,
 *   bili?: object, credentials?: object, fetch?: Function, memory?: object,
 *   now?: () => number, logger?: object|Function, log?: Function,
 * }} opts
 */
export function createBiliTools(opts = {}) {
  const {
    config = {}, dataDir, roleDir, memory = null, now = () => Date.now(),
    fetch: fetchImpl = null, credentials = undefined, logger = null, log = null, engine = null,
    billing = null, routine = null, preferences = null, persona = null, notifyOwner = null,
    reportOwner = null,
  } = opts;

  const logFn = typeof log === 'function'
    ? log
    : (typeof logger === 'function' ? logger : (msg) => {
      try {
        if (typeof logger?.warn === 'function') logger.warn(msg);
        else if (typeof logger?.info === 'function') logger.info(msg);
      } catch { /* ignore */ }
    });
  const baseDir = path.resolve(String(dataDir || process.cwd()));
  const cfg = normalizeBiliConfig(config, { dataDir: baseDir, roleDir });
  const memoryPort = createBiliMemoryPort(memory, { log: logFn });
  const store = createBiliStore({ file: cfg.ledgerFile, now, log: logFn });
  const prefService = preferences || createBiliPreferenceService({ cfg, memory, persona, now, log: logFn });
  const notify = typeof notifyOwner === 'function' ? notifyOwner : null;
  const reportOutbound = typeof reportOwner === 'function' ? reportOwner : null;

  // 凭据：显式注入优先；否则只读 whale-core 自己的凭据文件。
  const hasExplicitCredentials = credentials !== undefined && credentials !== null;
  let credInfo = null;
  let api = opts.bili || null;
  if (!api) {
    if (hasExplicitCredentials) {
      credInfo = { exists: true, corrupt: false, file: cfg.credentialsFile, credentials, status: credentialStatus(credentials) };
    } else {
      credInfo = loadCredentials(cfg.credentialsFile);
    }
    api = createBiliClient({ credentials: credInfo.credentials || {}, config: cfg, fetch: fetchImpl, now, log: logFn });
  }

  const tz = cfg.timeZone;
  const disabledError = () => fail('BILI_DISABLED', 'B站集成未启用（config.bili.enabled=false）：不联网。需要时在配置里把 bili.enabled 设为 true。');
  const dry = (tool, planned, extra = {}) => ({ ok: true, dryRun: true, tool, planned, ...extra });

  function safeCall(fn, arg) {
    if (typeof fn !== 'function') return { called: false, ok: false };
    try {
      const ret = fn(arg);
      if (ret && typeof ret.then === 'function') {
        ret.then(() => {}, (e) => logFn(`[bili][memory] 异步写入失败：${e?.message ?? e}`));
      }
      return { called: true, ok: true };
    } catch (error) {
      logFn(`[bili][memory] 写入失败（流程继续）：${error?.message ?? error}`);
      return { called: true, ok: false, error: String(error?.message ?? error) };
    }
  }

  /** 写记忆：self_action + 可选回执事件；返回给调用方看的轻量报告。 */
  function report({
    actionType, sceneKey, content, outcome, resultRef = '', error = '', target = null,
    targetRef = '', targetName = '', payload = {}, receipt = null, at = nowMsOf(now),
  }) {
    const memoryReport = { selfAction: false, event: false };
    if (!cfg.memory.enabled || !memoryPort) return memoryReport;
    if (cfg.memory.selfActions && memoryPort.recordSelfAction) {
      const action = buildSelfAction({
        actionType, sceneKey, content, outcome, resultRef, error,
        target, targetRef, targetName, payload, at, visibility: cfg.memory.visibility,
      });
      memoryReport.selfAction = safeCall(memoryPort.recordSelfAction, action).called;
    }
    if (outcome === 'ok' && receipt && cfg.memory.events && memoryPort.appendEvent) {
      const ev = buildReceiptEvent({
        actionType, sceneKey: receipt.sceneKey || sceneKey, text: receipt.text || '',
        resultRef, at, mid: api.selfMid() || 'self', kind: receipt.kind || '',
        metadata: receipt.metadata || {}, visibility: cfg.memory.visibility,
      });
      memoryReport.event = safeCall(memoryPort.appendEvent, ev).called;
    }
    return memoryReport;
  }

  function quotaCheck(kind, date, { target = '', ownerMid = '' } = {}) {
    store.ensure();
    const qb = quotaBlock({ cfg, state: store.get(), date, kind, corrupt: store.isCorrupt(), target, ownerMid });
    return qb ? fail(qb.code, qb.message, qb) : null;
  }

  function afterSuccessQuota(date, kind, { target = '', ownerMid = '' } = {}) {
    const st = store.ensure();
    recordQuota(st, date, kind, { target, ownerMid });
    store.saveSafe();
  }

  function failureResult(r, tool, extra = {}) {
    const outcome = isWriteResultAmbiguous(r) ? 'unknown' : 'failed';
    return {
      ok: false,
      code: r?.code ?? 'BILI_FAILED',
      error: String(r?.error ?? 'B站操作失败').slice(0, 300),
      hint: r?.hint || BILI_CODE_HINTS[String(r?.code)] || '',
      ambiguous: r?.ambiguous === true,
      ...(r?.risk === true ? { risk: true } : {}),
      outcome,
      tool: tool || undefined,
      ...extra,
    };
  }

  /** 评论/动态成功后的报备：写入核心报备中心（DSH 侧栏「小汐报备」），不再往 QQ 刷消息。 */
  async function reportToAdmin(payload = {}) {
    const isDynamic = payload.kind === 'dynamic' || payload.kind === 'image' || payload.kind === 'share';
    const report = isDynamic
      ? buildDynamicReport({
        text: payload.text || '', dynId: payload.dynId || '', kind: payload.kind || 'dynamic',
        ownerTitle: cfg.persona?.ownerTitle || '主人',
      })
      : buildCommentReport({
        kind: payload.kind || 'auto', message: payload.message || '', rpid: payload.rpid || '',
        bvid: payload.bvid || '', oid: payload.oid || '', title: payload.title || '',
        ownerTitle: cfg.persona?.ownerTitle || '主人',
      });
    if (!reportOutbound) {
      const out = { ok: false, skipped: true, code: 'BILI_REPORT_UNAVAILABLE', error: '报备中心未注入（评论/动态已发出）', title: report.title };
      logFn(`[bili][报备] ${out.error}：${report.title}`);
      return out;
    }
    try {
      const res = await reportOutbound({
        title: report.title, text: report.text, kind: payload.kind || 'comment',
        bvid: payload.bvid, rpid: payload.rpid, dynId: payload.dynId,
      });
      if (res?.ok) return { ok: true, reportId: res.reportId || res.id || null, title: report.title };
      const out = { ok: false, code: res?.code || 'BILI_REPORT_FAILED', error: res?.error || '报备中心写入失败', ambiguous: res?.ambiguous === true, title: report.title };
      logFn(`[bili][报备] 失败：${out.error}（${report.title}）`);
      return out;
    } catch (e) {
      const out = { ok: false, code: 'BILI_REPORT_ERROR', error: String(e?.message || e), title: report.title };
      logFn(`[bili][报备] 异常：${out.error}（${report.title}）`);
      return out;
    }
  }

  // ── 只读工具 ──────────────────────────────────────────────────────────

  async function bili_search(args = {}) {
    if (!cfg.enabled) return disabledError();
    const keyword = String(args.keyword ?? args.q ?? '').trim();
    const page = Number(args.page ?? 1) || 1;
    if (!keyword) return fail('BILI_EMPTY_KEYWORD', '搜索关键词不能为空');
    if (cfg.dryRun) return dry('bili_search', { keyword, page, note: '将调用 WBI 搜索接口' });
    const r = await api.search(keyword, { page });
    if (!r.ok) return failureResult(r, 'bili_search');
    return { ok: true, keyword: r.keyword, page: r.page, items: r.items, numResults: r.numResults, numPages: r.numPages };
  }

  async function bili_video_info(args = {}) {
    if (!cfg.enabled) return disabledError();
    const bvid = String(args.bvid ?? '').trim();
    if (!BV_RE.test(bvid)) return fail('BILI_INVALID_BVID', 'BV 号格式不对（应为 BV + 10 位字母数字）');
    if (cfg.dryRun) return dry('bili_video_info', { bvid });
    const r = await api.videoInfo(bvid);
    if (!r.ok) return failureResult(r, 'bili_video_info');
    return { ok: true, video: r.video, bvid: r.bvid, aid: r.aid, title: r.title };
  }

  async function bili_comments(args = {}) {
    if (!cfg.enabled) return disabledError();
    const bvid = String(args.bvid ?? '').trim();
    const oid = args.oid ?? args.aid ?? '';
    if (!bvid && !oid) return fail('BILI_INVALID_ARG', '需要 bvid 或 oid/aid');
    if (bvid && !BV_RE.test(bvid)) return fail('BILI_INVALID_BVID', 'BV 号格式不对');
    const pn = Number(args.pn ?? args.page ?? 1) || 1;
    const ps = Number(args.ps ?? 20) || 20;
    const type = Number(args.type ?? 1) || 1;
    const sort = Number(args.sort ?? 0) || 0;
    if (cfg.dryRun) return dry('bili_comments', { bvid, oid, pn, ps, type, sort });
    const r = await api.comments({ bvid, oid, aid: args.aid, type, pn, ps, sort });
    if (!r.ok) return failureResult(r, 'bili_comments');
    return { ok: true, oid: r.oid, type: r.type, pn: r.pn, ps: r.ps, total: r.total, replies: r.replies, hasMore: r.hasMore };
  }

  async function bili_me() {
    if (!cfg.enabled) return disabledError();
    if (cfg.dryRun) return dry('bili_me', { note: '将调用 nav 校验登录态' }, { credentials: api.status() });
    const r = await api.me();
    if (!r.ok) return failureResult(r, 'bili_me');
    return { ok: true, mid: r.mid, uname: r.uname, money: r.money, level: r.level, mobileVerified: r.mobileVerified };
  }

  function bili_credentials_status() {
    // 本地状态：永远可用、不联网、不含明文。
    try { store.ensure(); } catch { /* 账本读取失败不拖垮状态查询 */ }
    let status;
    try {
      if (hasExplicitCredentials && credInfo) status = credInfo.status;
      else status = loadCredentials(cfg.credentialsFile).status;
    } catch {
      status = credentialStatus({});
    }
    return {
      ok: true, enabled: cfg.enabled, dryRun: cfg.dryRun,
      credentials: status, credentialsFile: cfg.credentialsFile,
      ownerMid: cfg.owner.mid, selfMid: cfg.self.mid, timeZone: tz,
      state: { corrupt: store.isCorrupt(), ledgerFile: store.file },
      placeholders: {
        commentListen: cfg.automation.commentListen, dmListen: cfg.automation.dmListen,
        liveListen: cfg.automation.liveListen, dynamicsSync: cfg.automation.dynamicsSync,
      },
    };
  }

  // ── 观看 / 收藏 ───────────────────────────────────────────────────────

  async function bili_watch(args = {}) {
    if (!cfg.enabled) return disabledError();
    const bvid = String(args.bvid ?? '').trim();
    if (!BV_RE.test(bvid)) return fail('BILI_INVALID_BVID', 'BV 号格式不对（应为 BV + 10 位字母数字）');
    const at = nowMsOf(now);

    // 新评分：四维主观评分 → 系统按公式算总分。旧 score 只作兼容手动记录。
    const useRubric = args.ratings !== undefined && args.ratings !== null;
    let score = null;
    let ratingCheck = null;
    if (useRubric) {
      ratingCheck = validateRatings(args.ratings);
      if (!ratingCheck.ok) return fail(ratingCheck.code, ratingCheck.error, ratingCheck.missing ? { missing: ratingCheck.missing } : {});
      score = 0; // 真正分数拿到视频信息后计算
    } else if (args.score !== undefined && args.score !== null && args.score !== '') {
      score = Number(args.score);
      if (!Number.isFinite(score) || score < 0 || score > 20) return fail('BILI_INVALID_SCORE', '评分必须在 0~20 之间');
      score = Math.round(score * 100) / 100;
    }
    const reason = String(args.reason ?? '').trim().slice(0, 300);
    const quote = String(args.quote ?? '').trim().slice(0, 300);

    // 作息额度闸（只在 createBiliModule / 注入 routine 时启用；工具单测可独立使用）
    const routineOn = Boolean(routine && cfg.routine?.enabled !== false);
    if (routineOn) {
      const gate = routine.beforeWatch(at);
      if (!gate.ok) return fail(gate.code, gate.error, { routine: gate });
    }

    if (cfg.dryRun) {
      let preview = null;
      if (ratingCheck?.ok) {
        try {
          preview = scoreVideo({ ratings: ratingCheck.ratings, text: `${args.title || ''} ${args.reason || ''}`, profile: prefService.resolve(), cfg });
        } catch { preview = null; }
      }
      return dry('bili_watch', { bvid, score: preview?.score ?? score, ratings: ratingCheck?.ratings, reason, quote, favorite: args.favorite === true, scoringPreview: preview, note: 'dryRun：未联网、未写观看历史与记忆、未扣作息额度' });
    }

    const info = await api.videoInfo(bvid);
    if (!info.ok) {
      const fr = failureResult(info, 'bili_watch');
      const memoryReport = report({
        actionType: 'bili_watch', sceneKey: sceneKeyForVideo(bvid), content: `【B站】看《${args.title || bvid}》失败（${fr.error}）`,
        outcome: 'failed', target: { type: 'video', bvid }, targetRef: bvid, targetName: String(args.title ?? ''),
        error: fr.error, payload: { bvid, code: fr.code, step: 'video_info' }, at,
      });
      return { ...fr, memory: memoryReport };
    }
    const video = info.video;
    const title = String(args.title ?? '').trim() || video.title;
    const up = String(args.up ?? '').trim() || video.owner?.name || '';

    let computed = null;
    if (ratingCheck?.ok) {
      let profile = null;
      try { profile = prefService.resolve(); } catch (e) { logFn(`[bili][scoring] 有效喜好读取失败，按中性亲和分计：${e?.message || e}`); }
      const textForScore = `${video.title || title} ${video.desc || ''} ${video.tname || ''} ${title}`;
      computed = scoreVideo({ ratings: ratingCheck.ratings, text: textForScore, profile: profile || { likes: [], dislikes: [] }, cfg });
      if (!computed.ok) return { ...fail(computed.code, computed.error, computed), memory: null };
      score = computed.score;
    }

    // 真正写入观看记录前扣本时段额度（API 失败不扣）
    let consumed = null;
    if (routineOn) {
      consumed = routine.consumeWatch(at);
      if (!consumed.ok) return fail(consumed.code, consumed.error, { routine: consumed });
    }

    const st = store.ensure();
    const record = {
      bvid, title, up, score, reason, quote, at,
      ...(computed ? {
        ratings: computed.ratings, tasteScore: computed.tasteScore, affinityScore: computed.affinityScore,
        affinity: computed.affinity, thresholds: computed.thresholds, rewardTier: computed.tiers.highest,
      } : {}),
    };
    st.watch.push(record);
    if (st.watch.length > 300) st.watch.splice(0, st.watch.length - 300);
    st.seenVideos[bvid] = at;
    store.saveSafe();

    const summary = `【B站】看了《${clip(title, 60) || bvid}》${score !== null ? `，打了 ${score} 分` : ''}${reason ? `：${clip(reason, 80)}` : ''}${computed ? `（主观 ${computed.tasteScore} + 喜好契合 ${computed.affinityScore}）` : ''}`;
    const memoryReport = report({
      actionType: 'bili_watch', sceneKey: sceneKeyForVideo(bvid), content: summary, outcome: 'ok',
      resultRef: bvid, target: { type: 'video', bvid, title, up }, targetRef: bvid, targetName: title,
      payload: { bvid, score, ratings: computed?.ratings, tasteScore: computed?.tasteScore, affinityScore: computed?.affinityScore, reason, quote, up, url: `https://www.bilibili.com/video/${bvid}/` }, at,
    });
    memoryReport.event = false;
    memoryReport.manual = false;

    if (cfg.memory.enabled && memoryPort) {
      if (cfg.memory.summary && cfg.memory.events && memoryPort.appendEvent) {
        const ev = buildWatchEvent({ video, bvid, title, up, score, reason, quote, mid: api.selfMid() || 'self', at, maxChars: cfg.memory.maxSummaryChars });
        if (cfg.memory.visibility) ev.visibility = cfg.memory.visibility;
        memoryReport.event = safeCall(memoryPort.appendEvent, ev).called;
      }
      if (cfg.memory.manualSummary && memoryPort.addManual) {
        const manual = buildSummaryManual({ video, bvid, title, up, score, reason, quote, at, maxChars: cfg.memory.maxSummaryChars, visibility: cfg.memory.visibility });
        memoryReport.manual = safeCall(memoryPort.addManual, manual).called;
      }
    }

    const url = `https://www.bilibili.com/video/${bvid}/`;
    const out = {
      ok: true, bvid, title, up, score, watch: record, memory: memoryReport, url,
      ...(computed ? {
        ratings: computed.ratings, tasteScore: computed.tasteScore, affinityScore: computed.affinityScore,
        affinity: computed.affinity, thresholds: computed.thresholds, tiers: computed.tiers, formula: computed.formula,
      } : {}),
      ...(consumed ? { routine: { period: consumed.period, planned: consumed.planned, watched: consumed.watched, remaining: consumed.remaining } } : {}),
    };
    if (args.favorite === true) {
      const fr = await bili_favorite({ bvid, reason: reason || quote || '看完想留着', title });
      out.favorite = { ok: fr.ok, ...(fr.ok ? { mediaId: fr.mediaId } : { code: fr.code, error: fr.error }) };
    }
    if (computed && cfg.scoring?.enabled !== false && cfg.reward?.enabled !== false) {
      try {
        out.rewards = await applyWatchRewards({ bvid, title, up, url, score, computed, args, at });
      } catch (error) {
        logFn(`[bili][reward] 分档奖励执行异常：${error?.message || error}`);
        out.rewards = { ok: false, error: String(error?.message || error) };
      }
    }
    return out;
  }

  async function bili_favorite(args = {}) {
    if (!cfg.enabled) return disabledError();
    if (!cfg.actions.favorite.enabled) return fail('BILI_ACTION_DISABLED', '收藏动作已关闭（actions.favorite.enabled=false）');
    const bvid = String(args.bvid ?? '').trim();
    if (!BV_RE.test(bvid)) return fail('BILI_INVALID_BVID', 'BV 号格式不对');
    const add = args.add !== false && args.remove !== true;
    if (!add && !cfg.actions.favorite.allowUnfavorite) return fail('BILI_ACTION_DISABLED', '取消收藏已关闭（actions.favorite.allowUnfavorite=false）');
    const reason = String(args.reason ?? '').trim();
    const at = nowMsOf(now);
    const date = dateKey(at, tz);
    if (add) {
      const minChars = cfg.actions.favorite.minReasonChars;
      if (minChars > 0 && reason.length < minChars) {
        return fail('BILI_REASON_TOO_SHORT', `收藏理由太短（至少 ${minChars} 字）—— 说不清为什么留，就不收`);
      }
      const st = store.ensure();
      const prev = Number(st.favorites?.[bvid] ?? 0) || 0;
      const repeatDays = cfg.actions.favorite.repeatDays;
      if (repeatDays > 0 && prev && at - prev < repeatDays * 86400000) {
        return fail('BILI_FAVORITE_REPEAT', `${repeatDays} 天内已经收藏过这条视频（${bvid}）`);
      }
      const qb = quotaCheck('favorite', date);
      if (qb) return qb;
    }
    const mediaId = String(args.mediaId ?? '').trim();
    if (cfg.dryRun) {
      return dry('bili_favorite', { bvid, add, reason, mediaId: mediaId || '(默认收藏夹)', note: add ? 'dryRun：未收藏、未联网' : 'dryRun：未取消收藏、未联网' });
    }
    const r = await api.favoriteVideo({ bvid, add, mediaId });
    const outcome = r.ok ? 'ok' : (isWriteResultAmbiguous(r) ? 'unknown' : 'failed');
    const title = String(args.title ?? '').trim();
    const content = add
      ? `【B站】收藏了《${clip(title, 50) || bvid}》${reason ? `：${clip(reason, 80)}` : ''}`
      : `【B站】取消收藏 ${title || bvid}`;
    const memoryReport = report({
      actionType: 'bili_favorite', sceneKey: sceneKeyForVideo(bvid), content, outcome,
      resultRef: r.ok ? (r.mediaId || 'ok') : '', error: r.ok ? '' : r.error,
      target: { type: 'video', bvid, title }, targetRef: bvid, targetName: title,
      payload: { bvid, add, reason, mediaId: r.mediaId || mediaId, code: r.code }, at,
      receipt: add ? { text: content, kind: 'favorite', metadata: { bvid, reason, mediaId: r.mediaId } } : null,
    });
    if (!r.ok) return { ...failureResult(r, 'bili_favorite'), memory: memoryReport };
    if (add) {
      const st = store.ensure();
      st.favorites[bvid] = at;
      recordQuota(st, date, 'favorite');
      store.saveSafe();
    } else {
      const st = store.ensure();
      delete st.favorites[bvid];
      st.seenVideos[bvid] = at;
      store.saveSafe();
    }
    return { ok: true, bvid, add, mediaId: r.mediaId, folderTitle: r.folderTitle || '', memory: memoryReport };
  }

  // ── 评论 / 回复 / 删除 ─────────────────────────────────────────────────

  async function doComment(toolName, actionType, args, { kind, requireRoot, maxChars, label }) {
    if (!cfg.enabled) return disabledError();
    const message = String(args.message ?? args.text ?? '').trim();
    if (!message) return fail('BILI_EMPTY_COMMENT', '评论内容不能为空');
    if (message.length > maxChars) return fail('BILI_TEXT_TOO_LONG', `${label}太长（${message.length} > ${maxChars} 字）`, { length: message.length, limit: maxChars });
    const bvid = String(args.bvid ?? '').trim();
    const oid = args.oid ?? '';
    const aid = args.aid ?? '';
    if (bvid && !BV_RE.test(bvid)) return fail('BILI_INVALID_BVID', 'BV 号格式不对');
    if (!bvid && !oid && !aid) return fail('BILI_INVALID_ARG', '需要 bvid 或 oid/aid');
    const type = Number(args.type ?? 1) || 1;
    const root = String(args.root ?? '').trim();
    const parent = String(args.parent ?? '').trim() || (requireRoot ? root : '');
    if (requireRoot && !/^\d+$/.test(root)) return fail('BILI_INVALID_ROOT', '回复评论需要 root（根评论 rpid）');
    const at = nowMsOf(now);
    const date = dateKey(at, tz);
    const qb = quotaCheck(kind, date);
    if (qb) return qb;
    if (cfg.dryRun) {
      return dry(toolName, { bvid, oid, aid, type, root: root || undefined, parent: parent || undefined, message, chars: message.length, quotaKind: kind });
    }
    const r = await api.addComment({ bvid, oid, aid, type, message, root: root || undefined, parent: parent || undefined });
    const outcome = r.ok ? 'ok' : (isWriteResultAmbiguous(r) ? 'unknown' : 'failed');
    const bv = bvid || String(r.bvid ?? '') || '';
    const sceneKey = bv ? sceneKeyForVideo(bv) : `bili:oid:${r.oid ?? oid ?? aid}`;
    const title = String(args.title ?? '').trim();
    const summary = `【B站】${bvid || oid || aid ? `在《${clip(title, 40) || bv || `oid:${r.oid ?? oid ?? aid}`}》` : ''}${label}：「${clip(message, 140)}」`;
    const memoryReport = report({
      actionType, sceneKey, content: summary, outcome,
      resultRef: r.ok ? (r.rpid || '') : '', error: r.ok ? '' : r.error,
      target: { type: requireRoot ? 'comment_reply' : 'comment', bvid: bv || undefined, oid: r.oid ?? oid ?? aid ?? undefined, root: root || undefined, parent: parent || undefined, title },
      targetRef: bv || String(r.oid ?? oid ?? aid ?? ''), targetName: title,
      payload: { bvid: bv, oid: r.oid ?? oid ?? aid, type, root: root || undefined, parent: parent || undefined, rpid: r.ok ? r.rpid : undefined, code: r.code },
      receipt: { text: summary, kind: requireRoot ? 'reply' : 'comment', metadata: { bvid: bv, rpid: r.rpid, root, parent } },
      at,
    });
    if (!r.ok) return { ...failureResult(r, toolName, { outcome }), memory: memoryReport };
    const st = store.ensure();
    recordQuota(st, date, kind);
    if (bv) st.seenVideos[bv] = at;
    store.saveSafe();
    // 评论/楼中楼回复成功 → 写入核心报备中心（覆盖 bili_watch 自动评论、手动评论与回复）。
    const reportResult = await reportToAdmin({
      kind: requireRoot ? 'reply' : 'comment', message, rpid: r.rpid || '',
      bvid: bv, oid: r.oid ?? oid ?? aid, title,
    });
    return {
      ok: true, rpid: r.rpid, oid: r.oid, bvid: bv || undefined, root: root || undefined, parent: parent || undefined,
      message, memory: memoryReport, report: reportResult,
    };
  }

  async function bili_comment(args = {}) {
    if (cfg.enabled && !cfg.actions.comment.enabled) return fail('BILI_ACTION_DISABLED', '评论动作已关闭（actions.comment.enabled=false）');
    return doComment('bili_comment', 'bili_comment', args, {
      kind: 'comment', requireRoot: false, maxChars: cfg.actions.comment.maxChars, label: '评论',
    });
  }

  async function bili_reply_comment(args = {}) {
    if (cfg.enabled && !cfg.actions.replyComment.enabled) return fail('BILI_ACTION_DISABLED', '回复评论动作已关闭（actions.replyComment.enabled=false）');
    return doComment('bili_reply_comment', 'bili_reply_comment', args, {
      kind: 'reply', requireRoot: true, maxChars: cfg.actions.replyComment.maxChars, label: '回复',
    });
  }

  async function bili_delete_comment(args = {}) {
    if (!cfg.enabled) return disabledError();
    if (!cfg.actions.comment.allowDelete) return fail('BILI_ACTION_DISABLED', '删除评论已关闭（actions.comment.allowDelete=false）');
    const rpid = String(args.rpid ?? '').trim();
    if (!/^\d+$/.test(rpid)) return fail('BILI_INVALID_RPID', '缺少评论 rpid');
    const bvid = String(args.bvid ?? '').trim();
    const oid = args.oid ?? '';
    const aid = args.aid ?? '';
    if (!bvid && !oid && !aid) return fail('BILI_INVALID_ARG', '需要 bvid 或 oid/aid');
    if (cfg.dryRun) return dry('bili_delete_comment', { bvid, oid, aid, rpid, type: Number(args.type ?? 1) || 1 });
    const at = nowMsOf(now);
    const r = await api.deleteComment({ bvid, oid, aid, rpid, type: Number(args.type ?? 1) || 1 });
    const outcome = r.ok ? 'ok' : (isWriteResultAmbiguous(r) ? 'unknown' : 'failed');
    const memoryReport = report({
      actionType: 'bili_delete_comment', sceneKey: bvid ? sceneKeyForVideo(bvid) : 'bili:me',
      content: `【B站】删除了自己的评论 rpid=${rpid}`, outcome, resultRef: r.ok ? rpid : '', error: r.ok ? '' : r.error,
      target: { type: 'comment', bvid: bvid || undefined, oid: r.oid ?? oid ?? undefined, rpid }, targetRef: rpid,
      payload: { bvid, oid: oid || undefined, rpid, code: r.code }, at,
    });
    if (!r.ok) return { ...failureResult(r, 'bili_delete_comment', { outcome }), memory: memoryReport };
    return { ok: true, rpid, oid: r.oid, memory: memoryReport };
  }

  // ── 点赞 / 投币 ───────────────────────────────────────────────────────

  async function bili_like(args = {}) {
    if (!cfg.enabled) return disabledError();
    if (!cfg.actions.like.enabled) return fail('BILI_ACTION_DISABLED', '点赞动作已关闭（actions.like.enabled=false）');
    const like = args.like !== false && args.unlike !== true;
    const rpid = String(args.rpid ?? '').trim();
    const bvid = String(args.bvid ?? '').trim();
    const oid = args.oid ?? args.aid ?? '';
    const type = Number(args.type ?? 1) || 1;
    if (bvid && !BV_RE.test(bvid)) return fail('BILI_INVALID_BVID', 'BV 号格式不对');
    if (!rpid && !bvid && !oid) return fail('BILI_INVALID_ARG', '点赞需要 bvid（视频）或 rpid + oid/bvid（评论）');
    const at = nowMsOf(now);
    const date = dateKey(at, tz);
    const qb = quotaCheck('like', date);
    if (qb) return qb;
    if (cfg.dryRun) return dry('bili_like', { target: rpid ? 'comment' : 'video', bvid, oid, rpid, type, like });
    const r = rpid
      ? await api.likeComment({ bvid, oid, aid: args.aid, rpid, type, like })
      : await api.likeVideo({ bvid, aid: args.aid, like });
    const outcome = r.ok ? 'ok' : (isWriteResultAmbiguous(r) ? 'unknown' : 'failed');
    const text = rpid ? (like ? `赞了评论 rpid=${rpid}` : `取消了评论 rpid=${rpid} 的赞`) : (like ? `赞了视频 ${bvid || oid}` : `取消了视频 ${bvid || oid} 的赞`);
    const memoryReport = report({
      actionType: 'bili_like', sceneKey: bvid ? sceneKeyForVideo(bvid) : 'bili:me', content: `【B站】${text}`, outcome,
      resultRef: r.ok ? (rpid || bvid || String(r.aid || '')) : '', error: r.ok ? '' : r.error,
      target: { type: rpid ? 'comment' : 'video', bvid: bvid || undefined, rpid: rpid || undefined, oid: r.oid ?? (oid || undefined) },
      targetRef: rpid || bvid || String(oid || ''), payload: { bvid, oid: r.oid ?? oid ?? undefined, rpid: rpid || undefined, like, code: r.code }, at,
    });
    if (!r.ok) return { ...failureResult(r, 'bili_like', { outcome }), memory: memoryReport };
    afterSuccessQuota(date, 'like');
    return { ok: true, target: rpid ? 'comment' : 'video', bvid: bvid || undefined, rpid: rpid || undefined, oid: r.oid, like, memory: memoryReport };
  }

  async function bili_coin(args = {}) {
    if (!cfg.enabled) return disabledError();
    if (!cfg.actions.coin.enabled) return fail('BILI_ACTION_DISABLED', '投币动作已关闭（actions.coin.enabled=false，默认关）');
    const bvid = String(args.bvid ?? '').trim();
    if (!BV_RE.test(bvid)) return fail('BILI_INVALID_BVID', 'BV 号格式不对');
    const count = args.count === undefined || args.count === null || args.count === '' ? cfg.actions.coin.defaultCount : Number(args.count);
    if (!Number.isFinite(count) || count < 1 || count > 2) return fail('BILI_INVALID_COUNT', '投币数只能是 1 或 2');
    const selectLike = args.selectLike === true;
    const at = nowMsOf(now);
    const date = dateKey(at, tz);
    const qb = quotaCheck('coin', date);
    if (qb) return qb;
    if (cfg.dryRun) return dry('bili_coin', { bvid, count: Math.round(count), selectLike });
    const r = await api.coinVideo({ bvid, count: Math.round(count), selectLike });
    const outcome = r.ok ? 'ok' : (isWriteResultAmbiguous(r) ? 'unknown' : 'failed');
    const title = String(args.title ?? '').trim();
    const memoryReport = report({
      actionType: 'bili_coin', sceneKey: sceneKeyForVideo(bvid),
      content: `【B站】给《${clip(title, 50) || bvid}》投了 ${r.count ?? count} 个币`, outcome,
      resultRef: r.ok ? bvid : '', error: r.ok ? '' : r.error, target: { type: 'video', bvid, title }, targetRef: bvid, targetName: title,
      payload: { bvid, count: r.count ?? Math.round(count), selectLike, code: r.code }, at,
    });
    if (!r.ok) return { ...failureResult(r, 'bili_coin', { outcome }), memory: memoryReport };
    afterSuccessQuota(date, 'coin');
    return { ok: true, bvid, count: r.count ?? Math.round(count), selectLike, memory: memoryReport };
  }

  // ── 动态 / 分享 ───────────────────────────────────────────────────────

  async function bili_dynamic_post(args = {}) {
    if (!cfg.enabled) return disabledError();
    if (!cfg.actions.dynamicPost.enabled) return fail('BILI_ACTION_DISABLED', '发动态已关闭（actions.dynamicPost.enabled=false）');
    const raw = String(args.text ?? args.content ?? '').trim();
    if (!raw) return fail('BILI_EMPTY_TEXT', '动态正文不能为空');
    const bvid = String(args.bvid ?? '').trim();
    if (bvid && !BV_RE.test(bvid)) return fail('BILI_INVALID_BVID', 'BV 号格式不对');
    const link = bvid ? `https://www.bilibili.com/video/${bvid}/` : '';
    const text = link && !raw.includes(link) ? `${raw}\n${link}` : raw;
    if (text.length > cfg.actions.dynamicPost.maxChars) {
      return fail('BILI_TEXT_TOO_LONG', `动态太长（${text.length} > ${cfg.actions.dynamicPost.maxChars} 字）`, { length: text.length, limit: cfg.actions.dynamicPost.maxChars });
    }
    const at = nowMsOf(now);
    const date = dateKey(at, tz);
    const qb = quotaCheck('dynamic', date);
    if (qb) return qb;
    if (cfg.dryRun) return dry('bili_dynamic_post', { text, bvid: bvid || undefined, chars: text.length });
    const r = await api.postDynamic(text);
    const outcome = r.ok ? 'ok' : (isWriteResultAmbiguous(r) ? 'unknown' : 'failed');
    const dynId = r.ok ? (r.dynId || '') : '';
    const memoryReport = report({
      actionType: 'bili_dynamic_post', sceneKey: dynId ? sceneKeyForDynamic(dynId) : 'bili:me',
      content: `【B站动态】${clip(text, 180)}`, outcome, resultRef: dynId, error: r.ok ? '' : r.error,
      target: { type: 'dynamic', dynId: dynId || undefined, bvid: bvid || undefined }, targetRef: dynId || bvid || '',
      payload: { dynId, bvid: bvid || undefined, chars: text.length, code: r.code }, at,
      receipt: { text: `【B站动态】${clip(text, 300)}`, kind: 'dynamic', metadata: { dynId, bvid: bvid || undefined }, sceneKey: dynId ? sceneKeyForDynamic(dynId) : 'bili:me' },
    });
    if (!r.ok) return { ...failureResult(r, 'bili_dynamic_post', { outcome }), memory: memoryReport };
    afterSuccessQuota(date, 'dynamic');
    // 动态成功 → 写入核心报备中心（覆盖 bili_watch 自动动态与手动 bili_dynamic_post）。
    const reportResult = await reportToAdmin({ kind: 'dynamic', text, dynId, bvid: bvid || undefined });
    return {
      ok: true, dynId, url: r.url || (dynId ? `https://t.bilibili.com/${dynId}` : ''), text,
      memory: memoryReport, report: reportResult,
    };
  }

  async function bili_share_video(args = {}) {
    if (!cfg.enabled) return disabledError();
    if (!cfg.actions.shareVideo.enabled) return fail('BILI_ACTION_DISABLED', '分享视频已关闭（actions.shareVideo.enabled=false）');
    const bvid = String(args.bvid ?? '').trim();
    if (!BV_RE.test(bvid)) return fail('BILI_INVALID_BVID', 'BV 号格式不对');
    const via = String(args.via ?? cfg.actions.shareVideo.via ?? 'dynamic').trim().toLowerCase();
    if (!['dynamic', 'dm', 'text'].includes(via)) return fail('BILI_INVALID_VIA', 'via 只能是 dynamic / dm / text');
    const note = String(args.comment ?? args.text ?? '').trim();
    const at = nowMsOf(now);
    const date = dateKey(at, tz);
    const url = `https://www.bilibili.com/video/${bvid}/`;

    if (via === 'text') {
      const titleArg = String(args.title ?? '').trim();
      if (cfg.dryRun) return dry('bili_share_video', { bvid, via, comment: note, note: 'dryRun：只返回分享文案，不联网' });
      let title = titleArg;
      if (!title) {
        const info = await api.videoInfo(bvid);
        if (!info.ok) return failureResult(info, 'bili_share_video');
        title = info.title;
      }
      return { ok: true, bvid, via, title, text: buildBiliShareText({ title, jumpUrl: url }), url };
    }

    // via=dm 用到的静态开关先校验（先于判重/额度，报错更直白）
    if (via === 'dm') {
      if (!cfg.actions.dm.enabled) return fail('BILI_ACTION_DISABLED', '私信动作已关闭（actions.dm.enabled=false），无法用私信分享');
      if (!cfg.owner.mid) return fail('BILI_OWNER_NOT_CONFIGURED', '未配置 owner.mid，无法用私信分享给主人');
      if (cfg.actions.dm.onlyOwner && args.toMid && String(args.toMid).trim() !== cfg.owner.mid) {
        return fail('BILI_DM_ONLY_OWNER', '私信分享只能发给主人（actions.dm.onlyOwner=true）');
      }
    }

    // 评分门槛：显式 score 优先，否则取观看历史里这条视频的最高分
    const st0 = store.ensure();
    let effectiveScore = null;
    if (args.score !== undefined && args.score !== null && args.score !== '') {
      effectiveScore = Number(args.score);
      if (!Number.isFinite(effectiveScore) || effectiveScore < 0 || effectiveScore > 20) return fail('BILI_INVALID_SCORE', '评分必须在 0~20 之间');
    } else {
      const rows = (st0.watch || []).filter((w) => w.bvid === bvid && Number.isFinite(Number(w.score)));
      if (rows.length) effectiveScore = Math.max(...rows.map((w) => Number(w.score)));
    }
    const minScore = Number(cfg.actions.shareVideo.minScore ?? 0) || 0;
    if (effectiveScore !== null && effectiveScore < minScore) {
      return fail('BILI_SCORE_TOO_LOW', `这条视频的评分 ${effectiveScore} 低于分享门槛 ${minScore}`, { score: effectiveScore, minScore });
    }
    const repeatDays = cfg.share.repeatDays;
    const seenAt = Number(st0.quota?.shareSeen?.[bvid] ?? 0) || 0;
    if (repeatDays > 0 && seenAt && at - seenAt < repeatDays * 86400000) {
      return fail('BILI_SHARE_REPEAT', `这条视频在 ${repeatDays} 天内已经分享过了（${bvid}）`);
    }
    const qb = quotaCheck('share', date);
    if (qb) return qb;

    if (via === 'dm') {
      const ownerMid = cfg.owner.mid;
      if (cfg.dryRun) return dry('bili_share_video', { bvid, via, comment: note, toMid: ownerMid, score: effectiveScore, quotaKind: 'share' });
      const info = await api.videoInfo(bvid);
      if (!info.ok) return failureResult(info, 'bili_share_video');
      const head = buildBiliShareText({ title: info.title, jumpUrl: url });
      const msg = note ? `${head}\n${note}` : head;
      if (msg.length > cfg.actions.dm.maxChars) {
        return fail('BILI_TEXT_TOO_LONG', `私信分享太长（${msg.length} > ${cfg.actions.dm.maxChars} 字）`, { length: msg.length, limit: cfg.actions.dm.maxChars });
      }
      if (cfg.actions.dm.requireMutual) {
        const rel = await api.relation(ownerMid);
        if (!rel.ok) return { ...failureResult(rel, 'bili_share_video'), stage: 'relation' };
        if (!rel.mutual) return fail('BILI_DM_NOT_MUTUAL', '和主人不是互关关系，私信发不出去（actions.dm.requireMutual=true）');
      }
      const r = await api.sendDm({ toMid: ownerMid, text: msg });
      const outcome = r.ok ? 'ok' : (isWriteResultAmbiguous(r) ? 'unknown' : 'failed');
      const memoryReport = report({
        actionType: 'bili_share_video', sceneKey: sceneKeyForVideo(bvid), content: `【B站分享·私信】《${clip(info.title, 50)}》 ${url}`, outcome,
        resultRef: r.ok ? (r.msgKey || '') : '', error: r.ok ? '' : r.error, target: { type: 'video', bvid, title: info.title, toMid: ownerMid },
        targetRef: bvid, targetName: info.title, payload: { bvid, via: 'dm', toMid: ownerMid, score: effectiveScore, code: r.code }, at,
        receipt: { text: `【B站分享】把《${clip(info.title, 60)}》私信给了主人：${url}`, kind: 'share', metadata: { bvid, via: 'dm', msgKey: r.ok ? r.msgKey : undefined } },
      });
      if (!r.ok) return { ...failureResult(r, 'bili_share_video', { outcome }), memory: memoryReport };
      const st = store.ensure();
      recordQuota(st, date, 'share');
      st.quota.shareSeen = st.quota.shareSeen || {};
      st.quota.shareSeen[bvid] = at;
      st.seenVideos[bvid] = at;
      store.saveSafe();
      return { ok: true, bvid, via: 'dm', title: info.title, msgKey: r.msgKey, text: msg, url, memory: memoryReport };
    }

    // via === 'dynamic'（默认）
    if (cfg.dryRun) {
      return dry('bili_share_video', { bvid, via: 'dynamic', comment: note, score: effectiveScore, quotaKind: 'share' });
    }
    const info = await api.videoInfo(bvid);
    if (!info.ok) return failureResult(info, 'bili_share_video');
    const finalText = buildShareDynamicText({ title: info.title, bvid, comment: note, withLink: true });
    if (finalText.length > cfg.actions.dynamicPost.maxChars) {
      return fail('BILI_TEXT_TOO_LONG', `分享动态太长（${finalText.length} > ${cfg.actions.dynamicPost.maxChars} 字）`, { length: finalText.length, limit: cfg.actions.dynamicPost.maxChars });
    }
    const r = await api.postDynamic(finalText);
    const outcome = r.ok ? 'ok' : (isWriteResultAmbiguous(r) ? 'unknown' : 'failed');
    const dynId = r.ok ? (r.dynId || '') : '';
    const memoryReport = report({
      actionType: 'bili_share_video', sceneKey: dynId ? sceneKeyForDynamic(dynId) : sceneKeyForVideo(bvid),
      content: `【B站分享】《${clip(info.title, 60)}》→ 动态${dynId ? ` ${dynId}` : ''}`, outcome,
      resultRef: dynId || '', error: r.ok ? '' : r.error, target: { type: 'video', bvid, title: info.title, dynId: dynId || undefined },
      targetRef: bvid, targetName: info.title, payload: { bvid, via: 'dynamic', dynId: dynId || undefined, score: effectiveScore, code: r.code }, at,
      receipt: { text: `【B站分享】${clip(finalText, 300)}`, kind: 'share', metadata: { bvid, via: 'dynamic', dynId }, sceneKey: dynId ? sceneKeyForDynamic(dynId) : sceneKeyForVideo(bvid) },
    });
    if (!r.ok) return { ...failureResult(r, 'bili_share_video', { outcome }), memory: memoryReport };
    const st = store.ensure();
    recordQuota(st, date, 'share');
    st.quota.shareSeen = st.quota.shareSeen || {};
    st.quota.shareSeen[bvid] = at;
    st.seenVideos[bvid] = at;
    store.saveSafe();
    // 分享视频会真实发一条动态 → 同样写入核心报备中心。
    const reportResult = await reportToAdmin({ kind: 'dynamic', text: finalText, dynId, bvid });
    return {
      ok: true, bvid, via: 'dynamic', title: info.title, dynId,
      url: r.url || (dynId ? `https://t.bilibili.com/${dynId}` : ''), text: finalText,
      memory: memoryReport, report: reportResult,
    };
  }

  // ── 评分达标后的分档动作（由 bili_watch 内部调用，不经过 execute 的预算闸以免递归）──
  async function applyWatchRewards({ bvid, title, up, url, score, computed, args = {}, at }) {
    const tiers = computed.tiers;
    const st = store.ensure();
    if (!isPlainObject(st.rewards)) st.rewards = {};
    const rec = isPlainObject(st.rewards[bvid]) ? st.rewards[bvid] : { bvid, firstAt: at, actions: {} };
    rec.score = score; rec.title = title; rec.up = up; rec.lastAt = at;
    if (!isPlainObject(rec.actions)) rec.actions = {};
    st.rewards[bvid] = rec;
    const commit = () => { st.rewards[bvid] = rec; store.saveSafe(); };
    const res = { score, tiers, comment: null, owner: null, dynamic: null };

    // 1) 超过评论线：评论一条
    if (tiers.comment) {
      if (cfg.reward.commentEnabled === false) res.comment = { skipped: true, reason: 'disabled' };
      else if (rec.actions.comment?.status === 'ok' || rec.actions.comment?.status === 'unknown') res.comment = { skipped: true, reason: 'already_rewarded', rpid: rec.actions.comment.rpid, unknown: rec.actions.comment.status === 'unknown' };
      else if (!cfg.actions.comment?.enabled) res.comment = { skipped: true, reason: 'action_disabled' };
      else {
        const maxChars = cfg.actions.comment.maxChars;
        const fallback = `看完啦，这条我很喜欢，给我的感觉打 ${score}/20 分～`;
        const rawMsg = String(args.commentText ?? args.comment ?? args.reason ?? args.quote ?? '').trim() || fallback;
        const message = rawMsg.slice(0, maxChars);
        const r = await bili_comment({ bvid, message, title });
        res.comment = r.ok ? { attempted: true, ok: true, rpid: r.rpid, message, report: r.report || null } : { attempted: true, ok: false, code: r.code, error: r.error };
        const ambiguous = !r.ok && (r.ambiguous === true || r.outcome === 'unknown');
        rec.actions.comment = { status: r.ok ? 'ok' : ambiguous ? 'unknown' : 'failed', at, rpid: r.ok ? r.rpid : undefined, code: r.ok ? undefined : r.code, error: r.ok ? undefined : r.error };
        commit();
      }
    }

    // 2) 超过主人推荐线：优先 QQ 私聊（若注入），失败/未注入按配置回落 B站私信
    if (tiers.recommend) {
      if (cfg.reward.ownerEnabled === false) res.owner = { skipped: true, reason: 'disabled' };
      else if (rec.actions.owner?.status === 'ok' || rec.actions.owner?.status === 'unknown') res.owner = { skipped: true, reason: 'already_rewarded', via: rec.actions.owner.via, unknown: rec.actions.owner.status === 'unknown' };
      else {
        const channel = cfg.reward.ownerChannel || 'auto';
        const fallback = `主人～我在 B 站挖到一条超好看的视频！《${title}》我打了 ${score}/20 分，推荐给你～`;
        const note = String(args.recommendText ?? args.recommend ?? args.reason ?? '').trim() || fallback;
        let rr = null;
        if ((channel === 'auto' || channel === 'qq') && notify) {
          try {
            const q = await notify({ bvid, title, up, score, url, text: note, reason: String(args.reason || '') });
            if (q?.ok === true) rr = { ok: true, via: 'qq', messageId: q.messageId || q.result?.messageId || undefined };
            else rr = { ok: false, via: 'qq', error: q?.error || 'qq_send_failed', ambiguous: q?.ambiguous === true };
          } catch (error) {
            rr = { ok: false, via: 'qq', error: String(error?.message || error) };
          }
        }
        if ((!rr || (!rr.ok && !rr.ambiguous)) && (channel === 'auto' || channel === 'bili_dm')) {
          if (!cfg.actions.dm?.enabled) rr = { ok: false, via: 'bili_dm', code: 'BILI_ACTION_DISABLED', error: '私信动作已关闭（actions.dm.enabled=false）' };
          else {
            const dm = await bili_share_video({ bvid, via: 'dm', comment: note, score, title });
            rr = dm.ok ? { ok: true, via: 'bili_dm', msgKey: dm.msgKey } : { ok: false, via: 'bili_dm', code: dm.code, error: dm.error };
          }
        }
        if (!rr) rr = { ok: false, error: '没有可用的主人推荐通道（QQ 未就绪且 B站私信不可用）' };
        res.owner = { attempted: true, ...rr };
        rec.actions.owner = rr.ok
          ? { status: 'ok', at, via: rr.via, msgKey: rr.msgKey || rr.messageId }
          : rr.ambiguous
            ? { status: 'unknown', at, via: rr.via, code: rr.code, error: rr.error }
            : { status: 'failed', at, via: rr.via, code: rr.code, error: rr.error };
        commit();
      }
    }

    // 3) 超过最高线：发一条 B 站动态推荐（带视频链接）
    if (tiers.dynamic) {
      if (cfg.reward.dynamicEnabled === false) res.dynamic = { skipped: true, reason: 'disabled' };
      else if (rec.actions.dynamic?.status === 'ok' || rec.actions.dynamic?.status === 'unknown') res.dynamic = { skipped: true, reason: 'already_rewarded', dynId: rec.actions.dynamic.dynId };
      else if (!cfg.actions.dynamicPost?.enabled) res.dynamic = { skipped: true, reason: 'action_disabled' };
      else {
        const fallback = `这个视频看完直接摇尾巴！我给它 ${score}/20 分，真的很想推荐给大家～`;
        const raw = String(args.dynamicText ?? args.dynamic ?? args.reason ?? '').trim() || fallback;
        const maxChars = Math.max(10, cfg.actions.dynamicPost.maxChars - url.length - 1);
        const text = raw.slice(0, maxChars);
        const r = await bili_dynamic_post({ text, bvid, title });
        res.dynamic = r.ok ? { attempted: true, ok: true, dynId: r.dynId, url: r.url, text, report: r.report || null } : { attempted: true, ok: false, code: r.code, error: r.error };
        const ambiguous = !r.ok && (r.ambiguous === true || r.outcome === 'unknown');
        rec.actions.dynamic = { status: r.ok ? 'ok' : ambiguous ? 'unknown' : 'failed', at, dynId: r.ok ? r.dynId : undefined, code: r.ok ? undefined : r.code, error: r.ok ? undefined : r.error };
        commit();
      }
    }
    return res;
  }

  // ── 私信 ─────────────────────────────────────────────────────────────

  async function bili_dm_send(args = {}) {
    if (!cfg.enabled) return disabledError();
    if (!cfg.actions.dm.enabled) return fail('BILI_ACTION_DISABLED', '私信动作已关闭（actions.dm.enabled=false，默认关）');
    const toMid = String(args.toMid ?? args.to ?? '').trim();
    const message = String(args.message ?? args.text ?? '').trim();
    if (!/^\d+$/.test(toMid)) return fail('BILI_INVALID_MID', '收信人 mid 必须是数字');
    if (!message) return fail('BILI_EMPTY_TEXT', '私信内容不能为空');
    const ownerMid = cfg.owner.mid;
    const isOwner = Boolean(ownerMid) && toMid === ownerMid;
    if (!isOwner) {
      if (!cfg.actions.dm.allowStrangers) {
        return fail('BILI_DM_STRANGER_DISABLED', '陌生人私信通道未开启（actions.dm.allowStrangers=false）；默认只能发给主人');
      }
      if (message.length > cfg.actions.dm.strangerMaxChars) {
        return fail('BILI_TEXT_TOO_LONG', `回陌生人的私信太长（${message.length} > ${cfg.actions.dm.strangerMaxChars} 字）`, { length: message.length, limit: cfg.actions.dm.strangerMaxChars });
      }
    } else if (message.length > cfg.actions.dm.maxChars) {
      return fail('BILI_TEXT_TOO_LONG', `私信太长（${message.length} > ${cfg.actions.dm.maxChars} 字）`, { length: message.length, limit: cfg.actions.dm.maxChars });
    }
    if (!ownerMid && cfg.actions.dm.onlyOwner && !cfg.actions.dm.allowStrangers) {
      return fail('BILI_OWNER_NOT_CONFIGURED', '未配置 owner.mid，不知道私信该发给谁');
    }
    const at = nowMsOf(now);
    const date = dateKey(at, tz);
    const qb = quotaCheck('dm', date, { target: toMid, ownerMid });
    if (qb) return qb;
    if (cfg.dryRun) {
      return dry('bili_dm_send', { toMid, kind: isOwner ? 'owner' : 'stranger', message, chars: message.length, quotaKind: 'dm' });
    }
    if (isOwner) {
      if (cfg.actions.dm.requireMutual) {
        const rel = await api.relation(toMid);
        if (!rel.ok) return { ...failureResult(rel, 'bili_dm_send'), stage: 'relation' };
        if (!rel.mutual) return fail('BILI_DM_NOT_MUTUAL', '和主人不是互关关系，私信发不出去（actions.dm.requireMutual=true）');
      }
    } else {
      // 陌生人通道：只能“回”，不能主动发 —— 会话最后一条必须是对方说的
      const sess = await api.sessions();
      if (!sess.ok) return { ...failureResult(sess, 'bili_dm_send'), stage: 'sessions' };
      const mine = api.selfMid() || '';
      const conv = sess.list.find((s) => s.talkerId === toMid);
      const last = conv?.lastMsg;
      const lastFromThem = Boolean(last) && String(last.senderUid) === toMid && !(mine && toMid === mine);
      if (!conv || !lastFromThem) {
        return fail('BILI_DM_NOT_REPLY', '陌生人通道只能回复：对方还没有先找你，或最后一条是你自己发的');
      }
    }
    const r = await api.sendDm({ toMid, text: message });
    const outcome = r.ok ? 'ok' : (isWriteResultAmbiguous(r) ? 'unknown' : 'failed');
    const memoryReport = report({
      actionType: 'bili_dm_send', sceneKey: sceneKeyForDm(toMid),
      content: `【B站私信】${isOwner ? '给主人' : `给 ${toMid}`}：「${clip(message, 140)}」`, outcome,
      resultRef: r.ok ? (r.msgKey || '') : '', error: r.ok ? '' : r.error,
      target: { type: 'dm', toMid, kind: isOwner ? 'owner' : 'stranger' }, targetRef: toMid, targetName: isOwner ? (cfg.owner.name || '主人') : toMid,
      payload: { toMid, kind: isOwner ? 'owner' : 'stranger', chars: message.length, code: r.code }, at,
      // 私信是隐私内容：只记 self_actions，不造 L0 回执/摘要
      receipt: null,
    });
    if (!r.ok) return { ...failureResult(r, 'bili_dm_send', { outcome }), memory: memoryReport };
    const st = store.ensure();
    recordQuota(st, date, 'dm', { target: toMid, ownerMid });
    store.saveSafe();
    return { ok: true, toMid, kind: isOwner ? 'owner' : 'stranger', msgKey: r.msgKey, senderUid: r.senderUid, memory: memoryReport };
  }

  async function bili_billing() {
    if (!billing) return { ok: true, billing: { enabled: false, tracked: false, note: '未注入计费模块（独立工具调用不计费）' } };
    let out;
    try { out = await billing.check(); }
    catch (error) { return { ok: false, code: 'BILI_BILLING_ERROR', error: String(error?.message || error) }; }
    return { ok: true, billing: out?.summary || billing.summary(), canWatch: out?.canWatch !== false, ...(out?.error ? { error: out.error } : {}) };
  }

  async function bili_cli(args = {}) {
    if (!engine || typeof engine.run !== 'function') {
      return fail('BILI_ENGINE_UNAVAILABLE', 'B 站引擎未初始化');
    }
    const command = String(args.command ?? args.cmd ?? '').trim();
    if (!command) return fail('BILI_BAD_ARGS', 'bili_cli 需要 command 参数');
    const LEGACY_RETIRED = new Set(['daily', 'gamefeed', 'score', 'share-dynamic', 'night']);
    if (LEGACY_RETIRED.has(command)) {
      return fail('BILI_LEGACY_RETIRED', `旧的定时动态/固定评分命令 ${command} 已下线：看视频请用 bili_watch 的四维 ratings 评分，系统会按分数自动评论/推荐/发动态。`);
    }
    const rawArgs = args.args ?? args.argv ?? [];
    const timeoutMs = args.timeoutMs ?? args.timeout_ms;
    return engine.run(command, rawArgs, { timeoutMs });
  }

  function bili_view_image(args = {}) {
    const raw = String(args.path ?? args.file ?? '').trim();
    if (!raw) return fail('BILI_IMAGE_PATH_REQUIRED', '需要图片路径 path');
    let real;
    try { real = fs.realpathSync(path.resolve(raw)); }
    catch { return fail('BILI_IMAGE_NOT_FOUND', `图片不存在：${raw}`); }
    const roots = [
      path.resolve(baseDir, 'shots'),
      path.resolve(cfg.stateDir),
      path.resolve(baseDir, 'state', 'bili'),
      ...(String(cfg.shots?.dir || '').trim()
        ? [path.isAbsolute(cfg.shots.dir) ? cfg.shots.dir : path.resolve(baseDir, cfg.shots.dir)]
        : []),
    ];
    const allowed = roots.some((root) => {
      try {
        const rr = fs.realpathSync(root);
        return real === rr || real.startsWith(`${rr}${path.sep}`);
      } catch { return false; }
    });
    if (!allowed) return fail('BILI_IMAGE_FORBIDDEN', '只允许读取 whale-core B站 shots / state 目录内的文件');
    let st;
    try { st = fs.statSync(real); } catch (e) { return fail('BILI_IMAGE_NOT_FOUND', String(e?.message || e)); }
    if (!st.isFile()) return fail('BILI_IMAGE_NOT_FILE', '不是普通文件');
    if (st.size > 8 * 1024 * 1024) return fail('BILI_IMAGE_TOO_LARGE', '图片超过 8MB');
    let buf;
    try { buf = fs.readFileSync(real); } catch (e) { return fail('BILI_IMAGE_READ_FAILED', String(e?.message || e)); }
    let mimeType = '';
    if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) mimeType = 'image/png';
    else if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) mimeType = 'image/jpeg';
    else if (buf.length >= 6 && buf.subarray(0, 6).toString('ascii').startsWith('GIF8')) mimeType = 'image/gif';
    else if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') mimeType = 'image/webp';
    if (!mimeType) return fail('BILI_IMAGE_UNSUPPORTED', '只支持 PNG/JPEG/GIF/WebP 图片');
    return { ok: true, path: real, mimeType, size: st.size, data: buf.toString('base64') };
  }

  // ── 分发 ─────────────────────────────────────────────────────────────

  const table = {
    bili_search, bili_video_info, bili_comments, bili_watch,
    bili_comment, bili_reply_comment, bili_delete_comment,
    bili_like, bili_coin, bili_favorite,
    bili_dynamic_post, bili_share_video, bili_dm_send,
    bili_me, bili_credentials_status, bili_billing, bili_cli, bili_view_image,
  };

  async function execute(name, args = {}) {
    const key = String(name ?? '').trim();
    const fn = table[key];
    if (!fn) return fail('BILI_UNKNOWN_TOOL', `未知 B站工具：${key}`, { available: [...BILI_TOOL_NAMES] });
    try {
      // 计费闸：达到每日上限后，除本地状态查询外的 B站工具全部拒绝；同步用量时也可能取消当前回合。
      if (cfg.enabled === true && billing && key !== 'bili_credentials_status' && key !== 'bili_billing') {
        const bill = await billing.check();
        if (!bill.canWatch) {
          return fail(bill.reason === 'usage_unavailable' ? 'BILI_BUDGET_CHECK_FAILED' : 'BILI_BUDGET_EXCEEDED',
            bill.reason === 'usage_unavailable' ? '暂时无法确认 B 站计费用量，预算闸先阻止继续使用。' : '今天的 B 站花费已达到上限，今天不再看了。',
            { billing: bill.summary, reason: bill.reason || 'daily_limit' });
        }
      }
      return await fn(args && typeof args === 'object' ? args : {});
    } catch (error) {
      logFn(`[bili] 工具 ${key} 执行异常：${error?.message ?? error}`);
      return fail('BILI_TOOL_ERROR', `工具执行异常：${String(error?.message ?? error).slice(0, 200)}`);
    }
  }

  return {
    ...table,
    execute,
    names: () => [...BILI_TOOL_NAMES],
    specs: BILI_TOOL_SPECS,
    config: cfg,
    api,
    engine,
    store,
    memoryPort,
    billing,
    routine,
    preferences: prefService,
    status: () => ({
      enabled: cfg.enabled, dryRun: cfg.dryRun, timeZone: tz, localTime: localClock(now(), tz),
      credentials: api.status(), ledger: store.status(),
      quota: (() => { store.ensure(); return quotaSnapshot(cfg, store.get(), dateKey(now(), tz), { ownerMid: cfg.owner.mid }); })(),
      memory: { enabled: cfg.memory.enabled, port: Boolean(memoryPort), hasAddManual: Boolean(memoryPort?.hasAddManual) },
      billing: billing ? billing.summary() : null,
      routine: routine ? routine.status(nowMsOf(now)) : null,
    }),
  };
}

/** 便捷函数：每次调用按 config 构建临时 biliTools 并执行一个工具（无状态，适合简单脚本）。 */
export async function executeBiliTool(name, args = {}, options = {}) {
  const tools = createBiliTools(options);
  return tools.execute(name, args);
}

export function loadToolsConfig(opts = {}) {
  return loadBiliConfig(opts);
}

export { biliActionType };
export default createBiliTools;
