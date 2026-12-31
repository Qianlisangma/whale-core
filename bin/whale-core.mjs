#!/usr/bin/env node
// 鲸小汐核心 CLI：serve（独立桥接进程）| status（看解析后的配置/路径）| version | help
import path from 'node:path';
import process from 'node:process';
import { APP_ID, APP_TITLE, VERSION } from '../src/constants.js';
import { loadConfig, ConfigError } from '../src/config.js';
import { resolvePaths, DEFAULT_DATA_DIR } from '../src/paths.js';
import { createCoreRuntime } from '../src/runtime.js';
import { createBridgeServer } from '../src/bridge-server.mjs';

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { out._.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) { out[a.slice(2, eq)] = a.slice(eq + 1); continue; }
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { out[k] = next; i++; }
      else out[k] = true;
    } else {
      out._.push(a);
    }
  }
  return out;
}

function defaultDataDirHint(env = process.env) {
  if (env.WHALE_CORE_HOME) return env.WHALE_CORE_HOME;
  return path.resolve(DEFAULT_DATA_DIR);
}

function helpText() {
  return `${APP_TITLE}（${APP_ID}）v${VERSION}

用法：
  whale-core serve [--config 文件] [--data-dir 目录] [--host 地址] [--port 端口]
      启动独立桥接进程（默认 http://127.0.0.1:3190），提供 /health、/status。
  whale-core status [--config 文件] [--data-dir 目录]
      只读查看解析后的配置与数据目录，不启动服务、不创建目录。
  whale-core version
      查看版本。
  whale-core help
      显示本帮助。

数据目录默认：${defaultDataDirHint()}
环境变量：WHALE_CORE_HOME（数据根）、WHALE_CORE_CONFIG（配置文件）
`;
}

function printJson(obj) {
  process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);
}

async function cmdServe(args) {
  const env = process.env;
  const dataDirArg = typeof args['data-dir'] === 'string' ? args['data-dir'] : undefined;
  const configArg = typeof args.config === 'string' ? args.config : undefined;
  const runtime = createCoreRuntime({
    configPath: configArg, dataDir: dataDirArg, env,
    fetchPricing: typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null,
  });
  const cfg = runtime.config;

  let host = cfg.bridge.host;
  let port = cfg.bridge.port;
  if (typeof args.host === 'string') {
    if (!['127.0.0.1', 'localhost', '::1'].includes(args.host)) {
      throw new ConfigError('--host 只允许本机回环地址');
    }
    host = args.host;
  }
  if (args.port !== undefined) {
    const p = Number(args.port);
    if (!Number.isInteger(p) || p < 0 || p > 65535) throw new ConfigError('--port 必须是 0~65535 的整数');
    port = p;
  }

  const bridge = createBridgeServer({ runtime, host, port });
  let addr;
  try {
    addr = await bridge.start();
  } catch (e) {
    if (e?.code === 'EADDRINUSE') {
      throw new Error(`端口 ${port} 已被占用，换一个 --port 或先停掉占用进程`);
    }
    throw e;
  }

  process.stdout.write(`${APP_TITLE}（${APP_ID}）桥接进程已启动\n`);
  process.stdout.write(`  地址：${addr.url}\n`);
  process.stdout.write(`  数据目录：${runtime.paths.root}\n`);
  process.stdout.write(`  角色：${runtime.paths.roleId}\n`);
  process.stdout.write(`  配置：${runtime.configPath}${runtime.configExists ? '' : '（不存在，使用默认配置）'}\n`);
  process.stdout.write('按 Ctrl+C 停止。\n');

  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    process.stdout.write(`\n收到 ${signal}，正在停止…\n`);
    try { await bridge.stop(); } catch {}
    process.exit(0);
  };
  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
  return bridge;
}

function cmdStatus(args) {
  const env = process.env;
  const dataDirArg = typeof args['data-dir'] === 'string' ? args['data-dir'] : undefined;
  const configArg = typeof args.config === 'string' ? args.config : undefined;
  const loaded = loadConfig({ configPath: configArg, dataDir: dataDirArg, env });
  const paths = resolvePaths({ dataDir: loaded.dataDir, roleId: loaded.config.roleId, env });
  printJson({
    app: APP_ID,
    version: VERSION,
    configPath: loaded.configPath,
    configExists: loaded.exists,
    dataDir: paths.root,
    roleId: paths.roleId,
    memoryDb: paths.roleMemoryDb,
    diaryDir: paths.diaryDir,
    bridge: loaded.config.bridge,
    enabledModulesHint: 'skeleton',
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0] || 'help';
  if (cmd === 'help' || args.help === true) { process.stdout.write(helpText()); return; }
  if (cmd === 'version' || args.version === true) { process.stdout.write(`${VERSION}\n`); return; }
  if (cmd === 'serve') { await cmdServe(args); return; }
  if (cmd === 'status') { cmdStatus(args); return; }
  process.stderr.write(`未知命令：${cmd}\n\n${helpText()}`);
  process.exitCode = 2;
}

main().catch((e) => {
  process.stderr.write(`错误：${e?.message || e}\n`);
  process.exitCode = 1;
});
