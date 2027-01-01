#!/usr/bin/env python3
"""Real-browser qualification harness for the Dioxus Canicode web renderer.

Invocation:
    python3 crates/canicode-web/tests/browser.py DIST IP1 IP2

`DIST` is a built static web distribution directory.  `IP1` and `IP2` are real
non-loopback LAN/VPN origins (bare IP/host or `http://host[:port]`).  The harness
starts the stdlib fixture server (`server.py`) on each origin, validates static
serving/compression/Ghostty assets, then drives real Linux Chromium and Firefox
through WebDriver (Firefox viewport emulation uses Python websockets >= 15)
and saves narrow/wide screenshots beside `DIST`.
"""

from __future__ import annotations

import base64
import gzip
import hashlib
import http.client
import ipaddress
import json
import os
import queue
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import urllib.parse
from pathlib import Path
from websockets.sync.client import connect

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))
import server as fixture  # noqa: E402  (local fixture module, not stdlib)

CREDENTIAL = fixture.DEFAULT_CREDENTIAL
GOLDEN_PATH = SCRIPT_DIR.parents[1] / "canicode-plan/tests/fixtures/26-thread-plan.txt"
REQUIRED_BINARIES = ("chromium", "firefox", "chromedriver", "geckodriver")
BROWSERS = ("chromium", "firefox")

KEYS = {
    "CTRL": "\ue009",
    "SHIFT": "\ue008",
    "ALT": "\ue00a",
    "ESC": "\ue00c",
    "ENTER": "\ue007",
    "TAB": "\ue004",
    "BACKSPACE": "\ue003",
}
W3C_ELEMENT_KEY = "element-6066-11e4-a52e-4f735466cecf"


class HarnessError(RuntimeError):
    pass


class WDError(HarnessError):
    def __init__(self, message: str, status: int | None = None, error: str | None = None):
        super().__init__(message)
        self.status = status
        self.error = error


class HttpReply:
    def __init__(self, status: int, headers: list[tuple[str, str]], body: bytes):
        self.status = status
        self.headers = headers
        self.body = body

    def header(self, name: str) -> str | None:
        target = name.lower()
        for key, value in self.headers:
            if key.lower() == target:
                return value
        return None

    def json(self):
        return json.loads(self.body.decode("utf-8"))


def http_request(
    host: str,
    port: int,
    method: str,
    path: str,
    headers: dict[str, str] | None = None,
    body: bytes | str | None = None,
    timeout: float = 15.0,
) -> HttpReply:
    connection = http.client.HTTPConnection(host, port, timeout=timeout)
    try:
        if isinstance(body, str):
            body = body.encode("utf-8")
        connection.request(method, path, body=body, headers=headers or {})
        response = connection.getresponse()
        data = response.read()
        return HttpReply(response.status, response.getheaders(), data)
    finally:
        connection.close()


def free_port(host: str, ipv6: bool) -> int:
    family = socket.AF_INET6 if ipv6 else socket.AF_INET
    with socket.socket(family, socket.SOCK_STREAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind((host, 0))
        return int(sock.getsockname()[1])


def parse_non_loopback_host(host: str) -> tuple[str, bool]:
    try:
        addr = ipaddress.ip_address(host)
    except ValueError:
        try:
            infos = socket.getaddrinfo(host, None, type=socket.SOCK_STREAM)
        except OSError as error:
            raise HarnessError(f"cannot resolve origin host {host!r}: {error}") from error
        addresses = []
        for info in infos:
            raw = info[4][0]
            try:
                addresses.append(ipaddress.ip_address(raw.split("%", 1)[0]))
            except ValueError:
                continue
        if not addresses:
            raise HarnessError(f"origin host {host!r} does not resolve to an IP address")
        if all(a.is_loopback or a.is_unspecified for a in addresses):
            raise HarnessError(f"origin host {host!r} resolves only to loopback/unspecified addresses")
        if any(a.version == 6 for a in addresses) and ":" in host:
            return host, True
        return host, False
    if addr.is_loopback or addr.is_unspecified:
        raise HarnessError(f"origin host {host!r} must not be loopback or unspecified")
    if addr.is_multicast or addr.is_link_local:
        raise HarnessError(f"origin host {host!r} must be a usable LAN/VPN address")
    return host, addr.version == 6


def parse_origin(spec: str) -> dict:
    spec = spec.strip()
    if not spec:
        raise HarnessError("origin must not be empty")
    if "://" not in spec:
        if ":" in spec and not (spec.startswith("[") and spec.endswith("]")):
            # Bare IPv6 literal.
            host_part = spec
            port = None
        elif spec.startswith("[") and spec.endswith("]"):
            host_part = spec[1:-1]
            port = None
        else:
            parsed_bare = urllib.parse.urlsplit("http://" + spec)
            host_part = parsed_bare.hostname
            port = parsed_bare.port
    else:
        parsed = urllib.parse.urlsplit(spec)
        if parsed.scheme != "http":
            raise HarnessError(f"origin {spec!r} must use http:// (fixture server is HTTP)")
        if parsed.username or parsed.password:
            raise HarnessError(f"origin {spec!r} must not contain credentials")
        if parsed.path not in ("", "/") or parsed.query or parsed.fragment:
            raise HarnessError(f"origin {spec!r} must be a bare origin (no path/query/fragment)")
        host_part = parsed.hostname
        port = parsed.port
    if not host_part:
        raise HarnessError(f"origin {spec!r} has no host")
    host, ipv6 = parse_non_loopback_host(host_part)
    explicit_port = port
    if explicit_port is None:
        explicit_port = free_port(host, ipv6) if "://" not in spec else 80
    if not (1 <= explicit_port <= 65535):
        raise HarnessError(f"origin {spec!r} has invalid port {explicit_port}")
    shown_host = f"[{host}]" if ipv6 else host
    origin = f"http://{shown_host}:{explicit_port}"
    return {
        "spec": spec,
        "host": host,
        "port": explicit_port,
        "ipv6": ipv6,
        "origin": origin,
        "authority": f"{shown_host}:{explicit_port}",
    }


class LineCollector:
    def __init__(self, stream):
        self.stream = stream
        self.lines: queue.Queue[str] = queue.Queue()
        self.all: list[str] = []
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.thread.start()

    def _run(self):
        try:
            for raw in iter(self.stream.readline, ""):
                if not raw:
                    break
                line = raw.rstrip("\r\n")
                self.all.append(line)
                self.lines.put(line)
        except Exception:
            pass

    def wait_for(self, prefix: str, timeout: float) -> str | None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            remaining = max(0.01, deadline - time.monotonic())
            try:
                line = self.lines.get(timeout=min(0.2, remaining))
            except queue.Empty:
                continue
            if line.startswith(prefix):
                return line
        return None


class FixtureServer:
    def __init__(self, origin_info: dict, dist: Path, brotli_path: str):
        self.origin_info = origin_info
        self.host = origin_info["host"]
        self.port = origin_info["port"]
        self.origin = origin_info["origin"]
        cmd = [
            sys.executable,
            "-u",
            str(SCRIPT_DIR / "server.py"),
            "--dist",
            str(dist),
            "--host",
            self.host,
            "--port",
            str(self.port),
            "--credential",
            CREDENTIAL,
            "--brotli",
            brotli_path,
        ]
        self.proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
        )
        self.stdout = LineCollector(self.proc.stdout)
        self.stderr = LineCollector(self.proc.stderr)
        ready_line = self.stdout.wait_for("CANICODE_FIXTURE_READY ", timeout=20.0)
        if ready_line is None:
            code = self.proc.poll()
            time.sleep(0.2)
            raise HarnessError(
                "fixture server did not become ready"
                f" (exit={code}); stdout={self.stdout.all[-5:]}; stderr={self.stderr.all[-8:]}"
            )
        try:
            ready = json.loads(ready_line[len("CANICODE_FIXTURE_READY "):])
        except Exception as error:
            raise HarnessError(f"invalid fixture ready line: {ready_line!r}: {error}") from error
        if int(ready.get("port", -1)) != self.port:
            raise HarnessError(f"fixture bound unexpected port: {ready}")
        self.ready = ready
        self.wait_health()

    def wait_health(self, timeout: float = 10.0) -> dict:
        deadline = time.monotonic() + timeout
        last = None
        while time.monotonic() < deadline:
            try:
                reply = http_request(self.host, self.port, "GET", "/__fixture/health", timeout=2.0)
                if reply.status == 200 and reply.json().get("ok"):
                    return reply.json()
                last = f"HTTP {reply.status}: {reply.body[:200]!r}"
            except Exception as error:
                last = f"{type(error).__name__}: {error}"
            time.sleep(0.05)
        raise HarnessError(f"fixture health check failed on {self.origin}: {last}")

    def status(self) -> dict:
        reply = http_request(self.host, self.port, "GET", "/__fixture/status", timeout=10.0)
        if reply.status != 200:
            raise HarnessError(f"fixture status failed: HTTP {reply.status}")
        return reply.json()

    def reset(self) -> None:
        reply = http_request(
            self.host, self.port, "POST", "/__fixture/reset", {"Content-Type": "application/json"}, b"{}"
        )
        if reply.status != 200:
            raise HarnessError(f"fixture reset failed: HTTP {reply.status} {reply.body[:200]!r}")

    def release_dispatch(self, index: int | None = None) -> dict:
        body = {} if index is None else {"index": index}
        reply = http_request(
            self.host,
            self.port,
            "POST",
            "/__fixture/release-dispatch",
            {"Content-Type": "application/json"},
            json.dumps(body).encode("utf-8"),
        )
        if reply.status != 200:
            raise HarnessError(f"release-dispatch failed: HTTP {reply.status} {reply.body[:200]!r}")
        return reply.json()

    def get(self, path: str, headers: dict[str, str] | None = None) -> HttpReply:
        return http_request(self.host, self.port, "GET", path, headers=headers, timeout=30.0)

    def stop(self) -> None:
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5.0)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                try:
                    self.proc.wait(timeout=3.0)
                except subprocess.TimeoutExpired:
                    pass
        for stream in (self.proc.stdout, self.proc.stderr):
            try:
                stream.close()
            except Exception:
                pass


