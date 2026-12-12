# -*- coding: utf-8 -*-
"""T-33 embedding 对标：OpenAI 兼容 /embeddings 服务 + 纯向量路（vector-only）评测。

serve 模式（给 nova-core 的远端向量模型路径供数，产品同一条 ureq 调用面）：
    python verify/t33-embed-server.py serve            # 127.0.0.1:18187
模型名 → 文件：
    bge-small-zh-v1.5-fp32       FP32 同模型未量化（CLS 池化）
    multilingual-e5-small        e5 small INT8（mean 池化；Nova 远端路径不发前缀）
    local/bge-small-zh-v1.5-int8 内置 INT8（CLS 池化；仅供 python 侧评测）

eval 模式（纯向量路 hit@k/MRR + INT8 保真校验，读评测库 .nova/index.db）：
    python verify/t33-embed-server.py eval <vault> <queries.json>
    # queries.json 取混合检索产物 verify/run-t33-1212/results/local.json（复用同一评测集，免双份维护）
    # 产出 verify/run-t33-1212/results/vector-{int8,fp32,e5prefix,e5noprefix}.json + fidelity-int8.json
"""
import json
import os
import sqlite3
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

TEMP = Path.home() / "AppData/Local/Temp/navo-target-t33-1212"
MODELS = TEMP / "models"
RESULTS = Path(__file__).resolve().parent / "run-t33-1212" / "results"
PORT = 18187
BGE_TOKENIZER = MODELS / "bge-small-zh-v1.5-tokenizer.json"
E5_TOKENIZER = MODELS / "e5-tokenizer.json"
MAX_TOKENS = 512  # 与 app/src-tauri/src/ai/local.rs MAX_TOKENS 同值

# model 名 → (onnx 文件, tokenizer, 池化, 查询前缀)
MODELS_MAP = {
    "bge-small-zh-v1.5-fp32": (MODELS / "bge-small-zh-v1.5-fp32.onnx", BGE_TOKENIZER, "cls", ""),
    "multilingual-e5-small": (MODELS / "e5-small-quantized.onnx", E5_TOKENIZER, "mean", ""),
    "local/bge-small-zh-v1.5-int8": (MODELS / "bge-small-zh-v1.5-int8.onnx", BGE_TOKENIZER, "cls", ""),
}

_LOCK = threading.Lock()
_ENGINES: dict[str, dict] = {}

def load(name: str) -> dict:
    if name in _ENGINES:
        return _ENGINES[name]
    path, tok_path, pooling, prefix = MODELS_MAP[name]
    tok = Tokenizer.from_file(str(tok_path))
    tok.enable_truncation(max_length=MAX_TOKENS)
    tok.enable_padding()
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = max(2, (os.cpu_count() or 4) - 2)
    sess = ort.InferenceSession(str(path), opts, providers=["CPUExecutionProvider"])
    has_types = any(i.name == "token_type_ids" for i in sess.get_inputs())
    eng = {"sess": sess, "tok": tok, "pooling": pooling, "prefix": prefix, "has_types": has_types}
    _ENGINES[name] = eng
    return eng


