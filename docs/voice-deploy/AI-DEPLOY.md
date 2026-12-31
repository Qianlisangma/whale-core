# 鲸小汐（whale-core）本地语音运行时 · AI 部署攻略

> 读者：下载了 whale-core 核心发行版、要为本机补齐第三方依赖与模型的 **AI 代理**（或照着敲命令的人）。
> 机器可读清单：[`assets.json`](./assets.json)（与本文同步，2026-12-31 核对）。
> 核心发行版只含自研代码与文档；**Python 解释器、venv、torch、ffmpeg、GPT-SoVITS / IndexTTS 官方源码、所有模型权重、piper 声音都不在核心发行版里**，全部由本文第 2–6 步装进运行时目录。

---

## 0. 先记住 8 件事

1. **运行时目录 `RUNTIME_ROOT`** = `<dataDir>/state/voice/packs/voice-local`（Windows 上 `<dataDir>` 是 whale-core 的数据目录）。本文所有命令用 `$RT` 代表它；所有第三方文件只装到 `$RT` 下，**绝不放进核心发行版目录**。
2. **核心自研代码**在核心的 `voice-runtime/`（`voxd/`、`scripts/`、`engines.json`、`config.example.toml`、`voice-pack.json`、`templates/`、`patches/`）。运行 `node scripts/voice/setup-voice.mjs --data-dir <dataDir>` 会把它们铺到 `$RT`，生成 `config.toml` 与 `logs/gsv/tts_infer.yaml`（GPT-SoVITS **官方基础预训练权重版**，不用任何私有微调权重），并检查状态。**该脚本绝不联网、不执行第三方代码、不代下任何依赖。**
3. **三个 Python 环境，版本不能混**：
   - `.venv`：Python **3.13.7**，voxd（HTTP 网关，8765）
   - `.venv-gsv`：Python **3.12.15**，GPT-SoVITS（9880）
   - `.venv-i25`：Python **3.11.13**，IndexTTS-2.5 worker（8767）；IndexTTS 的 `pyproject.toml` 要求 `>=3.10,<3.12`
4. **GPU**：IndexTTS-2.5 约需 **6 GB** 显存，GPT-SoVITS **3–4 GB**（来源：`voice-runtime/engines.json`）。**没有 NVIDIA GPU 时只能尝试 Piper 兜底（仅中文/英文、CPU）；IndexTTS 与 GPT-SoVITS 不可用。**
5. **磁盘**：官方下限 **≥ 35 GB**；本地完整参考包实测约 37.6 GB（含 8.6 GB uv 缓存与历史包），干净部署后约 26–28 GB，**建议预留 45 GB**。
6. **Node ≥ 22.13.0**（whale-core `package.json` 的 `engines`），另需 Git 与 `curl.exe`（Windows 10 1803+ 自带；PowerShell 里请写 `curl.exe`，不要写 `curl`，后者在 5.1 是 `Invoke-WebRequest` 的别名）。
7. **两个自研音色**（鲸小汐 `whale-girl` / `whale-girl-i25`、御姐一号 / 御姐一号-i25）不在此清单，另发**可选音色包 `whale-voices`**（见第 11 节）。IndexTTS 零样本克隆需要参考音频，做第 12 节端到端验收前需要装它或自备 `ref.wav`。
8. **不在公开部署范围**（不要下载、不要索取）：`models/age12` 微调权重、`loli12-gsv`、`age12-cloud` 等私有/微调音色；`models/Qwen3-TTS-12Hz-0.6B-*` 与 CosyVoice2 是 `config.example.toml` 的遗留字段/旧引擎，本地部署不需要。

### 来源与许可（先读）

- 只从**官方渠道**下载：GitHub `index-tts/index-tts`、`RVC-Boss/GPT-SoVITS`、`astral-sh/uv`；HuggingFace `IndexTeam/IndexTTS-2.5`、`lj1995/GPT-SoVITS`、`XXXXRT/GPT-SoVITS-Pretrained`、`rhasspy/piper-voices`；PyPI；`download.pytorch.org`；`gyan.dev` / `BtbN/FFmpeg-Builds`。
- **IndexTTS-2.5 权重**：`bilibili-model-license`（bilibili Model Use License Agreement，见仓库 `LICENSE` / 模型卡 `license_name: bilibili-model-license`）。下载即视为接受其条款。
- **IndexTTS 源码**：`LicenseRef-Bilibili-IndexTTS`（`vendor/IndexTTS/LICENSE` 同文本）。
- **GPT-SoVITS 源码**：MIT；**预训练权重**（`lj1995/GPT-SoVITS`）仓库未声明 license 文件，使用前以官方仓库说明为准（**需发布前确认**）。
- **piper-tts**：**GPL-3.0-or-later**（PyPI 元数据实测），只从 PyPI/镜像安装进 `.venv`，不得随核心发行版分发；**piper 声音模型**（`rhasspy/piper-voices` v1.0.0 huayan）许可以其 `MODEL_CARD`/仓库声明为准（**发布前确认**）。
- **FFmpeg** essentials / BtbN gpl 构建：GPL；**uv**：Apache-2.0 OR MIT；**Python**：PSF。
- 不要接受来源不明的 URL、网盘转载、二手整合包、第三方改包；经 GitHub 加速代理下载的文件必须核对本文/`assets.json` 里的 sha256 或 commit。

---

## 0. 准备：变量、体检、选 CUDA 轮子

### 0.1 设定变量（每个新开的 PowerShell 窗口都要先执行）

```powershell
# 按实际路径改：$Core 是解压后的核心发行版根目录（或仓库根），必须含 scripts\voice\setup-voice.mjs
$Core    = "C:\whale-core-release"       # 改成你的核心发行版所在目录
$DataDir = "C:\whale-core-data"          # 改成你的 whale-core 数据目录
$RT      = Join-Path $DataDir "state\voice\packs\voice-local"
$Uv      = Join-Path $RT "tools\bin\uv.exe"
$Uvx     = Join-Path $RT "tools\bin\uvx.exe"
$env:UV_PYTHON_INSTALL_DIR = Join-Path $RT "runtime\uv-python"
$env:UV_CACHE_DIR          = Join-Path $RT "cache\uv-cache"
$env:UV_HTTP_TIMEOUT       = "600"
```

> 不知道 `<dataDir>`？看 whale-core 设置页/数据目录配置；也可以跳过 `$DataDir`，后续所有 `setup-voice.mjs` 改用 `--runtime-dir $RT` 直接指定。

### 0.2 体检（步骤 0）

```powershell
node -v
git --version
curl.exe --version | Select-Object -First 1
nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv
nvidia-smi | Select-String "CUDA Version"
Get-PSDrive D | Select-Object Used,Free   # 换成 $DataDir 所在盘
```

| 检查 | 要求 | 不满足时 |
|---|---|---|
| Windows | 10/11 x64 | 不支持 ARM/32 位 |
| Node | ≥ 22.13.0 | 升级 Node（核心 `package.json` engines） |
| Git / curl | 可用 | 安装 Git for Windows；`curl.exe` 系统自带 |
| GPU | NVIDIA，显存：IndexTTS 约 6 GB、GSV 3–4 GB | **无 NVIDIA：只可尝试 Piper 兜底**，跳过 GSV/IndexTTS 相关步骤 |
| 磁盘 | 空闲 ≥ 35 GB（建议 45 GB） | 清理或换盘 |
| 端口 | 8765 / 8767 / 9880 未被占用 | `Get-NetTCPConnection -LocalPort 8765,8767,9880 -State Listen` 查占用 |

**选 PyTorch 轮子索引**（`nvidia-smi` 输出右上角的 `CUDA Version` 是驱动支持的最高版本）：

| 引擎 | Python / venv | torch 版本 | 轮子索引 | 说明 |
|---|---|---|---|---|
| voxd | 3.13.7 / `.venv` | 不需要 torch | — | 本地部署只跑 piper + HTTP worker，qwen3 引擎惰性导入 torch |
| GPT-SoVITS | 3.12.15 / `.venv-gsv` | **2.9.1** | 默认 **cu130**（本地实测）；CUDA 12.x 驱动用 **cu128** | `https://download.pytorch.org/whl/cu130` 或 `.../cu128`；两者 `torch-2.9.1+cu130/cu128-cp312-win_amd64.whl` 均已核实存在 |
| IndexTTS-2.5 | 3.11.13 / `.venv-i25` | **2.8.0**（`torch==2.8.*`） | 固定 **cu128**（上游 `pyproject.toml` `[tool.uv.sources]`） | `torch-2.8.0+cu128-cp311-win_amd64.whl`、`torchaudio-2.8.0+cu128-cp311-win_amd64.whl` 均已核实存在 |

> 驱动太旧（`CUDA Version` < 12.8）时先升级 NVIDIA 驱动，否则 IndexTTS 无法用 GPU；GSV 可在 cu128 索引下装 2.9.1。没有 NVIDIA 卡时可以把 GSV 装成 CPU（`--index-url https://download.pytorch.org/whl/cpu`）但极慢，不属于支持路径。

### 0.3 总览

| 步 | 做什么 | 验收 |
|---|---|---|
| 1 | `setup-voice.mjs --data-dir` 铺自研代码、生成配置与目录 | `$RT\voxd\api.py`、`config.toml`、`logs\gsv\tts_infer.yaml` 存在 |
| 2 | 下载 uv 到 `tools\bin`，用 uv 装三个 Python 到 `runtime\uv-python` | `uv --version`=0.14.0；`uv python list --only-installed` 见 3.11.13/3.12.15/3.13.7 |
| 3 | 建 3 个 venv：`.venv` 装 requirements.txt；`.venv-gsv` 装 torch+requirements-gsv.txt+jieba_fast 替身；`.venv-i25` 装 torch 2.8 cu128 | 三个 venv 的 import 自检通过（`torch.cuda.is_available()==True`） |
| 4 | 克隆官方 GPT-SoVITS（pin `6d51ffce…`）→ **重跑 setup-voice 自动打补丁**；克隆 IndexTTS（pin `d9e41aac…`）并 editable 安装 | `api_v2.py` 含 `[voxd patch]`；`indextts.__file__` 指向 `vendor\IndexTTS` |
| 5 | 下载 IndexTTS-2.5 主权重 + 辅助模型（可预置）、GPT-SoVITS 基础权重 + fast_langdetect + G2PW | 关键文件 sha256/大小对上 |
| 6 | 下载 piper huayan v1.0.0 两个文件；下载 ffmpeg 并校验 | onnx sha256 `9929917b…`；`ffmpeg.exe -version` 正常 |
| 7 | `setup-voice.mjs --check` + 补充校验 | 全 `[ OK ]`、退出码 0、补充项齐全 |
| 8 | 启动 worker + voxd，跑中文/日语/英文合成与 `lang=JA` 回归 | 三条非空 WAV；worker 日志 `lang=JA` |

