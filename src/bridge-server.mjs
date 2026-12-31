// 独立桥接进程的 HTTP 服务骨架：只监听本机回环，复用 core runtime 的处理器。
import http from 'node:http';
import { isLoopbackAddress, sendJson } from './http.js';

function formatHostForUrl(host) {
  return String(host).includes(':') ? `[${host}]` : host;
}

/**
 * @param {object} opts
 * @param {ReturnType<import('./runtime.js').createCoreRuntime>} opts.runtime
 * @param {string} [opts.host]
 * @param {number} [opts.port]
 */
export function createBridgeServer({ runtime, host = runtime.config.bridge.host, port = runtime.config.bridge.port } = {}) {
  if (!runtime) throw new Error('createBridgeServer 需要 runtime');
  if (!isLoopbackAddress(host) && host !== 'localhost') {
    throw new Error(`桥接服务只允许监听本机回环地址，当前为 ${JSON.stringify(host)}`);
  }

  let listening = false;
  const server = http.createServer((req, res) => {
    runtime.handleRequest(req, res).catch((e) => {
      runtime.logger?.error?.('桥接请求异常', e);
      try { sendJson(res, 500, { ok: false, error: 'internal_error' }); } catch {}
    });
  });

  function address() {
    const addr = server.address();
    if (!addr || typeof addr === 'string') return null;
    return {
      host: addr.address,
      port: addr.port,
      url: `http://${formatHostForUrl(addr.address)}:${addr.port}`,
    };
  }

  async function start() {
    if (listening) return address();
    runtime.start();
    await new Promise((resolve, reject) => {
      const onError = (e) => {
        server.off('listening', onListening);
        runtime.stop();
        reject(e);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });
    listening = true;
    return address();
  }

  async function stop() {
    if (!listening) {
      runtime.stop();
      return;
    }
    listening = false;
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeIdleConnections?.();
    });
    runtime.stop();
  }

  return { server, start, stop, address, get listening() { return listening; } };
}
