#!/usr/bin/env python3
"""Cross-platform signed worker acceptance for Remote Harness §12.22/24/26/28.

Run python3 -I -B accept.py OLD_DIRECTORY NEW_DIRECTORY on the target OS.
Use two trusted local test builds with the same disposable publisher and
increasing versions. Each directory must contain rust-release.json and the
corresponding chamber-connector[-VERSION][.exe]. No signing key is needed.
Both builds must contain RH-25c. For just the single-instance and recovery
checks run python3 -I -B accept.py --recovery-only NEW_DIRECTORY. No inherited
user profile, signing key, system startup entry or browser is used.
With two RH-32 builds, --notify tests live publication and reconnect catch-up
after the initial periodic check has already completed.
Use --offline-restart to keep a staged update offline past the trial deadline.
"""
from __future__ import annotations

import argparse
import base64
import concurrent.futures
import contextlib
import hashlib
import http.server
import json
import os
import pathlib
import platform
import re
import secrets
import shutil
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
import uuid

Path = pathlib.Path
WINDOWS = sys.platform == "win32"
SUFFIX = ".exe" if WINDOWS else ""
MANAGER = "chamber-connector" + SUFFIX
TARGETS = {
    "win32": ("win32-x64", "windows-x64", {"amd64", "x86_64"}),
    "linux": ("linux-x64", "linux-x64", {"x86_64"}),
    "darwin": ("darwin-arm64", "macos-arm64", {"arm64", "aarch64"}),
}


def require(ok, message):
    # Remain effective under Python -O. Never print a credential or a raw frame.
    if not ok:
        raise RuntimeError(message)


def report(scenario, step, **fields):
    print(json.dumps({"case": scenario, "step": step, **fields}), flush=True)


def regular(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and not getattr(info, "st_file_attributes", 0) & 0x400,
            "unexpected linked file")
    return path


def digest(path):
    sha = hashlib.sha256()
    with regular(path).open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            sha.update(chunk)
    return sha.hexdigest()


class Release:
    def __init__(self, path):
        root = path.resolve(strict=True)
        raw = regular(root / "rust-release.json").read_bytes()
        require(len(raw) <= 16384, "oversize manifest")
        self.meta = json.loads(raw)
        m = self.meta
        require(set(m) == {"schema", "platform", "version", "bytes", "sha256", "signature"}
                and m["schema"] == 1 and m["platform"] == TARGETS[sys.platform][0],
                "wrong manifest or target")
        self.version = m["version"]
        require(re.fullmatch(r"(?:0|[1-9]\d{0,15})(?:\.(?:0|[1-9]\d{0,15})){2}", self.version),
                "invalid version")
        require(len(base64.b64decode(m["signature"], validate=True)) == 64, "invalid signing data")
        self.asset = "chamber-connector-" + self.version + SUFFIX
        self.exe = regular(root / (self.asset if (root / self.asset).is_file() else MANAGER))
        self.sha = m["sha256"]
        require(self.exe.stat().st_size == m["bytes"] and 0 < m["bytes"] <= 150 * 1024 * 1024
                and digest(self.exe) == self.sha, "package digest mismatch")


def environment(root):
    # Give the worker, manager and all future generations the same synthetic
    # account. Do not inherit OAuth keys, a browser, proxies or a user bus.
    env = {k: os.environ[k] for k in (
        "SystemRoot", "WINDIR", "PATHEXT", "SystemDrive", "ComSpec",
        "PROCESSOR_ARCHITECTURE", "OS", "ProgramFiles", "ProgramFiles(x86)",
    ) if k in os.environ}
    env["PATH"] = str(Path(env["SystemRoot"]) / "System32") if WINDOWS else "/usr/bin:/bin"
    env.update({"NO_PROXY": "*", "no_proxy": "*", "LANG": "C", "LC_ALL": "C",
                "USERNAME": "fixture", "USER": "fixture", "LOGNAME": "fixture"})
    for keys, name in (
        ("HOME USERPROFILE", "home"), ("APPDATA", "roaming"), ("LOCALAPPDATA", "local"),
        ("XDG_CONFIG_HOME", "config"), ("XDG_DATA_HOME", "data"),
        ("XDG_CACHE_HOME", "cache"), ("XDG_RUNTIME_DIR", "runtime"),
        ("XDG_STATE_HOME", "state"), ("TMPDIR TMP TEMP", "tmp"),
        ("CODEX_HOME", "codex"), ("KIMI_CODE_HOME", "kimi"),
        ("CLAUDE_CONFIG_DIR", "claude"), ("DSH_HOME", "dsh"),
    ):
        path = root / name
        path.mkdir(mode=0o700)
        for key in keys.split():
            env[key] = str(path)
    return env


