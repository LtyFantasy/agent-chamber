"""Packed Connector / Claude Code regression. All endpoints are loopback only.

python3 -I -B tests/claude-product/run.py --bin /path/to/chamber-connector \
    --claude /path/to/claude --sdk /path/to/claude-sdk-<sha256>.zst \
    --scratch /path/to/private/parent

Uses Python 3.9+ stdlib and the model fixture in examples/claude-live/run.py.
Neither a signing key nor an existing user profile is required. Keep the scratch
directory until Claude's private background daemon has exited.
"""
import argparse
import base64
import datetime as dt
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import queue
import runpy
import secrets
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import time
import uuid


def check(ok, reason):
    if not ok:
        raise AssertionError(reason)


def uid():
    return str(uuid.uuid4())


def note(text):
    print(text, flush=True)


class Frames:
    """A single local RFC6455 peer. Only masked, complete JSON text is expected."""

    def __init__(self, handler):
        self.io = handler
        h = handler.headers
        check(h.get("Authorization") == "Bearer " + token, "unexpected device token")
        check(h.get("Upgrade", "").lower() == "websocket", "missing websocket upgrade")
        check(h.get("Sec-WebSocket-Version") == "13", "unsupported websocket version")
        for feature in ("Claude", "Session-Tools", "Offline", "Presence", "Directory"):
            check(h.get("X-Chamber-" + feature) == "1", "missing negotiation for " + feature)
        material = h["Sec-WebSocket-Key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
        accept = base64.b64encode(hashlib.sha1(material.encode("ascii")).digest()).decode()
        handler.send_response(101)
        handler.send_header("Upgrade", "websocket")
        handler.send_header("Connection", "Upgrade")
        handler.send_header("Sec-WebSocket-Accept", accept)
        handler.end_headers()
        handler.close_connection = True

    def send(self, **fields):
        body = json.dumps(fields, separators=(",", ":")).encode()
        check(len(body) <= 65535, "oversized test command")
        head = bytes([129, len(body)]) if len(body) < 126 else struct.pack("!BBH", 129, 126, len(body))
        self.io.wfile.write(head + body)

    def receive(self, deadline):
        remaining = deadline - time.monotonic()
        check(remaining > 0, "loopback frame deadline")
        self.io.connection.settimeout(remaining)

        def read(n):
            data = self.io.rfile.read(n)
            check(len(data) == n, "Connector closed its WebSocket")
            return data

        opcode, size = read(2)
        check(opcode == 129 and size & 128, "expected a complete masked text frame")
        size &= 127
        if size == 126:
            size = int.from_bytes(read(2), "big")
        elif size == 127:
            size = int.from_bytes(read(8), "big")
        check(0 < size <= 2 * 1024 * 1024, "invalid frame length")
        mask = read(4)
        return json.loads(bytes(b ^ mask[i % 4] for i, b in enumerate(read(size))))


class Cloud:
    def __init__(self, ws):
        self.ws = ws
        hello = ws.receive(time.monotonic() + 15)
        check(hello["type"] == "hello" and hello["version"] == 1, "unexpected protocol")
        self.grant, = hello["workspaces"]
        check(self.grant["harness"] == "claude-code" and self.grant["label"] == project.name,
              "unexpected harness or project")
        check("cwd" not in self.grant and "projectId" not in self.grant, "not a fixed grant")
        self.session = {}
        self.messages = {}
        self.stream = None
        self.seq = 0
        self.idle = None
        self.receipt = None
        self.expected = None
        ws.send(type="ready", version=1, claude=True, offline=True, sessionTools=True,
                presence=True, directory=True, collaboration=True,
                discovery=dict(mode="selected", revision=1, excludedProjects=[], excludedHarnesses=[]))

    @property
    def caps(self):
        return self.session.get("capabilities", {})

    def target(self):
        return {key: self.session[key] for key in
                ("workspaceId", "installationId", "nativeId", "runtimeId")}

    def seen(self, role, text):
        return any(m["role"] == role and m["text"].strip() == text and m["status"] == "completed"
                   for m in self.messages.values())

    def pump(self, end):
        f = self.ws.receive(end)
        kind = f["type"]
        if kind == "ping":
            presence = f.get("presence", {})
            if presence:
                check(presence["streamId"] == self.stream and presence["through"] == self.seq,
                      "presence not anchored to acknowledged updates")
                for item in presence["observations"]:
                    check(item["nativeId"] == sid, "unrelated session observed")
                    if item["phase"] == "idle":
                        self.idle = item["runtimeId"]
            self.ws.send(type="pong")
        elif kind == "update":
            self.stream = self.stream or f["streamId"]
            check(f["streamId"] == self.stream and f["seq"] == self.seq + 1,
                  "unexpected stream or non-contiguous update")
            self.seq = f["seq"]
            update = f["update"]
            s = self.session = update["session"]
            check(s["nativeId"] == sid and all(s[k] == self.grant[k] for k in
                  ("installationId", "workspaceId")), "update crossed workspace or session")
            check(Path(s["directory"]["cwd"]).resolve() == project, "directory did not match")
            if self.caps.get("claude") == "catalog":
                check(not update["messages"] and not self.caps["send"], "catalog leaked content")
            for message in update["messages"]:
                check("attachments" not in message, "plain native messages must omit attachments")
                self.messages[message["messageId"]] = message
            self.ws.send(type="ack", streamId=self.stream, seq=self.seq)
        elif kind == "receipt":
            check(self.expected and self.expected == f["receipt"]["commandId"]
                  and self.receipt is None, "unexpected command receipt")
            self.receipt = f["receipt"]
        else:
            raise AssertionError("unexpected device frame " + str(kind))

    def until(self, label, predicate, seconds=65):
        end = time.monotonic() + seconds
        while not predicate():
            try:
                self.pump(end)
            except TimeoutError as exc:
                raise AssertionError(f"{label} timed out, seq={self.seq}, "
                                     f"claude={self.caps.get('claude')}, phase={self.session.get('phase')}") from exc

    def command(self, expected, action, target=None):
        self.expected = uid()
        self.receipt = None
        expires = dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=60)
        self.ws.send(type="command", command=dict(commandId=self.expected, target=target or self.target(),
                     action=action, expiresAt=expires.isoformat(timespec="milliseconds").replace("+00:00", "Z")))
        kind = action["kind"]
        self.until(kind + " receipt", lambda: self.receipt is not None)
        self.expected = None
        check(self.receipt["state"] == expected,
              f"{kind} expected {expected}, got {self.receipt['state']} {self.receipt.get('reason', '')} "
              f"seq={self.seq} kind={self.caps.get('claude')} messages={len(self.messages)}")
        return self.receipt

    def exercise(self):
        self.until("catalog", lambda: self.caps.get("claude") == "catalog")
        check(not self.messages, "history before human open")
        note("PASS one fixed Claude grant, WebSocket negotiation and passive catalog")
        # Keep the optional archive in flight for the first open. Reading
        # history must still work, and no title mutation can be advertised.
        self.command("applied", {"kind": "open"})
        check(self.caps.get("claude") == "history" and self.caps["resume"] and not self.caps["send"],
              "open did not yield read-only history")
        check(self.caps.get("offline") == "history" and not self.caps.get("native", {}).get("rename"),
              "history claimed a live session or unverified SDK")
        check(self.seen("user", "RH24-FIRST") and self.seen("assistant", "RH24-ONE"),
              "missing native history over WebSocket")
        note("PASS read-only history before SDK availability, plain messages omit attachments")
        release_sdk.set()
        directory = state / "sdk" / digest
        self.until("pinned SDK", (directory / ".complete").is_file, 95)
        interpreter = directory / ("python.exe" if os.name == "nt" else "bin/python3.14")
        check(downloads == [sdk_route] and interpreter.is_file()
              and (directory / ".complete").read_text("ascii") == digest, "unverified SDK installation")
        self.command("applied", {"kind": "open"})
        check(self.caps.get("native", {}).get("rename") is True, "missing verified SDK on reopen")
        note(f"PASS pinned SDK installation and readback {channel} {digest[:12]}")
        title = "RH24-title-" + uid() + " 中文"
        rename = dict(kind="rename", expectedTitle=self.session["title"], title=title)
        self.command("applied", rename)
        check(self.session["title"] == title, "missing native title readback")
        self.command("rejected", rename)
        check(len(turns) == 1, "rename invoked the model")
        note("PASS official native rename and stale-title rejection")
        stale = self.target()
        resume = self.command("applied", dict(kind="open", resume=True))
        live = self.target()
        check(live["runtimeId"] != stale["runtimeId"] and live["runtimeId"] == resume["resumedRuntimeId"]
              and self.caps["claude"] == "live", "resume did not confirm a fresh runtime")
        self.command("rejected", dict(kind="open", resume=True), stale)
        self.until("live idle observation", lambda: self.idle == live["runtimeId"]
                   and self.session["phase"] == "idle" and self.caps["send"])
        note("PASS same native session resumed, stale runtime rejected, idle presence confirmed")
        action = dict(kind="send", mode="auto", expectedTurnId=None, text="RH24-SECOND")
        if not self.caps.get("access", {}).get("claudeMode"):
            action["confirmUnknownAccess"] = True
        receipt = self.command("accepted", action, live)
        check(receipt["delivery"] == "native", "non-native delivery")
        self.until("continued native turn", lambda: self.seen("assistant", "RH24-TWO")
                   and self.session["phase"] == "idle")
        check(self.target() == live and len(turns) == 2 and turns[1] == (True, True, True, False),
              "missing first prompt/reply, duplicated turn or title in model context")
        check(downloads == [sdk_route], "repeated SDK download")
        note(f"PASS native delivery and clean restored context, {self.seq} contiguous cloud updates")
        self.ws.send(type="revoked")


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_POST(self):
        size = int(self.headers.get("Content-Length") or 0)
        if self.path != "/api/v1/remote/pairings/redeem" or not 0 < size <= 2048:
            return self.send_error(404)
        body = json.loads(self.rfile.read(size))
        if paired.is_set() or body != {"name": device_name, "code": code}:
            return self.send_error(403)
        paired.set()
        data = json.dumps({"data": {"endpointId": endpoint, "token": token}}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if not paired.is_set():
            return self.send_error(403)
        if self.path.startswith("/connector/"):
            if self.path != sdk_route or self.headers.get("Authorization"):
                return self.send_error(404)
            downloads.append(self.path)
            if not release_sdk.wait(70):
                return self.send_error(408)
            self.send_response(200)
            self.send_header("Content-Type", "application/zstd")
            self.send_header("Content-Length", str(sdk.stat().st_size))
            self.end_headers()
            with sdk.open("rb") as file:
                shutil.copyfileobj(file, self.wfile)
            return
        if self.path != "/ws/remote" or connected.is_set():
            return self.send_error(404)
        connected.set()
        try:
            Cloud(Frames(self)).exercise()
        except Exception as exc:
            finished.put(exc)
        else:
            finished.put(None)


def claude(*cmd):
    return subprocess.run([str(binary), *cmd], cwd=project, env=env, check=True,
                          stdin=subprocess.DEVNULL, capture_output=True, text=True,
                          encoding="utf-8", timeout=45).stdout


def invoke(command, *args):
    return [str(connector), command, "--state-dir", str(state), *args]


def run():
    # Reuse only the loopback Messages API. No adapter example, interpreter
    # override or simulated Rust host participates in the product test.
    source = Path(__file__).resolve().parents[2] / "examples" / "claude-live" / "run.py"
    model = runpy.run_path(str(source), init_globals={
        "turns": turns, "tools": set(), "marker": uid(), "project": project,
    })["Model"]
    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as cloud, \
            ThreadingHTTPServer(("127.0.0.1", 0), model) as api:
        for server in (api, cloud):
            threading.Thread(target=server.serve_forever, daemon=True).start()
        site = f"http://127.0.0.1:{cloud.server_port}"
        env["ANTHROPIC_BASE_URL"] = f"http://127.0.0.1:{api.server_port}"
        try:
            version = subprocess.check_output([str(connector), "--version"], env=env, cwd=project,
                                              text=True, timeout=15).strip()
            check(version and version != "dev", "requires a packaged release candidate")
            note(f"isolated {root.name}, Connector {version}, Claude {claude('--version').strip()}")
            first = claude("-p", "RH24-FIRST", "--model", env["ANTHROPIC_MODEL"], "--session-id", sid)
            check("RH24-ONE" in first and len(turns) == 1, "native loopback session missing")
            enrolled = subprocess.run(invoke("pair", "--legacy", "--no-browser", "--server", site,
                                      "--name", device_name, "--workspace", str(project),
                                      "--harness", "claude-code"), cwd=project, env=env, timeout=30,
                                      input=(code + "\n").encode(), stdout=subprocess.PIPE, check=True)
            check(paired.is_set() and json.loads(enrolled.stdout) ==
                  {"event": "paired", "endpointId": endpoint}, "pairing failed")
            with subprocess.Popen(invoke("run"), cwd=project, env=env, stdin=subprocess.DEVNULL) as worker:
                try:
                    end = time.monotonic() + 230
                    while True:
                        try:
                            error = finished.get(timeout=0.5)
                        except queue.Empty:
                            check(worker.poll() is None, "Connector exited before test completion")
                            check(time.monotonic() < end, "Connector run timeout")
                            continue
                        if error:
                            raise error
                        break
                    worker.wait(timeout=20)
                    check(not (state / "binding.v1").exists(), "temporary lease not revoked")
                    note("PASS isolated device revoked")
                finally:
                    if worker.poll() is None:
                        worker.terminate()
                        try:
                            worker.wait(timeout=10)
                        except subprocess.TimeoutExpired:
                            worker.kill()
        finally:
            try:
                if connected.is_set():
                    for row in json.loads(claude("agents", "--json")):
                        job = row.get("id", "")
                        if (row.get("sessionId") == sid and row.get("kind") == "background"
                                and Path(row.get("cwd", "")) == project and len(job) == 8
                                and all(ch in "0123456789abcdef" for ch in job.lower())):
                            claude("stop", job)
                            note("stopped isolated Claude job")
            finally:
                for server in (api, cloud):
                    server.shutdown()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    for flag in ("bin", "claude", "sdk", "scratch"):
        parser.add_argument("--" + flag, type=Path, required=True)
    args = parser.parse_args()
    connector, native, sdk, scratch = (p.resolve(strict=True) for p in
                                       [args.bin, args.claude, args.sdk, args.scratch])
    channel = {"win32": "windows-x64", "darwin": "macos-arm64", "linux": "linux-x64"}[sys.platform]
    digest = hashlib.sha256(sdk.read_bytes()).hexdigest()
    sdk_route = f"/connector/{channel}/claude-sdk-{digest}.zst"
    root = Path(tempfile.mkdtemp(prefix="rh24-product-", dir=scratch)).resolve()
    home, project, tmp, state = (root / path for path in ("home", "project", "tmp", "device"))
    config = home / ".claude"
    binary = home / ".local" / "bin" / ("claude.exe" if os.name == "nt" else "claude")
    for folder in [config, project, tmp, binary.parent, home / "local", home / "roaming", home / "run"]:
        folder.mkdir(mode=0o700, parents=True)
    shutil.copyfile(native, binary)
    binary.chmod(0o700)
    profile = {"hasCompletedOnboarding": True, "theme": "dark", "numStartups": 1,
               "projects": {project.as_posix(): {"hasTrustDialogAccepted": True,
                                                  "hasCompletedProjectOnboarding": True}}}
    (home / ".claude.json").write_text(json.dumps(profile), encoding="utf-8")
    (config / "settings.json").write_text('{"alwaysThinkingEnabled":false}', encoding="utf-8")
    sid, endpoint = uid(), uid()
    device_name = "RH24-product-" + secrets.token_hex(4)
    token, code = "rh1_" + secrets.token_urlsafe(32), secrets.token_urlsafe(24)
    downloads, turns = [], []
    paired, connected, release_sdk = threading.Event(), threading.Event(), threading.Event()
    finished = queue.Queue()
    keep = {"PATH", "SYSTEMROOT", "USER", "USERNAME", "SHELL", "COMSPEC", "WINDIR",
            "PATHEXT", "PROGRAMFILES", "PROGRAMFILES(X86)", "TERM"}
    env = {k: v for k, v in os.environ.items() if k.upper() in keep}
    env.update(HOME=str(home), USERPROFILE=str(home), LOCALAPPDATA=str(home / "local"),
               APPDATA=str(home / "roaming"), XDG_CONFIG_HOME=str(home / ".config"),
               XDG_DATA_HOME=str(home / ".local/share"), XDG_STATE_HOME=str(home / ".local/state"),
               XDG_CACHE_HOME=str(home / ".cache"), XDG_RUNTIME_DIR=str(home / "run"),
               TMP=str(tmp), TMPDIR=str(tmp), TEMP=str(tmp), TERM="xterm-256color", LANG="en_US.UTF-8",
               ENABLE_TOOL_SEARCH="false", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1",
               CLAUDE_CODE_DISABLE_TERMINAL_TITLE="1", DISABLE_AUTOUPDATER="1",
               DISABLE_ERROR_REPORTING="1", DISABLE_TELEMETRY="1", DISABLE_INSTALLATION_CHECKS="1",
               DISABLE_BUG_COMMAND="1", DISABLE_NON_ESSENTIAL_MODEL_CALLS="1",
               CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY="1", CLAUDE_CODE_DISABLE_AUTO_MEMORY="1",
               CLAUDE_CODE_DISABLE_CLAUDE_MDS="1", NO_PROXY="localhost,127.0.0.1",
               HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1",
               ALL_PROXY="http://127.0.0.1:1", ANTHROPIC_AUTH_TOKEN="local-only",
               ANTHROPIC_MODEL="claude-sonnet-4-6")
    run()
