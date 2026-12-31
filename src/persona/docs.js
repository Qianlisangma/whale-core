// 人格卡 / 私聊规则 / 群聊规则：三份文档的读写、备份与自动备份。
// 人格卡（persona.full.md）始终注入；私聊规则 / 群聊规则由 context-builder 按场景自动选择注入。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const PERSONA_DOC_MAX_CHARS = 200000;
export const PERSONA_DOC_BACKUP_KEEP = 30;
const ASSET_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../assets/persona');

export const PERSONA_DOCS = Object.freeze({
  core: Object.freeze({
    kind: 'core',
    title: '人格卡',
    fileName: 'persona.full.md',
    allowEmpty: false,
    backupDir: 'persona-card',
    backupPrefix: 'persona.full',
    defaultFile: null,
    scope: '所有场景',
    description: '核心人格：你是谁、性格、说话方式与通用情绪；所有场景都会注入。',
  }),
  private: Object.freeze({
    kind: 'private',
    title: '私聊规则',
    fileName: 'rules.private.md',
    allowEmpty: true,
    backupDir: 'persona-rules/private',
    backupPrefix: 'rules.private',
    defaultFile: 'rules.private.md',
    scope: 'QQ 私聊与主动联系',
    description: '一对一私聊与主动联系时的相处和回应规则；仅在这两种场景自动注入。',
  }),
  group: Object.freeze({
    kind: 'group',
    title: '群聊规则',
    fileName: 'rules.group.md',
    allowEmpty: true,
    backupDir: 'persona-rules/group',
    backupPrefix: 'rules.group',
    defaultFile: 'rules.group.md',
    scope: 'QQ 群聊',
    description: '群聊里什么时候接话、怎么接、怎么潜水的规则；仅在 QQ 群聊自动注入。',
  }),
});
export const PERSONA_DOC_KINDS = Object.freeze(Object.keys(PERSONA_DOCS));

export class PersonaDocError extends Error {
  constructor(message, { code = 'persona_doc_error', status = 400 } = {}) {
    super(message);
    this.name = 'PersonaDocError';
    this.code = code;
    this.status = status;
  }
}

