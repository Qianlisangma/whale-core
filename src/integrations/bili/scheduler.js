// B站自由作息调度器（替换旧的固定午夜窗口/定时分享/四类动态）。
//
// tick 顺序：计费同步与预算闸 → 每天“今天想不想看”骰子 → 当前作息时段 →
//            时段首次进入掷骰决定可看几条 → 有效喜好（设置+记忆）选题/排序 → 唤醒一次 B站会话。
// 工具层 bili_watch 会按同一份 routine-state 扣减本时段额度，并在评分后执行分档奖励。
import path from 'node:path';
import { normalizeBiliConfig } from './config.js';
import { createBiliTools } from './tools.js';
import { createRoutineManager } from './routine.js';
import { createBiliPreferenceService, buildEffectivePreferences, rotationRepresentatives } from './preferences.js';
import { affinityForText, matchStrength } from './scoring.js';
import { localClock, dateKey } from './time.js';

function logOf(logger, log) {
  if (typeof log === 'function') return log;
  if (typeof logger === 'function') return logger;
  return (msg) => { try { if (typeof logger?.info === 'function') logger.info(msg); else if (typeof logger?.warn === 'function') logger.warn(msg); } catch {} };
}

function normText(v) { return String(v ?? '').normalize('NFKC').toLowerCase(); }

/** 按有效喜好给候选排序：命中喜欢加分、命中讨厌剔除/靠后，再按弹幕密度轻微排序。 */
export function rankCandidates(items, profile, cfg, { seen = {}, max = 6 } = {}) {
  const out = [];
  for (const it of Array.isArray(items) ? items : []) {
    const bvid = String(it?.bvid ?? '').trim();
    const title = String(it?.title ?? '').trim();
    if (!/^BV[0-9A-Za-z]{10}$/.test(bvid) || !title || seen[bvid]) continue;
    const text = `${title} ${it?.description ?? it?.desc ?? it?.tag ?? it?.author ?? ''}`;
    const t = normText(text);
    const dislikeHit = (profile?.dislikes || []).some((d) => matchStrength(t, d.label) > 0);
    if (dislikeHit) continue;
    const aff = affinityForText(text, profile, cfg);
    const dm = Number(it?.danmaku ?? 0) || 0;
    const duration = Number(it?.duration ?? 0) || 0;
    const density = Math.log10(1 + dm / Math.max(30, duration || 30));
    out.push({
      ...it,
      bvid, title,
      affinityScore: aff.score,
      preferenceHits: aff.likeHits.map((h) => h.label),
      rankScore: Math.round((aff.score + density * 0.2) * 1000) / 1000,
    });
  }
  out.sort((a, b) => b.rankScore - a.rankScore || b.affinityScore - a.affinityScore || String(a.bvid).localeCompare(String(b.bvid)));
  return out.slice(0, Math.max(1, Number(max) || 6));
}

/** 兼容旧导出的轻量偏好表：只取显式设置（不含记忆；运行时请用有效喜好服务）。 */
export function buildPreferenceEntries(cfg) {
  const p = cfg?.preferences || {};
  const weights = p.weights || {};
  const out = [];
  const seen = new Set();
  const push = (raw, kind) => {
    const label = String(raw ?? '').trim(); if (!label) return;
    const key = label.toLowerCase(); if (seen.has(key)) return; seen.add(key);
    const w = weights[label] !== undefined ? Number(weights[label]) : (kind === 'extra' ? 0.75 : 1);
    if (Number.isFinite(w) && w > 0) out.push({ label, weight: Math.min(5, w), kind });
  };
  for (const x of Array.isArray(p.like) ? p.like : []) push(x, 'like');
  for (const x of Array.isArray(p.keywords) ? p.keywords : []) push(x, 'extra');
  return out;
}

export function scoreCandidates(items, cfg, { seen = {}, max = 5 } = {}) {
  const profile = buildEffectivePreferences({ explicit: cfg?.preferences || {}, cfg });
  return rankCandidates(items, profile, cfg, { seen, max });
}

