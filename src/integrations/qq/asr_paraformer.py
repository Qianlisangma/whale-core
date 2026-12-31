# -*- coding: utf-8 -*-
"""FunASR Paraformer CLI wrapper for whale-core inbound QQ media.

Usage:
    python asr_paraformer.py --model <model-dir-or-id> --audio <16k-mono.wav>

stdout is reserved for exactly one JSON object:
    {"ok": true, "text": "..."}
    {"ok": false, "error": "..."}   (exit code 1)
FunASR's own banners / progress output are redirected to stderr.
"""
import argparse
import contextlib
import json
import sys


def emit(real_stdout, payload, exit_code=0):
    # Windows 管道默认可能用 GBK/cp936；统一输出 ASCII 转义的 JSON，由 Node 侧按 UTF-8 解析，
    # 避免同一段中文转写在不同代码页下变成乱码（JSON.parse 会还原 \\uXXXX）。
    real_stdout.write(json.dumps(payload, ensure_ascii=True, separators=(",", ":")) + "\n")
    real_stdout.flush()
    return exit_code


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    real_stdout = sys.stdout
    parser = argparse.ArgumentParser(description="Transcribe a WAV file with local FunASR Paraformer.")
    parser.add_argument("--model", required=True, help="Local FunASR model directory or model id")
    parser.add_argument("--audio", required=True, help="16 kHz mono PCM WAV input path")
    args = parser.parse_args()

    try:
        # Keep stdout clean for the single JSON result even if FunASR logs/banners.
        with contextlib.redirect_stdout(sys.stderr):
            from funasr import AutoModel

            model = AutoModel(
                model=args.model,
                disable_update=True,
                disable_pbar=True,
                log_level="ERROR",
            )
            result = model.generate(input=args.audio, batch_size_s=300)
            if isinstance(result, dict):
                items = [result]
            elif isinstance(result, (list, tuple)):
                items = result
            else:
                items = []
            texts = []
            for item in items:
                if isinstance(item, dict):
                    value = item.get("text")
                    if value is not None:
                        texts.append(str(value))
            text = "".join(texts).strip()
        return emit(real_stdout, {"ok": True, "text": text}, 0)
    except Exception as exc:  # Keep failure machine-readable for the Node caller.
        message = "{}: {}".format(type(exc).__name__, str(exc))
        return emit(real_stdout, {"ok": False, "error": message[:300]}, 1)


if __name__ == "__main__":
    sys.exit(main())
