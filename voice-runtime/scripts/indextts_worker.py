"""IndexTTS-2.5 本地 worker（独立 venv：.venv-i25），给 voxd 的 http 插件引擎当后端。

契约（与 voxd/engine/http_plugin.py 对齐）：
    GET  /health  → 200 {ok:true,state:"ready"}；加载中/失败返回 503
    GET  /info    → 200 运行状态（永远 200，带 state/error/load_ms/最近耗时/显存）
    POST /say     → {text, lang, voice:{id,ref_audio,ref_text,speed}, instruct, rate, pitch[, emo_vector]}
                    返回 22.05kHz 单声道 16bit WAV 字节

情绪控制（8 维顺序：[happy, angry, sad, afraid, disgusted, melancholic, surprised, calm]）：
    · instruct 是 voxd tags_to_instruct() 产出的中文语气描述（如「语气轻快，句尾微微上扬」），
      这里按关键词表折算成向量；带「情绪更强烈一些」放大、带「克制一些」缩小。
    · instruct 以 "emo:" 开头时直接解析：emo:happy=0.7,calm=0.2
    · 请求体直接给 "emo_vector": [8 个数]（优先级最高，试听/调试用）
    · 都没有 → 不传 emo_vector，模型按参考音频自身的情绪来

启动（用 .venv-i25）：
    .venv-i25\\Scripts\\python.exe scripts\\indextts_worker.py --port 8767
"""
from __future__ import annotations

import argparse
import io
import json
import os
import re
import sys
import threading
import time
import traceback
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
REPO = ROOT / "vendor" / "IndexTTS"
MODEL_DIR = ROOT / "models" / "IndexTTS-2.5"

EMO_KEYS = ("happy", "angry", "sad", "afraid", "disgusted", "melancholic", "surprised", "calm")
LANG_MAP = {"zh": "ZH", "en": "EN", "ja": "JA", "jp": "JA", "es": "ES", "ar": "AR"}

# voxd 对含假名的文本会送 lang="auto"（也可能为空串）；worker 必须自己按文本脚本判定，
# 否则会落进 LANG_MAP 的 ZH 兜底，日语里的汉字就被中文前端按中文读了（2026-12-31 修复）。
_KANA_RE = re.compile(r"[\u3040-\u30ff\u31f0-\u31ff\uff66-\uff9f]")
_HAN_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")
_LATIN_RE = re.compile(r"[A-Za-z\u00c0-\u024f]")


def resolve_lang(lang_in, text: str) -> str:
    """把请求里的 lang 归一成 IndexTTS 语言码；auto / 空串按文本脚本判定。"""
    s = str(lang_in or "").strip().lower()
    if s in ("", "auto"):
        t = str(text or "")
        if _KANA_RE.search(t):
            return "JA"
        if _HAN_RE.search(t):
            return "ZH"
        if _LATIN_RE.search(t):
            return "EN"
        return "ZH"
    return LANG_MAP.get(s, "ZH")


# 关键词 → 向量权重。按 voxd TAG_TABLE / TAG_INSTRUCT 的措辞对齐，另外补了常用情绪词。
EMO_RULES = [
    (("笑意", "轻快", "开心", "高兴", "愉快", "俏皮"), {"happy": 0.70}),
    (("兴奋", "饱满", "高昂"), {"happy": 0.55, "surprised": 0.25}),
    (("温柔", "轻柔", "温和"), {"calm": 0.35, "happy": 0.25}),
    (("悄悄话", "压低声音", "小声"), {"calm": 0.30, "afraid": 0.08}),
    (("敷衍", "懒散", "拖长音", "缺乏兴致"), {"melancholic": 0.45, "calm": 0.15}),
    (("不耐烦", "焦躁", "生气", "愤怒", "恼火", "火大"), {"angry": 0.70}),
    (("惊讶", "吃惊", "语调升高"), {"surprised": 0.70}),
    (("叹气", "轻叹", "叹息", "疲惫", "累了"), {"melancholic": 0.50, "sad": 0.20}),
    (("委屈",), {"sad": 0.50, "afraid": 0.10}),
    (("难过", "伤心", "低沉"), {"sad": 0.65}),
    (("害怕", "恐惧", "发抖"), {"afraid": 0.65}),
    (("害羞", "不好意思"), {"happy": 0.30, "afraid": 0.20, "calm": 0.15}),
    (("撒娇", "可爱", "软糯"), {"happy": 0.45, "calm": 0.20}),
    (("认真", "清晰"), {"calm": 0.55}),
    (("平静", "中性", "没有明显起伏"), {"calm": 0.55}),
]

