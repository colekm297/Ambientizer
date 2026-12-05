"""Grow state sync: one JSON file on the Mac shared by every device (phone, computer, renders).
GET returns it ({} if none); PUT replaces it when its updatedAt is newer (or it is the first seed)."""
import json, os, threading
_lock = threading.Lock()
MAX = 1_500_000

def path(data_dir):
    os.makedirs(data_dir, exist_ok=True)
    return os.path.join(data_dir, "state.json")

def read(data_dir):
    try:
        with open(path(data_dir)) as f: return json.load(f)
    except (OSError, ValueError): return {}

def handle(h, data_dir):
    """Serve /api/grow/state on handler h. Returns True if handled."""
    if h.path.split("?")[0] != "/api/grow/state": return False
    if h.client_address[0] not in ("127.0.0.1", "::1"): h.send_error(404); return True
    if h.command == "GET":
        out, code = read(data_dir), 200
    else:
        n = int(h.headers.get("Content-Length", 0))
        if n > MAX: h.send_error(413); return True
        try:
            body = json.loads(h.rfile.read(n) or b"{}")
            at = float(body["updatedAt"]); assert isinstance(body.get("data"), dict)
        except (ValueError, KeyError, TypeError, AssertionError):
            h.send_error(400); return True
        with _lock:
            cur = read(data_dir)
            if not cur or at > float(cur.get("updatedAt", 0)) or body.get("force"):
                p = path(data_dir); tmp = p + ".tmp"
                with open(tmp, "w") as f: json.dump({"updatedAt": at, "seed": bool(body.get("seed")), "device": str(body.get("device", ""))[:40], "data": body["data"]}, f)
                os.replace(tmp, p)
                out, code = {"ok": True}, 200
            else:
                out, code = {"ok": False, "newer": cur}, 409
    data = json.dumps(out).encode()
    h.send_response(code); h.send_header("Content-Type", "application/json"); h.send_header("Cache-Control", "no-store")
    h.send_header("Content-Length", str(len(data))); h.end_headers(); h.wfile.write(data)
    return True
