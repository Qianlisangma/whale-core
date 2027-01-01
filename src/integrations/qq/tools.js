// 鲸小汐核心 · QQ 聊天工具元数据（纯 Node、零第三方依赖）。
// 这里只放工具名、说明与 JSON Schema；真正的执行器在 service.js 的 executeTool（由宿主 tool hub 校验 token 后调用）。
// 工具名在 prompt 中以 `mcp__whale__qq_*` 呈现；executeTool 同时接受裸名 `qq_*` 与全名。

export const QQ_TOOL_PREFIX = 'mcp__whale__';

export const QQ_TOOL_NAMES = Object.freeze([
  'qq_send_message',
  'qq_send_burst',
  'qq_reply',
  'qq_send_poke',
  'qq_send_sticker',
  'qq_list_stickers',
  'qq_send_voice',
  'qq_list_voices',
  'qq_get_message_images',
  'qq_get_message_media',
  'qq_record_image_memory',
  'qq_sync_stickers',
  'qq_get_sticker_image',
  'qq_collect_sticker',
  'qq_sticker_note',
  'qq_delete_sticker',
  'qq_wait_for_messages',
  'qq_mark_read',
  'qq_close_conversation',
  'qq_set_wake_config',
  'qq_get_recent_messages',
  'qq_get_context_snapshot',
]);

export const QQ_TOOL_FULL_NAMES = Object.freeze(
  Object.fromEntries(QQ_TOOL_NAMES.map((n) => [n, `${QQ_TOOL_PREFIX}${n}`])),
);

export const QQ_MEMORY_TOOL_NAMES = Object.freeze([
  `${QQ_TOOL_PREFIX}memory_search`,
  `${QQ_TOOL_PREFIX}memory_read`,
]);

// 工具 → cfg.tools 开关键。mark_read / context_snapshot 是只读或轻量决策工具，没有单独开关（恒可用）。
export const QQ_TOOL_ENABLED_KEYS = Object.freeze({
  qq_send_message: 'sendMessage',
  qq_send_burst: 'sendBurst',
  qq_reply: 'reply',
  qq_send_poke: 'poke',
  qq_send_sticker: 'sendSticker',
  qq_list_stickers: 'listStickers',
  qq_send_voice: 'sendVoice',
  qq_list_voices: 'listVoices',
  qq_get_message_images: 'getMessageImages',
  qq_get_message_media: 'getMessageMedia',
  qq_record_image_memory: 'recordImageMemory',
  qq_sync_stickers: 'syncStickers',
  qq_get_sticker_image: 'getStickerImage',
  qq_collect_sticker: 'collectSticker',
  qq_sticker_note: 'stickerNote',
  qq_delete_sticker: 'deleteSticker',
  qq_wait_for_messages: 'wait',
  qq_close_conversation: 'close',
  qq_set_wake_config: 'setWakeConfig',
  qq_get_recent_messages: 'recent',
  qq_mark_read: null,
  qq_get_context_snapshot: null,
});

const tokenProp = {
  type: 'string',
  description: '会话令牌（唤醒提示顶部【会话令牌】里的那串，原样传入；由宿主 tool hub 校验）',
};

const triggerProps = {
  atMention: { type: 'boolean', description: '有人 @ 机器人时唤醒' },
  nameMention: { type: 'boolean', description: '消息文本或群名片包含机器人名字时唤醒' },
  question: { type: 'boolean', description: '消息含问号 / 吗 / 么 时唤醒' },
  keywords: { type: 'array', items: { type: 'string' }, description: '命中任意关键词时唤醒' },
  speakerIds: { type: 'array', items: { type: 'string' }, description: '指定 QQ 号发言时唤醒' },
  ownerAlways: { type: 'boolean', description: '主人发言时唤醒' },
  anyMessage: { type: 'boolean', description: '任意消息都唤醒' },
  probability: { type: 'number', minimum: 0, maximum: 1, description: '随机唤醒概率（0~1）' },
};

