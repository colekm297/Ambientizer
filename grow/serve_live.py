#!/usr/bin/env python3
"""Cole's copy of Grow: read-only static files from ./site, 127.0.0.1 only, no directory listing."""
import http.server, json, os, sys
# Scene's Ask endpoint lives in serve.py (shipped beside this file as scene_api.py); keys and spend log stay in the repo.
os.environ.setdefault("SCENE_REPO", os.path.expanduser("~/Projects/Ambientizer"))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from scene_api import scene_ask
import grow_sync
DATA = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data")
ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "site")

class H(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **k):
        super().__init__(*a, directory=ROOT, **k)
    def send_response(self, code, message=None):
        self.code = int(code)
        super().send_response(code, message)
    def end_headers(self):
        # a changed sound needs a new file name: these stay cached for 30 days
        fixed = getattr(self, "code", 0) in (200, 304) and self.path.split("?")[0].endswith((".flac", ".woff2"))
        self.send_header("Cache-Control", "private, max-age=2592000" if fixed else "no-cache")
        self.send_header("Accept-Ranges", "bytes")
        super().end_headers()
    def do_GET(self):
        if grow_sync.handle(self, DATA): return
        if "Range" in self.headers and self.ranged(): return
        super().do_GET()
    def ranged(self):
        # byte ranges, so iPhone Safari plays the video previews and long audio can seek (12-08)
        import re
        path = self.translate_path(self.path)
        m = re.fullmatch(r"bytes=(\d*)-(\d*)", self.headers["Range"].strip())
        if not m or not os.path.isfile(path) or (not m.group(1) and not m.group(2)): return False
        size = os.path.getsize(path)
        if m.group(1):
            a = int(m.group(1)); b = min(int(m.group(2)), size - 1) if m.group(2) else size - 1
        else:
            a = max(0, size - int(m.group(2))); b = size - 1
        if a >= size or a > b:
            self.send_response(416); self.send_header("Content-Range", f"bytes */{size}"); self.send_header("Content-Length", "0"); self.end_headers(); return True
        self.send_response(206)
        self.send_header("Content-Type", self.guess_type(path))
        self.send_header("Content-Range", f"bytes {a}-{b}/{size}")
        self.send_header("Content-Length", str(b - a + 1))
        self.send_header("Accept-Ranges", "bytes")
        self.end_headers()
        with open(path, "rb") as f:
            f.seek(a); left = b - a + 1
            while left > 0:
                chunk = f.read(min(65536, left))
                if not chunk: break
                try: self.wfile.write(chunk)
                except (BrokenPipeError, ConnectionResetError): break
                left -= len(chunk)
        return True
    def do_PUT(self):
        if not grow_sync.handle(self, DATA): self.send_error(404)
    def do_POST(self):
        if self.path.split("?")[0] != "/api/scene/ask" or self.client_address[0] not in ("127.0.0.1", "::1"):
            self.send_error(404); return
        n = int(self.headers.get("Content-Length", 0))
        if n > 120000: self.send_error(413); return
        try: code, out = scene_ask(json.loads(self.rfile.read(n) or b"{}"))
        except ValueError: code, out = 400, {"error": "Bad request."}
        data = json.dumps(out).encode()
        self.send_response(code); self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data)
    def list_directory(self, path):
        self.send_error(404)
    def log_message(self, *a): pass

H.extensions_map.update({".js": "text/javascript", ".flac": "audio/flac", ".svg": "image/svg+xml", ".woff2": "font/woff2"})
if __name__ == "__main__":
    http.server.ThreadingHTTPServer(("127.0.0.1", int(os.environ.get("GROW_PORT", 5070))), H).serve_forever()
