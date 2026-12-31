#!/usr/bin/env node
// 鲸小汐 · 语音运行时部署脚本（核心自研）。
//
// 职责：
//   1) 把核心 voice-runtime/ 里的自研代码（voxd、scripts、配置模板）铺到运行时目录；
//   2) 生成 config.toml（不存在时）与 logs/gsv/tts_infer.yaml（指向 GPT-SoVITS 官方基础权重）；
//   3) --check 检查第三方依赖/模型是否已按 docs/voice-deploy/AI-DEPLOY.md 下载齐全；
//   4) --install-voices <zip|dir> 安装可选的鲸小汐/御姐音色包。
//
// 第三方依赖与模型不由本脚本下载：它们由部署者的 AI 按攻略 + assets.json 自行下载。
// 本脚本绝不联网、不执行第三方代码。
//
// 用法：
//   node scripts/voice/setup-voice.mjs --data-dir <dataDir>            # 铺代码 + 生成配置 + 状态检查
//   node scripts/voice/setup-voice.mjs --data-dir <dataDir> --check    # 只检查，不写任何文件
//   node scripts/voice/setup-voice.mjs --data-dir <dataDir> --install-voices <whale-voices-v1.0.0.zip>
//   node scripts/voice/setup-voice.mjs --runtime-dir <运行时目录> ...   # 直接指定运行时目录
// 选项：--force-config（覆盖已有 config.toml）、--json（状态输出 JSON）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CORE_ROOT = path.resolve(HERE, '..', '..');
const SRC_ROOT = path.join(CORE_ROOT, 'voice-runtime');
const PACK_ID = 'voice-local';
const CODE_ITEMS = ['voxd', 'scripts', 'engines.json', 'config.example.toml', 'voice-pack.json', 'README.md', 'templates', 'patches'];
const SKIP_NAMES = new Set(['__pycache__', '.DS_Store', 'Thumbs.db', '.pytest_cache']);
const RUNTIME_DIRS = ['voices', 'models', 'vendor', 'runtime', 'tools/bin', 'logs/gsv', 'cache'];

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const eq = a.indexOf('=');
    if (eq > 0) { out[a.slice(2, eq)] = a.slice(eq + 1); continue; }
    const key = a.slice(2);
    if (['check', 'help', 'force-config', 'json'].includes(key)) { out[key] = true; continue; }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) { out[key] = true; continue; }
    out[key] = next; i += 1;
  }
  return out;
}

function helpText() {
  return [
    '鲸小汐 · 语音运行时部署脚本',
    '',
    '用法：',
    '  node scripts/voice/setup-voice.mjs --data-dir <dataDir> [--check] [--force-config] [--json]',
    '  node scripts/voice/setup-voice.mjs --data-dir <dataDir> --install-voices <zip或目录>',
    '  node scripts/voice/setup-voice.mjs --runtime-dir <运行时目录> ...',
    '',
    '  --data-dir <目录>       whale-core 数据目录（运行时目录默认为 <dataDir>/state/voice/packs/voice-local）',
    '  --runtime-dir <目录>    直接指定运行时目录（覆盖 --data-dir 推导结果）',
    '  --check                 只检查不写入；全部就绪（至少一个引擎可用）退出码 0，否则 2',
    '  --force-config          覆盖已存在的 config.toml（默认保留用户的 config.toml）',
    '  --install-voices <路径> 安装可选音色包（whale-voices-*.zip 或已解压的目录），装到 <运行时>/voices/',
    '  --json                  状态检查以 JSON 输出',
    '  --help                  显示本说明',
    '',
    '第三方依赖与模型的下载步骤见 core 发行版 docs/voice-deploy/AI-DEPLOY.md 与 assets.json。',
  ].join('\n');
}

function log(msg) { process.stdout.write(`${msg}\n`); }
function fail(msg) { process.stderr.write(`[setup-voice] 错误：${msg}\n`); }

const args = parseArgs(process.argv.slice(2));
if (args.help) { log(helpText()); process.exit(0); }

