"""Real signed-package DSH regression with a disposable account and two local peers.

python3 -I -B tests/dsh-product/run.py --bin path/to/chamber-connector-VERSION \
    --dsh path/to/DSH --scratch path/to/private/parent [--node path/to/node]

Requires tests/lifecycle/accept.py and the candidate's adjacent rust-release.json.
Use the Windows Desktop executable, Linux DSH package CLI or macOS bundled CLI.
The fixture starts the actual Host, never the ordinary desktop. No resume
launch command is sent. Model traffic and device enrollment are loopback only.
"""
from __future__ import annotations

import argparse
import base64
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import queue
import runpy
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import time
import uuid


HERE = Path(__file__).resolve().parent
WINDOWS = sys.platform == "win32"
HARNESS = "deepseek-harness"
MODEL = "deepseek-v4.1-flash:1214"
FLAGS = 0x08000000 if WINDOWS else 0


def uid():
    return str(uuid.uuid4())


def passed(message):
    print("PASS", message, flush=True)


class Model(BaseHTTPRequestHandler):
    """Messages and a real answer must survive a full DSH process restart."""

    def log_message(self, *args):
        pass

    def do_POST(self):
        size = int(self.headers.get("Content-Length", 0))
        if not (0 < size <= 8 * 1024 * 1024 and self.path.endswith("/chat/completions")):
            return self.send_error(404)
        data = json.loads(self.rfile.read(size))
        if data.get("model") != MODEL or self.headers.get("Authorization") != "Bearer loopback":
            return self.send_error(403)
        messages = data["messages"]
        users = json.dumps([m["content"] for m in messages if m["role"] == "user"])
        assistant = json.dumps([m["content"] for m in messages if m["role"] == "assistant"])
        current = "B" if "RH24-QA-B" in users else "A"
        calls.append((current, "RH24-QA-A" in users, "OK-RH24-QA-A" in assistant))
        answer = "OK-RH24-QA-" + current
        base = dict(id="chatcmpl-" + uid(), created=int(time.time()), model=MODEL)
        usage = dict(prompt_tokens=100, completion_tokens=3, total_tokens=103)
        self.send_response(200)
        if not data.get("stream"):
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            message = dict(role="assistant", content=answer)
            body = dict(**base, object="chat.completion", usage=usage,
                        choices=[dict(index=0, message=message, finish_reason="stop")])
            self.wfile.write(json.dumps(body).encode())
            return
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for delta, reason in [(dict(role="assistant", content=""), None),
                              (dict(content=answer), None), ({}, "stop")]:
            body = dict(**base, object="chat.completion.chunk",
                        choices=[dict(index=0, delta=delta, finish_reason=reason)])
            if reason:
                body["usage"] = usage
            self.wfile.write(f"data: {json.dumps(body)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")


