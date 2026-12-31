// whale-core B 站引擎配置镜像。
//
// whale-core 的唯一配置真相仍是根 config.json 的 `bili` 节。每次执行引擎命令前
// 由这里把当前配置转换成引擎可读的 engine-config.json（只写 whale-core 自己的 state/bili）。
import fs from 'node:fs';
import path from 'node:path';

function clone(value, fallback) {
  try { return JSON.parse(JSON.stringify(value ?? fallback)); }
  catch { return fallback; }
}

export function engineConfigFile(cfg) {
  return path.join(cfg.stateDir, 'engine-config.json');
}

export function ownerCredentialsFile(cfg) {
  return path.join(cfg.stateDir, 'owner-credentials.json');
}

export function buildEngineConfig(cfg, { now = () => Date.now() } = {}) {
  const qu = cfg.quota || {};
  const share = cfg.share || {};
  const listen = cfg.listen || {};
  const automation = cfg.automation || {};
  const person = cfg.persona || {};
  return {
    _whaleCore: {
      version: 1,
      generatedAt: new Date(now()).toISOString(),
      source: 'whale-core/config.json#bili',
    },
    persona: {
      name: String(person.name || cfg.self?.name || '鲸小汐').trim(),
      ownerTitle: String(person.ownerTitle || '主人').trim(),
      selfClaim: String(person.selfClaim || '我').trim(),
      diaryTitle: String(person.diaryTitle || '今日摘要').trim(),
    },
    self: clone(cfg.self, { mid: '', name: '' }),
    owner: clone(cfg.owner, { mid: '', name: '主人' }),
    preferences: clone(cfg.preferences, { like: [], dislike: [], weights: {} }),
    aliases: clone(cfg.aliases, []),
    notify: clone(cfg.notify, { type: 'none', url: '', template: 'text', cmd: '', timeoutMutes: [] }),
    interact: clone(cfg.interact, { enabled: true, maxCommentAgeDays: 14 }),
    quota: {
      ...clone(qu, {}),
      daily: Number(qu.commentDaily ?? 30),
      shareDaily: Number(qu.shareDaily ?? 3),
      scope: [],
    },
    limits: clone(cfg.limits, {}),
    // 旧定时分享在 whale-core 已由 routine+评分系统取代；引擎侧强制关闭。
    share: {
      enabled: false,
      via: String(share.via || 'dynamic'),
      minScore: Number(share.minScore ?? 13),
      silentAfterDays: 3,
      silentStopDays: 7,
      decayPerDay: 1,
    },
    listen: {
      comment: automation.commentListen === true,
      commentIntervalSec: Number(listen.commentIntervalSec ?? 300),
      scope: String(listen.scope || 'both'),
      oncePerPerson: listen.oncePerPerson === true,
      allDay: listen.allDay === true,
      dm: automation.dmListen === true,
      dmScope: String(listen.dmScope || 'owner'),
      live: automation.liveListen === true,
      liveRoom: String(listen.liveRoom || cfg.actions?.live?.room || ''),
      liveScope: String(listen.liveScope || 'owner'),
    },
    fishGuard: clone(cfg.fish, {}),
    shots: clone(cfg.shots, { dir: '', retentionDays: 7, maxMB: 0 }),
    diary: { enabled: cfg.diary?.enabled !== false },
    // 仅作参考：whale-core 的 B 站会话不靠本地 shell 运行；实际权限由 DSH preset 控制。
    agent: { sandbox: 'workspace-write' },
  };
}

export function writeEngineConfig(cfg, { file, now = () => Date.now() } = {}) {
  const target = path.resolve(String(file || engineConfigFile(cfg)));
  const data = buildEngineConfig(cfg, { now });
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, target);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
  return { file: target, config: data };
}

export default buildEngineConfig;