function resolveDataDir() {
  if (typeof args['data-dir'] === 'string' && args['data-dir'].trim()) return path.resolve(args['data-dir'].trim());
  const envDir = process.env.WHALE_CORE_HOME;
  if (typeof envDir === 'string' && envDir.trim()) return path.resolve(envDir.trim());
  return '';
}

const dataDir = resolveDataDir();
const runtimeRoot = typeof args['runtime-dir'] === 'string' && args['runtime-dir'].trim()
  ? path.resolve(args['runtime-dir'].trim())
  : (dataDir ? path.join(dataDir, 'state', 'voice', 'packs', PACK_ID) : '');
if (!runtimeRoot) { fail('需要 --data-dir <dataDir>（或 --runtime-dir <目录>，或设置 WHALE_CORE_HOME）'); process.exit(2); }

const rt = (...p) => path.join(runtimeRoot, ...p);
function existsFile(file) { try { return fs.statSync(file).isFile(); } catch { return false; } }
function existsDir(dir) { try { return fs.statSync(dir).isDirectory(); } catch { return false; } }
function sha256File(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }

function walkFiles(dir, base = dir, out = []) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (SKIP_NAMES.has(e.name) || e.name.endsWith('.pyc')) continue;
    const abs = path.join(dir, e.name);
    const rel = path.relative(base, abs).split(path.sep).join('/');
    if (e.isDirectory()) walkFiles(abs, base, out);
    else if (e.isFile()) out.push(rel);
  }
  return out;
}

function copyTree(srcDir, dstDir, relBase = srcDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const e of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (SKIP_NAMES.has(e.name) || e.name.endsWith('.pyc')) continue;
    const src = path.join(srcDir, e.name);
    const dst = path.join(dstDir, e.name);
    if (e.isDirectory()) copyTree(src, dst, relBase);
    else if (e.isFile()) fs.copyFileSync(src, dst);
  }
}

function readText(file) { return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); }

function coreVersion() {
  try { return JSON.parse(readText(path.join(CORE_ROOT, 'package.json'))).version || '0.0.0'; } catch { return '0.0.0'; }
}