class WebDriverClient:
    def __init__(self, port: int, host: str = "127.0.0.1"):
        self.host = host
        self.port = port
        self.session_id: str | None = None

    def request(self, method: str, path: str, body: dict | None = None, timeout: float = 60.0):
        headers = {"Accept": "application/json"}
        raw = None
        if body is not None:
            headers["Content-Type"] = "application/json; charset=utf-8"
            raw = json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        try:
            reply = http_request(self.host, self.port, method, path, headers=headers, body=raw, timeout=timeout)
        except Exception as error:
            raise WDError(f"WebDriver {method} {path} transport failure: {error}") from error
        try:
            parsed = json.loads(reply.body.decode("utf-8")) if reply.body else {}
        except Exception as error:
            raise WDError(f"WebDriver {method} {path} invalid JSON (HTTP {reply.status}): {reply.body[:300]!r}") from error
        if reply.status >= 400:
            value = parsed.get("value") if isinstance(parsed, dict) else None
            if isinstance(value, dict):
                err = str(value.get("error", f"HTTP {reply.status}"))
                msg = str(value.get("message", ""))
                raise WDError(f"{err}: {msg}", reply.status, err)
            raise WDError(f"HTTP {reply.status}: {parsed}", reply.status)
        if isinstance(parsed, dict) and "value" in parsed:
            value = parsed["value"]
            if isinstance(value, dict) and value.get("error"):
                err = str(value.get("error"))
                msg = str(value.get("message", ""))
                raise WDError(f"{err}: {msg}", reply.status, err)
            return value
        return parsed

    def new_session(self, capabilities: dict) -> tuple[str, dict]:
        value = self.request("POST", "/session", {"capabilities": {"alwaysMatch": capabilities}}, timeout=90.0)
        if not isinstance(value, dict):
            raise WDError(f"unexpected new-session response: {value!r}")
        sid = value.get("sessionId")
        if not sid:
            raise WDError(f"new-session response missing sessionId: {value!r}")
        self.session_id = sid
        return sid, value.get("capabilities", {})

    def delete_session(self) -> None:
        if self.session_id:
            try:
                self.request("DELETE", f"/session/{self.session_id}", timeout=15.0)
            except Exception:
                pass
            self.session_id = None

    def _sp(self, suffix: str) -> str:
        if not self.session_id:
            raise WDError("no active WebDriver session")
        return f"/session/{self.session_id}{suffix}"

    def navigate(self, url: str) -> None:
        self.request("POST", self._sp("/url"), {"url": url}, timeout=60.0)

    def refresh(self) -> None:
        self.request("POST", self._sp("/refresh"), {}, timeout=60.0)

    def execute(self, script: str, args: list | None = None, timeout: float = 60.0):
        return self.request(
            "POST",
            self._sp("/execute/sync"),
            {"script": script, "args": args or []},
            timeout=timeout,
        )

    def find(self, selector: str) -> str:
        value = self.request(
            "POST", self._sp("/element"), {"using": "css selector", "value": selector}, timeout=15.0
        )
        if isinstance(value, dict):
            eid = value.get(W3C_ELEMENT_KEY) or value.get("ELEMENT")
            if eid:
                return str(eid)
        raise WDError(f"element not found for selector {selector!r}")

    def find_all(self, selector: str) -> list[str]:
        value = self.request(
            "POST", self._sp("/elements"), {"using": "css selector", "value": selector}, timeout=15.0
        )
        if not isinstance(value, list):
            return []
        result = []
        for item in value:
            if isinstance(item, dict):
                eid = item.get(W3C_ELEMENT_KEY) or item.get("ELEMENT")
                if eid:
                    result.append(str(eid))
        return result

    def element_text(self, eid: str) -> str:
        return str(self.request("GET", self._sp(f"/element/{eid}/text")) or "")

    def click(self, eid: str) -> None:
        self.request("POST", self._sp(f"/element/{eid}/click"), {}, timeout=20.0)

    def send_keys(self, eid: str, text: str) -> None:
        self.request(
            "POST",
            self._sp(f"/element/{eid}/value"),
            {"text": text},
            timeout=30.0,
        )

    def actions(self, payload: dict) -> None:
        self.request("POST", self._sp("/actions"), payload, timeout=30.0)

    def clear_actions(self) -> None:
        if self.session_id:
            try:
                self.request("DELETE", self._sp("/actions"), timeout=10.0)
            except Exception:
                pass

    def screenshot(self) -> bytes:
        value = self.request("GET", self._sp("/screenshot"), timeout=30.0)
        if not isinstance(value, str):
            raise WDError("screenshot response was not a base64 string")
        try:
            return base64.b64decode(value, validate=True)
        except Exception as error:
            raise WDError(f"invalid screenshot base64: {error}") from error

    def window_rect(self) -> dict:
        return self.request("GET", self._sp("/window/rect"), timeout=10.0)

    def set_window_rect(self, width: int, height: int) -> None:
        self.request("POST", self._sp("/window/rect"), {"width": width, "height": height}, timeout=15.0)


class DriverProcess:
    def __init__(self, browser: str, binaries: dict[str, str], log_dir: Path):
        self.browser = browser
        self.log_path = log_dir / f"{browser}-driver.log"
        self.log_file = open(self.log_path, "w", encoding="utf-8")
        self.port = free_port("127.0.0.1", False)
        if browser == "chromium":
            cmd = [
                binaries["chromedriver"],
                f"--port={self.port}",
                "--bind-address=127.0.0.1",
                "--verbose",
            ]
        else:
            cmd = [
                binaries["geckodriver"],
                "--port",
                str(self.port),
                "--host",
                "127.0.0.1",
                "--log",
                "info",
            ]
        self.proc = subprocess.Popen(cmd, stdout=self.log_file, stderr=subprocess.STDOUT)
        deadline = time.monotonic() + 20.0
        last = None
        while time.monotonic() < deadline:
            if self.proc.poll() is not None:
                raise HarnessError(
                    f"{browser} driver exited early ({self.proc.returncode}): {self.log_tail()}"
                )
            try:
                reply = http_request("127.0.0.1", self.port, "GET", "/status", timeout=2.0)
                if reply.status == 200:
                    value = reply.json().get("value", {})
                    if value.get("ready", True):
                        self.client = WebDriverClient(self.port)
                        return
                last = f"HTTP {reply.status}"
            except Exception as error:
                last = f"{type(error).__name__}: {error}"
            time.sleep(0.1)
        self.stop()
        raise HarnessError(f"{browser} driver did not become ready: {last}; {self.log_tail()}")

    def log_tail(self, lines: int = 30) -> str:
        try:
            self.log_file.flush()
            text = self.log_path.read_text(encoding="utf-8", errors="replace")
            return "\n".join(text.splitlines()[-lines:])
        except Exception:
            return "<no driver log>"

    def stop(self) -> None:
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5.0)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                try:
                    self.proc.wait(timeout=3.0)
                except subprocess.TimeoutExpired:
                    pass
        try:
            self.log_file.close()
        except Exception:
            pass


def browser_capabilities(browser: str, binaries: dict[str, str]) -> dict:
    if browser == "chromium":
        return {
            "browserName": "chrome",
            "pageLoadStrategy": "normal",
            "goog:chromeOptions": {
                "binary": binaries["chromium"],
                "args": [
                    "--headless=new",
                    "--no-sandbox",
                    "--disable-dev-shm-usage",
                    "--no-proxy-server",
                    "--disable-background-networking",
                    "--disable-background-timer-throttling",
                    "--disable-backgrounding-occluded-windows",
                    "--disable-renderer-backgrounding",
                    "--disable-component-update",
                    "--disable-default-apps",
                    "--disable-sync",
                    "--disable-extensions",
                    "--metrics-recording-only",
                    "--no-first-run",
                    "--no-default-browser-check",
                    "--disable-features=Translate,OptimizationHints,MediaRouter,AutofillServerCommunication",
                    "--window-size=1440,900",
                ],
                "prefs": {
                    "credentials_enable_service": False,
                    "profile.password_manager_enabled": False,
                },
            },
        }
    return {
        "browserName": "firefox",
        "webSocketUrl": True,
        "pageLoadStrategy": "normal",
        "moz:firefoxOptions": {
            "binary": binaries["firefox"],
            "args": ["-headless", "-width", "1440", "-height", "900"],
            "prefs": {
                "app.update.auto": False,
                "app.update.enabled": False,
                "browser.search.update": False,
                "browser.safebrowsing.update.enabled": False,
                "browser.safebrowsing.malware.enabled": False,
                "browser.safebrowsing.phishing.enabled": False,
                "browser.safebrowsing.downloads.enabled": False,
                "browser.safebrowsing.downloads.remote.enabled": False,
                "browser.safebrowsing.blockedURIs.enabled": False,
                "network.captive-portal-service.enabled": False,
                "network.connectivity-service.enabled": False,
                "network.proxy.type": 0,
                "network.proxy.allow_hijacking_localhost": False,
                "datareporting.policy.dataSubmissionEnabled": False,
                "datareporting.healthreport.uploadEnabled": False,
                "toolkit.telemetry.enabled": False,
                "toolkit.telemetry.reportingpolicy.firstRun": False,
                "browser.newtabpage.activity-stream.feeds.section.topstories": False,
                "browser.newtabpage.activity-stream.feeds.topsites": False,
                "browser.startup.homepage": "about:blank",
                "browser.startup.page": 0,
                "startup.homepage_welcome_url": "",
                "browser.aboutwelcome.enabled": False,
                "browser.shell.checkDefaultBrowser": False,
                "dom.disable_beforeunload": True,
            },
        },
    }


def load_golden_plan() -> tuple[str, str]:
    if not GOLDEN_PATH.is_file():
        raise HarnessError(f"golden plan fixture source is missing: {GOLDEN_PATH}")
    golden = GOLDEN_PATH.read_text(encoding="utf-8")
    digest = hashlib.sha256(golden.encode("utf-8")).hexdigest()
    if len(golden) != fixture.GOLDEN_PLAN_LENGTH or digest != fixture.GOLDEN_PLAN_SHA256:
        raise HarnessError(
            f"golden plan extraction mismatch: len={len(golden)} sha256={digest} "
            f"(expected len={fixture.GOLDEN_PLAN_LENGTH} sha256={fixture.GOLDEN_PLAN_SHA256})"
        )
    return golden, digest


def decompress_body(encoded: bytes, encoding: str, brotli_path: str) -> bytes:
    if encoding == "identity":
        return encoded
    if encoding == "gzip":
        return gzip.decompress(encoded)
    if encoding == "br":
        result = subprocess.run(
            [brotli_path, "-d", "-c"],
            input=encoded,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=False,
        )
        if result.returncode != 0:
            raise HarnessError(f"brotli -d failed: {result.stderr.decode('utf-8', 'replace')}")
        return result.stdout
    raise HarnessError(f"unexpected Content-Encoding {encoding!r}")


