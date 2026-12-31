# 鲸小汐核心 · 本地语音部署指南（给 AI 与用户）

版本：核心 v0.1.0。**本指南只涉及可选的本地语音合成（TTS）部署；核心包不含语音合成能力。**

## 1. 原则

- 语音合成**完全可选、本地部署**：核心包（`whale-core-0.1.0.zip`）只包含插件代码、界面图片、本地嵌入模型和说明文档，**不包含**任何语音合成模型、语音预设、Python 语音运行环境或语音包。
- 核心包安装后，聊天、记忆/向量检索、人设、日记、意见箱、B站/QQ 等功能均可用；语音相关模型显示“未安装”，不启用也不影响其它功能。
- 需要本地语音时，**按本机性能选择性部署和启用**，不要默认全开；不建议在无独立 NVIDIA 显卡的机器上部署（CPU 合成很慢）。
- 本地语音只连本机回环服务（voxd 127.0.0.1:8765、GPT-SoVITS 9880、IndexTTS-2.5 8767），不把语音发到云端；不使用任何云 TTS 凭据。

## 2. 两个语音模型与自带语音预设（模型版本 / 大小 / 推荐来源）

| 组件 | 版本 / 内容 | 占用 | 推荐来源 |
| --- | --- | --- | --- |
| **GPT-SoVITS 语音模型**（gsv） | GPT-SoVITS v2final 底模 + `age12` 微调音色：`models/age12/age12-e8.ckpt`（约 155MB）+ `models/age12/age12_e8_s184.pth`（约 85MB）；`voicepack/age12` 为参考素材（约 3.9MB） | 约 229MB；预热约 40 秒；热态 1~2 秒/句 | 代码：<https://github.com/RVC-Boss/GPT-SoVITS>；底模权重：<https://huggingface.co/lj1995/GPT-SoVITS>（commit `8f8857563c040d542de108a2c18b0425abd6c9c5`）。`age12` 微调权重与预设参考音频随本项目扩展资源包提供 |
| **IndexTTS-2.5 语音模型**（indextts） | IndexTTS-2.5（官方 2026-08-10 发布）+ 辅助权重 w2v-bert-2.0 / MaskGCT / CAMPPlus / BigVGAN：`models/IndexTTS-2.5/` | 约 10.5GB；预热 30~46 秒；热态 3~6 秒/句；显存约 6GB | 官方仓库：<https://github.com/index-tts/index-tts>（权重下载见其 README 的 ModelScope / HuggingFace 表格） |
| **Piper 小模型（兜底）** | `zh_CN-huayan-medium.onnx` + `.onnx.json` | 约 63MB | <https://huggingface.co/rhasspy/piper-voices>（commit `5041a7a49ae5b3a0f30e6837769eb03fdbb231bd`） |
| **自带语音预设** | `voices/` 下 7 个内置音色目录：`whale-girl`、`whale-girl-i25`、`御姐一号`、`御姐一号-i25`、`huayan`、`loli12-gsv`、`age12-cloud`（`ref.wav` + `voice.json`） | 约 1.6MB | 随扩展资源包提供 |

> 不想下载整个扩展资源包时，可只把上表中的模型/预设按相同目录结构放进 `<数据目录>/state/voice/packs/voice-local/`（配合语音包脚手架与运行环境）。`age12` 微调权重与 `whale-girl-i25` / `御姐一号-i25` 定稿参考音目前只在扩展资源包中提供；也可用 GPT-SoVITS 官方底模自行微调 / 用 IndexTTS-2.5 官方权重重新生成参考音。

## 3. 部署方式（二选一）

### 方式 A（推荐，最省事）：安装扩展资源包

1. 从发布页下载 `whale-core-resources-0.1.0.zip`（完整的离线 `voice-local` 语音包：上述模型/预设 + voxd、GPT-SoVITS/IndexTTS-2.5 引擎代码、Python 运行时环境、ffmpeg 等，Windows x64 / NVIDIA GPU）。
2. 解压后在其根目录运行（`<数据目录>` 一般是你安装 whale-core 时用的数据目录，默认 `<DSH_HOME>/whale-core`；也可先 `--dry-run` 核对）：

   ```powershell
   node install-resource-pack.mjs --data-dir "<数据目录>"
   ```

