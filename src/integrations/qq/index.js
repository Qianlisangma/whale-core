// 鲸小汐核心 · QQ 聊天集成公共导出（纯核心库，零自写第三方依赖；真实连接适配器使用已安装的 @snowluma/sdk）。
// 但为全新独立实现：新增独立的 QQ 计费/限额模块（billing.js），不含防刷屏 / 鱼群保护 / 桌宠 / 审批回传逻辑。
// 本目录内代码按 MIT License 提供。
export * from './defaults.js';
export * from './billing.js';
export * from './tools.js';
export * from './prompt.js';
export * from './cards.js';
export * from './gateway-sdk.js';
export * from './service.js';