_state_lock = threading.Lock()
_infer_lock = threading.Lock()
_state: dict = {
    "state": "loading",
    "error": None,
    "error_trace": None,
    "load_ms": None,
    "tts": None,
    "started_at": time.time(),
    "last": None,
    "calls": 0,
    "device": None,
}


def log(msg: str) -> None:
    print(f"[i25] {msg}", flush=True)


_EMO_CFG_PATH = Path(__file__).resolve().parent / "indextts_emotions.json"


def _load_emo_cfg() -> dict:
    try:
        j = json.loads(_EMO_CFG_PATH.read_text(encoding="utf-8"))
        return j if isinstance(j, dict) else {}
    except Exception as e:  # noqa: BLE001
        print(f"[i25] emotion config load failed: {e}", flush=True)
        return {}


_EMO_CFG = _load_emo_cfg()


def _voice_emo_cfg(vid: str) -> dict:
    voices = _EMO_CFG.get("voices") or {}
    c = voices.get(vid) if isinstance(voices, dict) else None
    return c if isinstance(c, dict) else {}


def parse_emo_instruct(text: str) -> tuple[list[float] | None, float]:
    """把中文语气描述折算为 8 维向量；返回 (vector|None, scale)。"""
    if not text:
        return None, 1.0
    s = str(text).strip()
    low = s.lower()
    if low.startswith("emo:"):
        vec = [0.0] * 8
        for part in s[4:].replace("，", ",").split(","):
            if "=" not in part:
                continue
            k, v = part.split("=", 1)
            k = k.strip().lower()
            if k in EMO_KEYS:
                try:
                    vec[EMO_KEYS.index(k)] = max(0.0, min(1.0, float(v)))
                except ValueError:
                    pass
        return (vec if any(vec) else None), 1.0
    scale = 1.0
    if "更强烈" in s or "强烈一些" in s:
        scale = 1.35
    elif "克制" in s:
        scale = 0.55
    vec = [0.0] * 8
    hit = False
    for kws, weights in EMO_RULES:
        if any(k in s for k in kws):
            hit = True
            for k, w in weights.items():
                vec[EMO_KEYS.index(k)] += w
    if not hit:
        return None, scale
    vec = [min(1.0, v * scale) for v in vec]
    return vec, scale


def _wav_bytes(sr: int, wav_data) -> bytes:
    import numpy as np

    arr = np.asarray(wav_data)
    if arr.ndim == 2:
        arr = arr.reshape(-1)
    if arr.dtype != np.int16:
        arr = arr.astype(np.int16)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(int(sr))
        w.writeframes(arr.tobytes())
    return buf.getvalue()


def _cuda_stats() -> dict:
    try:
        import torch

        if torch.cuda.is_available():
            return {
                "allocated_mb": round(torch.cuda.memory_allocated() / 1048576, 1),
                "reserved_mb": round(torch.cuda.memory_reserved() / 1048576, 1),
                "peak_allocated_mb": round(torch.cuda.max_memory_allocated() / 1048576, 1),
                "peak_reserved_mb": round(torch.cuda.max_memory_reserved() / 1048576, 1),
                "total_mb": round(torch.cuda.get_device_properties(0).total_memory / 1048576, 1),
            }
    except Exception as e:  # noqa: BLE001
        return {"error": str(e)[:200]}
    return {}


def _load_model() -> None:
    try:
        if str(REPO) not in sys.path:
            sys.path.insert(0, str(REPO))
        # 让 HF 缓存落在模型目录里，避免任何默认路径写到 C 盘
        os.environ.setdefault("HF_HOME", str(MODEL_DIR / "hf_cache"))
        os.environ.setdefault("HF_HUB_CACHE", str(MODEL_DIR / "hf_cache"))
        t0 = time.time()
        log(f"loading model from {MODEL_DIR} ...")
        from indextts.infer_v2_5 import IndexTTS2  # noqa: PLC0415

        tts = IndexTTS2(
            cfg_path=str(MODEL_DIR / "config.yaml"),
            model_dir=str(MODEL_DIR),
            use_bf16=True,
            use_cuda_kernel=False,
            use_torch_compile=False,
            use_qwen_emo=False,
            device="cuda:0",
        )
        ms = int((time.time() - t0) * 1000)
        with _state_lock:
            _state["tts"] = tts
            _state["state"] = "ready"
            _state["load_ms"] = ms
            _state["device"] = "cuda:0"
        log(f"model ready in {ms / 1000:.1f}s; cuda={_cuda_stats()}")
    except Exception as e:  # noqa: BLE001
        tb = traceback.format_exc()
        with _state_lock:
            _state["state"] = "error"
            _state["error"] = f"{type(e).__name__}: {e}"
            _state["error_trace"] = tb[-3000:]
        log("LOAD FAILED: " + tb)


