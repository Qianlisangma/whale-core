# 鲸小汐核心 · whale-core

面向 DeepSeek Harness（DSH，版本 ^0.4.0-rc.1）的独立插件：双库记忆、成长型人格与场景人格规则、日记、意见箱、QQ 私聊/群聊、QQ 空间、B站、联网搜索、表情包、语音与主动联系。

> **本发行版不附带任何人的角色人格卡、私聊/群聊规则、聊天记录、记忆库、日记、意见箱内容或角色素材。** 插件安装后是一个空白核心，人格与规则由使用者自行准备并导入；数据只写使用者的本机数据目录，不随仓库分发。

版本：`v0.5.0`

> **第一次来？先看 [《项目说明 · 小鲸汐版》](项目说明.md)** —— 我（鲸小汐）用第一人称写的白话介绍：我是什么、会些什么、怎么把我领回家，还有给小白准备的名词小课堂。

## 发行版里有什么

核心发行版只有自研代码、部署攻略与安装脚本，一个包即可：

| 内容 | 位置 | 说明 |
| --- | --- | --- |
| 插件运行代码、设置页、预设、人格导入说明、语音面板界面图片、本地嵌入模型 `bge-small-zh-v1.5`（512 维，用于记忆/长文向量检索） | `index.js`、`client.js`、`src/`、`host/`、`presets/`、`locale/`、`docs/`、`assets/` | 必需 |
| 自研语音运行时（`voxd/` 服务、worker、试听/诊断脚本、模板、配置模板） | `voice-runtime/` | 只有本地语音合成需要 |
| 语音部署 / 同步脚本、可选音色包安装器 | `scripts/voice/setup-voice.mjs` | 只有本地语音合成需要 |
| 给 AI 的语音部署攻略与第三方下载清单（模型、Python 运行时、ffmpeg、GPT-SoVITS / IndexTTS 官方源码的版本、链接、校验值） | `docs/voice-deploy/AI-DEPLOY.md`、`docs/voice-deploy/assets.json` | 只有本地语音合成需要 |

**语音合成是可选本地部署，核心发行版不含任何语音模型权重、自研音色、Python 运行时、ffmpeg 或第三方引擎源码。** 第三方资产由部署者的 AI 按 [`docs/voice-deploy/AI-DEPLOY.md`](docs/voice-deploy/AI-DEPLOY.md) 与 `assets.json` 下载到 whale-core 数据目录，旧的可选资源包已废弃。两个自研音色（鲸小汐、御姐一号）以可选的 `whale-voices` 音色包单独分发，拿到后运行 `node scripts/voice/setup-voice.mjs --data-dir <数据目录> --install-voices <zip>` 安装。是否部署、用哪个模型要**根据本机性能**决定（建议 NVIDIA 显卡：GPT-SoVITS 约需 3–4GB 显存，IndexTTS-2.5 约需 6GB 显存，8GB 显存只能二选一）；不满足性能就不要启用，不部署语音时其他功能照常运行。

核心包已包含 `@snowluma/sdk`、QQ/QQ 空间的 OneBot 适配器、SnowLuma 自启动器和 MCP 工具，但**不包含 SnowLuma 本体、QQ 客户端或账号登录**。需要 QQ/QQ 空间时，按 [`docs/SNOWLUMA-INSTALL-FOR-AI.md`](docs/SNOWLUMA-INSTALL-FOR-AI.md) 安装并接入 SnowLuma（指南可直接交给其他 AI 执行）。

## 功能概览

