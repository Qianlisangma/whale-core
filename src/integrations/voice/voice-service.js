// 鲸小汐核心 · 语音服务：语音包管理 + TTS 合成 + 发送端口 + 诊断 + 工具入口。
//
// 设计边界：
//   - enabled=false 时：synthesize / sendVoice / executeTool('voice_synthesize') 直接返回 voice_disabled，
//     不解析地址、不联网、不合成、不发送；语音包管理（listPacks/getPack/activate/importPack/removePack）、
//     getStatus、diagnose 属于本地管理操作，仍可显式调用（供设置页在启用前准备语音包）。
//   - 发送必须走注入的 sendPort.sendVoice(payload) 且对方明确返回 { ok:true }；没有发送端口就返回 no_sender，
//     绝不把文字回复伪造成语音成功。
//   - 本模块不含管钱（Token 额度/计费/记账）与防刷屏（鱼群保护/唤醒预算）；只保留简单的发送频率上限
//     （send.maxPerMinute / send.maxPerHour，0 = 不限，内存计数，按调用发送端口次数计）。
//   - 所有预期失败都返回 { ok:false, code, error }，不向调用方抛异常（构造参数错误除外）。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { normalizeVoiceConfig } from './defaults.js';
import {
  PACK_ID_RE,
  scanPackDirs,
  loadPackDir,
  inspectPackSource,
  copyDirSafe,
} from './voice-packs.js';
import {
  requestTts,
  resolveTtsTarget,
  guessMime,
  TTS_FORMATS,
  SPEED_MIN,
  SPEED_MAX,
} from './voice-tts.js';
import { createLocalRuntime } from './local-runtime.js';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function makeFs(fsImpl) {
  if (!fsImpl || typeof fsImpl !== 'object') return { ...fs };
  return { ...fs, ...fsImpl };
}

function fail(code, error, extra = {}) {
  return { ok: false, code, error, ...extra };
}

/**
 * 创建语音服务。
 * @param {object} options
 * @param {object} [options.config]   语音配置（`{ voice: {...} }` 或直接的语音配置对象）；缺省用 VOICE_DEFAULTS
 * @param {string} options.dataDir   数据根目录（状态文件 <dataDir>/state/voice/settings.json、语音包、outbox 都在其下）
 * @param {object} [options.logger]  可选日志器（info / warn / error）；本模块只传字符串，不传音频或密钥
 * @param {() => number} [options.now] 可选时钟（毫秒），用于状态时间戳、outbox 文件名、发送频率窗口
 * @param {Function} [options.fetchImpl] 可选 fetch 实现（默认 globalThis.fetch；测试注入 mock）
 * @param {object} [options.fsImpl]  可选 fs 覆盖（合并到 node:fs 之上，便于测试注入故障；默认真实 fs）
 */