def _public_state() -> dict:
    with _state_lock:
        return {
            "ok": _state["state"] == "ready",
            "state": _state["state"],
            "model": "IndexTTS-2.5",
            "error": _state["error"],
            "load_ms": _state["load_ms"],
            "calls": _state["calls"],
            "last": _state["last"],
            "cuda": _cuda_stats() if _state["state"] == "ready" else {},
        }


def synth(payload: dict) -> tuple[int, bytes, dict]:
    """返回 (http_status, wav_bytes_or_json, meta)。"""
    with _state_lock:
        if _state["state"] != "ready" or _state["tts"] is None:
            return 503, json.dumps({"ok": False, "state": _state["state"], "error": _state["error"]}, ensure_ascii=False).encode("utf-8"), {}
        tts = _state["tts"]

    text = str(payload.get("text") or "").strip()
    if not text:
        return 400, b'{"ok":false,"error":"empty text"}', {}
    voice = payload.get("voice") or {}
    ref = str(voice.get("ref_audio") or "").strip()
    if not ref or not os.path.isfile(ref):
        # 相对路径兜底：voices/<id>/ref.wav
        vid = str(voice.get("id") or "").strip()
        cand = ROOT / "voices" / vid / "ref.wav" if vid else None
        if cand and cand.is_file():
            ref = str(cand)
        else:
            return 400, json.dumps({"ok": False, "error": f"ref_audio not found: {ref!r} (voice={vid})"}, ensure_ascii=False).encode("utf-8"), {}

    lang = resolve_lang(payload.get("lang"), text)

    # 情绪：emo_vector（显式）> instruct（"emo:" 或中文描述）> 无
    # 每个音色的定稿强度/特调配方在 scripts/indextts_emotions.json（按 voice.id）。
    vid = str(voice.get("id") or "").strip()
    vcfg = _voice_emo_cfg(vid)
    emo_vector = payload.get("emo_vector")
    emo_src = "explicit"
    if not (isinstance(emo_vector, list) and len(emo_vector) == 8):
        emo_vector = None
        vec, _scale = parse_emo_instruct(payload.get("instruct") or "")
        if vec is not None:
            override = vcfg.get("angry_override")
            if isinstance(override, list) and len(override) == 8 and vec[1] > 0:
                # 出现 angry 时整条替换成定稿配方（如御姐一号：angry 0.28 + disgusted 0.10），不再乘 alpha
                emo_vector = [float(x) for x in override]
                emo_src = "angry_override"
            else:
                raw_alpha = payload.get("emo_alpha")
                if isinstance(raw_alpha, (int, float)):
                    alpha = float(raw_alpha)
                else:
                    try:
                        alpha = float(vcfg.get("emo_alpha", _EMO_CFG.get("default_emo_alpha", 0.5)))
                    except (TypeError, ValueError):
                        alpha = 0.5
                alpha = max(0.0, min(1.0, alpha))
                emo_vector = [round(x * alpha, 4) for x in vec]
                emo_src = "instruct"
        else:
            emo_src = "none"
    else:
        raw_alpha = payload.get("emo_alpha")
        if isinstance(raw_alpha, (int, float)) and 0 <= float(raw_alpha) < 1:
            emo_vector = [round(float(x) * float(raw_alpha), 4) for x in emo_vector]

    # 语速：voxd 的 rate > 1 表示更快；IndexTTS duration_factor > 1 表示更慢
    try:
        rate = float(payload.get("rate") or 1.0)
    except (TypeError, ValueError):
        rate = 1.0
    # voxd 的 rate 已含 voice.speed；直接调 worker 时（rate=1）用 voice.speed 兜底
    if abs(rate - 1.0) < 1e-6:
        try:
            vs = float(voice.get("speed") or 1.0)
            if abs(vs - 1.0) > 1e-6:
                rate = vs
        except (TypeError, ValueError):
            pass
    rate = max(0.5, min(2.0, rate))
    try:
        df = float(payload.get("duration_factor") or 0.0) or (1.0 / rate)
    except (TypeError, ValueError):
        df = 1.0 / rate
    df = max(0.5, min(2.0, df))

    kwargs = {
        "spk_audio_prompt": ref,
        "text": text,
        "output_path": None,
        "lang": lang,
        "emo_vector": emo_vector,
        "duration_factor": df,
        "verbose": False,
    }
    # 情绪参考音（emo_audio_prompt）：没有 emo_vector 时才生效；用另一个音频的情绪/语气，音色仍来自 ref
    emo_audio = payload.get("emo_audio_prompt")
    emo_src = emo_src if emo_vector is not None else "none"
    if emo_vector is None and isinstance(emo_audio, str) and emo_audio.strip() and os.path.isfile(emo_audio.strip()):
        kwargs["emo_audio_prompt"] = emo_audio.strip()
        emo_src = "emo_audio"
        if isinstance(payload.get("emo_alpha"), (int, float)):
            kwargs["emo_alpha"] = float(payload["emo_alpha"])

    t0 = time.time()
    with _infer_lock:
        out = tts.infer(**kwargs)
    ms = int((time.time() - t0) * 1000)
    if not (isinstance(out, tuple) and len(out) == 2):
        return 500, b'{"ok":false,"error":"infer returned no audio"}', {}
    sr, wav_data = out
    wav = _wav_bytes(int(sr), wav_data)
    meta = {
        "ms": ms,
        "sr": int(sr),
        "bytes": len(wav),
        "lang": lang,
        "emo_source": emo_src,
        "emo_vector": emo_vector,
        "duration_factor": round(df, 3),
        "voice": str(voice.get("id") or ""),
        "chars": len(text),
    }
    with _state_lock:
        _state["calls"] += 1
        _state["last"] = meta
    log(
        f"say voice={meta['voice']} lang={lang} chars={meta['chars']} emo={emo_src}:{emo_vector} "
        f"df={df:.2f} -> {len(wav)} bytes in {ms} ms"
    )
    return 200, wav, meta