const wakeConfigProps = {
  mode: { type: 'string', enum: ['active', 'diving'], description: 'active=本会话消息都唤醒；diving=只按 triggers 命中唤醒' },
  triggers: { type: 'object', properties: triggerProps, additionalProperties: false },
  ...triggerProps,
};

export const QQ_TOOL_SPECS = Object.freeze([
  {
    name: 'qq_send_message',
    fullName: `${QQ_TOOL_PREFIX}qq_send_message`,
    enabledKey: 'sendMessage',
    description: '在当前 QQ 会话发一条文本（或 messages 数组多条）；普通文本输出不会自动发出去，必须调用本工具。',
    inputSchema: {
      type: 'object',
      properties: {
        token: tokenProp,
        text: { type: 'string', description: '单条消息正文（与 messages 二选一）' },
        messages: { type: 'array', items: { type: 'string' }, description: '多条消息（最多 cfg.reply.maxBurst 条）' },
        replyTo: { anyOf: [{ type: 'string' }, { type: 'number' }], description: '可选：引用回复的消息 id' },
        atUserId: { anyOf: [{ type: 'string' }, { type: 'number' }], description: '可选：@ 的 QQ 号' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'qq_send_burst',
    fullName: `${QQ_TOOL_PREFIX}qq_send_burst`,
    enabledKey: 'sendBurst',
    description: '在当前 QQ 会话分多条发送消息（每条之间按配置的 sendDelayMs 间隔，最多 cfg.reply.maxBurst 条）。',
    inputSchema: {
      type: 'object',
      properties: {
        token: tokenProp,
        messages: { type: 'array', items: { type: 'string' }, minItems: 1, description: '要发送的多条消息' },
      },
      required: ['messages'],
      additionalProperties: false,
    },
  },
  {
    name: 'qq_reply',
    fullName: `${QQ_TOOL_PREFIX}qq_reply`,
    enabledKey: 'reply',
    description: '引用某条消息回复（messageId 用消息前面的 #编号）。',
    inputSchema: {
      type: 'object',
      properties: {
        token: tokenProp,
        messageId: { anyOf: [{ type: 'string' }, { type: 'number' }], description: '要引用的消息 id' },
        text: { type: 'string', description: '回复正文' },
      },
      required: ['messageId', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'qq_send_poke',
    fullName: `${QQ_TOOL_PREFIX}qq_send_poke`,
    enabledKey: 'poke',
    description: '拍一拍：私聊默认拍对方；群聊必须给 targetUserId。',
    inputSchema: {
      type: 'object',
      properties: {
        token: tokenProp,
        targetUserId: { anyOf: [{ type: 'string' }, { type: 'number' }], description: '群聊里要拍的人（数字 QQ 号）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'qq_wait_for_messages',
    fullName: `${QQ_TOOL_PREFIX}qq_wait_for_messages`,
    enabledKey: 'wait',
    description: '等待当前会话的新入站消息或超时（默认 300000ms，最大 300000ms）；返回 newMessages 与 timedOut。',
    inputSchema: {
      type: 'object',
      properties: {
        token: tokenProp,
        timeoutMs: { type: 'integer', minimum: 0, maximum: 300000, description: '等待毫秒数，默认 300000，最大 300000' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'qq_mark_read',
    fullName: `${QQ_TOOL_PREFIX}qq_mark_read`,
    enabledKey: null,
    description: '确认当前唤醒批次已读；不会清除该批次之后新到的未读消息，也不会吞掉它们的待执行唤醒。',
    inputSchema: {
      type: 'object',
      properties: { token: tokenProp },
      additionalProperties: false,
    },
  },
  {
    name: 'qq_close_conversation',
    fullName: `${QQ_TOOL_PREFIX}qq_close_conversation`,
    enabledKey: 'close',
    description: '自然收尾：记录这次收在哪、下次怎么接；保留唤醒配置。当前唤醒批次仍未回应且最新消息是明确提问/求助时会被拒绝（question_pending）。',
    inputSchema: {
      type: 'object',
      properties: {
        token: tokenProp,
        summary: { type: 'string', description: '这次聊到哪（一句话）' },
        nextOpening: { type: 'string', description: '可选：下次可以怎么自然接' },
        reason: { type: 'string', description: '可选：收尾原因 natural/topic-done/explicit-end/busy/tired/other' },
      },
      required: ['summary'],
      additionalProperties: false,
    },
  },
  {
    name: 'qq_set_wake_config',
    fullName: `${QQ_TOOL_PREFIX}qq_set_wake_config`,
    enabledKey: 'setWakeConfig',
    description: '修改本会话的唤醒配置（mode=active/diving 与 triggers），合并后持久化。',
    inputSchema: {
      type: 'object',
      properties: {
        token: tokenProp,
        config: { type: 'object', properties: wakeConfigProps, additionalProperties: true },
        ...wakeConfigProps,
      },
      additionalProperties: true,
    },
  },
  {
    name: 'qq_get_recent_messages',
    fullName: `${QQ_TOOL_PREFIX}qq_get_recent_messages`,
    enabledKey: 'recent',
    description: '查看当前会话最近消息（每条带 messageId/role/name/text/time）。',
    inputSchema: {
      type: 'object',
      properties: {
        token: tokenProp,
        limit: { type: 'integer', minimum: 1, maximum: 100, description: '最多返回几条，默认 20' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'qq_get_context_snapshot',
    fullName: `${QQ_TOOL_PREFIX}qq_get_context_snapshot`,
    enabledKey: null,
    description: '查看当前会话摘要：kind/peer/unread 计数/最近 10 条 recent/wakeConfig/lastClose。',
    inputSchema: {
      type: 'object',
      properties: { token: tokenProp },
      additionalProperties: false,
    },
  },
  {
    name: 'qq_list_stickers',
    fullName: `${QQ_TOOL_PREFIX}qq_list_stickers`,
    enabledKey: 'listStickers',
    description: '查看可用的表情包目录：本地表情库和从 QQ 收藏同步来的表情在同一个目录里（编号 no/ref、情绪、内容描述、本地注释、关键词、使用次数）。可用 query 按情绪/内容/备注搜索。',
    inputSchema: {
      type: 'object',
      properties: {
        token: tokenProp,
        query: { type: 'string', description: '可选搜索词（情绪/内容/备注/关键词）' },
        count: { type: 'integer', minimum: 1, maximum: 100, description: '最多返回条数，默认 48' },
        refresh: { type: 'boolean', description: '可选：重新读取表情目录文件' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'qq_send_sticker',
    fullName: `${QQ_TOOL_PREFIX}qq_send_sticker`,
    enabledKey: 'sendSticker',
    description: '在当前 QQ 会话发送一张表情包。本地文件表情和 QQ 收藏同步来的表情都能发，stickerId 直接写编号最省事（"#03"/"3"），也可以是目录里的 id/md5；一条消息只能发一张表情，不能附带文字；想说话请另用 qq_send_message。可选引用回复或在群里 @。',
    inputSchema: {
      type: 'object',
      properties: {
        token: tokenProp,
        stickerId: { type: 'string', description: '表情编号（"#03"/"3"）或 id/md5' },
        replyToMessageId: { anyOf: [{ type: 'string' }, { type: 'number' }], description: '可选：要引用回复的消息 id' },
        atUserId: { anyOf: [{ type: 'string' }, { type: 'number' }], description: '可选：要 @ 的群成员 QQ 号' },
      },
      required: ['stickerId'],
      additionalProperties: false,
    },
  },
  {
    name: 'qq_list_voices',
    fullName: `${QQ_TOOL_PREFIX}qq_list_voices`,
    enabledKey: 'listVoices',
    description: '查看语音包、可用音色与当前默认音色（以「小汐语音管家」当前选择为准）。用户没有明确点名音色时，调用 qq_send_voice 请不要传 voice，让系统实时使用当前默认音色；不要沿用历史对话里的旧音色列表或旧默认值。',
    inputSchema: {
      type: 'object',
      properties: { token: tokenProp, probe: { type: 'boolean', description: '可选：预留参数（当前无额外探测）' } },
      additionalProperties: false,
    },
  },
  {
    name: 'qq_send_voice',
    fullName: `${QQ_TOOL_PREFIX}qq_send_voice`,
    enabledKey: 'sendVoice',
    description: '在当前 QQ 会话发一条合成语音：text 为要说的话（TTS 现场合成）。voice 可选：只有用户明确指定音色时才传（id 来自当前 qq_list_voices）；不传则实时使用「小汐语音管家」当前选中的默认音色。不要凭历史聊天或旧工具结果填写 whale-girl 等旧默认音色。speed、format 可选。AI 发语音默认关闭，需要语音模块与发送开关都打开。只有成功返回才代表语音已发出。',
    inputSchema: {
      type: 'object',
      properties: {
        token: tokenProp,
        text: { type: 'string', description: '要说的话（会在本地/云端 TTS 合成后作为语音条发出）' },
        voice: { type: 'string', description: '可选：音色 id；仅在用户明确指定音色时填写。不填 = 自动使用当前默认音色（推荐；不要沿用历史旧值）' },
        speed: { type: 'number', description: '可选：语速（1.0 为原速）' },
        format: { type: 'string', description: '可选：音频格式（默认 mp3）' },
        label: { type: 'string', description: '可选：写进会话记录的说明' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'qq_get_message_images',
    fullName: `${QQ_TOOL_PREFIX}qq_get_message_images`,
    enabledKey: 'getMessageImages',
    description: '查看当前 QQ 会话里某条消息的图片或表情包（直接以图像内容返回给模型看）。当消息带有 [图片] 或 [表情包] 附件时调用；messageId 用消息行前面的 #编号。支持一条消息里的多张图片/表情；动画 GIF 会自动用 ffmpeg 等间隔抽取多帧（默认最多 6 帧，可调）按顺序返回，静态 GIF 或抽帧失败仍按原始 GIF 返回。',
    inputSchema: {
      type: 'object',
      properties: {
        token: tokenProp,
        messageId: { anyOf: [{ type: 'string' }, { type: 'number' }], description: '要查看的图片/表情所在消息的 messageId（消息行前面的 #编号）' },
      },
      required: ['messageId'],
      additionalProperties: false,
    },
  },
  {
    name: 'qq_get_message_media',
    fullName: `${QQ_TOOL_PREFIX}qq_get_message_media`,
    enabledKey: 'getMessageMedia',
    description: '查看/转写当前 QQ 会话某条消息里的非图片媒体：语音（优先 QQ 原生转写，失败用本地 FunASR）、视频（等间隔抽帧给模型看，可选音轨转写）、文件（安全下载后给文本预览或元数据）、QQ 系统小表情（编号→中文文案），以及 QQ 卡片/合并转发（json：返回标题/摘要/来源/条数；能取到合并转发正文时一并展开）。图片和表情包请用 qq_get_message_images。只查当前会话最近消息，不接受 URL 或本机路径。',
    inputSchema: {
      type: 'object',
      properties: {
        token: tokenProp,
        messageId: { anyOf: [{ type: 'string' }, { type: 'number' }], description: '要查看的媒体所在消息的 messageId（消息行前面的 #编号）' },
        mediaIndex: { type: 'integer', minimum: 1, maximum: 20, description: '可选：只处理该消息里的第几个非图片媒体附件（1 起）；不传处理全部' },
        types: { type: 'array', items: { type: 'string', enum: ['face', 'record', 'video', 'file', 'json'] }, description: '可选：只处理这些类型；默认全部非图片媒体（json=卡片/合并转发）' },
        transcribe: { type: 'boolean', description: '可选：语音/视频是否尝试转写；不传按配置' },
        includeFrames: { type: 'boolean', description: '可选：视频是否抽帧；不传按配置' },
      },
      required: ['messageId'],
      additionalProperties: false,
    },
  },
  {
    name: 'qq_record_image_memory',
    fullName: `${QQ_TOOL_PREFIX}qq_record_image_memory`,
    enabledKey: 'recordImageMemory',
    description: '把你在 qq_get_message_images 里实际看到的图片/表情包内容写成一条视觉观察记忆（L0 media_observation + 可检索的 observe_image）。必须用工具返回的 imageId（由服务端签发并绑定当前会话），caption 只写画面直接可见的内容、1~3 句、不确定就注明。同图只写一次；不调用则不保存。',
    inputSchema: {
      type: 'object',
      properties: {
        token: tokenProp,
        imageId: { type: 'string', description: 'qq_get_message_images 返回的 imageId（img_ 开头），不能自己编' },
        caption: { type: 'string', description: '客观描述你看到的画面（人物/物体/动作/文字/氛围），1~3 句；不要写推测成事实' },
      },
      required: ['imageId', 'caption'],
      additionalProperties: false,
    },
  },
  {
    name: 'qq_sync_stickers',
    fullName: `${QQ_TOOL_PREFIX}qq_sync_stickers`,
    enabledKey: 'syncStickers',
    description: '把机器人 QQ 账号的收藏表情目录同步进 whale-core 本地表情库（合并：保留本地情绪/内容/关键词/使用次数和本地表情条目，只更新 QQ 的备注/URL；同步来的 QQ 收藏表情同样参与匹配、可发送；保守策略不自动删除本地已有条目，避免网关短页误删本地备注）。',
    inputSchema: {
      type: 'object',
      properties: {
        token: tokenProp,
        count: { type: 'integer', minimum: 1, maximum: 500, description: '向 QQ 拉取的收藏数量上限，默认 500' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'qq_get_sticker_image',
    fullName: `${QQ_TOOL_PREFIX}qq_get_sticker_image`,
    enabledKey: 'getStickerImage',
    description: '查看本地表情库某张表情的真实图片（直接以图像内容返回给模型看），支持本地文件和 QQ 收藏同步来的表情，用于给同步来的空备注/未注释表情补情绪/内容。stickerId 用编号 "#03"/"3" 或 id/md5/url；动画 GIF 表情会自动抽取多帧按顺序返回（默认最多 6 帧）。',
    inputSchema: {
      type: 'object',
      properties: {
        token: tokenProp,
        stickerId: { type: 'string', description: '表情编号（"#03"/"3"）或 id/md5/url' },
      },
      required: ['stickerId'],
      additionalProperties: false,
    },
  },
  {
    name: 'qq_collect_sticker',
    fullName: `${QQ_TOOL_PREFIX}qq_collect_sticker`,
    enabledKey: 'collectSticker',
    description: '把当前会话里对方发来的表情包/图片收藏进机器人 QQ 收藏表情（add_custom_face），同时可写 QQ 备注和本地注释（情绪/副情绪/内容/关键词/标签/本地备注/用法）；收藏成功后会自动同步进本地表情库并分配编号，之后与本地表情一样参与匹配、可发送。只能收藏对方（非自己）的消息，只查当前会话最近消息；同图已收藏会直接返回已有条目；有频率限制。',
    inputSchema: {
      type: 'object',
      properties: {
        token: tokenProp,
        messageId: { anyOf: [{ type: 'string' }, { type: 'number' }], description: '对方消息的 messageId（消息行前面的 #编号）' },
        mediaIndex: { type: 'integer', minimum: 1, maximum: 20, description: '可选：要收藏的附件序号（1 起，按整条消息 attachments 的序号，与 qq_get_message_images 的 mediaIndex 一致）；不传取第一张图片/表情包' },
        remark: { type: 'string', description: '可选：收藏后写入 QQ 官方备注（按配置限制字数，默认 20 字）' },
        emotion: { type: 'string', description: '可选：本地情绪标签（中文或英文 key，必须在表情词表内）' },
        emotionAlt: { type: 'array', items: { type: 'string' }, description: '可选：本地副情绪（最多 2 个）' },
        content: { type: 'string', description: '可选：本地内容描述（这张图表达什么）' },
        keywords: { type: 'array', items: { type: 'string' }, description: '可选：本地关键词（最多 8 个）' },
        tags: { type: 'array', items: { type: 'string' }, description: '可选：本地标签（最多 20 个）' },
        note: { type: 'string', description: '可选：本地注释（什么时候用、怎么用；写入 localNote）' },
        usage: { type: 'string', description: '可选：用法提示' },
      },
      required: ['messageId'],
      additionalProperties: false,
    },
  },
  {
    name: 'qq_sticker_note',
    fullName: `${QQ_TOOL_PREFIX}qq_sticker_note`,
    enabledKey: 'stickerNote',
    description: '给本地表情库里的某张表情写/改本地认知（情绪、内容描述、关键词、标签、用法、本地备注）。纯本地写盘，不调用 QQ 网关、不改 QQ 官方备注；至少要给一个要改的字段。',
    inputSchema: {
      type: 'object',
      properties: {
        token: tokenProp,
        stickerId: { type: 'string', description: '表情编号（"#03"/"3"）或 id/md5/url' },
        note: { type: 'string', description: '可选：本地备注（写入 localNote，不发送到 QQ）' },
        emotion: { type: 'string', description: '可选：主情绪（中文标签或英文 key）' },
        emotionAlt: { type: 'array', items: { type: 'string' }, description: '可选：副情绪（最多 2 个）' },
        content: { type: 'string', description: '可选：这张图表达的内容/含义' },
        keywords: { type: 'array', items: { type: 'string' }, description: '可选：关键词（最多 8 个）' },
        tags: { type: 'array', items: { type: 'string' }, description: '可选：标签（最多 20 个）' },
        usage: { type: 'string', description: '可选：适用场景/用法' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'qq_delete_sticker',
    fullName: `${QQ_TOOL_PREFIX}qq_delete_sticker`,
    enabledKey: 'deleteSticker',
    description: '【仅在主人明确要求删除某张表情包时使用，不要自行清理】删除表情包：默认 scope="both"，QQ 来源的表情先从机器人 QQ 收藏夹调 delete_custom_face 删除，成功后从 whale-core 本地表情库移除；scope="local" 只删本地目录、不动 QQ 收藏。仅主人私聊可用。stickerId 用编号 "#03"/"3" 或 id/md5/url；不确定是哪张先用 qq_list_stickers / qq_get_sticker_image 确认。',
    inputSchema: {
      type: 'object',
      properties: {
        token: tokenProp,
        stickerId: { type: 'string', description: '要删除的表情：编号（"#03"/"3"）或 id/md5/url' },
        scope: { type: 'string', enum: ['both', 'local'], description: '可选：both（默认）=QQ 收藏+本地一起删；local=只删本地目录，QQ 收藏保留' },
      },
      required: ['stickerId'],
      additionalProperties: false,
    },
  },
]);

// 给宿主 MCP 注册用的精简列表（name 用 mcp__whale__ 全名）。
export const QQ_TOOL_SCHEMAS = Object.freeze(
  QQ_TOOL_SPECS.map((s) => ({
    name: s.fullName,
    shortName: s.name,
    description: s.description,
    inputSchema: s.inputSchema,
  })),
);

/** 把 `mcp__whale__qq_send_message` / `whale__qq_...` / `qq_...` 统一成裸名 `qq_...`。 */
export function normalizeToolName(toolName) {
  let s = String(toolName ?? '').trim();
  if (s.startsWith(QQ_TOOL_PREFIX)) s = s.slice(QQ_TOOL_PREFIX.length);
  else if (s.startsWith('whale__')) s = s.slice('whale__'.length);
  return s;
}

export function isKnownToolName(toolName) {
  return QQ_TOOL_NAMES.includes(normalizeToolName(toolName));
}
