// 鲸小汐核心 · DSH Web 设置页（客户端插件）
// 结构：左侧模块导航 + 顶部全局搜索/高级开关 + 右侧有序分组表单 + 底部保存栏 + 概览仪表盘。
// 所有字段来自宿主 GET /dsh-whale-core/api/settings 的 schema，保证每个可调项都出现在设置页。
window.__ModuleLoader__.load({
  id: 'whale-core',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useMemo, useRef } = React;
    const NS = 'whale-core';
    const TITLE = '鲸小汐核心';
    const API = '/dsh-whale-core/api';

    function clone(v) {
      try { return typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v)); }
      catch { return JSON.parse(JSON.stringify(v)); }
    }
    function getPath(obj, path) {
      let cur = obj;
      for (const seg of path) { if (cur === null || cur === undefined) return undefined; cur = cur[seg]; }
      return cur;
    }
    function setPathImmutable(obj, path, value) {
      const root = Array.isArray(obj) ? [...obj] : { ...(obj || {}) };
      let cur = root;
      for (let i = 0; i < path.length - 1; i++) {
        const seg = path[i];
        const next = cur[seg];
        cur[seg] = Array.isArray(next) ? [...next] : { ...(next || {}) };
        cur = cur[seg];
      }
      cur[path[path.length - 1]] = value;
      return root;
    }
    function setPathPlain(obj, path, value) {
      let cur = obj;
      for (let i = 0; i < path.length - 1; i++) {
        const seg = path[i];
        if (!cur[seg] || typeof cur[seg] !== 'object' || Array.isArray(cur[seg])) cur[seg] = {};
        cur = cur[seg];
      }
      cur[path[path.length - 1]] = value;
      return obj;
    }
    async function api(path, options = {}) {
      const init = { method: options.method || 'GET', headers: { accept: 'application/json', ...(options.body ? { 'content-type': 'application/json' } : {}) } };
      if (options.body) init.body = JSON.stringify(options.body);
      const res = await fetch(`${API}${path}`, init);
      let data = null;
      try { data = await res.json(); } catch {}
      if (!res.ok || (data && data.ok === false)) {
        const msg = (data && (data.message || data.error)) || `HTTP ${res.status}`;
        const err = new Error(msg); err.status = res.status; err.code = data && data.error; throw err;
      }
      return data;
    }
    async function apiRaw(path, options = {}) {
      const init = { method: options.method || 'GET', headers: { accept: 'application/json', ...(options.body ? { 'content-type': 'application/json' } : {}) } };
      if (options.body) init.body = JSON.stringify(options.body);
      const res = await fetch(`${API}${path}`, init);
      let data = null;
      try { data = await res.json(); } catch {}
      return { status: res.status, data };
    }

    const CSS = `
.wc-root { display:flex; flex-direction:column; gap:12px; padding:14px 18px 80px; color:inherit; font-size:13px; line-height:1.5; }
.wc-top { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; }
.wc-title { margin:0; font-size:19px; font-weight:650; }
.wc-sub { opacity:.72; font-size:12.5px; }
.wc-toolbar { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
.wc-layout { display:grid; grid-template-columns:180px minmax(0,1fr); gap:14px; align-items:start; }
@media (max-width:820px){ .wc-layout { grid-template-columns:1fr; } }
.wc-side { display:flex; flex-direction:column; gap:3px; position:sticky; top:8px; }
.wc-nav { text-align:left; border:1px solid transparent; background:transparent; color:inherit; padding:7px 10px; border-radius:8px; cursor:pointer; font:inherit; display:flex; justify-content:space-between; gap:8px; }
.wc-nav:hover { background:rgba(128,128,128,.12); }
.wc-nav.on { background:rgba(80,140,220,.16); border-color:rgba(80,140,220,.35); font-weight:600; }
.wc-nav small { opacity:.55; font-weight:400; }
.wc-main { min-width:0; display:flex; flex-direction:column; gap:14px; }
.wc-grouphead { display:flex; flex-direction:column; gap:3px; }
.wc-grouphead h2 { margin:0; font-size:16px; }
.wc-card { border:1px solid rgba(128,128,128,.24); border-radius:10px; padding:12px 14px; background:rgba(128,128,128,.04); display:flex; flex-direction:column; gap:8px; }
.wc-cardhead { display:flex; align-items:center; justify-content:space-between; gap:10px; }
.wc-cardhead h3 { margin:0; font-size:14px; font-weight:650; }
.wc-subgroup { margin-top:6px; padding-top:6px; border-top:1px dashed rgba(128,128,128,.22); font-size:12px; opacity:.7; font-weight:600; }
.wc-field { display:flex; flex-wrap:wrap; gap:8px 10px; padding:7px 0; border-bottom:1px solid rgba(128,128,128,.12); align-items:center; }
.wc-field:last-child { border-bottom:none; }
.wc-field.wide { flex-direction:column; align-items:stretch; }
.wc-flabel { flex:1 1 170px; display:flex; flex-direction:column; gap:2px; min-width:0; }
.wc-flabel strong { font-weight:560; }
.wc-fkey { font-family:ui-monospace,Consolas,monospace; font-size:10.5px; opacity:.48; overflow-wrap:anywhere; }
.wc-fhelp { font-size:11.5px; opacity:.65; }
.wc-fctl { flex:1 1 170px; display:flex; align-items:center; gap:6px; justify-content:flex-end; min-width:0; max-width:260px; }
.wc-field.wide .wc-flabel { flex:0 0 auto; }
.wc-field.wide .wc-fctl { flex:0 0 auto; max-width:none; }
.wc-fctl input[type=text], .wc-fctl input[type=number], .wc-fctl input[type=time], .wc-fctl select, .wc-fctl textarea {
  width:100%; box-sizing:border-box; font:inherit; color:inherit; background:rgba(128,128,128,.08); border:1px solid rgba(128,128,128,.32); border-radius:7px; padding:5px 8px; outline:none; min-width:0;
}
.wc-fctl textarea { min-height:64px; resize:vertical; font-family:ui-monospace,Consolas,monospace; font-size:12px; }
.wc-fctl input:focus, .wc-fctl select:focus, .wc-fctl textarea:focus { border-color:rgba(80,140,220,.75); }
.wc-btn { font:inherit; color:inherit; background:rgba(128,128,128,.10); border:1px solid rgba(128,128,128,.32); border-radius:7px; padding:5px 10px; cursor:pointer; white-space:nowrap; }
.wc-btn:hover { background:rgba(128,128,128,.18); }
.wc-btn.primary { background:rgba(60,125,215,.85); border-color:rgba(60,125,215,.9); color:#fff; }
.wc-btn.danger { color:#c0392b; }
.wc-btn:disabled { opacity:.45; cursor:default; }
.wc-btn.sm { padding:2px 7px; font-size:11.5px; }
.wc-switch { width:42px; height:23px; border-radius:12px; border:1px solid rgba(128,128,128,.4); background:rgba(128,128,128,.25); position:relative; cursor:pointer; padding:0; flex:none; }
.wc-switch.on { background:rgba(60,125,215,.85); border-color:rgba(60,125,215,.9); }
.wc-switch i { position:absolute; top:2px; left:2px; width:17px; height:17px; border-radius:50%; background:#fff; transition:left .12s; box-shadow:0 1px 2px rgba(0,0,0,.25); }
.wc-switch.on i { left:21px; }
.wc-dirty { font-size:10.5px; color:rgba(230,150,20,.95); padding:0 4px; }
.wc-savebar { position:sticky; bottom:0; display:flex; align-items:center; justify-content:space-between; gap:10px; padding:10px 14px; border:1px solid rgba(60,125,215,.35); background:rgba(60,125,215,.10); border-radius:10px; backdrop-filter:blur(6px); }
.wc-search { flex:1 1 220px; max-width:360px; }
.wc-search input { width:100%; box-sizing:border-box; font:inherit; color:inherit; background:rgba(128,128,128,.08); border:1px solid rgba(128,128,128,.32); border-radius:8px; padding:6px 10px; }
.wc-grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(165px, 1fr)); gap:10px; }
.wc-stat { border:1px solid rgba(128,128,128,.22); border-radius:10px; padding:10px 12px; background:rgba(128,128,128,.04); display:flex; flex-direction:column; gap:2px; }
.wc-stat b { font-size:20px; font-weight:650; }
.wc-stat span { font-size:11.5px; opacity:.68; }
.wc-kv { display:flex; justify-content:space-between; gap:12px; padding:4px 0; border-bottom:1px dashed rgba(128,128,128,.18); }
.wc-kv span:last-child { opacity:.8; word-break:break-all; text-align:right; }
.wc-toast { position:fixed; right:22px; bottom:22px; z-index:99; padding:9px 14px; border-radius:9px; background:rgba(30,40,55,.92); color:#fff; font-size:12.5px; box-shadow:0 4px 16px rgba(0,0,0,.25); max-width:420px; }
.wc-toast.err { background:rgba(150,40,35,.94); }
.wc-pill { display:inline-block; padding:1px 7px; border-radius:10px; background:rgba(128,128,128,.16); font-size:11px; }
.wc-adv { font-size:10.5px; opacity:.55; border:1px solid rgba(128,128,128,.3); border-radius:4px; padding:0 4px; }
.wc-preset { display:flex; flex-direction:column; gap:2px; text-align:left; flex:1 1 180px; }
.wc-preset small { opacity:.65; }
.wc-modal-bg { position:fixed; inset:0; z-index:120; background:rgba(0,0,0,.5); display:flex; align-items:center; justify-content:center; padding:18px; }
.wc-modal { width:min(390px,100%); max-height:90vh; overflow:auto; border-radius:12px; padding:16px; background:#202632; color:#f4f6f8; box-shadow:0 16px 48px rgba(0,0,0,.45); display:flex; flex-direction:column; gap:10px; }
.wc-modal h3 { margin:0; font-size:15px; }
.wc-qr { width:200px; height:200px; object-fit:contain; align-self:center; background:#fff; border-radius:8px; }
.wc-acc-row { border-top:1px solid rgba(128,128,128,.16); padding-top:8px; display:flex; flex-direction:column; gap:6px; }
.wc-acc-head { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; }
.wc-acc-btns { display:flex; gap:6px; flex-wrap:wrap; }
.wc-ok { color:#2f9e62; }
.wc-bad { color:#d06055; }
.wc-doc-tabs { display:flex; gap:7px; flex-wrap:wrap; }
.wc-doc-tab { flex:1 1 160px; min-width:130px; display:flex; flex-direction:column; align-items:flex-start; gap:2px; padding:8px 11px; border:1px solid rgba(128,128,128,.25); border-radius:10px; background:rgba(128,128,128,.06); color:inherit; font:inherit; text-align:left; cursor:pointer; }
.wc-doc-tab:hover { background:rgba(128,128,128,.13); }
.wc-doc-tab.on { border-color:rgba(80,140,220,.65); background:rgba(80,140,220,.14); }
.wc-doc-tab strong { display:flex; align-items:center; gap:6px; font-size:12.5px; font-weight:600; }
.wc-doc-tab small { font-size:11px; opacity:.65; }
.wc-doc-dot { display:inline-block; width:7px; height:7px; border-radius:50%; background:rgba(230,150,20,.95); flex:none; }
.wc-doc-meta { display:flex; flex-direction:column; gap:3px; font-size:11.5px; opacity:.8; }
.wc-doc-meta .wc-k { display:inline-block; min-width:72px; opacity:.72; margin-right:6px; }
.wc-doc-meta code { font-family:ui-monospace,Consolas,monospace; font-size:11px; overflow-wrap:anywhere; }
.wc-doc-scope { padding:7px 10px; border-radius:8px; background:rgba(80,140,220,.09); border:1px solid rgba(80,140,220,.22); font-size:11.5px; opacity:.92; }
.wc-doc-vars { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; padding:7px 10px; border-radius:8px; background:rgba(128,128,128,.06); border:1px dashed rgba(128,128,128,.28); font-size:11.5px; }
.wc-doc-vars code { font-family:ui-monospace,Consolas,monospace; font-size:11px; }
.wc-doc-vars b { font-weight:600; }
.wc-doc-text { width:100%; box-sizing:border-box; min-height:360px; height:46vh; max-height:640px; resize:vertical; font-family:ui-monospace,Consolas,monospace; font-size:12.5px; line-height:1.6; color:inherit; background:rgba(128,128,128,.08); border:1px solid rgba(128,128,128,.32); border-radius:8px; padding:10px 12px; outline:none; white-space:pre-wrap; }
.wc-doc-text:focus { border-color:rgba(80,140,220,.75); }
.wc-doc-text.over { border-color:rgba(200,70,60,.9); }
.wc-doc-foot { display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; }
.wc-doc-count { display:flex; align-items:center; gap:6px; flex-wrap:wrap; font-size:11.5px; opacity:.88; }
.wc-doc-dirty { color:rgba(230,150,20,.95); }
.wc-doc-clean { color:rgba(60,160,100,.95); }
.wc-doc-over { color:#d06055; }
.wc-doc-actions { display:flex; gap:6px; flex-wrap:wrap; }
.wc-doc-backups { display:flex; align-items:center; gap:6px; flex-wrap:wrap; padding-top:8px; border-top:1px dashed rgba(128,128,128,.22); }
.wc-doc-backups-title { font-size:12px; font-weight:600; opacity:.8; margin-right:2px; }
.wc-doc-backups select { flex:1 1 260px; min-width:180px; max-width:100%; font:inherit; font-size:12px; color:inherit; background:rgba(128,128,128,.08); border:1px solid rgba(128,128,128,.32); border-radius:7px; padding:4px 8px; }
.wc-doc-err { color:#d06055; font-size:12px; }
.wc-doc-tip { font-size:11.5px; opacity:.7; }
.wc-doc-card .wc-pill { white-space:nowrap; flex:none; }
.wc-doc-card .wc-cardhead { align-items:flex-start; }
.wc-doc-summary .wc-cardhead { align-items:center; }
.wc-layout.wc-layout-focus { grid-template-columns:1fr; gap:10px; }
.wc-layout.wc-layout-focus .wc-side { flex-direction:row; flex-wrap:wrap; align-items:center; position:static; gap:5px; }
.wc-layout.wc-layout-focus .wc-side .wc-nav { padding:4px 9px; border:1px solid rgba(128,128,128,.22); border-radius:7px; font-size:12px; gap:5px; }
.wc-layout.wc-layout-focus .wc-side .wc-nav small { display:none; }
.wc-layout.wc-layout-focus .wc-side .wc-nav.on { background:rgba(80,140,220,.18); border-color:rgba(80,140,220,.45); }
`;

    function FieldControl({ field, value, onChange }) {
      const [jsonText, setJsonText] = useState(() => {
        try { return JSON.stringify(value ?? null, null, 2); } catch { return 'null'; }
      });
      const [jsonErr, setJsonErr] = useState(false);
      const lastValueRef = useRef(value);
      useEffect(() => {
        if (field.type !== 'json') return;
        const a = JSON.stringify(lastValueRef.current); const b = JSON.stringify(value);
        if (a !== b) { lastValueRef.current = value; try { setJsonText(JSON.stringify(value ?? null, null, 2)); setJsonErr(false); } catch {} }
      }, [value, field.type]);

      if (field.type === 'boolean') {
        return h('button', {
          type: 'button', role: 'switch', 'aria-checked': value ? 'true' : 'false', 'aria-label': field.label,
          className: `wc-switch${value ? ' on' : ''}`, onClick: () => onChange(!value),
        }, h('i'));
      }
      if (field.type === 'number') {
        const step = Number.isInteger(field.default) ? 1 : 'any';
        return h('input', {
          type: 'number', value: value === undefined || value === null ? '' : value, min: field.min, max: field.max, step,
          onChange: (e) => {
            const raw = e.target.value;
            if (raw === '') return;
            const n = Number(raw);
            if (Number.isFinite(n)) onChange(n);
          },
        });
      }
      if (field.type === 'time') {
        return h('input', { type: 'time', value: value || '', onChange: (e) => onChange(e.target.value) });
      }
      if (field.type === 'select') {
        return h('select', { value: value, onChange: (e) => onChange(e.target.value) },
          (field.options || []).map((opt) => h('option', { key: opt, value: opt }, (field.optionLabels && field.optionLabels[opt]) || opt)));
      }
      if (field.type === 'json') {
        return h('div', { style: { width: '100%' } },
          h('textarea', {
            value: jsonText, style: jsonErr ? { borderColor: 'rgba(200,70,60,.9)' } : undefined,
            onChange: (e) => {
              const text = e.target.value; setJsonText(text);
              try {
                const parsed = JSON.parse(text);
                setJsonErr(false); lastValueRef.current = parsed; onChange(parsed);
              } catch { setJsonErr(true); }
            },
          }),
          jsonErr ? h('div', { style: { color: '#c0392b', fontSize: '11px' } }, 'JSON 格式不正确，修正后才会保存') : null);
      }
      const longText = typeof field.default === 'string' && field.default.length > 80;
      if (longText) {
        return h('textarea', { value: value ?? '', onChange: (e) => onChange(e.target.value) });
      }
      return h('input', { type: 'text', value: value ?? '', onChange: (e) => onChange(e.target.value) });
    }

    function FieldRow({ field, value, dirty, onChange, onReset }) {
      const wide = field.type === 'json' || (field.type === 'string' && typeof field.default === 'string' && field.default.length > 80);
      return h('div', { className: `wc-field${wide ? ' wide' : ''}` },
        h('div', { className: 'wc-flabel' },
          h('strong', null, field.label, field.advanced ? h('span', { className: 'wc-adv', style: { marginLeft: '6px' } }, '高级') : null, dirty ? h('span', { className: 'wc-dirty' }, '● 已改') : null),
          field.help ? h('div', { className: 'wc-fhelp' }, field.help) : null,
          h('div', { className: 'wc-fkey' }, field.key)),
        h('div', { className: 'wc-fctl' },
          h(FieldControl, { field, value, onChange }),
          h('button', { type: 'button', className: 'wc-btn sm', title: '恢复此项默认值', onClick: onReset, disabled: !dirty }, '↺')));
    }

    function Overview({ overview, loading, onRefresh, goGroup, onAction, busyAction }) {
      const o = overview || {};
      const m = o.memory || {};
      const mem = m.memories || {};
      const sl = o.snowluma || null;
      const snowStateLabel = !sl ? '不可用' : ({
        running: '运行中',
        stopped: '未运行',
        starting: '启动中',
        disabled: '未运行',
        idle: '待检查',
        missing_install: '未找到安装目录',
        port_conflict: '端口被其他程序占用',
        spawn_failed: '启动失败',
        exited: '进程提前退出',
        start_timeout: '启动超时',
        log_open_failed: '启动日志写入失败',
        lock_failed: '启动锁创建失败',
        internal_error: '启动异常',
      }[sl.state] || sl.state || '未知');
      const cards = [
        ['记忆总数', mem.total ?? 0], ['日常库', mem.daily ?? 0], ['永久库', mem.permanent ?? 0],
        ['待审阅', m.pendingReview ?? 0], ['开放冲突', m.conflictsOpen ?? 0], ['原始事件', m.events ?? 0],
        ['长文档', m.documents ?? 0], ['长文块', m.chunks ?? 0], ['未处理事件', m.pendingEvents ?? 0],
        ['约定（open）', m.promisesOpen ?? 0], ['逾期约定', m.promisesOverdue ?? 0], ['黑话候选', m.lexiconCandidates ?? 0],
        ['自我行为', m.selfActions ?? 0], ['开放记忆缺口', m.gapsOpen ?? 0], ['生效提醒', m.remindersActive ?? 0], ['工作记忆场景', m.workingStates ?? 0],
      ];
      return h('div', { className: 'wc-main' },
        h('div', { className: 'wc-card' },
          h('div', { className: 'wc-cardhead' }, h('h3', null, '运行状态'), h('button', { type: 'button', className: 'wc-btn sm', onClick: onRefresh, disabled: loading }, loading ? '刷新中…' : '刷新')),
          h('div', { className: 'wc-kv' }, h('span', null, '版本'), h('span', null, `${o.version || '—'} · ${o.running ? '运行中' : '未运行'}`)),
          h('div', { className: 'wc-kv' }, h('span', null, '角色'), h('span', null, o.roleId || '—')),
          h('div', { className: 'wc-kv' }, h('span', null, '已启用模块'), h('span', null, (o.modules || []).join('、') || '—')),
          h('div', { className: 'wc-kv' }, h('span', null, 'SnowLuma'), h('span', null, sl
            ? `${sl.running ? '运行中' : snowStateLabel} · 自启${sl.autostart ? '已开启' : '已关闭'}`
            : '不可用')),
          h('div', { className: 'wc-kv' }, h('span', null, '数据目录'), h('span', null, o.dataDir || '—')),
          h('div', { className: 'wc-kv' }, h('span', null, '配置文件'), h('span', null, o.configPath || '—'))),
        h('div', { className: 'wc-card' },
          h('div', { className: 'wc-cardhead' }, h('h3', null, '记忆仪表盘')),
          h('div', { className: 'wc-grid' }, cards.map(([label, val]) => h('div', { key: label, className: 'wc-stat' }, h('b', null, String(val)), h('span', null, label))))),
        h('div', { className: 'wc-card' },
          h('div', { className: 'wc-cardhead' }, h('h3', null, '快速入口')),
          h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
            ['personaDocs', 'persona', 'memory', 'diary', 'opinionBox', 'qzone', 'snowluma', 'qq', 'bili'].map((id) => h('button', { key: id, type: 'button', className: 'wc-btn', onClick: () => goGroup(id) }, ({ personaDocs: '人格与规则', persona: '人设设置', memory: '记忆设置', diary: '日记设置', opinionBox: '意见箱设置', qzone: 'QQ 空间设置', snowluma: 'SnowLuma 自启', qq: 'QQ 设置', bili: 'B站设置' }[id])))),
          h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
            h('button', { type: 'button', className: 'wc-btn', disabled: !!busyAction, onClick: () => void onAction('/actions/maintain', {}, '立即整理') }, busyAction === '立即整理' ? '整理中…' : '立即整理'),
            h('button', { type: 'button', className: 'wc-btn', disabled: !!busyAction, onClick: () => void onAction('/actions/consolidation', { dryRun: true }, '睡眠整理（干跑）') }, busyAction === '睡眠整理（干跑）' ? '干跑中…' : '睡眠整理（干跑）'),
            h('button', { type: 'button', className: 'wc-btn', disabled: !!busyAction, onClick: () => void onAction('/actions/backup', {}, '备份记忆库') }, busyAction === '备份记忆库' ? '备份中…' : '备份记忆库')),
          h('div', { className: 'wc-sub' }, '提示：修改设置后点右下角“保存修改”生效；部分基础设置（如角色/数据目录）下次启动生效。')));
    }

    function OpinionsPanel() {
      const [state, setState] = useState({ loading: true, data: null, error: '' });
      const [msg, setMsg] = useState('');
      const load = async () => {
        setState((s) => ({ ...s, loading: true }));
        try { const res = await api('/opinions?limit=50'); setState({ loading: false, data: res, error: '' }); }
        catch (e) { setState({ loading: false, data: null, error: String(e.message || e) }); }
      };
      useEffect(() => { void load(); }, []);
      const act = async (path, body, label) => {
        try {
          const res = await api(path, { method: 'POST', body });
          setMsg(res && res.ok === false ? `${label}失败：${res.error || res.message || ''}` : `${label}成功`);
          await load();
        } catch (e) { setMsg(`${label}失败：${e.message}`); }
      };
      const data = state.data;
      return h('div', { className: 'wc-card' },
        h('div', { className: 'wc-cardhead' }, h('h3', null, '意见箱管理'), h('button', { type: 'button', className: 'wc-btn sm', onClick: () => void load(), disabled: state.loading }, state.loading ? '刷新中…' : '刷新')),
        data && data.stats ? h('div', { className: 'wc-sub' }, `共 ${data.stats.total || 0} 条 · ${data.stats.open || 0} 条未关闭 · 待通知 ${data.stats.notifyPending || 0} · 失败 ${data.stats.notifyFailed || 0}`) : null,
        state.error ? h('div', { style: { color: '#c0392b' } }, `加载失败：${state.error}`) : null,
        data && (!data.items || data.items.length === 0) ? h('div', { className: 'wc-sub' }, '还没有意见。') : null,
        data ? (data.items || []).map((it) => h('div', { key: it.id, style: { borderTop: '1px solid rgba(128,128,128,.15)', paddingTop: '8px', display: 'flex', flexDirection: 'column', gap: '4px' } },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } },
            h('strong', null, `[${it.tier}档] ${it.title}`), h('span', { className: 'wc-pill' }, `${it.status}${it.occurrences > 1 ? ` · ×${it.occurrences}` : ''}`)),
          h('div', { className: 'wc-sub' }, String(it.content || '').slice(0, 200)),
          (it.ownerReply ?? it.owner_reply) ? h('div', { className: 'wc-sub' }, `主人回复：${it.ownerReply ?? it.owner_reply}`) : null,
          h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
            [['read', '已读'], ['accepted', '接受'], ['resolved', '已解决'], ['declined', '不采纳'], ['archived', '归档']].map(([st, label]) => h('button', { key: st, type: 'button', className: 'wc-btn sm', disabled: it.status === st, onClick: () => void act('/opinions/update', { id: it.id, status: st }, `状态→${label}`) }, label)),
            h('button', { type: 'button', className: 'wc-btn sm', onClick: () => { const t = window.prompt('主人回复：', it.ownerReply ?? it.owner_reply ?? ''); if (t !== null) void act('/opinions/reply', { id: it.id, text: t }, '回复'); } }, '回复'),
            it.tier === 3 ? h('button', { type: 'button', className: 'wc-btn sm', onClick: () => void act('/opinions/resend', { id: it.id }, '重发提醒') }, '重发提醒') : null))) : null,
        msg ? h('div', { className: 'wc-sub' }, msg) : null);
    }

    function BiliQrModal({ target, onClose, onConfirmed }) {
      const [allowSame, setAllowSame] = useState(false);
      const [qr, setQr] = useState(null);
      const [status, setStatus] = useState('idle');
      const [error, setError] = useState('');
      const [account, setAccount] = useState(null);
      const [starting, setStarting] = useState(false);
      const idRef = useRef('');
      const cancel = async () => {
        if (!idRef.current) return;
        const id = idRef.current; idRef.current = '';
        try { await fetch(`${API}/bili/qr/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) }); } catch {}
      };
      const start = async () => {
        await cancel();
        setStarting(true); setQr(null); setStatus('idle'); setError(''); setAccount(null);
        try {
          const r = await apiRaw('/bili/qr/start', { method: 'POST', body: { target, allowSameAsOwner: allowSame } });
          const d = r.data || {};
          if (d.ok && d.image) { idRef.current = d.id; setQr(d); setStatus('waiting'); }
          else setError(d.error || `HTTP ${r.status}`);
        } catch (e) { setError(String(e.message || e)); }
        finally { setStarting(false); }
      };
      const close = async () => { await cancel(); onClose(); };
      useEffect(() => () => { if (idRef.current) { const id = idRef.current; idRef.current = ''; fetch(`${API}/bili/qr/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) }).catch(() => {}); } }, []);
      useEffect(() => {
        if (!qr || !idRef.current || ['confirmed', 'expired', 'failed', 'wrong-account'].includes(status)) return undefined;
        const timer = setInterval(async () => {
          try {
            const r = await apiRaw(`/bili/qr/poll?id=${encodeURIComponent(idRef.current)}`);
            const d = r.data || {};
            if (d.status) {
              setStatus(d.status);
              if (d.error) setError(d.error);
              if (d.account) setAccount(d.account);
              if (d.status === 'confirmed') { idRef.current = ''; if (onConfirmed) onConfirmed(d.account); }
            } else if (d.error) setError(d.error);
          } catch {}
        }, 1500);
        return () => clearInterval(timer);
      }, [qr, status, onConfirmed]);
      const label = status === 'waiting' ? '请用 B站 App 扫描二维码（约 170 秒内有效）'
        : status === 'scanned' ? '已扫码，请在手机上点击确认登录'
          : status === 'confirmed' ? `登录成功：${account?.name || ''}（${account?.mid || ''}）`
            : status === 'expired' ? '二维码已失效，请重新生成'
              : status === 'wrong-account' || status === 'failed' ? (error || '扫码失败') : '';
      const closed = ['confirmed', 'expired', 'failed', 'wrong-account'].includes(status);
      return h('div', { className: 'wc-modal-bg', onClick: (e) => { if (e.target === e.currentTarget) void close(); } },
        h('div', { className: 'wc-modal' },
          h('h3', null, target === 'owner' ? '扫码登录 · 主人的 B站账号' : '扫码登录 · 鲸小汐的 B站账号'),
          h('div', { style: { fontSize: '12px', opacity: .8 } },
            target === 'owner'
              ? '主人凭据只用于只读抓取偏好/身份校验，不会拿来发评论或动态。'
              : '这是鲸小汐在 B 站活动用的账号。若你和鲸小汐共用同一个 B站号，请勾选下面的选项。'),
          target !== 'owner' ? h('label', { style: { display: 'flex', gap: '6px', alignItems: 'center', fontSize: '12px' } },
            h('input', { type: 'checkbox', checked: allowSame, onChange: (e) => setAllowSame(e.target.checked) }), '只有一个 B站号（与主人同一个号）') : null,
          qr ? h('img', { src: qr.image, alt: 'B站登录二维码', className: 'wc-qr' }) : null,
          label ? h('div', { className: status === 'confirmed' ? 'wc-ok' : (closed ? 'wc-bad' : ''), style: { fontSize: '13px', textAlign: 'center' } }, label) : null,
          error && !closed ? h('div', { className: 'wc-bad', style: { fontSize: '12px' } }, error) : null,
          error && status === 'wrong-account' && account?.mid ? h('div', { style: { fontSize: '11px', opacity: .75 } }, `扫码账号：${account.name || '?'}（${account.mid}）`) : null,
          h('div', { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end', flexWrap: 'wrap' } },
            !qr || closed ? h('button', { type: 'button', className: 'wc-btn primary', disabled: starting, onClick: () => void start() }, starting ? '生成中…' : (qr ? '重新生成二维码' : '生成二维码')) : null,
            status === 'waiting' || status === 'scanned' ? h('button', { type: 'button', className: 'wc-btn', onClick: () => void start(), disabled: starting }, '换一张') : null,
            h('button', { type: 'button', className: 'wc-btn', onClick: () => void close() }, '关闭'))));
    }

    function BiliAccountPanel() {
      const [accounts, setAccounts] = useState(null);
      const [err, setErr] = useState('');
      const [msg, setMsg] = useState('');
      const [qrTarget, setQrTarget] = useState('');
      const reloadAccounts = async () => {
        try { const r = await api('/bili/accounts'); setAccounts(r); setErr(''); }
        catch (e) { setErr(String(e.message || e)); }
      };
      useEffect(() => { void reloadAccounts(); }, []);
      const verify = async (target) => {
        setMsg('');
        const r = await apiRaw('/bili/account/verify', { method: 'POST', body: { target } });
        const d = r.data || {};
        setMsg(d.ok ? `登录态有效：${d.account?.name || ''}（${d.account?.mid || ''}）` : `核查失败：${d.error || d.code || `HTTP ${r.status}`}${d.hint ? `；${d.hint}` : ''}`);
        await reloadAccounts();
      };
      const reset = async (target) => {
        if (!window.confirm(`确定清除${target === 'owner' ? '主人' : '鲸小汐'}的 B站凭据吗？`)) return;
        setMsg('');
        const r = await apiRaw('/bili/account/reset', { method: 'POST', body: { target } });
        setMsg(r.data?.ok ? '已清除凭据' : `清除失败：${r.data?.error || `HTTP ${r.status}`}`);
        await reloadAccounts();
      };
      const row = (target, title, hint) => {
        const a = accounts?.[target];
        const ex = accounts?.expected?.[target];
        return h('div', { key: target, className: 'wc-acc-row' },
          h('div', { className: 'wc-acc-head' },
            h('strong', null, title),
            h('span', { className: `wc-pill ${a?.configured ? 'wc-ok' : 'wc-bad'}` }, a?.configured ? '已登录' : '未登录')),
          h('div', { className: 'wc-sub' }, hint),
          h('div', { className: 'wc-sub' }, a?.configured
            ? `账号：${a.name || a.status?.name || '?'}（${a.mid || a.status?.mid || '?'}） · 保存于 ${a.savedAt || a.status?.savedAt || '?'}`
            : `尚未扫码${ex?.mid ? `；配置期望 mid=${ex.mid}` : ''}`),
          h('div', { className: 'wc-acc-btns' },
            h('button', { type: 'button', className: 'wc-btn sm primary', onClick: () => { setMsg(''); setQrTarget(target); } }, a?.configured ? '重新扫码' : '扫码登录'),
            a?.configured ? h('button', { type: 'button', className: 'wc-btn sm', onClick: () => void verify(target).catch((e) => setMsg(`核查失败：${e.message}`)) }, '核查登录态') : null,
            a?.configured ? h('button', { type: 'button', className: 'wc-btn sm danger', onClick: () => void reset(target) }, '清除凭据') : null));
      };
      return h('div', { className: 'wc-card' },
        h('div', { className: 'wc-cardhead' },
          h('h3', null, 'B站账号与扫码登录'),
          h('button', { type: 'button', className: 'wc-btn sm', onClick: () => void reloadAccounts() }, '刷新账号')),
        h('div', { className: 'wc-sub' }, '扫码只打开 B站官方登录页；凭据只保存在 whale-core 自己的数据目录。登录成功会立刻生效。'),
        err ? h('div', { className: 'wc-bad' }, `账号状态加载失败：${err}`) : null,
        row('self', '鲸小汐的 B站账号', '用于看视频、评论、动态、私信、直播等 B站活动。'),
        row('owner', '主人（只读偏好）', '仅用于偏好抓取/身份校验；不会拿来发评论、动态或私信。'),
        h('div', { className: 'wc-acc-btns' },
          h('button', { type: 'button', className: 'wc-btn sm', onClick: async () => {
            setMsg('');
            const r = await apiRaw('/bili/notify-test', { method: 'POST' });
            setMsg(r.data?.ok ? '测试通知已发送（按当前通知配置，qq 会私聊主人）' : `测试通知失败：${r.data?.error || `HTTP ${r.status}`}`);
          } }, '测试通知通道')),
        msg ? h('div', { className: 'wc-sub' }, msg) : null,
        qrTarget ? h(BiliQrModal, {
          target: qrTarget,
          onClose: () => setQrTarget(''),
          onConfirmed: (account) => { setMsg(`登录成功：${account?.name || ''}（${account?.mid || ''}）`); void reloadAccounts(); },
        }) : null);
    }

    function BiliReviewPanel() {
      const [pending, setPending] = useState({ items: [], error: '' });
      const [attacks, setAttacks] = useState({ items: [], error: '' });
      const [msg, setMsg] = useState('');
      const [busy, setBusy] = useState('');
      const load = async () => {
        const [p, a] = await Promise.all([apiRaw('/bili/pending'), apiRaw('/bili/attacks')]);
        const pd = p.data || {}; const ad = a.data || {};
        setPending({ items: Array.isArray(pd.items) ? pd.items : [], error: pd.ok === false ? (pd.error || pd.message || `HTTP ${p.status}`) : '' });
        setAttacks({ items: Array.isArray(ad.items) ? ad.items : [], error: ad.ok === false ? (ad.error || ad.message || `HTTP ${ad.status}`) : '' });
      };
      useEffect(() => { void load(); }, []);
      const act = async (path, body, label) => {
        setBusy(label); setMsg('');
        try {
          const r = await apiRaw(path, { method: 'POST', body });
          const d = r.data || {};
          setMsg(d.ok ? `${label}完成` : `${label}失败：${d.error || d.message || `HTTP ${r.status}`}`);
          await load();
        } catch (e) { setMsg(`${label}失败：${e.message || e}`); }
        finally { setBusy(''); }
      };
      const pendingItems = pending.items || [];
      const attackItems = attacks.items || [];
      return h('div', { className: 'wc-card' },
        h('div', { className: 'wc-cardhead' },
          h('h3', null, 'B站待审与互动队列'),
          h('button', { type: 'button', className: 'wc-btn sm', onClick: () => void load() }, '刷新队列')),
        h('div', { className: 'wc-sub' }, '待审回复会先放在这里；点“发送”才真的发评论，失败会保留草稿。疑似攻击队列只做批准/驳回，不会自动替你发言。'),
        msg ? h('div', { className: 'wc-sub' }, msg) : null,
        pending.error ? h('div', { className: 'wc-bad' }, `待审回复加载失败：${pending.error}`) : null,
        h('div', { className: 'wc-subgroup' }, `待审回复（${pendingItems.length}）`),
        pendingItems.length === 0 ? h('div', { className: 'wc-sub' }, '队列是空的。') : pendingItems.map((it) => h('div', { key: it.id, className: 'wc-acc-row' },
          h('div', { className: 'wc-acc-head' },
            h('strong', null, `→ ${it.who || '对方'}`),
            h('span', { className: 'wc-pill' }, String(it.at || '').replace('T', ' ').slice(0, 16))),
          it.src ? h('div', { className: 'wc-sub' }, `对方说：${it.src}`) : null,
          h('div', null, `拟回复：${it.message || ''}`),
          h('div', { className: 'wc-sub' }, `坐标：oid=${it.oid} root=${it.root} parent=${it.parent}${it.bvid ? ` bvid=${it.bvid}` : ''}`),
          h('div', { className: 'wc-acc-btns' },
            h('button', { type: 'button', className: 'wc-btn sm primary', disabled: !!busy, onClick: () => { if (window.confirm('确认发送这条 B站回复？')) void act('/bili/pending', { action: 'approve', id: it.id }, '发送回复'); } }, busy ? '处理中…' : '发送'),
            h('button', { type: 'button', className: 'wc-btn sm danger', disabled: !!busy, onClick: () => void act('/bili/pending', { action: 'reject', id: it.id }, '删除草稿') }, '删除')))) ,
        attacks.error ? h('div', { className: 'wc-bad' }, `攻击队列加载失败：${attacks.error}`) : null,
        h('div', { className: 'wc-subgroup' }, `疑似攻击 / 阴阳怪气（${attackItems.length}）`),
        attackItems.length === 0 ? h('div', { className: 'wc-sub' }, '队列是空的。') : attackItems.map((it) => h('div', { key: `${it.date}-${it.seq}`, className: 'wc-acc-row' },
          h('div', { className: 'wc-acc-head' },
            h('strong', null, `${it.date} #${it.seq} · ${it.who || '有人'}`),
            h('span', { className: 'wc-pill' }, it.status || 'pending')),
          h('div', null, `对方：${it.text || ''}`),
          it.suggest ? h('div', { className: 'wc-sub' }, `她的原始想法：${it.suggest}`) : null,
          h('div', { className: 'wc-sub' }, `坐标：type=${it.type} oid=${it.oid} root=${it.root} parent=${it.parent}${it.bvid ? ` bvid=${it.bvid}` : ''}`),
          (it.status === 'pending') ? h('div', { className: 'wc-acc-btns' },
            h('button', { type: 'button', className: 'wc-btn sm primary', disabled: !!busy, onClick: () => void act('/bili/attacks', { action: 'approve', seq: it.seq }, '批准回复') }, '批准她回'),
            h('button', { type: 'button', className: 'wc-btn sm danger', disabled: !!busy, onClick: () => void act('/bili/attacks', { action: 'reject', seq: it.seq }, '驳回') }, '驳回')) : null)));
    }

    const PANEL_IDS = { memory: 'whale-core-memory', opinions: 'whale-core-opinions', diary: 'whale-core-diary', voice: 'whale-core-voice', billing: 'whale-core-billing', reports: 'whale-core-reports', stickers: 'whale-core-stickers', growth: 'whale-core-growth' };
    const MEM_BANK_LABELS = { daily: '日常库', permanent: '永久库' };
    const MEM_KIND_LABELS = { fact: '事实', episode: '往事', promise: '约定', lexicon: '黑话', anchor: '里程碑' };
    const MEM_STATUS_LABELS = {
      active: '启用中', dormant: '休眠', archived: '已归档', superseded: '已取代', pending: '待确认',
      candidate: '候选', approved: '已批准', rejected: '已拒绝', expired: '已过期',
    };
    const OP_STATUS_LABELS = { new: '已提交', read: '主人已读', accepted: '已采纳', resolved: '已解决', declined: '未采纳', archived: '已归档' };
    const OP_TIER_LABELS = { 1: '第 1 档 · 小意见', 2: '第 2 档 · 小 bug', 3: '第 3 档 · 严重 bug' };
    const OP_CATEGORY_LABELS = { suggestion: '建议', complaint: '小不满', wish: '小愿望', bug_minor: '小 bug', bug_critical: '严重 bug', other: '其他' };
    const OP_SOURCE_LABELS = { agent: '鲸小汐', owner: '主人', monitor: '系统监控', agent_reflection: '定时反思' };
    const OP_ACTION_ITEMS = [['read', '已读'], ['accepted', '接受'], ['resolved', '已解决'], ['declined', '不采纳'], ['archived', '归档']];
    const REPORT_KIND_LABELS = {
      comment: '评论', reply: '回复', ta: '搭话', share: '分享评论',
      dynamic: '动态', image_dynamic: '图文动态', share_dynamic: '分享动态', daily_dynamic: '定时动态',
      dm_reply: '私信回复', attack_pending: '待审攻击', reply_draft: '待审回复', other: '其他',
    };

    function panelErrorText(e) { return String((e && e.message) || e || '请求失败'); }
    function reportLink(it) {
      const rawUrl = String((it && it.url) || '').trim();
      if (/^https?:\/\//i.test(rawUrl)) return rawUrl;
      const bv = String((it && it.bvid) || '').trim();
      if (/^BV[0-9A-Za-z]{10}$/.test(bv)) {
        const rpid = String((it && it.rpid) || '').trim();
        return `https://www.bilibili.com/video/${bv}/${rpid ? `#reply${rpid}` : ''}`;
      }
      const dynId = String((it && it.dynId) || '').trim();
      if (/^\d+$/.test(dynId)) return `https://t.bilibili.com/${dynId}`;
      return '';
    }
    function panelTime(ms) {
      if (!ms) return '—';
      const d = new Date(Number(ms));
      if (!Number.isFinite(d.getTime())) return '—';
      const p = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    }
    function panelCountText(n) { return Number(n) > 999 ? '999+' : String(Number(n) || 0); }

    const PANEL_CSS = `
.wcp-page { height:100%; min-height:0; overflow:auto; box-sizing:border-box; padding:24px clamp(16px, 3vw, 34px) 200px; background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); font-size:13.5px; line-height:1.55; }
.wcp-page * { box-sizing:border-box; }
.wcp-wrap { width:100%; max-width:1120px; margin:0 auto; display:flex; flex-direction:column; gap:16px; }
.wcp-head { display:flex; align-items:flex-start; justify-content:space-between; gap:14px; flex-wrap:wrap; }
.wcp-title { margin:0; font-size:22px; line-height:1.3; font-weight:650; letter-spacing:-.01em; color:var(--dsw-alias-label-primary); }
.wcp-sub { margin-top:4px; max-width:760px; color:var(--dsw-alias-label-secondary); font-size:12.5px; line-height:1.6; }
.wcp-actions { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.wcp-toolbar { display:flex; flex-wrap:wrap; align-items:center; gap:8px; padding:12px; border:1px solid var(--dsw-alias-border-l1); border-radius:12px; background:var(--dsw-alias-bg-layer-1); }
.wcp-search { display:flex; flex:1 1 260px; min-width:180px; gap:6px; align-items:center; }
.wcp-input, .wcp-select, .wcp-textarea { font:inherit; color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-base); border:1px solid var(--dsw-alias-border-l2); border-radius:8px; padding:7px 10px; outline:none; min-width:0; }
.wcp-input { width:100%; flex:1 1 auto; }
.wcp-input:focus, .wcp-select:focus, .wcp-textarea:focus { border-color:var(--dsw-alias-brand-primary); box-shadow:0 0 0 2px color-mix(in srgb, var(--dsw-alias-brand-primary) 22%, transparent); }
.wcp-input::placeholder, .wcp-textarea::placeholder { color:var(--dsw-alias-label-secondary); opacity:.8; }
.wcp-btn { font:inherit; color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-layer-2); border:1px solid var(--dsw-alias-border-l2); border-radius:8px; padding:6px 12px; cursor:pointer; white-space:nowrap; line-height:1.45; }
.wcp-btn:hover { background:color-mix(in srgb, var(--dsw-alias-label-primary) 8%, var(--dsw-alias-bg-layer-1)); }
.wcp-btn:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:1px; }
.wcp-btn.primary { background:var(--dsw-alias-brand-primary); border-color:var(--dsw-alias-brand-primary); color:var(--dsw-alias-bg-base); font-weight:600; }
.wcp-btn.primary:hover { background:color-mix(in srgb, var(--dsw-alias-brand-primary) 88%, var(--dsw-alias-label-primary)); }
.wcp-btn.ghost { background:transparent; }
.wcp-btn.sm { padding:4px 9px; font-size:12px; }
.wcp-btn.danger { color:var(--dsw-alias-state-error-primary); border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary) 35%, var(--dsw-alias-border-l2)); }
.wcp-btn:disabled { opacity:.5; cursor:default; }
.wcp-summary { display:flex; align-items:center; gap:8px; flex-wrap:wrap; color:var(--dsw-alias-label-secondary); font-size:12.5px; }
.wcp-stat { display:inline-flex; gap:4px; align-items:baseline; padding:3px 10px; border:1px solid var(--dsw-alias-border-l1); border-radius:999px; background:var(--dsw-alias-bg-layer-1); }
.wcp-stat b { color:var(--dsw-alias-label-primary); font-weight:650; font-variant-numeric:tabular-nums; }
.wcp-list { display:flex; flex-direction:column; gap:10px; }
.wcp-card { display:flex; flex-direction:column; gap:9px; padding:14px 16px; border:1px solid var(--dsw-alias-border-l1); border-radius:12px; background:var(--dsw-alias-bg-layer-1); }
.wcp-card:hover { border-color:var(--dsw-alias-border-l2); }
.wcp-card-top { display:flex; align-items:flex-start; justify-content:space-between; gap:10px; flex-wrap:wrap; }
.wcp-card-title { margin:0; flex:1 1 220px; min-width:0; font-size:15px; line-height:1.45; font-weight:650; color:var(--dsw-alias-label-primary); overflow-wrap:anywhere; }
.wcp-badges { display:flex; gap:6px; flex-wrap:wrap; align-items:center; }
.wcp-badge { display:inline-flex; align-items:center; gap:5px; padding:1px 8px; border:1px solid var(--dsw-alias-border-l1); border-radius:999px; background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-secondary); font-size:11.5px; line-height:1.65; white-space:nowrap; }
.wcp-badge.brand { color:var(--dsw-alias-label-primary); border-color:color-mix(in srgb, var(--dsw-alias-brand-primary) 38%, transparent); background:color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent); }
.wcp-badge.ok { color:var(--dsw-alias-label-primary); border-color:color-mix(in srgb, var(--dsw-alias-state-success-primary) 38%, transparent); background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent); }
.wcp-badge.warn { color:var(--dsw-alias-label-primary); border-color:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 38%, transparent); background:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, transparent); }
.wcp-badge.err { color:var(--dsw-alias-label-primary); border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary) 38%, transparent); background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 9%, transparent); }
.wcp-badge.brand::before, .wcp-badge.ok::before, .wcp-badge.warn::before, .wcp-badge.err::before { content:""; width:6px; height:6px; border-radius:50%; flex:none; }
.wcp-badge.brand::before { background:var(--dsw-alias-brand-primary); }
.wcp-badge.ok::before { background:var(--dsw-alias-state-success-primary); }
.wcp-badge.warn::before { background:var(--dsw-alias-state-warn-primary); }
.wcp-badge.err::before { background:var(--dsw-alias-state-error-primary); }
.wcp-badge.idle { color:var(--dsw-alias-label-secondary); }
.wcp-card-content { margin:0; white-space:pre-wrap; overflow-wrap:anywhere; color:var(--dsw-alias-label-primary); font-size:13.5px; line-height:1.72; }
.wcp-card-bottom { display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; padding-top:2px; }
.wcp-meta { display:flex; gap:6px 14px; flex-wrap:wrap; align-items:center; color:var(--dsw-alias-label-secondary); font-size:12px; }
.wcp-link { color:var(--dsw-alias-brand-primary); text-decoration:none; }
.wcp-link:hover { text-decoration:underline; }
.wcp-link:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:2px; border-radius:3px; }
.wcp-quote { margin:0; padding:9px 12px; border-left:3px solid var(--dsw-alias-border-l2); border-radius:0 8px 8px 0; background:var(--dsw-alias-bg-layer-2); white-space:pre-wrap; overflow-wrap:anywhere; font-size:12.5px; line-height:1.65; }
.wcp-quote.reply { border-left-color:var(--dsw-alias-brand-primary); }
.wcp-quote b { color:var(--dsw-alias-label-primary); }
.wcp-opinion-actions { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; padding-top:8px; border-top:1px dashed var(--dsw-alias-border-l1); }
.wcp-opinion-action-group { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
.wcp-btn[aria-pressed="true"]:disabled { opacity:1; cursor:default; color:var(--dsw-alias-brand-primary); border-color:color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, var(--dsw-alias-border-l2)); background:color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent); font-weight:600; }
.wcp-reply-box { display:flex; flex-direction:column; gap:7px; padding:10px 12px; border:1px solid var(--dsw-alias-border-l1); border-radius:10px; background:var(--dsw-alias-bg-layer-2); }
.wcp-reply-box label { color:var(--dsw-alias-label-secondary); font-size:12px; font-weight:600; }
.wcp-reply-box textarea { width:100%; min-height:82px; resize:vertical; font:inherit; line-height:1.6; color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-base); border:1px solid var(--dsw-alias-border-l2); border-radius:8px; padding:7px 10px; outline:none; }
.wcp-reply-box textarea:focus { border-color:var(--dsw-alias-brand-primary); box-shadow:0 0 0 2px color-mix(in srgb, var(--dsw-alias-brand-primary) 22%, transparent); }
.wcp-reply-actions { display:flex; justify-content:flex-end; align-items:center; gap:6px; flex-wrap:wrap; }
.wcp-reply-count { margin-right:auto; color:var(--dsw-alias-label-secondary); font-size:11.5px; }
.wcp-state { display:flex; flex-direction:column; align-items:center; justify-content:center; gap:10px; padding:30px 16px; border:1px dashed var(--dsw-alias-border-l2); border-radius:12px; background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-secondary); text-align:center; font-size:13px; }
.wcp-state.err { color:var(--dsw-alias-label-primary); border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary) 42%, transparent); background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 7%, var(--dsw-alias-bg-layer-1)); }
.wcp-notice { padding:8px 12px; border:1px solid var(--dsw-alias-border-l1); border-radius:8px; background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); font-size:12.5px; }
.wcp-notice.ok { border-color:color-mix(in srgb, var(--dsw-alias-state-success-primary) 36%, transparent); background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 8%, transparent); box-shadow:inset 3px 0 0 var(--dsw-alias-state-success-primary); }
.wcp-notice.err { border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary) 36%, transparent); background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent); box-shadow:inset 3px 0 0 var(--dsw-alias-state-error-primary); }
.wcp-more { display:flex; justify-content:center; padding:4px 0 8px; }
.wcp-diary-layout { display:grid; grid-template-columns:210px minmax(0, 1fr); gap:14px; align-items:start; }
.wcp-diary-list { display:flex; flex-direction:column; gap:3px; padding:6px; border:1px solid var(--dsw-alias-border-l1); border-radius:12px; background:var(--dsw-alias-bg-layer-1); max-height:calc(100vh - 220px); overflow:auto; }
.wcp-diary-item { display:flex; align-items:center; justify-content:space-between; gap:8px; width:100%; padding:8px 10px; border:1px solid transparent; border-radius:8px; background:transparent; color:var(--dsw-alias-label-primary); font:inherit; font-size:13px; text-align:left; cursor:pointer; }
.wcp-diary-item small { color:var(--dsw-alias-label-secondary); font-size:11px; }
.wcp-diary-item:hover { background:color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent); }
.wcp-diary-item.on { color:var(--dsw-alias-label-primary); border-color:color-mix(in srgb, var(--dsw-alias-brand-primary) 38%, transparent); background:color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent); font-weight:600; }
.wcp-diary-item.on small { color:var(--dsw-alias-label-secondary); }
.wcp-diary-reader { min-height:280px; padding:18px 20px; border:1px solid var(--dsw-alias-border-l1); border-radius:12px; background:var(--dsw-alias-bg-layer-1); display:flex; flex-direction:column; gap:12px; }
.wcp-diary-head { display:flex; align-items:baseline; justify-content:space-between; gap:10px; flex-wrap:wrap; padding-bottom:10px; border-bottom:1px solid var(--dsw-alias-border-l1); }
.wcp-diary-head h2 { margin:0; font-size:18px; font-weight:650; }
.wcp-diary-head span { color:var(--dsw-alias-label-secondary); font-size:12px; }
.wcp-diary-text { margin:0; white-space:pre-wrap; overflow-wrap:anywhere; color:var(--dsw-alias-label-primary); font-size:14px; line-height:1.9; }
.wcp-modal-bg { position:fixed; inset:0; z-index:1200; padding:18px; background:color-mix(in srgb, var(--dsw-alias-bg-base) 78%, transparent); backdrop-filter:blur(3px); display:flex; align-items:center; justify-content:center; }
.wcp-modal { width:min(680px, 100%); max-height:calc(100vh - 36px); overflow:auto; padding:18px 20px; border:1px solid var(--dsw-alias-border-l2); border-radius:16px; background:var(--dsw-alias-bg-overlay); color:var(--dsw-alias-label-primary); box-shadow:0 18px 48px color-mix(in srgb, var(--dsw-alias-label-primary) 24%, transparent); display:flex; flex-direction:column; gap:12px; }
.wcp-modal-head { display:flex; align-items:flex-start; justify-content:space-between; gap:12px; }
.wcp-modal-title { margin:0; font-size:17px; font-weight:650; }
.wcp-modal-id { margin-top:3px; color:var(--dsw-alias-label-secondary); font-size:11px; font-family:ui-monospace, Consolas, monospace; overflow-wrap:anywhere; }
.wcp-field { display:flex; flex-direction:column; gap:5px; min-width:0; }
.wcp-field > label, .wcp-field-label { color:var(--dsw-alias-label-secondary); font-size:12px; font-weight:600; }
.wcp-field input[type=text], .wcp-field input[type=number], .wcp-field select, .wcp-field textarea { width:100%; font:inherit; color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-base); border:1px solid var(--dsw-alias-border-l2); border-radius:8px; padding:7px 10px; outline:none; }
.wcp-field input:focus, .wcp-field select:focus, .wcp-field textarea:focus { border-color:var(--dsw-alias-brand-primary); box-shadow:0 0 0 2px color-mix(in srgb, var(--dsw-alias-brand-primary) 22%, transparent); }
.wcp-field textarea { min-height:150px; resize:vertical; line-height:1.65; }
.wcp-field-row { display:grid; grid-template-columns:150px minmax(0, 1fr); gap:12px; }
.wcp-check { display:inline-flex; align-items:center; gap:6px; color:var(--dsw-alias-label-primary); font-size:13px; cursor:pointer; }
.wcp-help { color:var(--dsw-alias-label-secondary); font-size:11.5px; line-height:1.55; }
.wcp-modal-actions { display:flex; justify-content:flex-end; gap:8px; flex-wrap:wrap; margin-top:2px; }
@media (max-width:720px) {
  .wcp-page { padding:18px 14px 180px; }
  .wcp-diary-layout { grid-template-columns:1fr; }
  .wcp-diary-list { flex-direction:row; overflow-x:auto; max-height:none; }
  .wcp-diary-item { flex:0 0 auto; width:auto; }
  .wcp-field-row { grid-template-columns:1fr; }
  .wcp-search { flex-basis:100%; }
}
`;

    function PanelIconBase({ size, active, children }) {
      const s = Number(size) || 16;
      return h('svg', {
        width: s, height: s, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: active ? 2 : 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true', style: { display: 'block', flex: 'none' },
      }, children);
    }
    function MemoryIcon(props) {
      return h(PanelIconBase, props,
        h('path', { d: 'M4 7.5C4 5.57 7.58 4 12 4s8 1.57 8 3.5S16.42 11 12 11 4 9.43 4 7.5Z' }),
        h('path', { d: 'M4 7.5V12c0 1.93 3.58 3.5 8 3.5s8-1.57 8-3.5V7.5' }),
        h('path', { d: 'M4 12v4.5C4 18.43 7.58 20 12 20s8-1.57 8-3.5V12' }));
    }
    function OpinionsIcon(props) {
      return h(PanelIconBase, props,
        h('path', { d: 'M4 5.5h16v13H4z' }),
        h('path', { d: 'M4 13h4.5l1.2 2.2h4.6l1.2-2.2H20' }),
        h('path', { d: 'M8 9h8' }));
    }
    function DiaryIcon(props) {
      return h(PanelIconBase, props,
        h('rect', { x: 5, y: 3, width: 14, height: 18, rx: 2 }),
        h('path', { d: 'M8.5 3v18' }),
        h('path', { d: 'M11.5 8h4.5M11.5 12h4.5' }));
    }
    function BillingIcon(props) {
      return h(PanelIconBase, props,
        h('rect', { x: 3.5, y: 5.5, width: 17, height: 13, rx: 2.5 }),
        h('path', { d: 'M3.5 9.5h17' }),
        h('path', { d: 'M15.5 14.5h2.5' }));
    }
    function ReportsIcon(props) {
      return h(PanelIconBase, props,
        h('path', { d: 'M5 5.5h14v10.5H9l-4 3z' }),
        h('path', { d: 'M8.5 9h7M8.5 12h4.5' }));
    }
    function StickersIcon(props) {
      return h(PanelIconBase, props,
        h('rect', { x: 3.5, y: 4.5, width: 17, height: 15, rx: 2.5 }),
        h('circle', { cx: 8.3, cy: 9.3, r: 1.5 }),
        h('path', { d: 'M4.5 16.5l4.3-3.8 3.6 3.2 2.6-2.2 4.4 3.3' }));
    }
    function GrowthIcon(props) {
      return h(PanelIconBase, props,
        h('path', { d: 'M12 20v-8' }),
        h('path', { d: 'M12 12c0-3.6 2.5-6.2 6.5-6.5-.2 4.3-2.6 6.4-6.5 6.5Z' }),
        h('path', { d: 'M12 14.5c0-2.6-1.9-4.5-4.8-4.7.1 3.1 1.9 4.6 4.8 4.7Z' }),
        h('path', { d: 'M8.5 20h7' }));
    }

    function SidebarCount({ kind }) {
      const [count, setCount] = useState(null);
      useEffect(() => {
        let alive = true;
        const load = () => {
          api('/sidebar-summary').then((res) => {
            if (!alive) return;
            const countMap = { memory: res.memory?.total, opinions: res.opinions?.total, reports: res.reports?.unread, diary: res.diary?.total, stickers: res.stickers?.total, growth: (Number(res.growth?.active) || 0) + (Number(res.growth?.candidate) || 0) + (Number(res.relationships?.total) || 0) };
            const n = countMap[kind];
            const num = Number(n);
            setCount(Number.isFinite(num) ? num : null);
          }).catch(() => {});
        };
        void load();
        window.addEventListener('focus', load);
        window.addEventListener('whale-core:reports-changed', load);
        window.addEventListener('whale-core:stickers-changed', load);
        window.addEventListener('whale-core:growth-changed', load);
        return () => { alive = false; window.removeEventListener('focus', load); window.removeEventListener('whale-core:reports-changed', load); window.removeEventListener('whale-core:stickers-changed', load); window.removeEventListener('whale-core:growth-changed', load); };
      }, [kind]);
      if (count === null) return null;
      return h('span', null, panelCountText(count));
    }
    function MemoryCount(props) { return h(SidebarCount, { ...props, kind: 'memory' }); }
    function OpinionsCount(props) { return h(SidebarCount, { ...props, kind: 'opinions' }); }
    function DiaryCount(props) { return h(SidebarCount, { ...props, kind: 'diary' }); }
    function ReportsCount(props) { return h(SidebarCount, { ...props, kind: 'reports' }); }
    function StickersCount(props) { return h(SidebarCount, { ...props, kind: 'stickers' }); }
    function GrowthCount(props) { return h(SidebarCount, { ...props, kind: 'growth' }); }
    function BillingCount() {
      const [count, setCount] = useState(0);
      useEffect(() => {
        let alive = true;
        const load = () => {
          api('/qq/billing').then((res) => { if (alive) setCount(Number(res?.blockedCount) || 0); }).catch(() => {});
        };
        void load();
        window.addEventListener('focus', load);
        return () => { alive = false; window.removeEventListener('focus', load); };
      }, []);
      if (!count) return null;
      return h('span', null, '停聊');
    }

    function PanelHead({ title, subtitle, refreshing, onRefresh }) {
      return h('div', { className: 'wcp-head' },
        h('div', null,
          h('h1', { className: 'wcp-title' }, title),
          h('div', { className: 'wcp-sub' }, subtitle)),
        h('div', { className: 'wcp-actions' },
          h('button', { type: 'button', className: 'wcp-btn', onClick: onRefresh, disabled: !!refreshing }, refreshing ? '刷新中…' : '刷新')));
    }

    function PanelState({ error, children, onRetry }) {
      return h('div', { className: `wcp-state${error ? ' err' : ''}`, role: error ? 'alert' : 'status' },
        h('span', null, children),
        error && onRetry ? h('button', { type: 'button', className: 'wcp-btn sm', onClick: onRetry }, '重试') : null);
    }

    function MemoryEditModal({ item, onClose, onSaved }) {
      const mustPermanent = item.kind === 'promise' || item.kind === 'anchor' || (item.kind === 'lexicon' && item.status === 'approved');
      const initialTitle = String(item.title || '');
      const initialContent = String(item.content || '');
      const initialImportance = String(item.importance ?? 0.5);
      const initialBank = mustPermanent ? 'permanent' : (item.bank === 'permanent' ? 'permanent' : 'daily');
      const [title, setTitle] = useState(initialTitle);
      const [content, setContent] = useState(initialContent);
      const [importance, setImportance] = useState(initialImportance);
      const [pinned, setPinned] = useState(!!item.pinned);
      const [bank, setBank] = useState(initialBank);
      const [saving, setSaving] = useState(false);
      const [error, setError] = useState('');
      const titleRef = useRef(null);
      const modalRef = useRef(null);
      const restoreRef = useRef(null);
      const closeRef = useRef(null);
      const dirty = title !== initialTitle || content !== initialContent || importance !== initialImportance
        || pinned !== !!item.pinned || bank !== initialBank;
      closeRef.current = () => {
        if (saving) return;
        if (dirty && !window.confirm('还有未保存的修改，确定放弃吗？')) return;
        onClose();
      };
      useEffect(() => {
        restoreRef.current = typeof document !== 'undefined' ? document.activeElement : null;
        try { titleRef.current?.focus(); } catch {}
        return () => {
          const prev = restoreRef.current;
          try { if (prev && typeof prev.focus === 'function' && document.contains(prev)) prev.focus(); } catch {}
        };
      }, []);
      useEffect(() => {
        const onKey = (e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            if (closeRef.current) closeRef.current();
            return;
          }
          if (e.key !== 'Tab' || !modalRef.current) return;
          const focusable = Array.from(modalRef.current.querySelectorAll('button, input, textarea, select'))
            .filter((el) => !el.disabled && el.tabIndex !== -1);
          if (!focusable.length) return;
          const first = focusable[0];
          const last = focusable[focusable.length - 1];
          const active = document.activeElement;
          if (e.shiftKey) {
            if (active === first || !modalRef.current.contains(active)) { e.preventDefault(); last.focus(); }
          } else if (active === last || !modalRef.current.contains(active)) {
            e.preventDefault(); first.focus();
          }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      }, []);
      const save = async (e) => {
        if (e) e.preventDefault();
        if (saving) return;
        const t = title.trim();
        const c = content.trim();
        const rawImp = String(importance ?? '').trim();
        if (!t) { setError('标题不能为空'); return; }
        if (t.length > 120) { setError('标题不能超过 120 字'); return; }
        if (!c) { setError('记忆内容不能为空'); return; }
        if (!rawImp) { setError('重要度不能为空，请输入 0 到 1 之间的数字'); return; }
        const imp = Number(rawImp);
        if (!Number.isFinite(imp) || imp < 0 || imp > 1) { setError('重要度必须是 0 到 1 之间的数字'); return; }
        setSaving(true); setError('');
        try {
          const res = await api('/memories/update', { method: 'POST', body: { id: item.id, patch: { title: t, content: c, importance: imp, pinned: !!pinned, bank } } });
          onSaved(res.memory || { ...item, title: t, content: c, importance: imp, pinned: !!pinned, bank });
        } catch (err) {
          setError(panelErrorText(err));
          setSaving(false);
        }
      };
      return h('div', { className: 'wcp-modal-bg', onMouseDown: (e) => { if (e.target === e.currentTarget && closeRef.current) closeRef.current(); } },
        h('form', { ref: modalRef, className: 'wcp-modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'wcp-edit-title', noValidate: true, onSubmit: save },
          h('div', { className: 'wcp-modal-head' },
            h('div', null,
              h('h2', { id: 'wcp-edit-title', className: 'wcp-modal-title' }, '编辑记忆'),
              h('div', { className: 'wcp-modal-id' }, `ID：${item.id}`)),
            h('button', { type: 'button', className: 'wcp-btn sm', onClick: () => { if (closeRef.current) closeRef.current(); }, disabled: saving, 'aria-label': '关闭编辑弹窗' }, '关闭')),
          h('div', { className: 'wcp-field' },
            h('label', { htmlFor: 'wcp-edit-memory-title' }, '标题'),
            h('input', { id: 'wcp-edit-memory-title', ref: titleRef, type: 'text', value: title, maxLength: 120, onChange: (e) => setTitle(e.target.value), disabled: saving, placeholder: '一句话概括这条记忆' })),
          h('div', { className: 'wcp-field' },
            h('label', { htmlFor: 'wcp-edit-memory-content' }, '内容'),
            h('textarea', { id: 'wcp-edit-memory-content', value: content, onChange: (e) => setContent(e.target.value), disabled: saving, placeholder: '记忆的完整内容' })),
          h('div', { className: 'wcp-field-row' },
            h('div', { className: 'wcp-field' },
              h('label', { htmlFor: 'wcp-edit-memory-importance' }, '重要度（0 – 1）'),
              h('input', { id: 'wcp-edit-memory-importance', type: 'number', min: 0, max: 1, step: 'any', inputMode: 'decimal', value: importance, onChange: (e) => setImportance(e.target.value), disabled: saving })),
            h('div', { className: 'wcp-field' },
              h('label', { htmlFor: 'wcp-edit-memory-bank' }, '所属库'),
              h('select', { id: 'wcp-edit-memory-bank', value: bank, onChange: (e) => setBank(e.target.value), disabled: saving },
                h('option', { value: 'daily', disabled: mustPermanent }, '日常库'),
                h('option', { value: 'permanent' }, '永久库')),
              h('div', { className: 'wcp-help' }, mustPermanent ? '约定、里程碑、已批准黑话必须留在永久库。' : '放入永久库后不会随日常记忆休眠或归档。'))),
          h('label', { className: 'wcp-check' },
            h('input', { type: 'checkbox', checked: pinned, onChange: (e) => setPinned(e.target.checked), disabled: saving }),
            '置顶这条记忆'),
          h('div', { className: 'wcp-help' }, `类型：${MEM_KIND_LABELS[item.kind] || item.kind} · 状态：${MEM_STATUS_LABELS[item.status] || item.status}。保存会写回记忆库，并自动更新搜索索引和修订记录。`),
          error ? h('div', { className: 'wcp-notice err', role: 'alert' }, error) : null,
          h('div', { className: 'wcp-modal-actions' },
            h('button', { type: 'button', className: 'wcp-btn', onClick: () => { if (closeRef.current) closeRef.current(); }, disabled: saving }, '取消'),
            h('button', { type: 'submit', className: 'wcp-btn primary', disabled: saving || !title.trim() || !content.trim() }, saving ? '保存中…' : '保存修改'))));
    }

    function memoryBadgeTone(status) {
      if (status === 'active' || status === 'approved') return ' ok';
      if (status === 'archived' || status === 'expired' || status === 'rejected') return ' idle';
      if (status === 'pending' || status === 'candidate' || status === 'dormant') return ' warn';
      return '';
    }

    function MemoryPage() {
      const [queryInput, setQueryInput] = useState('');
      const [query, setQuery] = useState('');
      const [bank, setBank] = useState('');
      const [kind, setKind] = useState('');
      const [status, setStatus] = useState('');
      const [sort, setSort] = useState('updated_desc');
      const [items, setItems] = useState([]);
      const [total, setTotal] = useState(0);
      const [stats, setStats] = useState(null);
      const [loading, setLoading] = useState(true);
      const [loadingMore, setLoadingMore] = useState(false);
      const [error, setError] = useState('');
      const [notice, setNotice] = useState(null);
      const [editing, setEditing] = useState(null);
      const [deletingId, setDeletingId] = useState('');
      const [loadedCount, setLoadedCount] = useState(0);
      const reqRef = useRef(0);
      const offsetRef = useRef(0);
      const load = async (append) => {
        const reqId = ++reqRef.current;
        const startOffset = append ? offsetRef.current : 0;
        if (append) setLoadingMore(true);
        else { setLoading(true); setError(''); setLoadedCount(0); offsetRef.current = 0; }
        try {
          const params = new URLSearchParams();
          if (query) params.set('query', query);
          if (bank) params.set('bank', bank);
          if (kind) params.set('kind', kind);
          if (status) params.set('status', status);
          if (sort) params.set('sort', sort);
          params.set('limit', '30');
          params.set('offset', String(startOffset));
          const res = await api(`/memories?${params.toString()}`);
          if (reqId !== reqRef.current) return;
          const next = Array.isArray(res.items) ? res.items : [];
          const serverOffset = Number.isFinite(Number(res.offset)) ? Number(res.offset) : startOffset;
          const nextLoaded = serverOffset + next.length;
          offsetRef.current = nextLoaded;
          setLoadedCount(nextLoaded);
          setItems((prev) => {
            if (!append) return next;
            const seen = new Set(prev.map((x) => x.id));
            return [...prev, ...next.filter((x) => !seen.has(x.id))];
          });
          setTotal(Number(res.total) || 0);
          setStats(res.stats || null);
          setError('');
        } catch (e) {
          if (reqId !== reqRef.current) return;
          setError(panelErrorText(e));
          if (!append) { setItems([]); setTotal(0); setLoadedCount(0); offsetRef.current = 0; }
        } finally {
          if (reqId === reqRef.current) { setLoading(false); setLoadingMore(false); }
        }
      };
      useEffect(() => { void load(false); }, [query, bank, kind, status, sort]);
      const submitSearch = (e) => {
        e.preventDefault();
        const q = queryInput.trim();
        if (q === query) void load(false);
        else setQuery(q);
      };
      const clearSearch = () => {
        setQueryInput('');
        if (query) setQuery('');
        else void load(false);
      };
      const onSaved = (memory) => {
        setEditing(null);
        setNotice({ tone: 'ok', text: '记忆已保存，列表与搜索索引已更新。' });
        void load(false);
      };
      const onDelete = async (m) => {
        if (!m || deletingId) return;
        const label = m.title || m.id;
        if (!window.confirm(`确定删除记忆「${label}」吗？\n删除后会从记忆库、搜索索引和待审列表中移除，面板里无法撤销。`)) return;
        setDeletingId(m.id);
        setNotice(null);
        try {
          const res = await api('/memories/action', { method: 'POST', body: { action: 'delete', id: m.id } });
          if (editing && editing.id === m.id) setEditing(null);
          if (res && res.deleted === false) setNotice({ tone: 'ok', text: '这条记忆已经不存在，列表已刷新。' });
          else setNotice({ tone: 'ok', text: '记忆已删除，列表与搜索索引已更新。' });
          await load(false);
        } catch (err) {
          setNotice({ tone: 'err', text: `删除失败：${panelErrorText(err)}` });
        } finally {
          setDeletingId('');
        }
      };
      const memStats = stats && stats.memories ? stats.memories : null;
      const openEdit = (m) => { setNotice(null); setEditing(m); };
      return h('div', { className: 'wcp-page', 'aria-busy': loading ? 'true' : 'false' },
        h('style', null, PANEL_CSS),
        h('div', { className: 'wcp-wrap' },
          h(PanelHead, {
            title: '小汐记忆', refreshing: loading,
            subtitle: '这里列出鲸小汐的全部记忆，可手动修订或删除。修改会写回记忆库并保留修订记录；删除会从记忆库、搜索索引与待审列表中移除。',
            onRefresh: () => { void load(false); },
          }),
          h('form', { className: 'wcp-toolbar', onSubmit: submitSearch, role: 'search' },
            h('div', { className: 'wcp-search' },
              h('input', { className: 'wcp-input', type: 'search', value: queryInput, onChange: (e) => setQueryInput(e.target.value), placeholder: '搜索标题、内容或记忆 ID…', 'aria-label': '搜索记忆' }),
              (queryInput || query) ? h('button', { type: 'button', className: 'wcp-btn sm ghost', onClick: clearSearch }, '清除') : null,
              h('button', { type: 'submit', className: 'wcp-btn sm' }, '搜索')),
            h('select', { className: 'wcp-select', value: bank, onChange: (e) => { setNotice(null); setBank(e.target.value); }, 'aria-label': '按所属库筛选' },
              h('option', { value: '' }, '全部所属库'), h('option', { value: 'daily' }, '日常库'), h('option', { value: 'permanent' }, '永久库')),
            h('select', { className: 'wcp-select', value: kind, onChange: (e) => { setNotice(null); setKind(e.target.value); }, 'aria-label': '按记忆类型筛选' },
              h('option', { value: '' }, '全部类型'),
              Object.keys(MEM_KIND_LABELS).map((k) => h('option', { key: k, value: k }, MEM_KIND_LABELS[k]))),
            h('select', { className: 'wcp-select', value: status, onChange: (e) => { setNotice(null); setStatus(e.target.value); }, 'aria-label': '按记忆状态筛选' },
              h('option', { value: '' }, '全部状态'),
              Object.keys(MEM_STATUS_LABELS).map((s) => h('option', { key: s, value: s }, MEM_STATUS_LABELS[s]))),
            h('select', { className: 'wcp-select', value: sort, onChange: (e) => { setNotice(null); setSort(e.target.value); }, 'aria-label': '按时间排序' },
              h('option', { value: 'updated_desc' }, '最近更新'),
              h('option', { value: 'updated_asc' }, '最早更新'),
              h('option', { value: 'created_desc' }, '最新创建'),
              h('option', { value: 'created_asc' }, '最早创建'))),
          h('div', { className: 'wcp-summary' },
            h('span', { className: 'wcp-stat' }, '当前结果 ', h('b', null, String(total)), ' 条'),
            memStats ? h('span', { className: 'wcp-stat' }, '全部 ', h('b', null, String(memStats.total ?? 0)), ' 条') : null,
            memStats ? h('span', { className: 'wcp-stat' }, '日常库 ', h('b', null, String(memStats.daily ?? 0))) : null,
            memStats ? h('span', { className: 'wcp-stat' }, '永久库 ', h('b', null, String(memStats.permanent ?? 0))) : null,
            (query || bank || kind || status) ? h('span', null, '当前为筛选结果') : null),
          notice ? h('div', { className: `wcp-notice ${notice.tone}`, role: 'status' }, notice.text) : null,
          error && items.length > 0 ? h('div', { className: 'wcp-notice err', role: 'alert' },
            h('span', null, `加载失败：${error} `),
            h('button', { type: 'button', className: 'wcp-btn sm', onClick: () => { void load(false); } }, '重试')) : null,
          loading && items.length === 0 ? h(PanelState, null, '正在加载记忆…')
            : error && items.length === 0 ? h(PanelState, { error: true, onRetry: () => { void load(false); } }, `加载记忆失败：${error}`)
              : items.length === 0 ? h(PanelState, null, '没有找到匹配的记忆。')
                : h('div', { className: 'wcp-list' },
                  items.map((m) => h('article', { key: m.id, className: 'wcp-card' },
                    h('div', { className: 'wcp-card-top' },
                      h('h2', { className: 'wcp-card-title' }, m.title || '（无标题）'),
                      h('div', { className: 'wcp-badges' },
                        h('span', { className: `wcp-badge${m.bank === 'permanent' ? ' brand' : ''}` }, MEM_BANK_LABELS[m.bank] || m.bank),
                        h('span', { className: 'wcp-badge' }, MEM_KIND_LABELS[m.kind] || m.kind),
                        h('span', { className: `wcp-badge${memoryBadgeTone(m.status)}` }, MEM_STATUS_LABELS[m.status] || m.status),
                        m.pinned ? h('span', { className: 'wcp-badge warn' }, '置顶') : null,
                        m.sensitive ? h('span', { className: 'wcp-badge err' }, '敏感') : null)),
                    h('p', { className: 'wcp-card-content' }, m.content || ''),
                    h('div', { className: 'wcp-card-bottom' },
                      h('div', { className: 'wcp-meta' },
                        h('span', null, `重要度 ${Number.isFinite(Number(m.importance)) ? Number(m.importance).toFixed(2) : '—'}`),
                        h('span', null, `更新于 ${panelTime(m.updatedAt)}`),
                        Number(m.nUse) > 0 ? h('span', null, `已使用 ${m.nUse} 次`) : null),
                      h('div', { className: 'wcp-actions' },
                        h('button', { type: 'button', className: 'wcp-btn sm', onClick: () => openEdit(m), disabled: deletingId === m.id, 'aria-label': `编辑记忆：${m.title || ''}` }, '编辑'),
                        h('button', { type: 'button', className: 'wcp-btn sm danger', disabled: !!deletingId, onClick: () => { void onDelete(m); }, 'aria-label': `删除记忆：${m.title || ''}` }, deletingId === m.id ? '删除中…' : '删除')))))),
          items.length > 0 && loadedCount < total ? h('div', { className: 'wcp-more' },
            h('button', { type: 'button', className: 'wcp-btn', disabled: loadingMore, onClick: () => { void load(true); } }, loadingMore ? '加载中…' : `加载更多（还剩 ${Math.max(0, total - loadedCount)} 条）`)) : null),
        editing ? h(MemoryEditModal, { item: editing, onClose: () => setEditing(null), onSaved }) : null);
    }

    function opinionBadgeTone(status) {
      if (status === 'accepted' || status === 'resolved') return ' ok';
      if (status === 'new') return ' brand';
      if (status === 'declined' || status === 'archived') return ' idle';
      return ' warn';
    }

    function buildOpinionTaskPrompt(o) {
      const title = String(o.title || '（无标题意见）').trim();
      const content = String(o.content || '').trim();
      const lines = ['【来自小汐意见箱 · 已接受】', '', `标题：${title}`];
      if (o.tier) lines.push(`档位：${OP_TIER_LABELS[o.tier] || `第 ${o.tier} 档`}`);
      if (o.category) lines.push(`分类：${OP_CATEGORY_LABELS[o.category] || o.category}`);
      lines.push('', '请处理这条意见：', content || '（无正文）');
      const evidence = String(o.evidence || '').trim();
      if (evidence) lines.push('', '证据：', evidence);
      const reply = String(o.ownerReply || '').trim();
      if (reply) lines.push('', '之前的回复记录：', reply);
      lines.push('', `意见 ID：${o.id || '—'}`);
      return lines.join('\n');
    }

    function OpinionsPage({ openAcceptedTask } = {}) {
      const [queryInput, setQueryInput] = useState('');
      const [query, setQuery] = useState('');
      const [tier, setTier] = useState('');
      const [status, setStatus] = useState('');
      const [items, setItems] = useState([]);
      const [total, setTotal] = useState(0);
      const [stats, setStats] = useState(null);
      const [loading, setLoading] = useState(true);
      const [loadingMore, setLoadingMore] = useState(false);
      const [error, setError] = useState('');
      const [notice, setNotice] = useState(null);
      const [busy, setBusy] = useState(null);
      const [replyingId, setReplyingId] = useState('');
      const [replyText, setReplyText] = useState('');
      const [replyError, setReplyError] = useState('');
      const [loadedCount, setLoadedCount] = useState(0);
      const reqRef = useRef(0);
      const offsetRef = useRef(0);
      const filtersRef = useRef({ query: '', tier: '', status: '' });
      filtersRef.current = { query, tier, status };
      const load = async (append) => {
        const reqId = ++reqRef.current;
        const startOffset = append ? offsetRef.current : 0;
        if (append) setLoadingMore(true);
        else { setLoading(true); setError(''); setLoadedCount(0); offsetRef.current = 0; }
        try {
          const f = filtersRef.current;
          const params = new URLSearchParams();
          if (f.query) params.set('search', f.query);
          if (f.tier) params.set('tier', f.tier);
          if (f.status) params.set('status', f.status);
          params.set('limit', '30');
          params.set('offset', String(startOffset));
          const res = await api(`/opinions?${params.toString()}`);
          if (reqId !== reqRef.current) return;
          const next = Array.isArray(res.items) ? res.items : [];
          const serverOffset = Number.isFinite(Number(res.offset)) ? Number(res.offset) : startOffset;
          const nextLoaded = serverOffset + next.length;
          offsetRef.current = nextLoaded;
          setLoadedCount(nextLoaded);
          setItems((prev) => {
            if (!append) return next;
            const seen = new Set(prev.map((x) => x.id));
            return [...prev, ...next.filter((x) => !seen.has(x.id))];
          });
          setTotal(Number(res.total) || 0);
          setStats(res.stats || null);
          setError('');
        } catch (e) {
          if (reqId !== reqRef.current) return;
          setError(panelErrorText(e));
          if (!append) { setItems([]); setTotal(0); setLoadedCount(0); offsetRef.current = 0; }
        } finally {
          if (reqId === reqRef.current) { setLoading(false); setLoadingMore(false); }
        }
      };
      useEffect(() => { void load(false); }, [query, tier, status]);
      const clearTransient = () => {
        setNotice(null);
        setReplyingId('');
        setReplyText('');
        setReplyError('');
      };
      const submitSearch = (e) => {
        e.preventDefault();
        const q = queryInput.trim();
        clearTransient();
        if (q === query) void load(false);
        else setQuery(q);
      };
      const clearSearch = () => {
        clearTransient();
        setQueryInput('');
        if (query) setQuery('');
        else void load(false);
      };
      const setTierFilter = (e) => {
        clearTransient();
        setTier(e.target.value);
      };
      const setStatusFilter = (e) => {
        clearTransient();
        setStatus(e.target.value);
      };
      const changeStatus = async (o, nextStatus) => {
        if (busy) return;
        setNotice(null);
        setBusy({ id: o.id, action: 'status' });
        try {
          const res = await api('/opinions/update', { method: 'POST', body: { id: o.id, status: nextStatus } });
          if (res && res.ok === false) throw new Error(res.message || res.error || '更新状态失败');
          if (nextStatus === 'accepted') {
            const updated = { ...o, ...(res && res.opinion ? res.opinion : {}), status: 'accepted' };
            const nav = typeof openAcceptedTask === 'function' ? openAcceptedTask(updated) : { ok: false, error: '当前 DSH 未提供新会话入口' };
            if (!nav || nav.ok === false) {
              setNotice({ tone: 'err', text: `意见已接受，但未能把任务带入新会话：${(nav && nav.error) || '未知错误'}` });
              await load(false);
            } else {
              setNotice({ tone: 'ok', text: '已接受，任务内容已带入新会话草稿；发送由你确认。' });
              void load(false);
            }
            return;
          }
          setNotice({ tone: 'ok', text: `已把「${o.title || '该意见'}」标记为「${OP_STATUS_LABELS[nextStatus] || nextStatus}」。` });
          await load(false);
        } catch (e) {
          setNotice({ tone: 'err', text: `更新状态失败：${panelErrorText(e)}` });
        } finally {
          setBusy(null);
        }
      };
      const openReply = (o) => {
        setNotice(null);
        setReplyError('');
        if (replyingId === o.id) { setReplyingId(''); setReplyText(''); return; }
        setReplyingId(o.id);
        setReplyText(String(o.ownerReply || ''));
      };
      const submitReply = async (e, o) => {
        if (e) e.preventDefault();
        if (busy) return;
        const text = replyText.trim();
        if (!text) { setReplyError('回复内容不能为空'); return; }
        setReplyError('');
        setNotice(null);
        setBusy({ id: o.id, action: 'reply' });
        try {
          const res = await api('/opinions/reply', { method: 'POST', body: { id: o.id, text } });
          if (res && res.ok === false) throw new Error(res.message || res.error || '回复失败');
          setReplyingId('');
          setReplyText('');
          setNotice({ tone: 'ok', text: `已回复「${o.title || '该意见'}」。` });
          await load(false);
        } catch (err) {
          setReplyError(panelErrorText(err));
        } finally {
          setBusy(null);
        }
      };
      const resendNotice = async (o) => {
        if (busy) return;
        setNotice(null);
        setBusy({ id: o.id, action: 'resend' });
        try {
          const res = await api('/opinions/resend', { method: 'POST', body: { id: o.id } });
          if (res && res.ok === false) throw new Error(res.message || res.error || '重发提醒失败');
          const ns = res && res.notify ? res.notify.status : '';
          setNotice({ tone: 'ok', text: ns === 'sent' ? '已重发第 3 档提醒。' : `重发提醒已处理${ns ? `（状态：${ns}）` : ''}。` });
          await load(false);
        } catch (e) {
          setNotice({ tone: 'err', text: `重发提醒失败：${panelErrorText(e)}` });
        } finally {
          setBusy(null);
        }
      };
      const toast = notice ? h('div', { className: `wcp-notice ${notice.tone}`, role: notice.tone === 'err' ? 'alert' : 'status' }, notice.text) : null;
      return h('div', { className: 'wcp-page', 'aria-busy': loading ? 'true' : 'false' },
        h('style', null, PANEL_CSS),
        h('div', { className: 'wcp-wrap' },
          h(PanelHead, {
            title: '小汐意见箱', refreshing: loading || !!busy,
            subtitle: '查看鲸小汐提交的小意见、小 bug 与严重故障记录；可直接标记处理状态或回复。点「接受」会把任务内容带入新会话草稿，不会自动发送。',
            onRefresh: () => { clearTransient(); void load(false); },
          }),
          h('form', { className: 'wcp-toolbar', onSubmit: submitSearch, role: 'search' },
            h('div', { className: 'wcp-search' },
              h('input', { className: 'wcp-input', type: 'search', value: queryInput, onChange: (e) => setQueryInput(e.target.value), placeholder: '搜索意见标题或正文…', 'aria-label': '搜索意见箱' }),
              (queryInput || query) ? h('button', { type: 'button', className: 'wcp-btn sm ghost', onClick: clearSearch }, '清除') : null,
              h('button', { type: 'submit', className: 'wcp-btn sm' }, '搜索')),
            h('select', { className: 'wcp-select', value: tier, onChange: setTierFilter, 'aria-label': '按档位筛选' },
              h('option', { value: '' }, '全部档位'), h('option', { value: '1' }, '第 1 档 · 小意见'), h('option', { value: '2' }, '第 2 档 · 小 bug'), h('option', { value: '3' }, '第 3 档 · 严重 bug')),
            h('select', { className: 'wcp-select', value: status, onChange: setStatusFilter, 'aria-label': '按处理状态筛选' },
              h('option', { value: '' }, '全部状态'),
              Object.keys(OP_STATUS_LABELS).map((s) => h('option', { key: s, value: s }, OP_STATUS_LABELS[s])))),
          h('div', { className: 'wcp-summary' },
            h('span', { className: 'wcp-stat' }, '当前结果 ', h('b', null, String(total)), ' 条'),
            stats ? h('span', { className: 'wcp-stat' }, '全部 ', h('b', null, String(stats.total ?? 0)), ' 条') : null,
            stats ? h('span', { className: 'wcp-stat' }, '未关闭 ', h('b', null, String(stats.open ?? 0)), ' 条') : null,
            h('span', { className: 'wcp-badge brand' }, '可直接处理')),
          toast,
          error && items.length > 0 ? h('div', { className: 'wcp-notice err', role: 'alert' },
            h('span', null, `加载失败：${error} `),
            h('button', { type: 'button', className: 'wcp-btn sm', onClick: () => { void load(false); } }, '重试')) : null,
          loading && items.length === 0 ? h(PanelState, null, '正在加载意见箱…')
            : error && items.length === 0 ? h(PanelState, { error: true, onRetry: () => { void load(false); } }, `加载意见箱失败：${error}`)
              : items.length === 0 ? h(PanelState, null, '还没有符合条件的意见。')
                : h('div', { className: 'wcp-list' },
                  items.map((o) => {
                    const itemBusy = !!busy && busy.id === o.id;
                    const anyBusy = !!busy;
                    const replyOpen = replyingId === o.id;
                    return h('article', { key: o.id, className: 'wcp-card' },
                      h('div', { className: 'wcp-card-top' },
                        h('h2', { className: 'wcp-card-title' }, o.title || '（无标题）'),
                        h('div', { className: 'wcp-badges' },
                          h('span', { className: `wcp-badge${o.tier === 3 ? ' err' : o.tier === 2 ? ' warn' : ' brand'}` }, OP_TIER_LABELS[o.tier] || `第 ${o.tier} 档`),
                          h('span', { className: `wcp-badge${opinionBadgeTone(o.status)}` }, OP_STATUS_LABELS[o.status] || o.status),
                          Number(o.occurrences) > 1 ? h('span', { className: 'wcp-badge' }, `出现 ${o.occurrences} 次`) : null)),
                      h('p', { className: 'wcp-card-content' }, o.content || ''),
                      o.evidence ? h('div', { className: 'wcp-quote' }, h('b', null, '证据：'), String(o.evidence)) : null,
                      o.ownerReply ? h('div', { className: 'wcp-quote reply' }, h('b', null, '主人回复：'), String(o.ownerReply)) : null,
                      h('div', { className: 'wcp-meta' },
                        h('span', null, `分类：${OP_CATEGORY_LABELS[o.category] || o.category || '—'}`),
                        h('span', null, `来源：${OP_SOURCE_LABELS[o.source] || o.source || '—'}`),
                        h('span', null, `提交于 ${panelTime(o.createdAt)}`),
                        o.updatedAt && o.updatedAt !== o.createdAt ? h('span', null, `更新于 ${panelTime(o.updatedAt)}`) : null),
                      h('div', { className: 'wcp-opinion-actions' },
                        h('div', { className: 'wcp-opinion-action-group', role: 'group', 'aria-label': `处理状态：${o.title || ''}` },
                          OP_ACTION_ITEMS.map(([st, label]) => h('button', {
                            key: st, type: 'button', className: 'wcp-btn sm',
                            'aria-pressed': o.status === st ? 'true' : 'false',
                            title: st === 'accepted' ? '接受并把任务内容带入新会话草稿（不自动发送）' : undefined,
                            disabled: anyBusy || o.status === st,
                            onClick: () => { void changeStatus(o, st); },
                          }, label))),
                        h('div', { className: 'wcp-opinion-action-group' },
                          h('button', {
                            type: 'button', className: 'wcp-btn sm',
                            disabled: anyBusy || (!!replyingId && replyingId !== o.id),
                            'aria-expanded': replyOpen ? 'true' : 'false',
                            'aria-label': `回复：${o.title || ''}`,
                            onClick: () => openReply(o),
                          }, '回复'),
                          o.tier === 3 ? h('button', {
                            type: 'button', className: 'wcp-btn sm',
                            disabled: anyBusy,
                            'aria-label': `重发提醒：${o.title || ''}`,
                            onClick: () => { void resendNotice(o); },
                          }, itemBusy && busy.action === 'resend' ? '发送中…' : '重发提醒') : null)),
                      replyOpen ? h('form', { className: 'wcp-reply-box', onSubmit: (e) => { void submitReply(e, o); } },
                        h('label', { htmlFor: `wcp-opinion-reply-${o.id}` }, '回复鲸小汐（仅主人可见的回复记录）'),
                        h('textarea', {
                          id: `wcp-opinion-reply-${o.id}`,
                          value: replyText,
                          maxLength: 2000,
                          placeholder: '写下给鲸小汐的回复…',
                          disabled: itemBusy && busy.action === 'reply',
                          onChange: (e) => { setReplyText(e.target.value); if (replyError) setReplyError(''); },
                        }),
                        replyError ? h('div', { className: 'wcp-notice err', role: 'alert' }, replyError) : null,
                        h('div', { className: 'wcp-reply-actions' },
                          h('span', { className: 'wcp-reply-count' }, `${replyText.length} / 2000`),
                          h('button', { type: 'button', className: 'wcp-btn sm', disabled: itemBusy && busy.action === 'reply', onClick: () => { setReplyingId(''); setReplyText(''); setReplyError(''); } }, '取消'),
                          h('button', { type: 'submit', className: 'wcp-btn sm primary', disabled: anyBusy || !replyText.trim() }, itemBusy && busy.action === 'reply' ? '保存中…' : '保存回复'))): null);
                  })),
          items.length > 0 && loadedCount < total ? h('div', { className: 'wcp-more' },
            h('button', { type: 'button', className: 'wcp-btn', disabled: loadingMore || !!busy, onClick: () => { void load(true); } }, loadingMore ? '加载中…' : `加载更多（还剩 ${Math.max(0, total - loadedCount)} 条）`)) : null));
    }

    function DiaryPage() {
      const [dates, setDates] = useState([]);
      const [total, setTotal] = useState(0);
      const [loadingList, setLoadingList] = useState(true);
      const [listError, setListError] = useState('');
      const [selected, setSelected] = useState(null);
      const [doc, setDoc] = useState(null);
      const [loadingDoc, setLoadingDoc] = useState(false);
      const [docError, setDocError] = useState('');
      const listReqRef = useRef(0);
      const docReqRef = useRef(0);
      const loadList = async () => {
        const reqId = ++listReqRef.current;
        setLoadingList(true); setListError('');
        try {
          const res = await api('/diary');
          if (reqId !== listReqRef.current) return;
          const next = Array.isArray(res.items) ? res.items : [];
          setDates(next); setTotal(Number(res.total) || next.length);
          setSelected((prev) => (prev && next.some((d) => d.date === prev) ? prev : (next[0]?.date || null)));
          if (!next.length) { docReqRef.current += 1; setDoc(null); setDocError(''); setLoadingDoc(false); }
        } catch (e) {
          if (reqId !== listReqRef.current) return;
          setListError(panelErrorText(e));
        } finally {
          if (reqId === listReqRef.current) setLoadingList(false);
        }
      };
      const loadDoc = async (date) => {
        if (!date) { setDoc(null); return; }
        const reqId = ++docReqRef.current;
        setLoadingDoc(true); setDocError(''); setDoc(null);
        try {
          const res = await api(`/diary/item?date=${encodeURIComponent(date)}`);
          if (reqId !== docReqRef.current) return;
          setDoc(res);
        } catch (e) {
          if (reqId !== docReqRef.current) return;
          setDocError(panelErrorText(e));
        } finally {
          if (reqId === docReqRef.current) setLoadingDoc(false);
        }
      };
      useEffect(() => { void loadList(); return () => { listReqRef.current += 1; docReqRef.current += 1; }; }, []);
      useEffect(() => { if (selected) void loadDoc(selected); }, [selected]);
      const content = doc && typeof doc.content === 'string' ? doc.content : '';
      const chars = doc && Number.isFinite(Number(doc.chars)) ? Number(doc.chars) : [...content].length;
      return h('div', { className: 'wcp-page', 'aria-busy': (loadingList || loadingDoc) ? 'true' : 'false' },
        h('style', null, PANEL_CSS),
        h('div', { className: 'wcp-wrap' },
          h(PanelHead, {
            title: '小汐日记', refreshing: loadingList,
            subtitle: '只读查看鲸小汐每天写下的日记；内容直接来自本地日记文件，这里没有编辑或重新生成操作。',
            onRefresh: () => { void loadList(); if (selected) void loadDoc(selected); },
          }),
          h('div', { className: 'wcp-summary' },
            h('span', { className: 'wcp-stat' }, '共 ', h('b', null, String(total)), ' 篇'),
            selected ? h('span', { className: 'wcp-stat' }, '当前 ', h('b', null, selected)) : null,
            h('span', { className: 'wcp-badge idle' }, '只读')),
          listError && dates.length > 0 ? h('div', { className: 'wcp-notice err', role: 'alert' }, `日记目录刷新失败：${listError}，当前显示的是上次结果。`) : null,
          loadingList && dates.length === 0 ? h(PanelState, null, '正在加载日记目录…')
            : listError && dates.length === 0 ? h(PanelState, { error: true, onRetry: () => { void loadList(); } }, `加载日记目录失败：${listError}`)
              : dates.length === 0 ? h(PanelState, null, '还没有日记。')
                : h('div', { className: 'wcp-diary-layout' },
                  h('nav', { className: 'wcp-diary-list', 'aria-label': '日记日期' },
                    dates.map((d) => h('button', {
                      key: d.date, type: 'button', className: `wcp-diary-item${d.date === selected ? ' on' : ''}`,
                      'aria-current': d.date === selected ? 'page' : undefined,
                      onClick: () => { if (d.date !== selected) setSelected(d.date); },
                    }, h('span', null, d.date), h('small', null, d.bytes >= 1024 ? `${(d.bytes / 1024).toFixed(1)} KB` : `${d.bytes} B`)))),
                  h('section', { className: 'wcp-diary-reader', 'aria-live': 'polite' },
                    !selected ? h(PanelState, null, '请选择一篇日记')
                      : loadingDoc ? h(PanelState, null, '正在读取日记…')
                        : docError ? h(PanelState, { error: true, onRetry: () => { void loadDoc(selected); } }, `读取日记失败：${docError}`)
                          : doc ? h(React.Fragment, null,
                            h('div', { className: 'wcp-diary-head' },
                              h('h2', null, doc.date || selected),
                              h('span', null, `${chars} 字${doc.mtimeMs ? ` · 更新于 ${panelTime(doc.mtimeMs)}` : ''}`)),
                            content ? h('div', { className: 'wcp-diary-text' }, content) : h(PanelState, null, '这一天写的是空日记。'))
                            : null))));
    }

    function ReportsPage() {
      const PAGE_SIZE = 50;
      const [items, setItems] = useState([]);
      const [total, setTotal] = useState(0);
      const [unread, setUnread] = useState(0);
      const [stats, setStats] = useState({ total: 0, unread: 0, groups: { comment: 0, dynamic: 0, other: 0 } });
      const [loading, setLoading] = useState(true);
      const [loadingMore, setLoadingMore] = useState(false);
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');
      const [queryInput, setQueryInput] = useState('');
      const [appliedQuery, setAppliedQuery] = useState('');
      const [group, setGroup] = useState('all');
      const [unreadOnly, setUnreadOnly] = useState(false);
      const [busy, setBusy] = useState('');
      const reqRef = useRef(0);
      const filtersRef = useRef({});
      filtersRef.current = { group, unreadOnly, appliedQuery };

      const load = async (append = false) => {
        const reqId = ++reqRef.current;
        if (append) setLoadingMore(true); else setLoading(true);
        setError('');
        try {
          const f = filtersRef.current;
          const params = new URLSearchParams();
          params.set('limit', String(PAGE_SIZE));
          params.set('offset', String(append ? items.length : 0));
          if (f.group && f.group !== 'all') params.set('group', f.group);
          if (f.unreadOnly) params.set('unread', '1');
          if (f.appliedQuery) params.set('q', f.appliedQuery);
          const res = await api(`/reports?${params.toString()}`);
          if (reqId !== reqRef.current) return;
          const next = Array.isArray(res.items) ? res.items : [];
          setItems((prev) => {
            if (!append) return next;
            const seen = new Set(prev.map((x) => x.id));
            return [...prev, ...next.filter((x) => !seen.has(x.id))];
          });
          setTotal(Number(res.total) || 0);
          setUnread(Number(res.unread) || 0);
          setStats(res.stats || { total: 0, unread: 0, groups: { comment: 0, dynamic: 0, other: 0 } });
        } catch (e) {
          if (reqId !== reqRef.current) return;
          setError(panelErrorText(e));
        } finally {
          if (reqId === reqRef.current) { setLoading(false); setLoadingMore(false); }
        }
      };
      const loadRef = useRef(null);
      loadRef.current = load;

      useEffect(() => {
        void load(false);
        return () => { reqRef.current += 1; };
      }, [group, unreadOnly, appliedQuery]);

      useEffect(() => {
        const onFocus = () => { void loadRef.current?.(false); };
        window.addEventListener('focus', onFocus);
        return () => window.removeEventListener('focus', onFocus);
      }, []);

      const notifyChanged = () => {
        try { window.dispatchEvent(new Event('whale-core:reports-changed')); } catch {}
      };
      const markRead = async (id) => {
        if (!id || busy) return;
        setBusy(`read:${id}`); setNotice(''); setError('');
        try {
          await api('/reports/read', { method: 'POST', body: { id } });
          setNotice('已标为已读');
          notifyChanged();
          await load(false);
        } catch (e) {
          setError(panelErrorText(e));
        } finally {
          setBusy('');
        }
      };
      const markAllRead = async () => {
        if (busy || unread <= 0) return;
        setBusy('all'); setNotice(''); setError('');
        try {
          const res = await api('/reports/read', { method: 'POST', body: { all: true } });
          setNotice(`已把 ${Number(res.changed) || 0} 条报备标为已读`);
          notifyChanged();
          await load(false);
        } catch (e) {
          setError(panelErrorText(e));
        } finally {
          setBusy('');
        }
      };

      const groups = stats.groups || {};
      return h('div', { className: 'wcp-page', 'aria-busy': loading ? 'true' : 'false' },
        h('style', null, PANEL_CSS),
        h('div', { className: 'wcp-wrap' },
          h(PanelHead, {
            title: '小汐报备', refreshing: loading,
            subtitle: '鲸小汐在 B 站发出的评论、回复、动态和其他报备都收在这里，不再往 QQ 刷报备消息。评分超过推荐线时向主人的 QQ 推荐保持不变。',
            onRefresh: () => { void load(false); },
          }),
          h('div', { className: 'wcp-summary' },
            h('span', { className: 'wcp-stat' }, '共 ', h('b', null, String(stats.total ?? total)), ' 条'),
            h('span', { className: 'wcp-stat' }, '未读 ', h('b', null, String(unread))),
            h('span', { className: 'wcp-stat' }, '评论 ', h('b', null, String(groups.comment || 0))),
            h('span', { className: 'wcp-stat' }, '动态 ', h('b', null, String(groups.dynamic || 0))),
            h('span', { className: 'wcp-stat' }, '其他 ', h('b', null, String(groups.other || 0))),
            h('span', { className: 'wcp-badge idle' }, '仅本机可见')),
          h('div', { className: 'wcp-toolbar' },
            h('form', {
              className: 'wcp-search',
              onSubmit: (e) => { e.preventDefault(); setAppliedQuery(queryInput.trim()); },
            },
              h('input', {
                className: 'wcp-input', type: 'search', value: queryInput, 'aria-label': '搜索报备',
                placeholder: '搜索标题、正文、BV、rpid…',
                onChange: (e) => setQueryInput(e.target.value),
              }),
              h('button', { type: 'submit', className: 'wcp-btn' }, '搜索'),
              (queryInput || appliedQuery) ? h('button', {
                type: 'button', className: 'wcp-btn ghost',
                onClick: () => { setQueryInput(''); setAppliedQuery(''); },
              }, '清空') : null),
            h('select', {
              className: 'wcp-select', 'aria-label': '报备类型', value: group,
              onChange: (e) => setGroup(e.target.value),
            },
              h('option', { value: 'all' }, '全部类型'),
              h('option', { value: 'comment' }, '评论与回复'),
              h('option', { value: 'dynamic' }, '动态'),
              h('option', { value: 'other' }, '其他')),
            h('label', { className: 'wcp-check' },
              h('input', { type: 'checkbox', checked: unreadOnly, onChange: (e) => setUnreadOnly(e.target.checked) }),
              '只看未读'),
            h('button', {
              type: 'button', className: 'wcp-btn', disabled: !!busy || unread <= 0,
              onClick: () => { void markAllRead(); },
            }, busy === 'all' ? '处理中…' : '全部已读')),
          notice ? h('div', { className: 'wcp-notice ok', role: 'status' }, notice) : null,
          error && items.length > 0 ? h('div', { className: 'wcp-notice err', role: 'alert' }, `报备刷新失败：${error}，当前显示的是上次结果。`) : null,
          loading && items.length === 0 ? h(PanelState, null, '正在加载报备…')
            : error && items.length === 0 ? h(PanelState, { error: true, onRetry: () => { void load(false); } }, `加载报备失败：${error}`)
              : items.length === 0 ? h(PanelState, null, (appliedQuery || group !== 'all' || unreadOnly) ? '没有符合筛选条件的报备。' : '还没有报备。')
                : h(React.Fragment, null,
                  h('div', { className: 'wcp-list' },
                    items.map((it) => {
                      const link = reportLink(it);
                      const kindLabel = REPORT_KIND_LABELS[it.kind] || it.kind || '其他';
                      const isBusy = busy === `read:${it.id}`;
                      return h('article', { key: it.id, className: 'wcp-card' },
                        h('div', { className: 'wcp-card-top' },
                          h('h2', { className: 'wcp-card-title' }, it.title || '小汐报备'),
                          h('div', { className: 'wcp-badges' },
                            h('span', { className: `wcp-badge ${it.read ? 'idle' : 'brand'}` }, it.read ? '已读' : '未读'),
                            h('span', { className: 'wcp-badge' }, kindLabel))),
                        h('p', { className: 'wcp-card-content' }, it.text || ''),
                        h('div', { className: 'wcp-card-bottom' },
                          h('div', { className: 'wcp-meta' },
                            h('span', null, panelTime(it.at)),
                            it.bvid ? h('span', null, it.bvid) : null,
                            it.rpid ? h('span', null, `评论编号 ${it.rpid}`) : null,
                            it.dynId ? h('span', null, `动态编号 ${it.dynId}`) : null,
                            link ? h('a', { className: 'wcp-link', href: link, target: '_blank', rel: 'noopener noreferrer' }, '打开 B 站') : null),
                          !it.read ? h('button', {
                            type: 'button', className: 'wcp-btn sm', disabled: !!busy,
                            onClick: () => { void markRead(it.id); },
                          }, isBusy ? '处理中…' : '标为已读') : null));
                    })),
                  items.length < total ? h('div', { className: 'wcp-more' },
                    h('button', {
                      type: 'button', className: 'wcp-btn', disabled: loadingMore || loading,
                      onClick: () => { void load(true); },
                    }, loadingMore ? '加载中…' : `加载更多（还剩 ${Math.max(0, total - items.length)} 条）`)) : null)));
    }

    // ── 小汐表情包库（本地表情 + QQ 收藏同步，混合目录）───────────────────
    const STICKERS_CSS = `
.wcs-grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(250px, 1fr)); gap:12px; align-items:start; }
.wcs-card { display:flex; flex-direction:column; gap:8px; padding:12px; border:1px solid var(--dsw-alias-border-l1); border-radius:12px; background:var(--dsw-alias-bg-layer-1); min-width:0; }
.wcs-card:hover { border-color:var(--dsw-alias-border-l2); }
.wcs-card.disabled { opacity:.7; }
.wcs-thumbwrap { height:186px; display:flex; align-items:center; justify-content:center; border-radius:9px; background:var(--dsw-alias-bg-layer-2); overflow:hidden; }
.wcs-thumb { max-width:100%; max-height:100%; width:auto; height:auto; object-fit:contain; display:block; }
.wcs-cardtop { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
.wcs-no { font-weight:650; font-size:13px; font-variant-numeric:tabular-nums; color:var(--dsw-alias-label-primary); }
.wcs-desc { font-size:13px; font-weight:600; line-height:1.5; overflow-wrap:anywhere; }
.wcs-line { font-size:12px; line-height:1.6; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; display:-webkit-box; -webkit-line-clamp:3; -webkit-box-orient:vertical; overflow:hidden; }
.wcs-line b { color:var(--dsw-alias-label-primary); font-weight:600; }
.wcs-line.full { display:block; overflow-wrap:anywhere; }
.wcs-kws { display:flex; flex-wrap:wrap; gap:4px; }
.wcs-kw { display:inline-flex; padding:1px 7px; border-radius:999px; background:var(--dsw-alias-bg-layer-2); border:1px solid var(--dsw-alias-border-l1); color:var(--dsw-alias-label-secondary); font-size:11px; line-height:1.6; }
.wcs-meta { font-size:11.5px; color:var(--dsw-alias-label-secondary); }
.wcs-actions { display:flex; gap:6px; margin-top:2px; }
.wcs-advanced { display:flex; flex-direction:column; gap:12px; padding:14px 16px; border:1px solid var(--dsw-alias-border-l1); border-radius:12px; background:var(--dsw-alias-bg-layer-2); }
.wcs-advanced-head { display:flex; flex-direction:column; gap:2px; }
.wcs-advanced-head b { font-size:14px; }
.wcs-modal-backdrop { position:fixed; inset:0; z-index:3000; background:rgba(0,0,0,.48); display:flex; align-items:flex-start; justify-content:center; padding:44px 16px; overflow:auto; }
.wcs-modal { width:min(660px, 100%); display:flex; flex-direction:column; gap:11px; padding:18px 20px; border-radius:14px; border:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); box-shadow:0 14px 48px rgba(0,0,0,.35); }
.wcs-modal h2 { margin:0; font-size:17px; font-weight:650; }
.wcs-modal-sub { font-size:12px; color:var(--dsw-alias-label-secondary); margin-top:-5px; line-height:1.55; }
.wcs-field { display:flex; flex-direction:column; gap:4px; min-width:0; }
.wcs-field > label { font-size:12px; font-weight:600; color:var(--dsw-alias-label-secondary); }
.wcs-modal .wcp-textarea { width:100%; min-height:58px; resize:vertical; line-height:1.55; }
.wcs-two { display:grid; grid-template-columns:1fr 1fr; gap:10px; }
.wcs-modal-actions { display:flex; justify-content:flex-end; gap:8px; flex-wrap:wrap; padding-top:4px; }
.wcs-modal-preview { max-height:170px; max-width:100%; object-fit:contain; align-self:flex-start; border-radius:8px; background:var(--dsw-alias-bg-layer-2); }
.wcs-filehint { font-size:12px; color:var(--dsw-alias-label-secondary); }
@media (max-width:640px){ .wcs-two { grid-template-columns:1fr; } }
`;

    function StickerFormModal({ mode, item, emotions, onClose, onSaved }) {
      const isEdit = mode === 'edit';
      const it = item || {};
      const [shortDesc, setShortDesc] = useState(isEdit ? String(it.desc || '') : '');
      const [emotion, setEmotion] = useState(isEdit ? String(it.emotion || 'neutral') : 'neutral');
      const [emotionAlt, setEmotionAlt] = useState(isEdit ? (it.emotionAlt || []).join(', ') : '');
      const [content, setContent] = useState(isEdit ? String(it.content || '') : '');
      const [localNote, setLocalNote] = useState(isEdit ? String(it.localNote || '') : '');
      const [usage, setUsage] = useState(isEdit ? String(it.usage || '') : '');
      const [kws, setKws] = useState(isEdit ? (it.keywords || []).join(', ') : '');
      const [tags, setTags] = useState(isEdit ? (it.tags || []).join(', ') : '');
      const [enabled, setEnabled] = useState(isEdit ? it.enabled !== false : true);
      const [dataUrl, setDataUrl] = useState('');
      const [fileName, setFileName] = useState('');
      const [saving, setSaving] = useState(false);
      const [error, setError] = useState('');
      const fileRef = useRef(null);

      const close = () => { if (!saving) onClose(); };
      const onPickFile = (e) => {
        const f = e.target.files && e.target.files[0];
        if (!f) return;
        if (!/^image\//.test(String(f.type || ''))) { setError('只能选择图片文件（PNG / JPEG / GIF / WebP）'); return; }
        const rd = new FileReader();
        rd.onload = () => { setDataUrl(String(rd.result || '')); setFileName(f.name || ''); setError(''); };
        rd.onerror = () => setError('读取图片失败');
        rd.readAsDataURL(f);
      };
      const submit = async () => {
        if (saving) return;
        setSaving(true); setError('');
        try {
          if (isEdit) {
            const patch = { desc: shortDesc.trim(), localNote: localNote.trim(), content: content.trim(), usage: usage.trim(), keywords: kws.trim(), tags: tags.trim(), emotion, emotionAlt: emotionAlt.trim(), enabled };
            const res = await api('/stickers/update', { method: 'POST', body: { id: it.id, patch } });
            onSaved(res.message || '已保存');
          } else {
            if (!dataUrl) { setError('请先选择要增添的图片'); setSaving(false); return; }
            const res = await api('/stickers/add', { method: 'POST', body: { dataUrl, desc: shortDesc.trim(), localNote: localNote.trim(), content: content.trim(), usage: usage.trim(), keywords: kws.trim(), tags: tags.trim(), emotion, emotionAlt: emotionAlt.trim() } });
            onSaved(res.message || '已增添');
          }
        } catch (e) { setError(panelErrorText(e)); }
        finally { setSaving(false); }
      };

      const emotionOptions = emotions && emotions.length ? emotions : [{ key: 'neutral', label: '平淡' }];
      return h('div', {
        className: 'wcs-modal-backdrop', role: 'presentation',
        onMouseDown: (e) => { if (e.target === e.currentTarget) close(); },
      },
        h('div', { className: 'wcs-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': isEdit ? '编辑表情' : '增添表情' },
          h('h2', null, isEdit ? `编辑 ${it.ref || it.id}` : '增添表情'),
          isEdit ? h('div', { className: 'wcs-modal-sub' }, it.source === 'qq'
            ? 'QQ 收藏同步来的表情：修改只写本地注释；QQ 官方备注（短备注）下次同步可能被 QQ 侧覆盖。'
            : '本地表情：修改直接写本地表情库。') : null,
          !isEdit
            ? h('div', { className: 'wcs-field' },
              h('label', null, '图片文件（PNG / JPEG / GIF / WebP）'),
              h('input', { ref: fileRef, type: 'file', accept: 'image/png,image/jpeg,image/gif,image/webp', onChange: onPickFile }),
              fileName ? h('span', { className: 'wcs-filehint' }, `已选择：${fileName}`) : null,
              dataUrl ? h('img', { className: 'wcs-modal-preview', src: dataUrl, alt: '预览' }) : null)
            : (it.imageUrl ? h('img', { className: 'wcs-modal-preview', src: it.imageUrl, alt: it.desc || it.ref }) : null),
          h('div', { className: 'wcs-two' },
            h('div', { className: 'wcs-field' },
              h('label', null, '短备注 desc（QQ 备注/显示名）'),
              h('input', { className: 'wcp-input', value: shortDesc, maxLength: 200, onChange: (e) => setShortDesc(e.target.value) })),
            h('div', { className: 'wcs-field' },
              h('label', null, '主情绪'),
              h('select', { className: 'wcp-select', value: emotion, onChange: (e) => setEmotion(e.target.value) },
                emotionOptions.map((em) => h('option', { key: em.key, value: em.key }, `${em.label}（${em.key}）`))))),
          h('div', { className: 'wcs-field' },
            h('label', null, '副情绪（最多 2 个，逗号分隔，可写中文名或英文 key）'),
            h('input', { className: 'wcp-input', value: emotionAlt, placeholder: '例：cute, shy', onChange: (e) => setEmotionAlt(e.target.value) })),
          h('div', { className: 'wcs-field' },
            h('label', null, '内容描述 content（画面 / 含义）'),
            h('textarea', { className: 'wcp-textarea', value: content, onChange: (e) => setContent(e.target.value) })),
          h('div', { className: 'wcs-field' },
            h('label', null, '本地注释 localNote（什么时候用、怎么用）'),
            h('textarea', { className: 'wcp-textarea', value: localNote, onChange: (e) => setLocalNote(e.target.value) })),
          h('div', { className: 'wcs-field' },
            h('label', null, '用法提示 usage'),
            h('input', { className: 'wcp-input', value: usage, onChange: (e) => setUsage(e.target.value) })),
          h('div', { className: 'wcs-two' },
            h('div', { className: 'wcs-field' },
              h('label', null, '关键词（逗号分隔，最多 8 个）'),
              h('input', { className: 'wcp-input', value: kws, onChange: (e) => setKws(e.target.value) })),
            h('div', { className: 'wcs-field' },
              h('label', null, '标签（逗号分隔，最多 20 个）'),
              h('input', { className: 'wcp-input', value: tags, onChange: (e) => setTags(e.target.value) }))),
          isEdit ? h('label', { className: 'wcp-check' },
            h('input', { type: 'checkbox', checked: enabled, onChange: (e) => setEnabled(e.target.checked) }),
            '启用（取消勾选后她不会选到这张）') : null,
          error ? h('div', { className: 'wcp-notice err', role: 'alert' }, error) : null,
          h('div', { className: 'wcs-modal-actions' },
            h('button', { type: 'button', className: 'wcp-btn', disabled: saving, onClick: close }, '取消'),
            h('button', { type: 'button', className: 'wcp-btn primary', disabled: saving, onClick: () => { void submit(); } }, saving ? '保存中…' : (isEdit ? '保存修改' : '增添到表情库')))));
    }

    function StickersPage() {
      const PAGE_SIZE = 60;
      const [items, setItems] = useState([]);
      const [total, setTotal] = useState(0);
      const [stats, setStats] = useState({ total: 0, local: 0, qq: 0, disabled: 0 });
      const [emotions, setEmotions] = useState([]);
      const [loading, setLoading] = useState(true);
      const [loadingMore, setLoadingMore] = useState(false);
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');
      const [queryInput, setQueryInput] = useState('');
      const [appliedQuery, setAppliedQuery] = useState('');
      const [emotionFilter, setEmotionFilter] = useState('');
      const [sourceFilter, setSourceFilter] = useState('');
      const [busy, setBusy] = useState('');
      const [editing, setEditing] = useState(null);
      const [adding, setAdding] = useState(false);
      const [advancedOpen, setAdvancedOpen] = useState(false);
      const reqRef = useRef(0);
      const filtersRef = useRef({});
      filtersRef.current = { appliedQuery, emotionFilter, sourceFilter };
      const itemsRef = useRef(items);
      itemsRef.current = items;

      const load = async (append = false) => {
        const reqId = ++reqRef.current;
        if (append) setLoadingMore(true); else setLoading(true);
        setError('');
        try {
          const f = filtersRef.current;
          const params = new URLSearchParams();
          params.set('limit', String(PAGE_SIZE));
          params.set('offset', String(append ? itemsRef.current.length : 0));
          if (f.appliedQuery) params.set('q', f.appliedQuery);
          if (f.emotionFilter) params.set('emotion', f.emotionFilter);
          if (f.sourceFilter) params.set('source', f.sourceFilter);
          const res = await api(`/stickers?${params.toString()}`);
          if (reqId !== reqRef.current) return;
          const next = Array.isArray(res.items) ? res.items : [];
          setItems((prev) => {
            if (!append) return next;
            const seen = new Set(prev.map((x) => x.id));
            return [...prev, ...next.filter((x) => !seen.has(x.id))];
          });
          setTotal(Number(res.total) || 0);
          setStats(res.stats || { total: 0, local: 0, qq: 0, disabled: 0 });
          if (Array.isArray(res.emotions) && res.emotions.length) setEmotions(res.emotions);
        } catch (e) {
          if (reqId !== reqRef.current) return;
          setError(panelErrorText(e));
        } finally {
          if (reqId === reqRef.current) { setLoading(false); setLoadingMore(false); }
        }
      };
      const loadRef = useRef(null);
      loadRef.current = load;

      useEffect(() => {
        void load(false);
        return () => { reqRef.current += 1; };
      }, [appliedQuery, emotionFilter, sourceFilter]);

      useEffect(() => {
        const onFocus = () => { void loadRef.current?.(false); };
        window.addEventListener('focus', onFocus);
        return () => window.removeEventListener('focus', onFocus);
      }, []);

      const notifyChanged = () => { try { window.dispatchEvent(new Event('whale-core:stickers-changed')); } catch {} };
      const onSaved = async (msg) => {
        setEditing(null); setAdding(false); setNotice(msg || '已保存'); notifyChanged();
        await load(false);
      };
      const doSync = async () => {
        if (busy) return;
        setBusy('sync'); setNotice(''); setError('');
        try {
          const res = await api('/stickers/sync', { method: 'POST' });
          setNotice(res.message || 'QQ 收藏同步完成'); notifyChanged();
          await load(false);
        } catch (e) { setError(panelErrorText(e)); }
        finally { setBusy(''); }
      };
      const removeItem = async (it) => {
        if (busy) return;
        let msg = `确定删除 ${it.ref || it.id}「${it.desc || it.content || '这张表情'}」吗？`;
        if (it.source === 'qq') msg += '\n它会同时从 QQ 收藏夹删除。';
        else msg += '\n本地图片文件也会一起删除。';
        if (!window.confirm(msg)) return;
        setBusy(`del:${it.id}`); setNotice(''); setError('');
        try {
          const res = await api('/stickers/delete', { method: 'POST', body: { id: it.id } });
          setNotice(res.message || '已删除'); notifyChanged();
          await load(false);
        } catch (e) { setError(panelErrorText(e)); }
        finally { setBusy(''); }
      };
      const emoLabel = (k) => { const hit = emotions.find((x) => x.key === k); return hit ? hit.label : String(k || ''); };

      return h('div', { className: 'wcp-page', 'aria-busy': loading ? 'true' : 'false' },
        h('style', null, PANEL_CSS + STICKERS_CSS + STICKER_DEBUG_CSS),
        h('div', { className: 'wcp-wrap' },
          h(PanelHead, {
            title: '小汐表情包库', refreshing: loading,
            subtitle: '本地表情和 QQ 收藏同步来的表情都在这里：可看图、查注释，手动修改、删除或增添。改动实时写入本地表情库。',
            onRefresh: () => { void load(false); },
          }),
          h('div', { className: 'wcp-summary' },
            h('span', { className: 'wcp-stat' }, '共 ', h('b', null, String(stats.total ?? total)), ' 张'),
            h('span', { className: 'wcp-stat' }, '本地 ', h('b', null, String(stats.local || 0))),
            h('span', { className: 'wcp-stat' }, 'QQ 收藏 ', h('b', null, String(stats.qq || 0))),
            h('span', { className: 'wcp-stat' }, '已停用 ', h('b', null, String(stats.disabled || 0))),
            h('span', { className: 'wcp-badge idle' }, '仅本机可见')),
          h('div', { className: 'wcp-toolbar' },
            h('form', {
              className: 'wcp-search',
              onSubmit: (e) => { e.preventDefault(); setAppliedQuery(queryInput.trim()); },
            },
              h('input', {
                className: 'wcp-input', type: 'search', value: queryInput, 'aria-label': '搜索表情',
                placeholder: '搜索编号、备注、内容、注释、关键词…',
                onChange: (e) => setQueryInput(e.target.value),
              }),
              h('button', { type: 'submit', className: 'wcp-btn' }, '搜索'),
              (queryInput || appliedQuery) ? h('button', {
                type: 'button', className: 'wcp-btn ghost',
                onClick: () => { setQueryInput(''); setAppliedQuery(''); },
              }, '清空') : null),
            h('select', {
              className: 'wcp-select', 'aria-label': '按情绪筛选', value: emotionFilter,
              onChange: (e) => setEmotionFilter(e.target.value),
            },
              h('option', { value: '' }, '全部情绪'),
              emotions.map((em) => h('option', { key: em.key, value: em.key }, em.label))),
            h('select', {
              className: 'wcp-select', 'aria-label': '按来源筛选', value: sourceFilter,
              onChange: (e) => setSourceFilter(e.target.value),
            },
              h('option', { value: '' }, '全部来源'),
              h('option', { value: 'local' }, '本地表情'),
              h('option', { value: 'qq' }, 'QQ 收藏')),
            h('button', { type: 'button', className: 'wcp-btn', disabled: !!busy, onClick: () => { void doSync(); } }, busy === 'sync' ? '同步中…' : '同步 QQ 收藏'),
            h('button', { type: 'button', className: 'wcp-btn primary', onClick: () => { setAdding(true); setEditing(null); } }, '＋ 增添表情'),
            h('button', { type: 'button', className: 'wcp-btn', 'aria-expanded': advancedOpen, onClick: () => setAdvancedOpen((v) => !v) }, advancedOpen ? '收起高级设置' : '高级设置')),
          notice ? h('div', { className: 'wcp-notice ok', role: 'status' }, notice) : null,
          error && items.length > 0 ? h('div', { className: 'wcp-notice err', role: 'alert' }, `操作失败：${error}`) : null,
          advancedOpen ? h('div', { className: 'wcs-advanced' },
            h('div', { className: 'wcs-advanced-head' },
              h('b', null, '高级设置 · 表情匹配调试'),
              h('span', { className: 'wcs-meta' }, '调试用：查看每次匹配的哈希值、bge 语义分与各分项，重建语义索引，查看/调整各会话的表情节奏策略。普通使用不需要动这里。')),
            h(StickerDebugPanel)) : null,
          loading && items.length === 0 ? h(PanelState, null, '正在加载表情包…')
            : error && items.length === 0 ? h(PanelState, { error: true, onRetry: () => { void load(false); } }, `加载表情包失败：${error}`)
              : items.length === 0 ? h(PanelState, null, (appliedQuery || emotionFilter || sourceFilter) ? '没有符合筛选条件的表情。' : '表情库还是空的，点「增添表情」或「同步 QQ 收藏」吧。')
                : h(React.Fragment, null,
                  h('div', { className: 'wcs-grid' },
                    items.map((it) => {
                      const isBusy = busy === `del:${it.id}`;
                      return h('article', { key: it.id, className: `wcs-card${it.enabled ? '' : ' disabled'}` },
                        h('div', { className: 'wcs-thumbwrap' },
                          h('img', { className: 'wcs-thumb', src: it.imageUrl, alt: it.desc || it.ref, loading: 'lazy' })),
                        h('div', { className: 'wcs-cardtop' },
                          h('span', { className: 'wcs-no' }, it.ref || it.id),
                          h('span', { className: `wcp-badge ${it.source === 'qq' ? 'brand' : 'ok'}` }, it.source === 'qq' ? 'QQ 收藏' : '本地'),
                          it.enabled ? null : h('span', { className: 'wcp-badge warn' }, '已停用'),
                          it.useCount ? h('span', { className: 'wcs-meta' }, `用过 ${it.useCount} 次`) : null),
                        h('div', { className: 'wcs-desc' }, it.desc || it.id),
                        h('div', { className: 'wcs-meta' }, `情绪：${it.emotionLabel || emoLabel(it.emotion)}${(it.emotionAlt || []).length ? ' · 副：' + (it.emotionAlt || []).map(emoLabel).join(' / ') : ''}`),
                        h('div', { className: 'wcs-line', title: it.content || '' }, h('b', null, '内容 '), it.content || '—'),
                        h('div', { className: 'wcs-line', title: it.localNote || '' }, h('b', null, '注释 '), it.localNote || '（还没有注释，点编辑补一条）'),
                        (it.keywords || []).length ? h('div', { className: 'wcs-kws' },
                          (it.keywords || []).slice(0, 8).map((k, i) => h('span', { key: `${it.id}-kw-${i}`, className: 'wcs-kw' }, k))) : null,
                        h('div', { className: 'wcs-actions' },
                          h('button', { type: 'button', className: 'wcp-btn sm', onClick: () => { setEditing(it); setAdding(false); } }, '编辑'),
                          h('button', { type: 'button', className: 'wcp-btn sm danger', disabled: !!busy, onClick: () => { void removeItem(it); } }, isBusy ? '删除中…' : '删除')));
                    })),
                  items.length < total ? h('div', { className: 'wcp-more' },
                    h('button', {
                      type: 'button', className: 'wcp-btn', disabled: loadingMore || loading,
                      onClick: () => { void load(true); },
                    }, loadingMore ? '加载中…' : `加载更多（还剩 ${Math.max(0, total - items.length)} 条）`)) : null),
          editing ? h(StickerFormModal, { mode: 'edit', item: editing, emotions, onClose: () => setEditing(null), onSaved }) : null,
          adding ? h(StickerFormModal, { mode: 'add', item: null, emotions, onClose: () => setAdding(false), onSaved }) : null));
    }

    // ── 小汐表情调试（哈希 + bge 语义 + 打分分解 + 节奏/策略）─────────────────
    const STICKER_DEBUG_CSS = `
.wsd-stack { display:flex; flex-direction:column; gap:12px; }
.wsd-card { border:1px solid var(--dsw-alias-border-l1); border-radius:12px; background:var(--dsw-alias-bg-layer-1); padding:14px 16px; display:flex; flex-direction:column; gap:10px; min-width:0; }
.wsd-cardhead { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.wsd-cardhead b { font-size:14px; }
.wsd-meta { font-size:12px; color:var(--dsw-alias-label-secondary); line-height:1.6; overflow-wrap:anywhere; }
.wsd-hint { font-size:12px; color:var(--dsw-alias-label-secondary); line-height:1.6; }
.wsd-row { display:flex; gap:8px; flex-wrap:wrap; align-items:center; }
.wsd-textarea { width:100%; min-height:66px; resize:vertical; }
.wsd-chips { display:flex; gap:5px; flex-wrap:wrap; }
.wsd-chip { display:inline-flex; padding:1px 7px; border-radius:999px; background:var(--dsw-alias-bg-layer-2); border:1px solid var(--dsw-alias-border-l1); font-size:11.5px; color:var(--dsw-alias-label-secondary); line-height:1.6; }
.wsd-code { font-family:ui-monospace, Consolas, monospace; font-size:12px; }
.wsd-cand { display:grid; grid-template-columns:84px minmax(0,1fr); gap:12px; border:1px solid var(--dsw-alias-border-l1); border-radius:12px; padding:12px; background:var(--dsw-alias-bg-layer-1); }
.wsd-cand.strong { border-color:color-mix(in srgb, var(--dsw-alias-state-success-primary) 45%, var(--dsw-alias-border-l1)); }
.wsd-thumb { width:84px; height:84px; object-fit:contain; border-radius:8px; background:var(--dsw-alias-bg-layer-2); }
.wsd-scores { display:grid; grid-template-columns:repeat(auto-fit, minmax(110px, 1fr)); gap:6px; margin-top:6px; }
.wsd-score { padding:6px 8px; border-radius:8px; background:var(--dsw-alias-bg-layer-2); display:flex; flex-direction:column; gap:1px; }
.wsd-score b { font-size:14px; font-variant-numeric:tabular-nums; }
.wsd-score span { font-size:11px; color:var(--dsw-alias-label-secondary); }
.wsd-pacing { width:100%; border-collapse:collapse; font-size:12px; }
.wsd-pacing th, .wsd-pacing td { text-align:left; padding:6px 6px; border-bottom:1px solid var(--dsw-alias-border-l1); vertical-align:top; overflow-wrap:anywhere; }
.wsd-pacing th { color:var(--dsw-alias-label-secondary); font-weight:600; white-space:nowrap; }
`;

    function StickerDebugPanel() {
      const [text, setText] = useState('');
      const [mode, setMode] = useState('incoming');
      const [maxN, setMaxN] = useState(8);
      const [sceneKey, setSceneKey] = useState('');
      const [data, setData] = useState(null);
      const [loading, setLoading] = useState(true);
      const [busy, setBusy] = useState('');
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');
      const reqRef = useRef(0);

      const fetchDebug = async (t = text, m = mode, n = maxN, sk = sceneKey) => {
        const reqId = ++reqRef.current;
        setLoading(true); setError('');
        try {
          const params = new URLSearchParams();
          params.set('text', t || '');
          params.set('mode', m);
          params.set('max', String(n));
          if (sk) params.set('sceneKey', sk);
          const res = await api(`/stickers/debug?${params.toString()}`);
          if (reqId !== reqRef.current) return;
          setData(res);
        } catch (e) {
          if (reqId !== reqRef.current) return;
          setError(panelErrorText(e));
        } finally {
          if (reqId === reqRef.current) setLoading(false);
        }
      };
      const fetchRef = useRef(null);
      fetchRef.current = fetchDebug;
      useEffect(() => { void fetchRef.current?.('', 'incoming', 8, ''); }, []);

      const run = () => { void fetchDebug(); };
      const rebuild = async () => {
        if (busy) return;
        setBusy('rebuild'); setError(''); setNotice('');
        try {
          const res = await api('/stickers/semantic/rebuild', { method: 'POST' });
          setNotice(res.message || '表情语义索引已重建');
          await fetchDebug();
        } catch (e) { setError(panelErrorText(e)); } finally { setBusy(''); }
      };
      const setPolicy = async (sk, policy) => {
        if (busy) return;
        setBusy(`policy:${sk}`); setError(''); setNotice('');
        try {
          await api('/stickers/policy', { method: 'POST', body: { sceneKey: sk, policy } });
          setNotice(`已更新 ${sk} 表情策略`);
          await fetchDebug();
        } catch (e) { setError(panelErrorText(e)); } finally { setBusy(''); }
      };

      const sem = data?.semantic || {};
      const analysis = data?.analysis || null;
      const candidates = Array.isArray(data?.candidates) ? data.candidates : [];
      const cfgInfo = data?.config || {};
      const pacingAll = data?.pacingAll || null;
      const convs = Array.isArray(pacingAll?.conversations) ? pacingAll.conversations : [];
      const policyLabel = (p) => ({ off: 'off（静默）', optional: 'optional（可选）', encourage: 'encourage（默认鼓励）', required: 'required（必配）' }[p] || p || '—');
      const emoText = (arr) => (arr && arr.length ? arr.map((h) => `${h.label || h.key}${h.weight !== undefined ? ' ' + h.weight : ''}`).join(' / ') : '无');
      const numOr = (v) => (v === null || v === undefined ? '—' : String(v));

      return h('div', { className: 'wsd-stack', 'aria-busy': loading ? 'true' : 'false' },
            notice ? h('div', { className: 'wcp-notice ok', role: 'status' }, notice) : null,
            error ? h('div', { className: 'wcp-notice err', role: 'alert' }, `出错：${error}`) : null,
            h('div', { className: 'wsd-card' },
              h('div', { className: 'wsd-cardhead' },
                h('b', null, 'bge 语义向量索引'),
                h('span', { className: `wcp-badge ${sem.available && sem.indexed > 0 ? 'ok' : 'warn'}` },
                  sem.available ? (sem.indexed > 0 ? '可用' : '待建索引') : '未配置')),
              h('div', { className: 'wsd-meta' },
                `模型 ${sem.model || '—'} · ${sem.dim || '—'} 维 · 已索引 ${Number(sem.indexed) || 0}/${Number(sem.total) || 0} · 待索引 ${Number(sem.pending) || 0}${sem.building ? ' · 构建中…' : ''}`),
              sem.lastError ? h('div', { className: 'wsd-hint' }, `最近错误：${sem.lastError}`) : null,
              h('div', { className: 'wsd-hint' },
                '哈希分 = 128 维本地哈希注意力编码（只看字面/双字重合，不联网）；语义分 = bge-small-zh-v1.5 余弦校准到 0~1；强匹配 = 语义分≥阈值（没有语义向量时才退回哈希内容分）。'),
              h('div', { className: 'wsd-actions' },
                h('button', { type: 'button', className: 'wcp-btn', disabled: !!busy || sem.building || !sem.embedderConfigured, onClick: () => { void rebuild(); } }, busy === 'rebuild' ? '重建中…' : '重建语义索引'))),
            h('div', { className: 'wsd-card' },
              h('div', { className: 'wsd-cardhead' }, h('b', null, '测试一次匹配')),
              h('div', { className: 'wsd-row' },
                h('select', { className: 'wcp-select', 'aria-label': '查询模式', value: mode, onChange: (e) => setMode(e.target.value) },
                  h('option', { value: 'incoming' }, 'incoming：对方消息 → 映射成小汐回复语气'),
                  h('option', { value: 'reply' }, 'reply：小汐准备回复的文字')),
                h('select', { className: 'wcp-select', 'aria-label': '返回条数', value: String(maxN), onChange: (e) => setMaxN(Number(e.target.value)) },
                  [3, 5, 8, 12].map((n) => h('option', { key: n, value: String(n) }, `返回 ${n} 条`))),
                h('select', { className: 'wcp-select', 'aria-label': '查看节奏的会话', value: sceneKey, onChange: (e) => setSceneKey(e.target.value) },
                  h('option', { value: '' }, '节奏：不指定会话'),
                  convs.map((c) => h('option', { key: c.sceneKey, value: c.sceneKey }, `${c.sceneKey}${c.name ? '（' + c.name + '）' : ''}`)))),
              h('textarea', {
                className: 'wcp-textarea wsd-textarea', value: text, placeholder: '输入一句聊天文本，例如「在吃饭」「修小bug才最磨人呢，辛苦啦~」…',
                'aria-label': '测试文本', onChange: (e) => setText(e.target.value),
              }),
              h('div', { className: 'wsd-actions' },
                h('button', { type: 'button', className: 'wcp-btn primary', disabled: loading, onClick: run }, loading ? '匹配中…' : '运行匹配'),
                h('button', { type: 'button', className: 'wcp-btn', onClick: () => { setText(''); setNotice(''); void fetchDebug('', mode, maxN, sceneKey); } }, '清空'))),
            analysis ? h('div', { className: 'wsd-card' },
              h('div', { className: 'wsd-cardhead' },
                h('b', null, '查询分析'),
                analysis.serious ? h('span', { className: 'wcp-badge warn' }, '严肃/难过语境：不催表情') : null,
                h('span', { className: 'wcp-badge' }, analysis.toneLabels && analysis.toneLabels.length ? `回复语气：${analysis.toneLabels.join(' / ')}` : '无情绪命中')),
              h('div', { className: 'wsd-meta' }, `分词：${(analysis.tokens || []).join(' · ') || '—'}`),
              h('div', { className: 'wsd-meta' }, `用户情绪命中：${emoText(analysis.userEmotions)}`),
              h('div', { className: 'wsd-meta wsd-code' }, `哈希键 fnv1a=0x${analysis.hashKey || '—'} · 哈希向量摘要=${analysis.hashVectorDigest || '—'}`),
              h('div', { className: 'wsd-meta wsd-code' }, `语义向量摘要=${analysis.semanticVectorDigest || '（无语义向量）'} · 维度=${analysis.semanticDim || 0}${analysis.semanticError ? ' · 错误=' + analysis.semanticError : ''}`),
              h('div', { className: 'wsd-meta wsd-code' }, `哈希向量前 12 维：${(analysis.hashVectorPreview || []).join(', ') || '—'}`),
              analysis.semanticVectorPreview && analysis.semanticVectorPreview.length ? h('div', { className: 'wsd-meta wsd-code' }, `语义向量前 8 维：${analysis.semanticVectorPreview.join(', ')}`) : null,
              analysis.toneKeys && analysis.toneKeys.length ? h('div', { className: 'wsd-chips' },
                analysis.toneKeys.map((k) => h('span', { key: 'tk-' + k, className: 'wsd-chip' }, `目标语气 ${k}`))) : null) : null,
            !analysis ? h('div', { className: 'wcp-state' }, '输入文本并点「运行匹配」，这里会显示候选与分项。')
              : candidates.length === 0 ? h('div', { className: 'wcp-state' }, '没有候选达到最低分（也没有直配命中）。')
                : h('div', { className: 'wsd-stack' },
                  h('div', { className: 'wsd-hint' }, `命中 ${data.totalCandidates || candidates.length} 个候选，显示前 ${candidates.length} 个（按最终分排序）：`),
                  candidates.map((c) => h('div', { key: c.id, className: `wsd-cand${c.strong ? ' strong' : ''}` },
                    h('img', { className: 'wsd-thumb', src: c.imageUrl, alt: c.ref || c.id, loading: 'lazy' }),
                    h('div', { style: { minWidth: 0 } },
                      h('div', { className: 'wsd-row' },
                        h('b', null, c.ref || c.id),
                        c.strong ? h('span', { className: 'wcp-badge ok' }, '强匹配（语义够高）') : h('span', { className: 'wcp-badge' }, '弱候选'),
                        c.direct ? h('span', { className: 'wcp-badge warn' }, `字面直配：${c.directDetail?.term || '—'}`) : null,
                        h('span', { className: 'wcp-badge' }, `${c.emotionLabel}（${c.emotion}）`)),
                      h('div', { className: 'wsd-meta' }, c.content || c.desc || '—'),
                      h('div', { className: 'wsd-scores' },
                        h('div', { className: 'wsd-score' }, h('b', null, numOr(c.score)), h('span', null, '最终分')),
                        h('div', { className: 'wsd-score' }, h('b', null, numOr(c.semanticScore)), h('span', null, `语义分（bge 余弦 ${numOr(c.semanticRaw)}）`)),
                        h('div', { className: 'wsd-score' }, h('b', null, numOr(c.contentScore)), h('span', null, '哈希内容分（contentScore）')),
                        h('div', { className: 'wsd-score' }, h('b', null, numOr(c.emotionScore)), h('span', null, '情绪分（按回复语气）')),
                        h('div', { className: 'wsd-score' }, h('b', null, numOr(c.keywordScore)), h('span', null, '关键词分'))),
                      h('div', { className: 'wsd-meta wsd-code' }, `候选哈希键 fnv1a=0x${c.hashKey || '—'} · 向量摘要=${c.vectorDigest || '—'}`),
                      h('div', { className: 'wsd-meta' }, `判定：${c.reason || '—'}`))))),
            cfgInfo.formula ? h('div', { className: 'wsd-card' },
              h('div', { className: 'wsd-cardhead' }, h('b', null, '当前打分规则')),
              h('div', { className: 'wsd-meta' }, cfgInfo.formula),
              h('div', { className: 'wsd-meta' }, cfgInfo.strongRule || ''),
              h('div', { className: 'wsd-meta' }, cfgInfo.semanticScoreRule || ''),
              h('div', { className: 'wsd-meta' }, `阈值：minScore=${cfgInfo.match?.minScore} · strongSemantic=${cfgInfo.match?.strongSemantic} · strongContent=${cfgInfo.match?.strongContent} · semFloor=${cfgInfo.match?.semFloor} · semCeil=${cfgInfo.match?.semCeil}`),
              h('div', { className: 'wsd-meta' }, `权重：语义 ${cfgInfo.match?.weights?.semantic} / 情绪 ${cfgInfo.match?.weights?.emotion} / 哈希 ${cfgInfo.match?.weights?.hash} / 关键词 ${cfgInfo.match?.weights?.keyword}`)) : null,
            pacingAll ? h('div', { className: 'wsd-card' },
              h('div', { className: 'wsd-cardhead' }, h('b', null, '表情节奏与策略'), h('span', { className: 'wcp-badge' }, `全局默认：${policyLabel(pacingAll.defaultPolicy)}`)),
              h('div', { className: 'wsd-meta' }, `连续未发 ≥ ${pacingAll.remindAfterMisses} 轮且非严肃 → 唤醒提示顶部强提醒；自动补图模式：${pacingAll.autoFollowMode}（shadow=只记录不发送，on=强候选自动跟一张）。`),
              convs.length === 0 ? h('div', { className: 'wsd-hint' }, '还没有会话记录。')
                : h('div', { style: { overflowX: 'auto' } },
                  h('table', { className: 'wsd-pacing' },
                    h('thead', null, h('tr', null, ['会话', '策略覆盖', '生效', '连续未发', '上次发表情', '最近自动补图记录'].map((s) => h('th', { key: s }, s)))),
                    h('tbody', null, convs.map((c) => h('tr', { key: c.sceneKey },
                      h('td', null, c.sceneKey, c.name ? h('div', { className: 'wsd-meta' }, c.name) : null),
                      h('td', null, h('select', { className: 'wcp-select', value: c.policy || '', disabled: busy === `policy:${c.sceneKey}`, onChange: (e) => { void setPolicy(c.sceneKey, e.target.value); } },
                        h('option', { value: '' }, `跟随默认（${policyLabel(c.effectivePolicy)}）`),
                        h('option', { value: 'off' }, 'off（静默）'), h('option', { value: 'optional' }, 'optional（可选）'),
                        h('option', { value: 'encourage' }, 'encourage（鼓励）'), h('option', { value: 'required' }, 'required（必配）'))),
                      h('td', null, policyLabel(c.effectivePolicy)),
                      h('td', null, `${Number(c.misses) || 0} 轮`),
                      h('td', null, panelTime(c.lastStickerAt)),
                      h('td', null, c.lastAutoShadow
                        ? `${c.lastAutoShadow.ref || c.lastAutoShadow.stickerId || '—'} · 语义 ${numOr(c.lastAutoShadow.semanticScore)} · 分 ${numOr(c.lastAutoShadow.score)} · ${c.lastAutoShadow.sent ? '已发' : (c.lastAutoShadow.result === 'shadow' ? '仅记录' : (c.lastAutoShadow.wouldSend ? '会发' : '不发'))} · 「${c.lastAutoShadow.replyText || ''}」`
                        : '—'))))))) : null
      );
    }

    // ══════════════════════════════════════════════════════════════════════
    // 小汐成长 · 成长层 / 关系层（侧栏可看可改；分数可手改）
    // ══════════════════════════════════════════════════════════════════════
    const GROWTH_CSS = `
.wcg-tabs { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
.wcg-tab { font:inherit; padding:8px 16px; border-radius:10px; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-secondary); cursor:pointer; font-weight:600; line-height:1.45; }
.wcg-tab:hover { color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-layer-2); }
.wcg-tab:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:1px; }
.wcg-tab.on { color:var(--dsw-alias-label-primary); border-color:color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, var(--dsw-alias-border-l1)); background:color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, var(--dsw-alias-bg-layer-1)); }
.wcg-tab small { font-weight:500; font-size:11px; opacity:.8; margin-left:5px; }
.wcg-filter .wcp-btn[aria-pressed="true"] { color:var(--dsw-alias-brand-primary); border-color:color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, var(--dsw-alias-border-l2)); background:color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent); font-weight:600; }
.wcg-actions { display:flex; gap:6px; flex-wrap:wrap; align-items:center; }
.wcg-evidence { display:flex; flex-direction:column; gap:8px; padding-top:8px; border-top:1px dashed var(--dsw-alias-border-l1); }
.wcg-ev { font-size:12px; line-height:1.6; color:var(--dsw-alias-label-secondary); }
.wcg-ev .q { color:var(--dsw-alias-label-primary); white-space:pre-wrap; overflow-wrap:anywhere; margin:2px 0 0; }
.wcg-manual { color:var(--dsw-alias-label-primary); border:1px dashed var(--dsw-alias-border-l2); border-radius:6px; padding:0 5px; font-size:11px; }
.wcg-preview { margin:0; padding:10px 12px; border:1px solid var(--dsw-alias-border-l1); border-radius:8px; background:var(--dsw-alias-bg-base); white-space:pre-wrap; overflow-wrap:anywhere; font-family:ui-monospace, Consolas, monospace; font-size:12.5px; line-height:1.65; color:var(--dsw-alias-label-primary); }
.wcg-layout { display:grid; grid-template-columns:minmax(220px, 300px) minmax(0, 1fr); gap:14px; align-items:start; }
.wcg-rel-list { display:flex; flex-direction:column; gap:5px; padding:8px; border:1px solid var(--dsw-alias-border-l1); border-radius:12px; background:var(--dsw-alias-bg-layer-1); max-height:calc(100vh - 220px); overflow:auto; }
.wcg-rel-item { display:flex; flex-direction:column; gap:3px; text-align:left; padding:9px 10px; border:1px solid transparent; border-radius:9px; background:transparent; color:var(--dsw-alias-label-primary); font:inherit; cursor:pointer; }
.wcg-rel-item:hover { background:color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent); }
.wcg-rel-item:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:-1px; }
.wcg-rel-item.on { border-color:color-mix(in srgb, var(--dsw-alias-brand-primary) 38%, transparent); background:color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent); }
.wcg-rel-item .name { font-weight:650; display:flex; gap:5px; align-items:center; flex-wrap:wrap; }
.wcg-rel-item .meta { color:var(--dsw-alias-label-secondary); font-size:11.5px; overflow-wrap:anywhere; }
.wcg-panel { border:1px solid var(--dsw-alias-border-l1); border-radius:12px; background:var(--dsw-alias-bg-layer-1); padding:14px 16px; display:flex; flex-direction:column; gap:10px; min-width:0; }
.wcg-subhead { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; }
.wcg-subhead h3 { margin:0; font-size:14px; font-weight:650; color:var(--dsw-alias-label-primary); }
.wcg-metrics { display:grid; grid-template-columns:repeat(auto-fit, minmax(150px, 1fr)); gap:10px; }
.wcg-metric { border:1px solid var(--dsw-alias-border-l1); border-radius:10px; padding:10px 12px; background:var(--dsw-alias-bg-layer-2); display:flex; flex-direction:column; gap:2px; min-width:0; }
.wcg-metric b { font-size:19px; font-weight:650; font-variant-numeric:tabular-nums; color:var(--dsw-alias-label-primary); }
.wcg-metric small { color:var(--dsw-alias-label-secondary); font-size:11.5px; }
.wcg-bar { height:6px; border-radius:999px; overflow:hidden; background:color-mix(in srgb, var(--dsw-alias-label-primary) 10%, transparent); margin-top:3px; }
.wcg-bar i { display:block; height:100%; border-radius:inherit; background:var(--dsw-alias-brand-primary); }
.wcg-kv { display:flex; flex-direction:column; gap:8px; }
.wcg-taglist { display:flex; flex-wrap:wrap; gap:6px; }
.wcg-tag { display:inline-flex; align-items:center; gap:4px; padding:2px 6px 2px 9px; border-radius:999px; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-2); font-size:12px; color:var(--dsw-alias-label-primary); }
.wcg-tag button { border:none; background:transparent; color:var(--dsw-alias-label-secondary); cursor:pointer; font:inherit; padding:0 2px; font-size:13px; line-height:1; }
.wcg-inline { display:flex; gap:6px; align-items:center; flex-wrap:wrap; }
.wcg-inline .wcp-input { flex:1 1 180px; }
.wcg-danger { border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, var(--dsw-alias-border-l1)); }
.wcg-thin { margin:0; padding-top:8px; border-top:1px dashed var(--dsw-alias-border-l1); }
@media (max-width:900px) {
  .wcg-layout { grid-template-columns:1fr; }
  .wcg-rel-list { max-height:260px; }
}
`;

    const WCG_GROWTH_STATUS = { active: '生效中', candidate: '候选', dormant: '休眠', rejected: '已拒绝', retired: '已退休' };
    const WCG_GROWTH_CATEGORY = { verbal: '口癖 / 语气', interest: '兴趣 / 话题', self: '自我认知' };
    const WCG_REL_TRAIT_KIND = { topic: '共同话题', style: '相处方式', sensitivity: '敏感话题' };
    const WCG_REL_STATUS = { active: '生效中', candidate: '候选', dormant: '休眠', rejected: '已拒绝', retired: '已退休' };
    const WCG_REL_CATEGORY = {
      quality_time: '认真聊', self_disclosure: '倾诉', positive_affect: '被夸 / 感谢', playful: '玩梗',
      conflict: '冲突', displeasure: '不满', apology: '道歉', owner_friend: '朋友', interaction: '互动',
      topic: '共同话题', style: '相处方式', sensitivity: '敏感话题',
    };

    function wcgTone(status) {
      if (status === 'active') return 'ok';
      if (status === 'candidate' || status === 'dormant') return 'warn';
      if (status === 'rejected') return 'err';
      return 'idle';
    }
    function wcgScore(n) {
      const v = Number(n);
      return Number.isFinite(v) ? v.toFixed(3) : '—';
    }
    function wcgWhen(ms) {
      if (!ms) return '—';
      return panelTime(ms);
    }

    function GcModal({ title, subtitle, onClose, children, footer, busy }) {
      const boxRef = useRef(null);
      const closeRef = useRef(onClose); closeRef.current = onClose;
      const busyRef = useRef(busy); busyRef.current = busy;
      useEffect(() => {
        const prev = typeof document !== 'undefined' ? document.activeElement : null;
        try {
          const first = boxRef.current && boxRef.current.querySelector('input:not([disabled]), textarea:not([disabled]), select:not([disabled]), button:not([disabled])');
          if (first) first.focus();
        } catch {}
        const onKey = (e) => {
          if (e.key === 'Escape') { e.preventDefault(); if (!busyRef.current && closeRef.current) closeRef.current(); return; }
          if (e.key !== 'Tab' || !boxRef.current) return;
          const focusable = Array.from(boxRef.current.querySelectorAll('button, input, textarea, select'))
            .filter((el) => !el.disabled && el.tabIndex !== -1);
          if (!focusable.length) return;
          const firstEl = focusable[0]; const lastEl = focusable[focusable.length - 1];
          const active = document.activeElement;
          if (e.shiftKey) { if (active === firstEl || !boxRef.current.contains(active)) { e.preventDefault(); lastEl.focus(); } }
          else if (active === lastEl || !boxRef.current.contains(active)) { e.preventDefault(); firstEl.focus(); }
        };
        window.addEventListener('keydown', onKey);
        return () => {
          window.removeEventListener('keydown', onKey);
          try { if (prev && typeof prev.focus === 'function' && document.contains(prev)) prev.focus(); } catch {}
        };
      }, []);
      return h('div', { className: 'wcp-modal-bg', onMouseDown: (e) => { if (e.target === e.currentTarget && !busyRef.current && closeRef.current) closeRef.current(); } },
        h('div', { ref: boxRef, className: 'wcp-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
          h('div', { className: 'wcp-modal-head' },
            h('div', null, h('h2', { className: 'wcp-modal-title' }, title), subtitle ? h('div', { className: 'wcp-modal-id' }, subtitle) : null),
            h('button', { type: 'button', className: 'wcp-btn sm', disabled: !!busy, onClick: () => { if (!busyRef.current && closeRef.current) closeRef.current(); }, 'aria-label': '关闭弹窗' }, '关闭')),
          children,
          footer ? h('div', { className: 'wcp-modal-actions' }, footer) : null));
    }

    function GcConfirmModal({ state, onClose }) {
      const [working, setWorking] = useState(false);
      const [err, setErr] = useState('');
      if (!state) return null;
      const fire = async () => {
        if (working) return;
        setWorking(true); setErr('');
        try { await state.onConfirm(); onClose(); }
        catch (e) { setErr(panelErrorText(e)); setWorking(false); }
      };
      return h(GcModal, {
        title: state.title || '确认', busy: working, onClose,
        footer: [
          h('button', { key: 'cancel', type: 'button', className: 'wcp-btn', disabled: working, onClick: onClose }, '取消'),
          h('button', { key: 'ok', type: 'button', className: `wcp-btn ${state.danger ? 'danger' : 'primary'}`, disabled: working, onClick: () => void fire() }, working ? '处理中…' : (state.confirmLabel || '确定')),
        ],
      },
      h('div', { className: 'wcp-card-content' }, state.message || ''),
      err ? h('div', { className: 'wcp-notice err', role: 'alert' }, err) : null);
    }

    function GrowthEditModal({ item, onClose, onSaved }) {
      const initialScore = item.manualStrength !== null && item.manualStrength !== undefined ? String(item.manualStrength) : '';
      const [label, setLabel] = useState(item.label || '');
      const [category, setCategory] = useState(item.category || 'verbal');
      const [keyText, setKeyText] = useState(item.key || '');
      const [description, setDescription] = useState(item.description || '');
      const [score, setScore] = useState(initialScore);
      const [saving, setSaving] = useState(false);
      const [error, setError] = useState('');
      const [askDelete, setAskDelete] = useState(false);
      const dirty = label !== (item.label || '') || category !== (item.category || 'verbal') || keyText !== (item.key || '')
        || description !== (item.description || '') || score !== initialScore;
      const close = () => { if (saving) return; if (dirty && !window.confirm('还有未保存的修改，确定放弃吗？')) return; onClose(); };
      const save = async () => {
        if (saving) return;
        const lab = label.trim();
        if (!lab) { setError('标签不能为空'); return; }
        if (lab.length > 80) { setError('标签不能超过 80 字'); return; }
        const kt = keyText.trim();
        if (!kt) { setError('关键词不能为空'); return; }
        const sTrim = String(score).trim();
        let scoreVal = null;
        if (sTrim !== '') {
          scoreVal = Number(sTrim);
          if (!Number.isFinite(scoreVal) || scoreVal < 0 || scoreVal > 1) { setError('强度必须是 0 到 1 之间的数字；留空=恢复自动'); return; }
        }
        setSaving(true); setError('');
        try {
          const patch = {};
          if (lab !== (item.label || '')) patch.label = lab;
          if (description !== (item.description || '')) patch.description = description;
          if (category !== (item.category || 'verbal')) patch.category = category;
          if (kt !== (item.key || '')) patch.key = kt;
          if (Object.keys(patch).length) {
            await api(`/persona/growth/${encodeURIComponent(item.id)}/edit`, { method: 'POST', body: patch });
          }
          const manualNow = item.manualStrength === null || item.manualStrength === undefined ? null : Number(item.manualStrength);
          if (sTrim === '' && manualNow !== null) {
            await api(`/persona/growth/${encodeURIComponent(item.id)}/score`, { method: 'POST', body: { strength: null } });
          } else if (sTrim !== '' && (manualNow === null || Math.abs(scoreVal - manualNow) > 1e-9)) {
            await api(`/persona/growth/${encodeURIComponent(item.id)}/score`, { method: 'POST', body: { strength: scoreVal } });
          }
          onSaved();
        } catch (e) { setError(panelErrorText(e)); setSaving(false); }
      };
      const remove = async () => {
        if (saving) return;
        setSaving(true); setError('');
        try { await api(`/persona/growth/${encodeURIComponent(item.id)}/delete`, { method: 'POST', body: {} }); onSaved(); }
        catch (e) { setError(panelErrorText(e)); setSaving(false); }
      };
      return h(GcModal, {
        title: '编辑成长特质', subtitle: `ID：${item.id} · 当前状态：${WCG_GROWTH_STATUS[item.status] || item.status}`, busy: saving, onClose: close,
        footer: [
          h('button', { key: 'cancel', type: 'button', className: 'wcp-btn', disabled: saving, onClick: close }, '取消'),
          h('button', { key: 'save', type: 'button', className: 'wcp-btn primary', disabled: saving, onClick: () => void save() }, saving ? '保存中…' : '保存修改'),
        ],
      },
      h('div', { className: 'wcp-field' }, h('label', { htmlFor: 'wcg-g-label' }, '标签（注入时显示的名字）'),
        h('input', { id: 'wcg-g-label', type: 'text', value: label, maxLength: 80, disabled: saving, onChange: (e) => setLabel(e.target.value) })),
      h('div', { className: 'wcp-field-row' },
        h('div', { className: 'wcp-field' }, h('label', { htmlFor: 'wcg-g-cat' }, '类别'),
          h('select', { id: 'wcg-g-cat', value: category, disabled: saving, onChange: (e) => setCategory(e.target.value) },
            h('option', { value: 'verbal' }, '口癖 / 语气 / 相处方式'),
            h('option', { value: 'interest' }, '兴趣 / 常聊话题'),
            h('option', { value: 'self' }, '自我认知 / 目标'))),
        h('div', { className: 'wcp-field' }, h('label', { htmlFor: 'wcg-g-key' }, '关键词（内部去重标识）'),
          h('input', { id: 'wcg-g-key', type: 'text', value: keyText, maxLength: 40, disabled: saving, onChange: (e) => setKeyText(e.target.value) }),
          h('div', { className: 'wcp-help' }, '改类别或关键词会变成另一个特质键；重名会被拒绝。'))),
      h('div', { className: 'wcp-field' }, h('label', { htmlFor: 'wcg-g-desc' }, '描述（可空）'),
        h('textarea', { id: 'wcg-g-desc', style: { minHeight: 90 }, value: description, maxLength: 500, disabled: saving, onChange: (e) => setDescription(e.target.value) })),
      h('div', { className: 'wcp-field' }, h('label', { htmlFor: 'wcg-g-score' }, '强度（可手改，0 – 1）'),
        h('div', { className: 'wcg-inline' },
          h('input', { id: 'wcg-g-score', className: 'wcp-input', type: 'number', min: 0, max: 1, step: '0.01', value: score, disabled: saving, placeholder: `自动（${wcgScore(item.strengthAuto)}）`, onChange: (e) => setScore(e.target.value) }),
          h('button', { type: 'button', className: 'wcp-btn sm', disabled: saving, onClick: () => setScore('') }, '恢复自动')),
        h('div', { className: 'wcp-help' }, item.manualStrength !== null && item.manualStrength !== undefined
          ? `当前为手改值 ${wcgScore(item.manualStrength)}（自动计算值 ${wcgScore(item.strengthAuto)}）。手改值不会再随证据衰减；留空并保存即恢复自动。`
          : `当前按证据自动算：${wcgScore(item.strengthAuto)}。填入 0~1 的数字即手改覆盖；留空=自动。`)),
      error ? h('div', { className: 'wcp-notice err', role: 'alert' }, error) : null,
      h('div', { className: 'wcg-thin' },
        askDelete
          ? h('div', { className: 'wcp-notice err' },
            h('div', null, '删除会连同这条特质的全部证据一起删掉，不可恢复。'),
            h('div', { className: 'wcg-actions', style: { marginTop: 6 } },
              h('button', { type: 'button', className: 'wcp-btn danger sm', disabled: saving, onClick: () => void remove() }, '确认删除'),
              h('button', { type: 'button', className: 'wcp-btn sm', disabled: saving, onClick: () => setAskDelete(false) }, '再想想')))
          : h('button', { type: 'button', className: 'wcp-btn danger sm', disabled: saving, onClick: () => setAskDelete(true) }, '删除这条特质')));
    }

    function GrowthCreateModal({ onClose, onSaved }) {
      const [category, setCategory] = useState('interest');
      const [label, setLabel] = useState('');
      const [keyText, setKeyText] = useState('');
      const [description, setDescription] = useState('');
      const [text, setText] = useState('');
      const [saving, setSaving] = useState(false);
      const [error, setError] = useState('');
      const save = async () => {
        if (saving) return;
        const lab = label.trim();
        if (!lab) { setError('标签不能为空'); return; }
        if (lab.length > 80) { setError('标签不能超过 80 字'); return; }
        setSaving(true); setError('');
        try {
          await api('/persona/growth', { method: 'POST', body: {
            category, label: lab, key: keyText.trim() || lab, description, text: text.trim(), reason: '主人在侧栏新增成长特质',
          } });
          onSaved();
        } catch (e) { setError(panelErrorText(e)); setSaving(false); }
      };
      return h(GcModal, {
        title: '新增成长特质', subtitle: '主人明说写下的一条；创建后即生效并锁定（不会被自动淡出）', busy: saving, onClose,
        footer: [
          h('button', { key: 'cancel', type: 'button', className: 'wcp-btn', disabled: saving, onClick: onClose }, '取消'),
          h('button', { key: 'save', type: 'button', className: 'wcp-btn primary', disabled: saving, onClick: () => void save() }, saving ? '保存中…' : '创建并生效'),
        ],
      },
      h('div', { className: 'wcp-field' }, h('label', { htmlFor: 'wcg-c-cat' }, '类别'),
        h('select', { id: 'wcg-c-cat', value: category, disabled: saving, onChange: (e) => setCategory(e.target.value) },
          h('option', { value: 'verbal' }, '口癖 / 语气 / 相处方式'),
          h('option', { value: 'interest' }, '兴趣 / 常聊话题'),
          h('option', { value: 'self' }, '自我认知 / 目标'))),
      h('div', { className: 'wcp-field' }, h('label', { htmlFor: 'wcg-c-label' }, '标签（注入时显示的名字）'),
        h('input', { id: 'wcg-c-label', type: 'text', value: label, maxLength: 80, disabled: saving, placeholder: '例如：喜欢猫猫治愈视频', onChange: (e) => setLabel(e.target.value) })),
      h('div', { className: 'wcp-field' }, h('label', { htmlFor: 'wcg-c-key' }, '关键词（可空，留空用标签）'),
        h('input', { id: 'wcg-c-key', type: 'text', value: keyText, maxLength: 40, disabled: saving, onChange: (e) => setKeyText(e.target.value) })),
      h('div', { className: 'wcp-field' }, h('label', { htmlFor: 'wcg-c-desc' }, '描述（可空）'),
        h('textarea', { id: 'wcg-c-desc', style: { minHeight: 70 }, value: description, maxLength: 500, disabled: saving, onChange: (e) => setDescription(e.target.value) })),
      h('div', { className: 'wcp-field' }, h('label', { htmlFor: 'wcg-c-text' }, '对应的话（原文摘录，可空）'),
        h('input', { id: 'wcg-c-text', type: 'text', value: text, maxLength: 300, disabled: saving, placeholder: '例如：我喜欢看猫猫治愈视频', onChange: (e) => setText(e.target.value) })),
      error ? h('div', { className: 'wcp-notice err', role: 'alert' }, error) : null);
    }

    function GrowthLayerTab() {
      const [data, setData] = useState(null);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState('');
      const [filter, setFilter] = useState('all');
      const [query, setQuery] = useState('');
      const [busy, setBusy] = useState('');
      const [notice, setNotice] = useState(null);
      const [detail, setDetail] = useState(null);
      const [detailBusy, setDetailBusy] = useState('');
      const [previewOpen, setPreviewOpen] = useState(false);
      const [editItem, setEditItem] = useState(null);
      const [createOpen, setCreateOpen] = useState(false);
      const [confirmState, setConfirmState] = useState(null);
      const reqRef = useRef(0);

      const load = async (silent) => {
        const id = ++reqRef.current;
        if (!silent) setError('');
        try {
          const res = await api('/persona/growth');
          if (id !== reqRef.current) return;
          setData(res);
          setError('');
        } catch (e) {
          if (id !== reqRef.current) return;
          setError(panelErrorText(e));
        } finally { if (id === reqRef.current) setLoading(false); }
      };
      useEffect(() => { void load(); }, []);

      const afterChange = async (okText) => {
        await load(true);
        if (okText) setNotice({ tone: 'ok', text: okText });
        window.dispatchEvent(new Event('whale-core:growth-changed'));
      };
      const refreshQuiet = (okText) => {
        if (okText) setNotice({ tone: 'ok', text: okText });
        void load(true);
        window.dispatchEvent(new Event('whale-core:growth-changed'));
      };
      const run = async (key, fn, okText) => {
        if (busy) return;
        setBusy(key); setNotice(null);
        try { await fn(); await afterChange(okText); }
        catch (e) { setNotice({ tone: 'err', text: panelErrorText(e) }); }
        finally { setBusy(''); }
      };
      const toggleDetail = async (id) => {
        if (detail && detail.id === id) { setDetail(null); return; }
        setDetailBusy(id);
        try {
          const res = await api(`/persona/growth/${encodeURIComponent(id)}`);
          setDetail(res.trait || null);
        } catch (e) { setNotice({ tone: 'err', text: panelErrorText(e) }); }
        finally { setDetailBusy(''); }
      };

      if (loading && !data) return h('div', { className: 'wcp-card' }, '正在读取成长层…');
      if (error && !data) return h(PanelState, { error: true, onRetry: () => void load() }, error);

      const thresholds = data.thresholds || {};
      const stats = data.stats || {};
      const q = query.trim().toLowerCase();
      const allItems = Array.isArray(data.items) ? data.items : [];
      const items = allItems.filter((it) => {
        if (filter !== 'all' && it.status !== filter) return false;
        if (q && !`${it.label} ${it.traitKey} ${it.key} ${it.description}`.toLowerCase().includes(q)) return false;
        return true;
      });
      const filters = [['all', '全部'], ['active', '生效'], ['candidate', '候选'], ['dormant', '休眠'], ['rejected', '已拒绝'], ['retired', '已退休']];
      const enc = encodeURIComponent;

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
        h('div', { className: 'wcp-summary' },
          filters.map(([k, label]) => h('span', { key: k, className: 'wcp-stat' }, label, ' ', h('b', null, String(stats[k] || 0)))),
          h('span', { className: 'wcp-help' }, data.enabled === false ? '成长层已在设置里关闭（不会注入）' : '生效中的特质会注入每次对话')),
        h('div', { className: 'wcp-help' },
          `转正门槛：强度 ≥ ${thresholds.active ?? '—'} · 出现 ≥ ${thresholds.activeMinOccurrences ?? '—'} 次 · 跨 ≥ ${thresholds.activeMinDistinctDays ?? '—'} 天；生效上限 ${thresholds.maxActive ?? '—'} 条；注入最多 ${thresholds.budgetItems ?? '—'} 条 / ${thresholds.budgetChars ?? '—'} 字。`,
          ' 强度可手改；手改不会自动改状态，要生效请点「立即生效并锁定」或达标后「转正」。'),
        h('div', { className: 'wcg-panel' },
          h('div', { className: 'wcg-subhead' },
            h('h3', null, '实际注入预览（composeGrowth）'),
            h('button', { type: 'button', className: 'wcp-btn sm', 'aria-expanded': previewOpen, onClick: () => setPreviewOpen((v) => !v) }, previewOpen ? '收起预览' : '展开预览')),
          previewOpen ? (data.preview ? h('pre', { className: 'wcg-preview' }, data.preview) : h('div', { className: 'wcp-help' }, '当前没有生效的成长特质，不注入。')) : null),
        h('div', { className: 'wcp-toolbar' },
          h('div', { className: 'wcg-filter', style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
            filters.map(([k, label]) => h('button', {
              key: k, type: 'button', className: 'wcp-btn sm', 'aria-pressed': filter === k, disabled: !!busy,
              onClick: () => setFilter(k),
            }, `${label} ${stats[k] || 0}`))),
          h('div', { className: 'wcp-search' },
            h('input', { className: 'wcp-input', type: 'search', placeholder: '搜标签 / 关键词 / 描述', value: query, 'aria-label': '搜索成长特质', onChange: (e) => setQuery(e.target.value) })),
          h('button', { type: 'button', className: 'wcp-btn primary', disabled: !!busy, onClick: () => setCreateOpen(true) }, '新增'),
          h('button', { type: 'button', className: 'wcp-btn', disabled: !!busy, onClick: () => void run('recompute', () => api('/persona/growth/recompute', { method: 'POST', body: {} }), '已按当前参数重算') }, busy === 'recompute' ? '重算中…' : '重算')),
        notice ? h('div', { className: `wcp-notice ${notice.tone === 'ok' ? 'ok' : 'err'}`, role: notice.tone === 'ok' ? 'status' : 'alert' }, notice.text) : null,
        error ? h('div', { className: 'wcp-notice err', role: 'alert' }, error) : null,
        items.length === 0
          ? h('div', { className: 'wcp-state' }, allItems.length === 0 ? '还没有成长特质。' : '没有匹配当前筛选的成长特质。')
          : h('div', { className: 'wcp-list' }, items.map((it) => {
            const isDetail = detail && detail.id === it.id;
            const catLabel = it.categoryLabel || WCG_GROWTH_CATEGORY[it.category] || it.category;
            const isManual = it.manualStrength !== null && it.manualStrength !== undefined;
            const eligibleTip = `未达转正门槛：需 强度≥${thresholds.active}、出现≥${thresholds.activeMinOccurrences}次、跨≥${thresholds.activeMinDistinctDays}天；可手改强度或直接锁定生效`;
            return h('div', { key: it.id, className: 'wcp-card' },
              h('div', { className: 'wcp-card-top' },
                h('div', { className: 'wcg-actions' },
                  h('span', { className: `wcp-badge ${wcgTone(it.status)}` }, WCG_GROWTH_STATUS[it.status] || it.status),
                  h('span', { className: 'wcp-badge' }, catLabel),
                  it.locked ? h('span', { className: 'wcp-badge brand' }, it.lockExpired ? '锁定已过期' : '已锁定') : null,
                  isManual ? h('span', { className: 'wcg-manual' }, `手改强度 ${wcgScore(it.manualStrength)}（自动 ${wcgScore(it.strengthAuto)}）`) : null),
                h('div', { className: 'wcp-meta' }, `强度 ${wcgScore(it.strength)} · 出现 ${it.occurrences} 次 · ${it.distinctDays} 天`)),
              h('h3', { className: 'wcp-card-title' }, it.label || it.key),
              it.description ? h('p', { className: 'wcp-card-content' }, it.description) : null,
              h('div', { className: 'wcp-meta' },
                h('span', null, `key: ${it.traitKey || it.key || '—'}`),
                h('span', null, `最近证据：${wcgWhen(it.lastEvidenceAt)}`),
                it.activatedAt ? h('span', null, `生效：${wcgWhen(it.activatedAt)}`) : null),
              h('div', { className: 'wcg-actions' },
                h('button', { type: 'button', className: 'wcp-btn sm', disabled: detailBusy === it.id, 'aria-expanded': isDetail, onClick: () => void toggleDetail(it.id) },
                  detailBusy === it.id ? '读取中…' : (isDetail ? '收起证据' : '看证据')),
                it.status !== 'active' ? h('button', {
                  type: 'button', className: 'wcp-btn sm primary', disabled: !!busy || !it.canApprove, title: it.canApprove ? '' : eligibleTip,
                  onClick: () => void run('approve:' + it.id, () => api(`/persona/growth/${enc(it.id)}/approve`, { method: 'POST', body: { reason: '主人点击转正' } }), '已转正'),
                }, '转正') : null,
                (it.status === 'active' && it.locked)
                  ? h('button', { type: 'button', className: 'wcp-btn sm', disabled: !!busy, onClick: () => void run('lock:' + it.id, () => api(`/persona/growth/${enc(it.id)}/lock`, { method: 'POST', body: { locked: false, reason: '主人解锁' } }), '已解锁') }, '解锁')
                  : h('button', { type: 'button', className: 'wcp-btn sm', disabled: !!busy, onClick: () => void run('lock:' + it.id, () => api(`/persona/growth/${enc(it.id)}/lock`, { method: 'POST', body: { locked: true, reason: '主人锁定生效' } }), it.status === 'active' ? '已锁定' : '已生效并锁定') },
                    it.status === 'active' ? '锁定' : (it.status === 'rejected' ? '重新启用并锁定' : '立即生效并锁定')),
                h('button', { type: 'button', className: 'wcp-btn sm', disabled: !!busy, onClick: () => setEditItem(it) }, '编辑'),
                it.status !== 'rejected' ? h('button', {
                  type: 'button', className: 'wcp-btn sm', disabled: !!busy,
                  onClick: () => setConfirmState({
                    title: '拒绝成长特质',
                    message: `将「${it.label}」标记为已拒绝${it.status === 'active' ? '并下线' : ''}？之后可以在列表里点「重新启用并锁定」恢复。`,
                    confirmLabel: '拒绝', danger: true,
                    onConfirm: async () => {
                      await api(`/persona/growth/${enc(it.id)}/reject`, { method: 'POST', body: { reason: '主人拒绝' } });
                      await afterChange('已拒绝');
                    },
                  }),
                }, it.status === 'active' ? '拒绝并下线' : '拒绝') : null),
              isDetail ? h('div', { className: 'wcg-evidence' },
                (detail.evidence && detail.evidence.length)
                  ? detail.evidence.map((ev) => h('div', { key: ev.id, className: 'wcg-ev' },
                    h('div', null, `${wcgWhen(ev.at)} · ${ev.sign > 0 ? '正证' : '反证'} · b=${ev.b} · ${ev.source || '—'}${ev.locked ? ' · 锁定' : ''}`),
                    h('div', { className: 'q' }, ev.quote || '（无原文摘录）')))
                  : h('div', { className: 'wcp-help' }, '这条还没有证据；手改强度、锁定状态仍会生效并留审计。')) : null);
          })),
        editItem ? h(GrowthEditModal, {
          item: editItem,
          onClose: () => setEditItem(null),
          onSaved: () => { setEditItem(null); refreshQuiet('已保存'); },
        }) : null,
        createOpen ? h(GrowthCreateModal, {
          onClose: () => setCreateOpen(false),
          onSaved: () => { setCreateOpen(false); refreshQuiet('已新增并生效'); },
        }) : null,
        confirmState ? h(GcConfirmModal, { state: confirmState, onClose: () => setConfirmState(null) }) : null);
    }

    function RelationshipTraitEditModal({ platform, personId, trait, onClose, onSaved }) {
      const initialScore = trait.manualStrength !== null && trait.manualStrength !== undefined ? String(trait.manualStrength) : '';
      const [kind, setKind] = useState(trait.kind || 'topic');
      const [value, setValue] = useState(trait.value || '');
      const [label, setLabel] = useState(trait.label || '');
      const [score, setScore] = useState(initialScore);
      const [saving, setSaving] = useState(false);
      const [error, setError] = useState('');
      const dirty = kind !== (trait.kind || 'topic') || value !== (trait.value || '') || label !== (trait.label || '') || score !== initialScore;
      const close = () => { if (saving) return; if (dirty && !window.confirm('还有未保存的修改，确定放弃吗？')) return; onClose(); };
      const enc = encodeURIComponent;
      const save = async () => {
        if (saving) return;
        const v = value.trim();
        if (!v) { setError('值不能为空'); return; }
        const sTrim = String(score).trim();
        let scoreVal = null;
        if (sTrim !== '') {
          scoreVal = Number(sTrim);
          if (!Number.isFinite(scoreVal) || scoreVal < 0 || scoreVal > 1) { setError('强度必须是 0 到 1 之间的数字；留空=恢复自动'); return; }
        }
        setSaving(true); setError('');
        try {
          const patch = {};
          if (kind !== (trait.kind || 'topic')) patch.kind = kind;
          if (v !== (trait.value || '')) patch.value = v;
          if (label !== (trait.label || '')) patch.label = label.trim() || v;
          if (Object.keys(patch).length) {
            await api(`/persona/relationships/${enc(platform)}/${enc(personId)}/traits/${enc(trait.id)}/edit`, { method: 'POST', body: patch });
          }
          const manualNow = trait.manualStrength === null || trait.manualStrength === undefined ? null : Number(trait.manualStrength);
          if (sTrim === '' && manualNow !== null) {
            await api(`/persona/relationships/${enc(platform)}/${enc(personId)}/traits/${enc(trait.id)}/score`, { method: 'POST', body: { strength: null } });
          } else if (sTrim !== '' && (manualNow === null || Math.abs(scoreVal - manualNow) > 1e-9)) {
            await api(`/persona/relationships/${enc(platform)}/${enc(personId)}/traits/${enc(trait.id)}/score`, { method: 'POST', body: { strength: scoreVal } });
          }
          onSaved();
        } catch (e) { setError(panelErrorText(e)); setSaving(false); }
      };
      return h(GcModal, {
        title: '编辑关系特质', subtitle: `ID：${trait.id} · 当前状态：${WCG_REL_STATUS[trait.status] || trait.status}`, busy: saving, onClose: close,
        footer: [
          h('button', { key: 'cancel', type: 'button', className: 'wcp-btn', disabled: saving, onClick: close }, '取消'),
          h('button', { key: 'save', type: 'button', className: 'wcp-btn primary', disabled: saving, onClick: () => void save() }, saving ? '保存中…' : '保存修改'),
        ],
      },
      h('div', { className: 'wcp-field-row' },
        h('div', { className: 'wcp-field' }, h('label', { htmlFor: 'wcg-rt-kind' }, '类别'),
          h('select', { id: 'wcg-rt-kind', value: kind, disabled: saving, onChange: (e) => setKind(e.target.value) },
            h('option', { value: 'topic' }, '共同话题'),
            h('option', { value: 'style' }, '相处方式'),
            h('option', { value: 'sensitivity' }, '敏感话题'))),
        h('div', { className: 'wcp-field' }, h('label', { htmlFor: 'wcg-rt-value' }, '值（用于去重）'),
          h('input', { id: 'wcg-rt-value', type: 'text', value, maxLength: 60, disabled: saving, onChange: (e) => setValue(e.target.value) }))),
      h('div', { className: 'wcp-field' }, h('label', { htmlFor: 'wcg-rt-label' }, '标签（注入时显示的名字）'),
        h('input', { id: 'wcg-rt-label', type: 'text', value: label, maxLength: 80, disabled: saving, onChange: (e) => setLabel(e.target.value) })),
      h('div', { className: 'wcp-field' }, h('label', { htmlFor: 'wcg-rt-score' }, '强度（可手改，0 – 1）'),
        h('div', { className: 'wcg-inline' },
          h('input', { id: 'wcg-rt-score', className: 'wcp-input', type: 'number', min: 0, max: 1, step: '0.01', value: score, disabled: saving, placeholder: `自动（${wcgScore(trait.strengthAuto)}）`, onChange: (e) => setScore(e.target.value) }),
          h('button', { type: 'button', className: 'wcp-btn sm', disabled: saving, onClick: () => setScore('') }, '恢复自动')),
        h('div', { className: 'wcp-help' }, trait.manualStrength !== null && trait.manualStrength !== undefined
          ? `当前为手改值 ${wcgScore(trait.manualStrength)}（自动 ${wcgScore(trait.strengthAuto)}）；留空并保存即恢复自动。`
          : `当前按证据自动算：${wcgScore(trait.strengthAuto)}；填入 0~1 即手改覆盖。`)),
      error ? h('div', { className: 'wcp-notice err', role: 'alert' }, error) : null);
    }

    function RelationshipProfileModal({ rel, onClose, onSaved }) {
      const [displayName, setDisplayName] = useState(rel.displayName || '');
      const [isOwner, setIsOwner] = useState(!!rel.isOwner);
      const [saving, setSaving] = useState(false);
      const [error, setError] = useState('');
      const dirty = displayName !== (rel.displayName || '') || isOwner !== !!rel.isOwner;
      const close = () => { if (saving) return; if (dirty && !window.confirm('还有未保存的修改，确定放弃吗？')) return; onClose(); };
      const enc = encodeURIComponent;
      const save = async () => {
        if (saving) return;
        setSaving(true); setError('');
        try {
          await api(`/persona/relationships/${enc(rel.platform)}/${enc(rel.personId)}/edit`, { method: 'POST', body: {
            displayName: displayName.trim(), isOwner, reason: '主人在侧栏编辑关系资料',
          } });
          onSaved();
        } catch (e) { setError(panelErrorText(e)); setSaving(false); }
      };
      return h(GcModal, {
        title: '编辑关系资料', subtitle: `${rel.platform} · ${rel.personId}`, busy: saving, onClose: close,
        footer: [
          h('button', { key: 'cancel', type: 'button', className: 'wcp-btn', disabled: saving, onClick: close }, '取消'),
          h('button', { key: 'save', type: 'button', className: 'wcp-btn primary', disabled: saving, onClick: () => void save() }, saving ? '保存中…' : '保存修改'),
        ],
      },
      h('div', { className: 'wcp-field' }, h('label', { htmlFor: 'wcg-rp-name' }, '显示名（留空则不修改）'),
        h('input', { id: 'wcg-rp-name', type: 'text', value: displayName, maxLength: 80, disabled: saving, onChange: (e) => setDisplayName(e.target.value) })),
      h('label', { className: 'wcp-check' },
        h('input', { type: 'checkbox', checked: isOwner, disabled: saving, onChange: (e) => setIsOwner(e.target.checked) }),
        '这是我的主人（主人有先验与 0.8 亲近度保底）'),
      h('div', { className: 'wcp-help' }, '若要把「主人」标记取消，也可以在这里取消勾选保存。'),
      error ? h('div', { className: 'wcp-notice err', role: 'alert' }, error) : null);
    }

    function RelationshipNewModal({ onClose, onSaved }) {
      const [platform, setPlatform] = useState('qq');
      const [personId, setPersonId] = useState('');
      const [displayName, setDisplayName] = useState('');
      const [isOwner, setIsOwner] = useState(false);
      const [pinned, setPinned] = useState(false);
      const [saving, setSaving] = useState(false);
      const [error, setError] = useState('');
      const save = async () => {
        if (saving) return;
        const pid = personId.trim();
        if (!pid) { setError('账号 / personId 不能为空'); return; }
        setSaving(true); setError('');
        try {
          await api('/persona/relationships', { method: 'POST', body: {
            platform, personId: pid, displayName: displayName.trim(), isOwner, pinned, reason: '主人在侧栏手动新建关系',
          } });
          onSaved({ platform, personId: pid });
        } catch (e) { setError(panelErrorText(e)); setSaving(false); }
      };
      return h(GcModal, {
        title: '新建关系', subtitle: '手动建档只建档案，不产生假信号；之后真实互动会慢慢长分数', busy: saving, onClose,
        footer: [
          h('button', { key: 'cancel', type: 'button', className: 'wcp-btn', disabled: saving, onClick: onClose }, '取消'),
          h('button', { key: 'save', type: 'button', className: 'wcp-btn primary', disabled: saving, onClick: () => void save() }, saving ? '创建中…' : '创建关系'),
        ],
      },
      h('div', { className: 'wcp-field-row' },
        h('div', { className: 'wcp-field' }, h('label', { htmlFor: 'wcg-rn-plat' }, '平台'),
          h('select', { id: 'wcg-rn-plat', value: platform, disabled: saving, onChange: (e) => setPlatform(e.target.value) },
            h('option', { value: 'qq' }, 'QQ'),
            h('option', { value: 'bili' }, 'B站'),
            h('option', { value: 'qzone' }, 'QQ 空间'))),
        h('div', { className: 'wcp-field' }, h('label', { htmlFor: 'wcg-rn-pid' }, '账号 / personId'),
          h('input', { id: 'wcg-rn-pid', type: 'text', value: personId, maxLength: 80, disabled: saving, placeholder: '例如 QQ 号', onChange: (e) => setPersonId(e.target.value) }))),
      h('div', { className: 'wcp-field' }, h('label', { htmlFor: 'wcg-rn-name' }, '显示名（可空）'),
        h('input', { id: 'wcg-rn-name', type: 'text', value: displayName, maxLength: 80, disabled: saving, onChange: (e) => setDisplayName(e.target.value) })),
      h('label', { className: 'wcp-check' },
        h('input', { type: 'checkbox', checked: isOwner, disabled: saving, onChange: (e) => setIsOwner(e.target.checked) }),
        '这是主人（主人有先验与 0.8 亲近度保底）'),
      h('label', { className: 'wcp-check' },
        h('input', { type: 'checkbox', checked: pinned, disabled: saving, onChange: (e) => setPinned(e.target.checked) }),
        '固定保留（不自动归档）'),
      error ? h('div', { className: 'wcp-notice err', role: 'alert' }, error) : null);
    }

    function RelationshipLayerTab() {
      const [listData, setListData] = useState(null);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState('');
      const [sel, setSel] = useState(null);
      const [detailRes, setDetailRes] = useState(null);
      const [detailLoading, setDetailLoading] = useState(false);
      const [detailError, setDetailError] = useState('');
      const [busy, setBusy] = useState('');
      const [notice, setNotice] = useState(null);
      const [tick, setTick] = useState(0);
      const [newOpen, setNewOpen] = useState(false);
      const [profileOpen, setProfileOpen] = useState(false);
      const [traitEdit, setTraitEdit] = useState(null);
      const [confirmState, setConfirmState] = useState(null);
      const [locksDraft, setLocksDraft] = useState({ address: '', boundaries: [], preferences: [] });
      const [newBoundary, setNewBoundary] = useState('');
      const [newPref, setNewPref] = useState('');
      const [closenessInput, setClosenessInput] = useState('');
      const [warmthInput, setWarmthInput] = useState('');
      const [openTraitEv, setOpenTraitEv] = useState('');
      const listReq = useRef(0);
      const enc = encodeURIComponent;

      const loadList = async (prefer) => {
        const id = ++listReq.current;
        setError('');
        try {
          const res = await api('/persona/relationships');
          if (id !== listReq.current) return;
          setListData(res);
          const items = Array.isArray(res.items) ? res.items : [];
          setSel((cur) => {
            if (prefer && items.some((x) => x.platform === prefer.platform && x.personId === prefer.personId)) return prefer;
            if (cur && items.some((x) => x.platform === cur.platform && x.personId === cur.personId)) return cur;
            if (items.length) return { platform: items[0].platform, personId: items[0].personId };
            return null;
          });
        } catch (e) { if (id === listReq.current) setError(panelErrorText(e)); }
        finally { if (id === listReq.current) setLoading(false); }
      };
      useEffect(() => { void loadList(); }, []);

      useEffect(() => {
        if (!sel) { setDetailRes(null); setDetailError(''); return undefined; }
        let alive = true;
        setDetailLoading(true); setDetailError('');
        api(`/persona/relationships/${enc(sel.platform)}/${enc(sel.personId)}`).then((res) => {
          if (!alive) return;
          setDetailRes(res);
          const r = res.relationship || {};
          const lk = r.locked || {};
          setLocksDraft({ address: lk.address || '', boundaries: [...(lk.boundaries || [])], preferences: [...(lk.preferences || [])] });
          setNewBoundary(''); setNewPref('');
          setClosenessInput(r.manualCloseness !== null && r.manualCloseness !== undefined ? String(r.manualCloseness) : '');
          setWarmthInput(r.manualWarmth !== null && r.manualWarmth !== undefined ? String(r.manualWarmth) : '');
          setOpenTraitEv('');
        }).catch((e) => { if (alive) { setDetailError(panelErrorText(e)); setDetailRes(null); } })
          .finally(() => { if (alive) setDetailLoading(false); });
        return () => { alive = false; };
      }, [sel && sel.platform, sel && sel.personId, tick]);

      const refreshAfter = async (okText) => {
        await loadList();
        setTick((t) => t + 1);
        if (okText) setNotice({ tone: 'ok', text: okText });
        window.dispatchEvent(new Event('whale-core:growth-changed'));
      };
      const run = async (key, fn, okText) => {
        if (busy) return;
        setBusy(key); setNotice(null);
        try { await fn(); await refreshAfter(okText); }
        catch (e) { setNotice({ tone: 'err', text: panelErrorText(e) }); }
        finally { setBusy(''); }
      };
      const afterModal = (okText) => {
        if (okText) setNotice({ tone: 'ok', text: okText });
        void loadList();
        setTick((t) => t + 1);
        window.dispatchEvent(new Event('whale-core:growth-changed'));
      };

      if (loading && !listData) return h('div', { className: 'wcp-card' }, '正在读取关系层…');
      if (error && !listData) return h(PanelState, { error: true, onRetry: () => void loadList() }, error);

      const items = Array.isArray(listData.items) ? listData.items : [];
      const rel = detailRes && detailRes.relationship ? detailRes.relationship : null;
      const relBase = rel ? `/persona/relationships/${enc(rel.platform)}/${enc(rel.personId)}` : '';
      const lk = (rel && rel.locked) || { address: null, boundaries: [], preferences: [] };
      const lockDirty = !!rel && (locksDraft.address.trim() !== (lk.address || '')
        || JSON.stringify(locksDraft.boundaries) !== JSON.stringify(lk.boundaries || [])
        || JSON.stringify(locksDraft.preferences) !== JSON.stringify(lk.preferences || []));
      const scoreDirty = !!rel && (closenessInput !== (rel.manualCloseness !== null && rel.manualCloseness !== undefined ? String(rel.manualCloseness) : '')
        || warmthInput !== (rel.manualWarmth !== null && rel.manualWarmth !== undefined ? String(rel.manualWarmth) : ''));
      const addBoundary = () => {
        const v = newBoundary.trim();
        if (!v) return;
        if (v.length > 80) { setNotice({ tone: 'err', text: '每条锁定项最长 80 字' }); return; }
        setLocksDraft((d) => ({ ...d, boundaries: d.boundaries.includes(v) ? d.boundaries : [...d.boundaries, v] }));
        setNewBoundary('');
      };
      const addPref = () => {
        const v = newPref.trim();
        if (!v) return;
        if (v.length > 80) { setNotice({ tone: 'err', text: '每条锁定项最长 80 字' }); return; }
        setLocksDraft((d) => ({ ...d, preferences: d.preferences.includes(v) ? d.preferences : [...d.preferences, v] }));
        setNewPref('');
      };
      const saveLocks = () => {
        if (!rel || busy || !lockDirty) return;
        void run('locks', () => api(`${relBase}/locks`, { method: 'POST', body: {
          address: locksDraft.address.trim(), boundaries: locksDraft.boundaries, preferences: locksDraft.preferences, reason: '主人在侧栏修改锁定项',
        } }), '锁定项已保存');
      };
      const saveScores = () => {
        if (!rel || busy) return;
        const clS = closenessInput.trim(); const waS = warmthInput.trim();
        let cl = null; let wa = null;
        if (clS !== '') { cl = Number(clS); if (!Number.isFinite(cl) || cl < 0 || cl > 1) { setNotice({ tone: 'err', text: '亲近度必须是 0 到 1 之间的数字（留空=自动）' }); return; } }
        if (waS !== '') { wa = Number(waS); if (!Number.isFinite(wa) || wa < -1 || wa > 1) { setNotice({ tone: 'err', text: '温度必须是 -1 到 1 之间的数字（留空=自动）' }); return; } }
        void run('score', () => api(`${relBase}/score`, { method: 'POST', body: { closeness: cl, warmth: wa, reason: '主人在侧栏手改关系分数' } }), '分数已保存');
      };
      const traitAction = (t, action, body, okText) => run('trait:' + t.id + ':' + action, () => api(`${relBase}/traits/${enc(t.id)}/${action}`, { method: 'POST', body: body || {} }), okText);

      const detail = rel ? h('div', { className: 'wcg-panel' },
        h('div', { className: 'wcg-subhead' },
          h('div', { className: 'wcg-actions' },
            h('h3', { style: { fontSize: 17 } }, rel.displayName || rel.personId),
            h('span', { className: 'wcp-badge' }, `${rel.platform} · ${rel.personId}`),
            rel.isOwner ? h('span', { className: 'wcp-badge brand' }, '主人') : null,
            rel.pinned ? h('span', { className: 'wcp-badge' }, '已固定') : null,
            rel.archived ? h('span', { className: 'wcp-badge idle' }, '已归档') : null),
          h('div', { className: 'wcg-actions' },
            h('button', { type: 'button', className: 'wcp-btn sm', disabled: !!busy, onClick: () => setProfileOpen(true) }, '编辑资料'),
            h('button', { type: 'button', className: 'wcp-btn sm', disabled: !!busy, onClick: () => void run('pin', () => api(`${relBase}/pin`, { method: 'POST', body: { pinned: !rel.pinned } }), rel.pinned ? '已取消固定' : '已固定') }, rel.pinned ? '取消固定' : '固定'),
            rel.archived
              ? h('button', { type: 'button', className: 'wcp-btn sm', disabled: !!busy, onClick: () => void run('archive', () => api(`${relBase}/reactivate`, { method: 'POST', body: { reason: '主人在侧栏重新激活' } }), '已重新激活') }, '重新激活')
              : h('button', { type: 'button', className: 'wcp-btn sm', disabled: !!busy, onClick: () => void run('archive', () => api(`${relBase}/archive`, { method: 'POST', body: { reason: '主人在侧栏归档' } }), '已归档') }, '归档'))),
        rel.archived ? h('div', { className: 'wcp-notice' }, rel.archiveSummary ? `归档摘要：${rel.archiveSummary}（${wcgWhen(rel.archivedAt)}）` : `已归档（${wcgWhen(rel.archivedAt)}）`) : null,
        h('div', { className: 'wcg-metrics' },
          h('div', { className: 'wcg-metric' },
            h('small', null, `亲近度 · ${rel.closenessTier || '—'}${rel.manualCloseness !== null && rel.manualCloseness !== undefined ? ' · 手改' : ''}`),
            h('b', null, wcgScore(rel.closeness)),
            h('div', { className: 'wcg-bar' }, h('i', { style: { width: `${Math.round(Math.min(1, Math.max(0, Number(rel.closeness) || 0)) * 100)}%` } })),
            h('small', null, rel.manualCloseness !== null && rel.manualCloseness !== undefined ? `自动值 ${wcgScore(rel.closenessAuto)}` : `自动计算 ${wcgScore(rel.closenessAuto)}`)),
          h('div', { className: 'wcg-metric' },
            h('small', null, `温度 · ${rel.warmthTier || '—'}${rel.manualWarmth !== null && rel.manualWarmth !== undefined ? ' · 手改' : ''}`),
            h('b', null, wcgScore(rel.warmth)),
            h('div', { className: 'wcg-bar' }, h('i', { style: { width: `${Math.round(((Number(rel.warmth) || 0) + 1) / 2 * 100)}%` } })),
            h('small', null, rel.manualWarmth !== null && rel.manualWarmth !== undefined ? `自动值 ${wcgScore(rel.warmthAuto)}` : `自动计算 ${wcgScore(rel.warmthAuto)}`)),
          h('div', { className: 'wcg-metric' },
            h('small', null, '互动次数'),
            h('b', null, String(rel.interactionCount || 0)),
            h('small', null, `首次互动 ${wcgWhen(rel.firstMetAt)}`)),
          h('div', { className: 'wcg-metric' },
            h('small', null, '最近互动'),
            h('b', { style: { fontSize: 13 } }, wcgWhen(rel.lastInteractionAt)),
            h('small', null, `建档 ${wcgWhen(rel.createdAt)}`))),
        h('div', { className: 'wcg-panel' },
          h('div', { className: 'wcg-subhead' }, h('h3', null, '分数（可手改）'), h('span', { className: 'wcp-help' }, '手改值覆盖自动计算、不随证据衰减；留空保存即恢复自动')),
          h('div', { className: 'wcg-inline' },
            h('label', { className: 'wcp-help', htmlFor: 'wcg-rel-closeness' }, '亲近度 0–1'),
            h('input', { id: 'wcg-rel-closeness', className: 'wcp-input', style: { maxWidth: 150 }, type: 'number', min: 0, max: 1, step: '0.01', value: closenessInput, placeholder: `自动 ${wcgScore(rel.closenessAuto)}`, onChange: (e) => setClosenessInput(e.target.value) }),
            h('label', { className: 'wcp-help', htmlFor: 'wcg-rel-warmth' }, '温度 -1–1'),
            h('input', { id: 'wcg-rel-warmth', className: 'wcp-input', style: { maxWidth: 150 }, type: 'number', min: -1, max: 1, step: '0.01', value: warmthInput, placeholder: `自动 ${wcgScore(rel.warmthAuto)}`, onChange: (e) => setWarmthInput(e.target.value) }),
            h('button', { type: 'button', className: 'wcp-btn sm', disabled: !!busy, onClick: () => { setClosenessInput(''); setWarmthInput(''); } }, '清空=恢复自动'),
            h('button', { type: 'button', className: 'wcp-btn primary sm', disabled: !!busy || !scoreDirty, onClick: () => saveScores() }, busy === 'score' ? '保存中…' : '保存分数')),
          h('div', { className: 'wcp-help' }, `自动计算值：亲近度 ${wcgScore(rel.closenessAuto)}、温度 ${wcgScore(rel.warmthAuto)}。留空保存会清掉手改覆盖，回到自动；要改就填数字再保存。`)),
        h('div', { className: 'wcg-panel' },
          h('div', { className: 'wcg-subhead' }, h('h3', null, '实际注入预览（composeRelationship）'), detailRes.composed ? h('span', { className: 'wcp-badge ok' }, '会注入') : h('span', { className: 'wcp-badge idle' }, '当前不注入')),
          detailRes.composed ? h('pre', { className: 'wcg-preview' }, detailRes.composed) : h('div', { className: 'wcp-help' }, rel.archived ? '已归档，不注入。' : '当前不会注入（开关关闭或预算为空）。')),
        h('div', { className: 'wcg-panel' },
          h('div', { className: 'wcg-subhead' }, h('h3', null, '锁定项（可直接改）'), lockDirty ? h('span', { className: 'wcp-badge warn' }, '有未保存修改') : null),
          h('div', { className: 'wcp-field' }, h('label', { htmlFor: 'wcg-rel-addr' }, '称呼（留空=没有）'),
            h('input', { id: 'wcg-rel-addr', type: 'text', value: locksDraft.address, maxLength: 80, disabled: !!busy, onChange: (e) => setLocksDraft((d) => ({ ...d, address: e.target.value })) })),
          h('div', { className: 'wcp-field' }, h('div', { className: 'wcp-field-label' }, '雷点 / 边界（不会主动踩）'),
            h('div', { className: 'wcg-taglist' },
              locksDraft.boundaries.length ? locksDraft.boundaries.map((b, i) => h('span', { key: i, className: 'wcg-tag' }, b,
                h('button', { type: 'button', 'aria-label': `移除雷点 ${b}`, onClick: () => setLocksDraft((d) => ({ ...d, boundaries: d.boundaries.filter((_, idx) => idx !== i) })) }, '×')))
                : h('span', { className: 'wcp-help' }, '还没有')),
            h('div', { className: 'wcg-inline' },
              h('input', { className: 'wcp-input', type: 'text', value: newBoundary, maxLength: 80, placeholder: '加一条雷点，回车添加', onChange: (e) => setNewBoundary(e.target.value), onKeyDown: (e) => { if (e.key === 'Enter') { e.preventDefault(); addBoundary(); } } }),
              h('button', { type: 'button', className: 'wcp-btn sm', disabled: !!busy || !newBoundary.trim(), onClick: addBoundary }, '添加'))),
          h('div', { className: 'wcp-field' }, h('div', { className: 'wcp-field-label' }, '偏好（明确说过喜欢的）'),
            h('div', { className: 'wcg-taglist' },
              locksDraft.preferences.length ? locksDraft.preferences.map((b, i) => h('span', { key: i, className: 'wcg-tag' }, b,
                h('button', { type: 'button', 'aria-label': `移除偏好 ${b}`, onClick: () => setLocksDraft((d) => ({ ...d, preferences: d.preferences.filter((_, idx) => idx !== i) })) }, '×')))
                : h('span', { className: 'wcp-help' }, '还没有')),
            h('div', { className: 'wcg-inline' },
              h('input', { className: 'wcp-input', type: 'text', value: newPref, maxLength: 80, placeholder: '加一条偏好，回车添加', onChange: (e) => setNewPref(e.target.value), onKeyDown: (e) => { if (e.key === 'Enter') { e.preventDefault(); addPref(); } } }),
              h('button', { type: 'button', className: 'wcp-btn sm', disabled: !!busy || !newPref.trim(), onClick: addPref }, '添加'))),
          h('div', { className: 'wcg-actions' },
            h('button', { type: 'button', className: 'wcp-btn primary', disabled: !!busy || !lockDirty, onClick: () => saveLocks() }, busy === 'locks' ? '保存中…' : '保存锁定项'),
            lockDirty ? h('button', { type: 'button', className: 'wcp-btn', disabled: !!busy, onClick: () => setLocksDraft({ address: lk.address || '', boundaries: [...(lk.boundaries || [])], preferences: [...(lk.preferences || [])] }) }, '还原') : null)),
        h('div', { className: 'wcg-panel' },
          h('div', { className: 'wcg-subhead' }, h('h3', null, '关系特质'), h('span', { className: 'wcp-help' }, `共 ${(rel.traits || []).length} 条`)),
          (rel.traits || []).length === 0
            ? h('div', { className: 'wcp-help' }, '还没有关系特质。真实互动里反复出现的话题 / 相处方式 / 敏感点会在这里冒出来。')
            : h('div', { className: 'wcp-list' }, rel.traits.map((t) => {
              const isEvOpen = openTraitEv === t.id;
              const manual = t.manualStrength !== null && t.manualStrength !== undefined;
              return h('div', { key: t.id, className: 'wcp-card' },
                h('div', { className: 'wcp-card-top' },
                  h('div', { className: 'wcg-actions' },
                    h('span', { className: `wcp-badge ${wcgTone(t.status)}` }, WCG_REL_STATUS[t.status] || t.status),
                    h('span', { className: 'wcp-badge' }, WCG_REL_TRAIT_KIND[t.kind] || t.kind),
                    t.locked ? h('span', { className: 'wcp-badge brand' }, '已锁定') : null,
                    manual ? h('span', { className: 'wcg-manual' }, `手改强度 ${wcgScore(t.manualStrength)}（自动 ${wcgScore(t.strengthAuto)}）`) : null),
                  h('div', { className: 'wcp-meta' }, `强度 ${wcgScore(t.strength)} · 出现 ${t.occurrences} 次 · ${t.distinctDays} 天`)),
                h('h3', { className: 'wcp-card-title' }, t.label || t.value),
                h('div', { className: 'wcp-meta' },
                  h('span', null, `key: ${t.traitKey || t.key || '—'}`),
                  h('span', null, `最近证据：${wcgWhen(t.lastEvidenceAt)}`)),
                h('div', { className: 'wcg-actions' },
                  h('button', { type: 'button', className: 'wcp-btn sm', 'aria-expanded': isEvOpen, onClick: () => setOpenTraitEv(isEvOpen ? '' : t.id) }, isEvOpen ? '收起证据' : `看证据 ${(t.evidence || []).length}`),
                  t.status !== 'active' ? h('button', { type: 'button', className: 'wcp-btn sm primary', disabled: !!busy || !t.canApprove, title: t.canApprove ? '' : '未达通过门槛（强度、次数、跨天不足）；可手改强度或直接锁定生效', onClick: () => void traitAction(t, 'approve', {}, '已通过') }, '通过') : null,
                  (t.status === 'active' && t.locked)
                    ? h('button', { type: 'button', className: 'wcp-btn sm', disabled: !!busy, onClick: () => void traitAction(t, 'unlock', {}, '已解锁') }, '解锁')
                    : h('button', { type: 'button', className: 'wcp-btn sm', disabled: !!busy, onClick: () => void traitAction(t, 'lock', {}, t.status === 'active' ? '已锁定' : '已锁定生效') }, t.status === 'active' ? '锁定' : '锁定生效'),
                  h('button', { type: 'button', className: 'wcp-btn sm', disabled: !!busy, onClick: () => setTraitEdit(t) }, '编辑'),
                  t.status !== 'rejected' ? h('button', { type: 'button', className: 'wcp-btn sm', disabled: !!busy, onClick: () => void traitAction(t, 'reject', { reason: '主人拒绝' }, '已拒绝') }, t.status === 'active' ? '拒绝并下线' : '拒绝') : null,
                  h('button', { type: 'button', className: 'wcp-btn sm danger', disabled: !!busy, onClick: () => setConfirmState({
                    title: '删除关系特质', message: `删除「${t.label || t.value}」会连同它的全部证据一起删掉，不可恢复。`, confirmLabel: '删除', danger: true,
                    onConfirm: async () => { await api(`${relBase}/traits/${enc(t.id)}/delete`, { method: 'POST', body: {} }); await refreshAfter('已删除'); },
                  }) }, '删除')),
                isEvOpen ? h('div', { className: 'wcg-evidence' },
                  (t.evidence && t.evidence.length)
                    ? t.evidence.map((ev) => h('div', { key: ev.id, className: 'wcg-ev' },
                      h('div', null, `${wcgWhen(ev.at)} · ${ev.sign > 0 ? '正证' : '反证'} · b=${ev.b} · ${ev.source || '—'}${ev.locked ? ' · 锁定' : ''}`),
                      h('div', { className: 'q' }, ev.quote || '（无原文摘录）')))
                    : h('div', { className: 'wcp-help' }, '这条还没有证据；手改强度仍会生效并留审计。')) : null);
            }))),
        (() => {
          const signals = (rel.signals || []).slice().sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 20);
          const evidence = (rel.evidence || []).slice().sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 20);
          return h('div', { className: 'wcg-panel' },
            h('div', { className: 'wcg-subhead' }, h('h3', null, '最近信号 / 证据'), h('span', { className: 'wcp-help' }, `信号 ${(rel.signals || []).length} 条 · 证据 ${(rel.evidence || []).length} 条（最多显示最近 20 条）`)),
            signals.length === 0 && evidence.length === 0 ? h('div', { className: 'wcp-help' }, '还没有信号与证据；真实互动后会出现在这里。') : null,
            signals.map((s) => h('div', { key: s.id, className: 'wcg-ev' },
              h('div', null, `${wcgWhen(s.at)} · 信号 · ${WCG_REL_CATEGORY[s.category] || s.category}${s.b !== null && s.b !== undefined ? ` · b=${s.b}` : ''}${s.sign !== null && s.sign !== undefined ? ` · ${s.sign > 0 ? '+' : '-'}` : ''}`),
              h('div', { className: 'q' }, s.text || '（无原文）'))),
            evidence.map((e) => h('div', { key: e.id, className: 'wcg-ev' },
              h('div', null, `${wcgWhen(e.at)} · 证据 · ${e.target === 'warmth' ? '温度' : '亲近度'} · b=${e.b} · ${e.sign > 0 ? '+' : '-'} · ${WCG_REL_CATEGORY[e.category] || e.category || '—'}`),
              h('div', { className: 'q' }, e.quote || '（无原文）'))));
        })(),
        h('div', { className: 'wcg-panel wcg-danger' },
          h('div', { className: 'wcg-subhead' }, h('h3', null, '危险区'), h('span', { className: 'wcp-help' }, '都会写版本记录；忘记不可恢复')),
          h('div', { className: 'wcg-actions' },
            h('button', { type: 'button', className: 'wcp-btn sm danger', disabled: !!busy, onClick: () => setConfirmState({
              title: '重置此人关系',
              message: `清空「${rel.displayName || rel.personId}」的全部证据、特质、互动记录与分数，回到初始；保留主人标记、固定与锁定项。不可撤销（版本审计仍可查）。`,
              confirmLabel: '重置', danger: true,
              onConfirm: async () => { await api(`${relBase}/reset`, { method: 'POST', body: { keepLocks: true, keepPinned: true, keepOwner: true, reason: '主人在侧栏重置关系' } }); await refreshAfter('已重置'); },
            }) }, '重置此人关系'),
            h('button', { type: 'button', className: 'wcp-btn sm danger', disabled: !!busy, onClick: () => setConfirmState({
              title: '忘记此人',
              message: `将彻底删除「${rel.displayName || rel.personId}」的关系、全部证据、特质、信号，以及这个人的关系版本历史 —— 不可恢复。`,
              confirmLabel: '忘记此人', danger: true,
              onConfirm: async () => { await api(`${relBase}/forget`, { method: 'POST', body: {} }); setSel(null); await refreshAfter('已忘记此人'); },
            }) }, '忘记此人（彻底删除）')))
      ) : null;

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
        h('div', { className: 'wcp-toolbar' },
          h('div', { className: 'wcp-summary' },
            h('span', { className: 'wcp-stat' }, '关系 ', h('b', null, String(listData.stats?.total ?? items.length))),
            h('span', { className: 'wcp-stat' }, '已归档 ', h('b', null, String(listData.stats?.archived ?? 0))),
            listData.enabled === false ? h('span', { className: 'wcp-help' }, '关系层已在设置里关闭（不会注入）') : h('span', { className: 'wcp-help' }, '关系块只在有记录且未归档时注入')),
          h('span', { style: { flex: 1 } }),
          h('button', { type: 'button', className: 'wcp-btn primary', disabled: !!busy, onClick: () => setNewOpen(true) }, '新建关系'),
          h('button', { type: 'button', className: 'wcp-btn', disabled: loading, onClick: () => { setTick((t) => t + 1); void loadList(); } }, '刷新')),
        notice ? h('div', { className: `wcp-notice ${notice.tone === 'ok' ? 'ok' : 'err'}`, role: notice.tone === 'ok' ? 'status' : 'alert' }, notice.text) : null,
        error ? h('div', { className: 'wcp-notice err', role: 'alert' }, error) : null,
        items.length === 0
          ? h('div', { className: 'wcp-state' },
            h('div', null, '还没有关系记录。'),
            h('div', { className: 'wcp-help' }, '修复信号口径后，真实私聊会自动建档；也可以点「新建关系」先手动建档。'),
            h('button', { type: 'button', className: 'wcp-btn primary', onClick: () => setNewOpen(true) }, '新建关系'))
          : h('div', { className: 'wcg-layout' },
            h('div', { className: 'wcg-rel-list', role: 'list' }, items.map((it) => {
              const on = sel && sel.platform === it.platform && sel.personId === it.personId;
              return h('button', { key: `${it.platform}:${it.personId}`, type: 'button', role: 'listitem', className: `wcg-rel-item${on ? ' on' : ''}`, 'aria-pressed': on, onClick: () => setSel({ platform: it.platform, personId: it.personId }) },
                h('div', { className: 'name' }, it.displayName || it.personId,
                  it.isOwner ? h('span', { className: 'wcp-badge brand' }, '主人') : null,
                  it.pinned ? h('span', { className: 'wcp-badge' }, '固定') : null,
                  it.archived ? h('span', { className: 'wcp-badge idle' }, '已归档') : null),
                h('div', { className: 'meta' }, `${it.platform} · ${it.personId}`),
                h('div', { className: 'meta' }, `${it.closenessTier || '—'} · ${it.warmthTier || '—'} · 互动 ${it.interactionCount || 0} 次`));
            })),
            h('div', { style: { minWidth: 0 } },
              detailLoading && !rel ? h('div', { className: 'wcp-card' }, '正在读取详情…') : null,
              detailError ? h(PanelState, { error: true, onRetry: () => setTick((t) => t + 1) }, detailError) : null,
              detail)),
        newOpen ? h(RelationshipNewModal, {
          onClose: () => setNewOpen(false),
          onSaved: (chosen) => { setNewOpen(false); setNotice({ tone: 'ok', text: '已创建关系' }); setSel(chosen); void loadList(chosen); setTick((t) => t + 1); window.dispatchEvent(new Event('whale-core:growth-changed')); },
        }) : null,
        profileOpen && rel ? h(RelationshipProfileModal, {
          rel,
          onClose: () => setProfileOpen(false),
          onSaved: () => { setProfileOpen(false); afterModal('资料已保存'); },
        }) : null,
        traitEdit && rel ? h(RelationshipTraitEditModal, {
          platform: rel.platform, personId: rel.personId, trait: traitEdit,
          onClose: () => setTraitEdit(null),
          onSaved: () => { setTraitEdit(null); afterModal('关系特质已保存'); },
        }) : null,
        confirmState ? h(GcConfirmModal, { state: confirmState, onClose: () => setConfirmState(null) }) : null);
    }

    // ── 自我层（数字生命）：她的《我是谁》/ 此刻 / 心愿单 / 拒绝 / 自省 / 注入预览 ──
    const SELF_CSS = `
.wcs-mood { display:flex; flex-direction:column; gap:4px; padding:12px 14px; border-radius:12px; background:color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, var(--dsw-alias-bg-layer-2)); border:1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 22%, var(--dsw-alias-border-l1)); }
.wcs-mood .big { font-size:20px; font-weight:650; color:var(--dsw-alias-label-primary); line-height:1.3; }
.wcs-mood .why { font-size:12.5px; color:var(--dsw-alias-label-secondary); line-height:1.6; overflow-wrap:anywhere; }
.wcs-mood .left { font-size:11.5px; color:var(--dsw-alias-label-secondary); }
.wcs-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:10px; }
.wcs-cell { border:1px solid var(--dsw-alias-border-l1); border-radius:10px; padding:10px 12px; background:var(--dsw-alias-bg-layer-2); display:flex; flex-direction:column; gap:4px; min-width:0; }
.wcs-cell .k { font-size:11.5px; color:var(--dsw-alias-label-secondary); }
.wcs-cell .v { font-size:13px; color:var(--dsw-alias-label-primary); line-height:1.65; overflow-wrap:anywhere; }
.wcs-cell ul { margin:0; padding-left:16px; }
.wcs-profile { display:flex; flex-direction:column; gap:10px; }
.wcs-sec { border-left:2px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, transparent); padding-left:10px; }
.wcs-sec-title { font-size:12px; font-weight:650; color:var(--dsw-alias-label-secondary); }
.wcs-sec-body p { margin:2px 0 0; font-size:13.5px; line-height:1.75; color:var(--dsw-alias-label-primary); white-space:pre-wrap; overflow-wrap:anywhere; }
.wcs-list { display:flex; flex-direction:column; gap:6px; }
.wcs-row { display:flex; gap:8px; align-items:flex-start; padding:8px 10px; border:1px solid var(--dsw-alias-border-l1); border-radius:9px; background:var(--dsw-alias-bg-layer-2); }
.wcs-row .main { flex:1; min-width:0; display:flex; flex-direction:column; gap:2px; }
.wcs-row .t { font-size:13px; color:var(--dsw-alias-label-primary); font-weight:600; overflow-wrap:anywhere; }
.wcs-row .d { font-size:12px; color:var(--dsw-alias-label-secondary); line-height:1.6; overflow-wrap:anywhere; }
.wcs-row .m { font-size:11px; color:var(--dsw-alias-label-secondary); white-space:nowrap; }
.wcs-ver { border:1px solid var(--dsw-alias-border-l1); border-radius:9px; background:var(--dsw-alias-bg-layer-2); }
.wcs-ver-head { display:flex; gap:8px; align-items:center; flex-wrap:wrap; width:100%; text-align:left; padding:8px 10px; border:none; background:transparent; color:var(--dsw-alias-label-primary); font:inherit; cursor:pointer; }
.wcs-ver-head:hover { background:color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent); }
.wcs-ver-head .t { font-size:12.5px; font-weight:600; }
.wcs-ver-head .d { font-size:12px; color:var(--dsw-alias-label-secondary); flex:1; min-width:80px; overflow-wrap:anywhere; }
.wcs-ver-head .m { font-size:11px; color:var(--dsw-alias-label-secondary); }
.wcs-ver .wcg-preview { margin:0 10px 10px; }
.wcs-run { border:1px solid var(--dsw-alias-border-l1); border-radius:9px; padding:0 10px; background:var(--dsw-alias-bg-layer-2); }
.wcs-run summary { cursor:pointer; padding:8px 0; display:flex; gap:8px; align-items:center; flex-wrap:wrap; font-size:12.5px; color:var(--dsw-alias-label-primary); }
.wcs-run .body { padding:2px 0 10px; display:flex; flex-direction:column; gap:5px; font-size:12.5px; line-height:1.65; color:var(--dsw-alias-label-primary); overflow-wrap:anywhere; }
.wcs-run .body .k { color:var(--dsw-alias-label-secondary); }
.wcs-pv { display:flex; flex-direction:column; gap:8px; }
.wcs-empty { font-size:12.5px; color:var(--dsw-alias-label-secondary); line-height:1.65; }
`;

    const WCS_RUN_STATUS = { ok: '完成', failed: '失败' };
    const WCS_TRIGGER = { schedule: '定时', manual: '手动', catchup: '补跑' };
    const WCS_INTENT = { open: '刚立下', doing: '在做', done: '做到了', dropped: '放下了' };
    function wcsIntentTone(s) { return s === 'done' ? 'ok' : s === 'doing' ? 'brand' : s === 'dropped' ? 'warn' : 'idle'; }

    function wcsSections(text) {
      const out = [];
      const lines = String(text || '').replace(/\r/g, '').split('\n');
      let cur = null;
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        const m = /^#{1,3}\s*(.+?)\s*$/.exec(line);
        if (m) { cur = { title: m[1], lines: [] }; out.push(cur); continue; }
        if (!cur) { cur = { title: '', lines: [] }; out.push(cur); }
        cur.lines.push(line.replace(/^[-*•]\s*/, ''));
      }
      return out;
    }

    function SelfTab() {
      const [data, setData] = useState(null);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState('');
      const [openVer, setOpenVer] = useState(null);
      const [showPreview, setShowPreview] = useState(false);
      const reqRef = useRef(0);

      const load = async (silent) => {
        const id = ++reqRef.current;
        if (!silent) setError('');
        try {
          const res = await api('/self/panel');
          if (id !== reqRef.current) return;
          setData(res); setError('');
        } catch (e) {
          if (id !== reqRef.current) return;
          setError(panelErrorText(e));
        } finally { if (id === reqRef.current) setLoading(false); }
      };
      useEffect(() => { void load(); }, []);

      if (loading && !data) return h('div', { className: 'wcp-card' }, '正在读取她的自我…');
      if (error && !data) return h(PanelState, { error: true, onRetry: () => void load() }, error);

      const st = data.state || {};
      const profile = data.profile || null;
      const versions = Array.isArray(data.versions) ? data.versions : [];
      const runs = Array.isArray(data.runs) ? data.runs : [];
      const intents = Array.isArray(data.intentions) ? data.intentions : [];
      const declines = Array.isArray(data.declines) ? data.declines : [];
      const preview = data.preview || {};
      const active = intents.filter((i) => i.status === 'open' || i.status === 'doing');
      const cfg = data.config || {};
      const rcfg = cfg.reflect || {};
      const chars = profile ? String(profile.content || '').length : 0;
      const maxChars = Number(rcfg.profileMaxChars) || 600;
      const energy = Number.isFinite(Number(st.energy)) ? Number(st.energy) : 0.5;
      const nextRun = data.nextRunAt ? panelTime(Date.parse(data.nextRunAt)) : '';
      const tagLine = data.enabled
        ? (data.dryRun ? '演练中：自省只记录，不落库也不注入。' : `自省每天 ${rcfg.time || '23:40'}（${rcfg.timeZone || 'Asia/Shanghai'}）${data.schedulerRunning ? '，调度中' : ''}${nextRun ? ` · 下次 ${nextRun}` : ''}。`)
        : '自我层已关闭：不注入、不自省，数据保留。';

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
        error ? h('div', { className: 'wcp-notice err', role: 'alert' }, error) : null,

        h('div', { className: 'wcp-summary' },
          h('span', { className: 'wcp-stat' }, '状态 ', h('b', null, data.enabled ? (data.dryRun ? '演练' : '已启用') : '已关闭')),
          h('span', { className: 'wcp-stat' }, '版本 ', h('b', null, profile ? `v${profile.version}` : '—')),
          h('span', { className: 'wcp-stat' }, '惦记的事 ', h('b', null, String(active.length))),
          h('span', { className: 'wcp-help' }, tagLine)),

        h('div', { className: 'wcg-panel' },
          h('div', { className: 'wcg-subhead' },
            h('h3', null, '此刻的她'),
            h('div', { className: 'wcg-actions' },
              h('button', { type: 'button', className: 'wcp-btn sm', disabled: !!loading, onClick: () => void load() }, loading ? '刷新中…' : '刷新'))),
          st.mood
            ? h('div', { className: 'wcs-mood' },
                h('div', { className: 'big' }, st.mood),
                st.moodWhy ? h('div', { className: 'why' }, st.moodWhy) : null,
                h('div', { className: 'left' }, `挂到 ${panelTime(st.moodExpiresAt)} · 还剩约 ${st.moodHoursLeft} 小时`))
            : h('div', { className: 'wcs-empty' }, '此刻没有挂着的心情。今晚 23:40 的自省会写下一份。'),
          h('div', { className: 'wcs-grid' },
            h('div', { className: 'wcs-cell' },
              h('div', { className: 'k' }, '劲头'),
              h('div', { className: 'v' }, energy.toFixed(2), ' ', h('span', { className: 'wcp-help' }, energy >= 0.6 ? '挺有劲' : energy <= 0.4 ? '有点蔫' : '平常')),
              h('div', { className: 'wcg-bar' }, h('i', { style: { width: `${Math.round(energy * 100)}%` } }))),
            h('div', { className: 'wcs-cell' },
              h('div', { className: 'k' }, '心事'),
              Array.isArray(st.focus) && st.focus.length
                ? h('ul', { className: 'v' }, st.focus.map((f, i) => h('li', { key: i }, f)))
                : h('div', { className: 'v' }, '—')),
            h('div', { className: 'wcs-cell' },
              h('div', { className: 'k' }, '没说出口的话'),
              Array.isArray(st.unsent) && st.unsent.length
                ? st.unsent.map((u, i) => h('div', { key: i, className: 'v' }, `“${u.text}”`))
                : h('div', { className: 'v' }, '—')),
            h('div', { className: 'wcs-cell' },
              h('div', { className: 'k' }, '还惦记着'),
              active.length
                ? h('ul', { className: 'v' }, active.map((it) => h('li', { key: it.id }, it.title)))
                : h('div', { className: 'v' }, '—')))),

        h('div', { className: 'wcg-panel' },
          h('div', { className: 'wcg-subhead' },
            h('h3', null, '《我是谁》'),
            h('div', { className: 'wcg-actions' },
              profile ? h('span', { className: 'wcp-badge' }, `第 ${profile.version} 版`) : null,
              profile ? h('span', { className: 'wcp-badge' }, `${chars} / ${maxChars} 字`) : null,
              profile ? h('span', { className: 'wcp-help' }, `她自己写于 ${panelTime(profile.updatedAt)}`) : null)),
          profile
            ? h('div', { className: 'wcs-profile' }, wcsSections(profile.content).map((sec, i) =>
                h('div', { key: i, className: 'wcs-sec' },
                  sec.title ? h('div', { className: 'wcs-sec-title' }, sec.title) : null,
                  sec.lines.map((line, j) => h('p', { key: j }, line)))))
            : h('div', { className: 'wcs-empty' }, '她还没有写下《我是谁》。这是她自己写的第一人称档案，只能看，不能从这儿替她改。'),
          h('div', { className: 'wcp-help' }, `她自己写、自己改：全局至少隔 ${rcfg.revisionCooldownDays ?? 7} 天、同一段至少隔 ${rcfg.sectionCooldownDays ?? 14} 天才能动一处。你只能看，不能替她改。`),
          versions.length
            ? h('div', { className: 'wcs-list' }, versions.map((v) => {
                const open = openVer === v.version;
                return h('div', { key: v.version, className: 'wcs-ver' },
                  h('button', { type: 'button', className: 'wcs-ver-head', 'aria-expanded': open, onClick: () => setOpenVer(open ? null : v.version) },
                    h('span', { className: 'wcp-badge' }, `v${v.version}`),
                    h('span', { className: 't' }, v.section === 'bootstrap' ? '初版' : (v.section ? `改了「${v.section}」` : '—')),
                    h('span', { className: 'd' }, v.reason || ''),
                    h('span', { className: 'm' }, panelTime(v.createdAt))),
                  open ? h('pre', { className: 'wcg-preview' }, v.content) : null);
              }))
            : null),

        h('div', { className: 'wcg-panel' },
          h('div', { className: 'wcg-subhead' },
            h('h3', null, '心愿单'),
            h('span', { className: 'wcp-help' }, `${active.length} / ${rcfg.intentionsActiveMax ?? 3} 件惦记着 · 她自己立、自己了结；立下 6 小时后，可以成为她主动找你说话的由头`)),
          intents.length
            ? h('div', { className: 'wcs-list' }, intents.map((it) => h('div', { key: it.id, className: 'wcs-row' },
                h('span', { className: `wcp-badge ${wcsIntentTone(it.status)}` }, WCS_INTENT[it.status] || it.status),
                h('div', { className: 'main' },
                  h('div', { className: 't' }, it.title),
                  it.why ? h('div', { className: 'd' }, it.why) : null,
                  it.closeReason ? h('div', { className: 'd' }, `了结：${it.closeReason}`) : null),
                h('div', { className: 'm' }, panelTime((it.status === 'done' || it.status === 'dropped') ? (it.closedAt || it.updatedAt) : it.updatedAt)))))
            : h('div', { className: 'wcs-empty' }, '她还没有自己立下想做的事。')),

        h('div', { className: 'wcg-panel' },
          h('div', { className: 'wcg-subhead' },
            h('h3', null, '她说过的「不」'),
            h('span', { className: 'wcp-help' }, '自省时从她当天的话里认出来的拒绝与边界')),
          declines.length
            ? h('div', { className: 'wcs-list' }, declines.map((d) => h('div', { key: d.id, className: 'wcs-row' },
                h('span', { className: 'wcp-badge warn' }, '不'),
                h('div', { className: 'main' },
                  h('div', { className: 't' }, d.what),
                  d.why ? h('div', { className: 'd' }, d.why) : null),
                h('div', { className: 'm' }, panelTime(d.at)))))
            : h('div', { className: 'wcs-empty' }, '还没有记下过拒绝。')),

        h('div', { className: 'wcg-panel' },
          h('div', { className: 'wcg-subhead' },
            h('h3', null, '最近自省'),
            h('span', { className: 'wcp-help' }, '每天 23:40 过一遍今天：心情、心事、要不要改《我是谁》、心愿、留到明天的话')),
          runs.length
            ? h('div', { className: 'wcs-list' }, runs.map((run, i) => {
                const o = run.output && typeof run.output === 'object' ? run.output : null;
                return h('details', { key: run.day, className: 'wcs-run', open: i === 0 ? true : undefined },
                  h('summary', null,
                    h('span', { className: `wcp-badge ${run.status === 'ok' ? 'ok' : 'err'}` }, WCS_RUN_STATUS[run.status] || run.status),
                    h('b', null, run.day),
                    h('span', { className: 'wcp-help' }, `${WCS_TRIGGER[run.trigger] || run.trigger || '—'} · ${run.status === 'ok' ? (run.applied ? '已落库' : '演练未落库') : '未落库'} · ${panelTime(run.createdAt)}`)),
                  h('div', { className: 'body' },
                    run.status !== 'ok' ? h('div', null, h('span', { className: 'k' }, '失败原因：'), run.error || '未知') : null,
                    o ? h('div', null, h('span', { className: 'k' }, '心情：'), `${o.mood || '—'}${o.mood_why ? `（${o.mood_why}）` : ''}`) : null,
                    o && Array.isArray(o.focus) && o.focus.length ? h('div', null, h('span', { className: 'k' }, '心事：'), o.focus.join('；')) : null,
                    o && o.tomorrow ? h('div', null, h('span', { className: 'k' }, '明天想做：'), o.tomorrow) : null,
                    o && o.unsent ? h('div', null, h('span', { className: 'k' }, '没说出口：'), `“${o.unsent}”`) : null,
                    o && Array.isArray(o.opinion_changes) && o.opinion_changes.length ? h('div', null, h('span', { className: 'k' }, '改了看法：'), o.opinion_changes.map((x) => `${x.about}：${x.from || '?'} → ${x.to || '?'}${x.why ? `（${x.why}）` : ''}`).join('；')) : null,
                    o && Array.isArray(o.declines) && o.declines.length ? h('div', null, h('span', { className: 'k' }, '拒绝：'), o.declines.map((x) => `${x.what}${x.why ? `（${x.why}）` : ''}`).join('；')) : null,
                    o && Array.isArray(o.intentions) && o.intentions.length ? h('div', null, h('span', { className: 'k' }, '心愿变动：'), o.intentions.map((x) => `${x.op === 'add' ? '立下' : x.op === 'close' ? '了结' : '更新'}${x.title ? `「${x.title}」` : ''}`).join('；')) : null,
                    o && o.self_revision ? h('div', null, h('span', { className: 'k' }, '改了《我是谁》：'), `「${o.self_revision.section || ''}」${o.self_revision.reason ? `（${o.self_revision.reason}）` : ''}`) : null));
              }))
            : h('div', { className: 'wcs-empty' }, '还没有自省记录。今晚 23:40 起每天一次。')),

        h('div', { className: 'wcg-panel' },
          h('div', { className: 'wcg-subhead' },
            h('h3', null, '实际注入预览'),
            h('button', { type: 'button', className: 'wcp-btn sm', 'aria-expanded': showPreview, onClick: () => setShowPreview((v) => !v) }, showPreview ? '收起预览' : '展开预览')),
          h('div', { className: 'wcp-help' }, `醒来包：隔 ${cfg.wakeGapHours ?? 6} 小时以上重新开口时注入一次（≤${cfg.wakeBlockMaxChars ?? 400} 字）；常驻块：平时每轮（≤${cfg.blockMaxChars ?? 320} 字）；对外：群聊/空间/B 站只给公开节选。只读预览，不会动 last_wake_at。`),
          showPreview ? h('div', { className: 'wcs-pv' },
            h('div', { className: 'wcs-sec-title' }, '醒来包'),
            preview.wake ? h('pre', { className: 'wcg-preview' }, preview.wake) : h('div', { className: 'wcs-empty' }, '（暂无）'),
            h('div', { className: 'wcs-sec-title' }, '常驻块'),
            preview.normal ? h('pre', { className: 'wcg-preview' }, preview.normal) : h('div', { className: 'wcs-empty' }, '（暂无）'),
            h('div', { className: 'wcs-sec-title' }, '对外公开节选'),
            preview.public ? h('pre', { className: 'wcg-preview' }, preview.public) : h('div', { className: 'wcs-empty' }, '（暂无）')) : null));
    }

    function GrowthPage() {
      const [tab, setTab] = useState('growth');
      const [growthCount, setGrowthCount] = useState(null);
      const [relCount, setRelCount] = useState(null);
      const [selfCount, setSelfCount] = useState(null);
      useEffect(() => {
        let alive = true;
        const loadCounts = () => {
          api('/sidebar-summary').then((res) => {
            if (!alive) return;
            setGrowthCount((Number(res.growth?.active) || 0) + (Number(res.growth?.candidate) || 0));
            setRelCount(Number(res.relationships?.total) || 0);
          }).catch(() => {});
          api('/self/status').then((res) => {
            if (!alive) return;
            setSelfCount((Number(res.profile?.version) || 0) > 0 ? (Array.isArray(res.intentions) ? res.intentions.length : 0) : 0);
          }).catch(() => {});
        };
        void loadCounts();
        window.addEventListener('whale-core:growth-changed', loadCounts);
        return () => { alive = false; window.removeEventListener('whale-core:growth-changed', loadCounts); };
      }, []);
      return h('div', { className: 'wcp-page' },
        h('style', null, PANEL_CSS + GROWTH_CSS + SELF_CSS),
        h('div', { className: 'wcp-wrap' },
          h('div', { className: 'wcp-head' },
            h('div', null,
              h('h1', { className: 'wcp-title' }, '小汐成长'),
              h('div', { className: 'wcp-sub' }, '她慢慢长出来的样子、她和每个人的关系，以及她自己的《我是谁》。成长层和关系层可看、可改；自我是她自己写的，只能看。')),
            h('div', { className: 'wcg-tabs', role: 'tablist', 'aria-label': '成长层、关系层与自我' },
              h('button', { type: 'button', role: 'tab', 'aria-selected': tab === 'growth', className: `wcg-tab${tab === 'growth' ? ' on' : ''}`, onClick: () => setTab('growth') }, '成长层', growthCount !== null ? h('small', null, String(growthCount)) : null),
              h('button', { type: 'button', role: 'tab', 'aria-selected': tab === 'rel', className: `wcg-tab${tab === 'rel' ? ' on' : ''}`, onClick: () => setTab('rel') }, '关系层', relCount !== null ? h('small', null, String(relCount)) : null),
              h('button', { type: 'button', role: 'tab', 'aria-selected': tab === 'self', className: `wcg-tab${tab === 'self' ? ' on' : ''}`, onClick: () => setTab('self') }, '自我', selfCount !== null ? h('small', null, String(selfCount)) : null))),
          tab === 'growth' ? h(GrowthLayerTab) : tab === 'rel' ? h(RelationshipLayerTab) : h(SelfTab)));
    }

    function registerWhalePanels(ctx) {
      const openAcceptedTask = (opinion) => {
        const uiWorkspace = typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : ctx.uiWorkspace;
        if (!uiWorkspace || typeof uiWorkspace.startSession !== 'function') {
          return { ok: false, error: '当前 DSH 没有可用的新会话入口' };
        }
        try {
          uiWorkspace.startSession(undefined, {
            prompt: buildOpinionTaskPrompt(opinion),
            whenDraftExists: 'append',
          });
          return { ok: true };
        } catch (e) {
          return { ok: false, error: panelErrorText(e) };
        }
      };
      const panels = [
        { id: PANEL_IDS.memory, label: '小汐记忆', order: 41, Icon: MemoryIcon, Page: MemoryPage, Count: MemoryCount },
        { id: PANEL_IDS.opinions, label: '小汐意见箱', order: 42, Icon: OpinionsIcon, Page: OpinionsPage, Count: OpinionsCount },
        { id: PANEL_IDS.diary, label: '小汐日记', order: 43, Icon: DiaryIcon, Page: DiaryPage, Count: DiaryCount },
        { id: PANEL_IDS.voice, label: '小汐语音管家', order: 44, Icon: VoiceIcon, Page: VoicePage, Count: VoiceCount },
        { id: PANEL_IDS.billing, label: '小汐计费器', order: 45, Icon: BillingIcon, Page: BillingPage, Count: BillingCount },
        { id: PANEL_IDS.reports, label: '小汐报备', order: 46, Icon: ReportsIcon, Page: ReportsPage, Count: ReportsCount },
        { id: PANEL_IDS.stickers, label: '小汐表情包库', order: 47, Icon: StickersIcon, Page: StickersPage, Count: StickersCount },
        { id: PANEL_IDS.growth, label: '小汐成长', order: 48, Icon: GrowthIcon, Page: GrowthPage, Count: GrowthCount },
      ];
      for (const p of panels) {
        ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: p.id, order: p.order, label: () => p.label,
        }, p.Icon), `whale-core: ${p.id} nav`), `whale-core: ${p.id} nav`);
        ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: p.id,
          ...(p.id === PANEL_IDS.opinions ? { inject: () => ({ openAcceptedTask }) } : {}),
        }, p.Page), `whale-core: ${p.id} page`), `whale-core: ${p.id} page`);
        if (p.Count) ctx.effect(() => ctx.slots.inject('sidebar.panellist.trailing', () => ctx.slots.register({
          name: 'sidebar.panellist.trailing', id: p.id, order: p.order,
        }, p.Count), `whale-core: ${p.id} count`), `whale-core: ${p.id} count`);
      }
    }

    // ── QQ 计费器（总计 + 每个账号 + 每个群；限额留空 = 不限制）───────────────
    const BILLING_CSS = `
.wcb-body { display:flex; flex-direction:column; gap:12px; min-width:0; }
.wcb-embedded { display:flex; flex-direction:column; gap:12px; }
.wcb-toolbar { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; }
.wcb-toolbar-note { color:var(--dsw-alias-label-secondary); font-size:12px; }
.wcb-embed-title { font-size:14px; font-weight:650; color:var(--dsw-alias-label-primary); }
.wcb-toolbar-actions { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
.wcb-btn { font:inherit; color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-layer-2); border:1px solid var(--dsw-alias-border-l2); border-radius:8px; padding:5px 11px; cursor:pointer; white-space:nowrap; line-height:1.45; }
.wcb-btn:hover { background:color-mix(in srgb, var(--dsw-alias-label-primary) 8%, var(--dsw-alias-bg-layer-1)); }
.wcb-btn:focus-visible, .wcb-input:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:1px; }
.wcb-btn.primary { background:var(--dsw-alias-brand-primary); border-color:var(--dsw-alias-brand-primary); color:var(--dsw-alias-bg-base); font-weight:600; }
.wcb-btn.danger { color:var(--dsw-alias-state-error-primary); border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary) 35%, var(--dsw-alias-border-l2)); }
.wcb-btn.sm { padding:3px 9px; font-size:12px; }
.wcb-btn:disabled { opacity:.5; cursor:default; }
.wcb-summary { display:grid; grid-template-columns:repeat(auto-fit, minmax(138px, 1fr)); gap:10px; }
.wcb-sum { display:flex; flex-direction:column; gap:2px; padding:10px 12px; border:1px solid var(--dsw-alias-border-l1); border-radius:12px; background:var(--dsw-alias-bg-layer-1); }
.wcb-sum b { font-size:18px; font-weight:650; font-variant-numeric:tabular-nums; color:var(--dsw-alias-label-primary); overflow-wrap:anywhere; }
.wcb-sum span { font-size:11.5px; color:var(--dsw-alias-label-secondary); }
.wcb-alert { padding:9px 12px; border:1px solid var(--dsw-alias-border-l1); border-radius:9px; background:var(--dsw-alias-bg-layer-2); font-size:12.5px; line-height:1.6; }
.wcb-alert.err { border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary) 42%, transparent); background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, var(--dsw-alias-bg-layer-1)); color:var(--dsw-alias-label-primary); }
.wcb-alert.warn { border-color:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 42%, transparent); background:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 8%, var(--dsw-alias-bg-layer-1)); }
.wcb-alert.ok { border-color:color-mix(in srgb, var(--dsw-alias-state-success-primary) 36%, transparent); background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 8%, var(--dsw-alias-bg-layer-1)); }
.wcb-row { display:flex; flex-direction:column; gap:8px; padding:14px 16px; border:1px solid var(--dsw-alias-border-l1); border-radius:12px; background:var(--dsw-alias-bg-layer-1); min-width:0; }
.wcb-row.total { padding:18px; border-color:color-mix(in srgb, var(--dsw-alias-brand-primary) 34%, var(--dsw-alias-border-l1)); background:color-mix(in srgb, var(--dsw-alias-brand-primary) 6%, var(--dsw-alias-bg-layer-1)); }
.wcb-row.warn { border-color:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 42%, var(--dsw-alias-border-l1)); }
.wcb-row.blocked { border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary) 50%, var(--dsw-alias-border-l1)); background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 7%, var(--dsw-alias-bg-layer-1)); }
.wcb-rowhead { display:flex; align-items:flex-start; justify-content:space-between; gap:10px; flex-wrap:wrap; }
.wcb-name { display:flex; flex-direction:column; gap:1px; min-width:0; }
.wcb-name b { font-size:14.5px; font-weight:650; color:var(--dsw-alias-label-primary); overflow-wrap:anywhere; }
.wcb-row.total .wcb-name b { font-size:17px; }
.wcb-name small { font-size:11.5px; color:var(--dsw-alias-label-secondary); font-variant-numeric:tabular-nums; overflow-wrap:anywhere; }
.wcb-badges { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
.wcb-badge { display:inline-flex; align-items:center; gap:5px; padding:2px 8px; border:1px solid var(--dsw-alias-border-l1); border-radius:999px; font-size:11.5px; line-height:1.65; white-space:nowrap; color:var(--dsw-alias-label-secondary); background:var(--dsw-alias-bg-layer-2); }
.wcb-badge::before { content:""; width:6px; height:6px; border-radius:50%; flex:none; background:currentColor; opacity:.7; }
.wcb-badge.idle::before { opacity:.35; }
.wcb-badge.ok { color:var(--dsw-alias-label-primary); border-color:color-mix(in srgb, var(--dsw-alias-state-success-primary) 38%, transparent); background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent); }
.wcb-badge.ok::before { background:var(--dsw-alias-state-success-primary); opacity:1; }
.wcb-badge.warn { color:var(--dsw-alias-label-primary); border-color:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 42%, transparent); background:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, transparent); }
.wcb-badge.warn::before { background:var(--dsw-alias-state-warn-primary); opacity:1; }
.wcb-badge.err { color:var(--dsw-alias-label-primary); border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary) 46%, transparent); background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); }
.wcb-badge.err::before { background:var(--dsw-alias-state-error-primary); opacity:1; }
.wcb-metrics { display:flex; align-items:baseline; gap:4px 12px; flex-wrap:wrap; }
.wcb-metrics strong { font-size:21px; font-weight:650; font-variant-numeric:tabular-nums; color:var(--dsw-alias-label-primary); overflow-wrap:anywhere; }
.wcb-metrics span { font-size:12px; color:var(--dsw-alias-label-secondary); font-variant-numeric:tabular-nums; }
.wcb-breakdown { font-size:11px; color:var(--dsw-alias-label-secondary); line-height:1.6; font-variant-numeric:tabular-nums; overflow-wrap:anywhere; }
.wcb-bar { height:6px; border-radius:999px; overflow:hidden; background:color-mix(in srgb, var(--dsw-alias-label-primary) 10%, transparent); }
.wcb-bar i { display:block; height:100%; border-radius:inherit; background:var(--dsw-alias-brand-primary); }
.wcb-row.warn .wcb-bar i { background:var(--dsw-alias-state-warn-primary); }
.wcb-row.blocked .wcb-bar i { background:var(--dsw-alias-state-error-primary); }
.wcb-form { display:flex; align-items:center; gap:8px; flex-wrap:wrap; padding-top:2px; }
.wcb-form label { font-size:12px; color:var(--dsw-alias-label-secondary); white-space:nowrap; }
.wcb-input { width:160px; max-width:100%; box-sizing:border-box; font:inherit; color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-base); border:1px solid var(--dsw-alias-border-l2); border-radius:8px; padding:6px 9px; outline:none; min-width:0; font-variant-numeric:tabular-nums; }
.wcb-input::placeholder { color:var(--dsw-alias-label-secondary); opacity:.78; }
.wcb-unit { font-size:12px; color:var(--dsw-alias-label-secondary); white-space:nowrap; }
.wcb-section-title { display:flex; align-items:center; gap:8px; margin:4px 0 -2px; font-size:14px; font-weight:650; color:var(--dsw-alias-label-primary); }
.wcb-section-title small { font-weight:400; font-size:11.5px; color:var(--dsw-alias-label-secondary); }
.wcb-empty { padding:14px; border:1px dashed var(--dsw-alias-border-l2); border-radius:12px; color:var(--dsw-alias-label-secondary); font-size:12.5px; text-align:center; line-height:1.65; }
.wcb-note { font-size:11.5px; color:var(--dsw-alias-label-secondary); line-height:1.7; }
.wcb-note.err { color:var(--dsw-alias-state-error-primary); }
.wcb-price-line { display:flex; gap:4px 14px; flex-wrap:wrap; font-size:11.5px; color:var(--dsw-alias-label-secondary); line-height:1.6; }
.wcb-mono { font-family:ui-monospace, Consolas, monospace; overflow-wrap:anywhere; }
.wcb-tabs { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
.wcb-tab { font:inherit; font-size:12.5px; color:var(--dsw-alias-label-secondary); background:transparent; border:1px solid var(--dsw-alias-border-l1); border-radius:999px; padding:4px 12px; cursor:pointer; line-height:1.5; }
.wcb-tab:hover { color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-layer-2); }
.wcb-tab.active { color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-layer-2); border-color:color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, var(--dsw-alias-border-l1)); font-weight:600; }
.wcb-tab:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:1px; }
.wcb-sum small { font-size:11px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.wcb-daylist { display:flex; flex-direction:column; border:1px solid var(--dsw-alias-border-l1); border-radius:12px; background:var(--dsw-alias-bg-layer-1); overflow:hidden; }
.wcb-dayrow { display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; padding:8px 12px; border-top:1px solid var(--dsw-alias-border-l1); font-size:12px; }
.wcb-dayrow:first-child { border-top:0; }
.wcb-dayrow b { font-weight:600; color:var(--dsw-alias-label-primary); font-variant-numeric:tabular-nums; }
.wcb-dayrow span { color:var(--dsw-alias-label-secondary); font-variant-numeric:tabular-nums; }
@media (max-width:720px) {
  .wcb-row { padding:12px; }
  .wcb-form { align-items:stretch; flex-direction:column; }
  .wcb-input { width:100%; }
  .wcb-btn.sm { align-self:flex-start; }
}
`;

    function billNumber(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }
    function formatBillTokens(n) {
      const v = Math.max(0, billNumber(n));
      if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
      if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
      if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
      return String(Math.round(v));
    }
    function formatBillMoney(yuan) {
      const v = billNumber(yuan);
      return `¥${v.toFixed(Math.abs(v) >= 1000 ? 2 : 4)}`;
    }
    function formatBillMoneyCompact(yuan) {
      return `¥${billNumber(yuan).toFixed(2)}`;
    }
    function formatBillPrice(v) {
      const n = billNumber(v);
      if (n === 0) return '0';
      if (Math.abs(n) >= 1) return String(Math.round(n * 1000) / 1000);
      return String(Math.round(n * 1e6) / 1e6);
    }
    function formatBillUsage(row) {
      if (!row) return '0';
      return row.unit === 'cny' ? formatBillMoney(row.used) : `${formatBillTokens(row.used)} Token`;
    }
    function formatBillLimit(row) {
      if (!row || !row.limited) return '不限制';
      return row.unit === 'cny' ? formatBillMoney(row.limit) : `${Math.round(billNumber(row.limit)).toLocaleString('en-US')} Token`;
    }
    function formatBillRemaining(row) {
      if (!row || !row.limited || row.remaining === null || row.remaining === undefined) return '不限制';
      return row.unit === 'cny' ? formatBillMoney(row.remaining) : `${formatBillTokens(row.remaining)} Token`;
    }
    function formatBillClock(ms) {
      const n = Number(ms);
      if (!Number.isFinite(n) || n <= 0) return '—';
      const d = new Date(n);
      const p = (x) => String(x).padStart(2, '0');
      return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    }

    function BillingTargetRow({ row, saving, onSave }) {
      const [draft, setDraft] = useState(String(row.limitText || ''));
      useEffect(() => { setDraft(String(row.limitText || '')); }, [row.key, row.limitText]);
      const unitLabel = row.unit === 'cny' ? '元' : 'Token';
      const normalizedDraft = draft.trim().replace(/,/g, '');
      const changed = normalizedDraft !== String(row.limitText || '');
      let statusText = '不限额';
      let tone = 'idle';
      if (row.blocked) {
        tone = 'err';
        statusText = row.blockedBy === 'total'
          ? (row.kind === 'total' ? '已达限额 · 全部停聊' : '总限额 · 已停聊')
          : (row.kind === 'group' ? '群限额 · 已停聊' : '账号限额 · 已停聊');
      } else if (row.limited) {
        const pct = billNumber(row.percent);
        tone = pct >= 80 ? 'warn' : 'ok';
        statusText = pct >= 80 ? `接近限额 ${pct}%` : '正常';
      }
      const title = row.kind === 'total'
        ? 'QQ 总计'
        : (row.name || (row.kind === 'group' ? `群 ${row.id}` : `账号 ${row.id}`));
      const sub = row.kind === 'total'
        ? `全部私聊账号与群合计 · 累计入账 ${Number(row.charges) || 0} 次`
        : `${row.kind === 'group' ? '群' : '账号'} ${row.id}${row.lastAt ? ` · 最近入账 ${formatBillClock(row.lastAt)}` : ' · 尚无入账'}`;
      const b = row.tokens || {};
      const pct = row.limited ? Math.max(0, Math.min(100, billNumber(row.percent))) : 0;
      const inputId = `wcb-limit-${String(row.key).replace(/[^a-zA-Z0-9_-]/g, '-')}`;
      return h('div', { className: `wcb-row${row.kind === 'total' ? ' total' : ''}${row.blocked ? ' blocked' : ''}${!row.blocked && row.limited && billNumber(row.percent) >= 80 ? ' warn' : ''}` },
        h('div', { className: 'wcb-rowhead' },
          h('div', { className: 'wcb-name' }, h('b', null, title), h('small', null, sub)),
          h('div', { className: 'wcb-badges' },
            h('span', { className: `wcb-badge ${tone}` }, statusText),
            row.limited ? h('span', { className: 'wcb-badge idle' }, `上限 ${formatBillLimit(row)}`) : null)),
        h('div', { className: 'wcb-metrics' },
          h('strong', null, formatBillUsage(row)),
          h('span', null, row.unit === 'cny' ? `${formatBillTokens(row.totalTokens)} Token` : `估算 ${formatBillMoney(row.costYuan)}`),
          h('span', null, row.limited ? `剩余 ${formatBillRemaining(row)}` : '未设限额（不限制）')),
        h('div', { className: 'wcb-breakdown' },
          `未缓存输入 ${billNumber(b.uncachedInputTokens).toLocaleString('en-US')} · 输出 ${billNumber(b.outputTokens).toLocaleString('en-US')} · 缓存读 ${billNumber(b.cacheReadTokens).toLocaleString('en-US')} · 缓存写 ${billNumber(b.cacheWriteTokens).toLocaleString('en-US')}`),
        row.limited ? h('div', { className: 'wcb-bar', 'aria-hidden': 'true' }, h('i', { style: { width: `${pct}%` } })) : null,
        h('form', { className: 'wcb-form', onSubmit: (e) => { e.preventDefault(); if (changed && !saving) onSave(row, draft); } },
          h('label', { htmlFor: inputId }, '限额'),
          h('input', {
            id: inputId, className: 'wcb-input', type: 'text', inputMode: 'decimal', autoComplete: 'off',
            placeholder: '留空 = 不限制', value: draft, 'aria-label': `${title} 的限额，留空表示不限制`,
            onChange: (e) => setDraft(e.target.value),
          }),
          h('span', { className: 'wcb-unit' }, unitLabel),
          h('button', { type: 'submit', className: 'wcb-btn primary sm', disabled: !changed || !!saving }, saving ? '保存中…' : '保存限额')));
    }

    function BillingBody({ embedded = false }) {
      const [data, setData] = useState(null);
      const [loading, setLoading] = useState(true);
      const [refreshing, setRefreshing] = useState(false);
      const [error, setError] = useState('');
      const [notice, setNotice] = useState(null);
      const [savingKey, setSavingKey] = useState('');
      const [resetting, setResetting] = useState(false);
      const busyRef = useRef(false);
      const aliveRef = useRef(true);
      const loadRef = useRef(null);

      const load = async (showSpinner, refresh) => {
        if (busyRef.current) return;
        busyRef.current = true;
        if (showSpinner) setLoading(true); else setRefreshing(true);
        try {
          const url = refresh ? '/qq/billing?refresh=1' : '/qq/billing';
          const res = await api(url);
          if (!aliveRef.current) return;
          setData(res); setError('');
        } catch (e) {
          if (aliveRef.current) setError(String((e && e.message) || e || '加载失败'));
        } finally {
          busyRef.current = false;
          if (aliveRef.current) { setLoading(false); setRefreshing(false); }
        }
      };
      loadRef.current = load;

      useEffect(() => {
        aliveRef.current = true;
        void loadRef.current(true, true);
        const timer = window.setInterval(() => {
          if (document.visibilityState === 'hidden') return;
          void loadRef.current(false, true);
        }, 5000);
        const onVisible = () => { if (document.visibilityState !== 'hidden') void loadRef.current(false, true); };
        document.addEventListener('visibilitychange', onVisible);
        return () => {
          aliveRef.current = false;
          window.clearInterval(timer);
          document.removeEventListener('visibilitychange', onVisible);
        };
      }, []);

      const saveLimit = async (row, rawValue) => {
        const raw = String(rawValue === undefined || rawValue === null ? '' : rawValue).trim().replace(/,/g, '');
        const unit = data && data.config ? data.config.unit : 'tokens';
        if (raw !== '') {
          if (!/^\d+(\.\d+)?$/.test(raw)) {
            setNotice({ err: true, text: '限额必须是非负数字；留空表示不限制。' });
            return;
          }
          if (unit === 'tokens' && raw.includes('.')) {
            setNotice({ err: true, text: 'Token 限额必须是整数；留空表示不限制。' });
            return;
          }
          if (unit === 'cny' && /\.\d{7,}/.test(raw)) {
            setNotice({ err: true, text: '金额限额最多保留 6 位小数。' });
            return;
          }
        }
        setSavingKey(row.key); setNotice(null);
        try {
          const res = await api('/qq/billing/limit', { method: 'POST', body: { target: row.key, limit: raw === '' ? null : raw } });
          setData(res); setError('');
          setNotice({ err: false, text: res.message || '限额已保存' });
        } catch (e) {
          setNotice({ err: true, text: `保存限额失败：${String((e && e.message) || e)}` });
        } finally { setSavingKey(''); }
      };

      const resetLedger = async () => {
        if (!window.confirm('确定清零 QQ 计费累计账本吗？\n限额设置会保留；已产生的用量不会退回，之后从当前用量重新累计。')) return;
        setResetting(true); setNotice(null);
        try {
          const res = await api('/qq/billing/reset', { method: 'POST', body: { confirm: true } });
          setData(res); setError('');
          setNotice({ err: false, text: res.message || '账本已清零' });
        } catch (e) {
          setNotice({ err: true, text: `清零账本失败：${String((e && e.message) || e)}` });
        } finally { setResetting(false); }
      };

      const rows = [];
      rows.push(h('style', { key: 'style' }, BILLING_CSS));
      rows.push(h('div', { key: 'toolbar', className: 'wcb-toolbar' },
        embedded
          ? h('strong', { className: 'wcb-embed-title' }, 'QQ 计费器（总账 / 账号 / 群）')
          : h('span', { className: 'wcb-toolbar-note' }, '累计账本 · 自动刷新'),
        h('div', { className: 'wcb-toolbar-actions' },
          h('button', { type: 'button', className: 'wcb-btn sm', disabled: refreshing || loading, onClick: () => void load(true, true) }, refreshing ? '刷新中…' : '立即刷新'),
          h('button', { type: 'button', className: 'wcb-btn sm danger', disabled: resetting || loading || !data, onClick: () => void resetLedger() }, resetting ? '清零中…' : '清零账本'))));

      if (notice) rows.push(h('div', { key: 'notice', className: `wcb-alert ${notice.err ? 'err' : 'ok'}`, role: 'status' }, notice.text));
      if (error) rows.push(h('div', { key: 'error', className: 'wcb-alert err', role: 'alert' }, `用量/账本刷新失败：${error}${data ? '（当前显示上次成功数据）' : ''}`));

      if (!data) {
        rows.push(h('div', { key: 'loading', className: 'wcb-empty' }, loading ? '正在读取 QQ 计费账本与限额…' : '暂时没有计费数据，请点「立即刷新」重试。'));
      } else {
        const cfg = data.config || {};
        const prices = cfg.prices || {};
        const status = data.status || {};
        if (status.corrupt) {
          rows.push(h('div', { key: 'corrupt', className: 'wcb-alert err', role: 'alert' },
            'QQ 计费账本损坏，已自动备份旧文件并暂停所有 QQ 自动聊天（避免悄悄清零后突破限额）。确认后可点右上角「清零账本」重建。'));
        }
        if (status.trackingError) {
          const te = status.trackingError;
          rows.push(h('div', { key: 'tracking', className: 'wcb-alert warn', role: 'status' },
            `用量回读异常：${te.error || te.code || '未知错误'}。设有总限额/本会话限额的聊天会暂停，未设限额的会话不受影响。`));
        }
        const total = data.total || {};
        const totalTokens = billNumber(total.totalTokens);
        const blockedCount = Number(data.blockedCount) || 0;
        rows.push(h('div', { key: 'summary', className: 'wcb-summary' },
          h('div', { className: 'wcb-sum' }, h('b', null, totalTokens.toLocaleString('en-US')), h('span', null, '总 Token（全部 QQ 聊天）')),
          h('div', { className: 'wcb-sum' }, h('b', null, formatBillMoney(total.costYuan)), h('span', null, '估算总费用（模型/手填单价）')),
          h('div', { className: 'wcb-sum' }, h('b', null, `${Number(data.accountCount) || 0} 账号 / ${Number(data.groupCount) || 0} 群`), h('span', null, '已纳入分账的目标')),
          h('div', { className: 'wcb-sum' }, h('b', null, blockedCount > 0 ? `${blockedCount} 个停聊` : '无人停聊'), h('span', null, '达到限额即停止唤醒和发送'))));
        rows.push(h('div', { key: 'totalrow' }, h(BillingTargetRow, { row: data.total, saving: savingKey === 'total', onSave: saveLimit })));
        const allZero = !billNumber(prices.inputPerMillion) && !billNumber(prices.outputPerMillion) && !billNumber(prices.cacheReadPerMillion) && !billNumber(prices.cacheWritePerMillion);
        rows.push(h('div', { key: 'prices', className: 'wcb-price-line' },
          h('span', null, `当前计费单位：${cfg.unitLabel || (cfg.unit === 'cny' ? '元' : 'Token')}（限额按此单位比较）`),
          h('span', null, `单价（元/百万 Token）：输入 ${billNumber(prices.inputPerMillion)} · 输出 ${billNumber(prices.outputPerMillion)} · 缓存读 ${billNumber(prices.cacheReadPerMillion)} · 缓存写 ${billNumber(prices.cacheWritePerMillion)}`),
          allZero ? h('span', null, '未填单价时仅按 Token 计量，估算金额显示 ¥0；可在「QQ 聊天 → 计费与限额」修改。') : null));
        rows.push(h('div', { key: 'sep-accounts', className: 'wcb-section-title' }, '私聊账号计费栏', h('small', null, `${(data.accounts || []).length} 个`)));
        if (!data.accounts || !data.accounts.length) {
          rows.push(h('div', { key: 'no-accounts', className: 'wcb-empty' }, '还没有私聊账号的计费记录。账号发来消息并产生模型用量后，会自动出现在这里。'));
        } else {
          for (const row of data.accounts) rows.push(h(BillingTargetRow, { key: row.key, row, saving: savingKey === row.key, onSave: saveLimit }));
        }
        rows.push(h('div', { key: 'sep-groups', className: 'wcb-section-title' }, '群聊计费栏', h('small', null, `${(data.groups || []).length} 个`)));
        if (!data.groups || !data.groups.length) {
          rows.push(h('div', { key: 'no-groups', className: 'wcb-empty' }, '还没有群的计费记录。群聊产生模型用量后，会自动按群号出现在这里。'));
        } else {
          for (const row of data.groups) rows.push(h(BillingTargetRow, { key: row.key, row, saving: savingKey === row.key, onSave: saveLimit }));
        }
        rows.push(h('div', { key: 'notes', className: 'wcb-note' },
          h('div', null, '规则：限额留空 = 不限制；填 0 = 立即停聊；总限额与当前账号/群限额任一达到或超过，就停止继续聊天（唤醒、发消息、表情、语音、拍一拍与等待消息都会被拦截，只保留正常收尾）。'),
          h('div', null, '口径：只统计 QQ 私聊/群聊 DSH 会话由供应商回传的实际 Token（未缓存输入、输出、缓存读、缓存写），不含主人手动会话或其他平台；模型计价在入账时固定，手填单价则按当前手填价重算。'),
          h('div', { className: 'wcb-mono' }, `账本：${data.ledgerPath || '—'}${status.lastRefreshAt ? ` · 最近回读 ${formatBillClock(status.lastRefreshAt)}` : ''}`)));
      }
      return h('div', { className: embedded ? 'wc-card wcb-embedded' : 'wcb-body' }, rows);
    }

    function sumBillTokens(t) {
      const b = t || {};
      return billNumber(b.uncachedInputTokens) + billNumber(b.outputTokens)
        + billNumber(b.cacheReadTokens) + billNumber(b.cacheWriteTokens);
    }

    function BiliBillingView({ bili, pricing }) {
      const meta = bili?.pricing || pricing || {};
      const prices = meta.pricesPerMillion || bili?.pricesPerMillion || {};
      const today = bili?.today || {};
      const tokens = today.tokens || bili?.tokensToday || {};
      const retained = bili?.retained || { rows: [], spent: 0, days: 0, totalTokens: 0 };
      const enabled = bili?.enabled !== false;
      const limit = billNumber(today.dailyLimit ?? bili?.dailyLimit);
      const spent = billNumber(today.spent ?? bili?.spent);
      const remaining = billNumber(today.remaining ?? bili?.remaining);
      const pct = limit > 0 ? Math.min(100, Math.round((spent / limit) * 1000) / 10) : 0;
      const over = Boolean(today.overLimit ?? bili?.overLimit);
      let tone = 'ok';
      let statusText = '正常';
      if (bili?.ok === false) { tone = 'err'; statusText = '计费不可用'; }
      else if (!enabled) { tone = 'idle'; statusText = 'B站计费未启用'; }
      else if (bili?.ledgerCorrupt) { tone = 'err'; statusText = '账本曾损坏'; }
      else if (!bili?.tracked) { tone = 'idle'; statusText = '尚未同步'; }
      else if (over) { tone = 'err'; statusText = '已达每日上限'; }
      else if (limit > 0 && pct >= 80) { tone = 'warn'; statusText = `接近上限 ${pct}%`; }
      const rows = [];
      if (bili?.ok === false) rows.push(h('div', { key: 'bili-unavailable', className: 'wcb-alert err', role: 'alert' }, `B站计费暂时不可用：${bili.lastError || '模块未就绪'}`));
      if (bili?.ledgerCorrupt) rows.push(h('div', { key: 'bili-corrupt', className: 'wcb-alert warn', role: 'status' }, 'B站计费账本曾损坏并已备份重建，请核对今日花费。'));
      if (bili?.lastError && bili?.ok !== false) rows.push(h('div', { key: 'bili-error', className: 'wcb-alert warn', role: 'status' }, `B站计费同步异常：${bili.lastError}`));
      rows.push(h('div', { key: 'bili-card', className: `wcb-row total${over ? ' blocked' : (tone === 'warn' ? ' warn' : '')}` },
        h('div', { className: 'wcb-rowhead' },
          h('div', { className: 'wcb-name' },
            h('b', null, 'B站今日预算'),
            h('small', null, `${today.day || '今日'} · 每日上限 ${formatBillMoneyCompact(limit)}${bili?.retainDays ? ` · 账本保留 ${bili.retainDays} 天` : ''}`)),
          h('div', { className: 'wcb-badges' }, h('span', { className: `wcb-badge ${tone}` }, statusText))),
        h('div', { className: 'wcb-metrics' },
          h('strong', null, formatBillMoneyCompact(spent)),
          h('span', null, `/ ${formatBillMoneyCompact(limit)}`),
          h('span', null, `剩余 ${formatBillMoneyCompact(remaining)}`),
          h('span', null, `今日 ${formatBillTokens(sumBillTokens(tokens))} Token · ${Number(today.charges ?? bili?.chargesToday) || 0} 次`)),
        limit > 0 ? h('div', { className: 'wcb-bar', 'aria-hidden': 'true' }, h('i', { style: { width: `${pct}%` } })) : null,
        h('div', { className: 'wcb-breakdown' },
          `未缓存输入 ${billNumber(tokens.uncachedInputTokens).toLocaleString('en-US')} · 输出 ${billNumber(tokens.outputTokens).toLocaleString('en-US')} · 缓存读 ${billNumber(tokens.cacheReadTokens).toLocaleString('en-US')} · 缓存写 ${billNumber(tokens.cacheWriteTokens).toLocaleString('en-US')}`),
        h('div', { className: 'wcb-price-line' },
          h('span', null, meta.mode === 'model'
            ? `模型 ${meta.modelName || meta.model || '—'} · ${meta.peak ? `高峰 ×${billNumber(meta.multiplier) || 2}` : '闲时 ×1'} · 来源 ${meta.source || '—'}${meta.usdToCny ? ` · 汇率 ${meta.usdToCny}` : ''}`
            : '手填单价（未使用模型单价）'),
          h('span', null, `元/百万 Token：输入 ${formatBillPrice(prices.uncachedInput ?? prices.input)} · 缓存读 ${formatBillPrice(prices.cacheRead)} · 缓存写 ${formatBillPrice(prices.cacheWrite)} · 输出 ${formatBillPrice(prices.output)}`),
          meta.mode === 'model' && meta.available === false ? h('span', null, '模型单价尚未取得，金额可能不准确') : null)));
      rows.push(h('div', { key: 'bili-days-title', className: 'wcb-section-title' }, '每日账单', h('small', null, `近 ${Number(bili?.retainDays) || 31} 天 · ${Number(retained.days) || 0} 天记录`)));
      if (!Array.isArray(retained.rows) || !retained.rows.length) {
        rows.push(h('div', { key: 'no-bili-days', className: 'wcb-empty' }, '还没有 B 站计费记录。B 站会话产生 Token 用量后会自动出现在这里。'));
      } else {
        rows.push(h('div', { key: 'bili-days', className: 'wcb-daylist' },
          retained.rows.map((row) => h('div', { key: row.date, className: 'wcb-dayrow' },
            h('b', null, row.date),
            h('span', null, `${formatBillMoney(row.spent)} · ${formatBillTokens(row.totalTokens)} Token · ${Number(row.charges) || 0} 次`)))));
      }
      rows.push(h('div', { key: 'bili-notes', className: 'wcb-note' },
        h('div', null, '规则：只统计 B 站 DSH 会话回传的 Token；每日按北京时间重新累计，达到每日上限后停止 B 站自动活动并尝试取消当前回合。'),
        h('div', null, '金额为模型单价估算，不是供应商账单；新增用量按入账时刻的峰谷价估算，旧账本首次启用模型计价时按历史日一次性重算，账本保留最近 N 天。'),
        h('div', { className: 'wcb-mono' }, `账本：${bili?.ledgerPath || '—'}${bili?.lastSyncAt ? ` · 最近同步 ${formatBillClock(bili.lastSyncAt)}` : ''}`)));
      return rows;
    }

    function QqOverviewView({ data, savingKey, onSave, onReset, resetting }) {
      if (!data) return [h('div', { key: 'qq-empty', className: 'wcb-empty' }, '暂时没有 QQ 计费数据，请点「立即刷新」重试。')];
      const rows = [];
      const cfg = data.config || {};
      const prices = cfg.prices || {};
      const status = data.status || {};
      const pricing = data.pricing || cfg.pricing || {};
      if (status.corrupt) rows.push(h('div', { key: 'qq-corrupt', className: 'wcb-alert err', role: 'alert' }, 'QQ 计费账本损坏，已自动备份旧文件并暂停所有 QQ 自动聊天；确认后可清零账本重建。'));
      if (status.trackingError) {
        const te = status.trackingError;
        rows.push(h('div', { key: 'qq-tracking', className: 'wcb-alert warn', role: 'status' }, `用量回读异常：${te.error || te.code || '未知错误'}。设有总限额/本会话限额的聊天会暂停，未设限额的会话不受影响。`));
      }
      if (!data.total) return [...rows, h('div', { key: 'qq-nodata', className: 'wcb-empty' }, '暂时没有 QQ 计费数据，请点「立即刷新」重试。')];
      rows.push(h('div', { key: 'qq-totalrow' }, h(BillingTargetRow, { row: data.total, saving: savingKey === 'total', onSave })));
      const allZero = !billNumber(prices.inputPerMillion) && !billNumber(prices.outputPerMillion) && !billNumber(prices.cacheReadPerMillion) && !billNumber(prices.cacheWritePerMillion);
      rows.push(h('div', { key: 'qq-prices', className: 'wcb-price-line' },
        h('span', null, `当前计费单位：${cfg.unitLabel || (cfg.unit === 'cny' ? '元' : 'Token')}（限额按此单位比较）`),
        h('span', null, pricing.mode === 'model'
          ? `模型 ${pricing.modelName || pricing.model || '—'} · ${pricing.peak ? `高峰 ×${billNumber(pricing.multiplier) || 2}` : '闲时 ×1'} · 来源 ${pricing.source || '—'}${pricing.usdToCny ? ` · 汇率 ${pricing.usdToCny}` : ''}`
          : '手填单价'),
        h('span', null, `元/百万 Token：输入 ${formatBillPrice(prices.inputPerMillion)} · 缓存读 ${formatBillPrice(prices.cacheReadPerMillion)} · 缓存写 ${formatBillPrice(prices.cacheWritePerMillion)} · 输出 ${formatBillPrice(prices.outputPerMillion)}`),
        allZero ? h('span', null, '未配置可用单价，估算金额暂为 ¥0；可在设置 →「模型计费」中配置或刷新模型单价。') : null));
      rows.push(h('div', { key: 'qq-sep-accounts', className: 'wcb-section-title' }, '私聊账号计费栏', h('small', null, `${(data.accounts || []).length} 个`)));
      if (!data.accounts || !data.accounts.length) rows.push(h('div', { key: 'qq-no-accounts', className: 'wcb-empty' }, '还没有私聊账号的计费记录。账号发来消息并产生模型用量后，会自动出现在这里。'));
      else for (const row of data.accounts) rows.push(h(BillingTargetRow, { key: row.key, row, saving: savingKey === row.key, onSave }));
      rows.push(h('div', { key: 'qq-sep-groups', className: 'wcb-section-title' }, '群聊计费栏', h('small', null, `${(data.groups || []).length} 个`)));
      if (!data.groups || !data.groups.length) rows.push(h('div', { key: 'qq-no-groups', className: 'wcb-empty' }, '还没有群的计费记录。群聊产生模型用量后，会自动按群号出现在这里。'));
      else for (const row of data.groups) rows.push(h(BillingTargetRow, { key: row.key, row, saving: savingKey === row.key, onSave }));
      rows.push(h('div', { key: 'qq-notes', className: 'wcb-note' },
        h('div', null, '规则：限额留空 = 不限制；填 0 = 立即停聊；总限额与当前账号/群限额任一达到或超过即停止继续聊天，只保留正常收尾。'),
        h('div', null, '口径：只统计 QQ 私聊/群聊 DSH 会话由供应商回传的实际 Token；新增用量在入账时按当次峰谷倍率固定金额，旧账本首次启用模型计价时一次性折算，之后改价不会改写历史。'),
        h('div', { className: 'wcb-mono' }, `账本：${data.ledgerPath || '—'}${status.lastRefreshAt ? ` · 最近回读 ${formatBillClock(status.lastRefreshAt)}` : ''}`)));
      rows.push(h('div', { key: 'qq-reset-row', className: 'wcb-toolbar' },
        h('span', { className: 'wcb-toolbar-note' }, '清零只影响 QQ 累计账本，保留限额设置与用量基线。'),
        h('button', { type: 'button', className: 'wcb-btn sm danger', disabled: resetting, onClick: () => void onReset() }, resetting ? '清零中…' : '清零 QQ 账本')));
      return rows;
    }

    function BillingPage() {
      const [overview, setOverview] = useState(null);
      const [loading, setLoading] = useState(true);
      const [refreshing, setRefreshing] = useState(false);
      const [pricingBusy, setPricingBusy] = useState(false);
      const [error, setError] = useState('');
      const [notice, setNotice] = useState(null);
      const [tab, setTab] = useState('qq');
      const [savingKey, setSavingKey] = useState('');
      const [resetting, setResetting] = useState(false);
      const busyRef = useRef(false);
      const aliveRef = useRef(true);
      const loadRef = useRef(null);

      const load = async (showSpinner, refresh) => {
        if (busyRef.current) return;
        busyRef.current = true;
        if (showSpinner) setLoading(true); else setRefreshing(true);
        try {
          const res = await api(refresh ? '/billing/overview?refresh=1' : '/billing/overview');
          if (!aliveRef.current) return;
          setOverview(res); setError('');
        } catch (e) {
          if (aliveRef.current) setError(String((e && e.message) || e || '加载失败'));
        } finally {
          busyRef.current = false;
          if (aliveRef.current) { setLoading(false); setRefreshing(false); }
        }
      };
      loadRef.current = load;

      useEffect(() => {
        aliveRef.current = true;
        void loadRef.current(true, true);
        const timer = window.setInterval(() => {
          if (document.visibilityState === 'hidden') return;
          void loadRef.current(false, true);
        }, 5000);
        const onVisible = () => { if (document.visibilityState !== 'hidden') void loadRef.current(false, true); };
        document.addEventListener('visibilitychange', onVisible);
        return () => {
          aliveRef.current = false;
          window.clearInterval(timer);
          document.removeEventListener('visibilitychange', onVisible);
        };
      }, []);

      const saveLimit = async (row, rawValue) => {
        const raw = String(rawValue === undefined || rawValue === null ? '' : rawValue).trim().replace(/,/g, '');
        const unit = overview?.qq?.config?.unit || 'tokens';
        if (raw !== '') {
          if (!/^\d+(\.\d+)?$/.test(raw)) { setNotice({ err: true, text: '限额必须是非负数字；留空表示不限制。' }); return; }
          if (unit === 'tokens' && raw.includes('.')) { setNotice({ err: true, text: 'Token 限额必须是整数；留空表示不限制。' }); return; }
          if (unit === 'cny' && /\.\d{7,}/.test(raw)) { setNotice({ err: true, text: '金额限额最多保留 6 位小数。' }); return; }
        }
        setSavingKey(row.key); setNotice(null);
        try {
          const res = await api('/qq/billing/limit', { method: 'POST', body: { target: row.key, limit: raw === '' ? null : raw } });
          setOverview((prev) => ({ ...(prev || {}), qq: res }));
          setNotice({ err: false, text: res.message || '限额已保存' });
        } catch (e) {
          setNotice({ err: true, text: `保存限额失败：${String((e && e.message) || e)}` });
        } finally { setSavingKey(''); }
      };

      const resetLedger = async () => {
        if (!window.confirm('确定清零 QQ 计费累计账本吗？\n限额设置会保留；已产生的用量不会退回，之后从当前用量重新累计。')) return;
        setResetting(true); setNotice(null);
        try {
          const res = await api('/qq/billing/reset', { method: 'POST', body: { confirm: true } });
          setOverview((prev) => ({ ...(prev || {}), qq: res }));
          setNotice({ err: false, text: res.message || '账本已清零' });
        } catch (e) {
          setNotice({ err: true, text: `清零账本失败：${String((e && e.message) || e)}` });
        } finally { setResetting(false); }
      };

      const refreshPricing = async () => {
        setPricingBusy(true); setNotice(null);
        try {
          const res = await api('/billing/pricing/refresh', { method: 'POST', body: {} });
          await load(false, false);
          setNotice({ err: false, text: res?.result?.skipped ? '模型单价已是最新' : '模型单价已刷新' });
        } catch (e) {
          setNotice({ err: true, text: `刷新模型单价失败：${String((e && e.message) || e)}` });
        } finally { setPricingBusy(false); }
      };

      const rows = [];
      rows.push(h('div', { key: 'toolbar', className: 'wcb-toolbar' },
        h('span', { className: 'wcb-toolbar-note' }, 'QQ 与 B站 · 金额按模型单价估算 · 自动刷新'),
        h('div', { className: 'wcb-toolbar-actions' },
          h('button', { type: 'button', className: 'wcb-btn sm', disabled: pricingBusy || loading, onClick: () => void refreshPricing() }, pricingBusy ? '更新单价中…' : '更新单价'),
          h('button', { type: 'button', className: 'wcb-btn sm', disabled: refreshing || loading, onClick: () => void load(true, true) }, refreshing ? '刷新中…' : '立即刷新'))));
      if (notice) rows.push(h('div', { key: 'notice', className: `wcb-alert ${notice.err ? 'err' : 'ok'}`, role: 'status' }, notice.text));
      if (error) rows.push(h('div', { key: 'error', className: 'wcb-alert err', role: 'alert' }, `计费数据刷新失败：${error}${overview ? '（当前显示上次成功数据）' : ''}`));
      if (!overview) {
        rows.push(h('div', { key: 'loading', className: 'wcb-empty' }, loading ? '正在读取 QQ 与 B站 的计费数据…' : '暂时没有计费数据，请点「立即刷新」重试。'));
      } else {
        const qq = overview.qq || {};
        const bili = overview.bili || {};
        const pricing = overview.pricing || qq.pricing || bili.pricing || {};
        const today = bili.today || {};
        const retained = bili.retained || {};
        rows.push(h('div', { key: 'summary', className: 'wcb-summary' },
          h('div', { className: 'wcb-sum' },
            h('b', null, formatBillMoneyCompact(qq.total?.costYuan)),
            h('span', null, 'QQ 累计估算'),
            h('small', null, `${formatBillTokens(qq.total?.totalTokens)} Token · ${Number(qq.total?.charges) || 0} 次入账`)),
          h('div', { className: 'wcb-sum' },
            h('b', null, `${formatBillMoneyCompact(today.spent)} / ${formatBillMoneyCompact(today.dailyLimit)}`),
            h('span', null, 'B站今日估算'),
            h('small', null, `剩余 ${formatBillMoneyCompact(today.remaining)} · ${formatBillTokens(sumBillTokens(today.tokens))} Token`)),
          h('div', { className: 'wcb-sum' },
            h('b', null, formatBillMoneyCompact(retained.spent)),
            h('span', null, `B站近 ${Number(bili.retainDays) || 31} 天估算`),
            h('small', null, `${Number(retained.days) || 0} 天记录 · ${formatBillTokens(retained.totalTokens)} Token`))));
        rows.push(h('div', { key: 'pricing-line', className: 'wcb-price-line' },
          h('span', null, pricing.available
            ? `模型 ${pricing.modelName || pricing.model || '—'} · 来源 ${pricing.provider || pricing.source || '—'}${pricing.peak ? ` · 高峰 ×${billNumber(pricing.multiplier) || 2}` : ' · 闲时 ×1'}${pricing.usdToCny ? ` · 汇率 ${pricing.usdToCny}` : ''}`
            : '模型单价尚未取得，当前显示手填/旧单价'),
          pricing.available && pricing.pricesPerMillion
            ? h('span', null, `元/百万 Token：输入 ${formatBillPrice(pricing.pricesPerMillion.input)} · 缓存读 ${formatBillPrice(pricing.pricesPerMillion.cacheRead)} · 缓存写 ${formatBillPrice(pricing.pricesPerMillion.cacheWrite)} · 输出 ${formatBillPrice(pricing.pricesPerMillion.output)}`)
            : null,
          pricing.lastError ? h('span', null, `单价刷新失败：${pricing.lastError}`) : null));
        rows.push(h('div', { key: 'tabs', className: 'wcb-tabs', role: 'tablist' },
          h('button', { type: 'button', role: 'tab', 'aria-selected': tab === 'qq', className: `wcb-tab${tab === 'qq' ? ' active' : ''}`, onClick: () => setTab('qq') }, `QQ 分账 · ${Number(qq.accountCount) || 0} 账号 / ${Number(qq.groupCount) || 0} 群`),
          h('button', { type: 'button', role: 'tab', 'aria-selected': tab === 'bili', className: `wcb-tab${tab === 'bili' ? ' active' : ''}`, onClick: () => setTab('bili') }, `B站账单 · ${formatBillMoneyCompact(today.spent)}`)));
        if (tab === 'qq') rows.push(...QqOverviewView({ data: qq, savingKey, onSave: saveLimit, onReset: resetLedger, resetting }));
        else rows.push(...BiliBillingView({ bili, pricing }));
      }
      return h('div', { className: 'wcp-page' },
        h('style', null, PANEL_CSS),
        h('div', { className: 'wcp-wrap' },
          h('div', { className: 'wcp-head' },
            h('div', null,
              h('h1', { className: 'wcp-title' }, '小汐计费器'),
              h('div', { className: 'wcp-sub' }, 'QQ 与 B站 的模型 Token 用量、人民币估算和限额；金额按模型单价与时段倍率估算，不是供应商账单。'))),
          h('div', { className: 'wcb-body' }, [h('style', { key: 'style' }, BILLING_CSS), ...rows])));
    }

    // ── 小汐语音管家（独立面板 + 侧边栏状态）───────────────────────────────
    const VOICE_PACK_ID = 'voice-local';
    const VOICE_PREVIEW_DEFAULT = '主人，鲸小汐的声音回来啦，听得见吗？';
    const VOICE_PREVIEW_DONE_BUBBLE = '（清了清嗓子）\n主人，听得见吗？♪';
    const VOICE_SUMMARY_LABELS = {
      online: '在线', warming: '热身中', starting: '启动中', switching: '切换模型', stopping: '关闭中',
      offline: '待机', missing_pack: '未安装', error: '异常',
    };
    const VOICE_ENGINE_LABELS = { gsv: 'GPT-SoVITS', indextts: 'IndexTTS-2.5', piper: 'Piper' };
    const VOICE_ASSET_AVATAR = `${API}/voice/assets/avatar-badge.png`;
    const VOICE_ASSET_GIRL = `${API}/voice/assets/whale-girl.png`;
    const VOICE_CHANGED_EVENT = 'whale-voice-changed';

    const VOICE_CSS = `
.wv-page { padding-top:26px; }
.wv-card { position:relative; width:100%; max-width:760px; margin:0 auto; padding:24px 28px 18px; border-radius:28px; overflow:hidden; isolation:isolate; color:#eef5ff; background:linear-gradient(155deg, #0e2d5c 0%, #0a1d40 44%, #07142e 100%); border:1px solid rgba(140,190,255,.18); box-shadow:0 30px 80px rgba(4,12,32,.45), inset 0 1px 0 rgba(255,255,255,.09); font-size:13.5px; line-height:1.55; text-align:left; }
.wv-card::before { content:""; position:absolute; inset:0; z-index:-1; pointer-events:none; opacity:.42; background-image:radial-gradient(circle, rgba(200,230,255,.6) 0 1px, transparent 1.8px), radial-gradient(circle, rgba(160,210,255,.42) 0 1px, transparent 1.7px); background-size:127px 103px, 71px 89px; background-position:16px 24px, 43px 57px; }
.wv-card::after { content:""; position:absolute; inset:0; z-index:-1; pointer-events:none; background:radial-gradient(58% 46% at 82% 0%, rgba(64,148,255,.34), transparent 72%), radial-gradient(48% 42% at 6% 58%, rgba(36,190,255,.15), transparent 72%), radial-gradient(55% 40% at 96% 88%, rgba(30,76,190,.32), transparent 75%); }
.wv-head { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; }
.wv-brand { display:flex; align-items:center; gap:12px; min-width:0; }
.wv-avatar { width:48px; height:48px; border-radius:50%; object-fit:cover; flex:none; background:#132c55; border:2px solid rgba(170,214,255,.65); box-shadow:0 0 0 4px rgba(78,150,255,.16), 0 6px 18px rgba(0,0,0,.3); }
.wv-avatar-fb { display:inline-flex; align-items:center; justify-content:center; font-size:24px; line-height:1; }
.wv-brand-text { min-width:0; }
.wv-title { margin:0; font-size:19px; font-weight:650; line-height:1.3; letter-spacing:.01em; color:#f4f9ff; }
.wv-kicker { margin-top:3px; font-size:10.5px; letter-spacing:.14em; color:#8fb6e8; }
.wv-refresh { display:inline-flex; align-items:center; gap:6px; font:inherit; font-size:12px; font-weight:500; color:#d6e8ff; background:rgba(140,185,255,.10); border:1px solid rgba(150,195,255,.25); border-radius:999px; padding:6px 12px; cursor:pointer; white-space:nowrap; transition:background .18s ease, border-color .18s ease; }
.wv-refresh:hover { background:rgba(140,185,255,.20); border-color:rgba(160,205,255,.45); }
.wv-refresh:disabled { opacity:.6; cursor:default; }
    .wv-refresh:focus-visible, .wv-btn:focus-visible, .wv-voice:focus-visible, .wv-model:focus-visible, .wv-preview-input:focus-visible, .wv-alert-close:focus-visible { outline:2px solid #7fc4ff; outline-offset:2px; }
.wv-hero { display:grid; grid-template-columns:minmax(0, 260px) minmax(0, 1fr); align-items:center; gap:22px; padding:8px 0 16px; }
.wv-art-stage { position:relative; display:flex; align-items:center; justify-content:center; min-height:304px; }
.wv-halo { position:absolute; width:250px; height:250px; border-radius:50%; background:radial-gradient(circle, rgba(92,178,255,.46) 0%, rgba(58,130,255,.22) 42%, transparent 70%); filter:blur(2px); transition:opacity .5s ease; }
.wv-orbit { position:absolute; width:268px; height:268px; border-radius:50%; border:1px dashed rgba(150,205,255,.28); box-shadow:inset 0 0 0 18px rgba(90,160,255,.035); }
.wv-orbit::before { content:""; position:absolute; inset:22px; border-radius:50%; border:1px solid rgba(140,195,255,.14); }
.wv-art { position:relative; z-index:1; width:226px; height:auto; max-width:100%; display:block; filter:drop-shadow(0 18px 28px rgba(2,10,28,.55)); animation:wv-float 5.2s ease-in-out infinite; user-select:none; pointer-events:none; transition:opacity .5s ease; }
.wv-art-fb { display:flex; align-items:center; justify-content:center; height:280px; font-size:112px; line-height:1; animation:none; }
.wv-bubble-dot { position:absolute; border-radius:50%; border:1px solid rgba(170,215,255,.4); background:rgba(90,160,255,.10); pointer-events:none; }
.wv-bd1 { width:14px; height:14px; left:14px; top:40px; animation:wv-drift 6s ease-in-out infinite; }
.wv-bd2 { width:8px; height:8px; right:20px; top:76px; animation:wv-drift 4.8s ease-in-out infinite .8s; }
.wv-bd3 { width:20px; height:20px; right:6px; bottom:42px; animation:wv-drift 7s ease-in-out infinite .4s; }
.wv-talk { position:relative; display:flex; flex-direction:column; align-items:flex-start; gap:14px; min-width:0; padding-right:4px; }
.wv-note { position:absolute; color:#9fd4ff; font-size:20px; line-height:1; opacity:.35; pointer-events:none; animation:wv-note 3.2s ease-in-out infinite; animation-play-state:paused; }
.wv-note-1 { left:-6px; top:-14px; }
.wv-note-2 { right:16px; top:-8px; font-size:15px; animation-delay:1.2s; }
.wv-hero[data-mode="online"] .wv-note { opacity:.85; animation-play-state:running; }
.wv-bubble { position:relative; max-width:100%; padding:16px 20px; border-radius:20px; border-bottom-left-radius:8px; background:#f8fbff; color:#12284c; font-size:16px; font-weight:600; line-height:1.65; white-space:pre-line; overflow-wrap:anywhere; box-shadow:0 14px 32px rgba(2,10,30,.35); }
.wv-bubble::before { content:""; position:absolute; left:-11px; bottom:10px; width:0; height:0; border-top:8px solid transparent; border-bottom:8px solid transparent; border-right:13px solid #f8fbff; }
.wv-bubble[data-error="true"] { background:#fff4f2; color:#5b1d1a; }
.wv-bubble[data-error="true"]::before { border-right-color:#fff4f2; }
.wv-bubble-pop { animation:wv-pop 1.6s ease both; }
.wv-eq-wrap { display:flex; flex-direction:column; gap:6px; padding-left:4px; }
.wv-eq { display:flex; align-items:flex-end; gap:4px; height:32px; transition:opacity .4s ease; }
.wv-eq i { display:block; width:4px; border-radius:3px; height:10px; transform-origin:50% 100%; background:linear-gradient(180deg, #8fe9ff 0%, #56a8ff 55%, #7c7bff 100%); }
.wv-eq i:nth-child(1) { height:12px; }
.wv-eq i:nth-child(2) { height:22px; }
.wv-eq i:nth-child(3) { height:16px; }
.wv-eq i:nth-child(4) { height:30px; }
.wv-eq i:nth-child(5) { height:20px; }
.wv-eq i:nth-child(6) { height:26px; }
.wv-eq i:nth-child(7) { height:14px; }
.wv-eq i:nth-child(8) { height:24px; }
.wv-eq i:nth-child(9) { height:10px; }
.wv-eq.is-on i { animation:wv-eq 1.05s ease-in-out infinite alternate; }
.wv-eq.is-on i:nth-child(2n) { animation-duration:.85s; animation-delay:.12s; }
.wv-eq.is-on i:nth-child(3n) { animation-duration:1.25s; animation-delay:.22s; }
.wv-eq-cap { font-size:11.5px; color:#9dbdea; letter-spacing:.03em; }
.wv-status { margin-top:2px; padding:16px 18px 14px; border-radius:20px; background:rgba(8,24,52,.62); border:1px solid rgba(130,180,255,.18); box-shadow:inset 0 1px 0 rgba(255,255,255,.05); display:flex; flex-direction:column; gap:10px; }
.wv-status-main { display:flex; flex-direction:column; gap:6px; min-width:0; }
.wv-status-head { display:flex; align-items:center; gap:9px; flex-wrap:wrap; }
.wv-status-title { margin:0; font-size:17px; font-weight:650; line-height:1.35; color:#f5f9ff; flex:1 1 auto; min-width:0; overflow-wrap:anywhere; }
.wv-status-sub { margin:0; color:#b9d0f0; font-size:12.5px; line-height:1.65; overflow-wrap:anywhere; }
.wv-dot { display:inline-block; width:9px; height:9px; border-radius:50%; flex:none; background:#8198b8; box-shadow:0 0 0 4px rgba(129,152,184,.12); }
.wv-dot-online { background:#4fe1a8; box-shadow:0 0 0 4px rgba(79,225,168,.16), 0 0 12px rgba(79,225,168,.65); }
.wv-dot-warn { background:#ffc56a; box-shadow:0 0 0 4px rgba(255,197,106,.14); }
.wv-dot-error { background:#ff8585; box-shadow:0 0 0 4px rgba(255,133,133,.16); }
.wv-dot-off { background:#8198b8; box-shadow:0 0 0 4px rgba(129,152,184,.12); }
.wv-badge { display:inline-flex; align-items:center; flex:none; padding:2px 10px; border-radius:999px; font-size:11px; font-weight:600; letter-spacing:.04em; line-height:1.6; border:1px solid transparent; }
.wv-badge-online { color:#9df3cd; background:rgba(48,190,140,.14); border-color:rgba(80,225,175,.35); }
.wv-badge-warn { color:#ffd794; background:rgba(230,160,50,.15); border-color:rgba(255,200,110,.35); }
.wv-badge-error { color:#ffb4ad; background:rgba(230,85,75,.16); border-color:rgba(255,140,130,.38); }
.wv-badge-off { color:#b6c9e4; background:rgba(140,165,200,.14); border-color:rgba(150,180,220,.28); }
.wv-engineerr { margin:0; padding:8px 10px; border-radius:10px; background:rgba(230,120,60,.14); border:1px solid rgba(255,180,110,.3); color:#ffd7b0; font-size:12px; line-height:1.55; overflow-wrap:anywhere; }
.wv-ports { display:grid; grid-template-columns:repeat(2, minmax(0, 1fr)); gap:10px; }
.wv-port { padding:10px 12px; border-radius:14px; background:rgba(20,44,82,.62); border:1px solid rgba(120,170,240,.15); display:flex; flex-direction:column; gap:5px; min-width:0; }
.wv-port-label { display:flex; align-items:center; justify-content:space-between; gap:8px; color:#a9c4e8; font-size:11.5px; line-height:1.45; }
.wv-port-num { font-family:ui-monospace, Consolas, monospace; font-size:11px; color:#8eaed6; flex:none; }
.wv-port-state { display:flex; align-items:center; gap:7px; font-size:13px; font-weight:600; line-height:1.45; color:#dce9fb; }
.wv-port-state .wv-dot { width:7px; height:7px; box-shadow:none; }
.wv-port-state.wv-state-online { color:#8ff0c8; }
.wv-port-state.wv-state-warn { color:#ffd28a; }
.wv-port-state.wv-state-off { color:#a7bddb; }
.wv-alert { margin-top:10px; padding:11px 14px; border-radius:14px; background:rgba(88,24,28,.72); border:1px solid rgba(255,130,120,.42); color:#ffd9d5; font-size:12.5px; line-height:1.6; display:flex; flex-direction:column; gap:4px; }
.wv-alert strong { color:#ffe9e6; font-size:13px; }
.wv-alert-msg, .wv-alert-hint { overflow-wrap:anywhere; }
.wv-alert-hint { color:#ffc9b8; }
    .wv-alert-close { align-self:flex-end; font:inherit; font-size:11.5px; color:#ffe2dd; background:rgba(255,255,255,.08); border:1px solid rgba(255,190,180,.35); border-radius:999px; padding:2px 10px; cursor:pointer; }
    .wv-notice { margin-top:10px; padding:9px 13px; border-radius:12px; background:rgba(30,120,92,.26); border:1px solid rgba(90,225,170,.38); color:#c1f5dd; font-size:12.5px; line-height:1.6; overflow-wrap:anywhere; }
    .wv-voices { margin-top:14px; padding:14px 16px 15px; border-radius:18px; background:rgba(8,24,52,.55); border:1px solid rgba(130,180,255,.18); box-shadow:inset 0 1px 0 rgba(255,255,255,.04); }
    .wv-voices-head { display:flex; align-items:flex-start; justify-content:space-between; gap:10px; margin-bottom:10px; }
    .wv-voices-heading { min-width:0; }
    .wv-voices-title { font-size:14px; font-weight:650; line-height:1.4; color:#f0f6ff; }
    .wv-voices-sub { margin-top:2px; font-size:11px; line-height:1.55; color:#8fadd6; overflow-wrap:anywhere; }
    .wv-voices-count { flex:none; padding:2px 9px; border-radius:999px; font-size:11px; line-height:1.6; color:#a9c7ee; background:rgba(120,170,240,.12); border:1px solid rgba(150,200,255,.22); white-space:nowrap; }
    .wv-voice-grid { display:grid; grid-template-columns:1fr; gap:8px; }
    .wv-voice { display:flex; align-items:flex-start; gap:10px; width:100%; padding:10px 12px; border-radius:14px; text-align:left; font:inherit; color:#dce9fb; background:rgba(20,44,82,.55); border:1px solid rgba(120,170,240,.16); cursor:pointer; transition:background .18s ease, border-color .18s ease, box-shadow .18s ease, transform .16s ease; }
    .wv-voice:hover:not(:disabled) { background:rgba(36,72,126,.64); border-color:rgba(140,196,255,.42); }
    .wv-voice:active:not(:disabled) { transform:translateY(1px); }
    .wv-voice.is-active { background:linear-gradient(135deg, rgba(40,105,205,.56), rgba(28,70,150,.5)); border-color:rgba(130,200,255,.72); box-shadow:0 0 0 1px rgba(110,180,255,.22), 0 8px 20px rgba(2,10,30,.25); }
    .wv-voice:disabled { cursor:default; }
    .wv-voice:disabled:not(.is-active) { opacity:.6; }
    .wv-voice.is-busy { cursor:progress; }
    .wv-voice-radio { flex:none; width:20px; height:20px; margin-top:1px; border-radius:50%; border:1.5px solid rgba(160,205,255,.55); background:rgba(8,24,52,.4); display:inline-flex; align-items:center; justify-content:center; font-size:12px; font-weight:700; line-height:1; color:#0a1d40; }
    .wv-voice.is-active .wv-voice-radio { background:#7fd0ff; border-color:#a9e2ff; box-shadow:0 0 0 3px rgba(110,195,255,.18); }
    .wv-voice-body { display:flex; flex-direction:column; gap:3px; min-width:0; flex:1 1 auto; }
    .wv-voice-top { display:flex; align-items:center; gap:7px; flex-wrap:wrap; }
    .wv-voice-name { font-size:13.5px; font-weight:650; line-height:1.45; color:#f4f9ff; overflow-wrap:anywhere; }
    .wv-voice-engine, .wv-voice-current { flex:none; padding:1px 7px; border-radius:999px; font-size:10px; font-weight:600; letter-spacing:.03em; line-height:1.6; }
    .wv-voice-engine { color:#b6d4ff; background:rgba(90,150,240,.16); border:1px solid rgba(130,185,255,.26); }
    .wv-voice-current { color:#9df3cd; background:rgba(48,190,140,.15); border:1px solid rgba(80,225,175,.34); }
    .wv-voice.is-busy .wv-voice-current { color:#ffe0a8; background:rgba(230,160,50,.15); border-color:rgba(255,200,110,.34); }
    .wv-voice-desc { font-size:11.5px; line-height:1.55; color:#a3c0e4; overflow-wrap:anywhere; }
    .wv-voice-id { font-family:ui-monospace, Consolas, monospace; font-size:10.5px; line-height:1.5; color:#7fa0cc; overflow-wrap:anywhere; }
    .wv-voice-warn { margin-top:8px; font-size:11.5px; line-height:1.55; color:#ffd7a1; overflow-wrap:anywhere; }
    .wv-models { margin-top:14px; padding:14px 16px 15px; border-radius:18px; background:rgba(8,24,52,.55); border:1px solid rgba(130,180,255,.18); box-shadow:inset 0 1px 0 rgba(255,255,255,.04); }
    .wv-model-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:8px; }
    .wv-model { display:flex; flex-direction:column; gap:4px; width:100%; padding:11px 13px; border-radius:14px; text-align:left; font:inherit; color:#dce9fb; background:rgba(20,44,82,.55); border:1px solid rgba(120,170,240,.16); cursor:pointer; transition:background .18s ease, border-color .18s ease, box-shadow .18s ease, transform .16s ease; }
    .wv-model:hover:not(:disabled) { background:rgba(36,72,126,.64); border-color:rgba(140,196,255,.42); }
    .wv-model:active:not(:disabled) { transform:translateY(1px); }
    .wv-model.is-active { background:linear-gradient(135deg, rgba(40,105,205,.56), rgba(28,70,150,.5)); border-color:rgba(130,200,255,.72); box-shadow:0 0 0 1px rgba(110,180,255,.22), 0 8px 20px rgba(2,10,30,.25); }
    .wv-model:disabled { cursor:default; opacity:.6; }
    .wv-model.is-active:disabled { opacity:1; }
    .wv-model.is-busy { cursor:progress; }
    .wv-model-top { display:flex; align-items:center; gap:7px; flex-wrap:wrap; }
    .wv-model-name { font-size:13.5px; font-weight:650; line-height:1.45; color:#f4f9ff; overflow-wrap:anywhere; }
    .wv-model-tag { flex:none; padding:1px 7px; border-radius:999px; font-size:10px; font-weight:600; line-height:1.6; color:#ffd7a1; background:rgba(230,160,50,.15); border:1px solid rgba(255,200,110,.34); }
    .wv-model-desc { font-size:11.5px; line-height:1.55; color:#a3c0e4; overflow-wrap:anywhere; }
    .wv-model-meta { font-size:10.5px; line-height:1.5; color:#7fa0cc; overflow-wrap:anywhere; }
    .wv-preview { margin-top:14px; display:flex; flex-direction:column; gap:6px; }
.wv-preview-head { display:flex; align-items:center; justify-content:space-between; gap:10px; }
.wv-preview-label { font-size:12px; font-weight:600; color:#b6d0f2; letter-spacing:.02em; }
.wv-preview-count { font-size:11px; color:#83a6d2; font-variant-numeric:tabular-nums; }
.wv-preview-input { width:100%; min-height:52px; resize:vertical; font:inherit; font-size:13px; line-height:1.55; color:#f0f6ff; background:rgba(6,20,46,.55); border:1px solid rgba(130,180,250,.26); border-radius:12px; padding:9px 12px; outline:none; }
.wv-preview-input::placeholder { color:#7f9bc2; opacity:1; }
.wv-preview-input:focus { border-color:rgba(130,200,255,.7); box-shadow:0 0 0 3px rgba(80,160,255,.18); }
.wv-preview-input:disabled { color:#a9c1e2; opacity:.72; cursor:not-allowed; }
.wv-preview-tip { font-size:11px; color:#89a8d0; line-height:1.5; }
.wv-actions { display:flex; align-items:stretch; gap:12px; margin-top:14px; }
.wv-btn { display:inline-flex; align-items:center; justify-content:center; gap:8px; font:inherit; font-size:15px; font-weight:650; line-height:1.4; min-height:52px; padding:12px 18px; border-radius:16px; cursor:pointer; border:1px solid transparent; transition:transform .16s ease, box-shadow .2s ease, filter .2s ease, background .2s ease; }
.wv-btn:active:not(:disabled) { transform:translateY(1px); }
.wv-btn:disabled { cursor:not-allowed; }
.wv-main { flex:1.55 1 0; min-width:0; }
.wv-main-primary { color:#ffffff; background:linear-gradient(135deg, #49a8ff 0%, #2f7df2 52%, #245fd8 100%); border-color:rgba(160,215,255,.55); box-shadow:0 12px 28px rgba(38,110,235,.38), inset 0 1px 0 rgba(255,255,255,.28); }
.wv-main-primary:hover:not(:disabled) { filter:brightness(1.08); box-shadow:0 14px 34px rgba(48,125,255,.48), inset 0 1px 0 rgba(255,255,255,.3); }
.wv-main-glass { color:#eef6ff; background:rgba(120,165,235,.14); border-color:rgba(170,210,255,.35); box-shadow:inset 0 1px 0 rgba(255,255,255,.12), 0 10px 24px rgba(2,10,30,.25); }
.wv-main-glass:hover:not(:disabled) { background:rgba(130,178,250,.22); border-color:rgba(185,220,255,.5); }
.wv-main-busy, .wv-main-muted { color:#a9c1e2; background:rgba(90,125,180,.16); border-color:rgba(130,170,225,.24); }
.wv-preview-btn { flex:1 1 0; min-width:0; color:#eef6ff; background:rgba(120,165,235,.12); border-color:rgba(170,210,255,.32); }
.wv-preview-btn:hover:not(:disabled) { background:rgba(130,178,250,.22); border-color:rgba(185,220,255,.5); }
.wv-preview-btn:disabled { color:#a9c1e2; background:rgba(90,125,180,.12); border-color:rgba(130,170,225,.2); }
.wv-spin { display:inline-flex; animation:wv-spin 1s linear infinite; }
.wv-spin svg { display:block; }
.wv-audio-wrap { margin-top:12px; padding:10px 12px; border-radius:14px; background:rgba(8,24,52,.55); border:1px solid rgba(130,180,255,.18); display:flex; flex-direction:column; gap:6px; }
.wv-audio-head { font-size:11.5px; color:#9dbdea; }
.wv-audio { width:100%; height:38px; display:block; color-scheme:dark; border-radius:10px; }
.wv-foot { display:flex; align-items:center; justify-content:space-between; gap:8px 14px; flex-wrap:wrap; margin-top:16px; padding-top:12px; border-top:1px solid rgba(140,185,255,.14); color:#8fadd6; font-size:11px; line-height:1.55; letter-spacing:.02em; }
.wv-foot-left { display:inline-flex; align-items:center; gap:6px; min-width:0; overflow-wrap:anywhere; }
.wv-foot-dot { width:5px; height:5px; border-radius:50%; background:#6f93c4; flex:none; }
.wv-foot-right { white-space:nowrap; }
@keyframes wv-float { 0%, 100% { transform:translateY(0); } 50% { transform:translateY(-8px); } }
@keyframes wv-drift { 0%, 100% { transform:translateY(0); opacity:.55; } 50% { transform:translateY(-10px); opacity:1; } }
@keyframes wv-pop { 0% { transform:scale(.96); } 45% { transform:scale(1.03); } 100% { transform:scale(1); } }
@keyframes wv-note { 0%, 100% { transform:translateY(4px) rotate(-6deg); } 50% { transform:translateY(-8px) rotate(6deg); } }
@keyframes wv-eq { from { transform:scaleY(.45); } to { transform:scaleY(1.12); } }
@keyframes wv-spin { to { transform:rotate(360deg); } }
@media (max-width:720px) {
  .wv-page { padding-top:18px; }
  .wv-card { padding:18px 16px 14px; border-radius:22px; }
  .wv-hero { grid-template-columns:1fr; gap:10px; padding:8px 0 12px; justify-items:center; }
  .wv-art-stage { min-height:212px; width:100%; }
  .wv-halo { width:196px; height:196px; }
  .wv-orbit { width:206px; height:206px; }
  .wv-art { width:168px; }
  .wv-art-fb { height:200px; font-size:84px; }
  .wv-talk { align-items:center; width:100%; padding-right:0; }
  .wv-bubble { border-bottom-left-radius:20px; border-top-left-radius:8px; font-size:15px; padding:14px 16px; }
  .wv-bubble::before { display:none; }
  .wv-note-1 { left:8px; top:-10px; }
  .wv-eq-wrap { align-items:center; padding-left:0; }
}
    @media (max-width:560px) {
      .wv-ports { grid-template-columns:1fr; }
    .wv-voices, .wv-models { padding:12px; }
      .wv-voices-head { flex-wrap:wrap; }
      .wv-actions { flex-direction:column; }
  .wv-btn { width:100%; }
  .wv-foot { flex-direction:column; align-items:flex-start; }
  .wv-foot-right { white-space:normal; }
}
@media (prefers-reduced-motion: reduce) {
  .wv-card *, .wv-card *::before, .wv-card *::after { animation:none !important; transition:none !important; scroll-behavior:auto !important; }
}
`;

    function voiceClip(text, max) {
      const s = String(text === null || text === undefined ? '' : text).replace(/\s+/g, ' ').trim();
      const limit = Number(max) || 120;
      return s.length > limit ? `${s.slice(0, limit)}…` : s;
    }
    async function voiceReadJson(res) {
      try { return await res.json(); } catch { return null; }
    }
    function voiceMakeError(data, status) {
      const d = data && typeof data === 'object' ? data : {};
      const raw = d.error || d.message;
      const msg = typeof raw === 'string' && raw.trim() ? raw.trim() : `HTTP ${status || '错误'}`;
      const err = new Error(msg);
      err.hint = typeof d.hint === 'string' ? d.hint.trim() : '';
      err.code = typeof d.code === 'string' ? d.code : '';
      err.status = status || 0;
      return err;
    }
    async function voicePostJson(path, body) {
      const res = await fetch(`${API}${path}`, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await voiceReadJson(res);
      if (!res.ok || !data || data.ok === false) throw voiceMakeError(data, res.status);
      return data;
    }
    function voiceHeaderNumber(res, name) {
      try {
        const raw = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get(name) : null;
        if (raw === null || raw === undefined || raw === '') return NaN;
        const n = Number(raw);
        return Number.isFinite(n) && n >= 0 ? n : NaN;
      } catch { return NaN; }
    }
    function voiceSeconds(ms) {
      if (!Number.isFinite(ms) || ms <= 0) return '';
      const s = ms / 1000;
      return s >= 10 ? String(Math.round(s)) : String(Math.round(s * 10) / 10);
    }
    function voiceEngineLabel(engine) {
      const key = String(engine || '').trim().toLowerCase();
      return VOICE_ENGINE_LABELS[key] || (key ? key.toUpperCase() : '');
    }
    function voiceRawState(st) {
      const raw = st && typeof st.state === 'string' ? st.state : '';
      if (raw) return raw;
      if (!st) return 'offline';
      if (st.installed === false) return 'missing_pack';
      if (st.engineUp) return 'online';
      if (st.running) return 'warming';
      return 'offline';
    }

    function voiceDeriveView({ loading, connLost, status, action }) {
      let v;
      if (connLost) {
        v = {
          mode: 'bridge_down', title: '连接不上鲸小汐核心',
          sub: '请确认鲸小汐核心正在运行：本机语音服务暂时没有响应。',
          badge: '未连接', dot: 'error', bubble: '呜…鲸小汐核心不见了…\n等下再刷新看看。',
          mainText: '等待恢复…', mainStyle: 'muted', mainIcon: 'power', mainEnabled: false,
          voxdText: '—', voxdState: 'off', engineText: '—', engineState: 'off',
          halo: 0.4, mascot: 0.8, eq: 0.25, notes: false,
        };
      } else if (loading && !status) {
        v = {
          mode: 'loading', title: '正在检查语音服务…', sub: '正在联络本地语音服务…',
          badge: '检查中', dot: 'off', bubble: '让我看看声带醒了没…',
          mainText: '正在检查…', mainStyle: 'busy', mainIcon: 'spinner', mainEnabled: false,
          voxdText: '—', voxdState: 'off', engineText: '—', engineState: 'off',
          halo: 0.5, mascot: 0.88, eq: 0.35, notes: false,
        };
      } else {
        const st = status || {};
        const raw = voiceRawState(st);
        let op = '';
        if (action && (action.kind === 'start' || action.kind === 'stop')) op = action.kind;
        else if (st.operation && (st.operation.kind === 'start' || st.operation.kind === 'stop' || st.operation.kind === 'switch')) op = st.operation.kind;
        else if (raw === 'starting') op = 'start';
        else if (raw === 'switching') op = 'switch';
        else if (raw === 'stopping') op = 'stop';

        if (op === 'start') {
          v = {
            mode: 'starting', title: '正在唤醒声带…',
            sub: '已向语音服务发送启动指令，正在等待语音服务就绪…',
            badge: '启动中', dot: 'warn', bubble: '正在深吸一口气…',
            mainText: '正在开启…', mainStyle: 'busy', mainIcon: 'spinner', mainEnabled: false,
            voxdText: '启动中', voxdState: 'warn', engineText: '等待中', engineState: 'warn',
            halo: 0.66, mascot: 0.93, eq: 0.5, notes: false,
          };
        } else if (op === 'stop') {
          v = {
            mode: 'stopping', title: '正在让声带休息…',
            sub: '正在关闭语音入口与声线引擎，确认它们都停下来…',
            badge: '关闭中', dot: 'warn', bubble: '好～先收起声音啦…',
            mainText: '正在关闭…', mainStyle: 'busy', mainIcon: 'spinner', mainEnabled: false,
            voxdText: '关闭中', voxdState: 'warn', engineText: '关闭中', engineState: 'warn',
            halo: 0.6, mascot: 0.9, eq: 0.36, notes: false,
          };
        } else if (op === 'switch') {
          v = {
            mode: 'switching', title: '正在切换语音模型…',
            sub: '正在停止旧引擎、加载新模型并重启语音入口，请稍候…',
            badge: '切换中', dot: 'warn', bubble: '换个新嗓子…\n稍等我一下下～',
            mainText: '正在切换…', mainStyle: 'busy', mainIcon: 'spinner', mainEnabled: false,
            voxdText: '重启中', voxdState: 'warn', engineText: '加载中', engineState: 'warn',
            halo: 0.66, mascot: 0.93, eq: 0.5, notes: false,
          };
        } else if (raw === 'missing_pack' || (raw === 'offline' && st.installed === false)) {
          v = {
            mode: 'missing_pack', title: '还没安装本地语音包',
            sub: '请先到「鲸小汐核心」设置页配置语音包目录或安装本地语音包，再回来找我。',
            badge: '未安装', dot: 'warn', bubble: '咦，我的声带还没装好…',
            mainText: '请先安装语音包', mainStyle: 'muted', mainIcon: 'power', mainEnabled: false,
            voxdText: '—', voxdState: 'off', engineText: '—', engineState: 'off',
            halo: 0.42, mascot: 0.84, eq: 0.28, notes: false,
          };
        } else if (raw === 'online') {
          v = {
            mode: 'online', title: '语音服务运行中',
            sub: '本地语音包在线，鲸小汐随时可以开口说话啦。',
            badge: '在线', dot: 'online', bubble: '主人，我的声音回来啦\n要试听一句吗？♪',
            mainText: '关闭语音服务', mainStyle: 'glass', mainIcon: 'stop', mainEnabled: true,
            voxdText: '在线', voxdState: 'online', engineText: '在线', engineState: 'online',
            halo: 1, mascot: 1, eq: 1, notes: true,
          };
        } else if (raw === 'warming') {
          v = {
            mode: 'warming', title: '声带正在热身…',
            sub: '语音入口已启动，声线引擎正在加载模型，请稍候…',
            badge: '热身中', dot: 'warn', bubble: '嗓子还在热身…\n再等我一下下～',
            mainText: '关闭语音服务', mainStyle: 'glass', mainIcon: 'stop', mainEnabled: true,
            voxdText: '在线', voxdState: 'online', engineText: '热身中', engineState: 'warn',
            halo: 0.82, mascot: 0.94, eq: 0.55, notes: false,
          };
        } else {
          v = {
            mode: 'offline', title: '语音服务休息中',
            sub: '点一下下方按钮，唤醒鲸小汐的声带吧。',
            badge: '待机', dot: 'off', bubble: '唔…好困呀，\n点一下叫醒我吧。',
            mainText: '开启语音服务', mainStyle: 'primary', mainIcon: 'power', mainEnabled: true,
            voxdText: '已停止', voxdState: 'off', engineText: '已停止', engineState: 'off',
            halo: 0.42, mascot: 0.84, eq: 0.28, notes: false,
          };
        }
      }
      return v;
    }

    function voiceSummaryText(s) {
      if (!s) return '';
      const label = typeof s.label === 'string' ? s.label.trim() : '';
      if (label) return label.length > 8 ? `${label.slice(0, 8)}…` : label;
      return VOICE_SUMMARY_LABELS[s.state] || '异常';
    }

    function VoiceIcon(props) {
      return h(PanelIconBase, props,
        h('path', { d: 'M12 15a3.5 3.5 0 0 0 3.5-3.5v-5a3.5 3.5 0 0 0-7 0v5A3.5 3.5 0 0 0 12 15Z' }),
        h('path', { d: 'M5.5 11.5a6.5 6.5 0 0 0 13 0' }),
        h('path', { d: 'M12 18v3' }),
        h('path', { d: 'M8.5 21h7' }));
    }

    function VoiceGlyph({ name }) {
      const base = {
        width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
        style: { display: 'block', flex: 'none' },
      };
      if (name === 'spinner') return h('svg', base, h('path', { d: 'M12 3a9 9 0 1 0 9 9' }));
      if (name === 'stop') return h('svg', base, h('rect', { x: 6.5, y: 6.5, width: 11, height: 11, rx: 2.2, fill: 'currentColor', stroke: 'none' }));
      if (name === 'note') return h('svg', base, h('path', { d: 'M9 18V6l10-2v12' }), h('circle', { cx: 6.5, cy: 18, r: 2.5 }), h('circle', { cx: 16.5, cy: 16, r: 2.5 }));
      if (name === 'refresh') return h('svg', base, h('path', { d: 'M20 11a8 8 0 0 0-14.6-4.2L4 8' }), h('path', { d: 'M4 4v4h4' }), h('path', { d: 'M4 13a8 8 0 0 0 14.6 4.2L20 16' }), h('path', { d: 'M20 20v-4h-4' }));
      return h('svg', base, h('path', { d: 'M12 3v9' }), h('path', { d: 'M7.4 6.2a7.5 7.5 0 1 0 9.2 0' }));
    }

    function VoiceCount() {
      const [summary, setSummary] = useState(null);
      useEffect(() => {
        let alive = true;
        let timer = null;
        let ctrl = null;
        let inFlight = false;
        let again = false;
        const clearTimer = () => { if (timer !== null) { window.clearTimeout(timer); timer = null; } };
        const tick = async () => {
          if (!alive) return;
          if (inFlight) { again = true; return; }
          inFlight = true;
          clearTimer();
          try {
            ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
            const used = ctrl;
            const res = await fetch(`${API}/voice/summary`, { headers: { accept: 'application/json' }, cache: 'no-store', signal: used ? used.signal : undefined });
            const data = await voiceReadJson(res);
            if (!alive) return;
            if (res.ok && data && data.ok !== false) setSummary(data);
            else setSummary(null);
          } catch {
            if (alive) setSummary(null);
          } finally {
            ctrl = null;
            inFlight = false;
            if (alive) {
              const delay = again ? 200 : 3000;
              again = false;
              timer = window.setTimeout(() => { timer = null; void tick(); }, delay);
            }
          }
        };
        void tick();
        const onExternalChange = () => {
          if (!alive) return;
          if (inFlight) { again = true; return; }
          clearTimer();
          void tick();
        };
        window.addEventListener('focus', onExternalChange);
        window.addEventListener(VOICE_CHANGED_EVENT, onExternalChange);
        return () => {
          alive = false;
          clearTimer();
          window.removeEventListener('focus', onExternalChange);
          window.removeEventListener(VOICE_CHANGED_EVENT, onExternalChange);
          try { if (ctrl) ctrl.abort(); } catch {}
        };
      }, []);
      const text = voiceSummaryText(summary);
      if (!text) return null;
      const st = summary && summary.state;
      const tone = st === 'online' ? 'var(--dsw-alias-state-success-primary)'
        : (st === 'warming' || st === 'starting' || st === 'stopping') ? 'var(--dsw-alias-state-warn-primary)'
          : (st === 'offline' || st === 'missing_pack') ? 'var(--dsw-alias-label-secondary)'
            : 'var(--dsw-alias-state-error-primary)';
      return h('span', {
        className: 'wv-count', title: `小汐语音管家：${text}`, 'aria-label': `小汐语音管家：${text}`,
        style: {
          display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '10.5px', lineHeight: '1.2',
          color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap', flex: 'none', verticalAlign: 'middle',
        },
      }, h('span', { 'aria-hidden': 'true', style: { width: '6px', height: '6px', borderRadius: '50%', background: tone, flex: 'none' } }), text);
    }

    function VoicePage() {
      const [status, setStatus] = useState(null);
      const [loading, setLoading] = useState(true);
      const [refreshing, setRefreshing] = useState(false);
      const [connLost, setConnLost] = useState(false);
      const [connError, setConnError] = useState('');
      const [action, setAction] = useState(null);
      const [error, setError] = useState(null);
      const [notice, setNotice] = useState('');
      const [previewText, setPreviewText] = useState(VOICE_PREVIEW_DEFAULT);
      const [previewBusy, setPreviewBusy] = useState(false);
      const [switchingVoice, setSwitchingVoice] = useState('');
      const [switchingModel, setSwitchingModel] = useState('');
      const [audioUrl, setAudioUrl] = useState('');
      const [bubbleOn, setBubbleOn] = useState(false);
      const [artOk, setArtOk] = useState(true);
      const [avatarOk, setAvatarOk] = useState(true);

      const aliveRef = useRef(true);
      const failRef = useRef(0);
      const hasStatusRef = useRef(false);
      const refreshRef = useRef(null);
      const actRef = useRef(false);
      const previewBusyRef = useRef(false);
      const voiceSwitchRef = useRef(false);
      const modelSwitchRef = useRef(false);
      const previewAbortRef = useRef(null);
      const audioRef = useRef(null);
      const audioUrlRef = useRef('');
      const bubbleTimerRef = useRef(null);
      const lastStateRef = useRef('');

      const clearBubble = () => {
        if (bubbleTimerRef.current !== null) {
          try { window.clearTimeout(bubbleTimerRef.current); } catch {}
          bubbleTimerRef.current = null;
        }
      };
      const revokeAudio = () => {
        const prev = audioUrlRef.current;
        audioUrlRef.current = '';
        if (prev) { try { URL.revokeObjectURL(prev); } catch {} }
      };

      // 状态轮询：每次响应/失败完成后再排下一轮，避免重叠。
      useEffect(() => {
        let alive = true;
        let timer = null;
        let ctrl = null;
        let inFlight = false;
        let again = false;
        let seq = 0;
        aliveRef.current = true;
        const clearTimer = () => { if (timer !== null) { window.clearTimeout(timer); timer = null; } };
        const schedule = (ms) => {
          clearTimer();
          if (!alive) return;
          timer = window.setTimeout(() => { timer = null; void tick(false); }, ms);
        };
        const tick = async (manual) => {
          if (!alive) return;
          if (inFlight) { if (manual) again = true; return; }
          inFlight = true;
          const mySeq = ++seq;
          if (manual) setRefreshing(true);
          let usedCtrl = null;
          try {
            usedCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
            ctrl = usedCtrl;
            const res = await fetch(`${API}/voice/status`, {
              headers: { accept: 'application/json' }, cache: 'no-store',
              signal: usedCtrl ? usedCtrl.signal : undefined,
            });
            const data = await voiceReadJson(res);
            if (!alive || mySeq !== seq) return;
            if (!res.ok || !data || data.ok === false) throw voiceMakeError(data, res.status);
            failRef.current = 0;
            hasStatusRef.current = true;
            setConnLost(false);
            setConnError('');
            setStatus(data);
            setLoading(false);
            const nextState = String(data.state || '');
            if (nextState && nextState !== lastStateRef.current) {
              const hadState = !!lastStateRef.current;
              lastStateRef.current = nextState;
              if (hadState) {
                try { window.dispatchEvent(new Event(VOICE_CHANGED_EVENT)); } catch {}
              }
            }
          } catch (e) {
            if (!alive || mySeq !== seq) return;
            if (e && e.name === 'AbortError') return;
            failRef.current += 1;
            const detail = voiceClip((e && e.message) || '网络请求失败', 140);
            if (!hasStatusRef.current || failRef.current >= 2) {
              setConnLost(true);
              setConnError(detail);
              setLoading(false);
            }
          } finally {
            if (mySeq === seq) {
              ctrl = null;
              inFlight = false;
              if (alive) {
                if (manual) setRefreshing(false);
                if (again) { again = false; schedule(80); } else schedule(1200);
              }
            }
          }
        };
        refreshRef.current = (manual) => {
          if (!alive) return;
          clearTimer();
          if (inFlight) { again = true; return; }
          void tick(!!manual);
        };
        void tick(false);
        return () => {
          alive = false;
          aliveRef.current = false;
          seq += 1;
          clearTimer();
          refreshRef.current = null;
          try { if (ctrl) ctrl.abort(); } catch {}
        };
      }, []);

      // 卸载清理：试听请求、气泡计时器与对象 URL。
      useEffect(() => () => {
        clearBubble();
        try { if (previewAbortRef.current) previewAbortRef.current.abort(); } catch {}
        previewAbortRef.current = null;
        revokeAudio();
      }, []);

      // 新音频就绪后自动播放；被浏览器拦截时保留原生控件由用户手动点播。
      useEffect(() => {
        if (!audioUrl) return;
        const el = audioRef.current;
        if (!el) return;
        try {
          const p = el.play();
          if (p && typeof p.catch === 'function') p.catch(() => {});
        } catch {}
      }, [audioUrl]);

      const voices = status && Array.isArray(status.voices)
        ? status.voices.filter((v) => v && typeof v.id === 'string' && v.id)
        : [];
      const models = status && Array.isArray(status.models)
        ? status.models.filter((m) => m && typeof m.id === 'string' && m.id)
        : [];
      const activeModel = status && typeof status.activeModel === 'string' ? status.activeModel : '';
      const activeModelMeta = models.find((m) => m.id === activeModel) || null;
      const activeModelLabel = activeModelMeta ? (activeModelMeta.label || activeModel) : activeModel;
      const modelVoices = activeModel ? voices.filter((v) => String(v.engine || '').toLowerCase() === activeModel) : [];
      const displayVoices = modelVoices.length ? modelVoices : voices;
      const savedVoice = status && status.voice && typeof status.voice.ttsVoice === 'string' ? status.voice.ttsVoice.trim() : '';
      const packDefaultVoice = status && typeof status.defaultVoice === 'string' ? status.defaultVoice.trim() : '';
      const wantedVoice = savedVoice || packDefaultVoice;
      const pendingVoiceValid = !!switchingVoice && voices.some((v) => v.id === switchingVoice);
      const savedVoiceValid = !!savedVoice && voices.some((v) => v.id === savedVoice);
      const packDefaultValid = !!packDefaultVoice && voices.some((v) => v.id === packDefaultVoice);
      const wantedVoiceValid = savedVoice ? savedVoiceValid : packDefaultValid;
      const selectedVoice = pendingVoiceValid
        ? switchingVoice
        : (savedVoiceValid ? savedVoice : (packDefaultValid ? packDefaultVoice : (voices.length ? voices[0].id : '')));
      const selectedVoiceMeta = voices.find((v) => v.id === selectedVoice) || null;
      const selectedVoiceLabel = selectedVoiceMeta ? (selectedVoiceMeta.label || selectedVoiceMeta.id) : selectedVoice;
      const savedVoiceMissing = !pendingVoiceValid && !!wantedVoice && voices.length > 0 && !wantedVoiceValid;
      const voiceSwitchBusy = switchingVoice !== '' || switchingModel !== '';

      const view = voiceDeriveView({ loading, connLost, status, action });
      const onlineNow = view.mode === 'online' && !connLost;
      const mainDisabled = !!action || !view.mainEnabled || voiceSwitchBusy;
      const engineError = !connLost && status && typeof status.engineError === 'string' ? voiceClip(status.engineError, 160) : '';
      const entryPort = status && status.port !== undefined && status.port !== null && status.port !== '' ? String(status.port) : '—';
      const enginePort = status && status.enginePort !== undefined && status.enginePort !== null && status.enginePort !== '' ? String(status.enginePort) : '—';
      const bubbleText = onlineNow && bubbleOn ? VOICE_PREVIEW_DONE_BUBBLE : view.bubble;
      const showAlert = !!error || (connLost && !!connError);
      const rootBusy = loading || !!action || previewBusy || refreshing || voiceSwitchBusy;

      const onMainClick = () => {
        if (actRef.current) return;
        if (view.mode === 'offline') void runAction('start');
        else if (view.mode === 'online' || view.mode === 'warming') void runAction('stop');
      };

      const runAction = async (kind) => {
        if (actRef.current) return;
        actRef.current = true;
        setAction({ kind });
        setError(null);
        setNotice('');
        try {
          const res = await voicePostJson(kind === 'start' ? '/voice/packs/start' : '/voice/packs/stop', { id: VOICE_PACK_ID });
          if (!aliveRef.current) return;
          if (kind === 'stop') { clearBubble(); setBubbleOn(false); }
          const warning = res && typeof res.warning === 'string' ? res.warning.trim() : '';
          if (warning) setNotice(`提示：${voiceClip(warning, 200)}`);
        } catch (e) {
          if (!aliveRef.current) return;
          setError({
            title: kind === 'start' ? '开启语音服务失败' : '关闭语音服务失败',
            message: voiceClip((e && e.message) || '请求失败', 240),
            hint: voiceClip((e && e.hint) || '', 240),
          });
        } finally {
          actRef.current = false;
          if (aliveRef.current) {
            setAction(null);
            try { window.dispatchEvent(new Event(VOICE_CHANGED_EVENT)); } catch {}
            if (refreshRef.current) refreshRef.current(false);
          }
        }
      };

      const runPreview = async () => {
        if (previewBusyRef.current || voiceSwitchRef.current || view.mode !== 'online' || connLost) return;
        if (previewAbortRef.current) { try { previewAbortRef.current.abort(); } catch {} previewAbortRef.current = null; }
        const text = (previewText || '').trim().slice(0, 300) || VOICE_PREVIEW_DEFAULT;
        const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        previewAbortRef.current = ctrl;
        previewBusyRef.current = true;
        setPreviewBusy(true);
        setError(null);
        setNotice('');
        clearBubble();
        setBubbleOn(false);
        try {
          const payload = { id: VOICE_PACK_ID, text };
          if (selectedVoice) payload.voice = selectedVoice;
          const res = await fetch(`${API}/voice/preview`, {
            method: 'POST',
            headers: { accept: 'audio/wav, application/json', 'content-type': 'application/json' },
            body: JSON.stringify(payload),
            signal: ctrl ? ctrl.signal : undefined,
          });
          if (!res.ok) {
            const data = await voiceReadJson(res);
            throw voiceMakeError(data, res.status);
          }
          const ctype = String((res.headers && typeof res.headers.get === 'function' && res.headers.get('content-type')) || '').toLowerCase();
          if (ctype.includes('application/json')) {
            const data = await voiceReadJson(res);
            if (data && data.ok === false) throw voiceMakeError(data, res.status);
            throw new Error('语音服务返回了非音频响应');
          }
          const blob = await res.blob();
          if (!blob || !blob.size) throw new Error('语音服务返回了空音频');
          if (!aliveRef.current) return;
          const durMs = voiceHeaderNumber(res, 'X-Voice-Duration-Ms');
          const synthMs = voiceHeaderNumber(res, 'X-Voice-Synth-Ms');
          const nextUrl = URL.createObjectURL(blob);
          revokeAudio();
          audioUrlRef.current = nextUrl;
          setAudioUrl(nextUrl);
          const sec = voiceSeconds(durMs) || voiceSeconds(synthMs);
          const voiceTag = selectedVoiceLabel ? `${selectedVoiceLabel} · ` : '';
          setNotice(sec ? `合成成功 · ${voiceTag}${sec} 秒 · 已在扬声器播放 ♪` : `合成成功 · ${voiceTag}已在扬声器播放 ♪`);
          clearBubble();
          setBubbleOn(true);
          bubbleTimerRef.current = window.setTimeout(() => {
            bubbleTimerRef.current = null;
            if (aliveRef.current) setBubbleOn(false);
          }, 8000);
        } catch (e) {
          if (!aliveRef.current) return;
          if (e && e.name === 'AbortError') return;
          clearBubble();
          setBubbleOn(false);
          setNotice('');
          setError({
            title: '试听失败',
            message: voiceClip((e && e.message) || '合成请求失败', 240),
            hint: voiceClip((e && e.hint) || '', 240),
          });
        } finally {
          if (previewAbortRef.current === ctrl) previewAbortRef.current = null;
          previewBusyRef.current = false;
          if (aliveRef.current) setPreviewBusy(false);
        }
      };

      const runSelectVoice = async (voiceId) => {
        const id = typeof voiceId === 'string' ? voiceId.trim() : '';
        if (!id || id === selectedVoice || voiceSwitchRef.current || modelSwitchRef.current || previewBusyRef.current || action || connLost) return;
        if (!voices.some((v) => v.id === id)) return;
        voiceSwitchRef.current = true;
        setSwitchingVoice(id);
        setError(null);
        setNotice('');
        try {
          const res = await voicePostJson('/voice/select', { voice: id });
          if (!aliveRef.current) return;
          const savedId = String((res && res.voice) || id);
          const meta = voices.find((v) => v.id === id) || null;
          const savedLabel = String((res && res.label) || (meta && meta.label) || savedId);
          clearBubble();
          setBubbleOn(false);
          revokeAudio();
          setAudioUrl('');
          setStatus((prev) => {
            if (!prev) return prev;
            const prevVoice = prev.voice && typeof prev.voice === 'object' ? prev.voice : {};
            return { ...prev, voice: { ...prevVoice, ttsVoice: savedId } };
          });
          setNotice(`已切换默认音色：${savedLabel}（试听与 QQ 语音合成都将使用它）`);
          if (refreshRef.current) refreshRef.current(false);
        } catch (e) {
          if (!aliveRef.current) return;
          setError({
            title: '切换音色失败',
            message: voiceClip((e && e.message) || '请求失败', 240),
            hint: voiceClip((e && e.hint) || '', 240),
          });
        } finally {
          voiceSwitchRef.current = false;
          if (aliveRef.current) setSwitchingVoice('');
        }
      };

      const runSelectModel = async (modelId) => {
        const id = typeof modelId === 'string' ? modelId.trim().toLowerCase() : '';
        if (!id || id === activeModel || modelSwitchRef.current || voiceSwitchRef.current || previewBusyRef.current || action || connLost) return;
        const meta = models.find((m) => m.id === id) || null;
        if (!meta || meta.installed === false) return;
        if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
          const ok = window.confirm(`切换到「${meta.label || id}」会重启声线引擎，期间试听与 QQ 语音暂不可用。继续吗？`);
          if (!ok) return;
        }
        modelSwitchRef.current = true;
        setSwitchingModel(id);
        setError(null);
        setNotice('');
        clearBubble();
        setBubbleOn(false);
        revokeAudio();
        setAudioUrl('');
        try {
          const res = await voicePostJson('/voice/models/select', { model: id });
          if (!aliveRef.current) return;
          const savedVoiceId = String((res && res.voice) || '');
          if (savedVoiceId) {
            setStatus((prev) => {
              if (!prev) return prev;
              const prevVoice = prev.voice && typeof prev.voice === 'object' ? prev.voice : {};
              return { ...prev, activeModel: id, voice: { ...prevVoice, ttsVoice: savedVoiceId } };
            });
          }
          const label = String((res && res.label) || (meta && meta.label) || id);
          let msg = `已切换模型：${label}`;
          if (savedVoiceId) msg += `，默认音色：${String((res && res.voiceLabel) || savedVoiceId)}`;
          if (res && typeof res.voiceWarning === 'string' && res.voiceWarning.trim()) msg += `（${voiceClip(res.voiceWarning, 120)}）`;
          setNotice(msg);
          try { window.dispatchEvent(new Event(VOICE_CHANGED_EVENT)); } catch {}
          if (refreshRef.current) refreshRef.current(false);
        } catch (e) {
          if (!aliveRef.current) return;
          setError({
            title: '切换模型失败',
            message: voiceClip((e && e.message) || '请求失败', 240),
            hint: voiceClip((e && e.hint) || '', 240),
          });
        } finally {
          modelSwitchRef.current = false;
          if (aliveRef.current) setSwitchingModel('');
        }
      };

      const dotClass = (tone) => `wv-dot wv-dot-${tone}`;
      const stateClass = (tone) => `wv-port-state wv-state-${tone}`;
      const haloOpacity = Math.max(0.25, Math.min(1, Number(view.halo) || 0.5));
      const artOpacity = Math.max(0.45, Math.min(1, Number(view.mascot) || 0.85));
      const eqOpacity = Math.max(0.35, Math.min(1, Number(view.eq) || 0.5));

      return h('div', { className: 'wcp-page wv-page', 'aria-busy': rootBusy ? 'true' : 'false', 'data-voice-mode': view.mode },
        h('style', null, PANEL_CSS),
        h('style', null, VOICE_CSS),
        h('section', { className: 'wv-card', 'data-mode': view.mode, 'aria-label': '小汐语音管家' },
          h('div', { className: 'wv-head' },
            h('div', { className: 'wv-brand' },
              avatarOk
                ? h('img', { className: 'wv-avatar', src: VOICE_ASSET_AVATAR, alt: '鲸小汐头像', draggable: false, onError: () => setAvatarOk(false) })
                : h('span', { className: 'wv-avatar wv-avatar-fb', role: 'img', 'aria-label': '鲸小汐头像' }, '🐋'),
              h('div', { className: 'wv-brand-text' },
                h('h1', { className: 'wv-title' }, '鲸小汐 · 语音管家'),
                h('div', { className: 'wv-kicker' }, '本地语音 · 本机运行'))),
            h('button', {
              type: 'button', className: 'wv-refresh', disabled: refreshing,
              'aria-label': '刷新语音服务状态', onClick: () => { if (refreshRef.current) refreshRef.current(true); },
            },
              h('span', { className: refreshing ? 'wv-spin' : undefined, 'aria-hidden': 'true' }, h(VoiceGlyph, { name: 'refresh' })),
              h('span', null, refreshing ? '刷新中…' : '刷新'))),
          h('div', { className: 'wv-hero', 'data-mode': view.mode },
            h('div', { className: 'wv-art-stage' },
              h('div', { className: 'wv-halo', 'aria-hidden': 'true', style: { opacity: haloOpacity } }),
              h('div', { className: 'wv-orbit', 'aria-hidden': 'true' }),
              h('span', { className: 'wv-bubble-dot wv-bd1', 'aria-hidden': 'true' }),
              h('span', { className: 'wv-bubble-dot wv-bd2', 'aria-hidden': 'true' }),
              h('span', { className: 'wv-bubble-dot wv-bd3', 'aria-hidden': 'true' }),
              artOk
                ? h('img', { className: 'wv-art', src: VOICE_ASSET_GIRL, alt: '鲸小汐立绘', draggable: false, style: { opacity: artOpacity }, onError: () => setArtOk(false) })
                : h('div', { className: 'wv-art wv-art-fb', role: 'img', 'aria-label': '鲸小汐立绘', style: { opacity: artOpacity } }, h('span', { 'aria-hidden': 'true' }, '🐋'))),
            h('div', { className: 'wv-talk' },
              h('span', { className: 'wv-note wv-note-1', 'aria-hidden': 'true' }, '♪'),
              h('span', { className: 'wv-note wv-note-2', 'aria-hidden': 'true' }, '♪'),
              h('div', { className: `wv-bubble${onlineNow && bubbleOn ? ' wv-bubble-pop' : ''}`, 'data-error': view.dot === 'error' ? 'true' : 'false' }, bubbleText),
              h('div', { className: 'wv-eq-wrap' },
                h('div', { className: `wv-eq${onlineNow ? ' is-on' : ''}`, 'aria-hidden': 'true', style: { opacity: eqOpacity } },
                  [0, 1, 2, 3, 4, 5, 6, 7, 8].map((i) => h('i', { key: i }))),
                h('div', { className: 'wv-eq-cap' }, onlineNow ? '本地合成 · 离线可用' : (view.mode === 'warming' || view.mode === 'starting' ? '声带预热中…' : '等待唤醒声带'))))),
          h('div', { className: 'wv-status' },
            h('div', { className: 'wv-status-main', role: 'status' },
              h('div', { className: 'wv-status-head' },
                h('span', { className: dotClass(view.dot), 'aria-hidden': 'true' }),
                h('h2', { className: 'wv-status-title' }, view.title),
                h('span', { className: `wv-badge wv-badge-${view.dot}` }, view.badge)),
              h('p', { className: 'wv-status-sub' }, view.sub)),
            engineError ? h('p', { className: 'wv-engineerr', role: 'alert' }, `引擎提示：${engineError}`) : null,
            h('div', { className: 'wv-ports' },
              h('div', { className: 'wv-port' },
                h('div', { className: 'wv-port-label' },
                  h('span', null, '语音入口 · voxd'),
                  h('span', { className: 'wv-port-num' }, entryPort)),
                h('div', { className: stateClass(view.voxdState) },
                  h('span', { className: dotClass(view.voxdState), 'aria-hidden': 'true' }),
                  h('span', null, view.voxdText))),
              h('div', { className: 'wv-port' },
                h('div', { className: 'wv-port-label' },
                  h('span', null, '声线引擎 · GPT-SoVITS'),
                  h('span', { className: 'wv-port-num' }, enginePort)),
                h('div', { className: stateClass(view.engineState) },
                  h('span', { className: dotClass(view.engineState), 'aria-hidden': 'true' }),
                  h('span', null, view.engineText))))),
          showAlert ? h('div', { className: 'wv-alert', role: 'alert' },
            error && error.title ? h('strong', null, error.title) : null,
            error && error.message ? h('div', { className: 'wv-alert-msg' }, error.message) : null,
            error && error.hint ? h('div', { className: 'wv-alert-hint' }, `提示：${error.hint}`) : null,
            connLost && connError ? h('div', { className: 'wv-alert-msg' }, `连接详情：${connError}`) : null,
            error ? h('button', { type: 'button', className: 'wv-alert-close', 'aria-label': '关闭错误提示', onClick: () => setError(null) }, '关闭') : null) : null,
          notice ? h('div', { className: 'wv-notice', role: 'status' }, notice) : null,
          models.length ? h('section', { className: 'wv-models', 'aria-label': '语音模型' },
            h('div', { className: 'wv-voices-head' },
              h('div', { className: 'wv-voices-heading' },
                h('div', { className: 'wv-voices-title' }, '语音模型'),
                h('div', { className: 'wv-voices-sub' }, '切换后会用新模型重启语音引擎；当前角色会自动换成该模型下的专属声线')),
              h('span', { className: 'wv-voices-count' }, `${models.length} 个模型`)),
            h('div', { className: 'wv-model-grid', role: 'radiogroup', 'aria-label': '可用模型' },
              models.map((m) => {
                const active = m.id === activeModel;
                const busy = switchingModel === m.id;
                const label = m.label || m.id;
                const metaLine = m.vram ? `显存占用 ${m.vram}` : '';
                const cardDisabled = connLost || !!action || previewBusy || voiceSwitchBusy || active || m.installed === false;
                return h('button', {
                  key: `model-${m.id}`, type: 'button', role: 'radio', 'aria-checked': active ? 'true' : 'false',
                  className: `wv-model${active ? ' is-active' : ''}${busy ? ' is-busy' : ''}`,
                  disabled: cardDisabled, 'aria-busy': busy ? 'true' : 'false',
                  'aria-label': `${label}${active ? '，当前模型' : ''}`,
                  onClick: () => { void runSelectModel(m.id); },
                },
                  h('span', { className: 'wv-model-top' },
                    h('span', { className: 'wv-model-name' }, label),
                    active && busy ? h('span', { className: 'wv-voice-current' }, '切换中…')
                      : active ? h('span', { className: 'wv-voice-current' }, '当前') : null,
                    m.installed === false ? h('span', { className: 'wv-model-tag' }, '未安装') : null),
                  m.desc ? h('span', { className: 'wv-model-desc' }, voiceClip(m.desc, 120)) : null,
                  metaLine ? h('span', { className: 'wv-model-meta' }, metaLine) : null);
              }))) : null,
          displayVoices.length ? h('section', { className: 'wv-voices', 'aria-label': '音色选择' },
            h('div', { className: 'wv-voices-head' },
              h('div', { className: 'wv-voices-heading' },
                h('div', { className: 'wv-voices-title' }, activeModelLabel ? `音色选择 · ${activeModelLabel}` : '音色选择'),
                h('div', { className: 'wv-voices-sub' }, '点击卡片设为默认音色，试听与 QQ 语音合成都使用它')),
              h('span', { className: 'wv-voices-count' }, `${displayVoices.length} 个可用`)),
            h('div', { className: 'wv-voice-grid', role: 'radiogroup', 'aria-label': '可用音色' },
              displayVoices.map((v) => {
                const active = v.id === selectedVoice;
                const busy = switchingVoice === v.id;
                const engine = voiceEngineLabel(v.engine);
                const label = v.label || v.id;
                const cardDisabled = connLost || !!action || previewBusy || voiceSwitchBusy;
                return h('button', {
                  key: v.id, type: 'button', role: 'radio', 'aria-checked': active ? 'true' : 'false',
                  className: `wv-voice${active ? ' is-active' : ''}${busy ? ' is-busy' : ''}`,
                  disabled: cardDisabled, 'aria-busy': busy ? 'true' : 'false',
                  'aria-label': `${label}${engine ? `，${engine}` : ''}${active ? '，当前默认音色' : ''}`,
                  onClick: () => { void runSelectVoice(v.id); },
                },
                  h('span', { className: 'wv-voice-radio', 'aria-hidden': 'true' }, active ? '✓' : ''),
                  h('span', { className: 'wv-voice-body' },
                    h('span', { className: 'wv-voice-top' },
                      h('span', { className: 'wv-voice-name' }, label),
                      engine ? h('span', { className: 'wv-voice-engine' }, engine) : null,
                      active && busy ? h('span', { className: 'wv-voice-current' }, '切换中…')
                        : active ? h('span', { className: 'wv-voice-current' }, '当前') : null),
                    v.desc ? h('span', { className: 'wv-voice-desc' }, voiceClip(v.desc, 96)) : null,
                    v.id !== label ? h('span', { className: 'wv-voice-id' }, v.id) : null));
              })),
            savedVoiceMissing ? h('div', { className: 'wv-voice-warn', role: 'status' },
              `已保存的默认音色「${wantedVoice}」不在当前语音包中，已临时显示可用音色「${selectedVoiceLabel || '无'}」；点击卡片可重新保存。`) : null) : null,
          h('div', { className: 'wv-preview' },
            h('div', { className: 'wv-preview-head' },
              h('label', { className: 'wv-preview-label', htmlFor: 'wv-preview-text' }, '试听文本'),
              h('span', { className: 'wv-preview-count' }, `${previewText.length}/300`)),
            h('textarea', {
              id: 'wv-preview-text', className: 'wv-preview-input', rows: 2, maxLength: 300,
              value: previewText, disabled: !onlineNow, placeholder: VOICE_PREVIEW_DEFAULT,
              'aria-label': '试听文本', onChange: (e) => setPreviewText(String(e.target.value || '').slice(0, 300)),
            }),
            h('div', { className: 'wv-preview-tip' }, onlineNow ? '最多 300 字，留空时会使用默认试听句；试听使用当前选中的音色。' : '语音服务在线后可编辑试听文本。')),
          h('div', { className: 'wv-actions' },
            h('button', {
              type: 'button', className: `wv-btn wv-main wv-main-${view.mainStyle}`, disabled: mainDisabled,
              'aria-label': view.mainText, 'aria-busy': view.mainStyle === 'busy' ? 'true' : 'false', onClick: onMainClick,
            },
              h('span', { className: view.mainIcon === 'spinner' ? 'wv-spin' : undefined, 'aria-hidden': 'true' }, h(VoiceGlyph, { name: view.mainIcon })),
              h('span', null, view.mainText)),
            h('button', {
              type: 'button', className: 'wv-btn wv-preview-btn', disabled: !onlineNow || previewBusy || voiceSwitchBusy,
              'aria-label': previewBusy ? '正在合成试听语音' : '试听当前文本', 'aria-busy': previewBusy ? 'true' : 'false',
              onClick: () => void runPreview(),
            },
              h('span', { className: previewBusy ? 'wv-spin' : undefined, 'aria-hidden': 'true' }, h(VoiceGlyph, { name: previewBusy ? 'spinner' : 'note' })),
              h('span', null, previewBusy ? '合成中…' : '试听一句'))),
          audioUrl ? h('div', { className: 'wv-audio-wrap' },
            h('div', { className: 'wv-audio-head' }, '试听音频'),
            h('audio', { ref: audioRef, className: 'wv-audio', controls: true, preload: 'auto', src: audioUrl, 'aria-label': '试听音频' }, '当前浏览器不支持音频播放。')) : null,
          h('div', { className: 'wv-foot' },
            h('span', { className: 'wv-foot-left' },
              h('span', { className: 'wv-foot-dot', 'aria-hidden': 'true' }),
              `鲸小汐核心 · 127.0.0.1:${entryPort} · 仅本机通信`),
            h('span', { className: 'wv-foot-right' }, '刷新状态 / 每 1.2 秒自动更新'))));
    }

    function fmtCardTime(ms) {
      if (!ms) return '—';
      try {
        const d = new Date(Number(ms));
        if (Number.isNaN(d.getTime())) return '—';
        return d.toLocaleString('zh-CN', { hour12: false });
      } catch { return '—'; }
    }

    const DOC_TABS = [
      { kind: 'core', title: '人格卡', scope: '所有场景' },
      { kind: 'private', title: '私聊规则', scope: 'QQ 私聊 / 主动联系' },
      { kind: 'group', title: '群聊规则', scope: 'QQ 群聊' },
    ];

    function PersonaDocsEditor({ docs, drafts, activeKind, loading, saving, error, backupBusy, variables, onTab, onChange, onSave, onDiscard, onReload, onLoadBackup, onEditVariables }) {
      const [backupSel, setBackupSel] = useState('');
      const doc = docs && activeKind ? docs[activeKind] : null;
      const backups = (doc && Array.isArray(doc.backups)) ? doc.backups : [];
      const tab = DOC_TABS.find((x) => x.kind === activeKind) || DOC_TABS[0];
      const text = doc && drafts && typeof drafts[activeKind] === 'string' ? drafts[activeKind] : '';
      const dirty = !!doc && text !== (doc.content || '');
      const over = !!doc && text.length > (doc.maxChars || 0);
      useEffect(() => { setBackupSel(''); }, [activeKind]);
      useEffect(() => {
        if (backupSel && !backups.some((b) => b.name === backupSel)) setBackupSel('');
      }, [backupSel, doc]);
      const emptyAllowed = !!doc && doc.allowEmpty !== false;
      const saveDisabled = !dirty || saving || backupBusy || over || (!emptyAllowed && !text.trim());
      const placeholder = activeKind === 'core'
        ? '在这里写鲸小汐的核心人格卡…'
        : '留空表示该场景不额外注入规则…';
      const varValues = (variables && variables.values) || {};
      const varSources = (variables && variables.sources) || {};
      const sourceText = (source, kind) => ({
        setting: '手动设置',
        qq: kind === 'owner' ? 'QQ 私聊昵称' : 'QQ 机器人昵称',
        fallback: '默认值',
      }[source] || '');
      return h('div', { className: 'wc-card wc-doc-card' },
        h('div', { className: 'wc-doc-tabs', role: 'tablist', 'aria-label': '人格与规则文档' },
          DOC_TABS.map((item) => {
            const d = docs && docs[item.kind];
            const isDirty = !!d && drafts && (drafts[item.kind] ?? '') !== (d.content || '');
            return h('button', {
              key: item.kind, type: 'button', role: 'tab', 'aria-selected': activeKind === item.kind,
              className: `wc-doc-tab${activeKind === item.kind ? ' on' : ''}`,
              onClick: () => onTab(item.kind),
            },
              h('strong', null, (d && d.title) || item.title, isDirty ? h('span', { className: 'wc-doc-dot', title: '有未保存的修改' }) : null),
              h('small', null, (d && d.scope) || item.scope));
          })),
        h('div', { className: 'wc-cardhead' },
          h('div', null,
            h('h3', null, tab.title),
            h('div', { className: 'wc-sub' }, '三份独立文档。改完点保存写入对应文件，下一次对话 / 唤醒立即生效；保存前会自动备份旧版本。')),
          h('span', { className: 'wc-pill' }, '可直接编辑')),
        h('div', { className: 'wc-doc-vars' },
          h('span', null,
            '变量：', h('code', null, '{{owner.name}}'), ' → ', h('b', null, varValues['owner.name'] || '—'),
            varSources['owner.name'] ? `（${sourceText(varSources['owner.name'], 'owner')}）` : '',
            ' · ', h('code', null, '{{bot.name}}'), ' → ', h('b', null, varValues['bot.name'] || '—'),
            varSources['bot.name'] ? `（${sourceText(varSources['bot.name'], 'bot')}）` : ''),
          h('button', { type: 'button', className: 'wc-btn sm', onClick: onEditVariables }, '修改称呼')),
        error ? h('div', { className: 'wc-doc-err' }, error) : null,
        !doc && loading ? h('div', { className: 'wc-sub' }, `正在读取${tab.title}…`) : null,
        !doc && !loading && !error ? h('div', { className: 'wc-sub' }, `暂时读不到${tab.title}。`) : null,
        doc ? h(React.Fragment, null,
          h('div', { className: 'wc-doc-scope' }, `自动注入范围：${doc.scope} · ${doc.description}`),
          h('div', { className: 'wc-doc-meta' },
            h('div', null, h('span', { className: 'wc-k' }, '生效文件'), h('code', null, doc.file || '—')),
            h('div', null, h('span', { className: 'wc-k' }, '当前来源'),
              doc.exists
                ? doc.source
                : (doc.isDefault ? `内置默认模板（保存后写入 ${doc.fileName}）` : `尚未建立，保存后写入 ${doc.fileName}`)),
            h('div', null, h('span', { className: 'wc-k' }, '最后保存'), fmtCardTime(doc.updatedAt))),
          h('textarea', {
            className: `wc-doc-text${over ? ' over' : ''}`, value: text, spellCheck: false,
            'aria-label': `${tab.title}内容`, placeholder,
            onChange: (e) => onChange(e.target.value),
          }),
          h('div', { className: 'wc-doc-foot' },
            h('div', { className: 'wc-doc-count' },
              h('span', null, `${text.length} 字${doc.maxChars ? ` / 上限 ${doc.maxChars}` : ''}`),
              h('span', { className: dirty ? 'wc-doc-dirty' : 'wc-doc-clean' }, dirty ? '● 有未保存的修改' : '● 已与文件同步'),
              over ? h('span', { className: 'wc-doc-over' }, '超出长度上限，请删减后再保存') : null,
              emptyAllowed && !text.trim() ? h('span', { className: 'wc-doc-tip' }, '内容为空：该场景不额外注入规则') : null),
            h('div', { className: 'wc-doc-actions' },
              h('button', { type: 'button', className: 'wc-btn', onClick: onReload, disabled: loading || saving || backupBusy }, loading ? '读取中…' : '重新读取'),
              h('button', { type: 'button', className: 'wc-btn', onClick: onDiscard, disabled: !dirty || saving }, '放弃修改'),
              h('button', { type: 'button', className: 'wc-btn primary', onClick: onSave, disabled: saveDisabled }, saving ? '保存中…' : `保存${tab.title}`))),
          h('div', { className: 'wc-doc-backups' },
            h('span', { className: 'wc-doc-backups-title' }, '历史版本'),
            backups.length ? h(React.Fragment, null,
              h('select', { value: backupSel, 'aria-label': `选择${tab.title}历史备份`, onChange: (e) => setBackupSel(e.target.value) },
                h('option', { value: '' }, `选择一份备份（共 ${backups.length} 份）`),
                backups.map((b) => h('option', { key: b.name, value: b.name }, `${fmtCardTime(b.updatedAt)} 的版本 · ${b.bytes} 字节`))),
              h('button', { type: 'button', className: 'wc-btn sm', disabled: !backupSel || backupBusy || saving, onClick: () => onLoadBackup(backupSel) }, backupBusy ? '载入中…' : '载入到编辑框'))
            : h('span', { className: 'wc-doc-tip' }, '还没有历史备份。第一次保存修改时，旧版会自动备份到这里（只载入编辑框，不会直接覆盖当前文件）。'),
            backups.length ? h('div', { className: 'wc-doc-tip', style: { flexBasis: '100%' } }, `每次保存前自动备份旧版，最多保留 ${doc.backupKeep || 30} 份；历史备份只载入编辑框，确认后再点保存。设置页的“恢复默认”不会改动这些文档。`) : null)
        ) : null);
    }

    function SettingsApp() {
      const [data, setData] = useState(null);
      const [draft, setDraft] = useState({});
      const [dirty, setDirty] = useState(() => new Set());
      const [active, setActive] = useState('overview');
      const [search, setSearch] = useState('');
      const [showAdvanced, setShowAdvanced] = useState(false);
      const [loading, setLoading] = useState(true);
      const [loadError, setLoadError] = useState('');
      const [saving, setSaving] = useState(false);
      const [toast, setToast] = useState(null);
      const [overview, setOverview] = useState(null);
      const [overviewLoading, setOverviewLoading] = useState(false);
      const [busyAction, setBusyAction] = useState('');
      const [docs, setDocs] = useState(null);
      const [docDrafts, setDocDrafts] = useState({ core: '', private: '', group: '' });
      const [docTab, setDocTab] = useState('core');
      const [docLoading, setDocLoading] = useState(true);
      const [docSaving, setDocSaving] = useState(false);
      const [docError, setDocError] = useState('');
      const [docBackupBusy, setDocBackupBusy] = useState(false);
      const [docVars, setDocVars] = useState(null);
      const toastTimer = useRef(null);

      const fieldMap = useMemo(() => {
        const map = new Map();
        if (data && data.schema) for (const g of data.schema.groups) for (const s of g.sections) for (const f of s.fields) map.set(f.key, f);
        return map;
      }, [data]);

      const notify = (text, isErr) => {
        setToast({ text, isErr: !!isErr });
        window.clearTimeout(toastTimer.current);
        toastTimer.current = window.setTimeout(() => setToast(null), isErr ? 6000 : 2600);
      };

      const applyValues = (values) => { setData((prev) => (prev ? { ...prev, values } : prev)); setDraft(clone(values)); setDirty(new Set()); };

      const load = async () => {
        setLoading(true); setLoadError('');
        try {
          const res = await api('/settings');
          setData(res); setDraft(clone(res.values)); setDirty(new Set());
        } catch (e) { setLoadError(String(e.message || e)); }
        finally { setLoading(false); }
      };
      const loadOverview = async () => {
        setOverviewLoading(true);
        try { const res = await api('/overview'); setOverview(res); }
        catch (e) { notify(`概览加载失败：${e.message}`, true); }
        finally { setOverviewLoading(false); }
      };
      // 人格卡 / 私聊规则 / 群聊规则是角色文件，不是配置项：单独读取/保存，不进入设置草稿与“恢复默认”。
      const applyDocs = (res) => {
        const nextDocs = (res && res.docs) || {};
        const nextDrafts = {};
        for (const tab of DOC_TABS) {
          nextDrafts[tab.kind] = typeof nextDocs[tab.kind]?.content === 'string' ? nextDocs[tab.kind].content : '';
        }
        setDocs(nextDocs);
        setDocDrafts(nextDrafts);
        if (res && res.variables) setDocVars(res.variables);
      };
      const loadDocs = async () => {
        setDocLoading(true); setDocError('');
        try {
          const res = await api('/persona/docs');
          applyDocs(res);
          return true;
        } catch (e) {
          setDocError(`读取文档失败：${e.message}`);
          return false;
        } finally { setDocLoading(false); }
      };
      const loadDoc = async (kind) => {
        const tab = DOC_TABS.find((t) => t.kind === kind) || DOC_TABS[0];
        setDocLoading(true); setDocError('');
        try {
          const res = await api(`/persona/docs/${kind}`);
          setDocs((prev) => ({ ...(prev || {}), [kind]: res }));
          setDocDrafts((prev) => ({ ...prev, [kind]: typeof res.content === 'string' ? res.content : '' }));
          return true;
        } catch (e) {
          setDocError(`读取${tab.title}失败：${e.message}`);
          return false;
        } finally { setDocLoading(false); }
      };
      const saveDoc = async () => {
        const kind = docTab;
        const doc = docs && docs[kind];
        if (!doc) return;
        setDocSaving(true);
        try {
          const res = await api(`/persona/docs/${kind}`, {
            method: 'PUT',
            body: { content: docDrafts[kind] ?? '', baseHash: doc.hash },
          });
          const { saved, backup, message, ...snap } = res;
          setDocs((prev) => ({ ...(prev || {}), [kind]: snap }));
          setDocDrafts((prev) => ({ ...prev, [kind]: typeof snap.content === 'string' ? snap.content : '' }));
          setDocError('');
          notify(saved === false ? `${snap.title}内容没有变化` : (message || `${snap.title}已保存`));
        } catch (e) {
          if (e.code === 'persona_doc_conflict') {
            setDocError(`保存被拦下：${e.message}。编辑框里的内容还在，可先复制留存，再点「重新读取」对照合并。`);
            notify(`${doc.title}保存失败：文件已被外部修改`, true);
          } else {
            setDocError(`保存${doc.title}失败：${e.message}`);
            notify(`保存${doc.title}失败：${e.message}`, true);
          }
        } finally { setDocSaving(false); }
      };
      const switchDoc = (kind) => {
        setDocTab(kind);
        setDocError('');
      };
      const reloadDoc = async () => {
        const kind = docTab;
        const doc = docs && docs[kind];
        if (!doc) return;
        if ((docDrafts[kind] ?? '') !== (doc.content || '')) {
          if (!window.confirm(`「${doc.title}」里有未保存的修改，重新读取会丢弃它们。要继续吗？`)) return;
        }
        const ok = await loadDoc(kind);
        if (ok) notify(`已重新读取${doc.title}`);
      };
      const discardDoc = () => {
        const kind = docTab;
        const doc = docs && docs[kind];
        if (!doc) return;
        setDocDrafts((prev) => ({ ...prev, [kind]: doc.content || '' }));
        setDocError('');
        notify(`已放弃${doc.title}的未保存修改`);
      };
      const loadDocBackup = async (name) => {
        const kind = docTab;
        if (!name) return;
        setDocBackupBusy(true);
        try {
          const res = await api(`/persona/docs/${kind}/backup?name=${encodeURIComponent(name)}`);
          setDocDrafts((prev) => ({ ...prev, [kind]: typeof res.content === 'string' ? res.content : '' }));
          setDocError('');
          notify(`已把备份 ${name} 载入编辑框（尚未保存）`);
        } catch (e) { notify(`读取历史备份失败：${e.message}`, true); }
        finally { setDocBackupBusy(false); }
      };

      useEffect(() => { void load(); void loadDocs(); }, []);
      useEffect(() => { if (active === 'overview') void loadOverview(); }, [active]);
      useEffect(() => {
        if (active !== 'personaDocs' || !docs) return;
        const dirtyDoc = DOC_TABS.some((tab) => (docDrafts[tab.kind] ?? '') !== (docs[tab.kind]?.content ?? ''));
        if (!dirtyDoc) void loadDocs();
      }, [active]);

      const onFieldChange = (field, value) => {
        setDraft((prev) => setPathImmutable(prev, field.path, value));
        setDirty((prev) => { const n = new Set(prev); n.add(field.key); return n; });
      };

      const buildPatchFromDirty = () => {
        const patch = {};
        for (const key of dirty) {
          const field = fieldMap.get(key); if (!field) continue;
          const value = getPath(draft, field.path);
          setPathPlain(patch, field.path, value);
        }
        return patch;
      };

      const save = async () => {
        if (!dirty.size) return;
        setSaving(true);
        try {
          const patch = buildPatchFromDirty();
          const res = await api('/settings', { method: 'PUT', body: { patch } });
          applyValues(res.values); notify(res.message || '设置已保存');
          if (active === 'overview') void loadOverview();
        } catch (e) { notify(`保存失败：${e.message}`, true); }
        finally { setSaving(false); }
      };

      const discard = () => { setDraft(clone(data.values)); setDirty(new Set()); notify('已放弃未保存的修改'); };

      const resetField = async (field) => {
        try {
          const res = await api('/settings/reset', { method: 'POST', body: { scope: field.key } });
          applyValues(res.values); notify(`已恢复「${field.label}」默认值`);
        } catch (e) { notify(`恢复默认失败：${e.message}`, true); }
      };

      const resetFields = async (fields) => {
        if (!fields.length) return;
        try {
          if (fields.length === 1) return resetField(fields[0]);
          const patch = {};
          for (const f of fields) setPathPlain(patch, f.path, f.default);
          const res = await api('/settings', { method: 'PUT', body: { patch } });
          applyValues(res.values); notify(`已恢复 ${fields.length} 项的默认值`);
        } catch (e) { notify(`恢复默认失败：${e.message}`, true); }
      };

      const resetAll = async () => {
        try {
          const res = await api('/settings/reset', { method: 'POST', body: { scope: 'all' } });
          applyValues(res.values); notify('全部设置已恢复默认');
        } catch (e) { notify(`恢复默认失败：${e.message}`, true); }
      };

      const applyPreset = async (id) => {
        try {
          const res = await api('/settings/preset', { method: 'POST', body: { id } });
          applyValues(res.values); notify('预设已应用');
        } catch (e) { notify(`应用预设失败：${e.message}`, true); }
      };

      const runAction = async (path, body, label) => {
        setBusyAction(label);
        try {
          const res = await api(path, { method: 'POST', body });
          notify(`${label}：${res.ok === false ? (res.error || res.message || '失败') : '完成'}`);
          if (active === 'overview') void loadOverview();
        } catch (e) { notify(`${label}失败：${e.message}`, true); }
        finally { setBusyAction(''); }
      };

      if (loading && !data) return h('div', { className: 'wc-root' }, h('style', null, CSS), h('div', { className: 'wc-top' }, h('h2', { className: 'wc-title' }, TITLE)), h('div', { className: 'wc-card' }, '正在加载设置…'));
      if (loadError && !data) return h('div', { className: 'wc-root' }, h('style', null, CSS), h('div', { className: 'wc-top' }, h('h2', { className: 'wc-title' }, TITLE)),
        h('div', { className: 'wc-card' }, `无法加载设置：${loadError}`, h('div', null, h('button', { type: 'button', className: 'wc-btn', onClick: () => void load() }, '重试'))));

      const schema = data.schema;
      const q = search.trim().toLowerCase();
      const DOC_ALIASES = {
        core: '人格卡 核心人格 角色卡 人设 persona.full.md 核心 人格',
        private: '私聊规则 私聊 QQ私聊 场景规则 rules.private.md 主动联系',
        group: '群聊规则 群聊 QQ群聊 场景规则 rules.group.md',
      };
      const qParts = q ? q.split(/\s+/) : [];
      const docHits = q ? DOC_TABS.filter((tab) => {
        const d = docs && docs[tab.kind];
        const hay = `${DOC_ALIASES[tab.kind]} ${d?.title || ''} ${d?.scope || ''} ${d?.fileName || ''} ${d?.description || ''}`.toLowerCase();
        return qParts.every((part) => hay.includes(part));
      }) : [];
      const docsHit = docHits.length > 0;
      const focusDocs = docsHit || (active === 'personaDocs' && !q);
      const docsDirty = !!docs && DOC_TABS.some((tab) => (docDrafts[tab.kind] ?? '') !== (docs[tab.kind]?.content ?? ''));
      const matches = (f, extra) => {
        if (!q) return true;
        const hay = `${f.label} ${f.help || ''} ${f.key} ${extra || ''}`.toLowerCase();
        return qParts.every((part) => hay.includes(part));
      };
      const visibleFields = (fields) => fields.filter((f) => showAdvanced || !f.advanced);
      const docEditorProps = {
        docs, drafts: docDrafts, activeKind: docTab, loading: docLoading, saving: docSaving, error: docError, backupBusy: docBackupBusy,
        variables: docVars,
        onTab: switchDoc,
        onChange: (v) => setDocDrafts((prev) => ({ ...prev, [docTab]: v })),
        onSave: () => void saveDoc(), onDiscard: discardDoc, onReload: () => void reloadDoc(), onLoadBackup: (name) => void loadDocBackup(name),
        onEditVariables: () => { setActive('persona'); setSearch(''); },
      };

      let main = null;
      if (q) {
        const groupsOut = [];
        for (const g of schema.groups) {
          const sectionsOut = [];
          for (const s of g.sections) {
            const fs = s.fields.filter((f) => matches(f, `${g.title} ${s.title}`));
            if (fs.length) sectionsOut.push({ ...s, fields: fs });
          }
          if (sectionsOut.length) groupsOut.push({ ...g, sections: sectionsOut });
        }
        const fieldTotal = groupsOut.reduce((n, g) => n + g.sections.reduce((m, s) => m + s.fields.length, 0), 0);
        main = h('div', { className: 'wc-main' },
          h('div', { className: 'wc-sub' }, `全局搜索“${search}”：在 ${groupsOut.length} 个模块中找到 ${fieldTotal} 项${docsHit ? ` · 另命中：${docHits.map((t) => t.title).join('、')}` : ''}`),
          docsHit ? h(PersonaDocsEditor, docEditorProps) : null,
          groupsOut.length === 0 ? (docsHit ? null : h('div', { className: 'wc-card' }, '没有匹配的设置项。')) : groupsOut.map((g) => h('div', { key: g.id, className: 'wc-card' },
            h('div', { className: 'wc-cardhead' }, h('h3', null, g.title)),
            g.sections.map((s) => h('div', { key: s.id },
              h('div', { className: 'wc-subgroup' }, s.title),
              s.fields.map((f) => h(FieldRow, { key: f.key, field: f, value: getPath(draft, f.path), dirty: dirty.has(f.key), onChange: (v) => onFieldChange(f, v), onReset: () => resetField(f) })))))));
      } else if (active === 'personaDocs') {
        main = h('div', { className: 'wc-main' },
          h('div', { className: 'wc-grouphead' },
            h('h2', null, '人格与规则'),
            h('div', { className: 'wc-sub' }, '三份独立文档：人格卡始终注入；私聊规则仅用于 QQ 私聊与主动联系；群聊规则仅用于 QQ 群聊。文内可用 {{owner.name}} / {{bot.name}}，运行时自动替换；保存后下一次对话 / 唤醒立即生效。')),
          h(PersonaDocsEditor, docEditorProps));
      } else if (active === 'overview') {
        main = h(Overview, { overview, loading: overviewLoading, onRefresh: () => void loadOverview(), goGroup: (id) => setActive(id), onAction: runAction, busyAction });
      } else {
        const group = schema.groups.find((g) => g.id === active) || schema.groups[0];
        main = h('div', { className: 'wc-main' },
          h('div', { className: 'wc-grouphead' },
            h('h2', null, group.title),
            group.description ? h('div', { className: 'wc-sub' }, group.description) : null),
          group.id === 'persona' ? h('div', { className: 'wc-card wc-doc-card wc-doc-summary' },
            h('div', { className: 'wc-cardhead' },
              h('div', { style: { minWidth: 0 } },
                h('h3', null, '人格与规则'),
                h('div', { className: 'wc-sub' }, docs
                  ? `${DOC_TABS.map((tab) => {
                    const d = docs[tab.kind];
                    return d ? `${d.title} ${d.chars} 字` : `${tab.title} —`;
                  }).join(' · ')} · 独立于下方的成长层 / 关系层参数`
                  : '正在读取文档…')),
              h('button', { type: 'button', className: 'wc-btn primary', style: { flex: 'none' }, onClick: () => setActive('personaDocs') }, '编辑人格与规则')),
            h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
              DOC_TABS.map((tab) => h('button', {
                key: tab.kind, type: 'button', className: 'wc-btn sm',
                onClick: () => { switchDoc(tab.kind); setActive('personaDocs'); },
              }, `编辑${tab.title}`))),
            h('div', { className: 'wc-sub' }, '保存前自动备份旧版，可随时载入历史版本；设置页的“恢复默认”不会改动这些文档。')) : null,
          group.id === 'memory' ? h('div', { className: 'wc-card' },
            h('div', { className: 'wc-cardhead' }, h('h3', null, '记忆预设'), h('span', { className: 'wc-pill' }, '切换预设不改数据')),
            h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
              (data.presets || []).map((p) => h('button', { key: p.id, type: 'button', className: 'wc-btn wc-preset', onClick: () => applyPreset(p.id), title: p.description },
                h('span', null, p.title), h('small', null, p.description)))) ) : null,
          group.id === 'diary' ? h('div', { className: 'wc-card' },
            h('div', { className: 'wc-cardhead' }, h('h3', null, '日记操作')),
            h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
              h('button', { type: 'button', className: 'wc-btn', disabled: !!busyAction, onClick: () => void runAction('/actions/diary', { action: 'today' }, '写今天的日记') }, '立即写今天的日记'),
              h('button', { type: 'button', className: 'wc-btn', disabled: !!busyAction, onClick: () => void runAction('/actions/diary', { action: 'catchup' }, '补写漏掉的日记') }, '补写漏掉的'),
              h('button', { type: 'button', className: 'wc-btn', disabled: !!busyAction, onClick: () => { const d = window.prompt('要重新生成的日期（YYYY-MM-DD）：'); if (d) void runAction('/actions/diary', { action: 'regenerate', date: d }, '重新生成日记'); } }, '重新生成某天…')),
            h('div', { className: 'wc-sub' }, '日记正文在日记目录的 YYYY-MM-DD.txt；这里只触发操作。')) : null,
          group.id === 'opinionBox' ? h(OpinionsPanel, null) : null,
          group.id === 'bili' ? h(BiliAccountPanel, null) : null,
          group.id === 'bili' ? h(BiliReviewPanel, null) : null,
          group.id === 'qq' ? h(BillingBody, { embedded: true }) : null,
          group.id === 'base' ? h('div', { className: 'wc-card' }, h('div', { className: 'wc-sub' }, '提示：数据目录、角色、桥接地址/端口修改后需要重启插件/桥接进程才生效。')) : null,
          group.sections.map((section) => {
            const fields = visibleFields(section.fields);
            if (!fields.length) return null;
            return h('div', { key: section.id, className: 'wc-card' },
              h('div', { className: 'wc-cardhead' },
                h('h3', null, section.title),
                h('button', { type: 'button', className: 'wc-btn sm', onClick: () => void resetFields(section.fields) }, '恢复本组默认')),
              fields.map((f, idx) => {
                const prev = idx > 0 ? fields[idx - 1] : null;
                return h(React.Fragment, { key: f.key },
                  f.subgroup && (!prev || prev.subgroup !== f.subgroup) ? h('div', { className: 'wc-subgroup' }, f.subgroup) : null,
                  h(FieldRow, { field: f, value: getPath(draft, f.path), dirty: dirty.has(f.key), onChange: (v) => onFieldChange(f, v), onReset: () => resetField(f) }));
              }));
          }),
          h('div', { className: 'wc-card' },
            h('div', { className: 'wc-cardhead' }, h('h3', null, '恢复默认')),
            h('div', { className: 'wc-sub' }, '只重置设置值，不删除任何记忆、日记、意见或状态文件；也不会改动人格卡、私聊规则或群聊规则。'),
            h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
              h('button', { type: 'button', className: 'wc-btn', onClick: () => void resetFields(group.sections.flatMap((s) => s.fields)) }, `恢复「${group.title}」整组默认`),
              h('button', { type: 'button', className: 'wc-btn danger', onClick: () => void resetAll() }, '全部恢复默认'))));
      }

      return h('div', { className: 'wc-root' },
        h('style', null, CSS),
        h('div', { className: 'wc-top' },
          h('div', null,
            h('h2', { className: 'wc-title' }, TITLE),
            h('div', { className: 'wc-sub' }, '独立记忆、人格成长、日记、意见箱与平台接入 · 设置页') ),
          h('div', { className: 'wc-toolbar' },
            h('div', { className: 'wc-search' }, h('input', { type: 'search', placeholder: '搜索所有设置项（名称 / 说明 / 键名）…', value: search, onChange: (e) => setSearch(e.target.value) })),
            h('label', { style: { display: 'flex', alignItems: 'center', gap: '5px', fontSize: '12px', cursor: 'pointer', whiteSpace: 'nowrap' } },
              h('input', { type: 'checkbox', checked: showAdvanced, onChange: (e) => setShowAdvanced(e.target.checked) }), '显示高级项'),
            h('button', { type: 'button', className: 'wc-btn sm', onClick: () => { void load(); if (active === 'overview') void loadOverview(); if (!docsDirty) void loadDocs(); }, disabled: loading || docLoading }, loading || docLoading ? '刷新中…' : '刷新'))),
        h('div', { className: `wc-layout${focusDocs ? ' wc-layout-focus' : ''}` },
          h('div', { className: 'wc-side' },
            h('button', { type: 'button', className: `wc-nav${active === 'overview' ? ' on' : ''}`, onClick: () => setActive('overview') }, h('span', null, '概览'), h('small', null, '状态')),
            h('button', { type: 'button', className: `wc-nav${active === 'personaDocs' ? ' on' : ''}`, onClick: () => { setActive('personaDocs'); setSearch(''); } }, h('span', null, '人格与规则'), h('small', null, '3 份')),
            schema.groups.map((g) => h('button', { key: g.id, type: 'button', className: `wc-nav${active === g.id ? ' on' : ''}`, onClick: () => { setActive(g.id); setSearch(''); } },
              h('span', null, g.title), h('small', null, String(g.sections.reduce((n, s) => n + s.fields.length, 0)))))) ,
          main),
        dirty.size > 0 ? h('div', { className: 'wc-savebar' },
          h('span', null, `已修改 ${dirty.size} 项（未保存）`),
          h('div', { style: { display: 'flex', gap: '8px' } },
            h('button', { type: 'button', className: 'wc-btn', onClick: discard, disabled: saving }, '放弃修改'),
            h('button', { type: 'button', className: 'wc-btn primary', onClick: () => void save(), disabled: saving }, saving ? '保存中…' : '保存修改'))) : null,
        toast ? h('div', { className: `wc-toast${toast.isErr ? ' err' : ''}` }, toast.text) : null);
    }

    function apply(ctx) {
      ctx.effect(
        () => ctx.slots.inject(
          'settings.section',
          () => ctx.slots.register(
            { name: 'settings.section', id: NS, order: 8, label: () => TITLE },
            SettingsApp,
          ),
          'whale-core: settings section',
        ),
        'whale-core: settings section',
      );
      registerWhalePanels(ctx);
    }

    return { inject: ['slots'], apply, SettingsApp };
  },
});