class Handler(BaseHTTPRequestHandler):
    server_version = "indextts25-worker/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # noqa: A003
        pass

    def _send(self, code: int, body: bytes, ctype: str, extra: dict | None = None) -> None:
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        try:
            self.wfile.write(body)
        except Exception:  # noqa: BLE001
            pass

    def do_GET(self):  # noqa: N802
        path = self.path.split("?", 1)[0].rstrip("/") or "/"
        if path == "/health":
            st = _public_state()
            body = json.dumps(st, ensure_ascii=False).encode("utf-8")
            self._send(200 if st["ok"] else 503, body, "application/json; charset=utf-8")
            return
        if path in ("/info", "/"):
            body = json.dumps(_public_state(), ensure_ascii=False).encode("utf-8")
            self._send(200, body, "application/json; charset=utf-8")
            return
        self._send(404, b'{"ok":false,"error":"not found"}', "application/json")

    def do_POST(self):  # noqa: N802
        path = self.path.split("?", 1)[0].rstrip("/") or "/"
        if path not in ("/say", "/v1/say"):
            self._send(404, b'{"ok":false,"error":"not found"}', "application/json")
            return
        try:
            n = int(self.headers.get("content-length") or 0)
            raw = self.rfile.read(n) if n > 0 else b"{}"
            payload = json.loads(raw.decode("utf-8"))
        except Exception as e:  # noqa: BLE001
            self._send(400, json.dumps({"ok": False, "error": f"bad json: {e}"}).encode("utf-8"), "application/json")
            return
        try:
            code, body, meta = synth(payload)
        except Exception as e:  # noqa: BLE001
            tb = traceback.format_exc()
            log("SYNTH FAILED: " + tb)
            self._send(500, json.dumps({"ok": False, "error": f"{type(e).__name__}: {e}"}).encode("utf-8"), "application/json")
            return
        if code == 200:
            self._send(200, body, "audio/wav", {
                "X-Sample-Rate": str(meta.get("sr", 22050)),
                "X-Infer-Ms": str(meta.get("ms", "")),
                "Connection": "close",
            })
        else:
            self._send(code, body, "application/json; charset=utf-8")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8767)
    args = ap.parse_args()

    threading.Thread(target=_load_model, name="i25-loader", daemon=True).start()
    srv = ThreadingHTTPServer((args.host, args.port), Handler)
    srv.daemon_threads = True
    log(f"listening on http://{args.host}:{args.port} (model loading in background)")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()


if __name__ == "__main__":
    main()
