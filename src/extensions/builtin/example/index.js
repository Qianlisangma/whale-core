// 最小示例扩展：演示 activate(ctx) / registerTool / deactivate(ctx)。
// 该目录位于源码仓库中，不会被扩展宿主自动加载；需要时复制到 <dataDir>/extensions/example/。
export async function activate(ctx) {
  ctx.logger.info('示例扩展已激活');

  ctx.registerTool('hello', {
    description: '示例工具：返回一句问候语',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '要问候的名字，默认「世界」' },
      },
      additionalProperties: false,
    },
    async handler(args) {
      const name = String(args?.name ?? '').trim().slice(0, 40) || '世界';
      return { ok: true, message: `你好，${name}！` };
    },
  });
}

export function deactivate(ctx) {
  ctx?.logger?.info?.('示例扩展已停用');
}