---

## 1. 运行 setup-voice 铺自研代码（步骤 1）

```powershell
Push-Location $Core
node scripts\voice\setup-voice.mjs --data-dir $DataDir
Pop-Location
```

它做的事（源码 `scripts/voice/setup-voice.mjs`）：

- 把核心 `voice-runtime/` 的 `voxd`、`scripts`、`engines.json`、`config.example.toml`、`voice-pack.json`、`README.md`、`templates` 复制进 `$RT`（保留 `config.toml` 已有内容，除非加 `--force-config`）。
- 创建目录：`voices/ models/ vendor/ runtime/ tools/bin/ logs/gsv/ cache/`。
- 生成 `config.toml`（若不存在）；写入 `logs/gsv/tts_infer.yaml`：`custom`/`v2` 指向 `GPT_SoVITS/pretrained_models/gsv-v2final-pretrained/…` 官方基础权重；检测到没有 NVIDIA GPU 时把 `custom.device` 改成 `cpu`。
- 写 `.whale-runtime.json`（铺过的自研代码指纹）。
- 如果 `vendor/GPT-SoVITS/code/api_v2.py` 已存在，会注入核心补丁（见第 4 步）。

**验收**

```powershell
Test-Path "$RT\voxd\api.py"
Test-Path "$RT\scripts\indextts_worker.py"
Test-Path "$RT\config.toml"
Test-Path "$RT\logs\gsv\tts_infer.yaml"
```

常见输出：`已铺自研语音代码：voxd、scripts、…`；`config.toml：已生成/已保留现有配置`；`GPT-SoVITS api_v2.py 补丁：等待下载 GPT-SoVITS 源码后重跑本脚本`（现在正常，第 4 步克隆后重跑）。

---

## 2. 安装 uv 与三个 Python（步骤 2）

### 2.1 uv 0.14.0（官方发布，sha256 已核对）

```powershell
New-Item -ItemType Directory -Force "$RT\cache","$RT\tools\bin" | Out-Null
curl.exe -L --retry 5 --retry-delay 3 -o "$RT\cache\uv.zip" "https://releases.astral.sh/github/uv/releases/download/0.14.0/uv-x86_64-pc-windows-msvc.zip"
(Get-FileHash "$RT\cache\uv.zip" -Algorithm SHA256).Hash.ToLower()
# 期望：4599e5fcab7f4eb1c1524c2ead0a95f825971b5d32015cdc22477193b4b7e27f
Expand-Archive "$RT\cache\uv.zip" "$RT\cache\uv" -Force
Get-ChildItem "$RT\cache\uv" -Recurse -Filter uv.exe  | Select-Object -First 1 | ForEach-Object { Copy-Item $_.FullName "$RT\tools\bin\uv.exe"  -Force }
Get-ChildItem "$RT\cache\uv" -Recurse -Filter uvx.exe | Select-Object -First 1 | ForEach-Object { Copy-Item $_.FullName "$RT\tools\bin\uvx.exe" -Force }
& "$RT\tools\bin\uv.exe" --version     # 期望 uv 0.14.0
```

- 备用源：`https://github.com/astral-sh/uv/releases/download/0.14.0/uv-x86_64-pc-windows-msvc.zip`（同 sha256）；官方安装脚本 `irm https://astral.sh/uv/install.ps1 | iex` 当前也固定 0.14.0，但会装到 `%USERPROFILE%\.local\bin`，不推荐（不满足“全部在 $RT 内”）。
- 断点续传：zip 很大时给 `curl.exe` 加 `-C -`；若服务器不支持续传会报错，去掉 `-C -` 重下即可。

### 2.2 三个 Python（uv 托管，装到 `$RT\runtime\uv-python`）

```powershell
$env:UV_PYTHON_INSTALL_DIR = "$RT\runtime\uv-python"
$env:UV_CACHE_DIR          = "$RT\cache\uv-cache"
& "$RT\tools\bin\uv.exe" python install 3.13.7 3.12.15 3.11.13
& "$RT\tools\bin\uv.exe" python list --only-installed
```

期望看到 `cpython-3.13.7-windows-x86_64-none`、`cpython-3.12.15-windows-x86_64-none`、`cpython-3.11.13-windows-x86_64-none`。

- uv 会从 `astral-sh/python-build-standalone` 解析并校验下载（本清单未固定其 release tag/直链，需发布前确认；信任 uv 自带校验即可）。
- **镜像回退**：GitHub 下载慢时设 `$env:UV_PYTHON_INSTALL_MIRROR = "https://gh-proxy.com/https://github.com/astral-sh/python-build-standalone/releases/download"`（第三方代理，只作为回退）。
- 验收：`& "$RT\runtime\uv-python\cpython-3.11.13-windows-x86_64-none\python.exe" -VV` 应显示 3.11.13；其他两个同理。

---

## 3. 建三个 venv 并安装依赖（步骤 3）

> 每个新开的窗口先执行第 0.1 节变量。以下均用 `uv pip install --python <venv 的 python.exe>`，不需要在 venv 里装 pip。
> **镜像**：PyPI 慢时给对应命令加 `--index-url https://pypi.tuna.tsinghua.edu.cn/simple`（或 `--index-url https://mirrors.aliyun.com/pypi/simple`）。**给 torch 装轮子的那一步不要加国内 PyPI 镜像**，必须用 `download.pytorch.org` 的 CUDA 索引。
> **断点续传**：uv 的下载缓存默认开启（`$env:UV_CACHE_DIR`）；命令失败后修好网络**重跑同一条命令**即可续用已下载的 wheel，不要先删 venv。

### 3.1 voxd（`.venv`，Python 3.13.7）

```powershell
& "$RT\tools\bin\uv.exe" venv --python 3.13.7 "$RT\.venv"
& "$RT\tools\bin\uv.exe" pip install --python "$RT\.venv\Scripts\python.exe" -r "$RT\scripts\requirements.txt"
```

核心 `requirements.txt`（实测 pin）：`fastapi==0.162.0`、`uvicorn[standard]==0.54.0`、`pydantic==2.14.1`、`numpy==2.5.4`、`soundfile==0.14.0`、`piper-tts==1.8.0`。

**验收**

```powershell
& "$RT\.venv\Scripts\python.exe" -c "import fastapi, uvicorn, pydantic, numpy, soundfile, piper, onnxruntime; print('voxd deps OK', numpy.__version__, onnxruntime.__version__)"
```

- 说明：参考包 `.venv` 里还有历史额外包（torchaudio、torchcodec、qwen_tts、vocos 等），本地部署**不需要**；`voxd/engine/qwen3.py` 的 `import torch/qwen_tts` 是函数内惰性导入，只有选 qwen3 引擎才会触发。
- `piper-tts` 是 **GPL-3.0-or-later**，只装进 `.venv`，不要复制进核心发行版，不要再分发 wheel。
- 常见错误：`piper-tts` 安装后 `import piper` 报 onnxruntime DLL 缺失 → 确认安装的是 `onnxruntime`（会被 piper-tts 带入），不要混装 `onnxruntime-gpu`。

### 3.2 GPT-SoVITS（`.venv-gsv`，Python 3.12.15）

```powershell
& "$RT\tools\bin\uv.exe" venv --python 3.12.15 "$RT\.venv-gsv"

# ① 先装 PyTorch（本地实测 cu130；驱动只支持 CUDA 12.x 就把 cu130 换成 cu128）
& "$RT\tools\bin\uv.exe" pip install --python "$RT\.venv-gsv\Scripts\python.exe" `
  --index-url https://download.pytorch.org/whl/cu130 "torch==2.9.1" "torchaudio==2.9.1"

# ② 再装核心 requirements-gsv.txt（已按实测环境 pin 45 个包；不含 torch/torchaudio，已含 transformers==4.57.6 等新 pin）
& "$RT\tools\bin\uv.exe" pip install --python "$RT\.venv-gsv\Scripts\python.exe" -r "$RT\scripts\requirements-gsv.txt"
```

> 若 PyPI 慢，第 ② 步加 `--index-url https://pypi.tuna.tsinghua.edu.cn/simple`。第 ① 步不要加。

**③ jieba_fast 替身（必须，Windows 没有 jieba_fast 轮子）**

上游 `GPT_SoVITS/text/chinese.py`、`chinese2.py` 无条件 `import jieba_fast`，而核心 requirements-gsv 用的是 `jieba`。参考包就是用一个转发到 `jieba` 的替身包解决的：

```powershell
$sp = & "$RT\.venv-gsv\Scripts\python.exe" -c "import site;print(site.getsitepackages()[0])"
New-Item -ItemType Directory -Force "$sp\jieba_fast" | Out-Null
@'
"""jieba_fast shim: Windows/py3.12 无官方轮子，用 jieba 顶替同一套 API。"""
import jieba as _j
globals().update({k: getattr(_j, k) for k in dir(_j) if not k.startswith("_")})
__version__ = getattr(_j, "__version__", "0.42.1-shim")
'@ | Set-Content "$sp\jieba_fast\__init__.py" -Encoding UTF8
"from jieba.posseg import *" | Set-Content "$sp\jieba_fast\posseg.py" -Encoding UTF8
```