class Profile:
    def __init__(self, case, release, standard=False):
        self.case = case
        self.parent = Path(tempfile.gettempdir()).resolve(strict=True)
        self.root = Path(tempfile.mkdtemp(prefix="rh24-life-", dir=self.parent))
        self.identity = self.root.lstat()
        self.marker = secrets.token_bytes(32)
        self.tag = self.root / ".fixture"
        self.tag.write_bytes(self.marker)
        self.env = environment(self.root)
        self.standard = standard
        self.state = self.root / "isolated"
        if standard:
            self.state = self.root / {
                "win32": "local/AgentChamber",
                "linux": "state/agent-chamber",
                "darwin": "home/Library/Application Support/Agent Chamber",
            }[sys.platform] / "remote-connector"
        self.project = self.root / "test project"
        self.project.mkdir(mode=0o700)
        self.source = release.exe
        self.manager = self.state / "bin" / MANAGER
        self.bound = None
        self.cleanup = False
        self.check()

    def check(self):
        require(self.root.parent == self.parent and self.root.name.startswith("rh24-life-")
                and self.root.resolve(strict=True) == self.root
                and os.path.samestat(self.identity, self.root.lstat())
                and regular(self.tag).read_bytes() == self.marker,
                "lost isolated root")
        for sub in (self.project, self.state, self.state / "bin",
                    self.state / "background", *(Path(self.env[k]) for k in (
                        "HOME", "CODEX_HOME", "KIMI_CODE_HOME", "CLAUDE_CONFIG_DIR",
                        "XDG_CONFIG_HOME", "XDG_STATE_HOME"))):
            if os.path.lexists(sub):
                require(sub.is_dir() and sub.resolve(strict=True) == sub
                        and self.root in sub.parents and not sub.is_symlink(),
                        "profile escaped the fixture")

    def command(self, *args, code=None, source=False, implicit=False):
        self.check()
        exe = self.source if source else self.manager
        require(not implicit or self.standard, "unexpected default profile")
        state = [] if implicit else ["--state-dir", self.state]
        return subprocess.run([regular(exe), *args, *state],
                              input=(code + "\n").encode() if code else b"",
                              cwd=self.root, env=self.env, capture_output=True,
                              timeout=65, creationflags=0x08000000 if WINDOWS else 0)

    def reject(self, *args, contains=None):
        result = self.command(*args, source=True, implicit=self.standard)
        require(result.returncode == 1 and not result.stdout and result.stderr
                and (not contains or contains.encode() in result.stderr),
                f"{self.case} {args[0]} did not fail as expected")

    def run(self, *args, code=None, failure=False, source=False, implicit=False):
        result = self.command(*args, code=code, source=source, implicit=implicit)
        require(len(result.stdout) < 65536 and result.stdout,
                f"{self.case} {args[0]} missing response, exit={result.returncode}")
        value = json.loads(result.stdout)
        require(isinstance(value, dict), "invalid CLI response")
        pending = args[0] == "uninstall" and value.get("cleanupPending") is True
        require(result.returncode == (1 if failure or pending else 0),
                f"{self.case} {args[0]} exited {result.returncode} unexpectedly")
        return value

    def version(self, release):
        result = subprocess.run([release.exe, "--version"], cwd=self.root, env=self.env,
                                input=b"", capture_output=True, timeout=15,
                                creationflags=0x08000000 if WINDOWS else 0)
        require(result.returncode == 0 and result.stdout.decode().strip() == release.version,
                "version mismatch")

    def check_binding(self, site, status):
        require(status.get("paired") is True and status.get("endpointId") == site.endpoint,
                "device identity changed")
        require(status.get("startup") is False and not status.get("startupIssue")
                and not status.get("startupConflict"), "unexpected startup lookup or conflict")
        require(not (self.state / "desktop").exists(), "Codex Desktop unexpectedly enabled")
        require(not (self.state / "startup.sealed").exists(), "startup unexpectedly requested")
        fingerprint = digest(self.state / "binding.v1")
        if self.bound is None:
            self.bound = fingerprint
        require(self.bound == fingerprint and site.redemptions == 1, "device was rebound")
        require(regular(self.state / (site.endpoint + ".sqlite")).stat().st_size > 0,
                "device journal missing")

    def close(self):
        self.check()
        if self.cleanup and self.state.is_dir():
            # Do not clean a directory while the signed worker can still use
            # it. Only request shutdown through its authenticated manager.
            stopped = self.run("stop", source=True)
            require(stopped.get("running") is False, "could not stop isolated worker")
        self.check()
        shutil.rmtree(self.root)


