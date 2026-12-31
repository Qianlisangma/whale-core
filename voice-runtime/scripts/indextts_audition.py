"""IndexTTS-2.5 试听样本生成：鲸鱼娘（小汐）与御姐一号 × 多种情绪。

用法（任意带标准库的 Python 3）：
    python scripts/indextts_audition.py --out D:\\...\\auditions\\indextts25-YYYYMMDD [--only 小汐]

会等 worker 的 /health 变 ready（默认最多等 15 分钟），然后逐个请求 /say 保存 wav。
instruct 文案与 voxd tags_to_instruct() 的输出一致（外加 voxd 额外的「委屈」「撒娇」等扩展词）。
"""
from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.error
import urllib.request
import wave
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

VOICES = {
    "小汐": {
        "id": "whale-girl-i25",
        "ref": str(ROOT / "voices" / "whale-girl-i25" / "ref.wav"),
    },
    "御姐一号": {
        "id": "御姐一号-i25",
        "ref": str(ROOT / "voices" / "御姐一号-i25" / "ref.wav"),
    },
}

# 试听台词按情绪挑，和情绪要对应（定稿）
TEXTS = {
    "小汐": {
        "平静": "你来了。海面很平静，我刚好在听一会儿浪花。",
        "开心": "主人，你回来啦！今天的浪花特别好看，我一直在等你一起看呢。",
        "生气": "哼，你怎么又这么晚才回来……说好的时间，你根本没放在心上。",
        "委屈": "你是不是……已经忘了答应我的事了？我等了好久好久。",
        "温柔": "别累着自己了，先坐一会儿吧……我陪着你，慢慢来就好。",
    },
    "御姐一号": {
        "平静": "今晚的风很安静。过来，坐我旁边。",
        "开心": "嗯？今天这么乖……不错，值得奖励。",
        "生气": "这么晚才回来，你还知道回来啊？",
        "委屈": "你……是不是又骗我了？我明明那么相信你。",
        "温柔": "好了，别硬撑了。过来，让我抱一会儿。",
    },
}

# (文件名情绪, instruct 文案, 说明)
EMOTIONS = [
    ("平静", "平稳中性，没有明显起伏", "calm"),
    ("开心", "语气轻快，句尾微微上扬，情绪更强烈一些", "happy"),
    ("生气", "语速偏快，句首重音，略显焦躁，情绪更强烈一些", "angry"),
    ("委屈", "委屈，情绪更强烈一些", "sad+afraid"),
    ("温柔", "轻柔温和，语速稍慢", "calm+happy"),
]


def get_json(url: str, timeout: float = 5.0):
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return r.status, json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read().decode("utf-8"))
        except Exception:  # noqa: BLE001
            return e.code, {}
    except Exception as e:  # noqa: BLE001
        return 0, {"error": str(e)}


def wait_ready(base: str, timeout: float) -> dict:
    t0 = time.time()
    last = ""
    while time.time() - t0 < timeout:
        code, j = get_json(f"{base}/health")
        if code == 200 and j.get("ok"):
            return j
        st = f"{code} {j.get('state') or j.get('error') or ''}"
        if st != last:
            print(f"[wait] {st}", flush=True)
            last = st
        if j.get("state") == "error":
            raise SystemExit(f"worker 加载失败：{j.get('error')}")
        time.sleep(5)
    raise SystemExit("等待 worker ready 超时")


def say(base: str, payload: dict, timeout: float = 1800.0) -> tuple[bytes, dict]:
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(f"{base}/say", data=data, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read(), dict(r.headers.items())


def wav_info(raw: bytes) -> tuple[int, float]:
    try:
        import io

        with wave.open(io.BytesIO(raw)) as w:
            return w.getframerate(), w.getnframes() / float(w.getframerate())
    except Exception:  # noqa: BLE001
        return 0, 0.0


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", default="http://127.0.0.1:8767")
    ap.add_argument("--out", required=True)
    ap.add_argument("--only", default="")
    ap.add_argument("--wait", type=float, default=900.0)
    ap.add_argument("--emotions", default="")
    ap.add_argument("--emo-alpha", type=float, default=1.0, help="情绪向量整体缩放（0–1）；越小越稳、越不像换人")
    ap.add_argument("--suffix", default="", help="输出文件名后缀，如 _a040")
    ap.add_argument("--refs", default="", help='JSON 覆盖参考音，如 {"小汐":"path","御姐一号":"path"}')
    ap.add_argument("--refs-file", default="", help="UTF-8 JSON 文件：覆盖参考音（避免命令行编码问题）")
    args = ap.parse_args()

    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    refs_text = Path(args.refs_file).read_text(encoding="utf-8-sig") if args.refs_file else args.refs
    if refs_text:
        try:
            ov = json.loads(refs_text)
            for k, v in (ov or {}).items():
                if k in VOICES and isinstance(v, str) and v:
                    VOICES[k]["ref"] = v
        except Exception as e:  # noqa: BLE001
            raise SystemExit(f"--refs 解析失败：{e}")

    h = wait_ready(args.url, args.wait)
    print(f"[ready] load_ms={h.get('load_ms')} cuda={h.get('cuda')}", flush=True)

    emotions = EMOTIONS
    if args.emotions:
        want = [x.strip() for x in args.emotions.split(",") if x.strip()]
        emotions = [e for e in EMOTIONS if e[0] in want] or EMOTIONS

    results = []
    for label, v in VOICES.items():
        if args.only and label != args.only:
            continue
        for emo, instruct, _note in emotions:
            text = TEXTS.get(label, {}).get(emo) or "你终于回来啦……我还以为，你今天不会来了呢。"
            payload = {
                "text": text,
                "lang": "zh",
                "voice": {"id": v["id"], "ref_audio": v["ref"], "speed": 1.0},
                "instruct": instruct,
                "rate": 1.0,
            }
            if abs(args.emo_alpha - 1.0) > 1e-9:
                payload["emo_alpha"] = max(0.0, min(1.0, args.emo_alpha))
            t0 = time.time()
            try:
                raw, headers = say(args.url, payload)
            except Exception as e:  # noqa: BLE001
                print(f"[FAIL] {label} {emo}: {e}", flush=True)
                results.append({"voice": label, "emotion": emo, "ok": False, "error": str(e)})
                continue
            wall = time.time() - t0
            sr, dur = wav_info(raw)
            fp = out_dir / f"{label}_{emo}{args.suffix}.wav"
            fp.write_bytes(raw)
            rec = {
                "voice": label, "emotion": emo, "text": text, "instruct": instruct, "ok": True,
                "file": str(fp), "bytes": len(raw), "sr": sr, "audio_sec": round(dur, 2),
                "wall_sec": round(wall, 2), "rtf": round(wall / dur, 2) if dur else None,
            }
            results.append(rec)
            print(f"[ok] {fp.name}: {len(raw)} bytes, sr={sr}, audio={dur:.2f}s, wall={wall:.1f}s, rtf={rec['rtf']}", flush=True)

    (out_dir / "results.json").write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
    ok = sum(1 for r in results if r.get("ok"))
    print(f"done: {ok}/{len(results)} saved to {out_dir}", flush=True)
    if ok == 0:
        sys.exit(1)


if __name__ == "__main__":
    main()