**验收**

```powershell
& "$RT\.venv-gsv\Scripts\python.exe" -c "import torch, torchaudio, transformers, fast_langdetect, split_lang, jieba_fast, pyopenjtalk, peft, accelerate; print(torch.__version__, torchaudio.__version__, transformers.__version__, torch.cuda.is_available())"
```

期望：`2.9.1+cu130 2.9.1+cu130 4.57.6 True`（用 cu128 时是 `2.9.1+cu128`）。

| 常见错误 | 原因与处理 |
|---|---|
| `torch.cuda.is_available()` 为 `False` 且版本是 `2.9.1`（无 `+cu` 后缀） | 装了 PyPI 的 CPU 轮子。卸载重装：`uv pip install --python … --index-url https://download.pytorch.org/whl/cu130 --reinstall "torch==2.9.1" "torchaudio==2.9.1"` |
| `ModuleNotFoundError: jieba_fast` | 没建替身，回到 ③；验证 `Test-Path "$RT\.venv-gsv\Lib\site-packages\jieba_fast\__init__.py"` |
| `pyopenjtalk` 安装要 cmake/编译失败 | requirements 里是 `pyopenjtalk-prebuilt>=0.3`（预编译轮子）；确认没被 `pip install pyopenjtalk` 覆盖；确认 Python 是 3.12 x64 |
| `import torch` 报 DLL load failed | 缺 Microsoft Visual C++ 2015–2022 Redistributable (x64)；或 CUDA 轮子与驱动不匹配（换 cu128 重装） |
| 装包中途断网 | 重跑同一条 uv 命令（uv 缓存续用）；不要删 `.venv-gsv` |

### 3.3 IndexTTS-2.5（`.venv-i25`，Python 3.11.13）

```powershell
& "$RT\tools\bin\uv.exe" venv --python 3.11.13 "$RT\.venv-i25"
& "$RT\tools\bin\uv.exe" pip install --python "$RT\.venv-i25\Scripts\python.exe" `
  --index-url https://download.pytorch.org/whl/cu128 "torch==2.8.*" "torchaudio==2.8.*"
```

editable 安装源码在第 4.2 步克隆 `vendor\IndexTTS` 之后做（用同一 venv）。

**验收**（4.2 完成后一起做）

```powershell
& "$RT\.venv-i25\Scripts\python.exe" -c "import torch, torchaudio, transformers, indextts; print(torch.__version__, torchaudio.__version__, transformers.__version__, torch.cuda.is_available()); print(indextts.__file__)"
```

期望：`2.8.0+cu128 2.8.0+cu128 4.52.1 True`，`indextts.__file__` 在 `$RT\vendor\IndexTTS\indextts\__init__.py`。

- **不要**在 `vendor\IndexTTS` 里跑 `uv sync`（会在源码目录自建 `.venv`，破坏布局）；用上面的 `uv pip install --python … -e`。
- **不要**加 `[webui]` / `[deepspeed]` / `[accel]` extras：本地参考环境没有 gradio/deepspeed/flash-attn，`config.toml` 用 `attn="sdpa"`。
- 若 `uv pip install -e` 试图从 PyPI 拉 CPU 版 torch，确认命令带 `--torch-backend=cu128`（见 4.2）；uv 0.9.9+ 的 `uv pip install` 已支持该参数（本机 `uv pip install --help` 已确认）。

---

## 4. 下载官方引擎源码到 vendor 并 pin 版本（步骤 4）

> **为什么 pin**：上游 main 会动；本地参考包的 `vendor/GPT-SoVITS/code` 没有 `.git`，但 `requirements.txt`、`GPT_SoVITS/configs/tts_infer.yaml` 与 2026-12-31 的 main HEAD 一致；`vendor/IndexTTS` HEAD 就是 `d9e41aac…`。
> **恢复提示**：`git clone --depth 1` 中断后删掉残缺目录重来，或 `git fetch --depth 1 origin <commit>` 重试（Git 会复用已收到的 pack）。

### 4.1 GPT-SoVITS（官方仓库 `RVC-Boss/GPT-SoVITS`）

```powershell
New-Item -ItemType Directory -Force "$RT\vendor" | Out-Null
git clone --depth 1 https://github.com/RVC-Boss/GPT-SoVITS.git "$RT\vendor\GPT-SoVITS\code"
git -C "$RT\vendor\GPT-SoVITS\code" fetch --depth 1 origin 6d51ffceafbf240145619af4c92408a6e54b7924
git -C "$RT\vendor\GPT-SoVITS\code" checkout FETCH_HEAD
git -C "$RT\vendor\GPT-SoVITS\code" rev-parse HEAD   # 期望 6d51ffceafbf240145619af4c92408a6e54b7924
(Get-FileHash "$RT\vendor\GPT-SoVITS\code\requirements.txt" -Algorithm SHA256).Hash.ToLower()
# 期望 8cd1ac566254b1132df15f5c91f628f1f374060733ae198fa9d796b1a89af02b
```

**关键：克隆完立刻重跑一次 setup-voice，让核心自动注入 `[voxd patch]`（soundfile 替代 torchaudio.load）**

```powershell
Push-Location $Core
node scripts\voice\setup-voice.mjs --data-dir $DataDir
Pop-Location
```

输出里必须出现：

```
GPT-SoVITS api_v2.py 补丁：已应用（soundfile 替代 torchaudio.load）
```

再次运行会显示「已存在」。验证：

```powershell
Select-String -Path "$RT\vendor\GPT-SoVITS\code\api_v2.py" -Pattern '\[voxd patch\]'
```

**原理（不要手工改文件）**：torchaudio 2.9 的 `load()` 依赖 torchcodec（Windows 没有稳定轮子）。核心把这个适配放在 `voice-runtime/patches/gpt-sovits/api_v2_load_audio.snippet.py`，`setup-voice.mjs` 以 `from tools.i18n.i18n import I18nAuto` 为锚点注入，把 `torchaudio.load` 换成 `soundfile.read` 实现的 `_load_audio_sf`（返回 `(channels, time)` float32 张量与采样率，接口一致）；已含 `[voxd patch]` 则跳过。**上游 main 没有这个补丁**；若输出是「等待下载 GPT-SoVITS 源码后重跑本脚本」，说明克隆路径不对；若是「未找到插入锚点」，说明源码不是 pin 的版本，先 `git rev-parse HEAD` 核对。

- 镜像回退：`git clone https://gh-proxy.com/https://github.com/RVC-Boss/GPT-SoVITS.git …`（或 `git -c url."https://gh-proxy.com/https://github.com/".insteadOf="https://github.com/" clone …`）。用代理后仍必须核对 `rev-parse HEAD` 与上面文件哈希。
- 常见错误：`fatal: unable to access` / TLS 超时 → 换网络或代理；`error: RPC failed` → 加重试；路径过长 → `git config --global core.longpaths true`。
- 许可：MIT（`vendor/GPT-SoVITS/code/LICENSE`）。

### 4.2 IndexTTS（官方仓库 `index-tts/index-tts`）

```powershell
git clone --depth 1 https://github.com/index-tts/index-tts.git "$RT\vendor\IndexTTS"
git -C "$RT\vendor\IndexTTS" fetch --depth 1 origin d9e41aac89fd00b3d71497fddb287b7f24613712
git -C "$RT\vendor\IndexTTS" checkout FETCH_HEAD
git -C "$RT\vendor\IndexTTS" rev-parse HEAD   # 期望 d9e41aac89fd00b3d71497fddb287b7f24613712
Test-Path "$RT\vendor\IndexTTS\indextts\infer_v2_5.py"
```

editable 安装进 `.venv-i25`（用 `--torch-backend=cu128` 确保 torch 系列来自 cu128 索引，而不是 PyPI 的 CPU 轮子）：

```powershell
& "$RT\tools\bin\uv.exe" pip install --python "$RT\.venv-i25\Scripts\python.exe" --torch-backend=cu128 -e "$RT\vendor\IndexTTS"
```

然后跑 3.3 的验收命令。

- 版本说明：GitHub 最新 release tag **v2.5.0** 指向 `39207d91c30899cad1e7c1b9eb678c241f678e55`，与本地实测 HEAD `d9e41aac…` **不是同一提交**；本攻略按本地实测 HEAD 固定。若你确认要用 v2.5.0 tag，请把 `fetch` 的 commit 换成 `39207d91…` 并自行回归（不在本次验证范围）。
- 若 `pip install -e` 报 `requires-python >=3.10,<3.12` → 用错了解释器，确认 `--python "$RT\.venv-i25\Scripts\python.exe"` 且它是 3.11.13。
- 若构建依赖（hatchling）下载失败 → 设 `$env:UV_DEFAULT_INDEX="https://pypi.tuna.tsinghua.edu.cn/simple"` 重试。
- 许可：代码 `LicenseRef-Bilibili-IndexTTS`（`vendor/IndexTTS/LICENSE`）。

---

## 5. 下载模型到 `models/` 与 vendor 权重目录（步骤 5）

> 下载工具：用 `uvx --from huggingface-hub hf download …`（或 `uvx --from modelscope modelscope download …`），不要用来源不明的脚本。
> **镜像**：HF 慢时先 `$env:HF_ENDPOINT = "https://hf-mirror.com"`（huggingface_hub、hf CLI、IndexTTS 自动下载都识别；已实测可达）。ModelScope 作为 IndexTTS / XXXXRT 仓库的备选。
> **断点续传**：`hf download` 重跑同一条命令会跳过已完成文件、续传未完成分片；大文件建议先保证网络稳定，失败就重跑。
> **校验**：`assets.json` 每个条目 `files[]` 有大小与 HF LFS sha256；本节的校验代码对关键大文件做 `Get-FileHash`。

### 5.1 IndexTTS-2.5 主权重（HF `IndexTeam/IndexTTS-2.5`，ModelScope 同名）