function sha256(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

/** 统一文本口径：去 BOM、换行统一为 \n。 */
function normalizeText(raw) {
  return String(raw ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

function pad(n, width = 2) {
  return String(n).padStart(width, '0');
}

/** 备份文件名里的本地时间戳：YYYYMMDD-HHmmss-SSS。 */
export function backupStamp(ms = Date.now()) {
  const d = new Date(Number(ms));
  const t = Number.isFinite(d.getTime()) ? d : new Date();
  return `${t.getFullYear()}${pad(t.getMonth() + 1)}${pad(t.getDate())}-${pad(t.getHours())}${pad(t.getMinutes())}${pad(t.getSeconds())}-${pad(t.getMilliseconds(), 3)}`;
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function descOf(kind) {
  const desc = PERSONA_DOCS[kind];
  if (!desc) {
    throw new PersonaDocError(`未知的文档类型：${kind}`, { code: 'invalid_persona_doc_kind', status: 400 });
  }
  return desc;
}

function readTargetFile(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return { exists: false, content: '', mtimeMs: null, size: 0 };
    const raw = fs.readFileSync(file, 'utf8');
    return { exists: true, content: normalizeText(raw), mtimeMs: st.mtimeMs, size: st.size };
  } catch (e) {
    if (e && e.code === 'ENOENT') return { exists: false, content: '', mtimeMs: null, size: 0 };
    throw new PersonaDocError(`读取文档失败：${e?.message || e}`, { code: 'persona_doc_io_error', status: 500 });
  }
}

function readDefaultAsset(desc, assetDir = ASSET_DIR) {
  if (!desc.defaultFile) return null;
  try {
    return normalizeText(fs.readFileSync(path.join(assetDir, desc.defaultFile), 'utf8'));
  } catch {
    return null;
  }
}

export const PERSONA_VARIABLES = Object.freeze({
  'owner.name': '主人称呼',
  'bot.name': '角色称呼',
});

const PERSONA_TOKEN_RE = /\{\{\s*(owner\.name|bot\.name)\s*\}\}/g;

function tokenValues(variables) {
  if (variables && typeof variables === 'object') {
    if (variables.values && typeof variables.values === 'object') return variables.values;
    return variables;
  }
  return {};
}

/** 把文档里的 {{owner.name}} / {{bot.name}} 替换成当前值；未知变量保持原样。 */
export function renderPersonaTemplate(text, variables = {}) {
  const vals = tokenValues(variables);
  return normalizeText(text).replace(PERSONA_TOKEN_RE, (match, key) => {
    const v = vals[key];
    return typeof v === 'string' && v !== '' ? v : match;
  });
}

function readOwnerQqNickname(config, paths) {
  try {
    const ownerUin = String(config?.qq?.ownerUin || config?.qzone?.ownerUin || '').trim();
    if (!ownerUin || !paths?.root) return '';
    const file = path.join(paths.root, 'state', 'qq', 'state.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const conv = data?.conversations?.[`qq:private:${ownerUin}`];
    return String(conv?.name || '').trim();
  } catch {
    return '';
  }
}

/**
 * 解析文档变量。
 * 优先级：设置值 > 主人 QQ 私聊昵称 / qq.botName > 默认值（主人 / 鲸小汐）。
 */
export function resolvePersonaVariables({ config = {}, paths = {} } = {}) {
  const pcfg = config?.persona && typeof config.persona === 'object' ? config.persona : {};
  const explicitOwner = String(pcfg.ownerName ?? '').trim();
  const explicitBot = String(pcfg.botName ?? '').trim();

  let ownerName = explicitOwner;
  let ownerSource = ownerName ? 'setting' : '';
  if (!ownerName) {
    const qqName = readOwnerQqNickname(config, paths);
    if (qqName) { ownerName = qqName; ownerSource = 'qq'; }
  }
  if (!ownerName) { ownerName = '主人'; ownerSource = 'fallback'; }

  let botName = explicitBot;
  let botSource = botName ? 'setting' : '';
  if (!botName) {
    const qqBotName = String(config?.qq?.botName ?? '').trim();
    if (qqBotName) { botName = qqBotName; botSource = 'qq'; }
  }
  if (!botName) { botName = '鲸小汐'; botSource = 'fallback'; }

  return {
    ownerName,
    botName,
    values: Object.freeze({ 'owner.name': ownerName, 'bot.name': botName }),
    sources: Object.freeze({ 'owner.name': ownerSource, 'bot.name': botSource }),
  };
}

/** 读取运行时实际要注入的正文（人格卡或本地规则；规则文件缺失时回退内置默认模板）。 */
export function readPersonaDocContent(paths, kind, variables = null, assetDir = ASSET_DIR) {
  const desc = descOf(kind);
  if (!paths?.roleDir) return '';
  try {
    const target = readTargetFile(path.join(paths.roleDir, desc.fileName));
    const raw = target.exists ? target.content : (readDefaultAsset(desc, assetDir) ?? '');
    return variables == null ? raw : renderPersonaTemplate(raw, variables);
  } catch {
    return '';
  }
}

/**
 * 创建三文档存储（core / private / group），绑定到某个角色目录。
 * @param {object} opts
 * @param {{ roleDir: string, backupsDir?: string }} opts.paths 运行时解析出的路径表
 * @param {{ warn?: Function, error?: Function, info?: Function }|null} [opts.logger]
 * @param {(() => number)|number} [opts.now]
 * @param {number} [opts.maxChars]
 * @param {number} [opts.backupKeep]
 */
export function createPersonaDocStore({
  paths, logger = null, now = Date.now, maxChars = PERSONA_DOC_MAX_CHARS, backupKeep = PERSONA_DOC_BACKUP_KEEP,
  assetDir = ASSET_DIR,
} = {}) {
  if (!paths?.roleDir) {
    throw new PersonaDocError('缺少角色目录，无法管理人格文档', { code: 'persona_doc_unavailable', status: 500 });
  }
  const roleDir = path.resolve(paths.roleDir);
  const backupRoot = paths.backupsDir
    ? path.resolve(paths.backupsDir)
    : path.join(path.dirname(path.dirname(roleDir)), 'backups');
  const maxCharsLimit = Math.max(1, Number(maxChars) || PERSONA_DOC_MAX_CHARS);
  const keepLimit = Number.isFinite(Number(backupKeep)) ? Math.trunc(Number(backupKeep)) : PERSONA_DOC_BACKUP_KEEP;

  const clockMs = () => {
    const v = Number(typeof now === 'function' ? now() : now);
    return Number.isFinite(v) ? v : Date.now();
  };

  function docPaths(kind) {
    const desc = descOf(kind);
    const file = path.join(roleDir, desc.fileName);
    const backupDir = path.join(backupRoot, desc.backupDir);
    const backupRe = new RegExp(`^${escapeRegExp(desc.backupPrefix)}\\.(\\d{8}-\\d{6}-\\d{3})(?:-(\\d+))?\\.md$`);
    return { desc, file, backupDir, backupRe };
  }

  function backupSortKey(name, backupRe) {
    const m = backupRe.exec(name);
    return { stamp: m ? m[1] : '', seq: m && m[2] ? Number(m[2]) : 0 };
  }

  function listBackups(kind) {
    const { backupDir, backupRe } = docPaths(kind);
    let names = [];
    try { names = fs.readdirSync(backupDir); } catch { return []; }
    const items = [];
    for (const name of names) {
      if (!backupRe.test(name)) continue;
      const file = path.join(backupDir, name);
      let st = null;
      try { st = fs.statSync(file); } catch {}
      if (!st || !st.isFile()) continue;
      items.push({ name, bytes: st.size, updatedAt: st.mtimeMs });
    }
    items.sort((a, b) => {
      const ka = backupSortKey(a.name, backupRe); const kb = backupSortKey(b.name, backupRe);
      if (ka.stamp !== kb.stamp) return ka.stamp < kb.stamp ? 1 : -1;
      if (ka.seq !== kb.seq) return kb.seq - ka.seq;
      return a.name < b.name ? 1 : a.name > b.name ? -1 : 0;
    });
    return items;
  }

  function pruneBackups(kind) {
    if (!(keepLimit > 0)) return 0;
    const { backupDir } = docPaths(kind);
    let pruned = 0;
    for (const item of listBackups(kind).slice(keepLimit)) {
      try { fs.unlinkSync(path.join(backupDir, item.name)); pruned += 1; }
      catch (e) { logger?.warn?.(`[persona-docs] 清理旧备份失败 ${item.name}：${e?.message || e}`); }
    }
    return pruned;
  }

  function snapshot(kind) {
    const { desc, file } = docPaths(kind);
    let target;
    try { target = readTargetFile(file); }
    catch (e) {
      if (e instanceof PersonaDocError) throw e;
      throw new PersonaDocError(`读取${desc.title}失败：${e?.message || e}`, { code: 'persona_doc_io_error', status: 500 });
    }
    const defaultAsset = target.exists ? null : readDefaultAsset(desc, assetDir);
    const content = target.exists ? target.content : (defaultAsset ?? '');
    const isDefault = !target.exists && defaultAsset !== null;
    return {
      ok: true,
      kind: desc.kind,
      title: desc.title,
      file,
      fileName: desc.fileName,
      exists: target.exists,
      isDefault,
      source: target.exists ? desc.fileName : (isDefault ? 'default' : null),
      content,
      chars: content.length,
      bytes: Buffer.byteLength(content, 'utf8'),
      updatedAt: target.exists ? target.mtimeMs : null,
      // hash 始终按目标文件当前字节对应的文本计算；文件不存在时等于空串哈希，供保存时做乐观并发校验。
      hash: sha256(target.exists ? target.content : ''),
      maxChars: maxCharsLimit,
      backupKeep: keepLimit,
      allowEmpty: desc.allowEmpty,
      scope: desc.scope,
      description: desc.description,
      backups: listBackups(kind),
    };
  }

  function readAll() {
    const docs = {};
    for (const kind of PERSONA_DOC_KINDS) docs[kind] = snapshot(kind);
    return { ok: true, order: [...PERSONA_DOC_KINDS], docs };
  }

  /**
   * 保存一份文档。
   * @param {'core'|'private'|'group'} kind
   * @param {{ content: string, baseHash?: string|null }} input
   */
  function save(kind, { content, baseHash } = {}) {
    const { desc, file, backupDir, backupRe } = docPaths(kind);
    if (typeof content !== 'string') {
      throw new PersonaDocError(`${desc.title}内容必须是文本`, { code: 'invalid_persona_doc', status: 400 });
    }
    let text = normalizeText(content);
    if (!desc.allowEmpty && !text.trim()) {
      throw new PersonaDocError(`${desc.title}不能为空；如需回退请从历史版本载入`, { code: 'invalid_persona_doc', status: 400 });
    }
    if (text.includes('\u0000')) {
      throw new PersonaDocError(`${desc.title}不能包含空字符`, { code: 'invalid_persona_doc', status: 400 });
    }
    if (desc.allowEmpty && !text.trim()) text = '';
    if (text.length > maxCharsLimit) {
      throw new PersonaDocError(`${desc.title}过长：${text.length} 字，最多 ${maxCharsLimit} 字`, { code: 'persona_doc_too_long', status: 400 });
    }

    let target;
    try { target = readTargetFile(file); }
    catch (e) {
      if (e instanceof PersonaDocError) throw e;
      throw new PersonaDocError(`读取${desc.title}失败：${e?.message || e}`, { code: 'persona_doc_io_error', status: 500 });
    }
    const currentHash = sha256(target.exists ? target.content : '');

    // 乐观并发：内容相同直接视为成功；内容不同但基线已过期 → 409，不覆盖外部修改。
    if (baseHash !== undefined && baseHash !== null && baseHash !== currentHash && text !== target.content) {
      throw new PersonaDocError(`${desc.title}已被其他程序修改；请先重新读取并在副本上合并后再保存`, { code: 'persona_doc_conflict', status: 409 });
    }
    if (target.exists && text === target.content) {
      return { ...snapshot(kind), saved: false, backup: null, message: `${desc.title}内容没有变化` };
    }

    let backup = null;
    if (target.exists) {
      try {
        fs.mkdirSync(backupDir, { recursive: true });
        const stamp = backupStamp(clockMs());
        let name = `${desc.backupPrefix}.${stamp}.md`;
        let seq = 0;
        while (fs.existsSync(path.join(backupDir, name))) {
          seq += 1;
          name = `${desc.backupPrefix}.${stamp}-${seq}.md`;
        }
        const dest = path.join(backupDir, name);
        fs.copyFileSync(file, dest);
        try {
          const t = Number(target.mtimeMs) || clockMs();
          fs.utimesSync(dest, new Date(t), new Date(t));
        } catch { /* 仅影响历史版本显示时间，不影响备份可用性 */ }
        const st = fs.statSync(dest);
        backup = { name, bytes: Number(st.size) || target.size || 0, updatedAt: st.mtimeMs || Date.now() };
        if (!backupRe.test(name)) throw new Error('backup name mismatch');
      } catch (e) {
        logger?.error?.(`[persona-docs] 备份旧${desc.title}失败：${e?.message || e}`);
        throw new PersonaDocError(`旧${desc.title}备份失败，已取消保存（原文件未改动）`, { code: 'persona_doc_backup_failed', status: 500 });
      }
    }

    try {
      fs.mkdirSync(roleDir, { recursive: true });
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, text, 'utf8');
      try { fs.renameSync(tmp, file); }
      catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
    } catch (e) {
      logger?.error?.(`[persona-docs] 写入${desc.title}失败：${e?.message || e}`);
      throw new PersonaDocError(`写入${desc.title}失败：${e?.message || e}`, { code: 'persona_doc_io_error', status: 500 });
    }

    pruneBackups(kind);
    logger?.info?.(`[persona-docs] 已保存${desc.title}（${text.length} 字）${backup ? `，旧版备份为 ${backup.name}` : ''}`);
    return {
      ...snapshot(kind),
      saved: true,
      backup,
      message: backup ? `${desc.title}已保存（旧版已自动备份）` : `${desc.title}已保存`,
    };
  }

  /** 读取某一份自动备份的正文（只读，不直接覆盖当前文件）。 */
  function readBackup(kind, name) {
    const { desc, backupDir, backupRe } = docPaths(kind);
    const clean = String(name ?? '').trim();
    if (!backupRe.test(clean)) {
      throw new PersonaDocError('备份文件名不合法', { code: 'invalid_backup_name', status: 400 });
    }
    const file = path.join(backupDir, clean);
    let st = null;
    try { st = fs.statSync(file); } catch {}
    if (!st || !st.isFile()) throw new PersonaDocError('找不到这份历史备份', { code: 'backup_not_found', status: 404 });
    try {
      const content = normalizeText(fs.readFileSync(file, 'utf8'));
      return { ok: true, kind: desc.kind, name: clean, content, chars: content.length, bytes: Buffer.byteLength(content, 'utf8'), updatedAt: st.mtimeMs };
    } catch (e) {
      throw new PersonaDocError(`读取备份失败：${e?.message || e}`, { code: 'persona_doc_io_error', status: 500 });
    }
  }

  function describe(kind) {
    const { desc, file, backupDir } = docPaths(kind);
    return { ...desc, file, backupDir };
  }

  return { maxChars: maxCharsLimit, backupKeep: keepLimit, kinds: [...PERSONA_DOC_KINDS], describe, readAll, read: snapshot, save, readBackup, listBackups };
}
