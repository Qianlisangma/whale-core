// 出处：移植自 dsh-qzone-agent 的 src/config.js（MIT License；原版权归 dsh-qzone-agent contributors 所有）。
// 适配：支持 whale-core 的 `config.qzone` 挂载结构，并把相对路径解析到调用方传入的数据目录。
import fs from 'node:fs';
import path from 'node:path';
import { QZONE_DEFAULTS } from './defaults.js';

export { QZONE_DEFAULTS };
export const DEFAULTS = QZONE_DEFAULTS;

export function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function cloneValue(v) {
  if (Array.isArray(v)) return v.map(cloneValue);
  if (isPlainObject(v)) {
    const out = {};
    for (const [k, val] of Object.entries(v)) out[k] = cloneValue(val);
    return out;
  }
  return v;
}

export function deepMerge(base, over) {
  if (!isPlainObject(base)) return over === undefined ? cloneValue(base) : cloneValue(over);
  const out = cloneValue(base);
  if (!isPlainObject(over)) return out;
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined) continue;
    if (isPlainObject(v) && isPlainObject(out[k])) out[k] = deepMerge(out[k], v);
    else if (Array.isArray(v)) out[k] = v.slice();
    else out[k] = v;
  }
  return out;
}

/** 把相对路径解析到 baseDir；空串保持空串。 */
function resolvePath(p, baseDir) {
  const s = String(p ?? '').trim();
  if (!s) return '';
  return path.isAbsolute(s) ? s : path.resolve(baseDir, s);
}

function asNumber(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeAuthors(value, defaultMode) {
  const src = isPlainObject(value) ? value : {};
  return {
    ...src,
    mode: String(src.mode ?? defaultMode),
    allow: Array.isArray(src.allow) ? src.allow.map((x) => String(x)) : [],
    deny: Array.isArray(src.deny) ? src.deny.map((x) => String(x)) : [],
  };
}

/**
 * 归一化 QQ 空间配置。
 * - 接受 whale-core 根配置（`{ qzone: {...} }`，此时只取 qzone 节）或直接的 qzone 配置对象。
 * - `baseDir` 应是 whale-core 数据根目录（`dataDir`）；相对 stateFile/logFile/onebotConfigPath 都相对它解析。
 */
export function normalizeConfig(raw, baseDir = process.cwd()) {
  let input = raw;
  if (input === undefined || input === null) input = {};
  if (!isPlainObject(input)) input = {};
  if (isPlainObject(input.qzone)) input = input.qzone;

  const cfg = deepMerge(QZONE_DEFAULTS, input);
  const root = path.resolve(String(baseDir || process.cwd()));

  cfg.enabled = cfg.enabled !== false;
  cfg.dryRun = cfg.dryRun === true;
  cfg.botUin = String(cfg.botUin ?? '').trim();
  cfg.ownerUin = String(cfg.ownerUin ?? '').trim();
  cfg.timeZone = String(cfg.timeZone ?? '').trim() || QZONE_DEFAULTS.timeZone;
  cfg.pollIntervalMs = Math.max(0, asNumber(cfg.pollIntervalMs, QZONE_DEFAULTS.pollIntervalMs));

  if (!isPlainObject(cfg.snowluma)) cfg.snowluma = deepMerge(QZONE_DEFAULTS.snowluma, {});
  cfg.snowluma.url = String(cfg.snowluma.url ?? '').trim();
  cfg.snowluma.token = String(cfg.snowluma.token ?? '');
  cfg.snowluma.onebotConfigPath = resolvePath(cfg.snowluma.onebotConfigPath, root);
  cfg.snowluma.actionTimeoutMs = Math.max(1000, asNumber(cfg.snowluma.actionTimeoutMs, 30000));

  if (!isPlainObject(cfg.feeds)) cfg.feeds = deepMerge(QZONE_DEFAULTS.feeds, {});
  cfg.feeds.authors = normalizeAuthors(cfg.feeds.authors, 'allowlist');
  cfg.feeds.order = isPlainObject(cfg.feeds.order) ? cfg.feeds.order : { nth: cfg.feeds.order };
  if (!Array.isArray(cfg.feeds.order.nth)) {
    cfg.feeds.order.nth = cfg.feeds.order.nth === undefined ? [1, 2, 3, 4, 5] : [cfg.feeds.order.nth];
  }

  if (!isPlainObject(cfg.replies)) cfg.replies = deepMerge(QZONE_DEFAULTS.replies, {});
  cfg.replies.authors = normalizeAuthors(cfg.replies.authors, 'all');

  if (!isPlainObject(cfg.reply)) cfg.reply = deepMerge(QZONE_DEFAULTS.reply, {});
  cfg.reply.maxChars = Math.max(1, asNumber(cfg.reply.maxChars, 60));

  if (!isPlainObject(cfg.memory)) cfg.memory = deepMerge(QZONE_DEFAULTS.memory, {});
  cfg.memory.enabled = cfg.memory.enabled !== false;
  cfg.memory.recordSkipped = cfg.memory.recordSkipped !== false;
  if (!isPlainObject(cfg.dsh)) cfg.dsh = deepMerge(QZONE_DEFAULTS.dsh, {});

  cfg.stateFile = resolvePath(cfg.stateFile || QZONE_DEFAULTS.stateFile, root);
  cfg.logFile = resolvePath(cfg.logFile || QZONE_DEFAULTS.logFile, root);
  return cfg;
}

/**
 * 读取并归一化配置。文件可以是 whale-core 根配置（含 `.qzone` 节）或独立 qzone 配置。
 * 相对路径以 `options.dataDir` / `options.baseDir` 为基准；未提供时以配置文件所在目录为基准。
 */
export function loadConfig(file, { baseDir, dataDir } = {}) {
  const configPath = path.resolve(String(file));
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    throw new Error(`读不到或解析不了配置文件 ${configPath}：${e.message}`);
  }
  const root = baseDir || dataDir || path.dirname(configPath);
  const cfg = normalizeConfig(raw, root);
  cfg.__configPath = configPath;
  return cfg;
}