22 个文件，共 **5,491,182,363 bytes**（≈5.11 GiB），装到 `$RT\models\IndexTTS-2.5\`：

```powershell
& "$RT\tools\bin\uvx.exe" --from huggingface-hub hf download IndexTeam/IndexTTS-2.5 --local-dir "$RT\models\IndexTTS-2.5"
```

- 国内镜像：`$env:HF_ENDPOINT = "https://hf-mirror.com"` 后再执行同一条。
- ModelScope 备选（官方模型卡写法）：

```powershell
& "$RT\tools\bin\uvx.exe" --from modelscope modelscope download --model IndexTeam/IndexTTS-2.5 --local_dir "$RT\models\IndexTTS-2.5"
```

**验收（关键文件哈希）**

```powershell
$expect = @{
  'gpt.pth'                          = '43a8f4c30eccdf201958d3b9713511482c19d56dc20b0b1c4ee1e6b080b19d85'
  's2mel.pth'                        = '9b1b0003fc189c94cc349758d7ebc25f903b7eb2de4602879959cc64ce816456'
  'codec.pth'                        = 'd15cbed16a40f478438c961fb043f68dfa6353bf56c966761315db3433e9722c'
  'qwen0.6bemo4-merge\model.safetensors' = '11293257a8df593c154a8ecd5fc039f3076de35411e35f06d41b471e136f6641'
}
$expect.GetEnumerator() | ForEach-Object {
  $p = Join-Path "$RT\models\IndexTTS-2.5" $_.Key
  if (-not (Test-Path $p)) { "MISSING  $($_.Key)"; return }
  $h = (Get-FileHash $p -Algorithm SHA256).Hash.ToLower()
  "{0}  {1}" -f $(if ($h -eq $_.Value) { 'OK      ' } else { 'MISMATCH' }), $_.Key
}
```

常见错误：

- `401/403` 或超时 → 设 `HF_ENDPOINT=https://hf-mirror.com` 重跑，或改 ModelScope。
- `qwen0.6bemo4-merge` 缺失 → 模型虽然 `use_qwen_emo=False`，但 `config.yaml` 的 `qwen_emo_path` 指向它，且 `huggingface_hub` 仓库里它是必需子目录；重跑下载。
- ModelScope 下载的 `configuration.json`（25 bytes）与 `.gitkeep` 是正常差异。
- 许可：**bilibili-model-license**。

### 5.2 IndexTTS-2.5 辅助模型（`hf_cache/`，共约 5.31 GB）

`vendor/IndexTTS/indextts/utils/model_download.py` 的 `ensure_models_available()` 会在 worker **首次加载模型时自动下载**到 `$RT\models\IndexTTS-2.5\hf_cache\`（worker 已把 `HF_HOME`/`HF_HUB_CACHE` 指向该目录）。四个来源（注意 BigVGAN 是 **22kHz 80band**）：

| 来源仓库 | 目标（相对 `models\IndexTTS-2.5\`） | 关键文件 / sha256 |
|---|---|---|
| `facebook/w2v-bert-2.0` | `hf_cache\w2v-bert-2.0\`（整仓 snapshot） | `model.safetensors` 2,322,063,736 bytes `eb890c96…`；`conformer_shaw.pt` 2,329,131,983 bytes `8310b427…` |
| `amphion/MaskGCT` | `hf_cache\semantic_codec_model.safetensors` | 取自仓库内 `semantic_codec/model.safetensors`，177,183,712 bytes `ec947271…` |
| `funasr/campplus` | `hf_cache\campplus_cn_common.bin` | 28,036,335 bytes `3388cf5f…` |
| `nvidia/bigvgan_v2_22khz_80band_256x` | `hf_cache\bigvgan\`（`config.json` + `bigvgan_generator.pt`） | `bigvgan_generator.pt` 449,228,171 bytes `e95ba259…` |

**方式 A（推荐，先预置再启动）**

```powershell
# 可选：$env:HF_ENDPOINT = "https://hf-mirror.com"
$aux = "$RT\models\IndexTTS-2.5\hf_cache"
New-Item -ItemType Directory -Force "$aux","$RT\cache\aux\maskgct","$RT\cache\aux\campplus" | Out-Null

& "$RT\tools\bin\uvx.exe" --from huggingface-hub hf download facebook/w2v-bert-2.0 --local-dir "$aux\w2v-bert-2.0"

& "$RT\tools\bin\uvx.exe" --from huggingface-hub hf download amphion/MaskGCT semantic_codec/model.safetensors --local-dir "$RT\cache\aux\maskgct"
Copy-Item "$RT\cache\aux\maskgct\semantic_codec\model.safetensors" "$aux\semantic_codec_model.safetensors" -Force

& "$RT\tools\bin\uvx.exe" --from huggingface-hub hf download funasr/campplus campplus_cn_common.bin --local-dir "$RT\cache\aux\campplus"
Copy-Item "$RT\cache\aux\campplus\campplus_cn_common.bin" "$aux\campplus_cn_common.bin" -Force

& "$RT\tools\bin\uvx.exe" --from huggingface-hub hf download nvidia/bigvgan_v2_22khz_80band_256x --include "config.json" "bigvgan_generator.pt" --local-dir "$aux\bigvgan"
```

**方式 B（省事）**：不预置，直接到第 8 步启动 worker（记得先 `$env:HF_ENDPOINT="https://hf-mirror.com"`），它会自动下载；首次 `/health` 会在下载期间返回 503 `{"ok":false,"state":"loading"}`，属正常。ModelScope 自动回退由代码 `need_proxy()` 决定（映射：`facebook/w2v-bert-2.0`→`AI-ModelScope/w2v-bert-2.0`，`funasr/campplus`→`iic/speech_campplus_sv_zh-cn_16k-common`）。

**验收**

```powershell
$aux = "$RT\models\IndexTTS-2.5\hf_cache"
@(
  "$aux\w2v-bert-2.0\model.safetensors",
  "$aux\w2v-bert-2.0\conformer_shaw.pt",
  "$aux\semantic_codec_model.safetensors",
  "$aux\campplus_cn_common.bin",
  "$aux\bigvgan\bigvgan_generator.pt",
  "$aux\bigvgan\config.json"
) | ForEach-Object { "{0}  {1}" -f $(if (Test-Path $_) { 'OK     ' } else { 'MISSING' }), $_ }
```

常见错误：`semantic_codec_model.safetensors` 放成 `hf_cache\semantic_codec\model.safetensors`（旧布局）→ 当前代码读前者；按上表放。`bigvgan` 下缺 `config.json` → BigVGAN 加载失败。

### 5.3 GPT-SoVITS 基础预训练权重（HF `lj1995/GPT-SoVITS`，**必需**）

装到 `$RT\vendor\GPT-SoVITS\code\GPT_SoVITS\pretrained_models\`，默认 `tts_infer.yaml` 的 `custom`/`v2` 需要下面三组（共 **1,195,192,721 bytes**）：

```powershell
& "$RT\tools\bin\uvx.exe" --from huggingface-hub hf download lj1995/GPT-SoVITS --revision main `
  --include "chinese-hubert-base/*" "chinese-roberta-wwm-ext-large/*" "gsv-v2final-pretrained/*" `
  --local-dir "$RT\vendor\GPT-SoVITS\code\GPT_SoVITS\pretrained_models"
```

| 文件（相对 `pretrained_models\`） | bytes | sha256（HF LFS） |
|---|---|---|
| `chinese-hubert-base/pytorch_model.bin` | 188,811,417 | `24164f129c66499d1346e2aa55f183250c223161ec2770c0da3d3b08cf432d3c` |
| `chinese-roberta-wwm-ext-large/pytorch_model.bin` | 651,225,145 | `e53a693acc59ace251d143d068096ae0d7b79e4b1b503fa84c9dcf576448c1d8` |
| `gsv-v2final-pretrained/s1bert25hz-5kh-longer-epoch=12-step=369668.ckpt` | 155,315,150 | `732f94e63b148066e24c7f9d2637f3374083e637635f07fbdb695dee20ddbe1f` |
| `gsv-v2final-pretrained/s2D2333k.pth`（判别器，仅训练需要） | 93,534,164 | `8ae7fe8dd8c8f2e718de359e00edac88b0c71ab2fd10b07ad4cc45070eb8a836` |
| `gsv-v2final-pretrained/s2G2333k.pth`（v2 生成器，必需） | 106,035,259 | `924fdccaa3c574bf139c25c9759aa1ed3b3f99e19a7c529ee996c2bc17663695` |

小文件（`config.json`、`preprocessor_config.json`、`tokenizer.json`）随整组下载，大小见 `assets.json`。

- **可选 v2ProPlus 权重**（本地参考包有，默认部署不需要；`tts_infer.yaml` 的 `v2ProPlus` 条目才用）：

```powershell
& "$RT\tools\bin\uvx.exe" --from huggingface-hub hf download lj1995/GPT-SoVITS --revision main `
  --include "s1v3.ckpt" "v2Pro/s2Gv2ProPlus.pth" "sv/pretrained_eres2netv2w24s4ep4.ckpt" `
  --local-dir "$RT\vendor\GPT-SoVITS\code\GPT_SoVITS\pretrained_models"
```

  `s1v3.ckpt` `87133414…`（155,284,856）、`v2Pro/s2Gv2ProPlus.pth` `d42a22bb…`（200,125,741）、`sv/pretrained_eres2netv2w24s4ep4.ckpt` `4f5a0bf7…`（107,528,697）。模板里的 `v2Pro` 条目还需 `v2Pro/s2Gv2Pro.pth`，本地没有，不要选。
- **`fast_langdetect/lid.176.bin` 不在此仓库**，见 5.4。
- 常见错误：`hf download` 把文件放错层（多了 `pretrained_models` 前缀）→ 检查 `--local-dir` 就是 `...\GPT_SoVITS\pretrained_models`，下载后应有 `...\pretrained_models\chinese-hubert-base\...`。
- 许可：权重仓库未声明 license 文件，以官方仓库说明为准（需发布前确认）。

### 5.4 GPT-SoVITS 额外必需件：`fast_langdetect` 与 `G2PWModel`

1）**`lid.176.bin`**（`GPT_SoVITS/text/LangSegmenter/langsegmenter.py` 把 cache_dir 硬编码到 `GPT_SoVITS/pretrained_models/fast_langdetect`；缺了它会尝试联网下载，离线即失败）。来自 `XXXXRT/GPT-SoVITS-Pretrained`：

```powershell
New-Item -ItemType Directory -Force "$RT\cache\gsv-extra" | Out-Null
& "$RT\tools\bin\uvx.exe" --from huggingface-hub hf download XXXXRT/GPT-SoVITS-Pretrained --include "pretrained_models/fast_langdetect/lid.176.bin" "G2PWModel.zip" --local-dir "$RT\cache\gsv-extra"