export function createVoiceService(options = {}) {
  const { config, dataDir, logger, now, fetchImpl, fsImpl } = isPlainObject(options) ? options : {};
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new Error('createVoiceService 需要 dataDir（语音状态与语音包的数据根目录）');
  }

  let cfg = normalizeVoiceConfig(config);
  const fsi = makeFs(fsImpl);
  const dataRoot = path.resolve(dataDir);
  let packsRoot = '';
  let stateDir = '';
  let stateFile = '';
  let outboxRoot = '';
  const fetchFn = typeof fetchImpl === 'function' ? fetchImpl : undefined;

  const clock = () => {
    try {
      const v = typeof now === 'function' ? Number(now()) : Date.now();
      return Number.isFinite(v) ? v : Date.now();
    } catch {
      return Date.now();
    }
  };

  const log = (level, message) => {
    try {
      if (!logger) return;
      const fn = typeof logger[level] === 'function' ? logger[level] : (typeof logger.log === 'function' ? logger.log : null);
      if (fn) fn.call(logger, `[voice] ${message}`);
    } catch {}
  };

  // ── 状态：独立状态文件 <dataDir>/state/voice/settings.json（原子写） ──────────────────────────
  let state = { activePack: cfg.activePack };
  let stateLoadError = '';

  /** 重新解析数据目录下的语音路径，并读取活动语音包状态文件。 */
  function reloadPathsAndState() {
    packsRoot = path.resolve(dataRoot, cfg.packsDir);
    stateDir = path.join(dataRoot, 'state', 'voice');
    stateFile = path.join(stateDir, 'settings.json');
    outboxRoot = path.resolve(dataRoot, cfg.tts.outboxDir);
    state = { activePack: cfg.activePack };
    stateLoadError = '';
    let hasState = false;
    try {
      hasState = fsi.statSync(stateFile).isFile();
    } catch {
      hasState = false;
    }
    if (hasState) {
      try {
        const raw = JSON.parse(String(fsi.readFileSync(stateFile, 'utf8')));
        if (isPlainObject(raw) && typeof raw.activePack === 'string') {
          state = { activePack: raw.activePack.trim() };
        } else {
          stateLoadError = '语音状态文件格式不合法，已回退到配置 activePack';
        }
      } catch (e) {
        stateLoadError = `读取语音状态文件失败，已回退到配置 activePack：${e?.message || e}`;
      }
    }
    if (stateLoadError) log('warn', stateLoadError);
  }
  reloadPathsAndState();

  const localRuntime = createLocalRuntime({
    dataDir: dataRoot,
    getConfig: () => cfg,
    logger: {
      info: (message) => log('info', String(message)),
      warn: (message) => log('warn', String(message)),
      error: (message) => log('error', String(message)),
    },
    now,
    fetchImpl,
    fsImpl,
  });

  let boundSender = null;
  const sendTimes = [];

  // ── 通用小工具 ──────────────────────────────────────────────────────────────────────────────
  function packDirOf(id) {
    if (typeof id !== 'string' || !PACK_ID_RE.test(id)) return '';
    const dir = path.resolve(packsRoot, id);
    if (!dir.startsWith(path.resolve(packsRoot) + path.sep)) return '';
    return dir;
  }

  function cleanupPath(p) {
    if (!p) return;
    try {
      fsi.rmSync(p, { recursive: true, force: true });
    } catch {}
  }

  function publicPack(p) {
    const out = {
      id: p.id,
      name: p.name,
      version: p.version,
      valid: !!p.valid,
      voices: p.voices,
      enabled: p.id === state.activePack,
      engine: p.engine || '',
      description: p.description || '',
      dir: p.dir,
    };
    if (!p.valid) {
      out.reason = p.reason || 'invalid';
      out.error = p.error || '语音包无效';
    }
    return out;
  }

  function writeActiveState(nextId) {
    const previous = state.activePack;
    const ts = clock();
    const tmp = `${stateFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      fsi.mkdirSync(stateDir, { recursive: true });
      const payload = JSON.stringify({ version: 1, activePack: nextId, updatedAt: new Date(ts).toISOString() }, null, 2);
      try {
        fsi.writeFileSync(tmp, payload, 'utf8');
        fsi.renameSync(tmp, stateFile);
      } catch (e) {
        try {
          fsi.rmSync(tmp, { force: true });
        } catch {}
        throw e;
      }
    } catch (e) {
      log('warn', `写入语音状态文件失败：${e?.message || e}`);
      return fail('state_write_failed', `写入语音状态文件失败：${e?.message || e}`);
    }
    state = { activePack: nextId };
    stateLoadError = '';
    log('info', nextId ? `已激活语音包：${nextId}（原：${previous || '无'}）` : '已停用当前语音包');
    return { ok: true, activePack: nextId, previous };
  }

  // ── 语音包管理 ──────────────────────────────────────────────────────────────────────────────
  function listPacks() {
    return scanPackDirs(fsi, packsRoot).map(publicPack);
  }

  function getPack(id) {
    if (typeof id !== 'string') return fail('invalid_id', '语音包 id 必须是字符串');
    const packId = id.trim();
    const dir = packDirOf(packId);
    if (!dir) return fail('invalid_id', `语音包 id 不合法：${id}`);
    let st = null;
    try {
      st = fsi.lstatSync(dir);
    } catch {
      st = null;
    }
    if (!st) return fail('pack_not_found', `语音包不存在：${packId}`);
    if (st.isSymbolicLink() || !st.isDirectory()) return fail('pack_not_found', `语音包不存在或不是普通目录：${packId}`);
    return { ok: true, pack: publicPack(loadPackDir(fsi, dir, packId)) };
  }

  /**
   * 激活语音包（id 传空字符串 '' 表示停用当前语音包）。状态写入 <dataDir>/state/voice/settings.json（临时文件 + rename 原子替换）。
   */
  function activate(id) {
    if (typeof id !== 'string') return fail('invalid_id', '语音包 id 必须是字符串（传空字符串表示停用）');
    const packId = id.trim();
    if (packId === '') {
      const res = writeActiveState('');
      if (!res.ok) return res;
      return { ...res, deactivated: true };
    }
    const dir = packDirOf(packId);
    if (!dir) return fail('invalid_id', `语音包 id 不合法：${id}`);
    let st = null;
    try {
      st = fsi.lstatSync(dir);
    } catch {
      st = null;
    }
    if (!st) return fail('pack_not_found', `语音包不存在：${packId}`);
    if (st.isSymbolicLink() || !st.isDirectory()) return fail('pack_invalid', `语音包路径不是普通目录，不能激活：${packId}`, { reason: 'unsafe_symlink' });
    const pack = loadPackDir(fsi, dir, packId);
    if (!pack.valid) {
      return fail('pack_invalid', `语音包无效，不能激活：${packId}（${pack.error || pack.reason}）`, { reason: pack.reason });
    }
    const res = writeActiveState(packId);
    if (!res.ok) return res;
    return { ...res, pack: publicPack(pack) };
  }

  /**
   * 从 sourceDir 导入语音包到 packsDir/<manifest.id>。
   * 先复制到隐藏暂存目录并复核，再原子换入；任何一步失败都清理暂存并保持原目标不变。
   * 覆盖已有包需要 overwrite:true；覆盖活动包同样需要 overwrite:true。旧包在 packs.keepOld=true 时移入 <packsDir>/.backup/。
   */
  function importPack(sourceDir, importOptions = {}) {
    if (!cfg.packs.importEnabled) return fail('import_disabled', '语音包导入已关闭（voice.packs.importEnabled=false）');
    const overwrite = isPlainObject(importOptions) && importOptions.overwrite === true;
    const rawSrc = typeof sourceDir === 'string' ? sourceDir.trim() : '';
    if (!rawSrc) return fail('source_not_found', '没有指定要导入的语音包目录（sourceDir）');

    const srcRoot = path.resolve(rawSrc);
    let st = null;
    try {
      st = fsi.lstatSync(srcRoot);
    } catch {
      st = null;
    }
    if (!st) return fail('source_not_found', `要导入的目录不存在：${srcRoot}`);
    if (st.isSymbolicLink()) return fail('source_symlink', `要导入的目录是符号链接/目录联接，已拒绝：${srcRoot}`);
    if (!st.isDirectory()) return fail('source_not_dir', `要导入的不是目录：${srcRoot}`);

    const packsAbs = path.resolve(packsRoot);
    if (srcRoot === packsAbs || srcRoot === dataRoot || packsAbs.startsWith(srcRoot + path.sep)) {
      return fail('invalid_source', '不能把语音包根目录、数据根目录或其上级目录当作导入源');
    }

    const inspected = inspectPackSource(fsi, srcRoot);
    if (!inspected.ok) return fail(inspected.code, inspected.error, { reason: inspected.reason });
    const manifest = inspected.manifest;
    const id = manifest.id;
    const target = packDirOf(id);
    if (!target) return fail('invalid_manifest', `语音包清单 id 不合法：${id}`, { reason: 'invalid_id' });
    if (srcRoot === target) return fail('source_is_target', '导入源就是目标语音包目录，无需导入');

    let targetStat = null;
    try {
      targetStat = fsi.lstatSync(target);
    } catch {
      targetStat = null;
    }
    const existed = !!targetStat;
    if (existed) {
      if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
        return fail('target_invalid', `目标路径已存在且不是普通目录，拒绝覆盖：${target}`);
      }
      if (!overwrite) {
        if (id === state.activePack) {
          return fail('active_pack', `语音包「${id}」是当前激活的语音包；覆盖它需要显式传 overwrite:true`, { id });
        }
        return fail('pack_exists', `语音包已存在：${id}（如需覆盖请传 overwrite:true）`, { id });
      }
    }

    // 1) 复制到隐藏暂存目录（隐藏目录不会被 listPacks 扫描到）
    let staging = '';
    try {
      fsi.mkdirSync(packsRoot, { recursive: true });
      staging = path.join(packsRoot, `.staging-${id}-${crypto.randomBytes(6).toString('hex')}`);
      copyDirSafe(fsi, srcRoot, staging);
    } catch (e) {
      cleanupPath(staging);
      if (e && e.code === 'unsafe_source') {
        return fail('unsafe_source', `语音包内包含不安全的条目（符号链接/越界路径/特殊文件），已拒绝导入：${e.message || e}`);
      }
      log('warn', `导入语音包复制失败：${id}：${e?.message || e}`);
      return fail('import_copy_failed', `复制语音包失败（已清理临时文件，原目录未被改动）：${e?.message || e}`);
    }

    // 2) 以目标 id 重新校验复制结果（防止复制期间源被改动）
    const staged = loadPackDir(fsi, staging, id);
    if (!staged.valid || staged.id !== id) {
      cleanupPath(staging);
      return fail('invalid_manifest', staged.error || '复制后的语音包无效', { reason: staged.reason });
    }

    // 3) 换入目标目录；失败时回滚旧目录（若回滚也失败则保留隐藏 .old-* 供人工恢复，绝不删除旧包）
    let oldDir = '';
    try {
      if (existed) {
        oldDir = path.join(packsRoot, `.old-${id}-${crypto.randomBytes(4).toString('hex')}`);
        fsi.renameSync(target, oldDir);
      }
      try {
        fsi.renameSync(staging, target);
      } catch (e) {
        if (oldDir) {
          try {
            fsi.renameSync(oldDir, target);
            oldDir = '';
          } catch {}
        }
        throw e;
      }
      staging = '';
    } catch (e) {
      cleanupPath(staging);
      log('warn', `导入语音包换入失败：${id}：${e?.message || e}`);
      return fail(
        'swap_failed',
        `语音包换入失败：${e?.message || e}${oldDir ? `（旧目录保留在 ${oldDir}，请手工恢复）` : ''}`,
        oldDir ? { oldDir } : {},
      );
    }

    // 4) 成功后再处理旧目录
    let backupDir = '';
    if (oldDir) {
      if (cfg.packs.keepOld) {
        try {
          const backupRoot = path.join(packsRoot, '.backup');
          fsi.mkdirSync(backupRoot, { recursive: true });
          const bdir = path.join(backupRoot, `${id}-${clock()}-${crypto.randomBytes(4).toString('hex')}`);
          fsi.renameSync(oldDir, bdir);
          backupDir = bdir;
          oldDir = '';
        } catch {
          backupDir = oldDir; // 退而求其次：保留隐藏的 .old-* 目录，旧包不丢
          oldDir = '';
        }
      } else {
        cleanupPath(oldDir);
        oldDir = '';
      }
    }

    log('info', `已导入语音包：${id} ${manifest.version}（${existed ? '覆盖' : '新增'}）`);
    const out = { ok: true, pack: publicPack(loadPackDir(fsi, target, id)), overwritten: existed };
    if (backupDir) out.backupDir = backupDir;
    return out;
  }

  function removePack(id) {
    if (typeof id !== 'string') return fail('invalid_id', '语音包 id 必须是字符串');
    const packId = id.trim();
    const dir = packDirOf(packId);
    if (!dir) return fail('invalid_id', `语音包 id 不合法：${id}`);
    if (state.activePack === packId) {
      return fail('pack_active', `不能删除当前激活的语音包「${packId}」：请先激活其他语音包，或调用 activate("") 停用后再删除`);
    }
    let st = null;
    try {
      st = fsi.lstatSync(dir);
    } catch {
      st = null;
    }
    if (!st) return fail('pack_not_found', `语音包不存在：${packId}`);
    if (st.isSymbolicLink() || !st.isDirectory()) return fail('pack_not_found', `语音包不存在或不是普通目录：${packId}`);
    try {
      fsi.rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      log('warn', `删除语音包失败：${packId}：${e?.message || e}`);
      return fail('pack_remove_failed', `删除语音包失败：${e?.message || e}`);
    }
    log('info', `已删除语音包：${packId}`);
    return { ok: true, removed: packId };
  }

  // ── 状态 ────────────────────────────────────────────────────────────────────────────────────
  function activePackInfo() {
    const activePack = state.activePack;
    if (!activePack) return { activePack, activePackValid: false, detail: '未激活语音包' };
    const dir = packDirOf(activePack);
    const p = dir ? loadPackDir(fsi, dir, activePack) : null;
    if (!p || p.reason === 'pack_not_found') return { activePack, activePackValid: false, detail: '语音包不存在' };
    if (!p.valid) return { activePack, activePackValid: false, detail: p.error || p.reason || '语音包无效' };
    return { activePack, activePackValid: true, detail: '' };
  }

  function getStatus() {
    const act = activePackInfo();
    const target = resolveTtsTarget(cfg);
    const t = clock();
    pruneSendTimes(t);
    const out = {
      ok: true,
      enabled: cfg.enabled,
      dryRun: cfg.dryRun,
      activePack: act.activePack,
      activePackValid: act.activePackValid,
      packsDir: packsRoot,
      packs: listPacks(),
      state: { file: stateFile, activePack: act.activePack },
      provider: cfg.tts.provider,
      tts: {
        enabled: cfg.tts.enabled,
        provider: cfg.tts.provider,
        providerSupported: target.supported,
        endpointConfigured: !!target.url,
        endpoint: target.displayUrl || '',
        apiKeyConfigured: !!target.apiKeyConfigured,
        modelConfigured: !!target.model,
        model: target.model || '',
        voice: cfg.tts.voice,
        format: cfg.tts.format,
        sampleRate: cfg.tts.sampleRate,
        speed: cfg.tts.speed,
        volume: cfg.tts.volume,
        maxChars: cfg.tts.maxChars,
        timeoutMs: cfg.tts.timeoutMs,
        saveToOutbox: cfg.tts.saveToOutbox,
        outboxDir: outboxRoot,
      },
      local: {
        host: cfg.local.host,
        port: cfg.local.port,
        autostart: cfg.local.autostart,
        exePathConfigured: !!cfg.local.exePath,
      },
      send: {
        enabled: cfg.send.enabled,
        hasSender: !!(boundSender && typeof boundSender.sendVoice === 'function'),
        maxPerMinute: cfg.send.maxPerMinute,
        maxPerHour: cfg.send.maxPerHour,
        sentLastMinute: countSince(t, 60_000),
        sentLastHour: sendTimes.length,
      },
      packsPolicy: { importEnabled: cfg.packs.importEnabled, keepOld: cfg.packs.keepOld },
      diagnosticsEnabled: cfg.diagnostics.enabled,
    };
    if (act.detail) out.activePackDetail = act.detail;
    if (stateLoadError) out.state.loadError = stateLoadError;
    return out;
  }

  // ── 发送频率（简单上限，内存计数；不含管钱/防刷屏） ─────────────────────────────────────────
  function pruneSendTimes(t) {
    while (sendTimes.length > 0 && t - sendTimes[0] >= 3600_000) sendTimes.shift();
  }

  function countSince(t, windowMs) {
    let n = 0;
    for (const x of sendTimes) if (t - x < windowMs) n += 1;
    return n;
  }

  function releaseSendTime(t) {
    const i = sendTimes.indexOf(t);
    if (i >= 0) sendTimes.splice(i, 1);
  }

  function checkSendRate(t) {
    pruneSendTimes(t);
    const { maxPerMinute, maxPerHour } = cfg.send;
    const inMinute = sendTimes.filter((x) => t - x < 60_000);
    if (maxPerMinute > 0 && inMinute.length >= maxPerMinute) {
      return {
        ok: false,
        code: 'rate_limited',
        stage: 'rate_limit',
        limit: 'minute',
        error: `语音发送频率超限：每分钟最多 ${maxPerMinute} 条，请稍后再试`,
        retryAfterMs: Math.max(0, 60_000 - (t - inMinute[0])),
        maxPerMinute,
        maxPerHour,
      };
    }
    if (maxPerHour > 0 && sendTimes.length >= maxPerHour) {
      return {
        ok: false,
        code: 'rate_limited',
        stage: 'rate_limit',
        limit: 'hour',
        error: `语音发送频率超限：每小时最多 ${maxPerHour} 条，请稍后再试`,
        retryAfterMs: Math.max(0, 3600_000 - (t - sendTimes[0])),
        maxPerMinute,
        maxPerHour,
      };
    }
    return null;
  }

  // ── TTS 合成 ───────────────────────────────────────────────────────────────────────────────
  function prepareSynthesis(args) {
    const a = isPlainObject(args) ? args : {};
    if (!cfg.enabled) return fail('voice_disabled', '语音模块未启用（voice.enabled=false），不合成、不联网、不发送');
    if (!cfg.tts.enabled) return fail('tts_disabled', 'TTS 合成已关闭（voice.tts.enabled=false）');
    const target = resolveTtsTarget(cfg);
    if (!target.supported) return fail(target.code || 'tts_provider_unsupported', target.error || '不支持的 TTS provider');
    if (!target.ok) return fail(target.code || 'tts_not_configured', target.error || 'TTS 配置不完整');

    const text = typeof a.text === 'string' ? a.text.trim() : '';
    if (!text) return fail('empty_text', '要合成的文本为空');
    const chars = Array.from(text).length;
    if (chars > cfg.tts.maxChars) {
      return fail('text_too_long', `文本过长：${chars} 字，超过上限 ${cfg.tts.maxChars} 字（voice.tts.maxChars），已拒绝且未截断`, {
        chars,
        maxChars: cfg.tts.maxChars,
      });
    }

    const format = String(a.format ?? cfg.tts.format ?? '').trim().toLowerCase() || cfg.tts.format;
    if (!TTS_FORMATS.includes(format)) {
      return fail('invalid_format', `不支持的音频格式：${format}（支持 ${TTS_FORMATS.join(' / ')}）`);
    }

    const rawSpeed = a.speed === undefined || a.speed === null || a.speed === '' ? cfg.tts.speed : Number(a.speed);
    if (!Number.isFinite(rawSpeed) || rawSpeed < SPEED_MIN || rawSpeed > SPEED_MAX) {
      return fail('invalid_speed', `合成语速必须在 ${SPEED_MIN}–${SPEED_MAX} 之间`);
    }
    const speed = Math.round(rawSpeed * 100) / 100;

    let voice = typeof a.voice === 'string' ? a.voice.trim() : '';
    if (!voice) voice = cfg.tts.voice || '';
    if (!voice) {
      // 活动语音包首个音色（仅当包的 engine 与当前 provider 一致时兜底）
      const active = state.activePack;
      const dir = active ? packDirOf(active) : '';
      const p = dir ? loadPackDir(fsi, dir, active) : null;
      if (p && p.valid && p.engine === target.provider && p.voices.length > 0) voice = p.voices[0].id;
    }

    const character = typeof a.character === 'string' ? a.character.trim() : '';
    const lang = typeof a.lang === 'string' ? a.lang.trim() : '';
    const style = isPlainObject(a.style) ? a.style : null;

    return { ok: true, text, chars, format, speed, voice, character, lang, style, target };
  }

  function saveToOutbox(audio, format) {
    fsi.mkdirSync(outboxRoot, { recursive: true });
    const hash = crypto.createHash('sha256').update(audio).digest('hex').slice(0, 12);
    const ext = TTS_FORMATS.includes(format) ? format : 'bin';
    const file = path.join(outboxRoot, `${clock()}-${hash}.${ext}`);
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fsi.writeFileSync(tmp, audio);
      fsi.renameSync(tmp, file);
    } catch (e) {
      try {
        fsi.rmSync(tmp, { force: true });
      } catch {}
      throw e;
    }
    return file;
  }

  async function runSynthesis(prep) {
    const { text, format, speed, voice, character, lang, style, target } = prep;
    if (cfg.dryRun) {
      return {
        ok: true,
        dryRun: true,
        simulated: true,
        provider: target.provider,
        voice,
        format,
        mime: guessMime(format),
        bytes: 0,
        audio: Buffer.alloc(0),
      };
    }
    const res = await requestTts({ cfg, text, voice, character, lang, style, format, speed, fetchImpl: fetchFn });
    if (!res.ok) {
      log('warn', `语音合成失败：[${res.code}] ${res.error}`);
      return res;
    }
    const out = { ...res };
    if (cfg.tts.saveToOutbox) {
      try {
        out.outboxPath = saveToOutbox(res.audio, res.format || format);
        out.saved = true;
      } catch (e) {
        out.saved = false;
        out.saveError = `保存到 outbox 失败：${e?.message || e}`;
        log('warn', `语音 outbox 保存失败：${e?.message || e}`);
      }
    }
    log('info', `语音合成成功：provider=${res.provider} voice=${res.voice || '(默认)'} format=${res.format} bytes=${res.bytes ?? res.audio.length}`);
    return out;
  }

  /**
   * 合成语音。
   * 成功：{ ok:true, audio: Buffer, mime, format, provider, voice, bytes, durationMs?, cached?, saved?, outboxPath? }
   * dryRun：{ ok:true, dryRun:true, simulated:true, audio: <空 Buffer>, bytes:0, ... }，不联网、不写 outbox。
   * 失败：{ ok:false, code, error }
   */
  async function synthesize(args = {}) {
    const prep = prepareSynthesis(args);
    if (!prep.ok) return prep;
    return runSynthesis(prep);
  }

  /**
   * 发送语音：必须有注入的 sendPort（第二个参数或 withSender 绑定）。
   * 流程：总开关/发送开关 → 发送端口存在 → packId 校验 → 参数校验 → 频率上限 → 合成 → sendPort.sendVoice(payload)。
   * 成功与否以发送端口返回的 { ok:true } 为准；没有发送端口 → no_sender；合成失败不会用文字替代。
   * sendPort.sendVoice 收到的 payload：{ audio: Buffer, mime, text, format, voice, provider, packId, volume, durationMs? }
   */
  async function sendVoice(args = {}, sendPort) {
    const a = isPlainObject(args) ? args : {};
    if (!cfg.enabled) return fail('voice_disabled', '语音模块未启用（voice.enabled=false），不合成、不联网、不发送');
    if (!cfg.send.enabled) return fail('send_disabled', '语音发送未启用（voice.send.enabled=false）');
    const port = sendPort === undefined ? boundSender : sendPort;
    if (!port || typeof port.sendVoice !== 'function') {
      return fail('no_sender', '没有可用的发送端口（需要 sendPort.sendVoice({audio,mime,text,format,...}) 返回 {ok:true}）；不会把文字当语音发送');
    }

    let pack = null;
    if (a.packId !== undefined && a.packId !== null && a.packId !== '') {
      if (typeof a.packId !== 'string' || !PACK_ID_RE.test(a.packId.trim())) {
        return fail('invalid_pack_id', `语音包 id 不合法：${a.packId}`);
      }
      const packId = a.packId.trim();
      const dir = packDirOf(packId);
      const p = dir ? loadPackDir(fsi, dir, packId) : null;
      if (!p || p.reason === 'pack_not_found') return fail('pack_not_found', `语音包不存在：${packId}`);
      if (!p.valid) return fail('pack_invalid', `语音包无效：${packId}（${p.error || p.reason}）`);
      pack = p;
    }

    const synthArgs = { text: a.text, format: a.format, speed: a.speed, character: a.character, lang: a.lang, style: a.style };
    let voice = typeof a.voice === 'string' ? a.voice.trim() : '';
    if (!voice && pack && pack.voices.length > 0) voice = pack.voices[0].id;
    if (voice) synthArgs.voice = voice;

    const prep = prepareSynthesis(synthArgs);
    if (!prep.ok) return prep;

    const t = clock();
    const limited = checkSendRate(t);
    if (limited) return limited;
    sendTimes.push(t); // 先占位，合成失败/dryRun 时释放

    if (cfg.dryRun) {
      releaseSendTime(t);
      return {
        ok: true,
        dryRun: true,
        simulated: true,
        sent: false,
        provider: prep.target.provider,
        voice: prep.voice,
        format: prep.format,
        mime: guessMime(prep.format),
        bytes: 0,
        packId: pack ? pack.id : '',
      };
    }

    let synth;
    try {
      synth = await runSynthesis(prep);
    } catch (e) {
      releaseSendTime(t);
      log('warn', `语音合成内部错误：${e?.message || e}`);
      return fail('tts_internal_error', `语音合成内部错误：${e?.message || e}`);
    }
    if (!synth.ok) {
      releaseSendTime(t);
      return synth;
    }

    const payload = {
      audio: synth.audio,
      mime: synth.mime,
      text: prep.text,
      format: synth.format,
      voice: synth.voice,
      provider: synth.provider,
      packId: pack ? pack.id : '',
      volume: cfg.tts.volume,
    };
    if (synth.durationMs > 0) payload.durationMs = synth.durationMs;

    let r;
    try {
      r = await port.sendVoice(payload);
    } catch (e) {
      log('warn', `语音发送端口异常：${e?.message || e}`);
      return fail('send_failed', `语音发送端口异常：${e?.message || e}`, { stage: 'send', sent: false });
    }
    if (r && typeof r === 'object' && r.ok === true) {
      const out = {
        ...r,
        ok: true,
        sent: true,
        provider: synth.provider,
        voice: synth.voice,
        format: synth.format,
        mime: synth.mime,
        bytes: synth.audio.length,
      };
      if (synth.durationMs > 0) out.durationMs = synth.durationMs;
      if (synth.outboxPath) out.outboxPath = synth.outboxPath;
      return out;
    }
    const code = r && typeof r === 'object' && typeof r.code === 'string' && r.code ? r.code : 'send_failed';
    const error = r && typeof r === 'object' && typeof r.error === 'string' && r.error
      ? r.error
      : (r && typeof r === 'object' ? '语音发送端口未确认成功（需要返回 {ok:true,...}）' : '语音发送端口没有返回有效结果（需要 {ok:true,...}）');
    log('warn', `语音发送失败：[${code}] ${error}`);
    return { ...(r && typeof r === 'object' ? r : {}), ok: false, sent: false, stage: 'send', code, error };
  }

  /** 绑定默认发送端口（传 null 清除）。返回 service 自身，便于链式调用。 */
  function withSender(port) {
    boundSender = port && typeof port.sendVoice === 'function' ? port : null;
    return service;
  }

  // ── 诊断（只查配置与文件系统，不发任何 TTS 请求） ───────────────────────────────────────────
  function diagnose() {
    if (!cfg.diagnostics.enabled) {
      return { ok: false, code: 'diagnostics_disabled', skipped: true, error: '语音诊断已关闭（voice.diagnostics.enabled=false）', checks: [] };
    }
    const checks = [];
    const add = (name, ok, detail) => {
      checks.push({ name, ok: !!ok, detail: String(detail ?? '') });
    };

    add('config_enabled', cfg.enabled, cfg.enabled ? '语音模块已启用（voice.enabled=true）' : '语音模块未启用（voice.enabled=false）：合成与发送会返回 voice_disabled');
    add('tts_enabled', cfg.tts.enabled, cfg.tts.enabled ? 'TTS 合成已启用（voice.tts.enabled=true）' : 'TTS 合成已关闭（voice.tts.enabled=false）：合成会返回 tts_disabled');

    // 语音包目录存在 & 可写（用一个临时探针文件验证并清理）
    let dirStat = null;
    try {
      dirStat = fsi.statSync(packsRoot);
    } catch {
      dirStat = null;
    }
    const dirOk = !!(dirStat && dirStat.isDirectory());
    add('packs_dir_exists', dirOk, dirOk ? `语音包目录存在：${packsRoot}` : `语音包目录不存在：${packsRoot}（首次 importPack 时会自动创建）`);
    let writable = false;
    let writeDetail = '';
    if (!dirOk) {
      writeDetail = '语音包目录不存在，无法检查可写性';
    } else {
      const probe = path.join(packsRoot, `.write-probe-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
      try {
        fsi.writeFileSync(probe, 'ok', 'utf8');
        try {
          fsi.unlinkSync(probe);
        } catch {}
        writable = true;
        writeDetail = '语音包目录可写（写入并清理了临时探针文件）';
      } catch (e) {
        try {
          fsi.unlinkSync(probe);
        } catch {}
        writeDetail = `语音包目录不可写：${e?.message || e}`;
      }
    }
    add('packs_dir_writable', writable, writeDetail);

    // 活动语音包是否有效
    if (!state.activePack) {
      add('active_pack', true, '未激活语音包（可选；可调用 activate(id) 激活，或直接用 tts.voice / 传入 voice）');
    } else {
      const dir = packDirOf(state.activePack);
      const p = dir ? loadPackDir(fsi, dir, state.activePack) : null;
      if (!p || p.reason === 'pack_not_found') add('active_pack', false, `当前 activePack「${state.activePack}」不存在（请重新 activate 或停用）`);
      else if (!p.valid) add('active_pack', false, `当前 activePack「${state.activePack}」无效：${p.error || p.reason}`);
      else add('active_pack', true, `当前语音包：${p.name} ${p.version}（engine=${p.engine}，${p.voices.length} 个音色）`);
    }

    // TTS 配置是否齐全（只看配置，不发请求、不输出密钥）
    const target = resolveTtsTarget(cfg);
    add('tts_provider', target.supported, target.supported ? `provider=${target.provider}（已实现）` : target.error);
    if (!target.supported) {
      add('tts_endpoint', false, 'provider 不受支持，无法检查 endpoint');
      add('tts_credentials', false, 'provider 不受支持，无法检查凭据');
    } else {
      const endpointOk = !!target.url;
      let endpointDetail = '';
      if (endpointOk) endpointDetail = target.provider === 'local' ? `本地 TTS 入口：${target.displayUrl}` : `云端 TTS 入口：${target.displayUrl}`;
      else if (target.missing?.includes('local.host')) endpointDetail = '本地 TTS 地址未配置完整（需要 local.host 与 local.port，或直接配置 tts.endpoint）';
      else endpointDetail = 'TTS endpoint 未配置或不是合法的 http(s) URL（tts.endpoint / cloud.endpoint）';
      add('tts_endpoint', endpointOk, endpointDetail);
      if (target.provider === 'local') {
        add('tts_credentials', true, '本地 provider 不需要 apiKey / model');
      } else {
        const missing = [];
        if (!target.apiKeyConfigured) missing.push('apiKey');
        if (!target.model) missing.push('model');
        add(
          'tts_credentials',
          missing.length === 0,
          missing.length === 0 ? `云端凭据已配置（apiKey 已配置，model=${target.model}）` : `云端 TTS 配置不完整：缺少 ${missing.join('、')}（tts.* 或 cloud.*）`,
        );
      }
    }

    if (stateLoadError) add('state_file', false, stateLoadError);
    else add('state_file', true, `状态文件：${stateFile}（${state.activePack ? `已记录 activePack=${state.activePack}` : '尚未激活语音包'}）`);

    const ok = checks.every((c) => c.ok);
    return { ok, checks };
  }

  // ── 工具入口（供 tool hub 后续接入；不直接发 QQ） ──────────────────────────────────────────
  async function executeTool(name, args = {}) {
    const tool = String(name ?? '').trim();
    const a = isPlainObject(args) ? args : {};
    switch (tool) {
      case 'voice_list_packs':
        return { ok: true, activePack: state.activePack, packs: listPacks() };
      case 'voice_status':
        return getStatus();
      case 'voice_diagnose':
        return diagnose();
      case 'voice_synthesize': {
        const r = await synthesize({
          text: a.text,
          voice: a.voice,
          format: a.format,
          speed: a.speed,
          character: a.character,
          lang: a.lang,
          style: a.style,
        });
        if (!r.ok) return r;
        const { audio, ...meta } = r;
        // 工具结果只回元信息，不回传音频字节（避免把大段二进制塞进模型上下文）；也不会触发 QQ 发送
        return { ...meta, bytes: audio ? audio.length : (Number(meta.bytes) || 0) };
      }
      default:
        return fail('unknown_tool', `未知语音工具：${tool || '(空)'}（可用：voice_list_packs / voice_status / voice_diagnose / voice_synthesize）`);
    }
  }

  async function getLocalStatus(id) { return localRuntime.getStatus(id); }
  async function listLocalPacks() { return localRuntime.listPacks(); }
  async function getLocalSummary() { return localRuntime.getSummary(); }
  async function startLocalPack(id) { return localRuntime.start(id); }
  async function stopLocalPack(id) { return localRuntime.stop(id); }
  async function selectLocalModel(model) { return localRuntime.selectModel(model); }
  async function previewLocal(args) { return localRuntime.preview(args); }
  async function testLocalPack(args) { return localRuntime.testPack(args); }

  /** 设置页保存后热更新语音配置（保持同一 service 引用，QQ 的语音工具无需重建）。 */
  function updateConfig(raw) {
    cfg = normalizeVoiceConfig(raw);
    reloadPathsAndState();
    paths.packsDir = packsRoot;
    paths.stateFile = stateFile;
    paths.outboxDir = outboxRoot;
    service.config = cfg;
    log('info', '语音配置已热更新');
    return { ok: true };
  }

  const paths = { dataDir: dataRoot, packsDir: packsRoot, stateFile, outboxDir: outboxRoot };
  const service = {
    config: cfg,
    paths,
    listPacks,
    getPack,
    activate,
    importPack,
    removePack,
    getStatus,
    synthesize,
    sendVoice,
    withSender,
    diagnose,
    executeTool,
    updateConfig,
    getLocalStatus,
    listLocalPacks,
    getLocalSummary,
    startLocalPack,
    stopLocalPack,
    selectLocalModel,
    previewLocal,
    testLocalPack,
  };
  return service;
}