3. 脚本会把语音包安装到 `<数据目录>/state/voice/packs/voice-local/`，自动处理旧机器路径并备份旧包；不改核心插件目录。
4. 重新加载 whale-core 插件或重启 DSH，到 设置 → 鲸小汐核心 → 语音 / 侧边栏「小汐语音管家」按需启用。

### 方式 B（不用资源包，自己按需部署）

供其他 AI 执行时的步骤概要（目标：`<数据目录>/state/voice/packs/voice-local/` 成为一个合法 `voice-local` 包）：

1. 从扩展资源包或上面的官方链接取得模型权重与语音预设，按 `models/`、`voices/`、`voicepack/` 的目录结构放好；`voice-pack.json`（`id=voice-local`、`engine=local`、列出已安装音色）、`engines.json`、`config.example.toml`（复制为 `config.toml`，按需改 `[engine].primary` / `[voice].default`，清空云凭据）放在包根目录。
2. 准备引擎运行环境：voxd 用 `.venv`（Python 3.10~3.13）；GPT-SoVITS 用 `.venv-gsv`（Python ≤3.12，含 torch 等）；IndexTTS-2.5 用 `.venv-i25`（Python 3.11，详见 `vendor/IndexTTS` 与 `scripts/indextts_worker.py`）；`tools/bin/ffmpeg.exe` 用于音频转码。可参考语音包内 `scripts/bootstrap-env.mjs`、`scripts/fetch-models.mjs` 与 `requirements*.txt`。
3. 让 whale-core 的设置中 `voice.packsDir` 指向 `state/voice/packs`、`voice.activePack=voice-local`；`voice.enabled` 默认关闭，确认模型可跑后再打开。

## 4. 本机性能与选择性启用（务必先看）

- **建议环境**：Windows 10/11 x64 + NVIDIA 显卡（显存 ≥6GB 更稳，8GB 显存需二选一模型）。
- **GPT-SoVITS**：显存约 3–4GB，预热约 40 秒，热态 1~2 秒/句，适合日常聊天、速度优先。
- **IndexTTS-2.5**：显存约 6GB，预热 30~46 秒，热态 3~6 秒/句，情绪更丰富；与 GPT-SoVITS **不能同时常驻**（8GB 显存机器尤其如此）。
- **显存不足 / 无独立 N 卡**：不建议启用本地语音；只设 `voice.enabled=false`（默认就是关）即可，其它功能不受影响。仅 CPU 也能勉强运行 GPT-SoVITS/IndexTTS，但合成会非常慢，不建议日常启用。
- **按需启用**：设置页「语音」总开关 `voice.enabled`、合成子开关 `voice.tts.enabled`、语音发送 `voice.send.enabled`（QQ 发语音时才需要）、本地包自启 `voice.local.autostart`（希望 DSH 启动时自动预热才开）。不确定时先保持关闭，需要时再在「小汐语音管家」中切换模型/音色并试听。
- 切换模型：小汐语音管家 →「语音模型」卡片；同一时间只运行一个引擎，切换失败会自动回滚。

## 5. 验证

- 未安装/未启用语音：`GET /dsh-whale-core/api/overview` 的 `voice.enabled=false`，`voice.packs` 为空或未安装；其他模块正常。
- 安装资源包并启用后：`GET /dsh-whale-core/api/voice/status` 中 `activePack=voice-local`、`models` 显示已安装/运行状态；侧边栏「小汐语音管家」可试听。
- 若语音包报 `invalid_voices` 等清单错误：检查 `voices` 列表中的音色 id 是否只含字母、数字、汉字与 `._-`，且 `voices/<id>/voice.json` 实际存在。
- 若引擎起不来：确认 NVIDIA 驱动与显存、没有同时启动另一个语音模型、`.venv-gsv` / `.venv-i25` 路径未被移动；关掉「自动启动」后重启 DSH 可完全停用本地语音。
