// 全局常量：应用标识、版本、接口前缀、数据目录约定。
export const APP_ID = 'whale-core';
export const APP_TITLE = '鲸小汐核心';
export const VERSION = '0.1.0';

// DSH 宿主插件注册给设置页/控制台的同源接口前缀。
export const API_PREFIX = '/dsh-whale-core/api';

export const DEFAULT_ROLE_ID = 'default';
export const DEFAULT_BRIDGE_HOST = '127.0.0.1';
export const DEFAULT_BRIDGE_PORT = 3190;
export const CONFIG_FILE_NAME = 'config.json';

// 日志级别（从低到高）。
export const LOG_LEVELS = Object.freeze(['debug', 'info', 'warn', 'error']);