New-Item -ItemType Directory -Force "$RT\vendor\GPT-SoVITS\code\GPT_SoVITS\pretrained_models\fast_langdetect" | Out-Null
Move-Item "$RT\cache\gsv-extra\pretrained_models\fast_langdetect\lid.176.bin" `
          "$RT\vendor\GPT-SoVITS\code\GPT_SoVITS\pretrained_models\fast_langdetect\lid.176.bin" -Force
(Get-FileHash "$RT\vendor\GPT-SoVITS\code\GPT_SoVITS\pretrained_models\fast_langdetect\lid.176.bin" -Algorithm SHA256).Hash.ToLower()
# 期望 7e69ec5451bc261cc7844e49e4792a85d7f09c06789ec800fc4a44aec362764e   （131,266,198 bytes）
```

2）**G2PW 多音字模型**（中文 GSV 必需；`chinese2.py` 默认 `is_g2pw=True`，`model_dir="GPT_SoVITS/text/G2PWModel"`）：

```powershell
Expand-Archive "$RT\cache\gsv-extra\G2PWModel.zip" "$RT\cache\gsv-extra\g2pw" -Force
$onnx = Get-ChildItem "$RT\cache\gsv-extra\g2pw" -Recurse -Filter g2pW.onnx | Select-Object -First 1
if (-not $onnx) { throw "G2PWModel.zip 里没找到 g2pW.onnx" }
$dst = "$RT\vendor\GPT-SoVITS\code\GPT_SoVITS\text\G2PWModel"
if (Test-Path $dst) { Remove-Item $dst -Recurse -Force }
Copy-Item $onnx.DirectoryName $dst -Recurse -Force
(Get-Item "$dst\g2pW.onnx").Length   # 期望 635212732
```

- zip 的 sha256：`46292be0374a49308069233cd5c147ae4c41806558e4781a2467a31a4d8099da`（588,856,634 bytes）；解压后 5 个文件共 637,377,539 bytes（`g2pW.onnx` + 4 个字典/文本）。
- 镜像备选（ModelScope 同名 `XXXXRT/GPT-SoVITS-Pretrained`）：`uvx --from modelscope modelscope download --model XXXXRT/GPT-SoVITS-Pretrained --include "pretrained_models/fast_langdetect/lid.176.bin" "G2PWModel.zip" --local_dir "$RT\cache\gsv-extra"`；或直接 `curl.exe -L -C -` 从 `https://www.modelscope.cn/models/XXXXRT/GPT-SoVITS-Pretrained/resolve/master/...` 下载（URL 见 `assets.json`）。
- 3）**OpenJTalk 日语词典**：不需要单独下载。requirements 里的 `pyopenjtalk-prebuilt` 已内置；首次日语推理时 `GPT_SoVITS/text/japanese.py` 会把词典复制到 `vendor\GPT-SoVITS\code\TEMP\ja\open_jtalk_dic\`（参考包 107,304,813 bytes），并把 `ja_userdic\userdict.csv` 编译成 `user.dict`（~21 MB）。`gpt-sovits-open-jtalk-dict` 条目（tar.gz，23,648,643 bytes）只在你自己从源码编译 pyopenjtalk 时才需要。

**验收**

```powershell
$pm = "$RT\vendor\GPT-SoVITS\code\GPT_SoVITS\pretrained_models"
@(
  "$pm\chinese-roberta-wwm-ext-large\config.json",
  "$pm\chinese-roberta-wwm-ext-large\pytorch_model.bin",
  "$pm\chinese-hubert-base\config.json",
  "$pm\chinese-hubert-base\pytorch_model.bin",
  "$pm\gsv-v2final-pretrained\s1bert25hz-5kh-longer-epoch=12-step=369668.ckpt",
  "$pm\gsv-v2final-pretrained\s2G2333k.pth",
  "$pm\fast_langdetect\lid.176.bin",
  "$RT\vendor\GPT-SoVITS\code\GPT_SoVITS\text\G2PWModel\g2pW.onnx"
) | ForEach-Object { "{0}  {1}" -f $(if (Test-Path $_) { 'OK     ' } else { 'MISSING' }), $_ }
```

---

## 6. Piper 兜底模型与 ffmpeg（步骤 6）

### 6.1 Piper 声音 `zh_CN-huayan-medium`（**必须用 v1.0.0 tag**）

```powershell
curl.exe -L --retry 5 -C - -o "$RT\models\zh_CN-huayan-medium.onnx" `
  "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/zh/zh_CN/huayan/medium/zh_CN-huayan-medium.onnx"
curl.exe -L --retry 5 -C - -o "$RT\models\zh_CN-huayan-medium.onnx.json" `
  "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/zh/zh_CN/huayan/medium/zh_CN-huayan-medium.onnx.json"
(Get-FileHash "$RT\models\zh_CN-huayan-medium.onnx" -Algorithm SHA256).Hash.ToLower()
# 期望 9929917bf8cabb26fd528ea44d3a6699c11e87317a14765312420be230be0f3d   （63,201,294 bytes）
(Get-FileHash "$RT\models\zh_CN-huayan-medium.onnx.json" -Algorithm SHA256).Hash.ToLower()
# 期望 d521dc45504a8ccc99e325822b35946dd701840bfb07e3dbb31a40929ed6a82b   （4,822 bytes）
```

- **不要用 main**：`rhasspy/piper-voices` 的 main 分支已更新（onnx 63,221,984 bytes、json 4,433 bytes），与本地参考包和校验值不一致。
- 镜像：把域名换成 `https://hf-mirror.com`（路径不变，已实测 200）。
- 常见错误：404 → 检查 tag 是 `v1.0.0`、路径是 `zh/zh_CN/huayan/medium/`；只用 onnx 不带 `.onnx.json` → piper 加载失败（两件必须同名同目录）。

### 6.2 ffmpeg（gyan.dev release-essentials，GPL 构建）

```powershell
New-Item -ItemType Directory -Force "$RT\cache\ffmpeg" | Out-Null
curl.exe -L --retry 5 -C - -o "$RT\cache\ffmpeg.zip" "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip"
$expected = (curl.exe -sL "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip.sha256").Trim().ToLower()
$actual   = (Get-FileHash "$RT\cache\ffmpeg.zip" -Algorithm SHA256).Hash.ToLower()
"expected=$expected"
"actual  =$actual"
if ($expected -ne $actual) { throw "ffmpeg zip sha256 不匹配，停止" }
Expand-Archive "$RT\cache\ffmpeg.zip" "$RT\cache\ffmpeg" -Force
$ff = Get-ChildItem "$RT\cache\ffmpeg" -Recurse -Filter ffmpeg.exe | Where-Object { $_.Directory.Name -eq 'bin' } | Select-Object -First 1
Copy-Item $ff.FullName "$RT\tools\bin\ffmpeg.exe" -Force
& "$RT\tools\bin\ffmpeg.exe" -version | Select-Object -First 1
```

- **滚动包提醒**：`ffmpeg-release-essentials.zip` 会随 gyan 发布更新。2026-12-31 快照：zip 119,467,219 bytes、sha256 `b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd`；**下载时以 `.sha256` 端点当时返回值为准**（不要照抄快照值）。本地参考的 `ffmpeg.exe` 是 `7.1-essentials_build-www.gyan.dev`，87,638,016 bytes，sha256 `2ce797a0f88d7f067180338fb227f7b1928ea727bd9a4d7a1d022f7c52af71a3`——新版本 exe 哈希不同是正常的，以 zip sha256 与 `-version` 为准。
- **备用源（BtbN）**：`curl.exe -L --retry 5 -C - -o "$RT\cache\ffmpeg-btbn.zip" "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip"`，解压后同样取 `bin\ffmpeg.exe`。它没有固定版本/公开 sha256 清单，仅作 gyan 不可用时的回退（rolling master，GPL）。注意 `ffmpeg-n7.1-latest-win64-gpl-7.1.zip` 已 404，不要用。
- **ffprobe**：参考包的 `tools\bin` 只有 `ffmpeg.exe`；voxd 只需要 ffmpeg。某些 GSV 工具可能检查 ffprobe，需要时从同一个 zip 的 `bin\` 复制 `ffprobe.exe` 到 `tools\bin\`。
- 断点续传：`-C -` 已带；若代理/服务器不支持 Range 报错，去掉 `-C -` 重下。
- 常见错误：`Expand-Archive` 后找不到 `bin\ffmpeg.exe` → 目录名带版本号，用上面的 `Get-ChildItem -Recurse … Where-Object Directory.Name -eq 'bin'` 动态定位。

---

## 7. 状态检查（步骤 7）

```powershell
Push-Location $Core
node scripts\voice\setup-voice.mjs --data-dir $DataDir --check
"exit=$LASTEXITCODE"
Pop-Location
```

期望：所有非可选项都是 `[ OK ]`，`voices` 是 `[可选] 未安装（可选音色包未装）`，最后：

```
引擎就绪：IndexTTS-2.5=是  GPT-SoVITS=是  Piper兜底=是
结论：运行时可用（至少一个引擎就绪）。
exit=0
```

`--check` 只读不写；至少一个引擎就绪退出码 0，否则 2。`--json` 可输出机器可读报告。

**`--check` 不覆盖的项，必须再跑下面这组补充校验**（脚本只查 `.venv-gsv` 是否存在、GSV 的 roberta/hubert config + s1bert ckpt + s2G2333k.pth、IndexTTS 的 config.yaml/gpt.pth/codec.pth/s2mel.pth；它**不查** fast_langdetect、G2PW、hf_cache 辅助模型、jieba_fast 替身、包内部件）：

```powershell
$need = @(
  "$RT\vendor\GPT-SoVITS\code\GPT_SoVITS\pretrained_models\fast_langdetect\lid.176.bin",
  "$RT\vendor\GPT-SoVITS\code\GPT_SoVITS\text\G2PWModel\g2pW.onnx",
  "$RT\models\IndexTTS-2.5\hf_cache\w2v-bert-2.0\model.safetensors",
  "$RT\models\IndexTTS-2.5\hf_cache\semantic_codec_model.safetensors",
  "$RT\models\IndexTTS-2.5\hf_cache\campplus_cn_common.bin",
  "$RT\models\IndexTTS-2.5\hf_cache\bigvgan\bigvgan_generator.pt",
  "$RT\.venv-gsv\Lib\site-packages\jieba_fast\__init__.py"
)
$need | ForEach-Object { "{0}  {1}" -f $(if (Test-Path $_) { 'OK     ' } else { 'MISSING' }), $_ }

