#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""鲸小汐核心 · 本地嵌入服务（bge-small-zh-v1.5）。

只监听回环地址，提供 OpenAI 兼容的 /v1/embeddings：
  POST /v1/embeddings  {"input": "文本" | ["文本1", ...], "model": "..."}
    -> {"object":"list","data":[{"object":"embedding","index":0,"embedding":[...512]}], ...}
  GET /health -> {"ok":true,"model":...,"dim":512,...}

用法：
  python server.py --host 127.0.0.1 --port 8770 \
    --model-dir <dataDir>/state/embedding/models/bge-small-zh-v1.5
可选环境变量 EMBED_TOKEN 设置后要求 Authorization: Bearer <token>。
"""
import argparse
import os
import threading
import time

os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")

import torch
from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel
from transformers import AutoModel, AutoTokenizer
import uvicorn


def parse_args():
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8770)
    ap.add_argument("--model-dir", required=True)
    ap.add_argument("--model-name", default="bge-small-zh-v1.5")
    ap.add_argument("--max-length", type=int, default=512)
    ap.add_argument("--max-batch", type=int, default=128)
    ap.add_argument("--threads", type=int, default=4)
    return ap.parse_args()


ARGS = parse_args()
TOKEN = (os.environ.get("EMBED_TOKEN") or "").strip()
torch.set_num_threads(max(1, int(ARGS.threads)))

_TOKENIZER = AutoTokenizer.from_pretrained(ARGS.model_dir, local_files_only=True)
_MODEL = AutoModel.from_pretrained(ARGS.model_dir, local_files_only=True).to("cpu").eval()
_DIM = int(getattr(_MODEL.config, "hidden_size", 512) or 512)
_LOCK = threading.Lock()
_LOADED_AT = time.time()
_MODEL_ID = os.path.basename(os.path.normpath(ARGS.model_dir))


def encode(texts):
    """BGE 中文小模型：取 [CLS] 表示并做 L2 归一化（与 sentence-transformers 默认一致）。"""
    with _LOCK:
        with torch.inference_mode():
            batch = _TOKENIZER(
                texts,
                padding=True,
                truncation=True,
                max_length=ARGS.max_length,
                return_tensors="pt",
            )
            out = _MODEL(**batch)
            vec = out.last_hidden_state[:, 0]
            vec = torch.nn.functional.normalize(vec, p=2, dim=1)
            return vec.to(torch.float32).cpu().tolist()


class EmbeddingsRequest(BaseModel):
    input: object = None
    model: str | None = None


app = FastAPI(title="whale-core embedding")


@app.get("/health")
def health():
    return {
        "ok": True,
        "model": ARGS.model_name,
        "modelDir": _MODEL_ID,
        "dim": _DIM,
        "device": "cpu",
        "pid": os.getpid(),
        "loadedAt": _LOADED_AT,
        "auth": bool(TOKEN),
    }


@app.post("/v1/embeddings")
def embeddings(req: EmbeddingsRequest, authorization: str | None = Header(default=None)):
    if TOKEN and authorization != "Bearer " + TOKEN:
        raise HTTPException(status_code=401, detail="unauthorized")
    raw = req.input
    if isinstance(raw, str):
        texts = [raw]
    elif isinstance(raw, list):
        texts = raw
    else:
        raise HTTPException(status_code=400, detail="input must be a string or a list of strings")
    if not texts:
        raise HTTPException(status_code=400, detail="input is empty")
    if len(texts) > ARGS.max_batch:
        raise HTTPException(status_code=400, detail="batch too large (max %d)" % ARGS.max_batch)
    cleaned = []
    for it in texts:
        if not isinstance(it, str) or not it.strip():
            raise HTTPException(status_code=400, detail="input items must be non-empty strings")
        cleaned.append(it[:4000])
    try:
        vectors = encode(cleaned)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=500, detail="encode failed: %s" % str(exc)[:200]) from exc
    data = [
        {"object": "embedding", "index": i, "embedding": v}
        for i, v in enumerate(vectors)
    ]
    return {
        "object": "list",
        "data": data,
        "model": req.model or ARGS.model_name,
        "usage": {"prompt_tokens": 0, "total_tokens": 0},
    }


if __name__ == "__main__":
    print("[embedding] model=%s dim=%d cpu threads=%d listening on %s:%d" % (
        ARGS.model_name, _DIM, ARGS.threads, ARGS.host, ARGS.port), flush=True)
    uvicorn.run(app, host=ARGS.host, port=int(ARGS.port), log_level="warning", access_log=False)