class StaticChecks:
    def __init__(self, server: FixtureServer, dist: Path, brotli_path: str):
        self.server = server
        self.dist = dist
        self.brotli = brotli_path
        self.checks: list[dict] = []

    def check(self, name: str, function):
        try:
            detail = function()
        except Exception as error:
            self.checks.append({"name": name, "ok": False, "error": f"{type(error).__name__}: {error}"})
            raise
        self.checks.append({"name": name, "ok": True, "detail": detail})
        return detail

    def assert_eq(self, actual, expected, message: str):
        if actual != expected:
            raise AssertionError(f"{message}: expected {expected!r}, got {actual!r}")

    def assert_true(self, condition, message: str):
        if not condition:
            raise AssertionError(message)

    def run(self) -> dict:
        server = self.server
        def identity_root():
            reply = server.get("/", {"Accept-Encoding": "identity"})
            self.assert_eq(reply.status, 200, "GET / status")
            ctype = reply.header("Content-Type") or ""
            self.assert_true(ctype.lower().startswith("text/html"), f"GET / content-type {ctype!r}")
            cache = (reply.header("Cache-Control") or "").lower()
            self.assert_true("no-cache" in cache, f"GET / Cache-Control {cache!r}")
            vary = (reply.header("Vary") or "").lower()
            self.assert_true("accept-encoding" in vary, f"GET / Vary {vary!r}")
            self.assert_true(reply.header("Content-Encoding") in (None, "identity"), "identity response had Content-Encoding")
            self.assert_true(b"<html" in reply.body.lower() or b"<!doctype html" in reply.body.lower(), "GET / did not look like HTML")
            return {"bytes": len(reply.body), "contentType": ctype, "cacheControl": reply.header("Cache-Control"), "vary": reply.header("Vary")}
        root_identity = self.check("root identity HTML", identity_root)

        def spa_fallback():
            reply = server.get("/env1/t1", {"Accept-Encoding": "identity"})
            self.assert_eq(reply.status, 200, "SPA fallback status")
            ctype = (reply.header("Content-Type") or "").lower()
            self.assert_true(ctype.startswith("text/html"), f"SPA fallback content-type {ctype!r}")
            self.assert_eq(reply.body, self.root_raw if hasattr(self, "root_raw") else reply.body, "SPA fallback HTML equality")
            studio = server.get("/execution-plans?env=env1&project=p1", {"Accept-Encoding": "identity"})
            self.assert_eq(studio.status, 200, "SPA studio route status")
            self.assert_true("text/html" in (studio.header("Content-Type") or "").lower(), "SPA studio route content-type")
            return {"bytes": len(reply.body)}
        # Fetch raw root once more to compare fallback bytes.
        raw_reply = server.get("/", {"Accept-Encoding": "identity"})
        self.root_raw = raw_reply.body
        self.check("SPA fallbacks", spa_fallback)

        def html_compression():
            results = {}
            for encoding in ("gzip", "br"):
                reply = server.get("/", {"Accept-Encoding": encoding})
                self.assert_eq(reply.status, 200, f"GET / ({encoding}) status")
                actual = reply.header("Content-Encoding")
                self.assert_eq(actual, encoding, f"GET / negotiated encoding for Accept-Encoding:{encoding}")
                vary = (reply.header("Vary") or "").lower()
                self.assert_true("accept-encoding" in vary, f"GET / ({encoding}) missing Vary")
                decoded = decompress_body(reply.body, actual, self.brotli)
                self.assert_eq(decoded, self.root_raw, f"GET / ({encoding}) decoded bytes")
                results[encoding] = {"wireBytes": len(reply.body), "rawBytes": len(decoded)}
            weighted = server.get("/", {"Accept-Encoding": "gzip;q=0.4, br;q=0.9"})
            self.assert_eq(weighted.header("Content-Encoding"), "br", "weighted q br > gzip")
            results["weighted"] = "br"
            return results
        self.check("HTML compression negotiation", html_compression)

        def missing_and_api():
            missing = server.get("/assets/definitely-missing.js", {"Accept-Encoding": "identity"})
            self.assert_eq(missing.status, 404, "missing asset status")
            unknown = server.get("/api/assets/not-a-ticket/plan-notes.md", {"Accept-Encoding": "identity"})
            self.assert_eq(unknown.status, 404, "unknown asset ticket status")
            self.assert_true(unknown.header("Content-Type") is not None and "json" in (unknown.header("Content-Type") or "").lower(), "unknown asset response was not JSON")
            return {"missing": missing.status, "unknownTicket": unknown.status}
        self.check("missing asset and invalid ticket are 404", missing_and_api)

        assets_dir = self.dist / "assets"
        def discover_assets():
            self.assert_true(assets_dir.is_dir(), f"{assets_dir} is not a directory")
            files = sorted(p for p in assets_dir.rglob("*") if p.is_file())
            self.assert_true(files, "dist/assets contains no files")
            hashes = {}
            for path in files:
                if path.suffix.lower() == ".wasm" and path.name.startswith("ghostty"):
                    hashes[path] = hashlib.sha256(path.read_bytes()).hexdigest()
            by_digest = {digest: path for path, digest in hashes.items()}
            for digest, (label, expected_size) in fixture.EXPECTED_GHOSTTY.items():
                self.assert_true(digest in by_digest, f"missing expected Ghostty wasm {label} ({digest}) under dist/assets")
                size = by_digest[digest].stat().st_size
                self.assert_eq(size, expected_size, f"size of {label}")
            index_text = (self.dist / "index.html").read_text(encoding="utf-8", errors="replace")
            js_candidates = re.findall(r"""src=["'](/assets/[^"'?#]+\.js)["']""", index_text)
            js_path = None
            for candidate in js_candidates:
                path = self.dist / candidate.lstrip("/")
                if path.is_file():
                    js_path = path
                    break
            if js_path is None:
                all_js = [p for p in files if p.suffix.lower() == ".js"]
                self.assert_true(all_js, "no JavaScript asset found")
                js_path = all_js[0]
            self.ghostty_assets = {digest: by_digest[digest] for digest in fixture.EXPECTED_GHOSTTY}
            self.js_asset = js_path
            return {
                "fileCount": len(files),
                "js": str(js_path.relative_to(self.dist)),
                "ghostty": {digest: str(path.relative_to(self.dist)) for digest, path in self.ghostty_assets.items()},
            }
        discovered = self.check("discover dist assets and verify Ghostty wasm digests", discover_assets)

        def asset_encoding(path: Path):
            relative_url = "/" + path.relative_to(self.dist).as_posix()
            raw = path.read_bytes()
            results = {}
            for header_value, expected in (("identity", "identity"), ("gzip", "gzip"), ("br", "br")):
                reply = server.get(relative_url, {"Accept-Encoding": header_value})
                self.assert_eq(reply.status, 200, f"{relative_url} ({header_value}) status")
                actual = reply.header("Content-Encoding") or "identity"
                self.assert_eq(actual, expected, f"{relative_url} encoding for {header_value}")
                vary = (reply.header("Vary") or "").lower()
                self.assert_true("accept-encoding" in vary, f"{relative_url} ({header_value}) missing Vary")
                cache = (reply.header("Cache-Control") or "").lower()
                self.assert_true("immutable" in cache and "max-age=31536000" in cache, f"{relative_url} cache policy {cache!r}")
                decoded = decompress_body(reply.body, actual, self.brotli)
                self.assert_eq(hashlib.sha256(decoded).hexdigest(), hashlib.sha256(raw).hexdigest(), f"{relative_url} decoded bytes")
                ctype = (reply.header("Content-Type") or "").lower()
                if path.suffix.lower() == ".wasm":
                    self.assert_eq(ctype, "application/wasm", f"{relative_url} wasm content-type")
                elif path.suffix.lower() == ".js":
                    self.assert_true("javascript" in ctype, f"{relative_url} js content-type {ctype!r}")
                results[header_value] = {"wireBytes": len(reply.body), "rawBytes": len(raw), "contentType": reply.header("Content-Type")}
            return results
        self.check("sample JS asset encoding negotiation", lambda: asset_encoding(self.js_asset))
        for digest, (label, _size) in fixture.EXPECTED_GHOSTTY.items():
            self.check(
                f"Ghostty asset {label} encoding negotiation",
                lambda path=self.ghostty_assets[digest], label=label: asset_encoding(path),
            )

        def weighted_assets():
            relative_url = "/" + self.js_asset.relative_to(self.dist).as_posix()
            cases = [
                ("gzip, br", "br", "tie prefers br"),
                ("gzip;q=0.5, br;q=0.9", "br", "br q wins"),
                ("br;q=0, gzip;q=0.7", "gzip", "br q=0 excluded"),
                ("gzip, identity;q=1", "gzip", "gzip q tie with identity prefers gzip"),
                ("identity", "identity", "identity explicit"),
            ]
            summary = {}
            for header_value, expected, note in cases:
                reply = server.get(relative_url, {"Accept-Encoding": header_value})
                self.assert_eq(reply.status, 200, f"weighted asset {header_value} status")
                actual = reply.header("Content-Encoding") or "identity"
                self.assert_eq(actual, expected, f"weighted asset negotiation ({note})")
                decoded = decompress_body(reply.body, actual, self.brotli)
                self.assert_eq(hashlib.sha256(decoded).hexdigest(), hashlib.sha256(self.js_asset.read_bytes()).hexdigest(), f"weighted asset {header_value} body")
                summary[header_value] = actual
            return summary
        self.check("weighted Accept-Encoding q-values", weighted_assets)

        server.reset()
        clean = server.status()
        self.assert_eq(clean["ghostty_requests"], [], "ghostty cache not cold after reset")
        self.assert_eq(clean["methods"], {}, "fixture methods not reset")
        self.assert_eq(clean["terminal_attach_count"], 0, "terminal state not reset")
        server.reset()
        return {
            "ok": True,
            "origin": server.origin,
            "checks": self.checks,
            "root": root_identity,
            "discovered": discovered,
        }