function hasGpu() {
  try {
    const r = spawnSync('nvidia-smi', ['-L'], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
    return r.status === 0 && /GPU \d|NVIDIA/i.test(String(r.stdout || ''));
  } catch { return false; }
}

function stageCode() {
  if (!existsDir(SRC_ROOT)) throw new Error(`核心缺少 voice-runtime 目录：${SRC_ROOT}`);
  for (const d of RUNTIME_DIRS) fs.mkdirSync(rt(...d.split('/')), { recursive: true });

  const copied = [];
  for (const item of CODE_ITEMS) {
    const src = path.join(SRC_ROOT, item);
    if (!fs.existsSync(src)) continue;
    const dst = rt(item);
    const st = fs.statSync(src);
    if (st.isDirectory()) copyTree(src, dst);
    else { fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(src, dst); }
    copied.push(item);
  }

  // 记录铺过的自研代码指纹，便于更新/排查。
  const files = {};
  for (const rel of walkFiles(SRC_ROOT).sort()) files[rel] = sha256File(path.join(SRC_ROOT, ...rel.split('/')));
  const sourceHash = crypto.createHash('sha256').update(JSON.stringify(files)).digest('hex');
  const staged = { schema: 1, packId: PACK_ID, coreVersion: coreVersion(), stagedAt: new Date().toISOString(), source: 'voice-runtime', sourceHash, files };
  fs.writeFileSync(rt('.whale-runtime.json'), `${JSON.stringify(staged, null, 2)}\n`, 'utf8');

  // config.toml：不存在才生成（除非 --force-config）。
  let configCreated = false;
  let configKept = false;
  if (!existsFile(rt('config.toml')) || args['force-config']) {
    const tpl = readText(path.join(SRC_ROOT, 'config.example.toml'));
    fs.writeFileSync(rt('config.toml'), tpl.endsWith('\n') ? tpl : `${tpl}\n`, 'utf8');
    configCreated = true;
  } else configKept = true;

  // logs/gsv/tts_infer.yaml：指向 GPT-SoVITS 官方基础预训练权重的 zero-shot 配置。
  let yaml = readText(path.join(SRC_ROOT, 'templates', 'gsv', 'tts_infer.yaml'));
  if (!hasGpu()) {
    yaml = yaml.replace('  device: cuda\n  is_half: true', '  device: cpu\n  is_half: false');
  }
  fs.writeFileSync(rt('logs', 'gsv', 'tts_infer.yaml'), yaml.endsWith('\n') ? yaml : `${yaml}\n`, 'utf8');

  const gsvPatch = applyGsvApiPatch();

  return { copied, sourceHash, files: Object.keys(files).length, configCreated, configKept, gsvPatch };
}

// 对下载到运行时的 GPT-SoVITS 官方 api_v2.py 打我们自研补丁：
// torchaudio 2.9 的 load() 依赖 torchcodec（Windows 没有稳定轮子），换成本地 soundfile 读取。
// 锚点用 `from tools.i18n.i18n import I18nAuto` 这一行，不依赖上游具体版本行号；已打过就跳过。
function applyGsvApiPatch() {
  const apiFile = rt('vendor', 'GPT-SoVITS', 'code', 'api_v2.py');
  if (!existsFile(apiFile)) return { status: 'waiting_source' };
  const snippetFile = path.join(SRC_ROOT, 'patches', 'gpt-sovits', 'api_v2_load_audio.snippet.py');
  if (!existsFile(snippetFile)) return { status: 'missing_snippet' };
  let text = fs.readFileSync(apiFile, 'utf8');
  if (text.includes('[voxd patch]')) return { status: 'already' };
  const anchor = 'from tools.i18n.i18n import I18nAuto';
  const idx = text.indexOf(anchor);
  if (idx < 0) return { status: 'anchor_not_found' };
  const nl = text.indexOf('\n', idx);
  const insertAt = nl >= 0 ? nl + 1 : text.length;
  const snippet = readText(snippetFile).trimEnd();
  text = `${text.slice(0, insertAt)}\n${snippet}\n${text.slice(insertAt)}`;
  fs.writeFileSync(apiFile, text.endsWith('\n') ? text : `${text}\n`, 'utf8');
  return { status: 'applied' };
}

function listVoices() {
  const root = rt('voices');
  let names = [];
  try { names = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name).sort(); } catch { return []; }
  return names.filter((n) => existsFile(path.join(root, n, 'voice.json')));
}

