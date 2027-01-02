"""Local preview server that mirrors the GitHub Pages layout:

  /n30/markets/*   -> site/            (the app, deployed into the NWimmy/n30 repo under markets/)
  /n30-live/*      -> out/live/        (intraday snapshot, NWimmy/n30-live Pages site)
  /n30-markets/*   -> out/data/        (nightly data, NWimmy/n30-markets Pages site)

Usage: python dev_serve.py [port] [--live-data]   then open http://localhost:8030/n30/markets/
  --live-data  serve the local site/ but fetch /n30-live/ and /n30-markets/ from the published
               sites (handy for testing page changes against the full real dataset).
"""
import http.server
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent
MOUNTS = [("/n30/markets/", ROOT / "site"), ("/n30-live/", ROOT / "out" / "live"), ("/n30-markets/", ROOT / "out" / "data")]


LIVE_DATA = "--live-data" in sys.argv
REMOTE = "https://nwimmy.github.io"


class Handler(http.server.SimpleHTTPRequestHandler):
    def do_GET(self):
        if LIVE_DATA and (self.path.startswith("/n30-live/") or self.path.startswith("/n30-markets/")):
            try:
                with urllib.request.urlopen(REMOTE + self.path, timeout=30) as r:
                    body = r.read()
                self.send_response(200)
                self.send_header("Content-Type", r.headers.get("Content-Type", "application/json"))
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            except urllib.error.HTTPError as e:
                self.send_error(e.code)
            except Exception:
                self.send_error(502)
            return
        super().do_GET()

    def translate_path(self, path):
        path = path.split("?", 1)[0].split("#", 1)[0]
        for prefix, base in MOUNTS:
            if path.startswith(prefix):
                rel = path[len(prefix):] or "index.html"
                p = (base / rel).resolve()
                if base.resolve() in p.parents or p == base.resolve():
                    return str(p)
        if path in ("/", "/n30/", "/n30"):
            return str(ROOT / "site" / "index.html")
        return str(ROOT / "__missing__")

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_message(self, *a):
        pass


if __name__ == "__main__":
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    port = int(args[0]) if args else 8030
    print(f"http://localhost:{port}/n30/markets/")
    http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
