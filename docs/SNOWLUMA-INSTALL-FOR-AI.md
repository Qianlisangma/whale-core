# whale-core × SnowLuma 安装接入指南（给 AI）

适用：whale-core `0.4.1`。本机核对版本：SnowLuma `2.4.2`（win32-x64）、Node `24.22.3`、DSH `0.4.0-rc.2`、OneBot v11（默认 HTTP `3000` / 正向 WS `3001` / WebUI `5099`）。

## 0. 先明确发行版包含什么

**已包含在核心包里：**

- npm 依赖 `@snowluma/sdk`（安装核心包时由 `npm ci --omit=dev` 安装；QQ 真实连接适配器使用它）；
- `src/integrations/qq/`（QQ 私聊/群聊）与 `src/integrations/qzone/`（QQ 空间）适配代码；
- `src/integrations/snowluma/`（SnowLuma 本机自启动器，可在 DSH 启动时拉起 SnowLuma）；
- MCP server `whale`（`host/mcp-server.mjs`，模型可调用 `qq_*`、`qzone_*`、`memory_*`、`bili_*` 等工具）；
- `whale-core-qq`、`whale-core-qzone` 会话预设，以及 `presets/mcp.patch.yml` 等 bundle patch。

**不在核心包里，需要另外准备：**

- **SnowLuma 本体**（QQ 协议端/hook 运行时、OneBot v11 网关、WebUI）；
- **QQ 客户端**和机器人 QQ 账号的登录（SnowLuma 接入正在运行的 QQ 进程，不代替 QQ 登录）；
- OneBot 的 HTTP/WS 地址与 `accessToken`、机器人 QQ、主人 QQ、白名单等本机配置。

不要重复安装另一个 MCP server：核心包的 `presets/mcp.patch.yml` 已经自动把 `host/mcp-server.mjs` 挂成 `mcp` server `whale`。

## 1. 前置条件