function collectChecks() {
  const file = (rel) => existsFile(rt(...rel.split('/')));
  const voices = listVoices();
  const checks = [
    { id: 'core_staged', label: '自研语音代码已铺到运行时目录', ok: file('voxd/api.py') && file('scripts/indextts_worker.py') && file('engines.json'), hint: '运行 node scripts/voice/setup-voice.mjs --data-dir <dataDir>' },
    { id: 'config_toml', label: '运行时配置 config.toml', ok: file('config.toml'), hint: '运行 setup-voice.mjs 自动生成' },
    { id: 'voxd_env', label: 'voxd Python 环境 (.venv)', ok: file('.venv/Scripts/python.exe'), hint: '按 AI-DEPLOY.md 创建 .venv 并安装 voice-runtime/scripts/requirements.txt' },
    { id: 'piper_model', label: 'Piper 兜底声音模型 zh_CN-huayan-medium.onnx(+json)', ok: file('models/zh_CN-huayan-medium.onnx') && file('models/zh_CN-huayan-medium.onnx.json'), hint: '按 assets.json 的 piper-huayan 项下载' },
    { id: 'ffmpeg', label: 'ffmpeg（tools/bin/ffmpeg.exe）', ok: file('tools/bin/ffmpeg.exe'), hint: '按 assets.json 的 ffmpeg 项下载' },
    { id: 'gsv_env', label: 'GPT-SoVITS Python 环境 (.venv-gsv)', ok: file('.venv-gsv/Scripts/python.exe'), hint: '按 AI-DEPLOY.md 创建 .venv-gsv 并安装 requirements-gsv.txt' },
    { id: 'gsv_source', label: 'GPT-SoVITS 官方源码 (vendor/GPT-SoVITS/code)', ok: file('vendor/GPT-SoVITS/code/api_v2.py'), hint: '按 assets.json 的 gpt-sovits-source 项 git clone' },
    { id: 'gsv_weights', label: 'GPT-SoVITS 基础预训练权重', ok: file('vendor/GPT-SoVITS/code/GPT_SoVITS/pretrained_models/chinese-roberta-wwm-ext-large/config.json') && file('vendor/GPT-SoVITS/code/GPT_SoVITS/pretrained_models/chinese-hubert-base/config.json') && file('vendor/GPT-SoVITS/code/GPT_SoVITS/pretrained_models/gsv-v2final-pretrained/s1bert25hz-5kh-longer-epoch=12-step=369668.ckpt') && file('vendor/GPT-SoVITS/code/GPT_SoVITS/pretrained_models/gsv-v2final-pretrained/s2G2333k.pth'), hint: '按 assets.json 的 gpt-sovits-weights 项下载' },
    { id: 'gsv_yaml', label: 'GPT-SoVITS 推理配置 logs/gsv/tts_infer.yaml', ok: file('logs/gsv/tts_infer.yaml'), hint: '运行 setup-voice.mjs 自动生成' },
    { id: 'indextts_env', label: 'IndexTTS Python 环境 (.venv-i25)', ok: file('.venv-i25/Scripts/python.exe'), hint: '按 AI-DEPLOY.md 创建 .venv-i25 并 uv pip install -e vendor/IndexTTS' },
    { id: 'indextts_source', label: 'IndexTTS 官方源码 (vendor/IndexTTS)', ok: file('vendor/IndexTTS/indextts/infer_v2_5.py'), hint: '按 assets.json 的 indextts-source 项 git clone + checkout' },
    { id: 'indextts_weights', label: 'IndexTTS-2.5 模型权重 (models/IndexTTS-2.5)', ok: file('models/IndexTTS-2.5/config.yaml') && file('models/IndexTTS-2.5/gpt.pth') && file('models/IndexTTS-2.5/codec.pth') && file('models/IndexTTS-2.5/s2mel.pth'), hint: '按 assets.json 的 indextts-weights 项下载' },
    { id: 'voices', label: '自研音色包（可选）', ok: voices.length > 0, optional: true, detail: voices.length ? voices.join('、') : '未安装（可选音色包未装）', hint: '下载 whale-voices-v1.0.0.zip 后运行 setup-voice.mjs --install-voices <zip>' },
  ];
  const get = (id) => checks.find((c) => c.id === id)?.ok === true;
  const engines = {
    piper: get('voxd_env') && get('piper_model'),
    gsv: get('voxd_env') && get('gsv_env') && get('gsv_source') && get('gsv_weights') && get('gsv_yaml'),
    indextts: get('voxd_env') && get('indextts_env') && get('indextts_source') && get('indextts_weights'),
  };
  const voiceIds = voices;
  const ready = engines.indextts || engines.gsv || engines.piper;
  return { runtimeRoot, dataDir, voiceIds, checks, engines, ready };
}

function printReport(report) {
  log(`语音运行时目录：${report.runtimeRoot}`);
  log('');
  for (const c of report.checks) {
    const tag = c.ok ? '[ OK ]' : (c.optional ? '[可选]' : '[缺失]');
    let line = `${tag} ${c.label}`;
    if (c.detail) line += ` — ${c.detail}`;
    log(line);
    if (!c.ok && c.hint) log(`         → ${c.hint}`);
  }
  log('');
  const en = report.engines;
  log(`引擎就绪：IndexTTS-2.5=${en.indextts ? '是' : '否'}  GPT-SoVITS=${en.gsv ? '是' : '否'}  Piper兜底=${en.piper ? '是' : '否'}`);
  log(`已安装音色：${report.voiceIds.length ? report.voiceIds.join('、') : '（无）'}`);
  log(report.ready ? '结论：运行时可用（至少一个引擎就绪）。' : '结论：运行时尚未就绪，请按 docs/voice-deploy/AI-DEPLOY.md 补齐上面标 [缺失] 的项。');
}

