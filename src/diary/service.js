// 日记服务（whale-core-diary.md v1.0）：只读素材 → 调 LLM → 原子写 TXT。
// 边界：不写任何记忆库、不进记忆检索、不进对话提示词、不发任何平台；只写日记目录下的 TXT 与 runs.jsonl。
import nodeFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeDiarySettings } from './defaults.js';
import { DEFAULT_DATA_DIR } from '../paths.js';
import { formatDateTime } from '../util.js';
import {
  PROMPT_VERSION,
  buildDiaryPrompt,
  buildContinuationPrompt,
  isTruncatedOutput,
  joinContinuedText,
} from './prompt.js';
import {
  addDays,
  isValidDateKey,
  nextScheduledMs,
  parseDateKey,
  scheduledMsForDate,
  todayInZone,
} from './time.js';

const DATE_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.txt$/;
const TRIGGERS = new Set(['schedule', 'catchup', 'manual']);

// ── 小工具 ────────────────────────────────────────────────────────────────

function toMs(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const t = Date.parse(value);
    if (Number.isFinite(t)) return t;
  }
  return Date.now();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stepError(reason, message) {
  const err = new Error(message);
  err.diaryReason = reason;
  return err;
}

/** 展开 ~ / %VAR% / $VAR%；不改磁盘，只做字符串展开。 */
function expandDirText(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return '';
  if (s === '~') s = os.homedir();
  else if (/^~[\\/]/.test(s)) s = path.join(os.homedir(), s.slice(2));
  s = s.replace(/%([^%]+)%/g, (whole, name) => (process.env[name] !== undefined ? process.env[name] : whole));
  s = s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (whole, a, b) => {
    const name = a || b;
    return process.env[name] !== undefined ? process.env[name] : whole;
  });
  return s;
}

function validateDirText(dir) {
  if (!dir) throw new Error('日记目录为空');
  if (dir.includes('\0')) throw new Error('日记目录包含非法字符（NUL）');
  if (/[<>"|?*]/.test(dir)) throw new Error(`日记目录包含非法字符：${dir}`);
  // 允许 Windows 盘符前缀（C:\...），其余位置不允许冒号
  if (dir.replace(/^[A-Za-z]:/, '').includes(':')) throw new Error(`日记目录包含非法字符（:）：${dir}`);
  return dir;
}

function normalizeMaterialsText(raw) {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'string') return raw.trim();
  if (typeof raw === 'object') {
    const t = raw.text ?? raw.materials ?? '';
    return typeof t === 'string' ? t.trim() : (t == null ? '' : String(t).trim());
  }
  return String(raw).trim();
}

function normalizeLlmText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .map((item) => normalizeLlmText(typeof item === 'object' && item !== null ? (item.text ?? item.content ?? '') : item))
      .join('');
  }
  if (value && typeof value === 'object') return normalizeLlmText(value.text ?? value.content ?? '');
  return value == null ? '' : String(value);
}

