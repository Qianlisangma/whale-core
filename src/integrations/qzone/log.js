// 出处：移植自 dsh-qzone-agent 的 src/log.js（MIT License；原版权归 dsh-qzone-agent contributors 所有）。
// 适配：除文件日志外，可把日志行转交给 whale-core 注入的 logger（函数或对象）。
import fs from 'node:fs';
import path from 'node:path';
import { timeStr } from './policy.js';

/** 原插件同款：追加写文件，单文件超过 2MB 轮转成 .1；空 file 时写到 stdout。 */
export function createLogger(file) {
  return function logLine(message, timeZone = 'Asia/Shanghai') {
    const line = `[${timeStr(Date.now(), timeZone)}] ${String(message ?? '')}\n`;
    try {
      if (!file) { process.stdout.write(line); return; }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      try {
        const st = fs.statSync(file);
        if (st.size > 2 * 1024 * 1024) {
          try { fs.rmSync(`${file}.1`, { force: true }); } catch {}
          fs.renameSync(file, `${file}.1`);
        }
      } catch {}
      fs.appendFileSync(file, line, 'utf8');
    } catch {
      // 日志写不进去不能影响主流程
    }
  };
}

/** 把 whale-core 风格的 logger（console 式对象或用例注入函数）适配成原插件的 `(message, tz) => void`。 */
export function createLogLine({ logger = null, file = '' } = {}) {
  if (typeof logger === 'function') {
    return (message, timeZone) => {
      try { logger(message, timeZone); } catch {}
    };
  }
  if (logger && typeof logger.info === 'function') {
    return (message) => {
      try { logger.info(String(message ?? '')); } catch {}
    };
  }
  if (logger && typeof logger.log === 'function') {
    return (message) => {
      try { logger.log(String(message ?? '')); } catch {}
    };
  }
  return createLogger(file);
}