function installVoices(srcInput) {
  const src = path.resolve(String(srcInput));
  if (!fs.existsSync(src)) throw new Error(`找不到音色包：${src}`);
  fs.mkdirSync(rt('voices'), { recursive: true });
  const isDir = fs.statSync(src).isDirectory();
  let srcVoicesDir = '';
  let usageFile = '';
  let tmpDir = '';
  if (isDir) {
    srcVoicesDir = existsDir(path.join(src, 'voices')) ? path.join(src, 'voices') : src;
    const cand = path.join(src, '使用说明.md');
    if (existsFile(cand)) usageFile = cand;
  } else {
    // zip：用系统 tar（Windows 10+ 自带 bsdtar）解到临时目录，先校验条目安全，再只取 voices/。
    const list = spawnSync('tar', ['-tf', src], { encoding: 'utf8', windowsHide: true });
    if (list.status !== 0) throw new Error(`无法读取 zip 目录（需要系统 tar）：${String(list.stderr || '').slice(0, 200)}`);
    const entries = String(list.stdout || '').split(/\r?\n/).filter(Boolean);
    for (const e of entries) {
      const norm = e.replace(/\\/g, '/');
      if (norm.startsWith('/') || /^[A-Za-z]:/.test(norm) || norm.split('/').includes('..')) {
        throw new Error(`音色包包含不安全的路径：${e}`);
      }
    }
    if (!entries.some((e) => e.replace(/\\/g, '/').startsWith('voices/'))) throw new Error('压缩包里没有 voices/ 目录，不是鲸小汐音色包');
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-voices-'));
    const x = spawnSync('tar', ['-xf', src, '-C', tmpDir], { encoding: 'utf8', windowsHide: true });
    if (x.status !== 0) throw new Error(`解压音色包失败：${String(x.stderr || '').slice(0, 200)}`);
    srcVoicesDir = path.join(tmpDir, 'voices');
    const cand = path.join(tmpDir, '使用说明.md');
    if (existsFile(cand)) usageFile = cand;
    if (!existsDir(srcVoicesDir)) { fs.rmSync(tmpDir, { recursive: true, force: true }); throw new Error('压缩包里没有 voices/ 目录'); }
  }
  const installed = [];
  try {
    for (const e of fs.readdirSync(srcVoicesDir, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      const from = path.join(srcVoicesDir, e.name);
      if (!existsFile(path.join(from, 'voice.json'))) continue;
      copyTree(from, path.join(rt('voices'), e.name));
      installed.push(e.name);
    }
    if (usageFile) fs.copyFileSync(usageFile, rt('VOICE-PACK-USAGE.md'));
  } finally {
    if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
  }
  if (!installed.length) throw new Error('音色包里没有可安装的音色（缺少 含 voice.json 的目录）');
  return installed;
}

try {
  if (args['install-voices']) {
    const installed = installVoices(args['install-voices']);
    log(`已安装音色：${installed.join('、')}`);
    log(`安装位置：${rt('voices')}`);
    if (existsFile(rt('VOICE-PACK-USAGE.md'))) log(`使用说明：${rt('VOICE-PACK-USAGE.md')}`);
  }
  if (!args.check || !args['install-voices']) {
    if (!args.check) {
      const info = stageCode();
      log(`已铺自研语音代码：${info.copied.join('、')}（共 ${info.files} 个文件，sourceHash=${info.sourceHash.slice(0, 12)}）`);
      log(`config.toml：${info.configCreated ? '已生成' : '已保留现有配置'}；logs/gsv/tts_infer.yaml 已写入`);
      const gp = info.gsvPatch?.status || '';
      log(`GPT-SoVITS api_v2.py 补丁：${gp === 'applied' ? '已应用（soundfile 替代 torchaudio.load）' : gp === 'already' ? '已存在' : gp === 'waiting_source' ? '等待下载 GPT-SoVITS 源码后重跑本脚本' : gp === 'anchor_not_found' ? '未找到插入锚点，请按 AI-DEPLOY.md 手动打补丁' : '跳过'}`);
      log('');
    }
  }
  const report = collectChecks();
  if (args.json) log(JSON.stringify(report, null, 2));
  else if (!args.check || args['install-voices'] || args.json === undefined) printReport(report);
  if (args.check) process.exitCode = report.ready ? 0 : 2;
} catch (e) {
  fail(String(e?.message || e));
  process.exit(1);
}