def embed(name: str, texts: list[str]) -> list[list[float]]:
    out: list[list[float]] = []
    with _LOCK:  # 推理串行，与产品内置路径（互斥锁限并发）同语义
        eng = load(name)
        for i in range(0, len(texts), 16):  # 与 provider.rs EMBED_BATCH 同值：控住注意力矩阵的峰值内存
            batch = [(eng["prefix"] + t) for t in texts[i:i + 16]]
            encs = eng["tok"].encode_batch(batch)
            if not encs or not encs[0].ids:
                raise ValueError("分词器没有产出任何 token")
            ids = np.asarray([e.ids for e in encs], dtype=np.int64)
            mask = np.asarray([e.attention_mask for e in encs], dtype=np.int64)
            feed = {"input_ids": ids, "attention_mask": mask}
            if eng["has_types"]:
                feed["token_type_ids"] = np.zeros_like(ids)
            res = eng["sess"].run(["last_hidden_state"], feed)[0]  # [b, s, d]
            if eng["pooling"] == "cls":  # BGE 官方用法：[CLS] 向量 L2 归一化（local.rs 同款）
                vecs = res[:, 0, :]
            else:  # e5：mask 平均池化 + L2 归一化
                m = mask[:, :, None].astype(np.float32)
                vecs = (res * m).sum(axis=1) / np.clip(m.sum(axis=1), 1e-9, None)
            norms = np.linalg.norm(vecs, axis=1, keepdims=True)
            norms[norms == 0] = 1.0
            out.extend((vecs / norms).tolist())
    return out


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        if not self.path.endswith("/embeddings"):
            self.send_error(404)
            return
        n = int(self.headers.get("Content-Length", 0))
        req = json.loads(self.rfile.read(n) or b"{}")
        texts = req.get("input") or []
        if isinstance(texts, str):
            texts = [texts]
        try:
            vecs = embed(req.get("model", ""), [str(t) for t in texts])
            body = json.dumps({"data": [{"index": i, "embedding": v} for i, v in enumerate(vecs)]}).encode()
        except Exception as e:  # noqa: BLE001 —— 端点把异常如实回给调用方
            body = json.dumps({"error": {"message": str(e)}}).encode()
            self.send_response(500)
        else:
            self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        body = json.dumps({"data": [{"id": m} for m in MODELS_MAP]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):  # 静音：stdout 只承载评测结论
        pass


# ---------- eval：纯向量路指标 ----------
def cosine_matrix(q: np.ndarray, m: np.ndarray) -> np.ndarray:
    return m @ q  # 双侧已 L2 归一化


def eval_vectors(vault: Path, queries_file: Path) -> None:
    RESULTS.mkdir(parents=True, exist_ok=True)
    db_path = vault / ".nova" / "index.db"
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    chunks = conn.execute("SELECT chunk_id, doc_path, heading_path, text FROM chunks").fetchall()
    print(f"chunks: {len(chunks)}")
    src = json.loads(queries_file.read_text(encoding="utf-8"))
    queries = src["queries"]
    # 与生产管线同构造：送去向量化的是「标题路径\n正文」（ai::pending_batch 的约定）
    texts = [f"{c[2]}\n{c[3]}" for c in chunks]
    doc_paths = [c[1].replace("\\", "/") for c in chunks]
    chunk_ids = [c[0] for c in chunks]
    q_texts = [q["q"] for q in queries]

    configs = [
        ("vector-int8", "local/bge-small-zh-v1.5-int8", "", "内置 INT8，纯向量路"),
        ("vector-fp32", "bge-small-zh-v1.5-fp32", "", "FP32 同模型，纯向量路"),
        ("vector-e5prefix", "multilingual-e5-small", "official", "e5 官方前缀（query:/passage:），纯向量路"),
        ("vector-e5noprefix", "multilingual-e5-small", "none", "e5 无前缀（Nova 远端路径现状），纯向量路"),
    ]
    for out_name, model, e5_mode, label in configs:
        if e5_mode == "official":
            passage = ["passage: " + t for t in texts]
            q_texts_use = ["query: " + t for t in q_texts]
        else:
            passage = texts
            q_texts_use = q_texts
        mat = np.asarray(embed(model, passage), dtype=np.float32)
        qmat = np.asarray(embed(model, q_texts_use), dtype=np.float32)
        for qi, q in enumerate(queries):
            sims = cosine_matrix(qmat[qi], mat)
            order = np.argsort(-sims)[:10]
            seen: list[str] = []
            for idx in order:
                p = doc_paths[idx]
                if p not in seen:
                    seen.append(p)
            q["hits"] = [{"path": p, "score": float(sims[order[0]])} for p in seen]
        out = {"model": out_name, "label": f"{label}（{model}）", "pipeline": "vector-only（python 复算，Cosine Top-K）", "queries": queries}
        (RESULTS / f"{out_name}.json").write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"→ {out_name}.json")

    # INT8 保真校验：sidecar 内置推理落库的向量 vs python 复算，逐片余弦
    blobs = conn.execute(
        "SELECT chunk_id, vec FROM chunk_vectors WHERE model = ?", ("local/bge-small-zh-v1.5-int8",)
    ).fetchall()
    if not blobs:
        print("fidelity: 库内还没有内置模型向量（先跑 --model local 混合检索批）")
        return
    by_id = dict(zip(chunk_ids, texts))
    rows = [(cid, np.frombuffer(blob, dtype="<f4")) for cid, blob in blobs if cid in by_id]
    py = np.asarray(embed("local/bge-small-zh-v1.5-int8", [by_id[cid] for cid, _ in rows]), dtype=np.float32)
    sidecar = np.stack([v for _, v in rows])
    sims = np.einsum("ij,ij->i", py, sidecar) / (np.linalg.norm(py, axis=1) * np.linalg.norm(sidecar, axis=1))
    out = {"n": len(rows), "mean_cosine": float(sims.mean()), "min_cosine": float(sims.min()), "max_cosine": float(sims.max())}
    (RESULTS / "fidelity-int8.json").write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"fidelity int8 vs sidecar: n={out['n']} mean={out['mean_cosine']:.4f} min={out['min_cosine']:.4f}")


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "serve":
        print(f"t33 embed server on 127.0.0.1:{PORT}（{', '.join(MODELS_MAP)}）")
        ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
    elif len(sys.argv) > 1 and sys.argv[1] == "eval":
        eval_vectors(Path(sys.argv[2]), Path(sys.argv[3]))
    else:
        print(__doc__)
        sys.exit(2)
