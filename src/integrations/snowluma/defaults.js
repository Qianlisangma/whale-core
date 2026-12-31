// 鲸小汐核心 · SnowLuma 自启动默认配置。
// 默认关闭，避免在未安装 SnowLuma 的机器上额外拉起外部进程；本机可在核心设置里打开。
export const SNOWLUMA_DEFAULTS = Object.freeze({
  // 启动 DSH（准确说是宿主里的 whale-core 运行时）时，若 SnowLuma 未运行则自动启动。
  autostart: false,
  // SnowLuma 安装目录（含 index.mjs 与随包 node.exe）；留空自动查找 ~/SnowLuma2、~/SnowLuma。
  dir: '',
});