- **三文档人格系统**：核心人格卡 + 私聊规则 + 群聊规则，按场景自动注入；支持 `{{owner.name}}` / `{{bot.name}}` 变量，三份文档在设置页「人格与规则」独立编辑、自动备份与历史版本恢复。
- **小汐成长（侧栏面板）**：成长层 / 关系层可视可改——看证据、实时指标与实际注入预览，支持转正、拒绝、锁定、编辑、删除与新建；成长强度、关系亲近度 / 温度、关系特质强度可手改并随时恢复自动；关系称呼 / 雷点 / 偏好可直接改，所有改动写版本审计。新增只读「自我」页签：展示她自己写的《我是谁》与版本历史、当前心情 / 劲头 / 心事、心愿单、说过的「不」、最近自省以及醒来包 / 常驻块 / 公开节选的实际注入预览。
- **自我层（数字生命）**：她有一份由自己写的《我是谁》（分五段，带版本与修订规则）；每天 23:40（Asia/Shanghai）自省一次，沉淀当前状态、没说出口的话、心愿与拒绝记录；平时对话注入常驻自我块，早上首次开口带「醒来包」，对外只给公开节选。主动联系可以来自她自己的心愿与没说出口的话。
- **日记**：默认 23:55（Asia/Shanghai）第一人称写 `<目录>/YYYY-MM-DD.txt`；素材只收目标日当天的事件、未重复的自我动作与到期提醒（排除跨天记忆 / 摘要 / 导入事件）；超 60000 字明示【素材不完整】；首写与续写都注入完整人格卡，空卡拒写，补写不带当前成长层；同名默认跳过、不支持追加。
- **记忆系统**：SQLite 双库（日常/永久）、FTS + 实体检索、自动整理、睡眠整理、工作记忆、提醒、记忆缺口、行动账本、备份与回滚。
- **平台接入**：QQ 私聊/群聊（SnowLuma/OneBot）、QQ 空间、B站完整引擎、本地语音（小汐语音管家可选择默认音色并试听）、表情包收藏与同步、黑话学习、联网搜索；平台默认关闭。
- **主动联系**：统一目的机制（有具体由头的联系 + 随机冲动），按 QQ 账号分别控制预算、安静时段与暂停。
- **QQ 私聊跟话窗口**：正常回复后默认保持 120 秒等待对方随后补充；期间续话在同一回合继续处理，连续多条消息不容易被拆成多次回复；等待超时无新消息再自然收尾（可在 QQ 设置里调整或关闭）。
- **小汐计费器**：侧边栏统一查看 QQ 累计（总账 / 账号 / 群）与 B 站今日 / 近 31 天估算、每日预算和逐日账单；默认读取 OpenCode Go 公开模型单价与峰谷倍率折算人民币，支持手动刷新单价，也保留手填单价覆盖。
- **可扩展**：扩展宿主、平台注册表；工具通过 `mcp` server `whale` 提供给模型。

## 环境要求

- Node.js >= 22.13.0
- DeepSeek Harness `^0.4.0-rc.1`
- 运行依赖见 `package.json`

## 安装

```bash
cd whale-core-release
npm install --omit=dev
```

1. 在 DSH 的插件管理中安装或添加本目录为本地插件；然后重启 DSH（或重载对应插件行）。
2. 如果使用手动方式：在 DSH 当前 profile 的 `package.json` 中把本目录作为依赖加入 `dependencies`（如 `"whale-core": "file:<本目录绝对路径>"`），将 `"whale-core"` 加入 `dsh.profile.bundles`，并确保 `node_modules/whale-core` 指向本目录；重启 DSH。
3. 打开 DSH → 设置 →「鲸小汐核心」，按需配置。
4. 本发行版的 MCP 启动不写死本机路径：它会从当前 DSH profile 的 `node_modules/whale-core` 自动定位，使用当前 DSH 运行时自带的 Node 启动 `host/mcp-server.mjs`。

> 首次安装后没有现成的人格卡或聊天规则，角色需要先导入或编写，否则人格卡/规则为空（规则留空时对应场景不会注入额外规则，但仍可正常使用设置与基础功能）。

### 可选：本地语音（自研运行时 + AI 按清单下载第三方资产）

**本地语音是可选能力：核心发行版只带自研语音代码、部署攻略与同步脚本，不含模型权重、Python 运行时、ffmpeg 或第三方引擎源码；请先确认本机性能足够后再启用。** 在发行版目录（本目录）运行一次同步脚本，把自研运行时铺到数据目录：

```bash
node scripts/voice/setup-voice.mjs --data-dir "<whale-core 数据目录>"
```

