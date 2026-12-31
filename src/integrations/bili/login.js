//
// 边界：
//   · 只打开 B 站官方登录页，不填账号密码、不点登录按钮；
//   · 只有扫码确认、nav 校验成功且归属校验通过后才写凭据；
//   · 凭据只写 whale-core 自己的 state/bili/{credentials,owner-credentials}.json；
//   · 返回值/日志绝不包含 cookie 明文。
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  loadCredentials, saveCredentials, normalizeCredentials, buildCookieHeader,
  credentialStatus, removeCredentials,
} from './credentials.js';
import { ownerCredentialsFile } from './engine-config.js';

const LOGIN_URL = 'https://passport.bilibili.com/login';
const SESSION_TTL_MS = 170_000;
const START_WAIT_MS = 20_000;
const QR_WAIT_MS = 18_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function normalizeTarget(target) {
  const t = String(target || 'self').trim().toLowerCase();
  if (t === 'owner' || t === '主人') return 'owner';
  return 'self';
}

function findEdge(explicit = '') {
  const candidates = [
    explicit,
    process.env.WHALE_CORE_EDGE,
    process.env['PROGRAMFILES(X86)'] ? path.join(process.env['PROGRAMFILES(X86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '',
    process.env.PROGRAMFILES ? path.join(process.env.PROGRAMFILES, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try { if (fs.existsSync(candidate)) return candidate; } catch {}
  }
  return '';
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address()?.port;
      server.close(() => resolve(port));
    });
  });
}

async function waitJson(url, timeoutMs, fetchImpl = fetch) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetchImpl(url);
      if (res.ok) return res.json();
    } catch {}
    await sleep(250);
  }
  throw new Error(`Edge 调试端口没响应（${Math.round(timeoutMs / 1000)} 秒）`);
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    ws.addEventListener('message', (event) => {
      let message = null;
      try { message = JSON.parse(String(event.data)); } catch { return; }
      if (!message?.id || !this.pending.has(message.id)) return;
      const { resolve, reject } = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message || JSON.stringify(message.error)));
      else resolve(message.result);
    });
    ws.addEventListener('close', () => {
      for (const { reject } of this.pending.values()) reject(new Error('Edge 调试连接已关闭'));
      this.pending.clear();
    });
  }

  static connect(url) {
    if (typeof WebSocket !== 'function') return Promise.reject(new Error('当前运行时没有 WebSocket，无法驱动 Edge'));
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('连接 Edge 调试端口超时')); }, 10_000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(new Cdp(ws)); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('连接 Edge 调试端口失败')); }, { once: true });
    });
  }

  send(method, params = {}) {
    if (!this.ws || this.ws.readyState !== 1) return Promise.reject(new Error('Edge 调试连接不可用'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        reject(new Error(`${method} 超时`));
      }, 15_000);
      timer.unref?.();
    });
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    return result?.result?.value;
  }

  close() { try { this.ws.close(); } catch {} }
}