/** 新作息唤醒提示：骰子额度 + 她的四维评分 + 分档奖励 + 预算提示。 */
export function buildBrowsePrompt({ plan, window, period, nowMs, cfg, timeZone = cfg?.timeZone || 'Asia/Shanghai', remaining = null, billing = null } = {}) {
  const clock = localClock(nowMs, timeZone);
  const p = period || window || {};
  const s = cfg.scoring;
  const lines = [];
  lines.push(`【B站·自由逛逛】现在是 ${clock}，时段 ${p.label || '当前时段'}。`);
  lines.push('这是你自己的 B 站时间：只看你真正想看的，不必为了完成数字硬看；但本时段最多只能看骰子给出的条数。');
  lines.push(`本时段骰子额度：最多 ${remaining ?? plan?.remaining ?? p.planned ?? '?'} 条（时段计划 ${p.planned ?? plan?.planned ?? '?'} 条，已看 ${p.watched ?? plan?.watched ?? 0} 条）。`);
  lines.push('');
  if (plan?.keyword) {
    lines.push(`【按你的喜好挑的候选】关键词「${plan.keyword}」（权重 ${plan.keywordWeight ?? '?'}，含设置与记忆里的主人/你自己的喜好）：`);
    const cands = Array.isArray(plan.candidates) ? plan.candidates : [];
    if (cands.length) {
      cands.forEach((c, i) => lines.push(`${i + 1}. ${c.bvid} 《${String(c.title || '').slice(0, 60)}》 UP ${String(c.author || '').slice(0, 24) || '?'} · 时长 ${c.duration || '?'}s · 弹幕 ${c.danmaku || 0} · 喜好契合 ${c.affinityScore}/20${c.preferenceHits?.length ? `（命中：${c.preferenceHits.join('、')}）` : ''}`));
    } else {
      lines.push('（这个关键词暂时没有新候选，可以自己用 bili_search 换关键词，或本轮直接结束。）');
    }
    lines.push('');
  }
  lines.push('【怎么逛】');
  lines.push('1. 先用 bili_video_info 看简介/数据；值得的用 `bili_cli` 的 video/debrief/subtitles 看内容。不要谎称看过没取得的画面或字幕。');
  lines.push('2. 看完一条，由你自己判断好不好看，并用 `bili_watch` 打四维分（每个 0~10，可小数）：');
  lines.push('   ratings: { quality: 内容质量, interest: 兴趣共鸣, emotion: 情绪价值, novelty: 新鲜感 }，再写 reason（为什么好看/不好看），可附 quote。');
  lines.push(`3. 总分 0~20 = 你的主观加权分 ${Math.round((1 - s.affinityBlend) * 100)}% + 喜好契合分 ${Math.round(s.affinityBlend * 100)}%。喜好来自设置与记忆（主人和她自己的偏好），但最终好不好看由你判断。`);
  lines.push(`4. 评分严格超过：${s.commentThreshold} → 自动评论；超过 ${s.recommendThreshold} → 私信推荐给主人；超过 ${s.dynamicThreshold} → 自动发 B 站动态推荐。可以在 bili_watch 里同时给 commentText / recommendText / dynamicText；不给就用 reason 兜底。`);
  lines.push('5. 评分、扣额度、评论、推荐、发动态由工具按规则自动执行；不要自己另发动态，也不要用旧的 daily / gamefeed / score / share-dynamic 定时命令。');
  if (plan?.profileSummary) {
    lines.push(`【当前有效喜好】喜欢：${plan.profileSummary.likes || '（暂无）'}；不喜欢：${plan.profileSummary.dislikes || '（暂无）'}`);
  }
  if (billing && billing.enabled) {
    lines.push(`【今日 B 站预算】已花 ${billing.spent} / ${billing.dailyLimit} ${billing.currency}，剩余 ${billing.remaining}；超出预算工具会拒绝继续。`);
  }
  lines.push('6. 只逛 B 站，不要在这次唤醒里回 QQ/空间；看完或额度用完直接结束。');
  return lines.join('\n');
}

