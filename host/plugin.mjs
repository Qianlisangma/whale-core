// DSH 宿主插件：把核心运行时挂到 DSH 的 webServer 上，并随插件启停。
import { createCoreRuntime } from '../src/runtime.js';
import { API_PREFIX } from '../src/constants.js';

export const name = 'whale-core';
export const inject = ['webServer'];

/**
 * @param {object} ctx DSH Cordis 上下文
 * @param {object} [config] bundle patch 里的 config 行（可空）
 */
export function apply(ctx, config = {}) {
  const getService = (serviceName) => {
    try { return ctx.get?.(serviceName) ?? ctx[serviceName]; } catch { return undefined; }
  };
  // DSH 行里的 config 通常为空 {}：此时以 whale-core 自己的 config.json（设置页保存处）为准；
  // 只有显式在行内写了配置时才把它当作直接配置（测试/高级用法）。
  const rowConfig = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
  const runtime = createCoreRuntime({
    ...(Object.keys(rowConfig).length ? { config: rowConfig } : {}),
    getService, startSchedulers: true,
    fetchPricing: typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null,
  });

  ctx.effect(() => {
    const webServer = ctx.get?.('webServer') || ctx.webServer;
    if (!webServer || typeof webServer.register !== 'function') {
      throw new Error('whale-core：当前 DSH 宿主没有可用的 webServer 服务');
    }
    const dispose = webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      // 仅本机回环；runtime 内还会再校验一次 remoteAddress
      auth: 'anonymous',
      handler: (req, res) => runtime.handleRequest(req, res),
    });
    return () => { try { dispose?.(); } catch {} };
  });

  ctx.effect(() => {
    runtime.start();
    try {
      const webServer = ctx.get?.('webServer') || ctx.webServer;
      runtime.writeRuntimeFile(Number(webServer?.port) || 0);
    } catch {}
    return () => runtime.stop();
  });
}