function killEdge(edge) {
  if (!edge?.pid) return;
  try { edge.kill(); } catch {}
  setTimeout(() => {
    try { spawn('taskkill', ['/pid', String(edge.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch {}
  }, 400).unref?.();
}

function removeDir(dir) {
  if (!dir) return;
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  for (const delay of [800, 2000]) {
    const t = setTimeout(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }, delay);
    t.unref?.();
  }
}

function cleanupStaleProfiles() {
  try {
    const root = os.tmpdir();
    for (const name of fs.readdirSync(root)) {
      if (!name.startsWith('whale-core-bili-qr-')) continue;
      const dir = path.join(root, name);
      try {
        const stat = fs.statSync(dir);
        if (Date.now() - stat.mtimeMs > 3_600_000) fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  } catch {}
}

async function waitForQrImage(cdp, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const image = await cdp.evaluate(`(() => {
        const imgs = [...document.querySelectorAll('img')];
        const hit = imgs.find((img) => {
          const src = String(img.src || '');
          const rect = img.getBoundingClientRect();
          return src.startsWith('data:image/png') && rect.width > 50 && rect.height > 50;
        });
        return hit ? hit.src : '';
      })()`);
      if (image && image.length > 2000) return image;
    } catch {}
    await sleep(500);
  }
  return '';
}

async function navAccount(cookies, fetchImpl = fetch) {
  const cookie = buildCookieHeader(cookies);
  if (!cookie) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetchImpl('https://api.bilibili.com/x/web-interface/nav', {
      headers: { 'user-agent': UA, referer: 'https://www.bilibili.com/', cookie },
      signal: controller.signal,
    });
    const data = await res.json();
    if (!data?.data?.isLogin || !data.data.mid) return null;
    return { mid: String(data.data.mid), name: String(data.data.uname ?? ''), raw: data.data };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function ensureBuvid3(cookies, fetchImpl = fetch) {
  if (cookies.buvid3) return cookies;
  try {
    const res = await fetchImpl('https://api.bilibili.com/x/frontend/finger/spi', {
      headers: { 'user-agent': UA, referer: 'https://www.bilibili.com/' },
    });
    const j = await res.json();
    const b3 = String(j?.data?.b_3 ?? '').trim();
    if (b3) cookies.buvid3 = b3;
  } catch {}
  return cookies;
}

/**
 * 扫码账号归属校验（纯函数）。
 * target='owner' 只用于偏好抓取，不能是 self；target='self' 不能静默换成别的账号。
 */
export function validateQrAccount({
  target = 'self', account = {}, selfMid = '', ownerMid = '', expectedMid = '',
  expectedName = '', allowSameAsOwner = false, allowSwitch = false,
} = {}) {
  const t = normalizeTarget(target);
  const mid = String(account?.mid ?? '');
  if (!mid) return { ok: false, status: 'failed', error: '扫码后没读到 mid' };
  const who = `${account.name || mid}（${mid}）`;
  if (t === 'owner') {
    if (selfMid && mid === selfMid) return { ok: false, status: 'wrong-account', error: `扫码的是鲸小汐的 B站账号（${who}），不是主人；请换主人账号扫。` };
    const must = String(expectedMid || ownerMid || '');
    if (must && mid !== must) return { ok: false, status: 'wrong-account', error: `扫码的是 ${who}，不是配置里的主人 ${expectedName || ''}（${must}）` };
    return { ok: true, target: t, account: { mid, name: String(account.name || '') } };
  }
  const sameConfigured = Boolean(selfMid && ownerMid && String(selfMid) === String(ownerMid));
  if (!allowSameAsOwner && !sameConfigured && ownerMid && mid === ownerMid) {
    return { ok: false, status: 'wrong-account', error: `扫码的是主人账号（${who}），不能当鲸小汐的 B站账号。若主人和鲸小汐共用同一个号，请勾选“与主人同一个号”再扫。` };
  }
  const must = String(expectedMid || (!allowSwitch ? selfMid : '') || '');
  if (must && mid !== must) {
    if (allowSameAsOwner && ownerMid && mid === ownerMid) return { ok: true, target: t, account: { mid, name: String(account.name || '') }, switched: true };
    return { ok: false, status: 'wrong-account', error: `扫码的是 ${who}，不是当前鲸小汐账号 ${expectedName || ''}（${must}）。要换号请先清除旧凭据或显式允许换号。` };
  }
  return { ok: true, target: t, account: { mid, name: String(account.name || '') } };
}

/**
 * @param {{
 *  getConfig: () => object, dataDir: string,
 *  updateAccount?: (target:'self'|'owner', account:{mid:string,name:string}) => void|Promise<void>,
 *  saveConfigFile?: boolean, fetch?: Function, edgePath?: string,
 * }} opts
 */
export function createBiliLogin({
  getConfig, dataDir, updateAccount = null, saveConfigFile = true,
  fetch: fetchImpl = fetch, edgePath = '',
} = {}) {
  const sessions = new Map();
  const config = () => {
    const cfg = getConfig?.();
    if (!cfg) throw new Error('缺少 whale-core B 站配置');
    return cfg;
  };
  const fileFor = (target) => (normalizeTarget(target) === 'owner'
    ? ownerCredentialsFile(config())
    : config().credentialsFile);

  function cleanupSession(id) {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    if (session.timer) clearTimeout(session.timer);
    try { session.cdp?.close(); } catch {}
    killEdge(session.edge);
    removeDir(session.profileDir);
  }

  function closeAll() {
    for (const id of [...sessions.keys()]) cleanupSession(id);
  }

  async function updateConfigAccount(target, account) {
    if (typeof updateAccount !== 'function') return;
    try { await updateAccount(target, { mid: String(account.mid), name: String(account.name || '') }); }
    catch {}
  }

  async function persist(target, cookies, account) {
    const t = normalizeTarget(target);
    const safe = { mid: String(account.mid), name: String(account.name || '') };
    const payload = {
      ...cookies,
      mid: safe.mid,
      name: safe.name,
      savedAt: new Date().toISOString(),
    };
    const file = fileFor(t);
    const saved = saveCredentials(file, payload);
    await updateConfigAccount(t, safe);
    return { ...safe, target: t, savedAt: saved.status.savedAt || payload.savedAt, file };
  }

  async function startQrLogin({ target = 'self', expectedMid = '', expectedName = '', allowSameAsOwner = false } = {}) {
    closeAll();
    cleanupStaleProfiles();
    const t = normalizeTarget(target);
    const edgeExe = findEdge(edgePath);
    if (!edgeExe) return { ok: false, status: 'failed', error: '找不到 Edge（可设 WHALE_CORE_EDGE 指向 msedge.exe）' };
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-core-bili-qr-'));
    const port = await freePort();
    const edge = spawn(edgeExe, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      `--remote-debugging-port=${port}`, `--user-data-dir=${profileDir}`,
      '--window-size=560,760', 'about:blank',
    ], { stdio: 'ignore', windowsHide: true });
    let cdp = null;
    try {
      await waitJson(`http://127.0.0.1:${port}/json/version`, START_WAIT_MS, fetchImpl);
      const tabRes = await fetchImpl(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
      if (!tabRes.ok) throw new Error(`Edge 新建标签失败（HTTP ${tabRes.status}）`);
      const tab = await tabRes.json();
      cdp = await Cdp.connect(tab.webSocketDebuggerUrl);
      await cdp.send('Page.enable');
      await cdp.send('Runtime.enable');
      await cdp.send('Network.enable');
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 560, height: 760, deviceScaleFactor: 1, mobile: false });
      await cdp.send('Page.navigate', { url: LOGIN_URL });
      const image = await waitForQrImage(cdp, QR_WAIT_MS);
      if (!image) throw new Error('没等到二维码：B站登录页可能被风控或改版，稍后重试或手动粘贴 cookie');
      const id = `qr_${crypto.randomUUID()}`;
      const session = {
        id, edge, cdp, profileDir, createdAt: Date.now(),
        expiresAt: Date.now() + SESSION_TTL_MS,
        target: t,
        expectedMid: String(expectedMid ?? '').trim(),
        expectedName: String(expectedName ?? '').trim(),
        allowSameAsOwner: allowSameAsOwner === true,
        timer: null,
      };
      session.timer = setTimeout(() => cleanupSession(id), SESSION_TTL_MS + 3000);
      session.timer.unref?.();
      sessions.set(id, session);
      return {
        ok: true, id, image, expiresAt: session.expiresAt, target: t,
        expected: { mid: session.expectedMid, name: session.expectedName },
      };
    } catch (error) {
      try { cdp?.close(); } catch {}
      killEdge(edge);
      removeDir(profileDir);
      return { ok: false, status: 'failed', error: String(error?.message || error) };
    }
  }

  async function pollQrLogin(id) {
    const session = sessions.get(id);
    if (!session) return { ok: false, status: 'expired', error: '扫码会话不存在或已过期' };
    if (Date.now() > session.expiresAt) {
      cleanupSession(id);
      return { ok: true, status: 'expired' };
    }
    try {
      let text = '';
      try { text = String(await session.cdp.evaluate('document.body.innerText') ?? ''); } catch {}
      if (/二维码已失效|二维码失效|二维码过期/.test(text)) {
        cleanupSession(id);
        return { ok: true, status: 'expired' };
      }
      const scanned = /扫码成功|请在手机上确认|已扫码/.test(text);
      const all = await session.cdp.send('Network.getAllCookies');
      const cookies = {};
      for (const cookie of all?.cookies ?? []) {
        if (!/(^|\.)bilibili\.com$/.test(String(cookie.domain ?? ''))) continue;
        if (['SESSDATA', 'bili_jct', 'buvid3', 'DedeUserID'].includes(cookie.name)) cookies[cookie.name] = cookie.value;
      }
      if (cookies.SESSDATA && cookies.bili_jct) {
        const normalized = normalizeCredentials({
          sessdata: cookies.SESSDATA, bili_jct: cookies.bili_jct,
          buvid3: cookies.buvid3 || '', mid: cookies.DedeUserID || '',
        });
        await ensureBuvid3(normalized, fetchImpl);
        const account = await navAccount(normalized, fetchImpl);
        if (account) {
          if (!normalized.buvid3) normalized.buvid3 = '';
          const cfg = config();
          const verdict = validateQrAccount({
            target: session.target, account, selfMid: String(cfg.self?.mid ?? ''),
            ownerMid: String(cfg.owner?.mid ?? ''), expectedMid: session.expectedMid,
            expectedName: session.expectedName, allowSameAsOwner: session.allowSameAsOwner,
          });
          if (!verdict.ok) {
            cleanupSession(id);
            return {
              ok: false, status: verdict.status, account: { mid: account.mid, name: account.name },
              expected: { mid: session.expectedMid, name: session.expectedName }, error: verdict.error,
            };
          }
          const file = fileFor(session.target);
          const payload = {
            ...normalized, mid: String(account.mid), name: String(account.name || ''),
            savedAt: new Date().toISOString(),
          };
          let saved;
          if (payload.buvid3) {
            saved = saveCredentials(file, payload).status;
          } else {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
            fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
            fs.renameSync(tmp, file);
            saved = credentialStatus(payload);
          }
          await updateConfigAccount(session.target, account);
          cleanupSession(id);
          return {
            ok: true, status: 'confirmed', target: session.target,
            account: { mid: String(account.mid), name: String(account.name || ''), savedAt: saved.savedAt || payload.savedAt },
          };
        }
      }
      return { ok: true, status: scanned ? 'scanned' : 'waiting' };
    } catch (error) {
      cleanupSession(id);
      return { ok: false, status: 'failed', error: String(error?.message || error) };
    }
  }

  function cancelQrLogin(id) {
    const had = sessions.has(id);
    cleanupSession(id);
    return { ok: true, cancelled: had };
  }

  function readAccount(target = 'self') {
    const t = normalizeTarget(target);
    const info = loadCredentials(fileFor(t));
    return {
      target: t,
      configured: Boolean(info.exists && info.status.configured),
      corrupt: Boolean(info.corrupt),
      file: info.file,
      status: info.status,
      mid: info.status?.mid || '',
      name: info.status?.name || '',
      savedAt: info.status?.savedAt || '',
      ...(info.error ? { error: info.error } : {}),
    };
  }

  function accountsStatus() {
    return { ok: true, self: readAccount('self'), owner: readAccount('owner') };
  }

  async function verifyStoredCredentials(target = 'self') {
    const t = normalizeTarget(target);
    const info = loadCredentials(fileFor(t));
    if (!info.exists) {
      return { ok: false, target: t, code: 'bili.no-credentials', error: `${t === 'owner' ? '主人' : '鲸小汐'}还没有 B站 登录凭据`, hint: '先扫码登录' };
    }
    if (info.corrupt || !info.credentials?.sessdata) {
      return { ok: false, target: t, code: 'bili.bad-credentials', error: '凭据文件读不出来或缺少 SESSDATA', hint: '清除旧凭据后重新扫码' };
    }
    const account = await navAccount(info.credentials, fetchImpl);
    if (!account) {
      return { ok: false, target: t, code: 'bili.cookie-expired', error: 'B站返回未登录（cookie 过期、被踢下线，或网络不通）', hint: '确认网络可访问 api.bilibili.com；仍失败就重新扫码' };
    }
    if (info.credentials.mid && String(info.credentials.mid) !== String(account.mid)) {
      return {
        ok: false, target: t, code: 'bili.mid-mismatch',
        error: `凭据里记的是 ${info.credentials.mid}，但 B站现在返回 ${account.mid}（${account.name || '?'}）`,
        hint: '清除旧凭据后重新扫码，避免串号',
      };
    }
    return { ok: true, target: t, account: { mid: String(account.mid), name: String(account.name || '') }, savedAt: String(info.credentials.savedAt || '') };
  }

  function removeAccount(target = 'self') {
    const t = normalizeTarget(target);
    const res = removeCredentials(fileFor(t));
    return { ...res, target: t };
  }

  return {
    startQrLogin, pollQrLogin, cancelQrLogin, closeAll, readAccount, accountsStatus,
    verifyStoredCredentials, removeAccount,
    get sessionCount() { return sessions.size; },
  };
}

export { findEdge, navAccount, LOGIN_URL, SESSION_TTL_MS };
export default createBiliLogin;