class Native:
    def __init__(self, profile, port):
        self.profile = profile
        self.child = None
        self.base = Path(profile.env["HOME"]) / ".dsh"
        self.dir = self.base / "profiles" / ("desktop" if WINDOWS else "web")
        self.dir.mkdir(mode=0o700, parents=True)
        self.descriptor = self.dir / "chamber-remote" / "connection.json"
        self.plugin = self.descriptor.with_name("host.cjs")
        self.patch = self.dir / "cordis.patch.yml"
        profile.env.update(
            DSH_HOME=str(self.base), RH24_QA_MODEL="loopback", OTEL_SDK_DISABLED="true",
            DSH_TELEMETRY_OTLP_URL="http://127.0.0.1:1",
            HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1",
            ALL_PROXY="http://127.0.0.1:1", NO_PROXY="127.0.0.1,localhost",
            no_proxy="127.0.0.1,localhost", LANG="en_US.UTF-8", LC_ALL="C")
        bundles = ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"]
        if WINDOWS:
            bundles.append("@deepseek-ai/dsh-desktop-host")
        package = dict(name="dsh-profile-desktop" if WINDOWS else "dsh-profile-web",
                       private=True, dsh=dict(profile=dict(bundles=bundles)))
        (self.dir / "package.json").write_text(json.dumps(package), encoding="utf-8")
        self.original = f"""- id: llm-pi-ai
  config:
    providers:
      loop:
        displayName: LocalQA
        apiKeyEnv: RH24_QA_MODEL
        api: openai-completions
        baseURL: http://127.0.0.1:{port}/v1
        models:
          - id: "{MODEL}"
            name: LocalFlash
            contextWindow: 131072
            maxTokens: 4096
            input: [text]
            reasoningEfforts: false
- id: agent-default-model
  config:
    provider: loop
    model: "{MODEL}"
- id: session-title-llm
  disabled: true
"""
        if WINDOWS:
            self.original += "- id: remote-config\n  disabled: true\n"
        self.patch.write_bytes(self.original.encode())

    def boot(self):
        self.profile.check()
        require(self.child is None and self.dir.resolve(strict=True) == self.dir
                and self.profile.root in self.dir.parents, "Host not isolated")
        end = time.monotonic() + 18
        while "chamber-remote" not in self.patch.read_text(encoding="utf-8"):
            require(time.monotonic() < end, "Connector did not install managed plugin")
            time.sleep(0.1)
        require(regular(self.plugin).resolve(strict=True) == self.plugin, "plugin redirected")
        old = json.loads(regular(self.descriptor).read_bytes())["host"] if self.descriptor.exists() else None
        env = self.profile.env.copy()
        if WINDOWS:
            require(args.dsh.name == "DeepSeek Harness.exe"
                    and (args.dsh.parent / "resources" / "app.asar").is_file(), "wrong Desktop install")
            argv = [args.node, HERE / "host.cjs", args.dsh, self.profile.root]
        else:
            env["PATH"] = "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
            argv = [args.dsh, "web", "--no-open", "--host", "127.0.0.1", "--port", "0"]
            if sys.platform == "linux":
                require(args.dsh.as_posix().endswith("/@deepseek-ai/dsh/lib/bin.js"),
                        "expected a Linux DSH package")
                argv.insert(0, args.node)
                env["PATH"] = str(args.node.parent) + ":" + env["PATH"]
        self.child = subprocess.Popen(argv, cwd=self.dir, env=env, creationflags=FLAGS,
                                      stdin=subprocess.PIPE, stdout=subprocess.DEVNULL)
        end = time.monotonic() + 25
        while time.monotonic() < end:
            require(self.child.poll() is None, "isolated Host exited early")
            if self.descriptor.is_file():
                data = json.loads(regular(self.descriptor).read_bytes())
                if data["host"] != old and data["version"] == 1:
                    return
            time.sleep(0.1)
        raise RuntimeError("no fresh DSH descriptor")

    def stop(self):
        child = self.child
        if child is None:
            return
        if child.poll() is None:
            if not WINDOWS:
                child.terminate()
            child.stdin.close()  # Windows wrapper requests shutdown via its own IPC.
            try:
                child.wait(timeout=17)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
                raise
        self.child = None
        require(not WINDOWS or child.returncode == 0, "Windows Host did not shut down normally")