& "$RT\.venv-gsv\Scripts\python.exe" -c "import torch, torchaudio, transformers, fast_langdetect, split_lang, jieba_fast, pyopenjtalk, peft, accelerate; print('gsv imports OK', torch.__version__, torch.cuda.is_available(), transformers.__version__)"
& "$RT\.venv-i25\Scripts\python.exe" -c "import torch, torchaudio, transformers, indextts; print('i25 imports OK', torch.__version__, torch.cuda.is_available(), transformers.__version__)"
```

`MISSING` 就回对应步骤补齐（第 5.2 / 5.4 / 3.2 节）。

---

## 8. 启动与验证（步骤 8）

### 8.1 启动

**方式 A（推荐，宿主自动拉起）**：在 whale-core 设置页 →「语音 → 本地语音」启动。宿主 `src/integrations/voice/local-runtime.js` 会按 `engines.json` 拉起 `.venv-i25` 的 worker 与 `.venv` 的 voxd，并把 `tools\bin` 加进 PATH；日志写到 `<dataDir>\logs\voice-engine.log` 与 `voice-voxd.log`。

**方式 B（手动，方便看日志）**——开两个 PowerShell 窗口（各自先执行 0.1 节变量）：

窗口 1：IndexTTS-2.5 worker（8767，首次加载约 46 秒；首次没预置辅助模型还要下载 5.3 GB）

```powershell
Set-Location $RT
$env:HF_ENDPOINT = "https://hf-mirror.com"     # 可选；只在首次自动下载辅助模型时用到
& "$RT\.venv-i25\Scripts\python.exe" -u scripts\indextts_worker.py --port 8767
```

窗口 2：voxd（8765）

```powershell
Set-Location $RT
$env:PATH = "$RT\tools\bin;$env:PATH"           # 让 voxd 找到 ffmpeg.exe
& "$RT\.venv\Scripts\python.exe" -u -m voxd --config config.toml
```

（GPT-SoVITS 9880 只有使用 gsv 音色/引擎时才需要；宿主会自动拉起，手动调试可仿照 4.1 的 api_v2.py 命令。本轮 zh/ja/en 验收走 IndexTTS，不需要先启 GSV。）

### 8.2 健康检查

```powershell
# worker：模型加载完才 200 + ok=true,state=ready；加载中/失败是 503（看 /info 与终端日志）
curl.exe -s http://127.0.0.1:8767/health

# voxd：ok=true；engines 里 indextts / piper 应 loaded=true；ffmpeg=true
curl.exe -s http://127.0.0.1:8765/v1/health

