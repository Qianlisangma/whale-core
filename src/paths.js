// 数据目录约定（独立于 DSH 配置目录）。
//
// 默认布局：
//   <root>/config.json                         统一配置
//   <root>/roles/<roleId>/memory.sqlite        角色记忆库（L0~L3 等，后续建立）
//   <root>/diary/YYYY-MM-DD.txt                日记（默认目录，可在设置里改）
//   <root>/logs/                               运行日志
//   <root>/backups/                            备份
//   <root>/state/                              运行态/工作状态等
//   <root>/cache/                              缓存（embedding 进程等）
//
// 路径优先级：
//   dataDir:    WHALE_CORE_HOME > 配置 dataDir > DEFAULT_DATA_DIR（<DSH_HOME>/whale-core）
//   配置文件:   显式 configPath > WHALE_CORE_CONFIG > <dataDir>/config.json
// 所有外部依赖路径（ffmpeg/ffprobe、ASR、语音包、SnowLuma、OneBot 配置等）均由对应配置项覆盖。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_ROLE_ID } from './constants.js';

/** 默认数据根目录：所有内部派生目录（roles/diary/logs/backups/state/cache/tools）都落在它下面。 */
export const DEFAULT_DATA_DIR = path.join(resolveDshHome(), 'whale-core');
/** SnowLuma 自动探测候选目录（可在 snowluma.dir 或 SNOWLUMA_DIR 显式覆盖）。 */
export const DEFAULT_SNOWLUMA_DIRS = Object.freeze([path.join(os.homedir(), 'SnowLuma2'), path.join(os.homedir(), 'SnowLuma')]);

export function resolveDshHome(env = process.env, home = os.homedir()) {
  return path.resolve(env.DSH_HOME || path.join(home, '.dsh'));
}

/** 解析数据根目录：WHALE_CORE_HOME > 配置 dataDir > 默认数据根目录。 */
export function resolveDataDir({ configDataDir = '', env = process.env, home = os.homedir() } = {}) {
  if (typeof env.WHALE_CORE_HOME === 'string' && env.WHALE_CORE_HOME.trim()) {
    return path.resolve(env.WHALE_CORE_HOME);
  }
  if (configDataDir && String(configDataDir).trim()) {
    return path.resolve(String(configDataDir));
  }
  return path.resolve(DEFAULT_DATA_DIR);
}

/** 角色 id 必须是可以安全拼进路径的单段名字（允许中文/字母/数字/._-）。 */
export function validateRoleId(roleId) {
  const id = String(roleId ?? '');
  if (!id || id === '.' || id === '..' || id.includes('/') || id.includes('\\') || id.includes('\0')) {
    throw new Error(`非法角色 id：${JSON.stringify(roleId)}`);
  }
  if (!/^[\p{L}\p{N}._-]{1,64}$/u.test(id)) {
    throw new Error(`角色 id 只能包含文字、数字、点、下划线和连字符（最长 64）：${JSON.stringify(roleId)}`);
  }
  return id;
}

/** 角色目录：<root>/roles/<roleId>。 */
export function roleDirFor(root, roleId) {
  return path.join(path.resolve(root), 'roles', validateRoleId(roleId));
}

/**
 * 生成完整路径表。
 * @param {object} [opts]
 * @param {string} [opts.dataDir] 已解析的数据根目录（不传则按 env/home 解析）
 * @param {string} [opts.roleId]
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @param {string} [opts.home]
 */
export function resolvePaths({ dataDir = '', roleId = DEFAULT_ROLE_ID, env = process.env, home = os.homedir() } = {}) {
  const root = dataDir ? path.resolve(String(dataDir)) : resolveDataDir({ env, home });
  const rid = validateRoleId(roleId);
  const roleDir = roleDirFor(root, rid);
  const configFile = typeof env.WHALE_CORE_CONFIG === 'string' && env.WHALE_CORE_CONFIG.trim()
    ? path.resolve(env.WHALE_CORE_CONFIG)
    : path.join(root, 'config.json');

  return {
    root,
    roleId: rid,
    config: configFile,
    rolesDir: path.join(root, 'roles'),
    roleDir,
    roleMemoryDb: path.join(roleDir, 'memory.sqlite'),
    diaryDir: path.join(root, 'diary'),
    logsDir: path.join(root, 'logs'),
    backupsDir: path.join(root, 'backups'),
    stateDir: path.join(root, 'state'),
    cacheDir: path.join(root, 'cache'),
  };
}

/** 幂等创建骨架目录（不写任何配置文件）。 */
export function ensureDataDirs(paths) {
  const dirs = [
    paths.root,
    paths.rolesDir,
    paths.roleDir,
    path.dirname(paths.roleMemoryDb),
    paths.diaryDir,
    paths.logsDir,
    paths.backupsDir,
    paths.stateDir,
    paths.cacheDir,
  ];
  for (const dir of dirs) {
    if (dir) fs.mkdirSync(dir, { recursive: true });
  }
  return paths;
}

/** 用于界面/日志的路径脱敏（只替换已知的用户目录前缀）。 */
export function maskPath(input, { env = process.env, home = os.homedir() } = {}) {
  let text = String(input ?? '');
  try {
    const dshHome = resolveDshHome(env, home);
    if (dshHome) text = text.split(dshHome).join('$DSH_HOME');
    if (home) text = text.split(home).join('%USERPROFILE%');
    text = text.replace(/[A-Za-z]:\\Users\\[^\\/]+/g, '%USERPROFILE%');
  } catch {
    // 脱敏失败就返回原文
  }
  return text;
}
