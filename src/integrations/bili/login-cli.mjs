#!/usr/bin/env node
// whale-core · B站扫码登录 CLI（走正在运行的 whale-core 宿主 API）。
//
// 常用：
//   node src/integrations/bili/login-cli.mjs qr --target self --out .scratch/bili-qr.png
//   node src/integrations/bili/login-cli.mjs qr --target owner --allow-same-as-owner --out .scratch/bili-qr-owner.png
//   node src/integrations/bili/login-cli.mjs accounts
//   node src/integrations/bili/login-cli.mjs verify --target self
//   node src/integrations/bili/login-cli.mjs reset --target self
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { DEFAULT_DATA_DIR } from '../../paths.js';

function parseArgv(argv) {
  const out = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) { out.flags[a.slice(2, eq)] = a.slice(eq + 1); continue; }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { out.flags[a.slice(2)] = next; i += 1; }
      else out.flags[a.slice(2)] = true;
    } else out._.push(a);
  }
  return out;
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function print(obj) { process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`); }

function resolveBase(flags) {
  if (typeof flags.base === 'string' && flags.base.trim()) return flags.base.replace(/\/+$/, '');
  const home = process.env.WHALE_CORE_HOME || DEFAULT_DATA_DIR;
  const candidates = [path.join(home, 'runtime.json'), process.env.WHALE_CORE_RUNTIME || ''].filter(Boolean);
  for (const file of candidates) {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (j?.port) return `http://127.0.0.1:${j.port}${j.apiPrefix || '/dsh-whale-core/api'}`;
    } catch {}
  }
  return 'http://127.0.0.1:63538/dsh-whale-core/api';
}

async function call(base, pathname, { method = 'GET', body } = {}) {
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch { data = { ok: false, error: `HTTP ${res.status}` }; }
  return { status: res.status, data };
}

const argv = parseArgv(process.argv.slice(2));
const cmd = String(argv._[0] || 'help');
const f = argv.flags;
const base = resolveBase(f);
const jsonOnly = f.json === true;

async function main() {
  if (cmd === 'help' || f.help) {
    process.stdout.write([
      '鲸小汐核心 · B站扫码登录',
      '  qr --target self|owner [--allow-same-as-owner] [--out 图片路径] [--wait-seconds 170] [--once]',
      '  accounts',
      '  verify --target self|owner',
      '  reset --target self|owner|both',
      '可选：--base http://127.0.0.1:<端口>/dsh-whale-core/api',
      '',
    ].join('\n'));
    return 0;
  }
  if (cmd === 'accounts') {
    const r = await call(base, '/bili/accounts');
    print(r.data);
    return r.data?.ok ? 0 : 1;
  }
  if (cmd === 'verify' || cmd === 'reset') {
    const target = String(f.target || 'self') === 'owner' ? 'owner' : String(f.target || 'self');
    const r = await call(base, cmd === 'verify' ? '/bili/account/verify' : '/bili/account/reset', {
      method: 'POST', body: { target },
    });
    print(r.data);
    return r.data?.ok ? 0 : 1;
  }
  if (cmd !== 'qr') {
    print({ ok: false, error: `未知命令：${cmd}` });
    return 2;
  }
  const target = String(f.target || 'self') === 'owner' ? 'owner' : 'self';
  const started = await call(base, '/bili/qr/start', {
    method: 'POST',
    body: { target, allowSameAsOwner: f['allow-same-as-owner'] === true },
  });
  if (!started.data?.ok || !started.data?.image) {
    print({ ok: false, stage: 'start', ...started.data });
    return 1;
  }
  const data = started.data;
  const outFile = path.resolve(typeof f.out === 'string' && f.out.trim()
    ? f.out
    : path.join('.scratch', `bili-qr-${target}.png`));
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const m = /^data:image\/png;base64,(.+)$/i.exec(String(data.image));
  if (!m) {
    print({ ok: false, stage: 'decode', error: '宿主返回的二维码不是 PNG data URL' });
    return 1;
  }
  fs.writeFileSync(outFile, Buffer.from(m[1], 'base64'));
  const summary = {
    ok: true, status: 'waiting', id: data.id, target: data.target,
    imagePath: outFile, expiresAt: data.expiresAt, expected: data.expected || null,
    note: '请用 B站 App 扫描 imagePath 中的二维码，并在手机上确认登录。',
  };
  if (f.once === true) { print(summary); return 0; }
  if (!jsonOnly) print({ ...summary, polling: true });
  const deadline = Date.now() + (Math.max(15, Number(f['wait-seconds']) || 170) * 1000);
  let lastStatus = '';
  while (Date.now() < deadline) {
    await sleep(1500);
    const polled = await call(base, `/bili/qr/poll?id=${encodeURIComponent(data.id)}`);
    const r = polled.data || {};
    const st = String(r.status || '');
    if (st && st !== lastStatus) {
      lastStatus = st;
      if (!jsonOnly) print({ ok: r.ok !== false, status: st, ...(r.account ? { account: r.account } : {}), ...(r.error ? { error: r.error } : {}) });
    }
    if (st === 'confirmed') {
      if (jsonOnly) print({ ok: true, status: 'confirmed', ...r, imagePath: outFile });
      return r.ok === false ? 1 : 0;
    }
    if (st === 'expired' || st === 'failed' || st === 'wrong-account') {
      if (jsonOnly) print({ ...r, status: st, imagePath: outFile });
      return 1;
    }
  }
  try { await call(base, '/bili/qr/cancel', { method: 'POST', body: { id: data.id } }); } catch {}
  print({ ok: false, status: 'timeout', id: data.id, imagePath: outFile });
  return 1;
}

main().then((code) => process.exit(code ?? 0)).catch((error) => {
  print({ ok: false, error: String(error?.message || error) });
  process.exit(1);
});
