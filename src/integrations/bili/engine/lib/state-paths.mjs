/**
 *
 * 只写 whale-core 自己的数据目录：
 *   · 账号级：<dataDir>/state/bili/（凭据、owner 只读凭据、表情包、bin）
 *   · 角色级：<roleDir>/bili/（额度账本、评分、观看历史、日记、动态状态、监听状态）
 *
 * 宿主运行引擎时会显式注入：
 *   WHALE_CORE_HOME             whale-core 数据根目录
 *   WHALE_CORE_BILI_ACCOUNT_DIR 账号级目录
 *   WHALE_CORE_BILI_ROLE_DIR    角色级目录
 *   WHALE_CORE_BILI_CONFIG      引擎镜像配置
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const HOME = process.env.USERPROFILE || process.env.HOME || os.homedir() || '.'
export const WHALE_CORE_DIR = path.resolve(process.env.WHALE_CORE_HOME || path.join(os.homedir(), '.dsh', 'whale-core'))
export const ACCOUNT_BILI_DIR = path.resolve(
  process.env.WHALE_CORE_BILI_ACCOUNT_DIR || path.join(WHALE_CORE_DIR, 'state', 'bili'),
)
const roleDirEnv = String(process.env.WHALE_CORE_BILI_ROLE_DIR || '').trim()
export const ROLE_BILI_DIR = roleDirEnv ? path.resolve(roleDirEnv) : ACCOUNT_BILI_DIR

let cached = null
let cachedKey = ''

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}

/**
 * 兼容旧角色的 currentCharacter() 接口。whale-core 用显式的 roleDir，
 * 不再读取任何其他插件的 characters/current.json。
 */
export function currentCharacter() {
  const marker = path.join(ROLE_BILI_DIR, 'role.json')
  let key = 'missing'
  try {
    const stat = fs.statSync(marker)
    key = `${stat.mtimeMs}:${stat.size}`
  } catch {
    cached = null
    cachedKey = key
    return null
  }
  if (cachedKey === key) return cached
  const raw = readJson(marker, null)
  cached = raw && raw.id
    ? { id: String(raw.id), name: String(raw.name ?? raw.id), epoch: Number(raw.epoch) || 1, biliDir: ROLE_BILI_DIR }
    : null
  cachedKey = key
  return cached
}

/** 当前角色的 B 站行为目录。 */
export function biliStateDir() {
  return currentCharacter()?.biliDir || ROLE_BILI_DIR
}

export function biliState(...parts) {
  return path.join(biliStateDir(), ...parts)
}

/** 账号级文件（cookie / 表情包 / 二进制）。 */
export function accountBili(...parts) {
  return path.join(ACCOUNT_BILI_DIR, ...parts)
}

export const BILI_CONFIG = process.env.WHALE_CORE_BILI_CONFIG
  || path.join(ACCOUNT_BILI_DIR, 'engine-config.json')
