// 设置管理：读取 schema/当前值、校验并保存 patch、按范围恢复默认、应用预设。
// 保存后原地更新 runtime.config（服务持有同一 config 引用），下一次检索/整理立即按新参数计算。
import { DEFAULTS, normalizeConfig, saveConfig, ConfigError } from '../config.js';
import { buildSettingsSchema, flattenFieldMap, flattenLeaves, PRESETS, getByPath, setByPath } from './schema.js';
import { deepClone, deepMerge, isPlainObject, toJson } from '../util.js';
import { normalizeLimitValue } from '../integrations/qq/billing.js';

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function replaceInPlace(target, source) {
  for (const key of Object.keys(target)) if (!(key in source)) delete target[key];
  for (const [k, v] of Object.entries(source)) target[k] = v;
  return target;
}

function typeError(field, value, why) {
  const msg = `设置项 ${field.key}（${field.label}）${why || '取值不合法'}：${JSON.stringify(value)}`;
  const err = new Error(msg);
  err.code = 'invalid_setting';
  err.status = 400;
  return err;
}

function validateField(field, value) {
  // QQ 计费限额不允许静默把非法输入归一化成“不限制”，否则一个拼写错误会悄悄关掉限额。
  if (field.key === 'qq.billing.limits.total') {
    if (typeof value !== 'string' && typeof value !== 'number') throw typeError(field, value, '限额必须是非负数字；留空表示不限制');
    const raw = String(value).trim().replace(/,/g, '');
    if (raw !== '' && normalizeLimitValue(raw) === '') throw typeError(field, value, '限额必须是非负数字；留空表示不限制');
    return;
  }
  if (field.key === 'qq.billing.limits.accounts' || field.key === 'qq.billing.limits.groups') {
    if (!isPlainObject(value)) throw typeError(field, value, '需要对象');
    const label = field.key.endsWith('accounts') ? 'QQ 号' : '群号';
    for (const [rawKey, rawValue] of Object.entries(value)) {
      if (!/^\d+$/.test(String(rawKey).trim())) throw typeError(field, rawKey, `${label}只能包含数字`);
      if (rawValue === null || rawValue === undefined) continue;
      if (typeof rawValue !== 'string' && typeof rawValue !== 'number') throw typeError(field, rawValue, '限额必须是非负数字；留空表示不限制');
      const raw = String(rawValue).trim().replace(/,/g, '');
      if (raw !== '' && normalizeLimitValue(raw) === '') throw typeError(field, rawValue, '限额必须是非负数字；留空表示不限制');
    }
    return;
  }
  switch (field.type) {
    case 'boolean':
      if (typeof value !== 'boolean') throw typeError(field, value, '需要 true/false');
      break;
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) throw typeError(field, value, '需要数字');
      if (field.min !== undefined && value < field.min) throw typeError(field, value, `不能小于 ${field.min}`);
      if (field.max !== undefined && value > field.max) throw typeError(field, value, `不能大于 ${field.max}`);
      if (field.integer === true && !Number.isInteger(value)) throw typeError(field, value, '需要整数');
      break;
    }
    case 'time':
      if (typeof value !== 'string' || !TIME_RE.test(value)) throw typeError(field, value, '需要 HH:MM 格式');
      break;
    case 'select':
      if (!(field.options || []).includes(value)) throw typeError(field, value, `只能是 ${(field.options || []).join(' / ')}`);
      break;
    case 'json':
      if (Array.isArray(field.default)) { if (!Array.isArray(value)) throw typeError(field, value, '需要数组'); }
      else if (isPlainObject(field.default)) { if (!isPlainObject(value)) throw typeError(field, value, '需要对象'); }
      break;
    case 'string':
    default:
      if (typeof value !== 'string') throw typeError(field, value, '需要字符串');
      break;
  }
}

