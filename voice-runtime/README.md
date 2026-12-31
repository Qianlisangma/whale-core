# voice-runtime — 鲸小汐语音运行时（自研代码）

这个目录是核心发行版里**唯一的语音功能代码**，只包含我们自己写的 Python 服务、worker、脚本和配置模板。

- 这里的 `voxd/`、`scripts/` 会在部署时被复制到 `<dataDir>/state/voice/packs/voice-local/`（由 `scripts/voice/setup-voice.mjs` 完成）。
- 第三方的东西（Python 运行时、venv、torch、ffmpeg、GPT-SoVITS / IndexTTS 官方源码、所有模型权重）**不在本目录**，由部署者的 AI 按 `docs/voice-deploy/AI-DEPLOY.md` + `docs/voice-deploy/assets.json` 下载到运行时目录。
- 两个自研音色（鲸小汐、御姐一号）是**可选音色包**，不随核心发行版分发；安装后放进运行时目录的 `voices/`。

## 目录

- `voxd/`：本地语音服务（HTTP 网关 + 缓存 + 调度 + 引擎路由）
- `scripts/indextts_worker.py`：IndexTTS-2.5 worker（含日语 auto→JA 修复）
- `scripts/indextts_emotions.json`：情绪强度配方
- `config.example.toml`：配置模板（部署脚本生成 `config.toml` 时使用）
- `engines.json`：可切换的本地引擎清单
- 其余 `scripts/*.py|mjs` 是试听、诊断、训练辅助脚本