class Handler(http.server.BaseHTTPRequestHandler):
    """The synthetic API and the split web origin have distinct listeners."""
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def send_body(self, value, status=200):
        data = json.dumps(value).encode()
        self.send_response(status)
        self.send_header("Connection", "close")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(data)
        self.close_connection = True

    def do_POST(self):
        site = self.server.site
        require(self.server.role == "api" and self.path == "/api/v1/remote/pairings/redeem",
                "unexpected authorization endpoint")
        size = int(self.headers.get("Content-Length", 0))
        require(0 < size < 4096, "unexpected request size")
        body = json.loads(self.rfile.read(size))
        require(body == {"name": "fixture", "code": site.code} and not site.redemptions,
                "one-use code mismatch")
        site.redemptions += 1
        self.send_body({"data": {"endpointId": site.endpoint, "token": site.token}})

    def do_GET(self):
        site = self.server.site
        if self.server.role == "api":
            require(self.path == "/ws/remote", "unknown API path")
            if site.offline:
                self.send_body({}, 503)
                return
            self.websocket(site)
            return
        require(self.headers.get("Authorization") is None, "credential reached package host")
        prefix = "/connector/" + TARGETS[sys.platform][1] + "/"
        release, fault = site.offer
        if self.path == prefix + "rust-release.json":
            site.manifests += 1
            row = dict(release.meta)
            if fault == "signature":
                bad = bytearray(base64.b64decode(row["signature"]))
                bad[0] ^= 1
                row["signature"] = base64.b64encode(bad).decode()
            self.send_body(row)
            return
        require(self.path == prefix + release.asset and fault != "signature",
                "unverified or misrouted download")
        site.downloads += 1
        self.send_response(200)
        self.send_header("Connection", "close")
        self.send_header("Content-Length", str(release.meta["bytes"]))
        self.send_header("Content-Type", "application/octet-stream")
        self.end_headers()
        self.close_connection = True
        with regular(release.exe).open("rb") as file:
            first = file.read(1)
            self.wfile.write(bytes([first[0] ^ 1]) if fault == "image" else first)
            shutil.copyfileobj(file, self.wfile, 1024 * 128)

    def frame(self):
        header = self.rfile.read(2)
        if not header:
            return None
        require(len(header) == 2 and header[0] in (0x81, 0x88) and header[1] & 128,
                "bad WebSocket frame")
        size = header[1] & 127
        if size == 126:
            size = struct.unpack("!H", self.rfile.read(2))[0]
        elif size == 127:
            size = struct.unpack("!Q", self.rfile.read(8))[0]
        require(size <= 512 * 1024, "oversize WebSocket frame")
        key = self.rfile.read(4)
        data = self.rfile.read(size)
        require(len(key) == 4 and len(data) == size, "truncated WebSocket frame")
        if header[0] == 0x88:
            return None
        return json.loads(bytes(v ^ key[i % 4] for i, v in enumerate(data)))

    def send_frame(self, frame):
        data = json.dumps(frame).encode()
        require(len(data) < 126, "oversize fixture reply")
        self.wfile.write(bytes([0x81, len(data)]) + data)

    def websocket(self, site):
        require(self.headers.get("Upgrade", "").lower() == "websocket"
                and self.headers.get("Authorization") == "Bearer " + site.token,
                "incorrect WebSocket transport or credential")
        self.close_connection = True
        self.connection.settimeout(50)
        if site.reject_once:
            # An unauthorized trial must not revoke the device. Only a
            # positive revocation frame is permitted to forget a binding.
            site.reject_once = False
            site.denied.set()
            self.send_body({}, 401)
            return
        nonce = self.headers["Sec-WebSocket-Key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
        accept = base64.b64encode(hashlib.sha1(nonce.encode()).digest()).decode()
        self.send_response(101)
        self.send_header("Upgrade", "websocket")
        self.send_header("Connection", "Upgrade")
        self.send_header("Sec-WebSocket-Accept", accept)
        self.end_headers()
        hello = self.frame()
        require(hello and hello.get("type") == "hello" and hello.get("version") == 1,
                "missing device handshake")
        rows = hello["workspaces"]
        require(len(rows) == 1 and rows[0]["label"] == "test project"
                and rows[0]["harness"] == "kimi-web" and "cwd" not in rows[0],
                "different workspace grant")
        if site.grants is None:
            site.grants = rows
        require(site.grants == rows, "workspace identity changed")
        site.connections += 1
        number = site.connections
        if site.fail_trial and number == 2:
            # Observe a genuine probation PID before ending this negotiation.
            # The next connection will receive one deterministic HTTP 401.
            site.probation.set()
            require(site.drop_trial.wait(13), "trial was not observed")
            site.reject_once = True
            return
        ready = {"type": "ready", "version": 1}
        if site.notify:
            require(self.headers.get("X-Chamber-Connector-Update") == TARGETS[sys.platform][1],
                    "wrong update channel")
            ready["connectorUpdate"] = True
        self.send_frame(ready)
        if site.notify and number > 1:
            self.send_frame({"type": "connectorRelease", "version": site.offer[0].version})
        if number == 1:
            site.ready_at = time.monotonic()
        while True:
            try:
                frame = self.frame()
            except (ConnectionResetError, ConnectionAbortedError):
                return
            if frame is None:
                return
            require(frame.get("type") == "ping", "unexpected data from an empty profile")
            if site.notify:
                if "connectorUpdate" in frame:
                    observation = frame["connectorUpdate"]
                    require(set(observation) <= {"version", "phase", "target"}, "local data leaked")
                    site.reports.append((number, observation["version"], observation["phase"]))
                self.send_frame({"type": "pong"})
                # Establish an idle, up-to-date installation before changing the
                # offer. Repeating a hint must not start a second download.
                if number == 1 and site.notify.is_set():
                    site.notify.clear()
                    if site.disconnect:
                        return
                    for _ in range(2):
                        self.send_frame({"type": "connectorRelease", "version": site.offer[0].version})
                continue
            require("connectorUpdate" not in frame, "unnegotiated worker report")
            if number == 1 and not site.release_pong.is_set():
                site.waiting.set()
                require(site.release_pong.wait(28), "heartbeat not released")
                if site.offline:
                    return
            self.send_frame({"type": "pong"})


class Loopback(http.server.ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, site, role):
        super().__init__(("127.0.0.1", 0), Handler)
        self.site = site
        self.role = role
        self.origin = "http://127.0.0.1:" + str(self.server_port)

    def handle_error(self, request, client_address):
        # A traceback of the handler would risk including synthetic credentials.
        err = sys.exc_info()[1]
        self.site.errors.append(str(err) if isinstance(err, RuntimeError) else type(err).__name__)


class Site:
    def __init__(self, release, fail_trial):
        self.endpoint = str(uuid.uuid4())
        self.code = secrets.token_urlsafe(24)
        self.token = "rh1_" + secrets.token_urlsafe(32)
        self.offer = (release, None)
        self.fail_trial = fail_trial
        self.redemptions = self.connections = self.manifests = self.downloads = 0
        self.grants = None
        self.notify = None
        self.reports = []
        self.disconnect = False
        self.offline = False
        self.ready_at = None
        self.errors = []
        self.waiting = threading.Event()
        self.release_pong = threading.Event()
        self.probation = threading.Event()
        self.drop_trial = threading.Event()
        self.denied = threading.Event()
        self.reject_once = False

    def check(self):
        if self.errors:
            raise RuntimeError("loopback contract failed, " + self.errors[0])

    @contextlib.contextmanager
    def serve(self):
        with Loopback(self, "api") as api, Loopback(self, "web") as web:
            workers = [threading.Thread(target=s.serve_forever, daemon=True) for s in (api, web)]
            for worker in workers:
                worker.start()
            try:
                yield api.origin, web.origin
            finally:
                self.release_pong.set()
                self.drop_trial.set()
                api.shutdown()
                web.shutdown()
                for worker in workers:
                    worker.join()
        self.check()


def run_recovery(release):
    case = "account-recovery"
    profile = Profile(case, release, standard=True)
    site = Site(release, False)
    site.release_pong.set()

    def race(expected_connections, first=False):
        def caller(index):
            # Simulate both a normal invocation and an internal invocation
            # naming the exact same default path.
            args = ("install", "--no-startup") if first or index % 3 == 0 else ("start",)
            return profile.run(*args, source=True, implicit=index % 2 == 0)

        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
            responses = list(pool.map(caller, range(6)))
        for value in responses:
            profile.check_binding(site, value)
        pids = {r.get("pid") for r in responses}
        require(len(pids) == 1 and None not in pids, "callers did not join one worker")
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            site.check()
            row = profile.run("status")
            if row.get("online"):
                break
            time.sleep(0.2)
        require(row.get("online") and row.get("pid") in pids
                and site.connections == expected_connections, "duplicate or missing lease")
        report(case, "joined", callers=len(responses), pid=row["pid"], connections=site.connections)

    def remove_installation():
        for _ in range(5):
            row = profile.run("uninstall", source=True)
            if not row.get("cleanupPending"):
                break
            time.sleep(0.5)
        require(not row["installed"] and not row["running"] and row["paired"],
                "could not uninstall while preserving authorization")

    try:
        with site.serve() as (api, web):
            profile.cleanup = True
            profile.run("pair", "--legacy", "--server", api, "--web-origin", web,
                        "--name", "fixture", "--workspace", profile.project, "--harness", "kimi-web",
                        code=site.code, source=True, implicit=True)
            root = profile.state.parent
            keys = list((root / "identity").glob("*.v1"))
            require(len(keys) == 1 and not (profile.state / "account").exists(),
                    "default account split across runtime roots")
            secret = regular(keys[0])
            original = secret.read_bytes()
            race(1, first=True)
            if sys.platform == "linux":
                # A login service and shell with different state roots must
                # still contend for the same Linux user's default lease.
                other = dict(profile.env, XDG_STATE_HOME=str(profile.root / "other-state"))
                attempt = subprocess.run([regular(profile.source), "install", "--no-startup",
                                          "--server", api], cwd=profile.root, env=other,
                                         input=b"", capture_output=True, timeout=15)
                require(attempt.returncode == 1 and "该用户已有 Connector".encode() in attempt.stderr,
                        "different state root bypassed the default lease")
            profile.reject("install", "--no-startup", "--server", web)
            profile.reject("install", "--no-startup", "--server", api, "--web-origin", api)
            profile.reject("install", "--no-startup", "--server", api, "--harness", "codex")
            profile.reject("login", str(uuid.uuid4()))
            profile.run("stop")
            race(2)
            remove_installation()
            race(3, first=True)
            profile.run("stop")
            secret.write_bytes(b"damage")
            profile.reject("start")
            profile.reject("install", "--no-startup")
            require(secret.read_bytes() == b"damage", "damaged key overwritten")
            secret.write_bytes(original)
            db = regular(profile.state / (site.endpoint + ".sqlite"))
            db.write_bytes(b"damaged journal")
            profile.reject("start")
            profile.reject("install", "--no-startup")
            remove_installation()
            require(db.read_bytes() == b"damaged journal", "corrupted journal recreated")
            db.unlink()
            profile.reject("install", "--no-startup", contains="已找到原设备")
            require(not db.exists(), "journal recreated without approval")
            profile.state.rename(profile.root / "retired-runtime")
            profile.reject("install", "--no-startup", contains="已找到原设备")
            profile.reject("install", "--no-startup", "--server", web)
            require(secret.read_bytes() == original and not (profile.state / "binding.v1").exists()
                    and not db.exists() and site.connections == 3 and site.redemptions == 1,
                    "state loss granted execution without browser confirmation")
            profile.cleanup = False
            report(case, "recovery-requires-owner", redemptions=site.redemptions)
    finally:
        profile.close()


def run_case(old, new, manual, notify=False, disconnect=False, offline_restart=False):
    case = ("reconnect-release" if disconnect else "online-release") if notify else (
        "manual-rollback" if manual else "auto-apply")
    if offline_restart:
        case = "offline-restart"
    profile = Profile(case, old)
    site = Site(old if manual or notify else new, manual)
    if notify:
        site.notify = threading.Event()
        site.disconnect = disconnect
    candidate = profile.state / "bin" / ("worker-" + new.sha + SUFFIX)

    def status():
        site.check()
        value = profile.run("status")
        profile.check_binding(site, value)
        require(value["installed"] is True, "lost installation")
        return value

    def until(label, test, seconds=50):
        deadline = time.monotonic() + seconds
        while True:
            row = status()
            if test(row):
                return row
            if time.monotonic() >= deadline:
                raise RuntimeError(f"{case} timeout at {label}, event={row.get('event')}, "
                                   f"phase={row['update'].get('phase')}, "
                                   f"connections={site.connections}, downloads={site.downloads}")
            time.sleep(0.4)

    def ready(row):
        return row["running"] and row.get("online") and row.get("event") == "ready" and row.get("pid")

    def update(check, expected, failure=False):
        response = profile.run("update", *(["--check"] if check else []), failure=failure)["update"]
        site.check()
        require(response["check"] == expected and response["version"] == old.version,
                "unexpected update result")
        return response

    try:
        with site.serve() as (api, web):
            profile.version(old)
            profile.version(new)
            absent = profile.run("status", source=True)
            require(not absent["running"] and not absent["installed"] and not absent["paired"],
                    "state directory not empty")
            profile.cleanup = True
            installed = profile.run("install", "--no-startup", "--no-browser", "--legacy",
                                    "--server", api, "--web-origin", web, "--name", "fixture",
                                    "--workspace", profile.project, "--harness", "kimi-web",
                                    code=site.code, source=True)
            profile.check_binding(site, installed)
            require(installed["installed"] and installed["running"]
                    and installed["update"]["version"] == old.version, "incorrect installation")
            first = until("initial readiness", ready)
            pid = first["pid"]
            require(isinstance(pid, int) and pid > 0 and digest(profile.manager) == old.sha,
                    "manager identity mismatch")
            # A retry may repeat grants, but must not change no-startup or
            # redeem a second device code. Startup tools are unavailable here.
            retry = profile.run("install", "--server", api, "--web-origin", web,
                                "--workspace", profile.project, "--harness", "kimi-web", source=True)
            profile.check_binding(site, retry)
            require(retry.get("pid") == pid, "repeated install restarted worker")
            duplicate = profile.run("start")
            profile.check_binding(site, duplicate)
            require(duplicate["pid"] == pid and site.connections == 1, "duplicate worker")
            report(case, "installed", pid=pid, version=old.version)

            if notify:
                until("initial periodic check", lambda v: site.manifests == 1
                      and v["update"]["phase"] == "current", 35)
                require(site.downloads == 0, "unexpected initial download")
                site.offer = (new, None)
                site.notify.set()
                trial = 3 if disconnect else 2
                row = until("confirmed worker report", lambda v: ready(v)
                            and (trial, new.version, "current") in site.reports
                            and v["update"]["version"] == new.version, 115)
                require((trial, new.version, "verifying") in site.reports
                        and site.reports.index((trial, new.version, "verifying"))
                        < site.reports.index((trial, new.version, "current")),
                        "unconfirmed trial reported success")
                require(site.connections == trial and row["pid"] != pid and site.downloads == 1
                        and digest(candidate) == new.sha and digest(profile.manager) == old.sha,
                        "invalid worker handover")
                report(case, "confirmed", version=new.version, downloads=site.downloads,
                       connections=site.connections)
                return

            # The initial poll is part of the signed worker. In the manual
            # case let it finish against the currently installed version so
            # that explicit checks cannot race an automatic transfer.
            phase = "current" if manual else "waitingForIdle"
            checked = until("automatic manifest check",
                            lambda v: v["update"]["phase"] == phase and site.waiting.is_set(), 37)
            require(checked["pid"] == pid and site.manifests == 1, "unexpected initial poll")
            if manual:
                require(site.downloads == 0, "downloaded the current version")
                site.offer = (new, "signature")
                update(False, "unavailable", True)
                site.offer = (new, None)
                available = update(True, "available")
                require(available["available"] == new.version and "pending" not in available
                        and site.downloads == 0 and not candidate.exists(),
                        "downloaded before signature verification or during --check")
                site.offer = (new, "image")
                update(False, "rejected", True)
                require(site.downloads == 1 and not candidate.exists()
                        and not status()["update"].get("pending"), "installed altered bytes")
                site.offer = (new, None)
                staged = update(False, "staged")
                require(staged["phase"] == "waitingForIdle" and staged["pending"] == new.version,
                        "manual update did not stage")
                report(case, "signature-image-and-check-verified")
            require(site.downloads == (2 if manual else 1) and digest(candidate) == new.sha,
                    "wrong staged executable")

            if offline_restart:
                # Stop while the outstanding ping still holds the idle gate.
                site.offline = True
                require(not profile.run("stop")["running"], "stop ignored")
                site.release_pong.set()
                started = profile.run("start")
                report(case, "offline", version=started["update"]["version"])
                time.sleep(96)  # A trial without a lease expires at 90 seconds.
                waiting = status()
                site.offline = False
                until("reconnected", ready, 65)
                require(waiting["running"] and not waiting["online"]
                        and waiting["pid"] == started["pid"]
                        and waiting["update"]["version"] == old.version
                        and waiting["update"].get("pending") == new.version
                        and "blocked" not in waiting["update"]
                        and "launch" not in waiting["update"], "offline start consumed staged update")
                row = until("deferred trial", lambda v: ready(v)
                            and v["update"]["phase"] == "applied", 75)
                require(row["update"]["version"] == new.version and site.connections == 3
                        and site.downloads == 1, "expected one handover without another download")
                report(case, "applied", version=new.version, downloads=site.downloads)
                return

            # A missed heartbeat keeps the gate closed even after the
            # 30-second quiet window. Release it before lease expiry (45s).
            require(site.ready_at is not None, "no initial lease")
            time.sleep(max(0, site.ready_at + 35.5 - time.monotonic()))
            waiting = status()
            require(ready(waiting) == pid and waiting["update"].get("pending") == new.version
                    and waiting["update"]["phase"] == "waitingForIdle" and site.connections == 1,
                    "worker changed with an unacknowledged heartbeat")
            site.release_pong.set()
            report(case, "idle-gate-verified", pid=pid)

            if manual:
                trial = until("trial worker",
                              lambda v: site.probation.is_set() and v.get("pid") not in (None, pid)
                              and v["update"].get("phase") == "verifying")
                trial_pid = trial["pid"]
                require(trial["update"]["version"] == new.version
                        and trial["update"].get("launch") and not trial.get("online"),
                        "unconfirmed trial marked healthy")
                retry = profile.run("install", "--no-startup", source=True)
                require(retry.get("pid") == trial_pid and
                        retry["update"].get("launch") == trial["update"]["launch"],
                        "reinstall superseded trial worker")
                # The real manager samples liveness every 500ms.
                time.sleep(1)
                site.drop_trial.set()
                row = until("rollback", lambda v: ready(v) and site.denied.is_set()
                            and v["update"].get("blocked") == new.version
                            and v["update"]["version"] == old.version, 125)
                require(row["pid"] not in (pid, trial_pid)
                        and row["update"]["phase"] == "rolledBack", "incomplete rollback")
                update(False, "rejected", True)
                require(site.downloads == 2, "retried blocked release")
                report(case, "rolled-back", trial=trial_pid, pid=row["pid"], version=old.version)
                active = old.version
            else:
                row = until("new worker readiness", lambda v: ready(v)
                            and v["update"]["version"] == new.version
                            and v["update"]["phase"] == "applied")
                require(row["pid"] != pid and site.connections == 2, "no worker replacement")
                report(case, "applied", pid=row["pid"], version=new.version)
                active = new.version
            require("launch" not in row["update"] and "pending" not in row["update"]
                    and digest(profile.manager) == old.sha, "manager or trial state changed")
            stopped = profile.run("stop")
            profile.check_binding(site, stopped)
            require(not stopped["running"] and stopped["installed"], "stop incomplete")
            restarted = profile.run("start")
            profile.check_binding(site, restarted)
            fresh = until("restart", ready)
            require(fresh["pid"] != row["pid"] and fresh["update"]["version"] == active
                    and site.connections == (4 if manual else 3), "restart changed selection")
            # Uninstall via the downloaded CLI so Windows need not remove
            # the image currently executing the uninstall command.
            for attempt in range(5):
                removed = profile.run("uninstall", source=True)
                profile.check_binding(site, removed)
                if not removed.get("cleanupPending"):
                    break
                require(WINDOWS and not removed["running"], "unexpected cleanup retry")
                time.sleep(0.5)
            require(not removed["installed"] and not removed["running"]
                    and not removed.get("cleanupPending"), "incomplete uninstall")
            final = profile.run("status", source=True)
            profile.check_binding(site, final)
            require(not final["installed"] and not final["running"]
                    and not profile.manager.exists() and not candidate.exists(),
                    "installed executable survived uninstall")
            profile.cleanup = False
            report(case, "restart-and-uninstall-verified", paired=True, redemptions=site.redemptions)
    finally:
        profile.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("old", type=Path)
    parser.add_argument("new", type=Path, nargs="?")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--recovery-only", action="store_true")
    mode.add_argument("--notify", action="store_true")
    mode.add_argument("--offline-restart", action="store_true")
    args = parser.parse_args()
    require(sys.platform in TARGETS and platform.machine().lower() in TARGETS[sys.platform][2],
            "run this fixture natively on Windows x64, Linux x64 or macOS arm64")
    if args.recovery_only:
        require(args.new is None, "supply one signed directory for --recovery-only")
        run_recovery(Release(args.old))
        return
    require(args.new is not None, "supply both signed directories")
    old, new = Release(args.old), Release(args.new)
    require(tuple(map(int, old.version.split("."))) < tuple(map(int, new.version.split(".")))
            and old.sha != new.sha, "expected two increasing signed test versions")
    if args.offline_restart:
        run_case(old, new, False, offline_restart=True)
        return
    if args.notify:
        run_case(old, new, False, notify=True)
        run_case(old, new, False, notify=True, disconnect=True)
        report("notifications", "passed", platform=TARGETS[sys.platform][0])
        return
    run_recovery(new)
    run_case(old, new, False)
    run_case(old, new, True)
    report("lifecycle", "passed", platform=TARGETS[sys.platform][0])


if __name__ == "__main__":
    main()
