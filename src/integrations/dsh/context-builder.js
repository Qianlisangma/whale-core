// 场景会话的提示词上下文：核心人格 + 当前场景规则（私聊/群聊）+ 成长层 + 关系层 + 记忆等。
// 所有记忆都按当前场景可见性过滤；无权限的永久库/他人私聊不会进到这里。
import { formatDateTime } from '../../util.js';
import { readPersonaDocContent } from '../../persona/docs.js';

/** 当前 sceneKey 对应的场景规则文档；只识别 QQ 私聊/群聊，其余场景只注入人格卡。 */
export function sceneRuleKind(sceneKey) {
  const key = String(sceneKey || '');
  if (key.startsWith('qq:private:')) return 'private';
  if (key.startsWith('qq:group:')) return 'group';
  return null;
}

/**
 * 组装一段给场景 agent 看的前置上下文。
 * @param {object} deps { memory, persona, paths, timeZone }
 * @returns {(opts: object) => Promise<string>}
 */
export function createPromptContextBuilder({
  memory = null, persona = null, paths = null, timeZone = 'Asia/Shanghai', variables = null, self = null,
} = {}) {
  async function buildContext({
    sceneKey = '', query = '', recentContext = [], currentPerson = null, owner = false,
    includeCore = true, includeGrowth = true, includeRelationship = true, includeMemory = true,
    includeWorking = true, includeSelfRecap = true, includeReminders = true,
    coreMaxChars = 30000, ruleMaxChars = 30000, growthMaxChars = 2000, extraBlocks = [],
  } = {}) {
    const blocks = [];
    let vars = null;
    if (includeCore) {
      try { vars = typeof variables === 'function' ? variables() : variables; } catch {}
    }
    if (includeCore) {
      const core = readPersonaDocContent(paths, 'core', vars).trim();
      if (core) blocks.push(`【你的人格卡（核心人格）】\n${core.slice(0, coreMaxChars)}`);
      const ruleKind = sceneRuleKind(sceneKey);
      if (ruleKind) {
        const rule = readPersonaDocContent(paths, ruleKind, vars).trim();
        if (rule) {
          const label = ruleKind === 'private' ? 'QQ 私聊规则' : 'QQ 群聊规则';
          blocks.push(`【${label}】\n${rule.slice(0, ruleMaxChars)}`);
        }
      }
      if (self?.composeBlock) {
        try {
          const b = await self.composeBlock({ sceneKey, owner: owner === true });
          if (b && String(b).trim()) blocks.push(String(b).trim());
        } catch { /* 自我块失败不影响其余上下文 */ }
      }
    }
    if (includeGrowth && persona?.composeGrowth) {
      try {
        const g = await persona.composeGrowth();
        if (g && String(g).trim()) blocks.push(`【你最近的样子（成长层）】\n${String(g).trim().slice(0, growthMaxChars)}`);
      } catch {}
    }
    if (includeRelationship && persona?.composeRelationship && currentPerson) {
      try {
        const relTarget = (currentPerson.platform && (currentPerson.personId || currentPerson.person_id))
          ? currentPerson
          : { platform: currentPerson.platform || 'qq', personId: String(currentPerson.personId || currentPerson.person_id || currentPerson.id || '') };
        const r = relTarget.personId ? await persona.composeRelationship(relTarget) : '';
        if (r && String(r).trim()) blocks.push(`【你和当前对象的关系】\n${String(r).trim()}`);
      } catch {}
    }
    if (includeMemory && memory?.compose) {
      try {
        const c = await memory.compose({ scene: sceneKey, query, recentContext, currentPerson, owner: owner === true });
        if (c?.text) blocks.push(c.text);
      } catch {}
    }
    if (includeWorking && memory?.working?.composeBlock) {
      try {
        const w = await memory.working.composeBlock({ sceneKey, mode: 'normal', now: memory.now?.() });
        if (w?.text) blocks.push(w.text);
      } catch {}
    }
    if (includeSelfRecap && memory?.selfActions?.recapBlock) {
      try {
        const r = await memory.selfActions.recapBlock({ sceneKey, now: memory.now?.() });
        if (r?.text) blocks.push(r.text);
      } catch {}
    }
    if (includeReminders && memory?.reminders?.composeBlock) {
      try {
        const r = await memory.reminders.composeBlock({ sceneKey, now: memory.now?.() });
        if (r?.text) blocks.push(r.text);
      } catch {}
    }
    if (includeReminders && memory?.reminders) {
      try {
        const r = await memory.reminders.promiseHintBlock?.({ sceneKey, currentPerson, now: memory.now?.() });
        if (r?.text) blocks.push(r.text);
      } catch {}
      try {
        const r = await memory.reminders.reunionBrief?.({ sceneKey, currentPerson, now: memory.now?.() });
        if (r?.text) blocks.push(r.text);
      } catch {}
    }
    if (includeReminders && memory?.gaps?.inlineHintBlock) {
      try {
        const g = await memory.gaps.inlineHintBlock({ sceneKey, currentPerson, now: memory.now?.() });
        if (g?.text) blocks.push(g.text);
      } catch {}
    }
    for (const extra of extraBlocks) {
      if (extra && String(extra).trim()) blocks.push(String(extra));
    }
    return blocks.join('\n\n');
  }
  return { buildContext };
}

export function nowLine(ms = Date.now(), timeZone = 'Asia/Shanghai') {
  return `【现在】${formatDateTime(ms, timeZone)}（${timeZone}）`;
}
