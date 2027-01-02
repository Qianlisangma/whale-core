// 统一配置：默认值、归一化校验、读取与原子保存。
// 骨架阶段只有根级配置；各模块的设置会按阶段加进 DEFAULTS 并在此校验。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CONFIG_FILE_NAME,
  DEFAULT_BRIDGE_HOST,
  DEFAULT_BRIDGE_PORT,
  DEFAULT_ROLE_ID,
  LOG_LEVELS,
} from './constants.js';
import { resolveDataDir, validateRoleId } from './paths.js';
import { deepMerge } from './util.js';
import { MEMORY_DEFAULTS } from './memory/defaults.js';
import { PERSONA_DEFAULTS } from './persona/defaults.js';
import { DIARY_DEFAULTS } from './diary/defaults.js';
import { SELF_DEFAULTS } from './self/defaults.js';
import { OPINION_DEFAULTS } from './opinions/defaults.js';
import { QZONE_DEFAULTS } from './integrations/qzone/defaults.js';
import { QQ_DEFAULTS } from './integrations/qq/defaults.js';
import { BILI_DEFAULTS } from './integrations/bili/defaults.js';
import { WEBSEARCH_DEFAULTS } from './integrations/websearch/defaults.js';
import { STICKERS_DEFAULTS } from './integrations/stickers/defaults.js';
import { SLANG_DEFAULTS } from './integrations/slang/defaults.js';
import { VOICE_DEFAULTS } from './integrations/voice/defaults.js';
import { SNOWLUMA_DEFAULTS } from './integrations/snowluma/defaults.js';
import { PURPOSE_DEFAULTS } from './purpose/defaults.js';
import { BILLING_DEFAULTS } from './billing/pricing.js';

// qzone 默认不在 whale-core 里自动启用/真实发送；用户配置好之后在设置页打开。
const QZONE_SAFE_DEFAULTS = { ...QZONE_DEFAULTS, enabled: false };

export const DEFAULTS = Object.freeze({
  dataDir: '',
  roleId: DEFAULT_ROLE_ID,
  logLevel: 'info',
  bridge: Object.freeze({
    host: DEFAULT_BRIDGE_HOST,
    port: DEFAULT_BRIDGE_PORT,
  }),
  billing: BILLING_DEFAULTS,
  memory: MEMORY_DEFAULTS,
  persona: PERSONA_DEFAULTS,
  diary: DIARY_DEFAULTS,
  self: SELF_DEFAULTS,
  opinionBox: OPINION_DEFAULTS,
  qzone: QZONE_SAFE_DEFAULTS,
  snowluma: SNOWLUMA_DEFAULTS,
  qq: QQ_DEFAULTS,
  bili: BILI_DEFAULTS,
  webSearch: WEBSEARCH_DEFAULTS,
  stickers: STICKERS_DEFAULTS,
  slang: SLANG_DEFAULTS,
  voice: VOICE_DEFAULTS,
  purpose: PURPOSE_DEFAULTS,
});

