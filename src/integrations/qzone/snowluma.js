// 出处：移植自 dsh-qzone-agent 的 src/snowluma.js（MIT License；原版权归 dsh-qzone-agent contributors 所有）。
// 适配：连接目标只从 whale-core 自己的 `config.qzone.snowluma` 读取；`SNOWLUMA_ONEBOT_CONFIG` 仅作配置为空时的兜底。
// SnowLuma 端口：通过 OneBot HTTP 入口调用 qzone 动作（get_qzone_feeds / get_qzone_msg_list /
// get_qzone_msg_detail / comment_qzone）。测试与演示用内存假端口替换。
import fs from 'node:fs';

/**
 * 解析 SnowLuma 连接地址。优先 cfg.snowluma.url + token；否则读 onebot_<QQ>.json 的 networks.httpServers[0]。
 * 返回 { url, token }。不打印令牌。
 */
export function resolveSnowLumaConnection(cfg, env = process.env) {
  const s = cfg?.snowluma || {};
  if (String(s.url || '').trim()) return { url: String(s.url).trim(), token: String(s.token || '') };
  const cfgPath = String(s.onebotConfigPath || '').trim() || env.SNOWLUMA_ONEBOT_CONFIG;
  if (!cfgPath) throw new Error('没有配置 snowluma.onebotConfigPath（或 snowluma.url）');
  const c = JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''));
  const servers = c?.networks?.httpServers;
  if (!Array.isArray(servers) || servers.length === 0) throw new Error('SnowLuma 配置里没有 httpServers');
  const first = servers[0];
  const host = first.host && first.host !== '0.0.0.0' ? first.host : '127.0.0.1';
  let p = first.path || '/';
  if (!p.startsWith('/')) p = `/${p}`;
  if (!first.port) throw new Error('SnowLuma 配置里 httpServers[0] 缺少 port');
  return { url: `http://${host}:${first.port}${p}`, token: first.accessToken || '' };
}

/**
 * 返回一个 SnowLumaPort：call(action, params, {timeoutMs}) -> Promise<data>。
 * 抛出的错误带 code（network / bad-response / action-failed）与 ambiguous（是否可能已在服务端生效）。
 */
export function createSnowLumaPort(cfg, { env = process.env, fetchImpl = fetch } = {}) {
  const defaultTimeout = Math.max(1000, Number(cfg?.snowluma?.actionTimeoutMs) || 30000);
  return {
    async call(action, params = {}, { timeoutMs = defaultTimeout } = {}) {
      const { url, token } = resolveSnowLumaConnection(cfg, env);
      let res;
      try {
        res = await fetchImpl(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ action, params }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        const err = new Error(`动作 ${action} 网络失败：${e?.name || 'Error'} ${e?.message || e}`);
        err.code = 'network';
        err.ambiguous = true; // 请求可能已到达服务端
        throw err;
      }
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      if (!json) {
        const err = new Error(`动作 ${action} 返回非 JSON（HTTP ${res.status}）：${text.slice(0, 200)}`);
        err.code = 'bad-response';
        err.ambiguous = res.status >= 500;
        throw err;
      }
      if (!res.ok || json.status !== 'ok' || (json.retcode ?? 0) !== 0) {
        const detail = String(json.message ?? json.msg ?? json.wording ?? text).slice(0, 260);
        const err = new Error(`动作 ${action} 失败：HTTP ${res.status} status=${json.status} retcode=${json.retcode} ${detail}`);
        err.code = 'action-failed';
        err.ambiguous = false;
        throw err;
      }
      return json.data;
    },
  };
}
