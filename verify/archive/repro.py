"""T-123 instrumented headless repro: drive nova-core sidecar line protocol against a fresh :8789 server.

Phases: server up -> sidecar up -> open_vault -> register/login -> state -> hash -> push -> blob_put_file.
Every request logged with timestamp; any response timeout is THE isolation point.
"""
import json, os, subprocess, sys, time, pathlib, threading

ROOT = pathlib.Path(os.environ.get("T123_DIR", "D:/navo-target-t123-1215"))
HOME = ROOT / "home"; SRV = ROOT / "server"; VAULT = ROOT / "vault"
LOGS = ROOT / "logs"
for d in (HOME, SRV, VAULT, LOGS):
    d.mkdir(parents=True, exist_ok=True)

CORE = "D:/Projects/2070/nova/app/src-tauri/target/debug/nova-core.exe"
SRVEXE = "D:/Projects/2070/nova-private/nova-server/target/release/navo-server.exe"
PORT = "8789"

def log(msg):
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)

# ---- fixture vault ----
(VAULT / "a.md").write_text("# alpha\n[[beta]]\n", encoding="utf-8")
(VAULT / "pic.png").write_bytes(bytes(range(256)) * 4)  # 1KB binary

# ---- server ----
srvlog = open(LOGS / "server.log", "w", encoding="utf-8")
srv = subprocess.Popen(
    [SRVEXE],
    env={**os.environ, "PORT": PORT, "HOST": "127.0.0.1",
         "DATABASE_URL": "postgres://navo:navo@127.0.0.1:5433/navo", "JWT_SECRET": "t123-dev-secret",
         "SYNC_BLOB_DIR": str(SRV / "blobs"),
         "ACCESS_TOKEN_MINUTES": "5", "RUST_LOG": "info"},
    stdout=srvlog, stderr=subprocess.STDOUT,
)
log(f"server pid={srv.pid}")
base = f"http://127.0.0.1:{PORT}"
deadline = time.time() + 20
import urllib.request
while time.time() < deadline:
    try:
        with urllib.request.urlopen(f"{base}/v1/health", timeout=2) as r:
            if b"ok" in r.read():
                log("server healthy"); break
    except Exception:
        time.sleep(0.5)
else:
    log("SERVER FAILED TO START"); sys.exit(2)

# ---- sidecar ----
env = {**os.environ, "NOVA_HOME": str(HOME)}
sc = subprocess.Popen([CORE], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                      stderr=open(LOGS / "sidecar.err", "w"), env=env)
log(f"sidecar pid={sc.pid}")

responses = {}
def reader():
    for raw in sc.stdout:
        line = raw.decode("utf-8", "replace").strip()
        if not line:
            continue
        try:
            v = json.loads(line)
        except Exception:
            log(f"NOTIFY {line[:120]}"); continue
        rid = v.get("id")
        if rid is not None:
            responses[rid] = v
            log(f"RESP id={rid} ok={not v.get('error')} {json.dumps(v.get('result') or v.get('error'))[:160]}")
        else:
            log(f"EVENT {json.dumps(v)[:160]}")

threading.Thread(target=reader, daemon=True).start()

_seq = 0
def call(method, params, timeout=20):
    global _seq
    _seq += 1
    rid = f"r{_seq}"
    t0 = time.time()
    log(f"REQ  id={rid} {method} {json.dumps(params)[:140]}")
    sc.stdin.write((json.dumps({"id": rid, "method": method, "params": params}) + "\n").encode())
    sc.stdin.flush()
    end = time.time() + timeout
    while rid not in responses:
        if time.time() > end:
            log(f"!!!! TIMEOUT id={rid} {method} after {timeout}s — ISOLATION POINT")
            return {"__timeout": True, "method": method}
        if sc.poll() is not None:
            log(f"!!!! SIDECAR EXITED code={sc.returncode} while waiting {method}")
            return {"__dead": True, "method": method}
        time.sleep(0.05)
    dt = time.time() - t0
    v = responses[rid]
    log(f"     done in {dt:.2f}s")
    return v

def show(r, n=200):
    if '__timeout' in r or '__dead' in r:
        return str(r)
    return json.dumps(r.get('result') if r.get('err') is None else r.get('err'))[:n]

# phases
log("== __grant_open =="); r = call("__grant_open", {"root": str(VAULT)}); log("grant -> " + show(r))
log("== open_vault ==");  r = call("open_vault", {"root": str(VAULT)}); log("open_vault -> " + show(r))
log("== account_register =="); r = call("account_register", {"email": "t123a@test.local", "password": "T123-passw0rd!"}); log("register -> " + show(r))
log("== account_login =="); r = call("account_login", {"email": "t123a@test.local", "password": "T123-passw0rd!"}); log("login -> " + show(r))
log("== cloud_sync_state =="); r = call("cloud_sync_state", {"root": str(VAULT)}, timeout=25); log("state -> " + show(r, 300))
log("== cloud_file_hash a.md =="); r = call("cloud_file_hash", {"root": str(VAULT), "path": "a.md"}, timeout=25)
h_md = (r.get("result") or {}).get("hash") if isinstance(r.get("result"), dict) else None
log("== cloud_file_hash pic.png =="); r = call("cloud_file_hash", {"root": str(VAULT), "path": "pic.png"}, timeout=25)
h_png = (r.get("result") or {}).get("hash") if isinstance(r.get("result"), dict) else None
log(f"hashes md={h_md} png={h_png}")

if h_md:
    log("== cloud_sync_push ==")
    revs = [{"path": "a.md", "op": "put", "base_revision": 0, "content_hash": h_md, "size_bytes": (VAULT/'a.md').stat().st_size, "blob_id": h_md, "content": (VAULT/'a.md').read_text(encoding='utf-8')}]
    r = call("cloud_sync_push", {"root": str(VAULT), "revisions": revs, "idempotency_key": f"t123-{int(time.time())}"}, timeout=40)
    log("push -> " + show(r, 400))
if h_png:
    log("== cloud_blob_put_file ==")
    r = call("cloud_blob_put_file", {"root": str(VAULT), "path": "pic.png", "blob_id": h_png}, timeout=40)
    log("blob_put_file -> " + show(r, 200))

log("== second round: state + push again (idempotent path) ==")
r = call("cloud_sync_state", {"root": str(VAULT)}, timeout=25)
if h_md:
    r = call("cloud_sync_push", {"root": str(VAULT), "revisions": [{"path": "a.md", "op": "put", "base_revision": 1, "content_hash": h_md, "size_bytes": (VAULT/'a.md').stat().st_size, "blob_id": h_md, "content": (VAULT/'a.md').read_text(encoding='utf-8')}], "idempotency_key": f"t123b-{int(time.time())}"}, timeout=40)
    log("push2 -> " + show(r, 400))

log("REPRO COMPLETE — no isolation point hit" if not any('__timeout' in str(v) for v in responses.values()) else "ISOLATED — see !!!! lines")
sc.kill(); srv.kill()