function pickNumber(...values) {
  for (const v of values) {
    if (v === null || v === undefined || v === '') continue;
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function extractUsage(res) {
  const u = res?.usage ?? res?.tokens ?? null;
  if (!u || typeof u !== 'object') return null;
  return {
    in: pickNumber(u.inputTokens, u.input_tokens, u.promptTokens, u.prompt_tokens, u.input),
    out: pickNumber(u.outputTokens, u.output_tokens, u.completionTokens, u.completion_tokens, u.output),
  };
}

/**
 * 素材包超长截断（保留头部、末尾注明截断信息），结果长度（含注明）≤ maxChars。
 * 导出以便测试与集成层复用。
 */
export function clipMaterials(text, maxChars) {
  const s = String(text ?? '').trim();
  const max = Number(maxChars);
  if (!s) return { text: '', truncated: false, originalChars: 0 };
  if (!Number.isFinite(max) || max <= 0 || s.length <= max) {
    return { text: s, truncated: false, originalChars: s.length };
  }
  const limit = Math.trunc(max);
  const note = `\n\n…（素材包超过上限，已截断；原文 ${s.length} 字，上限 ${limit} 字）`;
  const budget = limit - note.length;
  if (budget < 16) return { text: s.slice(0, limit), truncated: true, originalChars: s.length };
  let body = s.slice(0, budget);
  const nl = body.lastIndexOf('\n');
  if (nl > budget * 0.6) body = body.slice(0, nl);
  return { text: `${body.replace(/\s+$/, '')}${note}`, truncated: true, originalChars: s.length };
}

// ── 工厂 ──────────────────────────────────────────────────────────────────

/**
 * 创建日记服务。
 * @param {object} deps
 * @param {object} [deps.config] 完整配置对象；服务每次调用实时读取 config.diary（用 DIARY_DEFAULTS 兜底）
 * @param {{diaryDir?: string}} [deps.paths] 路径表；至少含 diaryDir（config.diary.dir 非空时优先用配置）
 * @param {(() => number|Date)|number|Date} [deps.now] 可注入时钟（测试用）
 * @param {{complete: Function}} [deps.llm] LLM adapter
 * @param {{forDate: Function}|Function} [deps.materials] 当天素材 provider
 * @param {Function} [deps.persona] 人格 provider：({includeGrowth,dateStr,timeZone}) => {name?,core,growth?}|string
 * @param {Function} [deps.getPersonaText] 简化人格 provider（可选，返回 core 文本）
 * @param {object} [deps.logger] 可选日志器（debug/info/warn/error）
 * @param {object} [deps.fs] 可选 fs 注入（默认 node:fs）
 * @param {number} [deps.retryDelayMs] LLM 重试退避基数（毫秒，默认 250）
 * @param {string} [deps.promptVersion]
 */
export function createDiaryService(deps = {}) {
  const {
    config = {},
    paths = {},
    now: nowSource,
    llm,
    materials,
    persona,
    getPersonaText,
    logger,
    fs: fsImpl = nodeFs,
    retryDelayMs = 250,
    promptVersion = PROMPT_VERSION,
  } = deps || {};

  const fsi = fsImpl || nodeFs;
  const fsp = fsi.promises || fsi;

  // 运行态
  const locks = new Map(); // dateStr -> Promise（同一日期串行，防重入）
  let timer = null;
  let schedulerRunning = false;
  let schedulerEpoch = 0;
  let schedulerEnabledState = false;
  let taskChain = Promise.resolve();

  function log(level, message) {
    const fn = logger && typeof logger[level] === 'function' ? logger[level] : null;
    if (!fn) return;
    try {
      fn.call(logger, `[diary] ${message}`);
    } catch {
      // 日志失败不影响主流程
    }
  }

  function settings() {
    const raw = config && typeof config === 'object' ? config.diary : undefined;
    return normalizeDiarySettings(raw ?? {});
  }

  function resolveNow(explicit) {
    const source = explicit !== undefined ? explicit : nowSource;
    if (typeof source === 'function') return toMs(source());
    if (source !== undefined && source !== null) return toMs(source);
    return Date.now();
  }

  // ── 路径与文件 ────────────────────────────────────────────────────────

  function getDir() {
    const s = settings();
    const raw = s.dir || (paths && paths.diaryDir) || '';
    const expanded = expandDirText(raw);
    const fallback = expanded || path.join(DEFAULT_DATA_DIR, 'diary');
    return validateDirText(path.resolve(fallback));
  }

  function getDiaryPath(dateStr) {
    parseDateKey(dateStr);
    return path.join(getDir(), `${dateStr}.txt`);
  }

  function getRunsPath() {
    return path.join(getDir(), 'runs.jsonl');
  }

  async function fileExists(filePath) {
    try {
      await fsp.access(filePath);
      return true;
    } catch {
      return false;
    }
  }

  async function atomicWrite(filePath, content) {
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp`;
    try {
      await fsp.writeFile(tmp, content, { encoding: 'utf8' });
      await fsp.rename(tmp, filePath);
    } catch (e) {
      try { await fsp.unlink(tmp); } catch { /* 临时文件可能还没创建 */ }
      throw e;
    }
  }

  async function appendRun(run) {
    try {
      const file = getRunsPath();
      await fsp.appendFile(file, `${JSON.stringify(run)}\n`, 'utf8');
    } catch (e) {
      log('warn', `写入 runs.jsonl 失败：${e?.message || e}`);
    }
  }

  // ── 素材 / 人格 / 模型 ────────────────────────────────────────────────

  function fetchMaterials(dateStr, s) {
    const arg = {
      timeZone: s.timeZone,
      maxChars: s.dayMaterialsMaxChars,
    };
    if (typeof materials === 'function') return materials(dateStr, arg);
    if (materials && typeof materials.forDate === 'function') return materials.forDate(dateStr, arg);
    return '';
  }

  async function loadPersona(s, dateStr, includeGrowth) {
    const arg = { includeGrowth: Boolean(includeGrowth), dateStr, timeZone: s.timeZone };
    let res;
    if (typeof persona === 'function') res = await persona(arg);
    else if (typeof getPersonaText === 'function') res = await getPersonaText(arg);
    if (res === null || res === undefined) return { name: '', core: '', growth: '' };
    if (typeof res === 'string') return { name: '', core: res.trim(), growth: '' };
    if (typeof res !== 'object') return { name: '', core: String(res).trim(), growth: '' };
    return {
      name: String(res.name ?? res.roleName ?? '').trim(),
      core: normalizeLlmText(res.core ?? res.corePersona ?? res.persona ?? res.text ?? '').trim(),
      growth: includeGrowth ? normalizeLlmText(res.growth ?? res.growthText ?? '').trim() : '',
    };
  }

  async function callLlmOnce(payload) {
    if (!llm || typeof llm.complete !== 'function') throw new Error('未注入可用的 llm.complete');
    const res = await llm.complete(payload);
    if (typeof res === 'string') return { text: res, finishReason: '', usage: null, model: '', provider: '' };
    if (!res || typeof res !== 'object') return { text: '', finishReason: '', usage: null, model: '', provider: '' };
    const text = normalizeLlmText(res.text ?? res.content ?? '');
    const finishReason = res.finishReason ?? res.finish_reason ?? res.stopReason ?? res.stop_reason ?? '';
    const model = String(res.model ?? res.modelId ?? res.model_id ?? '').trim();
    const provider = String(res.provider ?? res.providerId ?? res.provider_id ?? '').trim();
    return { text, finishReason: String(finishReason ?? ''), usage: extractUsage(res), model, provider };
  }

  async function completeWithRetry(payload, s) {
    const retries = Math.max(0, Number(s.retries) || 0);
    const attempts = 1 + retries;
    let lastErr = null;
    for (let i = 1; i <= attempts; i += 1) {
      try {
        const r = await callLlmOnce(payload);
        if (!String(r.text ?? '').trim()) throw new Error('模型返回了空内容');
        return r;
      } catch (e) {
        lastErr = e;
        if (i < attempts) {
          log('warn', `模型调用失败（第 ${i}/${attempts} 次）：${e?.message || e}`);
          const delay = Number(retryDelayMs) || 0;
          if (delay > 0) await sleep(delay * i);
        }
      }
    }
    throw lastErr || new Error('模型调用失败');
  }

  function makeCallParams(prompt, s) {
    const params = {
      system: prompt.system,
      messages: prompt.messages,
      temperature: s.temperature,
    };
    if (s.maxTokens > 0) params.maxTokens = s.maxTokens;
    if (s.model) params.model = s.model;
    if (s.provider) params.provider = s.provider;
    return params;
  }

  // ── 生成单日日记 ──────────────────────────────────────────────────────

  async function generateInner(dateStr, { force, trigger, nowOpt }) {
    const s = settings();
    const startedMs = resolveNow(nowOpt);
    const startedAt = new Date(startedMs).toISOString();
    // 真实的写作时刻与目标日期可能不是同一天（补写、跨午夜补跑、手动写过去）。
    // 提示词必须如实告知真实时刻；只有目标日=真实当天时才注入“当前”成长层，
    // 否则会把今天的心情/成长当成那一天的自己。
    const actualDate = todayInZone(startedMs, s.timeZone);
    const actualNow = formatDateTime(startedMs, s.timeZone);
    const isToday = dateStr === actualDate;
    const includeGrowthToday = Boolean(s.includeGrowth && isToday);
    const trig = TRIGGERS.has(trigger) ? trigger : 'manual';
    // 生成/续写可能耗时数十秒；durationMs 必须用单调时钟量真实耗时，
    // 不能复用注入的 nowOpt（手动生成/补写会传固定时间戳，否则恒为 0）。
    const durationStart = performance.now();
    let usedModel = s.model || '';
    let usedProvider = s.provider || '';

    let filePath;
    try {
      filePath = getDiaryPath(dateStr);
    } catch (e) {
      const msg = e?.message || String(e);
      log('error', `日记目录不可用：${msg}`);
      return {
        ok: false, status: 'failed', skipped: false, reason: 'invalid_dir', error: msg,
        path: null, chars: 0, continued: 0, truncated: false, runs: [],
      };
    }

    if (!s.enabled) {
      return {
        ok: false, status: 'disabled', skipped: true, reason: 'disabled',
        path: filePath, chars: 0, continued: 0, truncated: false, runs: [],
      };
    }

    try {
      await fsp.mkdir(path.dirname(filePath), { recursive: true });
    } catch (e) {
      const msg = `创建日记目录失败：${e?.message || e}`;
      log('error', msg);
      return {
        ok: false, status: 'failed', skipped: false, reason: 'fs_error', error: msg,
        path: filePath, chars: 0, continued: 0, truncated: false, runs: [],
      };
    }

    const recordAndReturn = async (extra) => {
      const durationMs = Math.max(0, Math.round(performance.now() - durationStart));
      const finishedMs = startedMs + durationMs;
      const status = extra.status;
      const ok = status !== 'failed';
      const run = {
        at: new Date(finishedMs).toISOString(),
        date: dateStr,
        dateKey: dateStr,
        startedAt,
        finishedAt: new Date(finishedMs).toISOString(),
        trigger: trig,
        model: extra.model || usedModel || '',
        promptVersion,
        chars: extra.chars ?? 0,
        continued: extra.continued ?? 0,
        truncated: Boolean(extra.truncated),
        tokensIn: extra.tokensIn ?? null,
        tokensOut: extra.tokensOut ?? null,
        durationMs,
        status,
        ok,
        skipped: status === 'skipped_exists' || status === 'skipped_empty',
        filePath,
      };
      const runProvider = extra.provider || usedProvider || '';
      if (runProvider) run.provider = runProvider;
      if (extra.finishReason) run.finishReason = extra.finishReason;
      if (extra.reason) run.reason = extra.reason;
      if (extra.error) run.error = String(extra.error);

      await appendRun(run);

      const result = {
        ok: run.ok,
        status: run.status,
        skipped: run.skipped,
        path: filePath,
        chars: run.chars,
        continued: run.continued,
        truncated: run.truncated,
        model: run.model,
        promptVersion,
        durationMs: run.durationMs,
        run,
        runs: [run],
      };
      if (run.reason) result.reason = run.reason;
      if (run.finishReason) result.finishReason = run.finishReason;
      if (run.error) result.error = run.error;
      return result;
    };

    const usage = { in: null, out: null };
    const addUsage = (u) => {
      if (!u) return;
      if (u.in !== null && u.in !== undefined) usage.in = (usage.in ?? 0) + u.in;
      if (u.out !== null && u.out !== undefined) usage.out = (usage.out ?? 0) + u.out;
    };

    try {
      const exists = await fileExists(filePath);
      // 同名文件已存在且不是强制重生成时：默认跳过；只有显式 overwrite 才整篇覆盖。
      // 不再支持 append——同一日期追加第二篇生成稿，正是旧日记前后重复、互相矛盾的来源。
      if (exists && !force) {
        if (s.onExists === 'skip') {
          return await recordAndReturn({ status: 'skipped_exists', reason: 'exists' });
        }
      }

      // ① 当天素材（只读）
      let rawMat;
      try {
        rawMat = await fetchMaterials(dateStr, s);
      } catch (e) {
        throw stepError('materials_error', `读取当天素材失败：${e?.message || e}`);
      }
      const materialsRaw = normalizeMaterialsText(rawMat);
      const clipped = clipMaterials(materialsRaw, s.dayMaterialsMaxChars);
      const quiet = clipped.text.length === 0;

      // 空日且不允许写空日 → 跳过，不调模型
      if (quiet && !s.writeEmptyDay) {
        return await recordAndReturn({ status: 'skipped_empty', reason: 'empty' });
      }

      // ② 人格（核心人格 + 可选成长层）
      let pdata;
      try {
        pdata = await loadPersona(s, dateStr, includeGrowthToday);
      } catch (e) {
        throw stepError('persona_error', `读取人格失败：${e?.message || e}`);
      }
      // 人格卡是日记口吻的来源：没有卡宁可不写，也不生成通用 AI 助手腔的“日记”。
      if (!String(pdata.core || '').trim()) {
        throw stepError('persona_error', '人格卡为空，拒绝生成没有口吻的日记');
      }

      // ③ 构造提示词并调用模型
      const promptArgs = {
        dateStr,
        time: s.time,
        timeZone: s.timeZone,
        roleName: pdata.name,
        corePersona: pdata.core,
        growth: pdata.growth,
        includeGrowth: includeGrowthToday,
        actualNow,
        isBackfill: !isToday,
        materialsText: clipped.text,
        quiet,
      };

      let first;
      try {
        first = await completeWithRetry(makeCallParams(buildDiaryPrompt(promptArgs), s), s);
      } catch (e) {
        throw stepError('llm_error', `模型调用失败：${e?.message || e}`);
      }
      if (first.model) usedModel = first.model;
      if (first.provider) usedProvider = first.provider;
      addUsage(first.usage);

      let accumulated = first.text.trim();
      let lastFinishReason = first.finishReason;
      let truncated = isTruncatedOutput(first.text, first.finishReason);
      let continued = 0;
      const maxContinue = s.continueOnTruncate ? Math.max(0, s.continueMaxTimes) : 0;

      while (truncated && continued < maxContinue) {
        continued += 1;
        let r;
        try {
          const contPrompt = buildContinuationPrompt({
            ...promptArgs,
            writtenText: accumulated,
            attempt: continued,
            maxAttempts: maxContinue,
          });
          r = await completeWithRetry(makeCallParams(contPrompt, s), s);
        } catch (e) {
          // 续写失败视为整次生成失败：不写半截文件（旧文件保持原样）
          throw stepError('llm_error', `模型续写失败（第 ${continued} 次）：${e?.message || e}`);
        }
        if (r.model) usedModel = r.model;
        if (r.provider) usedProvider = r.provider;
        addUsage(r.usage);
        const piece = r.text.trim();
        accumulated = joinContinuedText(accumulated, piece);
        lastFinishReason = r.finishReason;
        truncated = isTruncatedOutput(piece, r.finishReason);
      }

      const finalText = accumulated.trim();
      if (!finalText) throw stepError('empty_output', '模型返回了空内容');

      const content = finalText;

      // ④ 原子写：先写同目录 .tmp，再 rename
      try {
        await atomicWrite(filePath, content);
      } catch (e) {
        throw stepError('fs_error', `写入日记文件失败：${e?.message || e}`);
      }

      log('info', `已写 ${dateStr} 日记（${content.length} 字${continued ? `，续写 ${continued} 次` : ''}${truncated ? '，仍被截断' : ''}）`);

      return await recordAndReturn({
        status: 'ok',
        chars: content.length,
        continued,
        truncated,
        finishReason: lastFinishReason,
        tokensIn: usage.in,
        tokensOut: usage.out,
      });
    } catch (e) {
      const msg = e?.message || String(e);
      log('error', `生成 ${dateStr} 日记失败：${msg}`);
      return await recordAndReturn({
        status: 'failed',
        reason: e?.diaryReason || 'failed',
        error: msg,
        tokensIn: usage.in,
        tokensOut: usage.out,
      });
    }
  }

  async function generateForDate(dateStr, rawOpts = {}) {
    parseDateKey(dateStr); // 非法日期直接抛错（参数错误，不是运行失败）
    const opts = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
    const force = Boolean(opts.force);
    const trigger = opts.trigger ?? 'manual';
    const nowOpt = opts.now;

    // 同一日期串行：后到的调用等前一个完成，避免并发重复写
    const prev = locks.get(dateStr) ?? Promise.resolve();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const tail = prev.then(() => gate);
    locks.set(dateStr, tail);
    await prev.catch(() => {});
    try {
      return await generateInner(dateStr, { force, trigger, nowOpt });
    } finally {
      release();
      if (locks.get(dateStr) === tail) locks.delete(dateStr);
    }
  }

  async function generateToday(rawOpts = {}) {
    const opts = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
    const s = settings();
    const ms = resolveNow(opts.now);
    const date = todayInZone(ms, s.timeZone);
    return generateForDate(date, {
      force: Boolean(opts.force),
      trigger: opts.trigger ?? 'manual',
      now: ms,
    });
  }

  function regenerate(dateStr) {
    return generateForDate(dateStr, { force: true, trigger: 'manual' });
  }

  /**
   * 补写最近 maxDays 个自然日（含当天）里缺的日记，按日期从旧到新。
   * - 只补缺的：已存在直接跳过（不调模型、不写 run）；
   * - 当天未到设定时间不补；已到时间且缺则补；
   * - maxDays=0（或 catchUp=false 且未显式传 maxDays）→ 不处理；
   * - 显式传 maxDays>0 时视作手动“补写漏掉的”，不受 catchUp=false 限制。
   */
  async function catchUp(rawOpts = {}) {
    const opts = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
    const s = settings();
    if (!s.enabled) return [];

    const explicitMax = opts.maxDays;
    let maxDays;
    if (explicitMax === undefined || explicitMax === null) {
      if (!s.catchUp) return [];
      maxDays = s.catchUpMaxDays;
    } else {
      const n = Number(explicitMax);
      maxDays = Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
    }
    if (maxDays <= 0) return [];

    const nowMs = resolveNow(opts.now);
    const today = todayInZone(nowMs, s.timeZone);
    const includeToday = opts.includeToday !== false;
    const trigger = opts.trigger === 'manual' ? 'manual' : 'catchup';

    // 窗口：today-(maxDays-1) ... today（共 maxDays 个自然日）
    const dates = [];
    for (let i = maxDays - 1; i >= 0; i -= 1) dates.push(addDays(today, -i));

    const results = [];
    for (const date of dates) {
      if (!includeToday && date === today) continue;

      if (date === today) {
        let dueMs;
        try {
          dueMs = scheduledMsForDate(today, s.time, s.timeZone);
        } catch (e) {
          results.push({ date, ok: false, status: 'failed', reason: 'time_error', error: e?.message || String(e) });
          continue;
        }
        if (nowMs < dueMs) {
          results.push({ date, ok: true, skipped: true, status: 'skipped_not_due', reason: 'not_due' });
          continue;
        }
      }

      let file;
      try {
        file = getDiaryPath(date);
      } catch (e) {
        results.push({ date, ok: false, status: 'failed', reason: 'invalid_dir', error: e?.message || String(e) });
        continue;
      }

      if (await fileExists(file)) {
        results.push({ date, ok: true, skipped: true, status: 'skipped_exists', reason: 'exists', path: file });
        continue;
      }

      const r = await generateForDate(date, { trigger, now: nowMs });
      results.push({ date, ...r });
    }
    return results;
  }

  // ── 调度（单实例、setTimeout 到下一次设定时刻）─────────────────────────

  function clearTimer() {
    if (timer !== null) {
      try { clearTimeout(timer); } catch { /* ignore */ }
      timer = null;
    }
  }

  function scheduleNext() {
    clearTimer();
    if (!schedulerRunning) return null;
    const s = settings();
    if (!s.enabled) return null;
    const nowMs = resolveNow();
    let target;
    try {
      target = nextScheduledMs(nowMs, s.time, s.timeZone);
    } catch (e) {
      log('warn', `计算下次写日记时间失败：${e?.message || e}`);
      return null;
    }
    const delay = Math.max(0, target - nowMs);
    // 记住这次排期归属的“目标日期”。即使定时器因忙碌/休眠拖到午夜后才触发，
    // 也写的仍是这个目标日的日记，不能按触发瞬间的日期写错天。
    const targetDate = todayInZone(target, s.timeZone);
    timer = setTimeout(() => {
      timer = null;
      onScheduledFire(target, targetDate);
    }, delay);
    if (timer && typeof timer.unref === 'function') timer.unref();
    return target;
  }

  function onScheduledFire(targetMs, targetDate) {
    if (!schedulerRunning) return;
    const epoch = schedulerEpoch;
    const s0 = settings();
    if (!s0.enabled) {
      scheduleNext();
      return;
    }
    // 定时器可能比目标时刻早几毫秒触发：未到点就重新排期
    const nowMs = resolveNow();
    if (!(Number(targetMs) > 0) || nowMs < targetMs) {
      scheduleNext();
      return;
    }
    const dateForRun = targetDate || todayInZone(targetMs, s0.timeZone);

    const run = enqueue(async () => {
      if (!schedulerRunning || schedulerEpoch !== epoch) return;
      const s = settings();
      if (!s.enabled) return;
      // 先补目标日之前漏掉的（窗口以计划时刻为准），再以 schedule 触发写目标日。
      if (s.catchUp) {
        try {
          await catchUp({ trigger: 'catchup', includeToday: false, now: targetMs });
        } catch (e) {
          log('warn', `定时补写过去漏掉的日记失败：${e?.message || e}`);
        }
      }
      if (!schedulerRunning || schedulerEpoch !== epoch) return;
      await generateForDate(dateForRun, { trigger: 'schedule', now: targetMs });
    });
    run.finally(() => {
      if (schedulerRunning && schedulerEpoch === epoch) scheduleNext();
    }).catch(() => { /* 已由 enqueue 记录，不产生未处理拒绝 */ });
  }

  function enqueue(task) {
    const run = taskChain.then(task, task).catch((e) => {
      log('warn', `后台任务失败：${e?.message || e}`);
    });
    taskChain = run;
    return run;
  }

  /**
   * 启动调度：排期到下一次 diary.time（按 config.diary.timeZone），并（若 catchUp 开）异步补写。
   * 不阻塞；定时器 unref()，不会阻止进程退出；重复调用无副作用。
   */
  function startScheduler() {
    if (schedulerRunning) return;
    schedulerRunning = true;
    schedulerEpoch += 1;
    const s = settings();
    schedulerEnabledState = !!s.enabled;
    if (!s.enabled) {
      log('info', '日记总开关关闭，不启动调度');
      return;
    }
    if (s.catchUp) {
      enqueue(async () => {
        if (!schedulerRunning) return;
        await catchUp({ trigger: 'catchup' });
      });
    }
    scheduleNext();
  }

  /**
   * 配置热更新后重排定时器：清除旧 timer（旧时间/旧时区/旧 epoch 的运行也失效），
   * 开着日记时按新时间重新排期；从关闭切到开启且 catchUp 开着时补一次漏写。
   */
  function refreshScheduler() {
    const s = settings();
    const wasEnabled = schedulerEnabledState;
    schedulerEnabledState = !!s.enabled;
    if (!schedulerRunning) return { ok: true, running: false, scheduled: false };
    schedulerEpoch += 1;
    clearTimer();
    if (!s.enabled) return { ok: true, running: true, scheduled: false };
    if (!wasEnabled && s.catchUp) {
      enqueue(async () => {
        if (!schedulerRunning) return;
        try { await catchUp({ trigger: 'catchup' }); } catch (e) { log('warn', `重新开启日记后的补写失败：${e?.message || e}`); }
      });
    }
    let target = null;
    try { target = scheduleNext(); } catch { target = null; }
    return { ok: true, running: true, scheduled: timer !== null, nextRunAt: target ? new Date(target).toISOString() : null };
  }

  function stop() {
    schedulerRunning = false;
    schedulerEnabledState = false;
    schedulerEpoch += 1;
    clearTimer();
  }

  // ── 查询 ──────────────────────────────────────────────────────────────

  async function readDiary(dateStr) {
    const file = getDiaryPath(dateStr);
    try {
      return await fsp.readFile(file, 'utf8');
    } catch (e) {
      if (e && e.code === 'ENOENT') return null;
      throw e;
    }
  }

  async function listDiaries() {
    const dir = getDir();
    let names;
    try {
      names = await fsp.readdir(dir);
    } catch (e) {
      if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return [];
      throw e;
    }
    const out = [];
    for (const name of names) {
      const m = DATE_FILE_RE.exec(String(name));
      if (!m || !isValidDateKey(m[1])) continue;
      const full = path.join(dir, name);
      try {
        const st = await fsp.stat(full);
        if (!st.isFile()) continue;
        out.push({ date: m[1], fileName: name, path: full, bytes: st.size, mtimeMs: st.mtimeMs });
      } catch {
        // 文件在枚举期间消失：忽略
      }
    }
    out.sort((a, b) => a.date.localeCompare(b.date));
    return out;
  }

  /** 读 runs.jsonl（不存在返回 []）；按时间顺序返回最后 limit 条。 */
  async function listRuns(rawOpts = {}) {
    const opts = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
    let file;
    try {
      file = getRunsPath();
    } catch {
      return [];
    }
    let raw;
    try {
      raw = await fsp.readFile(file, 'utf8');
    } catch (e) {
      if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return [];
      log('warn', `读取 runs.jsonl 失败：${e?.message || e}`);
      return [];
    }
    const runs = [];
    for (const line of String(raw).split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      try {
        const obj = JSON.parse(t);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) runs.push(obj);
      } catch {
        // 跳过损坏行
      }
    }
    const n = Number(opts.limit);
    if (Number.isFinite(n) && n > 0) return runs.slice(-Math.trunc(n));
    return runs;
  }

  async function getStatus() {
    const s = settings();
    const nowMs = resolveNow();

    let dir = null;
    let dirError = null;
    try {
      dir = getDir();
    } catch (e) {
      dirError = e?.message || String(e);
    }

    const runs = dir ? await listRuns() : [];
    const lastRun = runs.length ? runs[runs.length - 1] : null;
    let lastSuccess = null;
    for (let i = runs.length - 1; i >= 0; i -= 1) {
      if (runs[i].status === 'ok') { lastSuccess = runs[i]; break; }
    }

    let nextRunAt = null;
    try {
      nextRunAt = new Date(nextScheduledMs(nowMs, s.time, s.timeZone)).toISOString();
    } catch { /* ignore */ }

    return {
      enabled: s.enabled,
      running: schedulerRunning,
      scheduled: timer !== null,
      time: s.time,
      timeZone: s.timeZone,
      dir,
      dirError,
      today: todayInZone(nowMs, s.timeZone),
      nextRunAt,
      lastRun,
      lastSuccess,
      last: lastRun
        ? {
          date: lastRun.date ?? lastRun.dateKey ?? null,
          status: lastRun.status ?? null,
          ok: lastRun.ok ?? null,
          error: lastRun.error ?? null,
          at: lastRun.at ?? lastRun.finishedAt ?? null,
          chars: lastRun.chars ?? 0,
          trigger: lastRun.trigger ?? null,
        }
        : null,
      recentRuns: runs.slice(-10),
      inflightDates: [...locks.keys()],
      settings: s,
    };
  }

  return {
    // 生成
    generateForDate,
    generateToday,
    regenerate,
    catchUp,
    // 调度
    startScheduler,
    refreshScheduler,
    stop,
    // 查询
    getStatus,
    listRuns,
    getDiaryPath,
    getRunsPath,
    readDiary,
    listDiaries,
    getDir,
  };
}

export default createDiaryService;