- Windows 10/11 x64（本指南按此核对；SnowLuma 另有 Linux 包，但本核心的默认自启动探测路径按 Windows 用户目录编写）。
- 已安装 DSH，并已安装 whale-core 核心包（在核心目录执行过 `npm ci --omit=dev` 或 `npm install --omit=dev`）。
- 本机能运行 QQ 并登录机器人账号。
- 端口 `3000`（HTTP）、`3001`（WS）、`5099`（SnowLuma WebUI）未被占用，且只绑定 `127.0.0.1`。
- 需要能访问 SnowLuma 官方发布页取得发行包：[SnowLuma Releases](https://github.com/SnowLuma/SnowLuma/releases/latest)。

## 2. 安装并启动 SnowLuma（部分步骤必须由人完成）

1. 从官方 Releases 下载 **完整版** Windows x64 包：`SnowLuma-v<版本>-win-x64.zip`。完整版自带 `node.exe`；不要随便用 Lite 版（Lite 要求本机 Node `^24.22.1 || >=26.12.1`，与 DSH 自带 Node 无关）。
2. 解压到一个稳定目录，下称 `<SNOWLUMA_DIR>`，例如 `C:\Users\<用户名>\SnowLuma2`。目录里应能看到 `index.mjs`、`launcher.bat`、`node.exe`（完整版）、`native/`、`config/`。
   - 不要放进 whale-core 插件目录（`node_modules/whale-core`）或外挂资源包里。
3. **由人操作**：运行 `<SNOWLUMA_DIR>\launcher.bat`，在控制台/日志中查看 SnowLuma WebUI 地址（默认 `http://127.0.0.1:5099`）和首次登录密码；打开 WebUI，同意 EULA/隐私条款、修改密码、按引导接入 QQ 进程，并让机器人 QQ 登录在线。
4. **由人确认**：QQ 已登录、SnowLuma 显示账号在线，并保持 QQ 进程运行。SnowLuma 是接入已运行 QQ 的运行时，不是自带 QQ 登录的机器人框架。
5. 在 SnowLuma WebUI 的 OneBot v11 配置中，为机器人账号开启两项服务并保存/重启：
   - **HTTP 服务端**：host `127.0.0.1`，port `3000`，path `/`，`messageFormat: array`；记下访问令牌 `<HTTP_TOKEN>`。
   - **正向 WebSocket 服务端**：host `127.0.0.1`，port `3001`，path `/`，`messageFormat: array`；记下访问令牌 `<WS_TOKEN>`。
   - 两个令牌可以不同；SnowLuma 2.x 的 OneBot 配置通常会强制生成 `accessToken`。不要把服务绑定到 `0.0.0.0` 或公网。
   - 保存后 SnowLuma 会生成/更新 `<SNOWLUMA_DIR>\config\onebot_<BOT_QQ>.json`（QQ 空间集成需要这个路径）。

### 2.1 确认 SnowLuma 网关可用

在 PowerShell 中执行（令牌只放在当前命令环境，不要写进文档或聊天记录）：

```powershell
Test-NetConnection 127.0.0.1 -Port 3000
Test-NetConnection 127.0.0.1 -Port 3001
Test-NetConnection 127.0.0.1 -Port 5099

Invoke-RestMethod -Uri 'http://127.0.0.1:3000/get_login_info' `
  -Headers @{ Authorization = 'Bearer <HTTP_TOKEN>' } |
  ConvertTo-Json -Depth 4
```

期望：`retcode` 为 `0`，`data.user_id` 等于机器人 QQ（`<BOT_QQ>`）。如果失败，先修 SnowLuma 和 QQ 登录，不要继续配 whale-core。

## 3. 配置 whale-core

推荐用 DSH 设置页：**设置 → 鲸小汐核心**。左侧分组如下：

- **SnowLuma 自启**：`snowluma.autostart`、`snowluma.dir`
- **QQ 设置**：`qq.enabled`、`qq.botUin`、`qq.ownerUin`、`qq.snowluma.*`、`qq.allow.*`
- **QQ 空间设置**：`qzone.enabled`、`qzone.botUin`、`qzone.ownerUin`、`qzone.snowluma.*`（默认关闭；不用空间就不要开）

### 3.1 先确定配置文件位置

- 数据目录 `<DATA_DIR>` 的规则与核心一致：`WHALE_CORE_HOME` → 配置里的 `dataDir` → `<DSH_HOME>/whale-core`（默认 `%USERPROFILE%\.dsh\whale-core`）。
- 配置文件：`WHALE_CORE_CONFIG` 指定的文件，或 `<DATA_DIR>/config.json`。如果文件不存在，先启动/重载一次 whale-core（或打开设置页保存一次）让它生成。
- 改 `config.json` 前必须备份；**只合并下面需要的字段，不要删掉其它已有字段**（记忆、人格、语音、B站等）。如果 AI 不擅长安全合并 JSON，优先让用户在设置页填写并保存。

### 3.2 推荐的配置字段（可合并进 config.json 的片段）

```json
{
  "snowluma": {
    "autostart": true,
    "dir": "<SNOWLUMA_DIR>"
  },
  "qq": {
    "enabled": true,
    "botUin": "<BOT_QQ>",
    "ownerUin": "<OWNER_QQ>",
    "snowluma": {
      "wsUrl": "ws://127.0.0.1:3001",
      "httpUrl": "http://127.0.0.1:3000",
      "wsAccessToken": "<WS_TOKEN>",
      "httpAccessToken": "<HTTP_TOKEN>"
    },
    "allow": {
      "private": ["<OWNER_QQ>"],
      "groups": []
    },
    "allowAllWhenEmpty": false
  }
}
```

字段说明：

- `snowluma.autostart=true`：加载 whale-core 时，如果 SnowLuma 没在运行，就用 `<SNOWLUMA_DIR>` 里的 `node.exe index.mjs` 在后台拉起，并启用 SnowLuma 的 `SNOWLUMA_HOOK_AUTOLOAD=1` 自动挂 QQ。**它仍需要 QQ 进程已登录**；已经运行则跳过，不会重复启动。
- `snowluma.dir` 留空时自动找 `~/SnowLuma2`，再找 `~/SnowLuma`（发行版路径）；也可以用环境变量 `SNOWLUMA_DIR`。目录必须含 `index.mjs`，建议使用完整版（含 `node.exe`）。
- `qq.enabled` 默认 `false`，必须显式设为 `true` 才会连接 SnowLuma。
- `qq.snowluma.httpAccessToken` / `wsAccessToken` 为空时会回退到 `qq.snowluma.accessToken`（旧字段）。如果 SnowLuma 的两个服务令牌不同，分别填 `httpAccessToken`、`wsAccessToken`。
- `qq.allow.private` 是私聊白名单，`qq.allow.groups` 是群白名单；默认 `allowAllWhenEmpty=false`，白名单为空不会处理任何消息。只加入真正需要放行的主人号/群号，**不要把 `allowAllWhenEmpty` 改成 `true`**，除非操作者明确要求全放行。
- `qq.tools.sendVoice` 默认 `false`；要发语音还需要先安装外挂资源包并打开 `voice.enabled` / `voice.send.enabled`（见资源包 `README-FOR-AI.md`）。
- QQ 空间可选配置（不需要就不要开）：

```json
{
  "qzone": {
    "enabled": true,
    "botUin": "<BOT_QQ>",
    "ownerUin": "<OWNER_QQ>",
    "snowluma": {
      "onebotConfigPath": "<SNOWLUMA_DIR>/config/onebot_<BOT_QQ>.json"
    }
  }
}
```

`qzone.snowluma.onebotConfigPath` 指向 SnowLuma 的 `onebot_<BOT_QQ>.json`（运行时从里面的 `httpServers[0]` 取 HTTP 地址和 token）；也可以改用 `qzone.snowluma.url` + `qzone.snowluma.token` 显式填写。发行版的 `qzone.enabled` 默认是 `false`，必须显式打开。

### 3.3 应用配置

保存 `config.json`（或设置页保存）后，在 DSH 里重载 whale-core 插件行，或重启 DSH。只改 `config.json` 不重载不会生效。

## 4. 验证

1. 读 `<DATA_DIR>/runtime.json` 找到核心宿主端口（键名 `port`，API 前缀通常 `/dsh-whale-core/api`）。
2. 查询运行状态（只接受本机回环访问）：

```powershell
$base = 'http://127.0.0.1:<DSH_PORT>/dsh-whale-core/api'
Invoke-RestMethod "$base/health" | ConvertTo-Json -Depth 4
Invoke-RestMethod "$base/status" | ConvertTo-Json -Depth 6
```

重点看 `status` 里的：

- `running: true`（宿主在跑）；
- `qq.connected: true` 且 `qq.lastStartError` 为 `null`（QQ 网关已连上）；
- `snowluma` 对象存在（本机自启动状态）；QQ 空间是否启用看 `qzone` 字段。

3. 在 DSH 会话里确认 `mcp` server `whale` 的工具列表包含 `qq_*`、`qzone_*` 工具（工具总数随核心版本变化，以实际 `tools/list` 为准）。没有这些工具时，先检查 `whale-core` 与 `presets/mcp.patch.yml` 是否已随 bundle 加载。
4. 用主人私聊或只读工具做最小验证（例如让主人发一条私聊，或调用 `qq_get_recent_messages` / `qq_list_stickers`）。**不要向未确认的群/陌生人批量发消息。**

## 5. 常见问题

| 现象 | 优先检查 |
| --- | --- |
| `/status` 里 `qq.connected: false` | SnowLuma 是否运行；3000/3001 是否监听；HTTP/WS token 是否填反或填错；QQ 是否登录在线；`qq.lastStartError` 和 `<DATA_DIR>/logs/` 日志 |
| `GET /get_login_info` 失败 | HTTP 服务是否开启、端口/path 是否为 3000 `/`、`Authorization: Bearer <HTTP_TOKEN>` 是否正确；SnowLuma WebUI 是否显示账号在线 |
| QQ 已连接但不回复 | 白名单 `qq.allow.private`/`groups` 是否包含目标；`allowAllWhenEmpty` 是否被关着；群聊是否 @ 机器人/命中唤醒条件；`qq.enabled` 是否真的为 `true` 并已重载 |
| SnowLuma 自启动失败（`missing_install` 等） | `snowluma.dir` 是否指向含 `index.mjs`（最好含 `node.exe`）的目录；5099 是否被占用；可先手动运行 `launcher.bat`。可查 `GET /dsh-whale-core/api/snowluma/status`（只回非敏感状态） |
| QQ 空间不工作 | `qzone.enabled` 是否仍为默认 `false`；`onebotConfigPath` 是否指向正确的 `onebot_<BOT_QQ>.json`；`botUin`/`ownerUin` 是否填写；查看 `<DATA_DIR>/state/qzone/qzone.log` |
| MCP 的 `qq_*`/`qzone_*` 工具不存在 | 核心包是否装好、依赖是否执行过 `npm ci --omit=dev`、DSH 是否加载了 `whale-core` 的 bundle patch 与 MCP client；重载插件或重启 DSH |
| 找不到 `@snowluma/sdk` | 在核心插件目录执行 `npm ci --omit=dev`；SDK 是 npm 依赖，不是 SnowLuma 本体 |

## 6. AI 最小检查清单

- [ ] 核心插件目录已执行 `npm ci --omit=dev`，`@snowluma/sdk` 可解析。
- [ ] `<SNOWLUMA_DIR>` 含 `index.mjs`、`launcher.bat`（建议含完整版 `node.exe`），路径不在插件目录里。
- [ ] **人已完成** SnowLuma 条款确认、WebUI 初始密码修改、QQ 机器人账号登录。
- [ ] SnowLuma 的 HTTP `127.0.0.1:3000`、正向 WS `127.0.0.1:3001` 已开启，token 已记录，`/get_login_info` 返回 `retcode: 0`。
- [ ] `config.json` 已合并 `qq.enabled=true`、`botUin`、`ownerUin`、HTTP/WS 地址与令牌、私聊/群白名单；未启用 `allowAllWhenEmpty`。
- [ ] 如需要 QQ 空间：`qzone.enabled=true` 且 `onebotConfigPath` 指向有效的 `onebot_<BOT_QQ>.json`。
- [ ] 已重载/重启；`/dsh-whale-core/api/status` 中 `qq.connected: true`，且 MCP `whale` 的 QQ 工具可见。
- [ ] 令牌只存在本机 `config.json` 和 SnowLuma 配置中，未写入文档、日志、Git 或聊天记录；三个端口只绑定本机回环。

## 7. 安全边界

- SnowLuma 是独立第三方项目，需遵守其 EULA/许可；使用前由人阅读并同意，AI 不代替用户点击同意条款，也不绕过 QQ 登录/扫码。
- 只绑定 `127.0.0.1`，不要做公网端口转发；不要在共享机器上把 `qq.allowAllWhenEmpty` 设为 `true`。
- 不要同时运行多个 SnowLuma 实例；`snowluma.autostart` 发现已有实例会跳过，但手工重复启动仍可能端口冲突。
- 本指南不包含任何真实 QQ 号、令牌或密码；示例中的 `<...>` 必须替换为操作者提供的值。
