#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""本地静态页。STC89 擦除与烧写在浏览器里通过 Web Serial 完成。"""

from __future__ import annotations

import mimetypes
import os
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlparse


ROOT = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(ROOT)
INDEX = os.path.join(ROOT, "index.html")
_VERSION_FILE = os.path.join(REPO_ROOT, "version.txt")


def read_repo_version() -> str:
    try:
        with open(_VERSION_FILE, encoding="utf-8") as f:
            v = f.read().strip()
        return v if v else "0.0.0"
    except OSError:
        return "dev"


APP_VERSION = read_repo_version()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt: str, *args) -> None:
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    def do_GET(self) -> None:
        path = urlparse(self.path).path
        if path in ("/", "/index.html"):
            if not os.path.isfile(INDEX):
                self.send_error(404, "index.html missing")
                return
            raw = open(INDEX, "r", encoding="utf-8").read()
            html = raw.replace("__WEB_SDCC_VERSION__", APP_VERSION)
            data = html.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        name = path.lstrip("/").replace("\\", "/")
        if "/" in name or not name or name in (".", ".."):
            self.send_error(404)
            return
        root_real = os.path.realpath(ROOT)
        fs_path = os.path.realpath(os.path.join(ROOT, name))
        try:
            if os.path.commonpath([root_real, fs_path]) != root_real:
                self.send_error(404)
                return
        except ValueError:
            self.send_error(404)
            return
        if not os.path.isfile(fs_path):
            self.send_error(404)
            return
        mime, _ = mimetypes.guess_type(fs_path)
        if not mime:
            mime = "application/octet-stream"
        data = open(fs_path, "rb").read()
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self) -> None:
        self.send_error(404)

def main() -> int:
    host = "127.0.0.1"
    port = 8765
    httpd = HTTPServer((host, port), Handler)
    print("web-sdcc %s  http://%s:%s/" % (APP_VERSION, host, port))
    print("按 Ctrl+C 结束。烧写在浏览器里完成，无需 SDCC。")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n已退出。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
