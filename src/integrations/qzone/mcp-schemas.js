// 出处：工具描述与参数移植自 dsh-qzone-agent 的 host/mcp-server.mjs（MIT License；原版权归 dsh-qzone-agent contributors 所有）。
// 适配：仅保留零依赖 JSON Schema 定义；@modelcontextprotocol/sdk / zod 的注册、鉴权与路由留给 whale-core 宿主层。

export const QZONE_TOOL_NAMES = Object.freeze([
  'list_pending',
  'get_event',
  'get_post_detail',
  'comment_post',
  'reply_comment',
  'mark_event',
  'get_quota',
]);

const token = {
  type: 'string',
  description: '会话令牌（唤醒提示顶部【会话令牌】里的那串，原样传入）',
};

export const QZONE_TOOL_SCHEMAS = Object.freeze([
  {
    name: 'list_pending',
    description: '列出 QQ 空间里当前待处理的事件（新说说、新评论/新回复），以及此刻的评论/回复额度。',
    inputSchema: {
      type: 'object',
      properties: {
        token,
        limit: { type: 'integer', minimum: 1, maximum: 100, description: '最多返回几条，默认 20' },
      },
      required: ['token'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_event',
    description: '查看某条 QQ 空间事件的完整内容（谁、说了什么、原说说内容、事件上下文等）。',
    inputSchema: {
      type: 'object',
      properties: {
        token,
        eventId: { type: 'string', description: '事件编号，例如 feed:<tid> 或 reply:<key>' },
      },
      required: ['token', 'eventId'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_post_detail',
    description: '读取某条 QQ 说说的详情和评论楼（摊平后的评论与回复列表），用于回复前看清上下文。',
    inputSchema: {
      type: 'object',
      properties: {
        token,
        tid: { type: 'string', description: '说说 tid' },
        targetUin: {
          anyOf: [{ type: 'string' }, { type: 'number' }],
          description: '说说主人的 QQ 号（看别人的说说详情时需要）',
        },
      },
      required: ['token', 'tid'],
      additionalProperties: false,
    },
  },
  {
    name: 'comment_post',
    description: '用你的角色口吻评论一条「新说说」事件。程序的额度、时效、防重复会强制校验；被拒会返回原因。',
    inputSchema: {
      type: 'object',
      properties: {
        token,
        eventId: { type: 'string', description: '事件编号（kind=post_comment）' },
        text: { type: 'string', description: '评论正文，简短像真人' },
      },
      required: ['token', 'eventId', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'reply_comment',
    description: '回复一条评论事件（自己说说下的新评论，或别人说说下对你的评论的楼中楼回复）。程序的额度、时效、防重复会强制校验。',
    inputSchema: {
      type: 'object',
      properties: {
        token,
        eventId: { type: 'string', description: '事件编号（kind=comment_reply）' },
        text: { type: 'string', description: '回复正文，简短像真人' },
      },
      required: ['token', 'eventId', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'mark_event',
    description: '把一条事件划掉：不评论也不回复（记录为已看/跳过）。',
    inputSchema: {
      type: 'object',
      properties: {
        token,
        eventId: { type: 'string', description: '事件编号' },
        action: { type: 'string', enum: ['skip', 'seen'], description: '默认 skip' },
        reason: { type: 'string', description: '可选：为什么跳过（≤200字）' },
      },
      required: ['token', 'eventId'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_quota',
    description: '查看此刻 QQ 空间的评论/回复额度（今日已用/上限、累计、最小间隔、下一次可发时间）。',
    inputSchema: {
      type: 'object',
      properties: { token },
      required: ['token'],
      additionalProperties: false,
    },
  },
]);

export const QZONE_MCP_TOOL_SCHEMAS = QZONE_TOOL_SCHEMAS;
