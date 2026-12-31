#!/usr/bin/env node
//   node src/integrations/bili/cli.mjs help
//   node src/integrations/bili/cli.mjs status --data-dir <DATA_DIR> [--role-dir <ROLE_DIR>] [--json]
//   node src/integrations/bili/cli.mjs search 猫咪 --data-dir <DATA_DIR> --go
//
// 安全约定：
//   · 配置默认 enabled=false；未启用时任何联网命令都返回 BILI_DISABLED（退出码 1）。
//   · 写类命令（watch/comment/reply/like/coin/favorite/dynamic-post/share/dm/tick/delete-comment）
//     默认只做 dry 预览；必须显式加 `--go` 才会真正提交（--dry 可显式预览）。
//   · 读类命令（search/video/comments/me）直接只读；也接受 --dry 只看计划。
//   · 凭据只从 whale-core 自己配置的 credentialsFile 读取，输出里不包含明文。
import process from 'node:process';
import { loadBiliConfig, createBiliModule } from './index.js';
import { DEFAULT_DATA_DIR } from '../../paths.js';

function parseArgv(argv) {
  const out = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--') { out._.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) { out.flags[a.slice(2, eq)] = a.slice(eq + 1); continue; }
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { out.flags[k] = next; i += 1; } else out.flags[k] = true;
    } else {
      out._.push(a);
    }
  }
  return out;
}

const HELP = `鲸小汐核心 · B站 CLI
用法: node src/integrations/bili/cli.mjs <命令> [参数...] [--data-dir 目录] [--role-dir 目录] [--config 文件] [--json]

只读命令:
  status                         本地状态（凭据是否齐全、账本、配置路径；不联网）
  credentials-status             同 status 的凭据部分
  routine-plan                   查看当前自由作息（每日跳过骰/时段/骰子额度配置，纯本地）
  me                             看当前登录的 B站账号（nav）
  search <关键词> [--page N]     搜视频（WBI 签名）
  video <BV>                     看视频信息
  comments <BV> [--pn N] [--ps N] [--sort N]  读评论区

动作命令（默认 dry 预览；加 --go 才真正执行）:
  watch <BV> [--score 0-20] [--reason ...] [--quote ...] [--favorite]
  comment <BV> --message "..." [--type 1] [--root R] [--parent P]
  reply <BV> --root R --message "..." [--parent P]
  like <BV> | like <BV> --rpid R --oid O [--type 1]
  coin <BV> [--count 1|2] [--select-like]
  favorite <BV> --reason "..." [--media-id M] | favorite <BV> --remove --reason ...
  dynamic-post --text "..." [--bvid BV]
  share <BV> [--comment ...] [--via dynamic|dm|text] [--score N]
  dm --to <mid> --message "..." [--to-mid <mid>]
  delete-comment <BV> --rpid R [--oid O]
  tick                           跑一次调度器 tick（每日跳过骰/时段骰子额度/预算闸）

配置默认 enabled=false（不联网）。写操作必须显式 --go；--dry 可强制预览。
`;

