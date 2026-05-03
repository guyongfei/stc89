#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""本地静态页 + SDCC 编译 API。需已安装 SDCC 并在 PATH 中可执行 sdcc。"""

from __future__ import annotations

import json
import mimetypes
import os
import subprocess
import sys
import tempfile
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


def run_sdcc(source: str) -> tuple[bool, str, str]:
    """返回 (ok, hex_content_or_empty, stderr_combined)."""
    with tempfile.TemporaryDirectory(prefix="sdcc_web_") as tmp:
        c_path = os.path.join(tmp, "main.c")
        with open(c_path, "w", encoding="utf-8", newline="\n") as f:
            f.write(source)
        cmd = [
            "sdcc",
            "-mmcs51",
            "--model-small",
            "--out-fmt-ihx",
            c_path,
        ]
        try:
            proc = subprocess.run(
                cmd,
                cwd=tmp,
                capture_output=True,
                text=True,
                timeout=60,
            )
        except FileNotFoundError:
            return False, "", "未找到 sdcc，请先安装 SDCC 并加入 PATH。\nhttps://sdcc.sourceforge.net/"
        except subprocess.TimeoutExpired:
            return False, "", "sdcc 执行超时。"

        err = (proc.stderr or "") + (proc.stdout or "")
        ihx = os.path.join(tmp, "main.ihx")
        if proc.returncode != 0 or not os.path.isfile(ihx):
            return False, "", err.strip() or f"sdcc 退出码 {proc.returncode}"

        with open(ihx, encoding="utf-8", errors="replace") as f:
            hex_text = f.read()
        return True, hex_text, err.strip()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt: str, *args) -> None:
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    def _send_json(self, code: int, obj: dict) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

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
        if urlparse(self.path).path != "/api/compile":
            self.send_error(404)
            return
        length = int(self.headers.get("Content-Length", "0") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            payload = json.loads(raw.decode("utf-8"))
        except json.JSONDecodeError:
            self._send_json(400, {"ok": False, "error": "invalid JSON"})
            return
        source = payload.get("source", "")
        if not isinstance(source, str):
            self._send_json(400, {"ok": False, "error": "source must be string"})
            return

        ok, hex_text, stderr = run_sdcc(source)
        if ok:
            self._send_json(200, {"ok": True, "hex": hex_text, "stderr": stderr})
        else:
            self._send_json(200, {"ok": False, "stderr": stderr})


def main() -> int:
    host = "127.0.0.1"
    port = 8765
    httpd = HTTPServer((host, port), Handler)
    print("web-sdcc %s  http://%s:%s/" % (APP_VERSION, host, port))
    print("按 Ctrl+C 结束。需本机已安装 sdcc。")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n已退出。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
