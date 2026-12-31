// 轻量日志：按级别写文件（可选回显到控制台）。
import fs from 'node:fs';
import path from 'node:path';
import { LOG_LEVELS } from './constants.js';

const WEIGHT = Object.freeze({ debug: 10, info: 20, warn: 30, error: 40 });

export function createLogger({ file = '', level = 'info', echo = false, now = () => new Date(), name = 'whale-core' } = {}) {
  const threshold = WEIGHT[level] ?? WEIGHT.info;
  const safeFile = file ? path.resolve(String(file)) : '';
  let dirReady = false;

  function formatArg(arg) {
    if (typeof arg === 'string') return arg;
    if (arg instanceof Error) return arg.stack || arg.message;
    try { return JSON.stringify(arg); } catch { return String(arg); }
  }

  function write(lvl, args) {
    if ((WEIGHT[lvl] ?? 20) < threshold) return;
    const line = `[${now().toISOString()}] [${lvl}] [${name}] ${args.map(formatArg).join(' ')}`;
    if (safeFile) {
      try {
        if (!dirReady) { fs.mkdirSync(path.dirname(safeFile), { recursive: true }); dirReady = true; }
        fs.appendFileSync(safeFile, `${line}\n`, 'utf8');
      } catch {
        // 日志写失败不能拖垮主流程
      }
    }
    if (echo) {
      if (lvl === 'error') console.error(line);
      else if (lvl === 'warn') console.warn(line);
      else console.log(line);
    }
  }

  const logger = {
    level,
    file: safeFile,
    levels: LOG_LEVELS,
    debug: (...args) => write('debug', args),
    info: (...args) => write('info', args),
    warn: (...args) => write('warn', args),
    error: (...args) => write('error', args),
  };
  return logger;
}