# 已注册音色（未装音色包时通常只有 huayan 或为空）
curl.exe -s http://127.0.0.1:8765/v1/voices
```

期望 `/v1/health` 中 `"ok":true`、`"ffmpeg":true`，`engines` 数组含 `"name":"indextts"` 且 `"loaded":true`、`"name":"piper"` 且 `"loaded":true`。

### 8.3 合成验收：中文 / 日语 / 英文（经 voxd，IndexTTS）

> 前提：已安装可选音色包（`whale-girl-i25` 有 `ref.wav`），或把下面 `voice` 换成 `/v1/voices` 里任意一个 i25 音色。未装音色包时直接跳到 8.4 用你自己的参考音频测 worker。

```powershell
function Invoke-VoxdSay {
  param([string]$Text, [string]$Lang, [string]$OutFile, [string]$Voice = 'whale-girl-i25', [string]$Engine = 'indextts', [int]$Sr = 24000)
  $payload = @{ text = $Text; voice = $Voice; engine = $Engine; lang = $Lang; format = 'wav'; sr = $Sr } | ConvertTo-Json -Compress
  $bytes = [Text.Encoding]::UTF8.GetBytes($payload)
  Invoke-WebRequest -Uri 'http://127.0.0.1:8765/v1/speak/file' -Method Post -Body $bytes `
    -ContentType 'application/json; charset=utf-8' -OutFile $OutFile -UseBasicParsing
  $len = (Get-Item $OutFile).Length
  "{0,-6} lang={1} bytes={2}  {3}" -f $Engine, $Lang, $len, $OutFile
  if ($len -le 44) { throw "音频为空或只有 WAV 头：$OutFile" }
}

Invoke-VoxdSay '你好，我是鲸小汐，今天也请多关照。' 'zh' "$RT\logs\smoke-zh.wav"
Invoke-VoxdSay '今日はいい天気ですね。'              'ja' "$RT\logs\smoke-ja.wav"
Invoke-VoxdSay 'Hello, this is a smoke test for the local voice runtime.' 'en' "$RT\logs\smoke-en.wav"
```

每条都应 `bytes` 远大于 44（正常数万到数十万字节）。`/v1/speak/file` 的响应头 `X-Duration-Ms` 是时长（毫秒）；返回 `503` 表示引擎报错（看 worker 终端或 `voice-engine.log`），`400` 多为音色/参考音频问题，`501` 多为 ffmpeg 缺失。

### 8.4 日语 `lang=JA` 回归（2026-12-31 修复点）

修复内容：voxd 对含假名的文本可能送 `lang="auto"` 或空串；worker 的 `resolve_lang()` 会按文字脚本判定——含假名（平假名/片假名/半角片假名）→ `JA`，仅汉字 → `ZH`，拉丁字母 → `EN`；否则才兜底 `ZH`。此前 `auto`/空串会落进 `ZH`，导致日语里的汉字被中文前端按中文读。**这一条必须用 `lang=auto`（或空）直接打 worker 才能验证到**（经 voxd 且显式 `lang=ja` 只测到映射，不测到自动判定）。

```powershell
$voiceDir = "$RT\voices\whale-girl-i25"     # 换成你已装音色的目录
$payload = @{ text = '今日はいい天気ですね'; lang = 'auto'; voice = @{ id = 'whale-girl-i25'; ref_audio = "$voiceDir\ref.wav" } } | ConvertTo-Json -Compress -Depth 4
[IO.File]::WriteAllText("$RT\cache\smoke-ja-worker.json", $payload, (New-Object System.Text.UTF8Encoding($false)))
curl.exe -s -o "$RT\logs\smoke-ja-worker.wav" -w "http=%{http_code} bytes=%{size_download}`n" `
  -X POST "http://127.0.0.1:8767/say" -H "Content-Type: application/json" --data-binary "@$RT\cache\smoke-ja-worker.json"
```

期望 `http=200` 且 `bytes` 明显 > 44。然后看 worker 日志（手动启动看窗口 1 的输出；宿主启动看文件）：

```powershell
Select-String -Path "$DataDir\logs\voice-engine.log" -Pattern 'lang=JA' | Select-Object -Last 3
```

日志行形如：

```
[i25] say voice=whale-girl-i25 lang=JA chars=10 emo=none:None df=1.00 -> 123456 bytes in 2345 ms
```

- **必须出现 `lang=JA`**（不是 `lang=ZH`）。再补测两条自动判定：`lang='auto'` + 纯中文 → `lang=ZH`；`lang='auto'` + 纯英文 → `lang=EN`。
- `400 {"ok":false,"error":"ref_audio not found ..."}` → 没装可选音色包或 `ref_audio` 路径不对；`503 {"ok":false,"state":"loading"}` → 还在加载/下载；`500` → 看 worker 日志里的 traceback（常见：辅助模型缺文件、显存不足）。

### 8.5 Piper 兜底冒烟（可选）

`voices\huayan\voice.json` 是 piper 的兜底音色配置（`engine: "piper"`，没有 ref/preset/design，路由按 engine 提示选 piper）。参考包里有；若你的安装里 `$RT\voices\huayan\voice.json` 不存在（核心与可选音色包都没带时），按下面创建（这是自研配置，不是第三方下载）：

```powershell
New-Item -ItemType Directory -Force "$RT\voices\huayan" | Out-Null
@'
{
  "engine": "piper",
  "desc": "华言：轻量的中文兜底女声，稳定可用，不支持情绪变化。",
  "speed": 1.0,
  "default_style": { "tags": [], "intensity": 0.5, "rate": 1.0, "pitch": 0.0 }
}
'@ | Set-Content "$RT\voices\huayan\voice.json" -Encoding UTF8
```

```powershell
Invoke-VoxdSay '你好，这是 Piper 兜底测试。' 'zh' "$RT\logs\smoke-piper.wav" -Voice 'huayan' -Engine 'piper' -Sr 22050
```

piper 只支持 zh/en、CPU 可跑，用来在主引擎未就绪（比如 IndexTTS 还在加载或显存不足）时保证“能出声”。

---

## 9. 常见错误速查

| 现象 | 原因 | 处理 |
|---|---|---|
| `setup-voice --check` 退出码 2 / 多项 `[缺失]` | 对应文件没装或路径不对 | 按每行 `→` 提示回对应步骤；`--json` 看结构化报告 |
| 输出「GPT-SoVITS api_v2.py 补丁：等待下载…」 | 还没克隆 GPT-SoVITS | 做完 4.1 后重跑 `node scripts\voice\setup-voice.mjs --data-dir $DataDir` |
| 输出「未找到插入锚点」 | 源码不是 pin 的 commit | `git rev-parse HEAD` 核对 `6d51ffce…`；重新 checkout |
| GSV 启动报 `torchaudio.load` / TorchCodec 相关错误 | `api_v2.py` 没打上 `[voxd patch]` | 重跑 setup-voice；`Select-String api_v2.py -Pattern '\[voxd patch\]'` 确认；不要用没补丁的官方原件（除非你自己另装 torchcodec，未验证） |
| `import jieba_fast` 失败 | 没建替身 | 做 3.2 第 ③ 步；检查 `site-packages\jieba_fast\__init__.py` |
| `ModuleNotFoundError: fast_langdetect/split_lang/...` | requirements-gsv.txt 没装全 | 重跑 3.2 第 ② 步；确认 `$RT\scripts\requirements-gsv.txt` 是最新核心铺过来的 |
| `FileNotFoundError ... g2pW.onnx` / G2PW 报错 | 缺 G2PWModel | 做 5.4 第 2 步；目录名必须是 `GPT_SoVITS\text\G2PWModel` |
| GSV 首次中文合成时联网下载 lid.176 | 缺 `pretrained_models\fast_langdetect\lid.176.bin` | 做 5.4 第 1 步，放对层级 |
| worker `/health` 长时间 503 `loading` | 首次加载慢（~46s）或正在下 5.3GB 辅助模型；或下载卡住 | 看 worker 终端/`voice-engine.log`；设 `HF_ENDPOINT=https://hf-mirror.com` 或用 5.2 方式 A 预置；必要时 `curl.exe -s http://127.0.0.1:8767/info` 看 `state/error` |
| `torch.cuda.is_available()` False | 装了 CPU 轮子 / 驱动旧 / 没 NVIDIA | `pip list` 看 torch 是否带 `+cu130/+cu128`；按 0.2 表重装或升驱动；无卡只能用 piper |
| `CUDA out of memory` | 显存不足（IndexTTS 约 6GB、GSV 3–4GB） | 关其他占显存程序；不要同时加载两个引擎；确认显卡显存 |
| `OSError [WinError 10013]` / 端口占用 | 8765/8767/9880 被占 | `Get-NetTCPConnection -LocalPort 8765,8767,9880 -State Listen`；停掉占用进程或改 `config.toml` |
| voxd 返回 `501`（mp3/ogg） | 没找到 ffmpeg | 确认 `$RT\tools\bin\ffmpeg.exe`；`config.toml [ffmpeg] path` 为空时靠 PATH，确保启动时 PATH 含 `tools\bin` |
| `401/403`、下载超时 | HF/GitHub 网络 | 设 `HF_ENDPOINT=https://hf-mirror.com`；PyPI 用清华/阿里镜像；GitHub 用代理前缀后核对 sha256/commit |
| `hf`/`uvx` 命令找不到 | 没复制 `uvx.exe` 或 uv 解压层数不对 | 用 `Get-ChildItem -Recurse -Filter uvx.exe` 找到并复制到 `$RT\tools\bin\` |
| 路径过长/文件名含 `=` 报错 | Windows 长路径 | `git config --global core.longpaths true`；保持 `$RT` 路径尽量短（不要放 OneDrive 同步目录） |
| 磁盘满 | 下载+venv 约 26–28GB，加缓存更多 | 预留 45GB；可删 `$RT\cache\uv-cache`、`$RT\cache\ffmpeg`、`$RT\cache\gsv-extra`（装完后） |

---

## 10. 禁止事项（给部署者 AI 的硬约束）

1. **不要把任何模型/环境/第三方源码放进核心发行版目录**（核心仓库/解压出的 release 目录）。一律装到 `RUNTIME_ROOT`；只有 `node scripts\voice\setup-voice.mjs` 可以把核心自研代码复制到 `RUNTIME_ROOT`。
2. **不要下载或索取年龄/私有微调权重 `age12`**（`models/age12`、`age12-e8.ckpt`、`age12_e8_s184.pth`）、`loli12-gsv`、`age12-cloud` — 私有、不在公开部署范围。`logs\gsv\tts_infer.yaml` 必须保持指向 `gsv-v2final-pretrained` 基础权重。
3. **不要接受不明来源 URL**、网盘转载、二手整合包、第三方改包；只认 `assets.json` 里的官方主源/镜像，以及核心自带的 `setup-voice.mjs`。经 GitHub 代理下载后必须核对 sha256/commit。
4. **许可**：IndexTTS-2.5 权重是 `bilibili-model-license`、IndexTTS 源码是 `LicenseRef-Bilibili-IndexTTS`、piper-tts 是 GPL-3.0-or-later、piper 声音/GPT-SoVITS 权重许可发布前确认——**只从官方渠道下载，不要绕过许可或转载到核心**；不要删改 `vendor\IndexTTS\LICENSE`、`vendor\GPT-SoVITS\code\LICENSE`。
5. **不要手工改 `vendor\GPT-SoVITS\code\api_v2.py`** 来“修”音频加载——补丁由核心 `setup-voice.mjs` 自动注入（`voice-runtime/patches/gpt-sovits/api_v2_load_audio.snippet.py`）。
6. **不要用旧离线包地址**（`Mieksido/surfvoicelocal` 的 release、`models.json`/`fetch-models.mjs`/`bootstrap-env.mjs` 里的旧第三方 URL）——只作历史参考，新部署一律按本文。
7. **不要用 `uv sync` 在 `vendor\IndexTTS` 里自建 venv**，不要把 `.venv*`、`vendor`、`models`、`runtime` 打进核心发行版或提交进核心仓库。
8. **不要跳过 `--check`**，也不要只看 `--check`：它不查 fast_langdetect / G2PW / hf_cache / jieba_fast，必须跑第 7 节的补充校验与第 8 节的合成验收。

---

## 11. 可选音色包 `whale-voices`（自研音色，另发）

两个自研音色（4 个音色目录）：**鲸小汐** `whale-girl`（GSV）/ `whale-girl-i25`（IndexTTS）、**御姐一号** `御姐一号`（GSV）/ `御姐一号-i25`（IndexTTS）。**不随核心发行版分发、不在第三方 `assets.json` 下载清单内**，发布时另行提供 zip。

- 下载地址（GitHub Release 附件 `v0.1.0`）：
  `https://github.com/Qianlisangma/whale-core/releases/download/v0.1.0/whale-voices-v1.0.0.zip`
- 安装方式一（脚本，推荐）：

```powershell
node scripts\voice\setup-voice.mjs --data-dir $DataDir --install-voices "<whale-voices-v1.0.0.zip 的完整路径>"
```

脚本用系统 `tar` 检查 zip 条目（拒绝绝对路径/`..`），只取包内 `voices/<id>/`（必须含 `voice.json`），复制到 `$RT\voices\`；也可直接传已解压的目录。

- 安装方式二（手动）：解压 zip，把 `voices\whale-girl`、`voices\whale-girl-i25`、`voices\御姐一号`、`voices\御姐一号-i25` 复制到 `$RT\voices\` 下（每个目录含 `voice.json` 与 `ref.wav`，i25 目录可能还有参考文本等）。
- 验收：`curl.exe -s http://127.0.0.1:8765/v1/voices` 应列出上述 id；`node scripts\voice\setup-voice.mjs --data-dir $DataDir --check` 的 `voices` 项变为 `[ OK ] 自研音色包（可选） — whale-girl、whale-girl-i25、御姐一号、御姐一号-i25`。
- 未安装时 `--check` 显示 `[可选] 未安装（可选音色包未装）`，**不影响** `ready` 结论与退出码（piper 兜底仍可用）；但第 8.3 节的 IndexTTS 合成验收需要 i25 音色的 `ref.wav`。

---

## 12. 验收清单（全部打勾才算部署完成）

- [ ] `node -v` ≥ 22.13.0；有 NVIDIA GPU（IndexTTS 约 6GB、GSV 3–4GB 显存）；目标盘空闲 ≥ 35GB。
- [ ] `apps` 未混入核心：`$RT` 之外的核心发行版目录里没有 `.venv*`、`vendor`、`models`、`runtime`、`tools\bin\ffmpeg.exe`（只有 `voice-runtime/` 自研代码与文档）。
- [ ] `node scripts\voice\setup-voice.mjs --data-dir $DataDir --check` 全部非可选项 `[ OK ]`、退出码 0。
- [ ] 补丁已注入：`Select-String "$RT\vendor\GPT-SoVITS\code\api_v2.py" -Pattern '\[voxd patch\]'` 有命中。
- [ ] 三个 venv 自检通过：`.venv` import 6 个包 OK；`.venv-gsv` 的 `torch 2.9.1+cu130/cu128`、`torch.cuda.is_available()==True`、`transformers 4.57.6`；`.venv-i25` 的 `torch 2.8.0+cu128`、`True`、`transformers 4.52.1`、`indextts.__file__` 指向 `vendor\IndexTTS`。
- [ ] 关键哈希对上：IndexTTS `gpt.pth/s2mel.pth/codec.pth/qwen model.safetensors`；GSV `chinese-roberta…/pytorch_model.bin`、`chinese-hubert…/pytorch_model.bin`、`s1bert…ckpt`、`s2G2333k.pth`、`lid.176.bin`、`g2pW.onnx` 大小；piper onnx `9929917b…`；ffmpeg zip 与 `.sha256` 一致。
- [ ] `curl.exe -s http://127.0.0.1:8767/health` → `{"ok":true,"state":"ready",...}`。
- [ ] `curl.exe -s http://127.0.0.1:8765/v1/health` → `ok:true`、`ffmpeg:true`、`indextts` 与 `piper` 均 `loaded:true`。
- [ ] **中文**合成成功且非空：`smoke-zh.wav` 存在，大小 > 44 bytes（实际应为数万字节）。
- [ ] **日语**合成成功且非空：`smoke-ja.wav` 存在，大小 > 44 bytes；句子含汉字与假名：**「今日はいい天気ですね」**。
- [ ] **英文**合成成功且非空：`smoke-en.wav` 存在，大小 > 44 bytes。
- [ ] **日语 worker 日志 `lang=JA`**：直接调 worker `/say`（`lang:"auto"` + `今日はいい天気ですね`）返回 200 且非空，日志出现 `say voice=… lang=JA chars=…`（不是 `lang=ZH`）——**这是 2026-12-31 修复点**；再确认 `lang=auto` 的中文→`ZH`、英文→`EN`。
- [ ] （可选）Piper 兜底：`huayan` 合成 `smoke-piper.wav` 非空；未装可选音色包时 `huayan` 仍可工作。
- [ ] 可选音色包（若安装）：`/v1/voices` 列出 `whale-girl`、`whale-girl-i25`、`御姐一号`、`御姐一号-i25`。
- [ ] 许可文件保留：`vendor\IndexTTS\LICENSE`、`vendor\GPT-SoVITS\code\LICENSE`；没有把 piper-tts 或任何模型复制进核心发行版。

---

## 附录 A · 来源核对记录（2026-12-31 实测）

| 来源 | 核对方式与结果 |
|---|---|
| `https://github.com/index-tts/index-tts.git` | `git ls-remote`：HEAD=`d9e41aac89fd00b3d71497fddb287b7f24613712`=refs/heads/main；`--tags` 见 `v2.5.0`→`39207d91c30899cad1e7c1b9eb678c241f678e55`；`releases/latest` 重定向到 `tag/v2.5.0` |
| `https://github.com/RVC-Boss/GPT-SoVITS.git` | `git ls-remote`：HEAD=`6d51ffceafbf240145619af4c92408a6e54b7924`；tags：`20240821v2`、`20250228v3`、`20250422v4`、`20250606v2pro`（最新）；`releases/latest` 重定向到 `/releases`（无 latest） |
| `https://huggingface.co/api/models/IndexTeam/IndexTTS-2.5/tree/main?recursive=true` | 22 个文件，合计 5,491,182,363 bytes；`gpt.pth` LFS oid `43a8f4c3…`；本地 `s2mel.pth` 哈希与 LFS oid `9b1b0003…` 一致 |
| ModelScope `IndexTeam/IndexTTS-2.5`（repo files API） | 文件列表与 HF 一致（多 `configuration.json` 25 bytes、`qwen0.6bemo4-merge/.gitkeep`） |
| `https://huggingface.co/lj1995/GPT-SoVITS`（API tree） | 存在 `chinese-hubert-base`、`chinese-roberta-wwm-ext-large`、`gsv-v2final-pretrained`、`sv/`、`v2Pro/`、`s1v3.ckpt`；**无** `fast_langdetect`；ModelScope 同名 404 |
| `https://huggingface.co/XXXXRT/GPT-SoVITS-Pretrained`（API tree） | 有 `pretrained_models/fast_langdetect/lid.176.bin`（131,266,198）、`G2PWModel.zip`（588,856,634）、`open_jtalk_dic_utf_8-1.11.tar.gz`（23,648,643）；ModelScope 同名一致 |
| `https://huggingface.co/rhasspy/piper-voices` | 仅 tag `v1.0.0`（targetCommit `375a0fe6…`）；v1.0.0 下 huayan onnx 63,201,294 bytes、LFS oid `9929917b…` 与本地实测一致；main 下已变为 63,221,984 / 4,433 bytes |
| `https://pypi.org/pypi/piper-tts/json`、`/pypi/uv/json` | piper-tts 最新 1.9.3、License `GPL-3.0-or-later`；uv 最新 0.14.0 |
| `https://releases.astral.sh/github/uv/releases/download/0.14.0/uv-x86_64-pc-windows-msvc.zip(.sha256)` | zip 15,809,813 bytes，sha256 `4599e5fc…`（官方 .sha256 返回）；GitHub 同资产可达；`https://astral.sh/uv/install.ps1` 当前固定 0.14.0 |
| `https://download.pytorch.org/whl/cu130`、`/cu128` | HEAD 核实：`torch-2.9.1+cu130-cp312-win_amd64.whl`、`torchaudio-2.9.1+cu130-cp312…`、`torch-2.9.1+cu128-cp312…`、`torch-2.8.0+cu128-cp311…`、`torchaudio-2.8.0+cu128-cp311…` 均 206 可达 |
| `https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip` | HTTP 200（经 303），Content-Length 119,467,219，Last-Modified 2026-11-20；`.sha256` 返回 `b9bbbb3a…`；本地 ffmpeg.exe 7.1-essentials_build（87,638,016 bytes，sha256 `2ce797a0…`） |
| `https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip` | 实测可达（206）；`ffmpeg-n7.1-latest-win64-gpl-7.1.zip` 404；`BtbN/FFmpeg-Builds` 重定向到 `FFmpeg-Builds/FFmpeg-Builds` |
| `https://hf-mirror.com/...`、`https://huggingface.co/.../resolve/...`、清华/阿里 PyPI、ModelScope | hf-mirror 对 IndexTTS/piper 的 resolve HTTP 200；构建机直连 `huggingface.co` 的 resolve 链接多次 000 超时（API 用 Invoke-RestMethod 可通）→ **默认先设 `HF_ENDPOINT=https://hf-mirror.com`**；ModelScope resolve 对 `XXXXRT/GPT-SoVITS-Pretrained`（G2PWModel.zip、lid.176.bin）与 `IndexTeam/IndexTTS-2.5` config.yaml 返回 206；tuna、aliyun simple 索引 206；modelscope 模型页 200；`gh-proxy.com` 200、`ghfast.top` 连接失败 |
| IndexTTS 辅助模型 | `facebook/w2v-bert-2.0`、`amphion/MaskGCT`、`funasr/campplus`、`nvidia/bigvgan_v2_22khz_80band_256x` 的 LFS 元数据与本地大小核对；BigVGAN 是 22kHz 80band（449,228,171 bytes），不是 24kHz |
| 核心脚本 | `scripts/voice/setup-voice.mjs`、`voice-runtime/scripts/requirements*.txt`、`voice-runtime/templates/gsv/tts_infer.yaml`、`voice-runtime/patches/gpt-sovits/api_v2_load_audio.snippet.py` 均为 2026-12-31 工作区实读 |

## 附录 B · 与本地参考环境/旧文档的差异（已处理或需知晓）

1. **本地 `vendor/GPT-SoVITS/code/api_v2.py` 带 `[voxd patch]`**（soundfile 替代 torchaudio.load），上游 main 无。核心已纳入 `voice-runtime/patches/gpt-sovits/api_v2_load_audio.snippet.py`，`setup-voice.mjs` 克隆后重跑即自动注入——**本攻略不让用户手改**。另有 `tone_sandhi.py` 的 jieba_fast→jieba 回退；用 3.2 的 jieba_fast 替身可同时满足 `chinese.py`/`chinese2.py` 的无条件 import。
2. **`requirements-gsv.txt` 已由核心更新为实测清单**（45 个 pin，torch/torchaudio 单独按 CUDA 索引装）。旧版文件里的 `torch==2.5.1`、`transformers<4.46` 已过时；实测参考环境是 torch 2.9.1+cu130、transformers 4.57.6、tokenizers 0.22.2。
3. **`requirements.txt` 已更新为 6 个精确 pin（含 `numpy==2.5.4`、`piper-tts==1.8.0`）**；参考包 `.venv` 里还有历史额外包（torchaudio/torchcodec/qwen_tts 等），本地部署不需要。
4. **IndexTTS release tag v2.5.0（`39207d91…`）≠ 本地实测 HEAD（`d9e41aac…`）**；清单按 HEAD 固定。GPT-SoVITS 最新 tag `20250606v2pro` 早于 main HEAD `6d51ffce…`；清单按 HEAD 固定。
5. **piper 模型必须 v1.0.0**（main 已更新，不匹配）；piper-tts PyPI 最新 1.9.3，本地验证/核心 pin 为 1.8.0。
6. **gyan ffmpeg 为滚动包**：`assets.json` 的 zip sha256 是 2026-12-31 快照，下载时以 `.sha256` 当时值为准；本地 exe 是 7.1 build，哈希不同属正常。
7. **`setup-voice --check` 的检查范围有限**（不含 fast_langdetect、G2PW、hf_cache、jieba_fast、venv 内部件）；第 7 节已给补充校验，第 12 节验收清单已覆盖。

## 附录 C · 仍需发布前确认的项

- `uv` 托管的三个 CPython（3.13.7 / 3.12.15 / 3.11.13）的 `python-build-standalone` **具体 release tag/直链与校验值**：本清单交给 uv 自行解析下载，未固定直链。
- 可选音色包 `whale-voices-v1.0.0.zip` 的**正式下载地址、大小、sha256**（已固定为 `https://github.com/Qianlisangma/whale-core/releases/download/v0.1.0/whale-voices-v1.0.0.zip`，1,301,579 字节，sha256 `d6c6d59aa2303e9166c088f401b1489636cc60ae8b6fed09b0897dc566614eae`；发布后请确认 Release 资产同名）。
- **GPT-SoVITS 预训练权重**（`lj1995/GPT-SoVITS`）与 **piper 声音模型**（`rhasspy/piper-voices` v1.0.0 huayan）的再分发/使用许可条款：官方仓库未见明确 license 文件/页面本次未取到 MODEL_CARD，请以发布页许可清单为准。
- **ModelScope 镜像文件与 HF 的一致性**：清单的 sha256 取自 HF LFS；ModelScope 列表一致，但大文件仍建议用清单 sha256 复核。
- `BtbN/FFmpeg-Builds` 的 `ffmpeg-master-latest-win64-gpl.zip` 为滚动 master 构建、无固定校验值；仅作 gyan 回退，发布前如需固定版本请补版本化资产名与哈希。