class Session:
    def __init__(self, handler):
        self.h = handler
        self.current = {}
        self.messages = {}
        self.outcomes = []
        self.seq = 0
        self.pings = 0
        self.stream = None
        self.sid = None
        self.receipt = None
        self.pending = None

    def send(self, **fields):
        # Lifecycle's short pong writer is insufficient for targeted commands.
        raw = json.dumps(fields).encode()
        require(len(raw) < 65536, "oversized fixture frame")
        header = bytes([129, len(raw)]) if len(raw) < 126 else struct.pack("!BBH", 129, 126, len(raw))
        self.h.wfile.write(header + raw)

    def target(self):
        return {k: self.current[k] for k in ("installationId", "workspaceId", "nativeId", "runtimeId")}

    @property
    def caps(self):
        return self.current.get("capabilities", {})

    def read(self, end):
        remaining = end - time.monotonic()
        require(remaining > 0, "DSH cloud deadline")
        self.h.connection.settimeout(remaining)
        frame = self.h.frame()
        require(frame, "closed device WebSocket")
        kind = frame["type"]
        if kind == "ping":
            self.pings += 1
            if "presence" in frame:
                p = frame["presence"]
                require(p["through"] == self.seq and p["streamId"] == self.stream
                        and all(i["nativeId"] == self.sid for i in p["observations"]),
                        "unexpected session presence")
            self.send(type="pong")
        elif kind == "update":
            self.stream = self.stream or frame["streamId"]
            require(self.stream == frame["streamId"] and self.seq + 1 == frame["seq"],
                    "non-contiguous stream")
            self.seq = frame["seq"]
            update = frame["update"]
            s = self.current = update["session"]
            self.sid = self.sid or s["nativeId"]
            require(s["nativeId"] == self.sid and self.sid.startswith("session-")
                    and all(s[k] == v for k, v in self.scope.items())
                    and Path(s["directory"]["cwd"]).resolve() == profile.project,
                    "unrelated DSH session or directory")
            if self.caps.get("offline") == "catalog":
                require(not update["messages"] and not self.caps["send"], "catalog leaked messages")
            for message in update["messages"]:
                require("attachments" not in message, "unexpected optional field on plain text")
                self.messages[message["messageId"]] = (message["role"], message["text"], message["status"])
            self.outcomes.extend(update.get("turnOutcomes", []))
            self.send(type="ack", seq=self.seq, streamId=self.stream)
        elif kind == "receipt":
            require(self.pending and self.receipt is None
                    and frame["receipt"]["commandId"] == self.pending, "misrouted receipt")
            self.receipt = frame["receipt"]
        else:
            raise RuntimeError("unexpected device frame")

    def wait(self, name, check):
        end = time.monotonic() + 55
        try:
            while not check():
                self.read(end)
        except TimeoutError as exc:
            raise RuntimeError(f"timeout waiting for {name} at seq {self.seq}") from exc

    def command(self, action, target, state):
        self.pending = uid()
        self.receipt = None
        deadline = datetime.now(timezone.utc) + timedelta(seconds=45)
        command = dict(commandId=self.pending, target=target, action=action,
                       expiresAt=deadline.isoformat(timespec="milliseconds").replace("+00:00", "Z"))
        self.send(type="command", command=command)
        self.wait(action["kind"], lambda: self.receipt)
        self.pending = None
        require(self.receipt["state"] == state, f"{action['kind']} {self.receipt['state']} "
                f"{self.receipt.get('reason', '')} at seq {self.seq}")
        return self.receipt

    def turn(self, marker):
        self.outcomes.clear()
        text = "RH24-QA-" + marker
        action = dict(kind="send", expectedTurnId=None, text=text, mode="auto", confirmUnknownAccess=True)
        receipt = self.command(action, self.target(), "accepted")
        require(receipt["delivery"] == "native", "no native delivery")
        self.wait("native turn " + marker, lambda: self.current.get("phase") == "idle"
                  and self.outcomes and ("assistant", "OK-" + text, "completed") in self.messages.values())
        require(len(self.outcomes) == 1 and self.outcomes[0]["status"] == "completed"
                and ("user", text, "completed") in self.messages.values(), "native outcome missing")

    def exercise(self):
        h = self.h
        require(site.auth.token and h.headers["Authorization"] == "Bearer " + site.auth.token
                and h.headers["Upgrade"].lower() == "websocket" and site.connections == 0
                and all(h.headers["X-Chamber-" + k] == "1" for k in ("DSH", "Directory", "Offline")),
                "wrong WebSocket transport or credentials")
        h.close_connection = True
        h.connection.settimeout(20)
        site.connections += 1
        key = h.headers["Sec-WebSocket-Key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
        h.send_response(101)
        h.send_header("Connection", "Upgrade")
        h.send_header("Upgrade", "websocket")
        h.send_header("Sec-WebSocket-Accept", base64.b64encode(hashlib.sha1(key.encode()).digest()).decode())
        h.end_headers()
        hello = h.frame()
        grant, = hello["workspaces"]
        require(hello["type"] == "hello" and hello["version"] == 1
                and grant["harness"] == HARNESS and grant["label"] == profile.project.name
                and grant["create"] and "cwd" not in grant and "projectId" not in grant,
                "expected one fixed DSH grant")
        self.scope = {k: grant[k] for k in ("installationId", "workspaceId")}
        self.send(type="ready", version=1, dsh=True, offline=True, directory=True,
                  presence=True, sessionTools=True,
                  discovery=dict(mode="selected", revision=1, excludedHarnesses=[], excludedProjects=[]))
        native.boot()
        # Initial discovery installed Cordis before the Host was up. Observe
        # two heartbeats to span the next 15s scan. Never replay a create.
        self.wait("post-boot discovery", lambda: self.pings >= 2)
        created = self.command(dict(kind="create", **self.scope), None, "applied")["created"]
        require(created == self.target() and self.caps["send"], "creation target mismatch")
        self.turn("A")
        initial = self.messages.copy()
        require(len(initial) == 2 and calls == [("A", True, False)], "missing first model request")
        passed("fixed pairing, real Host creation, native receipt and completed first turn")

        native.stop()
        self.wait("offline catalog", lambda: self.caps.get("offline") == "catalog")
        history = self.target()
        require(history["runtimeId"] != created["runtimeId"] and self.current["phase"] == "unloaded",
                "old DSH runtime survived disconnect")
        self.messages.clear()
        self.outcomes.clear()
        self.command(dict(kind="open"), history, "applied")
        require(self.caps.get("offline") == "history" and not self.caps["send"]
                and self.messages == initial and not self.outcomes, "invalid read-only transcript")
        passed("disconnected catalog, history with identical message IDs and no replayed outcome")

        # The fixture, never Connector, starts this exact native profile again.
        native.boot()
        self.wait("follow existing Host", lambda: self.caps.get("send") and self.current["phase"] == "idle")
        resumed = self.target()
        require(resumed["runtimeId"] != history["runtimeId"], "stale DSH runtime after reattach")
        self.command(dict(kind="open"), resumed, "applied")
        self.command(dict(kind="send", expectedTurnId=None, mode="auto", text="never-send",
                          confirmUnknownAccess=True), history, "rejected")
        self.turn("B")
        require(calls == [("A", True, False), ("B", True, True)] and self.target() == resumed,
                "missing retained context or unexpected model call")
        passed(f"live open, stale runtime rejection, resumed turn with prior prompt and answer, {self.seq} ACKs")
        native.stop()
        self.send(type="revoked")


@contextmanager
def serve(server):
    with server:
        t = threading.Thread(target=server.serve_forever, daemon=True)
        t.start()
        try:
            yield server
        finally:
            server.shutdown()
            t.join()


def run():
    class DeviceHandler(life["Handler"]):
        def websocket(self, _site):
            try:
                Session(self).exercise()
            except Exception as exc:
                finished.put(exc)
            else:
                finished.put(None)

    api = life["Loopback"](site, "api")
    api.RequestHandlerClass = DeviceHandler
    with serve(api):
        profile.version(release)
        enrollment = profile.run("pair", "--server", api.origin, "--name", "fixture",
                                 "--workspace", profile.project, "--harness", HARNESS,
                                 "--no-browser", enroll=True, source=True)
        require(enrollment == {"event": "paired", "endpointId": site.endpoint}
                and site.auth.claims == 1, "temporary pairing failed")
        with subprocess.Popen([release.exe, "run", "--state-dir", profile.state],
                              cwd=profile.root, env=profile.env, creationflags=FLAGS,
                              stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as worker:
            try:
                until = time.monotonic() + 195
                while True:
                    try:
                        result = finished.get(timeout=0.5)
                    except queue.Empty:
                        site.check()
                        require(worker.poll() is None and time.monotonic() < until, "worker died or timed out")
                        continue
                    if result:
                        raise result
                    break
                output, _ = worker.communicate(timeout=25)
                events = [json.loads(line)["event"] for line in output.splitlines()]
                require("ready" in events and "revoked" in events
                        and not (profile.state / "binding.v1").exists(), "missing revocation")
                require(not native.plugin.exists() and native.patch.read_bytes() == native.original.encode(),
                        "managed DSH entry not cleanly removed")
                site.check()
                passed("device revoked, isolated Host stopped, original Cordis patch restored")
            finally:
                if worker.poll() is None:
                    worker.terminate()
                    try:
                        worker.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        worker.kill()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    for key in ("bin", "dsh", "scratch"):
        parser.add_argument("--" + key, type=Path, required=True)
    parser.add_argument("--node", type=Path, default=shutil.which("node"))
    parser.add_argument("--lifecycle", type=Path, default=HERE.parent / "lifecycle" / "accept.py")
    args = parser.parse_args()
    args.dsh = args.dsh.resolve(strict=True)
    if sys.platform != "darwin":
        if not args.node:
            parser.error("--node required for Windows and Linux")
        args.node = args.node.resolve(strict=True)
    life = runpy.run_path(str(args.lifecycle.resolve(strict=True)))
    require, regular = life["require"], life["regular"]
    release = life["Release"](args.bin.resolve(strict=True).parent)
    require(release.exe == args.bin.resolve(strict=True), "use the versioned candidate from rust-release.json")
    tempfile.tempdir = str(args.scratch.resolve(strict=True))
    profile = life["Profile"]("dsh-product", release)
    calls = []
    site = life["Site"](release, False, HARNESS)
    finished = queue.Queue()
    try:
        with serve(ThreadingHTTPServer(("127.0.0.1", 0), Model)) as model:
            native = Native(profile, model.server_port)
            try:
                run()
            finally:
                native.stop()
    finally:
        profile.close()