function asInt(v) {
  if (v === undefined || v === null || v === true || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function print(obj) {
  process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);
}

async function main() {
  const argv = parseArgv(process.argv.slice(2));
  const cmd = String(argv._[0] ?? (argv.flags.help || argv.flags.h ? 'help' : '')).trim();
  if (!cmd || cmd === 'help' || cmd === '-h') { process.stdout.write(HELP); process.exit(cmd ? 0 : 2); }
  const f = argv.flags;
  const env = process.env;
  const dataDir = typeof f['data-dir'] === 'string' ? f['data-dir'] : (env.WHALE_CORE_HOME || DEFAULT_DATA_DIR);
  const roleDir = typeof f['role-dir'] === 'string' ? f['role-dir'] : undefined;
  const configFile = typeof f.config === 'string' ? f.config : (env.WHALE_CORE_CONFIG || undefined);

  // 只在显式给了 config 文件或 dataDir 下存在 config.json 时加载文件；否则用默认配置（enabled=false）。
  const fs = await import('node:fs');
  const path = await import('node:path');
  let file = configFile;
  if (!file) {
    const guess = path.resolve(dataDir, 'config.json');
    if (fs.existsSync(guess)) file = guess;
  }
  let cfg;
  try {
    cfg = file ? loadBiliConfig({ file, dataDir, roleDir }) : loadBiliConfig({ config: {}, dataDir, roleDir });
  } catch (error) {
    print({ ok: false, code: 'BILI_CONFIG_ERROR', error: String(error?.message ?? error) });
    process.exit(1);
  }

  const WRITE_COMMANDS = new Set(['watch', 'comment', 'reply', 'like', 'coin', 'favorite', 'dynamic-post', 'share', 'dm', 'delete-comment', 'tick']);
  const isWrite = WRITE_COMMANDS.has(cmd);
  const go = f.go === true;
  const forceDry = f.dry === true;
  const dryRun = isWrite ? (forceDry || !go || cfg.dryRun === true) : (forceDry || cfg.dryRun === true);

  if (cmd === 'night-plan' || cmd === 'routine-plan') {
    const mod = createBiliModule({ config: { ...cfg, dryRun }, dataDir, roleDir, logger: null });
    print({ ok: true, ...mod.routine.status(Date.now()) });
    process.exit(0);
  }

  const mod = createBiliModule({ config: { ...cfg, dryRun }, dataDir, roleDir, logger: null });
  let result;
  switch (cmd) {
    case 'status':
    case 'credentials-status':
      result = mod.tools.bili_credentials_status();
      result = { ...result, scheduler: mod.scheduler.status() };
      break;
    case 'me':
      result = await mod.tools.bili_me();
      break;
    case 'search':
      result = await mod.tools.bili_search({ keyword: argv._.slice(1).join(' '), page: asInt(f.page) });
      break;
    case 'video':
      result = await mod.tools.bili_video_info({ bvid: argv._[1] });
      break;
    case 'comments':
      result = await mod.tools.bili_comments({ bvid: argv._[1], pn: asInt(f.pn), ps: asInt(f.ps), sort: asInt(f.sort) });
      break;
    case 'watch':
      result = await mod.tools.bili_watch({
        bvid: argv._[1], score: asInt(f.score), reason: typeof f.reason === 'string' ? f.reason : '',
        quote: typeof f.quote === 'string' ? f.quote : '', favorite: f.favorite === true,
      });
      break;
    case 'comment':
      result = await mod.tools.bili_comment({
        bvid: argv._[1], oid: typeof f.oid === 'string' ? f.oid : undefined,
        message: typeof f.message === 'string' ? f.message : '', type: asInt(f.type),
        root: typeof f.root === 'string' ? f.root : undefined, parent: typeof f.parent === 'string' ? f.parent : undefined,
      });
      break;
    case 'reply':
      result = await mod.tools.bili_reply_comment({
        bvid: argv._[1], oid: typeof f.oid === 'string' ? f.oid : undefined,
        root: typeof f.root === 'string' ? f.root : undefined, parent: typeof f.parent === 'string' ? f.parent : undefined,
        message: typeof f.message === 'string' ? f.message : '', type: asInt(f.type),
      });
      break;
    case 'delete-comment':
      result = await mod.tools.bili_delete_comment({
        bvid: argv._[1], oid: typeof f.oid === 'string' ? f.oid : undefined, rpid: typeof f.rpid === 'string' ? f.rpid : '',
      });
      break;
    case 'like':
      result = await mod.tools.bili_like({
        bvid: argv._[1], rpid: typeof f.rpid === 'string' ? f.rpid : undefined,
        oid: typeof f.oid === 'string' ? f.oid : undefined, type: asInt(f.type), unlike: f.unlike === true,
      });
      break;
    case 'coin':
      result = await mod.tools.bili_coin({ bvid: argv._[1], count: asInt(f.count), selectLike: f['select-like'] === true });
      break;
    case 'favorite':
      result = await mod.tools.bili_favorite({
        bvid: argv._[1], reason: typeof f.reason === 'string' ? f.reason : '',
        mediaId: typeof f['media-id'] === 'string' ? f['media-id'] : undefined, remove: f.remove === true,
      });
      break;
    case 'dynamic-post':
      result = await mod.tools.bili_dynamic_post({ text: typeof f.text === 'string' ? f.text : '', bvid: typeof f.bvid === 'string' ? f.bvid : undefined });
      break;
    case 'share':
      result = await mod.tools.bili_share_video({
        bvid: argv._[1], comment: typeof f.comment === 'string' ? f.comment : '',
        via: typeof f.via === 'string' ? f.via : undefined, score: asInt(f.score),
        toMid: typeof f.to === 'string' ? f.to : undefined,
      });
      break;
    case 'dm':
      result = await mod.tools.bili_dm_send({
        toMid: typeof f.to === 'string' ? f.to : (typeof f['to-mid'] === 'string' ? f['to-mid'] : ''),
        message: typeof f.message === 'string' ? f.message : '',
      });
      break;
    case 'tick':
      result = await mod.scheduler.tick();
      break;
    default:
      print({ ok: false, code: 'BILI_UNKNOWN_COMMAND', error: `未知命令：${cmd}` });
      process.exit(2);
  }
  if (isWrite) result = { ...result, dryRun: result?.dryRun === true || (dryRun && result?.ok === true) };
  print(result);
  process.exit(result?.ok ? 0 : 1);
}

main().catch((error) => {
  print({ ok: false, code: 'BILI_CLI_ERROR', error: String(error?.stack ?? error?.message ?? error) });
  process.exit(1);
});