class BrowserScenario:
    def __init__(
        self,
        browser: str,
        origin_info: dict,
        server: FixtureServer,
        dist: Path,
        binaries: dict[str, str],
        golden: str,
        golden_sha: str,
        temp_dir: Path,
        origin_index: int,
    ):
        self.browser = browser
        self.origin_info = origin_info
        self.origin = origin_info["origin"]
        self.server = server
        self.dist = dist
        self.binaries = binaries
        self.golden = golden
        self.golden_sha = golden_sha
        self.temp_dir = temp_dir
        self.origin_index = origin_index
        self.stage = "init"
        self.wd: WebDriverClient | None = None
        self.driver: DriverProcess | None = None
        self.screenshots: list[str] = []
        self.external_violations: list[str] = []
        self.meta: dict = {}
        self.md_path: Path | None = None

    # ---- primitives ------------------------------------------------------
    def check(self, condition, message: str):
        if not condition:
            raise AssertionError(message)

    def eq(self, actual, expected, message: str):
        if actual != expected:
            raise AssertionError(f"{message}: expected {expected!r}, got {actual!r}")

    def wait(self, description: str, predicate, timeout: float = 25.0, interval: float = 0.05):
        deadline = time.monotonic() + timeout
        last = None
        while time.monotonic() < deadline:
            try:
                value = predicate()
            except Exception as error:
                last = f"{type(error).__name__}: {error}"
            else:
                if value:
                    return value
                if last is None:
                    last = repr(value)
            time.sleep(interval)
        raise AssertionError(f"timed out waiting for {description} (last: {last})")

    def js(self, script: str, *args):
        assert self.wd is not None
        return self.wd.execute(script, list(args))

    def status(self) -> dict:
        return self.server.status()

    def wait_status(self, description: str, predicate, timeout: float = 25.0):
        return self.wait(description, lambda: predicate(self.status()), timeout=timeout)

    def exists(self, selector: str) -> bool:
        return bool(self.js("return !!document.querySelector(arguments[0]);", selector))

    def wait_exists(self, selector: str, timeout: float = 25.0):
        self.wait(f"element {selector} to exist", lambda: self.exists(selector), timeout=timeout)

    def wait_gone(self, selector: str, timeout: float = 25.0):
        self.wait(f"element {selector} to disappear", lambda: not self.exists(selector), timeout=timeout)

    def value(self, selector: str):
        return self.js(
            "const el=document.querySelector(arguments[0]);return el ? el.value : null;", selector
        )

    def attr(self, selector: str, attribute: str):
        return self.js(
            "const el=document.querySelector(arguments[0]);return el ? el.getAttribute(arguments[1]) : null;",
            selector,
            attribute,
        )

    def text(self, selector: str) -> str:
        return str(
            self.js(
                "const el=document.querySelector(arguments[0]);return el ? (el.textContent || '') : '';",
                selector,
            )
            or ""
        )

    def disabled(self, selector: str) -> bool:
        result = self.js(
            "const el=document.querySelector(arguments[0]);return el ? !!el.disabled : null;",
            selector,
        )
        self.check(result is not None, f"disabled() selector missing: {selector}")
        return bool(result)

    def click_selector(self, selector: str):
        assert self.wd is not None
        self.wd.click(self.wd.find(selector))

    def send_selector(self, selector: str, text: str):
        assert self.wd is not None
        self.wd.send_keys(self.wd.find(selector), text)

    def click_button_text(self, wanted: str, exact: bool = True, scope: str | None = None):
        assert self.wd is not None
        selector = f"{scope} button" if scope else "button"
        deadline = time.monotonic() + 20.0
        last_texts: list[str] = []
        while time.monotonic() < deadline:
            last_texts = []
            for eid in self.wd.find_all(selector):
                try:
                    label = self.wd.element_text(eid).strip()
                except WDError:
                    continue
                last_texts.append(label)
                if (label == wanted) if exact else (wanted in label):
                    self.wd.click(eid)
                    return label
            time.sleep(0.05)
        raise AssertionError(
            f"button with text {wanted!r} (exact={exact}, scope={scope}) not found; saw {last_texts[-30:]}"
        )

    def button_texts(self, scope: str | None = None) -> list[str]:
        assert self.wd is not None
        selector = f"{scope} button" if scope else "button"
        result = []
        for eid in self.wd.find_all(selector):
            try:
                result.append(self.wd.element_text(eid).strip())
            except WDError:
                pass
        return result

    def press_chord(self, modifiers: list[str], key: str):
        assert self.wd is not None
        actions = []
        for modifier in modifiers:
            actions.append({"type": "keyDown", "value": modifier})
        actions.append({"type": "keyDown", "value": key})
        actions.append({"type": "keyUp", "value": key})
        for modifier in reversed(modifiers):
            actions.append({"type": "keyUp", "value": modifier})
        self.wd.actions({"actions": [{"type": "key", "id": "keyboard", "actions": actions}]})

    def press_key(self, key: str):
        self.press_chord([], key)

    def clear_composer_real(self):
        assert self.wd is not None
        eid = self.wd.find("#composer")
        self.wd.click(eid)
        self.wd.send_keys(eid, KEYS["CTRL"] + "a")
        self.wd.send_keys(eid, KEYS["BACKSPACE"])
        self.wait("composer to clear", lambda: self.value("#composer") == "")
        self.wait("composer draft sync after clear", lambda: self._has_sync_prompt(""))

    def _has_sync_prompt(self, prompt: str) -> bool:
        digest = hashlib.sha256(prompt.encode("utf-8")).hexdigest()
        summaries = self.status().get("composer", {}).get("sync_records", [])
        return any(
            record.get("promptSha256") == digest and not record.get("deleted", False)
            for record in summaries
        )

    def _sync_has_deleted(self, key: str) -> bool:
        summaries = self.status().get("composer", {}).get("sync_records", [])
        return any(record.get("draftKey") == key and record.get("deleted") for record in summaries)

    # ---- telemetry checks ------------------------------------------------
    def assert_no_page_errors(self, stage: str):
        errors = self.js("return window.__canicodeTestErrors || [];")
        if errors:
            raise AssertionError(f"[{stage}] page console/runtime errors: {errors[:5]}")
        alert = self.js(
            "const el=document.querySelector('.alert');return el ? (el.textContent || '') : null;"
        )
        if alert:
            raise AssertionError(f"[{stage}] UI alert error: {alert!r}")

    def assert_no_external(self, stage: str):
        payload = self.js(
            "return {requests: (window.__canicodeTestRequests || []).map(r => r.url), "
            "resources: performance.getEntriesByType('resource').map(r => r.name)};"
        )
        allowed_parsed = urllib.parse.urlsplit(self.origin)
        allowed_host = (allowed_parsed.hostname or "").lower()
        allowed_port = allowed_parsed.port or (443 if allowed_parsed.scheme == "https" else 80)
        violations = []
        for kind, urls in (("request", payload.get("requests", [])), ("resource", payload.get("resources", []))):
            for url in urls:
                if not isinstance(url, str):
                    violations.append(f"{kind}: non-string URL {url!r}")
                    continue
                parsed = urllib.parse.urlsplit(url)
                scheme = (parsed.scheme or "").lower()
                if scheme in ("data", "blob", "about"):
                    continue
                if scheme in ("http", "ws", "https", "wss"):
                    host = (parsed.hostname or "").lower()
                    port = parsed.port or (443 if scheme in ("https", "wss") else 80)
                    if scheme not in ("http", "ws") or host != allowed_host or port != allowed_port:
                        violations.append(f"{kind}: external URL {url!r}")
                    continue
                violations.append(f"{kind}: unexpected URL scheme {url!r}")
        self.external_violations.extend(violations)
        if self.external_violations:
            raise AssertionError(f"[{stage}] external/unexpected requests observed: {self.external_violations[:10]}")

    # ---- JS fixtures -----------------------------------------------------
    @staticmethod
    def paste_js() -> str:
        return r"""
const el = document.querySelector(arguments[0]);
if (!el) return {ok:false, reason:'missing element'};
const text = arguments[1];
el.focus();
const dt = new DataTransfer();
dt.setData('text/plain', text);
// Firefox constructs its own DataTransfer from dataType/data.
const ev = new ClipboardEvent('paste', {
  bubbles:true, cancelable:true, clipboardData:dt, dataType:'text/plain', data:text
});
const notPrevented = el.dispatchEvent(ev);
return {
  ok:true,
  prevented: !notPrevented,
  clipboardPresent: !!(ev.clipboardData && typeof ev.clipboardData.getData === 'function'),
  clipboardTextMatches: !!(ev.clipboardData && typeof ev.clipboardData.getData === 'function' && ev.clipboardData.getData('text/plain') === text),
  valueLength: el.value ? el.value.length : 0,
};
"""

    def synthetic_paste(self, selector: str, text: str) -> dict:
        result = self.js(self.paste_js(), selector, text)
        self.check(isinstance(result, dict) and result.get("ok"), f"synthetic paste setup failed: {result}")
        return result

    # ---- scenario steps --------------------------------------------------
    def run(self) -> dict:
        self.driver = DriverProcess(self.browser, self.binaries, self.temp_dir)
        self.wd = self.driver.client
        try:
            sid, caps = self.wd.new_session(browser_capabilities(self.browser, self.binaries))
            self.bidi = caps.get("webSocketUrl")
            self.meta["sessionId"] = sid
            self.meta["capabilitiesBrowser"] = caps.get("browserName") or caps.get("browserVersion")
            self.wd.request(
                "POST",
                f"/session/{sid}/timeouts",
                {"script": 30000, "pageLoad": 30000, "implicit": 0},
            )
            self.stage = "pairing-login"
            self._login_and_shell()
            self.stage = "thread-initial"
            self._thread_initial_and_composer_basics()
            self.stage = "ime-selection-keys"
            self._ime_selection_and_shortcuts()
            self._accessibility_and_tab()
            self.assert_no_page_errors("keyboard/accessibility")
            self.assert_no_external("keyboard/accessibility")
            self.stage = "existing-send-stream"
            self._existing_send_held_release_stream()
            self.stage = "draft-save-reload"
            self._draft_save_and_reload()
            self.stage = "new-thread-held"
            self._new_thread_pointer_hold()
            self.stage = "preview-boundaries"
            self._preview_boundaries()
            self.stage = "md-upload-preview"
            self._markdown_upload_and_preview()
            self.stage = "golden-paste-plan"
            self._golden_paste_and_plan_flow()
            self.stage = "terminal"
            self._terminal_flow()
            self.stage = "screenshots"
            self._screenshots()
            self.stage = "final-audit"
            self._final_audit()
            return {"ok": True, "origin": self.origin, "browser": self.browser, "meta": self.meta, "screenshots": self.screenshots}
        finally:
            if self.wd is not None:
                self.wd.clear_actions()
                self.wd.delete_session()
            if self.driver is not None:
                self.driver.stop()

    def _login_and_shell(self):
        assert self.wd is not None
        cookie_url = f"{self.origin}/__fixture/console-cookie"
        self.wd.navigate(cookie_url)
        cookie = self.js("return document.cookie;")
        self.check("canicode_fixture_console=1" in str(cookie), f"console instrumentation cookie missing: {cookie!r}")
        self.wd.navigate(self.origin + "/")
        self.wait_exists("#credential", timeout=30.0)
        self.wait_exists("#pair", timeout=10.0)
        self.eq(self.js("return document.querySelector('#credential').type;"), "password", "credential input type")
        self.check(not self.exists("#thread-t1"), "thread shell rendered before pairing")
        self.send_selector("#credential", CREDENTIAL)
        self.click_selector("#pair")
        self.wait_exists("#thread-t1", timeout=30.0)
        self.wait_exists("#new-thread")
        self.wait_exists("#composer")
        self.wait_exists("#send")
        self.wait_exists("#preview-plan")
        self.wait_exists("#timeline")
        self.wait("startup timeline empty state", lambda: "Start a conversation" in self.text("#timeline"))
        self.check(not self.exists("#credential"), "pairing UI still visible after login")
        self.wait_gone("#pair")
        status = self.status()
        self.check(status["auth"]["success_count"] >= 1, "browser-session auth was not established")
        self.check(status["auth"]["tickets_issued"] >= 1, "websocket ticket was not issued")
        self.check(status["websockets"]["connections"] >= 1, "websocket connection not recorded")
        self.check("server.getConfig" in status["methods"], "server.getConfig not called")
        self.check("orchestration.subscribeShell" in status["methods"], "shell subscription not opened")
        self.check("composerDrafts.subscribe" in status["methods"], "composer drafts subscription not opened")
        self.assert_no_page_errors("login")
        self.assert_no_external("login")
        self.meta["login"] = {"path": self.js("return location.pathname;"), "userAgent": self.js("return navigator.userAgent;")}

    def _thread_initial_and_composer_basics(self):
        self.click_selector("#thread-t1")
        self.wait("URL /env1/t1", lambda: self.js("return location.pathname;") == "/env1/t1")
        self.wait_exists("#row-item-initial")
        initial_text = self.text("#row-item-initial")
        self.check(
            "Initial assistant message for thread t1: canicode browser qualification fixture." in initial_text,
            f"initial thread message missing: {initial_text!r}",
        )
        self.check(not self.exists("#preview-plan"), "preview button must not render for existing thread")
        self.wait_exists("#terminal")
        self.check(not self.disabled("#terminal"), "terminal button disabled despite terminal:operate scope")
        self.eq(self.js("return document.getElementById('composer').tagName;"), "TEXTAREA", "composer element type")
        self.eq(self.value("#composer"), "", "composer initial value")
        self.check(self.js("return document.getElementById('composer').getAttribute('aria-label');") == "Message", "composer aria-label")
        self.wait_status("thread subscribe", lambda s: "orchestration.subscribeThread" in s["methods"])
        self.assert_no_page_errors("thread initial")
        self.assert_no_external("thread initial")
        self.meta["initialRow"] = initial_text

    def _ime_selection_and_shortcuts(self):
        assert self.wd is not None
        self.js(
            r"""
const el = document.getElementById('composer');
el.focus();
const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
function setVal(v, composing) {
  setter.call(el, v);
  el.dispatchEvent(new InputEvent('input', {
    bubbles:true, cancelable:true,
    inputType: composing ? 'insertCompositionText' : 'insertText',
    data: v, isComposing: !!composing
  }));
}
el.dispatchEvent(new KeyboardEvent('keydown', {key:'Dead', code:'Backquote', bubbles:true, cancelable:true}));
el.dispatchEvent(new CompositionEvent('compositionstart', {bubbles:true, data:''}));
setVal('caf', true);
el.dispatchEvent(new CompositionEvent('compositionupdate', {bubbles:true, data:'é'}));
setVal('café', true);
el.dispatchEvent(new CompositionEvent('compositionend', {bubbles:true, data:'é'}));
setVal('café 日本語', false);
const enterEvent = new KeyboardEvent('keydown', {key:'Enter', code:'Enter', bubbles:true, cancelable:true, isComposing:true});
el.dispatchEvent(enterEvent);
return el.value;
"""
        )
        self.wait("IME text in composer", lambda: self.value("#composer") == "café 日本語")
        self.wait("IME draft persisted/synced", lambda: self._has_sync_prompt("café 日本語"))
        before = self.status()
        time.sleep(0.35)
        after = self.status()
        self.eq(after["dispatch_count"], before["dispatch_count"], "composing Enter triggered dispatch")
        self.eq(after["launch_thread_count"], before["launch_thread_count"], "composing Enter triggered launchThread")
        self.wait("composer saved after IME", lambda: self.attr("#composer", "data-saved") == "true")
        self.meta["imeFinal"] = self.value("#composer")

        # Real selection replacement: select first 6 characters of "select me", send real keys "take".
        self.js(
            r"""
const el = document.getElementById('composer');
el.focus();
const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
setter.call(el, 'select me');
el.dispatchEvent(new InputEvent('input', {bubbles:true, cancelable:true, inputType:'insertText', data:'select me'}));
el.focus();
el.setSelectionRange(0, 6);
return {value: el.value, start: el.selectionStart, end: el.selectionEnd};
"""
        )
        self.wait("composer select me", lambda: self.value("#composer") == "select me")
        self.wait("composer selection draft synced", lambda: self._has_sync_prompt("select me"))
        self.send_selector("#composer", "take")
        self.wait("selected range replaced", lambda: self.value("#composer") == "take me")
        self.wait("replacement draft synced", lambda: self._has_sync_prompt("take me"))
        self.meta["selectionAfterType"] = self.value("#composer")
        self.clear_composer_real()
        self.wait("composer saved empty", lambda: self.attr("#composer", "data-saved") == "true")

        # Ctrl+F find, match counter/hit, then Escape.
        self.press_chord([KEYS["CTRL"]], "f")
        self.wait_exists("#search")
        self.wait(
            "search input focused",
            lambda: self.js("return document.activeElement && document.activeElement.id;") == "search",
        )
        self.send_selector("#search", "browser qualification")
        self.wait("search output 1/1", lambda: self.text(".tools.find output").strip() == "1/1")
        self.wait(
            "initial row highlighted",
            lambda: self.js("return document.getElementById('row-item-initial')?.classList.contains('hit') === true;"),
        )
        self.eq(self.js("return document.querySelectorAll('#timeline .hit').length;"), 1, "search hit count")
        self.press_key(KEYS["ESC"])
        self.wait_gone("#search")
        self.check(not self.exists("#timeline .hit"), "search hit remained after Escape")
        self.meta["search"] = {"query": "browser qualification", "matches": "1/1", "escapeClosed": True}

    def _accessibility_and_tab(self):
        assert self.wd is not None
        audit = self.js(
            r"""
function accessibleName(el) {
  if (!el) return '';
  const labelled = el.getAttribute('aria-label');
  if (labelled && labelled.trim()) return labelled.trim();
  const by = el.getAttribute('aria-labelledby');
  if (by) {
    const label = by.split(/\s+/).map(id => document.getElementById(id)).filter(Boolean).map(n => n.textContent || '').join(' ').trim();
    if (label) return label;
  }
  if (el.id) {
    const label = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
    if (label && (label.textContent || '').trim()) return label.textContent.trim();
  }
  const wrap = el.closest('label');
  if (wrap && (wrap.textContent || '').trim()) return wrap.textContent.trim();
  const title = el.getAttribute('title');
  if (title && title.trim()) return title.trim();
  return (el.textContent || el.value || '').trim();
}
const positiveTabindex = [];
for (const el of document.querySelectorAll('[tabindex]')) {
  const value = Number(el.getAttribute('tabindex'));
  if (Number.isFinite(value) && value > 0) positiveTabindex.push({tag: el.tagName, id: el.id, tabindex: value});
}
const unnamed = [];
for (const el of document.querySelectorAll('button, input:not([type="hidden"]), textarea, select')) {
  const name = accessibleName(el);
  if (!name) unnamed.push({tag: el.tagName, id: el.id, type: el.getAttribute('type') || ''});
}
return {
  navs: document.querySelectorAll('nav').length,
  mains: document.querySelectorAll('main').length,
  headers: document.querySelectorAll('header').length,
  navLabeled: !!document.querySelector('nav[aria-label]'),
  positiveTabindex,
  unnamed,
  composerLabel: document.getElementById('composer')?.getAttribute('aria-label') || ''
};
"""
        )
        self.check(audit["navs"] >= 1 and audit["mains"] >= 1 and audit["headers"] >= 1, f"missing landmarks: {audit}")
        self.check(audit["navLabeled"], "nav landmark lacks aria-label")
        self.eq(audit["positiveTabindex"], [], "positive tabindex found")
        self.eq(audit["unnamed"], [], "interactive controls without accessible names")
        self.eq(audit["composerLabel"], "Message", "composer accessible label")

        self.js("if (document.activeElement && document.activeElement.blur) document.activeElement.blur();")
        seen = []
        reached = False
        for _ in range(80):
            self.press_key(KEYS["TAB"])
            active = self.js(
                "const a=document.activeElement;return a ? {id:a.id||'', tag:a.tagName, aria:a.getAttribute('aria-label')||''} : null;"
            )
            seen.append(active)
            if active and active.get("id") == "composer":
                reached = True
                break
        self.check(reached, f"Tab traversal never focused #composer; seen={seen[-25:]}")
        self.meta["accessibility"] = {
            "landmarks": {"nav": audit["navs"], "main": audit["mains"], "header": audit["headers"]},
            "positiveTabindex": 0,
            "unnamedControls": 0,
            "tabStopsToComposer": len(seen),
        }

    def _existing_send_held_release_stream(self):
        assert self.wd is not None
        prompt = "Streaming fixture prompt [browser]"
        self.send_selector("#composer", prompt)
        self.wait("prompt typed", lambda: self.value("#composer") == prompt)
        self.wait("prompt draft saved", lambda: self.attr("#composer", "data-saved") == "true")
        self.wait("prompt draft synced", lambda: self._has_sync_prompt(prompt))
        self.check(not self.disabled("#send"), "send button disabled with prompt")
        before = self.status()
        self.click_selector("#send")
        self.wait_status("held message.dispatch", lambda s: s["dispatch_count"] >= before["dispatch_count"] + 1 and s["held_dispatch_count"] >= 1)
        status = self.status()
        held_payload = status["dispatch_payloads"][-1]
        self.eq(held_payload.get("type"), "message.dispatch", "dispatch command type")
        self.eq(held_payload.get("threadId"), fixture.THREAD_ID, "dispatch threadId")
        self.eq(held_payload.get("text"), prompt, "dispatch direct text")
        self.check(isinstance(held_payload.get("attachments"), list) and held_payload["attachments"] == [], f"dispatch attachments: {held_payload.get('attachments')!r}")
        self.check(bool(held_payload.get("messageId")), "dispatch missing messageId")
        self.check(bool(held_payload.get("commandId")), "dispatch missing commandId")
        self.wait("send disabled while held", lambda: self.disabled("#send"))
        self.wait("composer readonly while busy", lambda: self.js("return document.getElementById('composer').readOnly === true;"))
        self.check(not self.exists("#row-item-reply-1"), "reply row rendered before release")
        self.assert_no_page_errors("dispatch held")

        released = self.server.release_dispatch()
        self.eq(released.get("released"), 1, "release-dispatch released count")
        self.wait_status("dispatch released/streamed", lambda s: s["held_dispatch_count"] == 0 and s["released_dispatches"] >= 1 and len(s["streamed_replies"]) >= 1)
        status = self.status()
        self.eq(status["streamed_replies"][-1]["text"], "Streamed reply: " + prompt, "streamed reply payload")
        self.wait_exists("#row-item-reply-1")
        reply_text = self.text("#row-item-reply-1")
        self.check("Streamed reply: " + prompt in reply_text, f"streamed reply missing in DOM: {reply_text!r}")
        self.wait("composer cleared after send", lambda: self.value("#composer") == "")
        self.wait("composer no longer readonly", lambda: self.js("return document.getElementById('composer').readOnly === false;"))
        self.wait_status("sent draft tombstone synced", lambda s: self._sync_has_deleted(f"thread:{fixture.ENV_ID}:{fixture.THREAD_ID}"))
        self.assert_no_page_errors("dispatch streamed")
        self.assert_no_external("dispatch streamed")
        self.meta["dispatch"] = {
            "prompt": prompt,
            "heldPayloadKeys": sorted(held_payload.keys()),
            "streamedReply": status["streamed_replies"][-1],
        }

    def _draft_save_and_reload(self):
        assert self.wd is not None
        draft = "Draft survives reload [reload]"
        self.send_selector("#composer", draft)
        self.wait("draft typed", lambda: self.value("#composer") == draft)
        self.wait("draft data-saved true", lambda: self.attr("#composer", "data-saved") == "true")
        self.wait("draft synced to fixture", lambda: self._has_sync_prompt(draft))
        status = self.status()
        stored_keys = status["composer"]["stored_keys"]
        self.check(any(k.startswith("thread:") and k.endswith(f":{fixture.THREAD_ID}") for k in stored_keys), f"thread draft key missing: {stored_keys}")
        cache = self.js("""
return new Promise((resolve, reject) => {
  const open = indexedDB.open('canicode_web_cache_v1');
  open.onerror = () => reject(open.error);
  open.onsuccess = () => {
    const db = open.result;
    const read = db.transaction('entries').objectStore('entries').getAll();
    read.onerror = () => reject(read.error);
    read.onsuccess = () => {
      const entries = Object.fromEntries(read.result.map(row => [row.key, new TextDecoder().decode(row.value)]));
      resolve([db.version, entries.catalog?.includes('Qualification Thread'),
               entries.draft_sync_engine_state_v1?.includes(arguments[0])]);
      db.close();
    };
  };
});
""", draft)
        self.eq(cache, [5, True, True], "IndexedDB catalog and synced draft")
        self.assert_no_page_errors("before reload")
        self.assert_no_external("before reload")
        self.wd.refresh()
        self.wait_exists("#composer", timeout=30.0)
        self.wait("URL /env1/t1 after reload", lambda: self.js("return location.pathname;") == "/env1/t1")
        self.check(not self.exists("#credential"), "pairing screen shown after reload")
        self.wait_exists("#thread-t1")
        self.wait("draft restored after reload", lambda: self.value("#composer") == draft)
        self.wait("restored draft marked saved", lambda: self.attr("#composer", "data-saved") == "true")
        self.wait_exists("#row-item-initial")
        self.check(not self.exists("#preview-plan"), "preview button appeared on existing thread after reload")
        self.eq(self.status()["ghostty_requests"], [], "Ghostty wasm fetched before terminal open (after reload)")
        self.assert_no_page_errors("after reload")
        self.assert_no_external("after reload")
        self.meta["draftReload"] = {"prompt": draft, "restored": True, "storedKeys": stored_keys}

    def _new_thread_pointer_hold(self):
        assert self.wd is not None
        self.click_selector("#new-thread")
        self.wait("URL /env1/new/p1", lambda: self.js("return location.pathname;") == f"/{fixture.ENV_ID}/new/{fixture.PROJECT_ID}")
        self.wait_exists("#preview-plan")
        self.wait("new thread composer empty", lambda: self.value("#composer") == "")
        self.check(self.disabled("#preview-plan"), "preview should be disabled on empty new thread")
        held_prompt = "Held send check"
        self.send_selector("#composer", held_prompt)
        self.wait("held prompt typed", lambda: self.value("#composer") == held_prompt)
        self.wait("preview enabled on prompt", lambda: not self.disabled("#preview-plan"))
        before = self.status()
        assert before["launch_thread_count"] == 0, f"unexpected launchThread before pointer test: {before['launch_thread_count']}"
        send_coords = self.js(
            r"""
const el = document.getElementById('send');
el.scrollIntoView({block:'center', inline:'center'});
const r = el.getBoundingClientRect();
return {x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: r.width, h: r.height};
"""
        )
        self.check(send_coords["w"] > 0 and send_coords["h"] > 0, f"send button has zero size: {send_coords}")
        self.wd.actions(
            {
                "actions": [
                    {
                        "type": "pointer",
                        "id": "mouse",
                        "parameters": {"pointerType": "mouse"},
                        "actions": [
                            {"type": "pointerMove", "duration": 0, "x": int(send_coords["x"]), "y": int(send_coords["y"]), "origin": "viewport"},
                            {"type": "pointerDown", "button": 0},
                            {"type": "pause", "duration": 100},
                        ],
                    }
                ]
            }
        )
        self.wait("preview disabled while send held", lambda: self.disabled("#preview-plan"))
        held_status = self.status()
        self.eq(held_status["launch_thread_count"], before["launch_thread_count"], "launchThread called on pointerdown")
        self.eq(held_status["dispatch_count"], before["dispatch_count"], "dispatch called on pointerdown")
        composer_coords = self.js(
            r"""
const el = document.getElementById('composer');
el.scrollIntoView({block:'center', inline:'center'});
const r = el.getBoundingClientRect();
return {x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: r.width, h: r.height};
"""
        )
        self.check(composer_coords["w"] > 0 and composer_coords["h"] > 0, f"composer has zero size: {composer_coords}")
        try:
            self.wd.actions(
                {
                    "actions": [
                        {
                            "type": "pointer",
                            "id": "mouse",
                            "parameters": {"pointerType": "mouse"},
                            "actions": [
                                {"type": "pointerMove", "duration": 50, "x": int(composer_coords["x"]), "y": int(composer_coords["y"]), "origin": "viewport"},
                                {"type": "pointerUp", "button": 0},
                                {"type": "pause", "duration": 100},
                            ],
                        }
                    ]
                }
            )
        finally:
            self.wd.clear_actions()
        self.wait("preview re-enabled after pointer released off send", lambda: not self.disabled("#preview-plan"))
        after = self.status()
        self.eq(after["launch_thread_count"], before["launch_thread_count"], "launchThread called by pointer hold sequence")
        self.eq(after["dispatch_count"], before["dispatch_count"], "dispatch called by pointer hold sequence")
        self.eq(self.value("#composer"), held_prompt, "composer content changed by pointer hold sequence")
        self.check(not self.exists("#row-item-reply-1"), "unexpected timeline row after held pointer")
        self.clear_composer_real()
        self.check(self.disabled("#preview-plan"), "preview should be disabled after clearing composer")
        self.meta["newThreadHeld"] = {
            "pointerDownDisabledPreview": True,
            "pointerUpReenabledPreview": True,
            "launchThreadCount": after["launch_thread_count"],
            "dispatchCountUnchanged": after["dispatch_count"] == before["dispatch_count"],
        }

    def _preview_boundaries(self):
        self.eq(self.attr(".preview", "title"), "Preview multi-thread plan", "disabled tooltip")
        self.eq(self.attr(".preview", "tabindex"), "0", "disabled tooltip keyboard access")
        for size in (32768, 524288, 524289):
            source = "é" * (size // 2) + "x" * (size % 2)
            self.check(self.synthetic_paste("#composer", source)["prevented"], "paste must fold")
            self.wait("folded at UTF-8 byte boundary", lambda: f"{size} bytes" in self.text(".composer"))
            self.click_selector("#preview-plan")
            if size > 524288:
                self.wait_exists(".alert")
                self.check("512 KiB" in self.text(".alert"), "missing size diagnostic")
                self.check(not self.exists("#plan-source"), "oversize paste navigated")
                self.click_selector(".alert button")
            else:
                self.wait_exists("#plan-source")
                self.eq(self.value("#plan-source"), source, "UTF-8 source at limit")
                self.wd.request("POST", self.wd._sp("/back"), {})
                self.wait_exists("#composer")
            self.click_button_text("Remove pasted text", scope=".composer")
            self.wait("empty composer", lambda: self.disabled("#preview-plan"))

    def _markdown_upload_and_preview(self):
        assert self.wd is not None
        self.check(self.value("#composer") == "", "composer must be empty before markdown upload")
        self.md_path = self.temp_dir / "plan-notes.md"
        md_text = "# Plan Notes\n\nMarkdown notes uploaded through the browser file input.\n"
        md_bytes = md_text.encode("utf-8")
        self.md_path.write_bytes(md_bytes)
        assert self.wd is not None
        self.wd.send_keys(self.wd.find("#files"), str(self.md_path))
        self.wait_status(
            "attachment 204 upload recorded",
            lambda s: len(s["attachments"]["uploads"]) >= 1
            and any(u.get("status") == 204 and u.get("bytes") == len(md_bytes) for u in s["attachments"]["uploads"]),
            timeout=25.0,
        )
        status = self.status()
        upload = status["attachments"]["uploads"][-1]
        self.eq(upload.get("status"), 204, "upload status")
        self.eq(upload.get("bytes"), len(md_bytes), "upload bytes")
        self.eq(upload.get("sha256"), hashlib.sha256(md_bytes).hexdigest(), "upload sha256")
        created = status["attachments"]["created_upload_urls"]
        self.check(any(c["name"] == "plan-notes.md" and c["sizeBytes"] == len(md_bytes) for c in created), f"upload URL request missing: {created}")
        self.check(
            isinstance(status["attachments"]["uploads"], list) and status["attachments"]["uploads"][-1].get("accepted") is True,
            "upload was not accepted",
        )
        self.wait("md chip visible", lambda: any("plan-notes.md" in t for t in self.button_texts(".composer")), timeout=25.0)
        self.wait("preview enabled for md file", lambda: not self.disabled("#preview-plan"))
        self.wait("md draft saved", lambda: self.attr("#composer", "data-saved") == "true")
        self.check(not self.status()["attachments"]["assets_created"], "asset URL minted before preview")
        self.click_selector("#preview-plan")
        self.wait("studio URL", lambda: self.js("return location.pathname;") == "/execution-plans", timeout=25.0)
        self.wait_exists("#plan-source", timeout=25.0)
        self.wait("md plan source exact", lambda: self.value("#plan-source") == md_text, timeout=25.0)
        href = self.js("return location.href;")
        self.check("#" not in href and "Markdown" not in href and "Plan%20Notes" not in href, f"raw plan text leaked into URL: {href}")
        query = self.js("return location.search;")
        self.eq(query, f"?env={fixture.ENV_ID}&project={fixture.PROJECT_ID}", "studio query")
        self.wait("md graph revision", lambda: bool(self.attr("#graph", "data-revision")), timeout=30.0)
        self.wait_status("md asset created", lambda s: len(s["attachments"]["assets_created"]) >= 1)
        status = self.status()
        asset = status["attachments"]["assets_created"][-1]
        relative_url = asset["relativeUrl"]
        self.check(relative_url.startswith("/api/assets/") and relative_url.endswith("/plan-notes.md"), f"asset relativeUrl shape: {relative_url}")
        self.check(asset.get("fileName") == "plan-notes.md", f"asset fileName: {asset}")
        self.wait_status("browser fetched ticketed asset", lambda s: any(r.get("status") == 200 and r.get("bytes") == len(md_bytes) for r in s["attachments"]["asset_requests"]))
        # Fetch the ticketed URL without a browser session cookie: the ticket itself authorizes.
        direct = self.server.get(relative_url, {"Accept-Encoding": "identity"})
        self.eq(direct.status, 200, "ticketed asset HTTP status")
        self.eq(direct.body, md_bytes, "ticketed asset bytes")
        wrong = relative_url.rsplit("/", 1)[0] + "/wrong-name.md"
        self.eq(self.server.get(wrong).status, 404, "ticketed asset wrong filename status")
        self.eq(self.server.get("/api/assets/not-a-ticket/plan-notes.md").status, 404, "invalid asset ticket status")
        self.assert_no_page_errors("md studio")
        self.assert_no_external("md studio")
        self.meta["markdown"] = {
            "path": str(self.md_path),
            "bytes": len(md_bytes),
            "sha256": hashlib.sha256(md_bytes).hexdigest(),
            "uploadStatus": upload["status"],
            "assetUrl": relative_url,
            "assetBytes": len(direct.body),
            "ticketedAssetStatus": direct.status,
        }

        # Back to new thread; remove the retained md chip before pasting the golden plan.
        self.wd.request("POST", self.wd._sp("/back"), {})
        self.wait("new thread URL after studio", lambda: self.js("return location.pathname;") == f"/{fixture.ENV_ID}/new/{fixture.PROJECT_ID}")
        self.wait_exists("#composer")
        self.wait("md chip retained on new thread", lambda: any("plan-notes.md" in t for t in self.button_texts(".composer")))
        self.click_button_text("plan-notes.md ×", exact=True, scope=".composer")
        self.wait("md chip removed", lambda: all("plan-notes.md" not in t for t in self.button_texts(".composer")))
        self.wait("preview disabled after chip removal", lambda: self.disabled("#preview-plan"))
        self.eq(self.value("#composer"), "", "composer unexpectedly non-empty after chip removal")
        self.wait_exists("#preview-plan")
        self.wait_exists("#composer")

    def _golden_paste_and_plan_flow(self):
        assert self.wd is not None
        before = self.status()
        uploads_before = len(before["attachments"]["created_upload_urls"])
        assets_before = len(before["attachments"]["assets_created"])
        self.eq(self.value("#composer"), "", "composer must be empty before golden paste")
        result = self.synthetic_paste("#composer", self.golden)
        self.check(result.get("clipboardPresent"), f"ClipboardEvent.clipboardData unavailable: {result}")
        self.check(result.get("clipboardTextMatches"), f"ClipboardEvent clipboardData text mismatch: {result}")
        self.check(result.get("prevented"), f"composer paste handler did not preventDefault: {result}")
        byte_count = len(self.golden.encode("utf-8"))
        self.wait(
            "folded pasted text UI",
            lambda: any(t.startswith("Pasted text ·") and f"{byte_count} bytes" in t for t in self.button_texts(".composer")),
        )
        self.wait("remove pasted text button", lambda: any(t == "Remove pasted text" for t in self.button_texts(".composer")))
        self.eq(self.value("#composer"), "", "folded composer textarea should be empty")
        self.wait("preview enabled for folded pasted text", lambda: not self.disabled("#preview-plan"))
        mid = self.status()
        self.eq(len(mid["attachments"]["created_upload_urls"]), uploads_before, "pasted text was uploaded before preview")
        self.eq(len(mid["attachments"]["assets_created"]), assets_before, "pasted text created asset before preview")
        self.meta["foldedPaste"] = {"folded": True, "bytes": byte_count, "clipboardEvent": True}

        self.click_selector("#preview-plan")
        self.wait("studio URL after paste preview", lambda: self.js("return location.pathname;") == "/execution-plans", timeout=25.0)
        self.wait_exists("#plan-source", timeout=25.0)
        self.wait("golden plan source exact", lambda: self.value("#plan-source") == self.golden, timeout=25.0)
        self.eq(len(self.value("#plan-source")), fixture.GOLDEN_PLAN_LENGTH, "plan source length")
        self.wait("studio graph fresh", lambda: bool(self.attr("#graph", "data-revision")), timeout=30.0)
        revision = self.attr("#graph", "data-revision")
        self.check(revision is not None and int(revision) >= 1, f"graph data-revision invalid: {revision!r}")
        self.wait("graph wave 1", lambda: "Wave 1" in self.text("#graph"), timeout=30.0)
        graph_text = self.text("#graph")
        self.check("Wave 9" in graph_text, f"graph missing Wave 9: {graph_text[:500]!r}")
        self.check("T0" in graph_text and "FINAL" in graph_text, "graph missing thread labels")
        self.check("Commissioned" in self.text(".studio"), "commissioning fixture not rendered")
        self.send_selector("#plan-source", " ")
        self.press_key(KEYS["BACKSPACE"])
        self.wait("latest worker revision", lambda: int(self.attr("#graph", "data-revision") or 0) >= int(revision) + 2)
        self.eq(self.value("#plan-source"), self.golden, "worker discarded a newer edit")
        self.check("Wave 9" in self.text("#graph"), "stale graph after coalesced edits")
        status = self.status()
        self.check(status["execution_plans"]["context_calls"] >= 1, "executionPlans.context not called")
        self.check(status["execution_plans"]["commissioning_calls"] >= 1, "executionPlans.commissioning not called")
        self.check(status["execution_plans"]["list_calls"] >= 1, "executionPlans.list not called")
        self.wait("Check button enabled", lambda: self.js("const b=[...document.querySelectorAll('.studio button')].find(x=>x.textContent.trim()==='Check'); return !!b && !b.disabled;"), timeout=30.0)
        self.click_button_text("Check", exact=True, scope=".studio")
        self.wait_status("executionPlans.check called", lambda s: s["execution_plans"]["check_calls"] >= 1)
        check_status = self.status()
        check_log = check_status["execution_plans"]["checks"][-1]
        self.eq(check_log.get("sourceLength"), fixture.GOLDEN_PLAN_LENGTH, "check source length")
        self.eq(check_log.get("sourceSha256"), self.golden_sha, "check source sha256")
        self.eq(check_log.get("hasGraph"), True, "check returned null graph")
        self.eq(check_log.get("threads"), 26, "check graph threads")
        self.eq(check_log.get("edges"), 59, "check graph edges")
        self.eq(check_log.get("waves"), 9, "check graph waves")
        self.wait("Bindings details rendered", lambda: "Bindings" in self.text("#graph"))
        self.wait("Prepare plan enabled", lambda: self.js("const b=[...document.querySelectorAll('.studio button')].find(x=>x.textContent.trim()==='Prepare plan'); return !!b && !b.disabled;"))
        self.click_button_text("Prepare plan", exact=True, scope=".studio")
        self.wait_status("executionPlans.prepare called", lambda s: s["execution_plans"]["prepare_calls"] >= 1)
        self.wait("Prepared: plan-1 visible", lambda: "Prepared: plan-1" in self.text(".studio"))
        self.assert_no_page_errors("plan check/prepare")
        self.assert_no_external("plan check/prepare")

        # The gate and node arrive in separate revisions after the initial snapshot.
        self.click_button_text("Execution run", exact=True, scope=".studio")
        self.wait_exists(".runs", timeout=15.0)
        self.wait_status("executionRuns.list called", lambda s: s["execution_runs"]["list_calls"] >= 1)
        self.wait(
            "run-1 summary button",
            lambda: any(t == "run-1 · running" for t in self.button_texts(".runs")),
            timeout=15.0,
        )
        self.click_button_text("run-1 · running", exact=True, scope=".runs")
        self.wait_status(
            "executionRuns.get and events called",
            lambda s: s["execution_runs"]["get_calls"] >= 1
            and s["execution_runs"]["events_calls"] >= 1
            and s["execution_runs"]["events_emitted"] >= 1,
        )
        run_status = self.status()
        run_info = run_status["execution_runs"]
        self.eq(run_info.get("get_revision"), 0, "executionRuns.get snapshot revision")
        self.check(run_info.get("event_payloads"), "no executionRuns.events payload recorded")
        delta = run_info["event_payloads"][-1]
        self.eq(delta["run"]["revision"], 2, "executionRuns.events delta revision")
        self.check(isinstance(delta.get("changedNodes"), list) and len(delta["changedNodes"]) >= 1, f"delta changedNodes missing: {delta}")
        changed = delta["changedNodes"][0]
        self.eq(changed["planThreadId"], "T0", "delta changed node id")
        self.eq(changed["status"], "passed", "delta changed node status")
        self.eq(changed["peakTokensObserved"], 123456, "delta changed node peak tokens")
        self.wait("RunDrawer revision 2 applied", lambda: "Running · revision 2" in self.text(".runs"), timeout=20.0)
        self.wait("RunDrawer T0 passed node", lambda: "T0 · Passed · 123456 tokens" in self.text(".runs"), timeout=20.0)
        self.check("review · Satisfied" in self.text(".runs"), "gate from revision 1 lost")
        self.check("build · Approved · 1/1 approved" in self.text(".runs"), "phase update missing")
        self.assert_no_page_errors("run drawer")
        self.assert_no_external("run drawer")
        self.meta["plan"] = {
            "sourceLength": len(self.golden),
            "sourceSha256": self.golden_sha,
            "graphRevision": revision,
            "checkGraph": {"threads": 26, "edges": 59, "waves": 9},
            "preparedPlanId": "plan-1",
            "runs": {
                "listCalls": run_info["list_calls"],
                "getCalls": run_info["get_calls"],
                "getRevision": run_info["get_revision"],
                "eventsCalls": run_info["events_calls"],
                "eventsEmitted": run_info["events_emitted"],
                "deltaRevision": delta["run"]["revision"],
                "changedNodes": delta["changedNodes"],
                "uiRevisionApplied": True,
            },
        }

        # Return to existing thread for terminal and screenshots.
        self.click_selector("#thread-t1")
        self.wait("back on /env1/t1", lambda: self.js("return location.pathname;") == f"/{fixture.ENV_ID}/{fixture.THREAD_ID}")
        self.wait_exists("#timeline")
        self.wait_exists("#composer")
        self.wait_exists("#terminal")
        self.wait_exists("#row-item-initial")

    def _terminal_flow(self):
        assert self.wd is not None
        pre_status = self.status()
        self.eq(pre_status["ghostty_requests"], [], "Ghostty wasm was fetched before opening terminal")
        self.eq(pre_status["terminal_attach_count"], 0, "terminal attached before opening terminal")
        globals_info = self.js(
            "return {vt: window.canicodeVt, pty: window.canicodePty, bootstrap: window.canicodeBootstrap};"
        )
        for name in ("vt", "pty"):
            value = globals_info.get(name)
            self.check(
                isinstance(value, str) and value.startswith("/assets/") and not any(ch in value for ch in "\\?#"),
                f"window.canicode{name.capitalize()} invalid before terminal: {value!r}",
            )
        self.check(isinstance(globals_info.get("bootstrap"), str) and globals_info["bootstrap"], f"window.canicodeBootstrap invalid: {globals_info!r}")
        early_urls = self.js(
            "return {requests: (window.__canicodeTestRequests||[]).map(r=>r.url), resources: performance.getEntriesByType('resource').map(r=>r.name)};"
        )
        for source in ("requests", "resources"):
            for url in early_urls.get(source, []):
                self.check("ghostty" not in url.lower(), f"Ghostty fetched before terminal open ({source}): {url}")
        self.meta["vtGlobals"] = globals_info
        self.meta["ghosttyBeforeTerminal"] = {"requests": len(early_urls.get("requests", [])), "ghostty": 0}

        self.click_selector("#terminal")
        self.wait("terminal drawer open", lambda: self.js("const d=document.getElementById('drawer'); return !!d && d.open === true;"), timeout=15.0)
        self.wait_exists("#pty", timeout=15.0)
        self.wait("pty enabled after snapshot", lambda: self.js("const el=document.getElementById('pty'); return !!el && !el.disabled;"), timeout=30.0)
        self.wait_status("terminal attach called", lambda s: s["terminal_attach_count"] >= 1 and s["terminal_live_sent"] >= 1)
        self.wait(
            "terminal screen snapshot/live",
            lambda: "SNAPSHOT_DA1" in self.text("#drawer pre.screen") and "LIVE_DA1" in self.text("#drawer pre.screen"),
            timeout=20.0,
        )
        self.wait_status("terminal reply/ACK", lambda s: s["terminal_reply_seen"] and s["terminal_ack_sent"] >= 1)
        status = self.status()
        terminal = status["terminal"]
        self.eq(status["terminal_attach_count"], terminal["attach_count"], "terminal attach_count top-level alias")
        self.check(status["terminal_reply_seen"] is True, "terminal_reply_seen not set")
        reply_data = status["terminal_reply_data"]
        self.check(isinstance(reply_data, str) and "\x1b[?62;22c" in reply_data, f"unexpected terminal reply data: {reply_data!r}")
        printable_reply = reply_data.replace("\x1b", "ESC")
        self.wait(
            "terminal ACK visible",
            lambda: ("ACK_REPLY:" + printable_reply) in self.text("#drawer pre.screen"),
            timeout=15.0,
        )
        self.wait_status("both Ghostty wasm assets requested", lambda s: len({r.get("sha256") for r in s["ghostty_requests"]}) >= 2)
        status = self.status()
        ghostty = status["ghostty_requests"]
        digests = {entry.get("sha256") for entry in ghostty}
        for digest, (label, size) in fixture.EXPECTED_GHOSTTY.items():
            self.check(digest in digests, f"Ghostty wasm {label} not requested by browser: {[(e.get('path'), e.get('sha256')) for e in ghostty]}")
        for entry in ghostty:
            self.eq(entry.get("status"), 200, "Ghostty wasm HTTP status")
            self.check(str(entry.get("path", "")).startswith("/assets/"), f"Ghostty path not under /assets/: {entry.get('path')!r}")
            self.eq(entry.get("contentType"), "application/wasm", "Ghostty wasm content-type")
            cache = entry.get("cacheControl", "")
            self.check("immutable" in cache and "max-age=31536000" in cache, f"Ghostty cache policy: {cache!r}")
            self.check(entry.get("contentEncoding") in ("br", "gzip", "identity"), f"Ghostty content encoding: {entry.get('contentEncoding')!r}")
            expected_label, expected_size = fixture.EXPECTED_GHOSTTY[entry["sha256"]]
            self.eq(entry.get("rawBytes"), expected_size, f"Ghostty raw size for {expected_label}")
            self.eq(entry.get("encoding"), entry.get("contentEncoding"), "Ghostty encoding field mismatch")
            self.check(entry.get("bytes") is not None and entry.get("bytes") >= 0, "Ghostty wire bytes missing")
        self.meta["ghosttyAfterTerminal"] = [
            {"path": e.get("path"), "sha256": e.get("sha256"), "encoding": e.get("contentEncoding"), "contentType": e.get("contentType"), "bytes": e.get("bytes")}
            for e in ghostty
        ]

        # Terminal paste: deterministic 90,100-byte ASCII payload via a real ClipboardEvent.
        paste_text = fixture.TERMINAL_PASTE_PAYLOAD.decode("ascii")
        self.eq(len(paste_text), fixture.TERMINAL_PASTE_BYTES, "terminal paste fixture chars")
        paste_result = self.synthetic_paste("#pty", paste_text)
        self.check(paste_result.get("clipboardPresent"), f"pty ClipboardEvent.clipboardData unavailable: {paste_result}")
        self.check(paste_result.get("clipboardTextMatches"), f"pty ClipboardEvent clipboardData text mismatch: {paste_result}")
        self.check(paste_result.get("prevented"), f"pty paste handler did not preventDefault: {paste_result}")
        self.wait_status(
            "terminal paste fully written",
            lambda s: s["terminal_write_chunks"] > 1 and s["terminal_paste_bytes"] == fixture.TERMINAL_PASTE_BYTES and s["terminal_paste_sha256"] == fixture.TERMINAL_PASTE_SHA256 and s["terminal_paste_ok"] is True,
            timeout=30.0,
        )
        status = self.status()
        terminal = status["terminal"]
        self.eq(terminal["reply_writes"], 1, "only live DA1 should produce a reply")
        self.eq(status["terminal_write_chunks"], terminal["write_chunks"], "terminal write chunk alias")
        self.eq(status["terminal_paste_bytes"], fixture.TERMINAL_PASTE_BYTES, "terminal paste bytes")
        self.eq(status["terminal_paste_sha256"], fixture.TERMINAL_PASTE_SHA256, "terminal paste sha256")
        self.check(status["terminal_paste_ok"] is True, "terminal_paste_ok is false")
        self.check(status["terminal_write_chunks"] > 1, f"terminal paste was not chunked: {status['terminal_write_chunks']}")
        lengths = status["terminal_write_utf16_lengths"]
        self.eq(len(lengths), status["terminal_write_chunks"], "terminal UTF-16 chunk count")
        self.check(all(0 < length <= 65536 for length in lengths), f"terminal chunk length exceeds 65536: {lengths}")
        self.eq(sum(lengths), fixture.TERMINAL_PASTE_BYTES, "terminal chunk length sum")
        self.eq(terminal["reply_seen"], True, "terminal reply_seen nested")
        self.eq(terminal["paste_ok"], True, "terminal paste_ok nested")
        self.assert_no_page_errors("terminal")
        self.assert_no_external("terminal")
        self.meta["terminal"] = {
            "attachCount": status["terminal_attach_count"],
            "liveSent": status["terminal_live_sent"],
            "replyData": status["terminal_reply_data"],
            "ackSent": status["terminal_ack_sent"],
            "snapshotMarker": "SNAPSHOT_DA1",
            "liveMarker": "LIVE_DA1",
            "writeChunks": status["terminal_write_chunks"],
            "writeUtf16Lengths": lengths,
            "pasteBytes": status["terminal_paste_bytes"],
            "pasteSha256": status["terminal_paste_sha256"],
            "pasteExpectedSha256": fixture.TERMINAL_PASTE_SHA256,
            "pasteOk": status["terminal_paste_ok"],
        }
        # Close the drawer to leave a deterministic page for screenshots.
        self.click_button_text("Close", exact=True, scope="#drawer")
        self.wait_gone("#drawer")

    def _screenshots(self):
        assert self.wd is not None
        output_dir = self.dist.resolve().parent
        output_dir.mkdir(parents=True, exist_ok=True)
        actual = {}
        for label, width, height in (("narrow", 390, 844), ("wide", 1440, 900)):
            if self.browser == "firefox":
                # Firefox's outer chrome has a 500px minimum. Resize the tab itself.
                context = self.wd.request("GET", self.wd._sp("/window"))
                with connect(self.bidi, proxy=None) as ws:
                    ws.send(json.dumps({
                        "id": 1, "method": "browsingContext.setViewport",
                        "params": {"context": context, "viewport": {"width": width, "height": height}},
                    }))
                    response = json.loads(ws.recv(timeout=5))
                    self.eq(response["type"], "success", f"Firefox viewport: {response}")
            else:
                self.wd.set_window_rect(width, height)
            self.wait(f"{label} viewport", lambda: self.js("return innerWidth") == width, timeout=5)
            rect = self.wd.window_rect()
            inner = self.js("return {w: innerWidth, h: innerHeight, dpr: devicePixelRatio};")
            png = self.wd.screenshot()
            self.check(png.startswith(b"\x89PNG\r\n\x1a\n"), f"{label} screenshot is not a PNG")
            self.check(len(png) > 2000, f"{label} screenshot suspiciously small ({len(png)} bytes)")
            path = output_dir / f"canicode-web-{self.browser}-origin{self.origin_index}-{label}.png"
            path.write_bytes(png)
            self.screenshots.append(str(path))
            actual[label] = {"css": inner, "windowRect": rect, "pngBytes": len(png), "path": str(path)}
        self.wd.set_window_rect(1440, 900)
        self.meta["screenshots"] = actual
        self.assert_no_page_errors("screenshots")
        self.assert_no_external("screenshots")

    def _final_audit(self):
        self.assert_no_page_errors("final")
        self.assert_no_external("final")
        status = self.status()
        required_methods = [
            "server.getConfig",
            "orchestration.subscribeShell",
            "orchestration.subscribeThread",
            "composerDrafts.subscribe",
            "composerDrafts.sync",
            "orchestration.dispatchCommand",
            "attachments.createUploadUrl",
            "assets.createUrl",
            "executionPlans.context",
            "executionPlans.commissioning",
            "executionPlans.list",
            "executionPlans.check",
            "executionPlans.prepare",
            "executionRuns.list",
            "executionRuns.get",
            "executionRuns.events",
            "terminal.attach",
            "terminal.write",
        ]
        missing = [method for method in required_methods if method not in status["methods"]]
        self.eq(missing, [], "required protocol methods not observed")
        self.eq(status["unknown_methods"], [], "unhandled protocol methods observed")
        self.check("orchestration.launchThread" not in status["methods"] and status["launch_thread_count"] == 0, "launchThread was called by held-send scenario")
        # Core required DOM/contract points re-verified at final state.
        final_snapshot = self.js(
            r"""
return {
  path: location.pathname,
  timeline: !!document.getElementById('timeline'),
  composer: !!document.getElementById('composer'),
  send: !!document.getElementById('send'),
  newThread: !!document.getElementById('new-thread'),
  threadT1: !!document.getElementById('thread-t1'),
  terminal: !!document.getElementById('terminal'),
  rowInitial: !!document.getElementById('row-item-initial'),
  replyRow: !!document.getElementById('row-item-reply-1'),
  alert: document.querySelector('.alert')?.textContent || null
};
"""
        )
        self.check(final_snapshot["timeline"] and final_snapshot["composer"] and final_snapshot["send"] and final_snapshot["newThread"] and final_snapshot["threadT1"], f"required DOM missing: {final_snapshot}")
        self.check(final_snapshot["terminal"] and final_snapshot["rowInitial"], f"existing thread DOM missing: {final_snapshot}")
        self.check(final_snapshot["alert"] is None, f"final UI alert: {final_snapshot['alert']!r}")
        self.eq(final_snapshot["path"], f"/{fixture.ENV_ID}/{fixture.THREAD_ID}", "final pathname")
        # Plan source/textarea/IDs from earlier flows are covered in their stages; include key flags in report.
        self.meta["final"] = {
            "pathname": final_snapshot["path"],
            "dom": final_snapshot,
            "methodCounts": status["methods"],
            "unknownMethods": status["unknown_methods"],
            "dispatchCount": status["dispatch_count"],
            "heldDispatchCount": status["held_dispatch_count"],
            "releasedDispatches": status["released_dispatches"],
            "launchThreadCount": status["launch_thread_count"],
            "composer": status["composer"],
            "executionPlans": status["execution_plans"],
            "executionRuns": status["execution_runs"],
            "attachments": status["attachments"],
            "terminalCounts": {
                "attach": status["terminal_attach_count"],
                "replySeen": status["terminal_reply_seen"],
                "writeChunks": status["terminal_write_chunks"],
                "pasteOk": status["terminal_paste_ok"],
            },
            "externalViolations": self.external_violations,
        }


def check_binaries() -> dict[str, str]:
    binaries = {}
    missing = []
    for name in REQUIRED_BINARIES:
        path = shutil.which(name)
        if not path:
            missing.append(name)
        else:
            binaries[name] = path
    if missing:
        raise HarnessError(f"required browser/driver binaries not found on PATH: {', '.join(missing)}")
    return binaries


def run_origin(
    origin_info: dict,
    origin_index: int,
    dist: Path,
    binaries: dict[str, str],
    brotli_path: str,
    golden: str,
    golden_sha: str,
    temp_root: Path,
    report: dict,
):
    origin = origin_info["origin"]
    server = None
    static_result = None
    try:
        server = FixtureServer(origin_info, dist, brotli_path)
    except Exception as error:
        report["runs"].append(
            {
                "ok": False,
                "origin": origin,
                "browser": "fixture-server",
                "stage": "server-start",
                "error": f"{type(error).__name__}: {error}",
                "traceback": traceback.format_exc(),
            }
        )
        report["origins"].append({"origin": origin, "ok": False, "error": f"{type(error).__name__}: {error}"})
        return
    try:
        try:
            static_result = StaticChecks(server, dist, brotli_path).run()
            report["static_checks"].append(static_result)
        except Exception as error:
            static_failure = {
                "ok": False,
                "origin": origin,
                "error": f"{type(error).__name__}: {error}",
                "traceback": traceback.format_exc(),
            }
            report["static_checks"].append(static_failure)
            report["failures"].append(static_failure)
        report["origins"].append({"origin": origin, "ok": bool(static_result), "static": bool(static_result)})
        for browser in BROWSERS:
            server.reset()
            scenario = BrowserScenario(
                browser=browser,
                origin_info=origin_info,
                server=server,
                dist=dist,
                binaries=binaries,
                golden=golden,
                golden_sha=golden_sha,
                temp_dir=temp_root,
                origin_index=origin_index,
            )
            run_record = {"origin": origin, "browser": browser, "ok": False}
            try:
                result = scenario.run()
                run_record.update(result)
                run_record["ok"] = True
            except Exception as error:
                try:
                    diagnostics_status = server.status()
                except Exception:
                    diagnostics_status = None
                run_record.update(
                    {
                        "ok": False,
                        "stage": scenario.stage,
                        "error": f"{type(error).__name__}: {error}",
                        "traceback": traceback.format_exc(),
                        "screenshots": scenario.screenshots,
                        "meta": scenario.meta,
                        "diagnostics": {
                            "externalViolations": scenario.external_violations,
                            "status": {
                                key: diagnostics_status.get(key)
                                for key in (
                                    "methods",
                                    "unknown_methods",
                                    "auth",
                                    "terminal",
                                    "attachments",
                                    "execution_plans",
                                    "execution_runs",
                                    "dispatch_count",
                                    "held_dispatch_count",
                                    "released_dispatches",
                                    "launch_thread_count",
                                    "ghostty_requests",
                                )
                            }
                            if diagnostics_status
                            else None,
                        },
                    }
                )
                report["failures"].append(
                    {
                        "origin": origin,
                        "browser": browser,
                        "stage": scenario.stage,
                        "error": run_record["error"],
                    }
                )
            report["runs"].append(run_record)
            report["screenshots"].extend(scenario.screenshots)
            try:
                server.reset()
            except Exception:
                pass
    finally:
        server.stop()


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if len(args) != 3:
        print("usage: python3 crates/canicode-web/tests/browser.py DIST IP1 IP2", file=sys.stderr)
        return 2
    dist_arg, ip1, ip2 = args
    report: dict = {
        "ok": False,
        "invocation": ["python3", "crates/canicode-web/tests/browser.py", dist_arg, ip1, ip2],
        "dist": str(Path(dist_arg).resolve()),
        "runs": [],
        "origins": [],
        "static_checks": [],
        "screenshots": [],
        "failures": [],
        "fixture": {
            "credential": CREDENTIAL,
            "environmentId": fixture.ENV_ID,
            "projectId": fixture.PROJECT_ID,
            "threadId": fixture.THREAD_ID,
            "goldenPlanLength": fixture.GOLDEN_PLAN_LENGTH,
            "goldenPlanSha256": fixture.GOLDEN_PLAN_SHA256,
            "terminalPasteBytes": fixture.TERMINAL_PASTE_BYTES,
            "terminalPasteSha256": fixture.TERMINAL_PASTE_SHA256,
            "ghostty": fixture.EXPECTED_GHOSTTY,
            "executionRunGetRevision": fixture.execution_run_snapshot()["revision"],
            "executionRunDeltaRevision": fixture.execution_run_delta()["run"]["revision"],
        },
    }
    temp_root = Path(tempfile.mkdtemp(prefix="canicode-web-browser-"))
    exit_code = 0
    try:
        binaries = check_binaries()
        report["binaries"] = binaries
        brotli_path = shutil.which("brotli")
        if not brotli_path:
            raise HarnessError("brotli executable not found on PATH (needed for br negotiation and verification)")
        report["brotli"] = brotli_path
        dist = Path(dist_arg).resolve()
        if not dist.is_dir():
            raise HarnessError(f"DIST directory does not exist: {dist}")
        for required in (dist / "index.html", dist / "assets"):
            if not required.exists():
                raise HarnessError(f"DIST is missing required build output: {required}")
        report["dist"] = str(dist)
        report["outputDir"] = str(dist.parent)
        golden, golden_sha = load_golden_plan()
        report["goldenPlan"] = {"length": len(golden), "sha256": golden_sha}
        origin_infos = [parse_origin(ip1), parse_origin(ip2)]
        if origin_infos[0]["origin"] == origin_infos[1]["origin"]:
            raise HarnessError(f"IP1 and IP2 resolve to the same origin {origin_infos[0]['origin']}")
        report["origins"] = [{"origin": info["origin"], "host": info["host"], "port": info["port"]} for info in origin_infos]
        # origins is replaced by per-origin results below; keep requested origins separately.
        report["requested_origins"] = report["origins"]
        for index, info in enumerate(origin_infos, start=1):
            run_origin(info, index, dist, binaries, brotli_path, golden, golden_sha, temp_root, report)
        report["ok"] = (
            not report["failures"]
            and len(report["runs"]) == len(BROWSERS) * len(origin_infos)
            and all(run.get("ok") for run in report["runs"])
            and all(static.get("ok") for static in report["static_checks"])
        )
        exit_code = 0 if report["ok"] else 1
    except HarnessError as error:
        report["failures"].append({"stage": "preflight", "error": f"{type(error).__name__}: {error}"})
        report["fatal"] = f"{type(error).__name__}: {error}"
        exit_code = 1
    except Exception as error:
        report["failures"].append({"stage": "unexpected", "error": f"{type(error).__name__}: {error}"})
        report["fatal"] = f"{type(error).__name__}: {error}\n{traceback.format_exc()}"
        exit_code = 1
    finally:
        shutil.rmtree(temp_root, ignore_errors=True)
    # Compact human summary followed by machine-readable report.
    print("Canicode web real-browser qualification")
    print(f"  dist: {report.get('dist')}")
    print(f"  ok: {report['ok']}")
    for static in report["static_checks"]:
        print(f"  static {static.get('origin')}: {'PASS' if static.get('ok') else 'FAIL'} {static.get('error', '')}")
    for run in report["runs"]:
        line = f"  {run.get('browser')} @ {run.get('origin')}: {'PASS' if run.get('ok') else 'FAIL'}"
        if not run.get("ok"):
            line += f" [{run.get('stage')}] {run.get('error')}"
        print(line)
    for shot in report["screenshots"]:
        print(f"  screenshot: {shot}")
    for failure in report["failures"]:
        print(f"  FAILURE: {failure}")
    print("CANICODE_BROWSER_REPORT " + json.dumps(report, separators=(",", ":"), ensure_ascii=False))
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