const MODULE_DEFAULTS = [
  ['memory', MEMORY_DEFAULTS],
  ['persona', PERSONA_DEFAULTS],
  ['diary', DIARY_DEFAULTS],
  ['self', SELF_DEFAULTS],
  ['opinionBox', OPINION_DEFAULTS],
  ['qzone', QZONE_SAFE_DEFAULTS],
  ['snowluma', SNOWLUMA_DEFAULTS],
  ['qq', QQ_DEFAULTS],
  ['bili', BILI_DEFAULTS],
  ['webSearch', WEBSEARCH_DEFAULTS],
  ['stickers', STICKERS_DEFAULTS],
  ['slang', SLANG_DEFAULTS],
  ['voice', VOICE_DEFAULTS],
  ['purpose', PURPOSE_DEFAULTS],
  ['billing', BILLING_DEFAULTS],
];

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 把任意输入归一化为合法配置；未知的顶层键原样保留，方便后续模块节平滑接入。 */
export function normalizeConfig(input = {}) {
  if (input === undefined || input === null) input = {};
  if (!isPlainObject(input)) throw new ConfigError('配置必须是一个 JSON 对象');

  const raw = input;

  // dataDir：空串表示使用默认目录。
  let dataDir = '';
  if (raw.dataDir !== undefined && raw.dataDir !== null) {
    if (typeof raw.dataDir !== 'string') throw new ConfigError('dataDir 必须是字符串');
    dataDir = raw.dataDir.trim();
  }

  // roleId
  let roleId = DEFAULT_ROLE_ID;
  if (raw.roleId !== undefined && raw.roleId !== null) {
    try {
      roleId = validateRoleId(raw.roleId);
    } catch (e) {
      throw new ConfigError(e.message);
    }
  }

  // logLevel
  const logLevel = raw.logLevel === undefined || raw.logLevel === null ? DEFAULTS.logLevel : String(raw.logLevel);
  if (!LOG_LEVELS.includes(logLevel)) {
    throw new ConfigError(`logLevel 只能是 ${LOG_LEVELS.join(' / ')}`);
  }

  // bridge
  const bridgeRaw = raw.bridge === undefined || raw.bridge === null ? {} : raw.bridge;
  if (!isPlainObject(bridgeRaw)) throw new ConfigError('bridge 必须是对象');
  const host = bridgeRaw.host === undefined || bridgeRaw.host === null ? DEFAULT_BRIDGE_HOST : String(bridgeRaw.host).trim();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new ConfigError(`bridge.host 只能是本机回环地址（${[...LOOPBACK_HOSTS].join(' / ')}），当前为 ${JSON.stringify(host)}`);
  }
  const rawPort = bridgeRaw.port === undefined || bridgeRaw.port === null ? DEFAULT_BRIDGE_PORT : Number(bridgeRaw.port);
  if (!Number.isInteger(rawPort) || rawPort < 0 || rawPort > 65535) {
    throw new ConfigError(`bridge.port 必须是 0~65535 的整数，当前为 ${JSON.stringify(bridgeRaw.port)}`);
  }

  const moduleSections = {};
  for (const [name, defaults] of MODULE_DEFAULTS) {
    const value = raw[name];
    if (value !== undefined && value !== null && !isPlainObject(value)) {
      throw new ConfigError(`${name} 必须是对象`);
    }
    moduleSections[name] = deepMerge(defaults, value || {});
  }

  return {
    ...raw,
    dataDir,
    roleId,
    logLevel,
    bridge: { ...bridgeRaw, host, port: rawPort },
    ...moduleSections,
  };
}

/**
 * 读取配置。
 * 配置文件位置优先级：显式 configPath > WHALE_CORE_CONFIG > <默认数据根>/config.json。
 * 有效数据目录：显式 dataDir 参数 > WHALE_CORE_HOME > 配置 dataDir > ~/.dsh/whale-core。
 * 文件不存在时返回默认配置（exists=false），不主动写盘。
 */
export function loadConfig({ configPath, dataDir: dataDirOverride, env = process.env, home = os.homedir() } = {}) {
  const envRoot = resolveDataDir({ configDataDir: '', env, home });
  const file = configPath
    ? path.resolve(String(configPath))
    : (typeof env.WHALE_CORE_CONFIG === 'string' && env.WHALE_CORE_CONFIG.trim()
      ? path.resolve(env.WHALE_CORE_CONFIG)
      : path.join(envRoot, CONFIG_FILE_NAME));

  let raw = {};
  let exists = false;
  if (fs.existsSync(file)) {
    exists = true;
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (e) {
      throw new ConfigError(`无法读取配置文件 ${file}：${e.message}`);
    }
    try {
      raw = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch (e) {
      throw new ConfigError(`配置文件不是合法 JSON：${file}（${e.message}）`);
    }
  }

  const config = normalizeConfig(raw);
  const effectiveDataDir = dataDirOverride
    ? path.resolve(String(dataDirOverride))
    : resolveDataDir({ configDataDir: config.dataDir, env, home });

  return { config, configPath: file, exists, dataDir: effectiveDataDir };
}

/** 原子保存配置：先写同目录临时文件再替换，避免半截文件。 */
export function saveConfig(configPath, config) {
  const normalized = normalizeConfig(config);
  const file = path.resolve(String(configPath));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
  return normalized;
}