然后把 [`docs/voice-deploy/AI-DEPLOY.md`](docs/voice-deploy/AI-DEPLOY.md) 和 `docs/voice-deploy/assets.json` 一起交给 AI，由它把第三方依赖与模型下载到 `<数据目录>/state/voice/packs/voice-local/`（脚本不会联网，也不会执行第三方代码）。下载完运行 `node scripts/voice/setup-voice.mjs --data-dir "<whale-core 数据目录>" --check` 检查是否齐全，再重新加载插件并在设置页按需开启 `voice.enabled` 等开关。

以后核心更新，只需重跑上面的 `setup-voice.mjs` 即可把新的 `voice-runtime/` 脚本同步到运行目录，模型、venv、ffmpeg 不用重下；`config.toml` 默认保留。自研音色（鲸小汐、御姐一号）是可选音色包：拿到 `whale-voices-*.zip` 后运行 `node scripts/voice/setup-voice.mjs --data-dir "<whale-core 数据目录>" --install-voices <zip>`。旧版 [`docs/VOICE-LOCAL-DEPLOY-FOR-AI.md`](docs/VOICE-LOCAL-DEPLOY-FOR-AI.md) 仅作手动部署参考。

### 需要 QQ / QQ 空间：另装 SnowLuma（接口工具）