export function createSettingsManager(runtime) {
  const schema = buildSettingsSchema(DEFAULTS);
  const fieldMap = flattenFieldMap(schema);
  const defaultValues = DEFAULTS;

  function getValues() { return runtime.config; }

  function payload() {
    return {
      ok: true,
      schema,
      values: runtime.config,
      defaults: defaultValues,
      presets: PRESETS,
      meta: { app: runtime.appId, version: runtime.version, configPath: runtime.configPath, configExists: runtime.configExists },
    };
  }

  function validatePatch(patch) {
    if (!isPlainObject(patch)) {
      const err = new Error('settings patch 必须是一个对象');
      err.code = 'invalid_setting'; err.status = 400; throw err;
    }
    const errors = [];
    let count = 0;
    // JSON 字段（账号/群映射、数组、对象）按“整体值”校验与替换，不能继续下钻成未知子键；
    // 例如 qq.billing.limits.accounts.30003 是 JSON 里的动态键，不应被判成未知设置项。
    const walk = (value, path) => {
      const key = path.join('.');
      const entry = key ? fieldMap.get(key) : null;
      if (entry && entry.field.type === 'json') {
        count += 1;
        try { validateField(entry.field, value); } catch (e) { errors.push(e.message); }
        return;
      }
      if (isPlainObject(value)) {
        if (path.length && Object.keys(value).length === 0) {
          count += 1;
          errors.push(`未知设置项：${key}`);
          return;
        }
        for (const [k, v] of Object.entries(value)) walk(v, [...path, k]);
        return;
      }
      count += 1;
      if (!entry) { errors.push(`未知设置项：${key}`); return; }
      try { validateField(entry.field, value); } catch (e) { errors.push(e.message); }
    };
    walk(patch, []);
    if (errors.length) {
      const err = new Error(errors.slice(0, 8).join('；'));
      err.code = 'invalid_setting'; err.status = 400; err.details = errors; throw err;
    }
    return count;
  }

  function collectJsonOverrides(value, path, out = []) {
    if (!isPlainObject(value)) return out;
    for (const [k, v] of Object.entries(value)) {
      const next = [...path, k];
      const entry = fieldMap.get(next.join('.'));
      if (entry && entry.field.type === 'json') out.push({ field: entry.field, value: v });
      else if (isPlainObject(v)) collectJsonOverrides(v, next, out);
    }
    return out;
  }

  function commitCandidate(candidate, { save = true } = {}) {
    let normalized;
    try {
      normalized = normalizeConfig(candidate);
    } catch (e) {
      if (e instanceof ConfigError) { e.status = 400; e.code = 'invalid_setting'; }
      throw e;
    }
    if (save) saveConfig(runtime.configPath, normalized);
    replaceInPlace(runtime.config, normalized);
    try { runtime.onConfigApplied?.(runtime.config); } catch {}
    try { runtime.memory?.audit?.('settings_save', { actor: 'owner', detail: { changed: true } }); } catch {}
    return runtime.config;
  }

  /** 局部 patch（嵌套对象）；返回更新后的完整配置。 */
  function applyPatch(patch, opts = {}) {
    validatePatch(patch);
    const merged = deepMerge(runtime.config, patch);
    // JSON 字段按整体替换（而不是把对象深合并），这样在文本框里删掉某个账号/群键才会真正消失。
    for (const { field, value } of collectJsonOverrides(patch, [])) {
      setByPath(merged, field.path, JSON.parse(JSON.stringify(value)));
    }
    return commitCandidate(merged, opts);
  }

  /** 按路径恢复默认：scope='all' 或 'memory' / 'memory.scoring' / 完整字段 key。 */
  function resetScope(scope = 'all', { save = true } = {}) {
    // 特例：桥接 host/port 等基础字段不在 DEFAULTS 的 path 下也能处理
    if (scope === 'all' || !scope) {
      return commitCandidate(deepClone(DEFAULTS), { save });
    }
    const path = String(scope).split('.');
    if (getByPath(DEFAULTS, path) === undefined) {
      const err = new Error(`未知的设置范围：${scope}`);
      err.code = 'unknown_scope'; err.status = 400; throw err;
    }
    const candidate = deepClone(runtime.config);
    setByPath(candidate, path, deepClone(getByPath(DEFAULTS, path)));
    return commitCandidate(candidate, { save });
  }

  function applyPreset(id, { save = true } = {}) {
    const preset = PRESETS.find((p) => p.id === id);
    if (!preset) {
      const err = new Error(`未知预设：${id}`);
      err.code = 'unknown_preset'; err.status = 400; throw err;
    }
    if (id === 'default') return resetScope('memory', { save });
    const patchedMemory = deepMerge(deepClone(DEFAULTS.memory), preset.patch.memory || {});
    return applyPatch({ memory: patchedMemory }, { save });
  }

  function fieldEntries() { return [...fieldMap.values()]; }

  return { schema, payload, applyPatch, resetScope, applyPreset, validatePatch, getValues, fieldMap, fieldEntries };
}
