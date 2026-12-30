#!/usr/bin/env python3
"""
Deadlock Death Map — Local static server + optional CORS proxy & disk cache.

Run with:
    python server.py
Then open http://127.0.0.1:8765 in your browser.
"""

from __future__ import annotations

import argparse
import hashlib
import http.server
import json
import os
import socketserver
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent
CACHE_DIR = ROOT_DIR / ".cache"

ALLOWED_PROXY_HOSTS = {
    "api": "https://api.deadlock-api.com",
    "assets": "https://assets.deadlock-api.com",
}

USER_AGENT = "DeadlockDeathMap/1.0 (local-tool)"


def cache_path_for(url: str) -> Path:
    digest = hashlib.sha256(url.encode("utf-8")).hexdigest()
    return CACHE_DIR / f"{digest}.json"


def is_immutable_match_metadata(target: str, path: str) -> bool:
    # Individual match metadata payloads are immutable once stored.
    return target == "api" and path.startswith("/v1/matches/") and path.endswith("/metadata")


class DeadlockMapHandler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".webp": "image/webp",
        ".svg": "image/svg+xml",
    }

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT_DIR), **kwargs)

    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def do_GET(self):
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path == "/health":
            self._send_json(200, {"ok": True, "proxy": True})
            return

        if parsed.path.startswith("/proxy/"):
            self._handle_proxy(parsed)
            return

        super().do_GET()

    def _send_json(self, status: int, payload: object, extra_headers: dict[str, str] | None = None):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _handle_proxy(self, parsed: urllib.parse.SplitResult):
        # Expected: /proxy/<api|assets>/<rest-of-path>?<query>
        parts = parsed.path.split("/", 3)
        if len(parts) < 4 or parts[2] not in ALLOWED_PROXY_HOSTS:
            self._send_json(400, {"error": "Invalid proxy target. Use /proxy/api/... or /proxy/assets/..."})
            return

        target = parts[2]
        upstream_path = "/" + parts[3]
        upstream_url = ALLOWED_PROXY_HOSTS[target] + upstream_path
        if parsed.query:
            upstream_url += "?" + parsed.query

        use_disk_cache = is_immutable_match_metadata(target, upstream_path)
        cpath = cache_path_for(upstream_url) if use_disk_cache else None

        if cpath and cpath.exists():
            try:
                data = cpath.read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("X-Local-Cache", "HIT")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
            except OSError:
                pass

        req = urllib.request.Request(
            upstream_url,
            headers={
                "User-Agent": USER_AGENT,
                "Accept": "application/json, image/*, */*",
            },
        )

        try:
            with urllib.request.urlopen(req, timeout=25) as resp:
                data = resp.read()
                content_type = resp.headers.get("Content-Type", "application/octet-stream")
                status = resp.status

                if cpath and status == 200 and data:
                    try:
                        CACHE_DIR.mkdir(parents=True, exist_ok=True)
                        cpath.write_bytes(data)
                    except OSError:
                        pass

                self.send_response(status)
                self.send_header("Content-Type", content_type)
                self.send_header("X-Local-Cache", "MISS")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        except urllib.error.HTTPError as exc:
            err_body = exc.read()
            self.send_response(exc.code)
            self.send_header("Content-Type", exc.headers.get("Content-Type", "application/json"))
            retry_after = exc.headers.get("Retry-After")
            if retry_after:
                self.send_header("Retry-After", retry_after)
            self.send_header("Content-Length", str(len(err_body)))
            self.end_headers()
            self.wfile.write(err_body)
        except Exception as exc:
            self._send_json(502, {"error": f"Upstream request failed: {exc}"})

    def log_message(self, format: str, *args):
        # Keep console output clean; only log errors or proxy issues.
        if args and len(args) >= 2 and str(args[1]).startswith(("4", "5")):
            super().log_message(format, *args)


class ThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    parser = argparse.ArgumentParser(description="Run Deadlock Death Map local web app.")
    parser.add_argument("--host", default="127.0.0.1", help="Bind address (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8765, help="Port number (default: 8765)")
    args = parser.parse_args()

    server = ThreadingHTTPServer((args.host, args.port), DeadlockMapHandler)
    url = f"http://{args.host}:{args.port}"
    print(f"Deadlock Death Map running at {url}")
    print("Press Ctrl+C to stop.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down...")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
