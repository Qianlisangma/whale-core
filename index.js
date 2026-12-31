// 鲸小汐核心（whale-core）DSH 宿主插件入口。
// 真正的实现在 host/plugin.mjs、src/ 中；这里保持薄入口，方便 DSH bundle 解析。
export { apply, inject, name } from './host/plugin.mjs';
