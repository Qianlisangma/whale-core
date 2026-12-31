// 出处：演示流程移植自 dsh-qzone-agent 的 bin/qzone-agent.mjs（MIT License；原版权归 dsh-qzone-agent contributors 所有）。
// 适配：使用 whale-core 的 createSpaceEngine + 内存状态/假端口，全程离线，不写真实文件、不联网、不发真实评论。
// 运行：在 whale-core 目录执行 `node src/integrations/qzone/demo.mjs`。
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { normalizeConfig } from './config.js';
import { emptyState } from './state.js';
import { createSpaceEngine } from './engine.js';

export async function runQzoneDemo({ log = (...args) => console.log(...args) } = {}) {
  const TZ = 'Asia/Shanghai';
  const T0 = Date.parse('2026-12-28T00:00:00+08:00');
  const sec = (ms) => Math.floor(ms / 1000);
  let nowMs = T0;
  const BOT = '100';
  const OWNER = '200';

  const cfg = normalizeConfig({
    enabled: true, dryRun: false, botUin: BOT, ownerUin: OWNER, timeZone: TZ,
    feeds: {
      authors: { mode: 'allowlist', allow: [OWNER], deny: [] }, order: { nth: [1] },
      maxPostAgeSec: 300, maxPerDay: 1, minIntervalMs: 0,
    },
    replies: {
      authors: { mode: 'all', allow: [], deny: [] }, replyOnStart: false, replyToReplies: true,
      watchRepliesToMyComments: true, foreignWatchHours: 48, maxCommentAgeSec: 600, maxPerDay: 5, minIntervalMs: 0,
    },
    reply: { maxChars: 60 },
    memory: { enabled: true, recordSkipped: true },
  }, path.join(os.tmpdir(), 'whale-core-qzone-demo'));

  // 假 SnowLuma（纯内存世界）
  const world = {
    feeds: [], msglist: [], details: {}, nextCommentId: 100,
    async call(action, params) {
      if (action === 'get_qzone_feeds') return { feeds: world.feeds };
      if (action === 'get_qzone_msg_list') return { msglist: world.msglist };
      if (action === 'get_qzone_msg_detail') return world.details[params.tid] || { tid: params.tid, content: '', comments: [] };
      if (action === 'comment_qzone') {
        world.nextCommentId += 1;
        world.lastSent = { ...params, comment_id: String(world.nextCommentId) };
        return { comment_id: String(world.nextCommentId) };
      }
      throw new Error(`unexpected action ${action}`);
    },
  };
  const feed = (tid, timeSec, content) => ({
    appid: 311, tid, uin: OWNER, nickname: '主人', time: timeSec, content,
  });
  const memory = {
    events: [], actions: [],
    appendEvent(ev) { this.events.push(ev); return `ev_${this.events.length}`; },
    recordSelfAction(act) { this.actions.push(act); return `act_${this.actions.length}`; },
  };
  const wake = {
    async wake(payload) {
      log(`   ↳ [WakePort] 叫醒「空间会话 ${payload.sessionKey}」：${payload.items.length} 条（${payload.eventIds.join(', ')}）`);
      return { ok: true };
    },
  };
  const state = emptyState(T0);
  const engine = createSpaceEngine({
    cfg, state, snow: world, wake, memory, now: () => nowMs, persist: () => {}, timeZone: TZ,
  });
  const round = (title) => log(`\n── ${title} ──`);

  log('QQ空间智能体 · whale-core 离线演示（假 SnowLuma / 假 WakePort / 假记忆端口 / 内存状态，不联网）');

  // 第 1 轮：首次只建基线
  world.feeds = [feed('f0', sec(T0) - 60, '昨天的旧说说')];
  world.msglist = [{ tid: 'own-1', time: sec(T0) - 300, comment_num: 1, content: '我的说说' }];
  world.details['own-1'] = {
    tid: 'own-1', content: '我的说说', comments: [
      { comment_id: 'c0', uin: 300, name: '小明', time: sec(T0) - 30, content: '旧评论', replies: [] },
    ],
  };
  round('第 1 轮 · 首次启动');
  let r = await engine.pollOnce();
  log(`   打开事件 ${r.opened.length} 条。${r.notes.join('；')}`);

  // 第 2 轮：主人发新说说 → 唤醒 → 评论
  nowMs = T0 + 30000;
  world.feeds = [feed('f1', sec(nowMs) - 5, '今天天气真好'), feed('f0', sec(T0) - 60, '昨天的旧说说')];
  round('第 2 轮 · 主人发了新说说');
  r = await engine.pollOnce();
  log(`   检测到新事件：${r.opened.join(', ')}`);
  log(`   [入站 L0] ${memory.events[0]?.sceneKey} / ${memory.events[0]?.kind} / ${memory.events[0]?.actorName}：「${memory.events[0]?.text}」`);
  let res = await engine.tools.commentPost({ eventId: r.opened[0], text: '是呀，太阳晒得人懒洋洋的' });
  log(`   [agent] comment_post → ok=${res.ok}：${res.text}（commentId=${res.commentId}）`);
  log(`   [self_action] ${memory.actions.at(-1)?.action_type} / ${memory.actions.at(-1)?.outcome} / result_ref=${memory.actions.at(-1)?.result_ref}`);

  // 第 3 轮：自己的说说下来新评论 → 回复
  nowMs += 20000;
  world.msglist = [{ tid: 'own-1', time: sec(T0) - 300, comment_num: 2, content: '我的说说' }];
  world.details['own-1'].comments.push({ comment_id: 'c1', uin: 300, name: '小明', time: sec(nowMs) - 4, content: '你的说说写得不错', replies: [] });
  round('第 3 轮 · 自己的说说下来新评论');
  r = await engine.pollOnce();
  log(`   检测到新事件：${r.opened.join(', ')}`);
  res = await engine.tools.replyComment({ eventId: r.opened[0], text: '嘿嘿，那当然' });
  log(`   [agent] reply_comment → ok=${res.ok}：${res.text}`);

  // 第 4 轮：新说说但今日额度已用完 → 被拒 → 划掉
  nowMs += 20000;
  world.feeds = [feed('f2', sec(nowMs) - 3, '晚上吃什么呢'), feed('f1', sec(T0 + 30000) - 5, '今天天气真好')];
  round('第 4 轮 · 又来新说说（额度已用完）');
  r = await engine.pollOnce();
  log(`   检测到新事件：${r.opened.join(', ')}`);
  res = await engine.tools.commentPost({ eventId: r.opened[0], text: '吃火锅吧' });
  log(`   [agent] comment_post → ok=${res.ok} code=${res.code}：${res.error}`);
  res = engine.tools.markEvent({ eventId: r.opened[0], action: 'skip', reason: '今天份额度用完了' });
  log(`   [agent] mark_event → status=${res.status}（self_action=${memory.actions.at(-1)?.action_type}/${memory.actions.at(-1)?.outcome}）`);

  // 第 5 轮：跨天后，别人说说下有人回复了她的评论 → 楼中楼回复
  nowMs += 24 * 3600 * 1000;
  world.details.f1 = {
    tid: 'f1', content: '今天天气真好', comments: [{
      comment_id: '101', uin: Number(BOT), name: '我', time: sec(T0 + 30000), content: '是呀，太阳晒得人懒洋洋的',
      replies: [{
        comment_id: 'r1', uin: Number(OWNER), name: '主人', time: sec(nowMs) - 5, content: '你也出来晒晒太阳呀',
        parent_comment_id: '101', parent_comment_uin: Number(BOT),
      }],
    }],
  };
  round('第 5 轮 · 跨天后：别人说说下有人回复了她的评论');
  r = await engine.pollOnce();
  log(`   检测到新事件：${r.opened.join(', ')}`);
  res = await engine.tools.replyComment({ eventId: r.opened[0], text: '好呀，我这就去晒太阳' });
  log(`   [agent] reply_comment → ok=${res.ok}：${res.text}`);
  log(`   额度：回复评论 ${res.quota.replies.usedToday}/${res.quota.replies.maxPerDay}`);

  round('状态与记忆');
  const st = engine.status();
  log(`   事件状态分布：${JSON.stringify(st.events.byStatus)}；参与过的帖子 ${st.watchedForeignPosts} 个`);
  log(`   入站/回执 L0 事件 ${memory.events.length} 条；self_actions ${memory.actions.length} 条`);
  log(`   动作概览：${memory.actions.map((a) => `${a.action_type}:${a.outcome}`).join('、')}`);
  log('\n演示结束：全程没有联网，也没有发任何真实评论。');
  return { engine, memory, world, cfg, state };
}

const invoked = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invoked) {
  runQzoneDemo().catch((e) => {
    console.error(e?.stack || e);
    process.exitCode = 1;
  });
}