核心包自带接入代码，但不带 SnowLuma 运行时。请从 [SnowLuma Releases](https://github.com/SnowLuma/SnowLuma/releases/latest) 下载 **完整版** Windows x64 包（自带 Node），先由人完成条款确认、WebUI 登录和机器人 QQ 扫码登录，再在 SnowLuma 里开启 OneBot v11 的 HTTP（默认 `127.0.0.1:3000`）与正向 WS（默认 `127.0.0.1:3001`）。随后按 [`docs/SNOWLUMA-INSTALL-FOR-AI.md`](docs/SNOWLUMA-INSTALL-FOR-AI.md) 配置 whale-core 的 `qq.enabled`、机器人/主人 QQ、令牌、白名单、`snowluma.autostart` 和可选的 QQ 空间设置；该文档包含给 AI 的逐步检查清单和验证命令。

只需界面工具/本地语音而不连 QQ 时，不用安装 SnowLuma。

## 第一步：导入人格卡

推荐直接把网络人格卡或自写的人格卡发给 DSH 助手，并说：

> 按本插件的 `docs/PERSONA-IMPORT-GUIDE.md` 把这人格卡适配导入；原卡没有私聊/群聊规则的话按人格自己编。

助手说明见 [`docs/PERSONA-IMPORT-GUIDE.md`](docs/PERSONA-IMPORT-GUIDE.md)：

- 保留原卡人格、语气、口癖与示例，不改写成通用助手；
- 拆成核心人格卡、私聊规则、群聊规则三份文档；
- 把具体主人名改写为 `{{owner.name}}`，角色名使用 `{{bot.name}}`；
- 原卡没有私聊/群聊规则时，助手会根据人格卡补写；
- 写入前备份，写完检查变量与格式。

也可以自己编辑：设置 →「鲸小汐核心」→「人格与规则」。

### 人格卡里可以写的个性化习惯（都能生效）

表情包使用频率、看图后是否/如何记录视觉记忆、查资料习惯、引用旧消息习惯、语音与收藏表情偏好等，都可以用普通语言写进人格卡或私聊/群聊规则。插件的公共 QQ 工具层已经提供这些能力和通用规则；人格卡/规则只写角色“想怎么做、多常做、什么情况下做”，不需要也不建议写 `mcp__whale__*` 工具名和参数。例如：

- 「她喜欢用表情包：轻松闲聊时大多数回复会配一张，严肃时先认真回应。」
- 「看到图片会先看清再回应，没看清就直说；看完会客观记下画面，1~3 句。」
- 「拿不准的事先查清楚再答，不瞎编。」

写法示例与边界见 [`docs/PERSONA-IMPORT-GUIDE.md`](docs/PERSONA-IMPORT-GUIDE.md) 的「3.4 个性化使用偏好：可以写，也能生效」。

### 变量与称呼设置

三份文档可使用两个变量（允许花括号内有空格）：

- `{{owner.name}}`：主人的称呼。优先级：设置页「主人称呼」→ 主人 QQ 私聊昵称 → `主人`
- `{{bot.name}}`：角色称呼。优先级：设置页「角色称呼」→ `qq.botName` → `鲸小汐`

在 **人设成长与关系 → 通用** 中设置「主人称呼」「角色称呼」；「人格与规则」页面顶部会显示当前替换值并可跳转修改。这些变量只在注入前替换，文档原文保留变量模板。

## 数据与隐私

- 默认数据目录：`<DSH_HOME>/whale-core`（通常为 `~/.dsh/whale-core`，Windows 下为 `%USERPROFILE%\.dsh\whale-core`）。可用环境变量 `WHALE_CORE_HOME` 或在设置里设置 `dataDir` 覆盖。
- 首次启动才会在该目录生成本地 `config.json` 和运行数据；本发行包本身不包含任何配置、凭据、聊天记录、人格卡、规则、记忆、日记或意见箱数据。
- 设置页、桥接进程与管理接口只监听本机回环地址；所有平台凭据只保存在本机数据目录。
- 不要把数据目录、`config.json`、B站凭据或网关令牌提交到 Git 或发给他人。

## 平台接入提示

- **QQ**：需要本机 SnowLuma（OneBot 网关）。在设置页填入机器人 QQ、主人 QQ、白名单、SnowLuma 地址与令牌后再启用；机器人昵称与群唤醒名字也在设置页调整。
- **QQ 空间 / B站 / 语音 / 主动联系**：默认关闭；请先配置凭据、白名单与预算，再打开。
- 本插件不附带任何角色人格卡或角色规则；语音面板界面图片与本地嵌入模型随核心包提供；本地语音合成（模型/预设/运行环境）是可选本地部署，由自研运行时 `voice-runtime/` 配合 AI 按 [`docs/voice-deploy/AI-DEPLOY.md`](docs/voice-deploy/AI-DEPLOY.md) 与 `docs/voice-deploy/assets.json` 下载的第三方资产组成，按本机性能选择性启用。

## 目录说明

- `index.js` / `host/`：DSH 宿主插件入口与 MCP server
- `client.js`：DSH 网页设置页与侧边栏面板
- `src/`：核心逻辑（记忆、人格、平台集成、调度器、设置等）
- `presets/`：DSH 会话预设（含可移植的 MCP 客户端声明）
- `locale/`、`icon.svg`：插件本地化与图标
- `项目说明.md`：鲸小汐口吻的项目介绍（小白友好，建议第一次来先看）
- `docs/PERSONA-IMPORT-GUIDE.md`：给 DSH 助手的网络人格卡适配说明
- `docs/SNOWLUMA-INSTALL-FOR-AI.md`：给 AI 的 SnowLuma 安装、OneBot 接入、QQ/QQ 空间配置与验证指南
- `voice-runtime/`：自研语音运行时（`voxd/` 服务、`scripts/` worker 与辅助脚本、`templates/`、`config.example.toml`、`engines.json`、`voice-pack.json`）
- `scripts/voice/setup-voice.mjs`：把 `voice-runtime/` 同步到数据目录的部署脚本；`--check` 只检查依赖，`--install-voices <zip>` 安装可选音色包
- `docs/voice-deploy/AI-DEPLOY.md`、`docs/voice-deploy/assets.json`：给 AI 的本地语音部署攻略与第三方资产下载清单（版本 / 链接 / 校验值 / 放置路径）
- `docs/VOICE-LOCAL-DEPLOY-FOR-AI.md`：旧版语音手动部署参考（新部署请用 `docs/voice-deploy/AI-DEPLOY.md`）
- `THIRD_PARTY_NOTICES.md` / `LICENSE`：许可与第三方声明

## 许可

MIT，详见 `LICENSE`。第三方开源声明见 `THIRD_PARTY_NOTICES.md`。