export function createBiliScheduler(opts = {}) {
  const {
    config = {}, dataDir, roleDir, bili = null, tools = null, memory = null, persona = null, wake = null,
    logger = null, log = null, now = () => Date.now(), random = Math.random, fetch: fetchImpl = null,
  } = opts;
  const logFn = logOf(logger, log);
  const baseDir = path.resolve(String(dataDir || process.cwd()));
  const cfg = normalizeBiliConfig(config, { dataDir: baseDir, roleDir });
  const tz = cfg.timeZone;
  const toolset = tools || createBiliTools({ config: cfg, dataDir: baseDir, roleDir, memory, logger, log, now, fetch: fetchImpl, ...(bili ? { bili } : {}) });
  const api = bili || toolset?.api || null;
  const wakeFn = typeof wake === 'function' ? wake : (wake && typeof wake.wake === 'function' ? wake.wake.bind(wake) : null);
  const billing = opts.billing || null;
  const prefService = opts.preferences || createBiliPreferenceService({ cfg, memory, persona, now, log: logFn });
  const routine = opts.routine || createRoutineManager({ cfg, file: path.join(cfg.roleStateDir, 'routine-state.json'), now, random, log: logFn });

  let started = false;
  let timer = null;
  let startupTimer = null;
  let busy = false;
  let lastTickAt = 0;
  let lastResult = null;
  let lastPlan = null;

  function summaryLine() {
    const likes = (prefService?.resolve?.().likes || []).slice(0, 5).map((x) => x.label).join('、');
    const dislikes = (prefService?.resolve?.().dislikes || []).slice(0, 3).map((x) => x.label).join('、');
    return { likes: likes || '（暂无）', dislikes: dislikes || '（暂无）' };
  }

  async function runTick(ts) {
    if (cfg.enabled !== true) return { ok: true, skipped: true, reason: 'disabled', at: ts };
    if (cfg.routine.enabled !== true) return { ok: true, skipped: true, reason: 'routine_disabled', at: ts };
    if (billing) {
      const bill = await billing.check();
      if (!bill.canWatch) {
        return {
          ok: true, skipped: true, reason: bill.reason === 'usage_unavailable' ? 'budget_check_failed' : 'budget_exceeded',
          at: ts, billing: bill.summary, error: bill.error || undefined,
        };
      }
    }
    const daily = routine.ensureDailyDecision(ts);
    if (daily.skipped) return { ok: true, skipped: true, reason: 'daily_skip', at: ts, localTime: localClock(ts, tz), dailySkip: daily };
    const active = routine.findActivePeriod(ts);
    if (!active) return { ok: true, skipped: true, reason: 'outside_period', at: ts, localTime: localClock(ts, tz), routine: routine.status(ts) };
    const p = routine.getPeriodState(ts, { roll: true });
    if (!p) return { ok: true, skipped: true, reason: 'outside_period', at: ts, localTime: localClock(ts, tz) };
    const remaining = Math.max(0, p.planned - p.watched);
    p_common: {
      if (p.wakeStartedAt) return { ok: true, skipped: true, reason: 'period_already_woken', at: ts, period: p.label, planned: p.planned, watched: p.watched, remaining };
      if (p.planned <= 0) return { ok: true, skipped: true, reason: 'dice_zero', at: ts, period: p.label, planned: 0, watched: 0, remaining: 0 };
      if (remaining <= 0) return { ok: true, skipped: true, reason: 'quota_consumed', at: ts, period: p.label, planned: p.planned, watched: p.watched, remaining: 0 };
    }
    if (!api || typeof api.search !== 'function') return { ok: false, code: 'BILI_API_UNAVAILABLE', error: 'B站客户端未就绪', at: ts };
    let profile;
    try { profile = prefService.resolve(); } catch (e) { profile = buildEffectivePreferences({ explicit: cfg.preferences, cfg }); }
    if (!profile.likes.length) return { ok: true, skipped: true, reason: 'no_preferences', at: ts };
    // 按权重降序轮换，但同一来源组（同一槽位/同一条记忆/显式设置）只取一个代表词：
    // 防止一条喜好被拆成多个词后连续霸占多个轮换位。
    // 游标持久化在 routine-state.keywordCursor（跨时段、跨天前进），不再用时段数凑。
    const reps = rotationRepresentatives(profile.likes);
    if (!reps.length) return { ok: true, skipped: true, reason: 'no_preferences', at: ts };
    const cursor = Math.max(0, Math.round(Number(routine.state.keywordCursor) || 0));
    const keyword = reps[cursor % reps.length];
    let sr;
    try { sr = await api.search(keyword.label, { page: 1 }); } catch (e) { sr = { ok: false, code: 'BILI_SEARCH_ERROR', error: String(e?.message || e) }; }
    if (!sr?.ok) return { ok: false, code: sr?.code ?? 'BILI_SEARCH_FAILED', error: sr?.error || '搜索失败', stage: 'search', at: ts };
    let seen = {};
    try { seen = { ...(toolset.store?.ensure?.().seenVideos || {}) }; } catch {}
    const candidates = rankCandidates(sr.items, profile, cfg, { seen, max: cfg.routine.candidatesPerWake });
    const profileSummary = summaryLine();
    const plan = { kind: 'browse', keyword: keyword.label, keywordWeight: keyword.weight, candidates, profileSummary, period: p.label, planned: p.planned, watched: p.watched, remaining, at: ts };
    lastPlan = plan;
    if (!candidates.length) {
      const st = routine.state;
      if (st.periods?.[p.key]) st.periods[p.key].closedAt = ts;
      // 这个词没搜到新候选也要推进游标，否则下一个时段还会卡在同一个词上。
      st.keywordCursor = cursor + 1;
      routine.save();
      return { ok: true, skipped: true, reason: 'no_candidates', at: ts, keyword: keyword.label, period: p.label };
    }
    const billSummary = billing ? billing.summary() : null;
    const prompt = buildBrowsePrompt({ plan, period: p, nowMs: ts, cfg, timeZone: tz, remaining, billing: billSummary });
    const preset = cfg.dsh.agentPreset || cfg.agentPreset || 'whale-core-bili';
    let wakeInfo = { ok: false, planned: true };
    if (wakeFn) {
      let wr;
      try { wr = await wakeFn('bili.browse', { preset, prompt, plan, at: ts }); }
      catch (e) { return { ok: false, code: 'BILI_WAKE_FAILED', error: String(e?.message || e).slice(0, 300), at: ts, period: p.label }; }
      if (wr && wr.ok === false) return { ok: false, code: wr.code || 'BILI_WAKE_FAILED', error: wr.error || '唤醒端口未接受', at: ts, period: p.label };
      wakeInfo = { ok: true, result: wr ?? null };
    } else {
      logFn(`[bili][scheduler] 时段 ${p.label}：没有 wake 端口，仅记录计划（骰子 ${p.planned} 条）`);
    }
    const st = routine.state;
    if (!st.periods[p.key]) st.periods[p.key] = { planned: p.planned, watched: p.watched, rolledAt: ts, label: p.label, endsAt: p.endsAt };
    st.periods[p.key].wakeStartedAt = ts;
    st.lastTickAt = ts;
    st.keywordCursor = cursor + 1;
    routine.save();
    return {
      ok: true, decision: 'wake', kind: 'browse', at: ts, preset, wake: wakeInfo, plan, prompt,
      period: p.label, planned: p.planned, watched: p.watched, remaining,
      counts: { day: st.day, watchedToday: st.watchedTotal, plannedToday: routine.status(ts).periodsToday.reduce((a, x) => a + x.planned, 0) },
    };
  }

  async function tick({ now: nowArg } = {}) {
    const ts = nowArg !== undefined && nowArg !== null && Number.isFinite(Number(nowArg)) ? Number(nowArg) : Number(now());
    lastTickAt = ts;
    if (busy) return { ok: true, skipped: true, reason: 'busy', at: ts };
    busy = true;
    let result;
    try { result = await runTick(ts); }
    catch (error) { result = { ok: false, code: 'BILI_SCHEDULER_ERROR', error: String(error?.message || error).slice(0, 300), at: ts }; }
    finally { busy = false; }
    lastResult = { ...result };
    if (result?.ok && !result.skipped) { try { routine.state.lastTickAt = Math.max(Number(routine.state.lastTickAt) || 0, ts); routine.save(); } catch {} }
    return result;
  }

  function start() {
    if (started) return false;
    if (!cfg.scheduler.enabled) { logFn('[bili][scheduler] scheduler.enabled=false，未启动定时器'); return false; }
    started = true;
    const intervalMs = Math.max(5, Number(cfg.scheduler.tickSeconds) || 60) * 1000;
    timer = (opts.setIntervalFn || setInterval)(() => { void tick().catch((e) => logFn(`[bili][scheduler] tick 异常：${e?.message || e}`)); }, intervalMs);
    try { timer?.unref?.(); } catch {}
    const delay = Math.max(0, Number(cfg.scheduler.startupDelayMs) || 0);
    if (delay > 0) {
      startupTimer = setTimeoutFnSafe(() => { startupTimer = null; if (started) void tick().catch((e) => logFn(`[bili][scheduler] 启动补跑异常：${e?.message || e}`)); }, delay);
    }
    logFn(`[bili][scheduler] 自由作息已启动：每 ${intervalMs / 1000}s tick（enabled=${cfg.enabled} dryRun=${cfg.dryRun}）`);
    return true;
  }

  function setTimeoutFnSafe(fn, ms) {
    const st = (opts.setTimeoutFn || setTimeout)(fn, ms);
    try { st?.unref?.(); } catch {}
    return st;
  }

  function stop() {
    if (!started && !timer && !startupTimer) return false;
    if (timer) (opts.clearIntervalFn || clearInterval)(timer);
    if (startupTimer) (opts.clearTimeoutFn || clearTimeout)(startupTimer);
    timer = null; startupTimer = null; started = false;
    return true;
  }

  function status() {
    const ts = Number(now());
    let r = null;
    try { r = routine.status(ts); } catch {}
    let bill = null;
    try { bill = billing ? billing.summary() : null; } catch {}
    let pref = null;
    try { const p = prefService.resolve(); pref = { likes: p.likes.slice(0, 8), dislikes: p.dislikes.slice(0, 5), stats: p.stats }; } catch {}
    return {
      at: ts, enabled: cfg.enabled === true, dryRun: cfg.dryRun === true, schedulerEnabled: cfg.scheduler.enabled === true,
      started, timerActive: Boolean(timer), tickSeconds: cfg.scheduler.tickSeconds, timeZone: tz, localTime: localClock(ts, tz),
      routine: r, billing: bill, preferences: pref, lastTickAt, lastResult, lastPlan,
      placeholders: {
        commentListen: { configured: cfg.automation.commentListen, implemented: true, handledBy: 'automation' },
        dmListen: { configured: cfg.automation.dmListen, implemented: true, handledBy: 'automation' },
        liveListen: { configured: cfg.automation.liveListen, implemented: true, handledBy: 'automation' },
        dynamicsSync: { configured: cfg.automation.dynamicsSync, implemented: true, handledBy: 'automation' },
      },
    };
  }

  return { tick, start, stop, status, config: cfg, routine, preferences: prefService, api, store: toolset?.store, buildBrowsePrompt };
}

export default createBiliScheduler;
