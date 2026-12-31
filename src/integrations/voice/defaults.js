// 鲸小汐核心 · 语音模块默认配置（纯 Node、ESM、零第三方依赖）。
// 所有可调项都集中在这里，未来设置页可以直接映射；默认值偏保守：
//   - enabled=false：不合成、不联网、不发送（synthesize / sendVoice 直接返回 voice_disabled）；
//   - dryRun=false：默认真实执行；置 true 后只校验并返回模拟结果，不联网、不写 outbox、不调用发送端口；
//   - send.enabled=false：即使语音模块启用，也必须显式打开发送开关，才会调用注入的发送端口。
// 本模块不包含管钱（Token 额度/计费/记账）与防刷屏（唤醒预算/鱼群保护）；只保留简单的语音发送频率上限
// （maxPerMinute / maxPerHour，0 表示不限），按设计可调。

import { TTS_FORMATS } from './voice-tts.js';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function deepClone(value) {
  if (value === undefined) return undefined;
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value));
  }
}

/** 递归合并：base 提供默认值，override 覆盖；数组与原始值整体替换（undefined 跳过）。 */
function deepMerge(base, override) {
  if (!isPlainObject(base)) return deepClone(override === undefined ? base : override);
  const out = {};
  for (const [k, v] of Object.entries(base)) out[k] = deepClone(v);
  if (!isPlainObject(override)) return out;
  for (const [k, v] of Object.entries(override)) {
    if (v === undefined) continue;
    if (isPlainObject(v) && isPlainObject(out[k])) out[k] = deepMerge(out[k], v);
    else out[k] = deepClone(v);
  }
  return out;
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

function toBool(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (value === 1 || value === '1' || value === 'true') return true;
  if (value === 0 || value === '0' || value === 'false') return false;
  return fallback;
}

function toStr(value, fallback = '') {
  return typeof value === 'string' ? value.trim() : fallback;
}

function toInt(value, fallback, min, max) {
  if (value === undefined || value === null || value === '' || typeof value === 'boolean') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function toNum(value, fallback, min, max) {
  if (value === undefined || value === null || value === '' || typeof value === 'boolean') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * 语音模块完整默认配置（深冻结）。
 * 集成层把它挂在 `config.voice` 下；`normalizeVoiceConfig` 既接受 `{ voice: {...} }` 也接受直接的语音配置对象。
 */
export const VOICE_DEFAULTS = deepFreeze({
  // 总开关：默认关闭。关闭时不合成、不联网、不发送（语音包管理/状态/诊断仍可显式调用，属于本地管理操作）。
  enabled: false,
  // 演练：校验通过后返回模拟结果；不联网、不写 outbox、不调用发送端口（结果里 dryRun:true, simulated:true, sent:false）。
  dryRun: false,
  packsDir: 'state/voice/packs',
  // 期望的活动语音包 id；独立状态文件 <dataDir>/state/voice/settings.json 存在时以状态文件为准。
  activePack: '',

  // TTS 合成参数。
  tts: {
    // TTS 合成子开关（enabled=true 且 tts.enabled=true 才允许合成）。
    enabled: true,
    // 合成通道：local（本地 voxd：POST {endpoint|local.host:port}/v1/speak/file）或 cloud（云端 TTS 网关契约 v1）。
    // 传入其他值（例如 'edge'）时合成会返回 tts_provider_unsupported，诊断也会标红，不会偷偷改走别的通道。
    provider: 'local',
    // 显式覆盖 TTS 地址：local 为 voxd 根地址（自动补 /v1/speak/file）；cloud 为完整网关地址。留空时 local 用 local.host:port，cloud 用 cloud.endpoint。
    endpoint: '',
    // 鉴权密钥：local 作为 Authorization: Bearer 发送（可选）；cloud 优先于 cloud.apiKey（必填）。
    apiKey: '',
    // 云端模型名：cloud 优先于 cloud.model（必填）；local 不使用。
    model: '',
    // 默认音色 id；留空时按 活动语音包首个音色（engine 与 provider 一致时）→ 请求里的 voice 参数 解析。
    voice: '',
    // HTTP 超时（毫秒，50–600000），覆盖请求与读取响应体的总时长。
    timeoutMs: 30000,
    // 输出音频格式：mp3 | wav | ogg | pcm。
    format: 'mp3',
    // 本地 voxd 请求体里的 sr（8000–48000）。
    sampleRate: 24000,
    // 语速（0.5–2.0）：local 会映射为 voxd 的 style.rate（speed=1 时不发）；cloud 直接作为 body.speed。
    speed: 1.0,
    // 音量（0–4）：本模块不做音频后处理，只原样放进发送端口的 payload.volume，供 QQ 发送适配器使用。
    volume: 1.0,
    // 单次合成最大字数（按 Unicode 码点计，1–4000）；超出直接拒绝，不截断。
    maxChars: 300,
    // 是否把合成成功的音频另存到 outbox（默认不保存）。
    saveToOutbox: false,
    // outbox 目录：相对 dataDir 解析为 <dataDir>/<outboxDir>；也允许绝对路径。
    outboxDir: 'state/voice/outbox',
  },

  // 本地语音包（voxd）连接参数。autostart / exePath 目前只是保留配置项，本模块不会启动任何外部进程（见 README 未实现项）。
  local: {
    host: '127.0.0.1',
    port: 8765,
    autostart: false,
    exePath: '',
  },

  // 云端 TTS 网关参数（与 tts.endpoint / tts.apiKey / tts.model 互为兜底，tts.* 优先）。
  cloud: {
    endpoint: '',
    apiKey: '',
    model: '',
  },

  // 发送端口开关与简单频率上限（不涉及管钱/记账）。
  send: {
    // 发送子开关：默认关闭；关闭时 sendVoice 返回 send_disabled，不合成也不调用发送端口。
    enabled: false,
    // 每分钟最多调用发送端口几次；0 表示不限。
    maxPerMinute: 2,
    // 每小时最多调用发送端口几次；0 表示不限。
    maxPerHour: 10,
  },

  // 语音包管理策略。
  packs: {
    // 是否允许 importPack（默认允许）。
    importEnabled: true,
    // 覆盖已有语音包时是否保留旧包（旧包移到 <packsDir>/.backup/ 下，不自动清理）。
    keepOld: true,
  },

  // 诊断开关：false 时 diagnose() 返回 { ok:false, skipped:true, code:'diagnostics_disabled', checks:[] }。
  diagnostics: {
    enabled: true,
  },
});

/**
 * 归一化语音配置：合并默认值并做类型夹取；永远返回全新的可变对象（不修改入参，也不返回冻结的默认值引用）。
 * 接受：`{ voice: {...} }`（主配置里的 voice 段）或直接的语音配置对象。
 */
export function normalizeVoiceConfig(raw) {
  const source = isPlainObject(raw) && isPlainObject(raw.voice) ? raw.voice : (isPlainObject(raw) ? raw : {});
  const merged = deepMerge(VOICE_DEFAULTS, source);
  const sec = (name) => (isPlainObject(merged[name]) ? merged[name] : VOICE_DEFAULTS[name]);
  const t = sec('tts');
  const l = sec('local');
  const c = sec('cloud');
  const s = sec('send');
  const p = sec('packs');
  const d = sec('diagnostics');

  const format = toStr(t.format).toLowerCase();

  return {
    enabled: toBool(merged.enabled, VOICE_DEFAULTS.enabled),
    dryRun: toBool(merged.dryRun, VOICE_DEFAULTS.dryRun),
    packsDir: toStr(merged.packsDir) || VOICE_DEFAULTS.packsDir,
    activePack: toStr(merged.activePack),
    tts: {
      enabled: toBool(t.enabled, VOICE_DEFAULTS.tts.enabled),
      provider: toStr(t.provider).toLowerCase() || VOICE_DEFAULTS.tts.provider,
      endpoint: toStr(t.endpoint),
      apiKey: toStr(t.apiKey),
      model: toStr(t.model),
      voice: toStr(t.voice),
      timeoutMs: toInt(t.timeoutMs, VOICE_DEFAULTS.tts.timeoutMs, 50, 600000),
      format: TTS_FORMATS.includes(format) ? format : VOICE_DEFAULTS.tts.format,
      sampleRate: toInt(t.sampleRate, VOICE_DEFAULTS.tts.sampleRate, 8000, 48000),
      speed: toNum(t.speed, VOICE_DEFAULTS.tts.speed, 0.5, 2.0),
      volume: toNum(t.volume, VOICE_DEFAULTS.tts.volume, 0, 4),
      maxChars: toInt(t.maxChars, VOICE_DEFAULTS.tts.maxChars, 1, 4000),
      saveToOutbox: toBool(t.saveToOutbox, VOICE_DEFAULTS.tts.saveToOutbox),
      outboxDir: toStr(t.outboxDir) || VOICE_DEFAULTS.tts.outboxDir,
    },
    local: {
      host: toStr(l.host) || VOICE_DEFAULTS.local.host,
      port: toInt(l.port, VOICE_DEFAULTS.local.port, 1, 65535),
      autostart: toBool(l.autostart, VOICE_DEFAULTS.local.autostart),
      exePath: toStr(l.exePath),
    },
    cloud: {
      endpoint: toStr(c.endpoint),
      apiKey: toStr(c.apiKey),
      model: toStr(c.model),
    },
    send: {
      enabled: toBool(s.enabled, VOICE_DEFAULTS.send.enabled),
      maxPerMinute: toInt(s.maxPerMinute, VOICE_DEFAULTS.send.maxPerMinute, 0, 60),
      maxPerHour: toInt(s.maxPerHour, VOICE_DEFAULTS.send.maxPerHour, 0, 600),
    },
    packs: {
      importEnabled: toBool(p.importEnabled, VOICE_DEFAULTS.packs.importEnabled),
      keepOld: toBool(p.keepOld, VOICE_DEFAULTS.packs.keepOld),
    },
    diagnostics: {
      enabled: toBool(d.enabled, VOICE_DEFAULTS.diagnostics.enabled),
    },
  };
}
