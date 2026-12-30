"""Local preview server that mirrors the GitHub Pages layout:

  /n30/markets/*   -> site/            (the app, deployed into the NWimmy/n30 repo under markets/)
  /n30-live/*      -> out/live/        (intraday snapshot, NWimmy/n30-live Pages site)
  /n30-markets/*   -> out/data/        (nightly data, NWimmy/n30-markets Pages site)

Usage: python dev_serve.py [port]   then open http://localhost:8030/n30/markets/
"""
import http.server
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
MOUNTS = [("/n30/markets/", ROOT / "site"), ("/n30-live/", ROOT / "out" / "live"), ("/n30-markets/", ROOT / "out" / "data")]


class Handler(http.server.SimpleHTTPRequestHandler):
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
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8030
    print(f"http://localhost:{port}/n30/markets/")
    http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
