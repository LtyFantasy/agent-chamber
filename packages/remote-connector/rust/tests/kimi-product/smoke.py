# /// script
# requires-python = ">=3.11"
# dependencies = ["aiohttp>=3.11,<4"]
# ///
"""RH-24. Pair a real Connector with a disposable Kimi Desktop or Web profile."""
import argparse
import asyncio
import contextlib
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import tempfile
import uuid

import aiohttp
from aiohttp import web


def require(test, reason):
    if not test:
        raise RuntimeError(reason)


def uid():
    return str(uuid.uuid4())


def env(home):
    # No user credentials, native socket settings or connector flags.
    keep = ("SYSTEMROOT", "WINDIR", "COMSPEC", "SYSTEMDRIVE", "PROGRAMFILES",
            "PROGRAMFILES(X86)", "PROGRAMDATA", "PATH", "PATHEXT", "LANG",
            "LC_ALL", "USER", "USERNAME", "SHELL")
    base = {key: value for key, value in os.environ.items() if key.upper() in keep}
    base.update(HOME=str(home), USERPROFILE=str(home), OTEL_SDK_DISABLED="true",
                NO_PROXY="127.0.0.1,localhost", HTTP_PROXY="http://127.0.0.1:1",
                HTTPS_PROXY="http://127.0.0.1:1", ALL_PROXY="http://127.0.0.1:1")
    if sys.platform == "darwin":
        base["CFFIXED_USER_HOME"] = str(home)
    if os.name == "nt":
        base.update(HOMEDRIVE=home.drive, HOMEPATH=str(home)[len(home.drive):])
    for key, directory in {
        "KIMI_CODE_HOME": ".kimi-code", "KIMI_CODE_SHARE_DIR": ".kimi-code",
        "KIMI_SHARE_DIR": ".kimi-code", "CODEX_HOME": ".codex",
        "XDG_CONFIG_HOME": "config", "XDG_STATE_HOME": "state", "XDG_CACHE_HOME": "cache",
        "APPDATA": "AppData/Roaming", "LOCALAPPDATA": "AppData/Local",
        "TMP": "temp", "TEMP": "temp", "TMPDIR": "temp",
    }.items():
        base[key] = str(home / directory)
    return base


class Native:
    """Reuse the checked 2.10.x fixture, including its loopback-only model."""
    def __init__(self, args, home):
        self.args = args
        self.home = home
        self.profile = home / ".kimi-code"

    async def __aenter__(self):
        helper = Path(__file__).resolve().parent.parent / "kimi-smoke.cjs"
        self.child = await asyncio.create_subprocess_exec(
            shutil.which("node"), str(helper), str(self.home), self.args.mode,
            str(self.args.kimi), cwd=self.home, env=env(self.home),
            stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        return self

    async def __aexit__(self, *_):
        if self.child.returncode is None:
            # EOF causes the helper's finally block to stop its own Kimi child.
            self.child.stdin.close()
        require(await asyncio.wait_for(self.child.wait(), 35) == 0, "Kimi fixture failed")

    async def call(self, op, session=None):
        self.child.stdin.write((json.dumps({"op": op, "id": session}) + "\n").encode())
        await self.child.stdin.drain()
        answer = await asyncio.wait_for(self.child.stdout.readline(), 40)
        require(answer, f"fixture disconnected during {op}")
        return json.loads(answer)

    async def seed(self):
        result = await self.call("start")
        self.version = result["version"]
        # The helper checks the registration PID and profile before returning.
        registrations = list((self.profile / "server" / "instances").glob("*.json"))
        require(len(registrations) == 1, "unexpected Kimi registrations")
        record = json.loads(registrations[0].read_text(encoding="utf-8"))
        require(record["host"] == "127.0.0.1" and isinstance(record["port"], int),
                "expected loopback KAP")
        token = (self.profile / "server.token").read_text(encoding="utf-8").strip()
        headers = {"Authorization": "Bearer " + token}
        async with aiohttp.ClientSession(
                base_url=f"http://127.0.0.1:{record['port']}", headers=headers,
                timeout=aiohttp.ClientTimeout(total=8), trust_env=False) as client:
            async def api(route, body=None):
                async with client.request("GET" if body is None else "POST",
                                          "/api/v1/" + route,
                                          json=body, allow_redirects=False) as response:
                    require(response.status == 200, "KAP request failed")
                    data = await response.json()
                    require(data["code"] == 0, "KAP refused fixture request")
                    return data["data"]

            meta = await api("meta")
            require(Path(meta["home_dir"]).samefile(self.profile)
                    and meta["server_version"] == self.version, "wrong Kimi profile")
            other = self.home / "outside"
            other.mkdir(mode=0o700)
            for folder, text in [(other, "PRIVATE-OUTSIDE"), (self.home / "project", "RH20-A")]:
                native = await api("sessions", {
                    "workspace_root": str(folder), "agent_config": {"model": "flash"}})
                route = "sessions/" + native["id"]
                accepted = await api(route + "/prompts", {
                    "prompt_id": uid(), "content": [{"type": "text", "text": text}]})
                require(accepted["status"] in ("running", "queued"), "Kimi seed failed")
                async with asyncio.timeout(25):
                    while True:
                        turns = (await api(route + "/agents/main/turns?page_size=1"))["turns"]
                        if turns and turns[-1]["status"] == "ended":
                            break
                        await asyncio.sleep(0.15)
                if folder == other:
                    self.outside = native["id"]
                else:
                    self.session = native["id"]
        self.expected = (await self.call("history", self.session))["items"]
        require([item[1] for item in self.expected] == ["RH20-A", "OK-RH20-A"],
                "missing pre-existing conversation")
        await asyncio.sleep(0.8)
        await self.call("stop")
        print("PASS isolated KAP", self.version, "two native projects", flush=True)


class Device:
    """Simulate only Chamber's pairing and device endpoints, never the adapter."""
    def __init__(self, native):
        self.native = native
        self.home = native.home
        self.harness = "kimi-" + native.args.mode
        self.code = secrets.token_urlsafe(24)
        self.token = secrets.token_urlsafe(32)
        self.paired = False
        self.ws = self.child = self.session = self.stream = None
        self.seq = 0
        self.messages = {}
        self.events = asyncio.Queue()
        self.closed = False

    async def __aenter__(self):
        app = web.Application()
        app.router.add_post("/api/v1/remote/pairings/redeem", self.redeem)
        app.router.add_get("/ws/remote", self.websocket)
        self.runner = web.AppRunner(app, access_log=None, shutdown_timeout=2)
        await self.runner.setup()
        await web.TCPSite(self.runner, "127.0.0.1", 0).start()
        self.server = f"http://127.0.0.1:{self.runner.addresses[0][1]}"
        return self

    async def __aexit__(self, *_):
        self.closed = True
        try:
            if self.ws is not None and not self.ws.closed:
                with contextlib.suppress(OSError, RuntimeError):
                    await self.ws.send_json({"type": "revoked"})
            if self.child and self.child.returncode is None:
                try:
                    await asyncio.wait_for(self.child.wait(), 10)
                except TimeoutError:
                    self.child.kill()
                    await self.child.wait()
        finally:
            await self.runner.cleanup()

    async def redeem(self, request):
        q = await request.json()
        if self.paired or q.get("code") != self.code or q.get("name") != "fixture":
            raise web.HTTPForbidden()
        self.paired = True
        return web.json_response({"data": {"endpointId": uid(), "token": self.token}})

    async def websocket(self, request):
        if not self.paired or request.headers.get("Authorization") != "Bearer " + self.token:
            raise web.HTTPForbidden()
        socket = web.WebSocketResponse(compress=False)
        await socket.prepare(request)
        try:
            require(self.ws is None, "unexpected reconnect")
            self.ws = socket
            async for item in socket:
                frame = item.json()
                require(self.native.outside not in item.data and "PRIVATE-OUTSIDE" not in item.data,
                        "out-of-scope project data escaped")
                kind = frame["type"]
                if kind == "hello":
                    require(frame["version"] == 1 and len(frame["workspaces"]) == 1, "bad grant")
                    self.grant = frame["workspaces"][0]
                    require(self.grant["harness"] == self.harness
                            and self.grant["label"] == "project", "wrong harness or workspace")
                    await socket.send_json({
                        "type": "ready", "version": 1, "offline": True,
                        "presence": True, "directory": True, "collaboration": True,
                        "sessionTools": True, "claude": True, "dsh": True,
                        "discovery": {"mode": "selected", "revision": 1,
                                      "excludedHarnesses": [], "excludedProjects": []}})
                elif kind == "ping":
                    await socket.send_json({"type": "pong"})
                elif kind == "update":
                    self.stream = self.stream or frame["streamId"]
                    require(self.stream == frame["streamId"] and frame["seq"] == self.seq + 1,
                            "unexpected update sequence")
                    self.seq = frame["seq"]
                    session = frame["update"]["session"]
                    require(session["nativeId"] == self.native.session
                            and all(self.grant[k] == session[k]
                                    for k in ("installationId", "workspaceId")),
                            "wrong session or grant")
                    await socket.send_json({"type": "ack", "seq": self.seq, "streamId": self.stream})
                    self.events.put_nowait(frame)
                elif kind == "receipt":
                    self.events.put_nowait(frame)
                else:
                    raise RuntimeError(f"unexpected frame {kind}")
            require(self.closed, "lost cloud connection")
        except Exception as exc:
            self.events.put_nowait(exc)
        return socket


    async def run(self):
        args = self.native.args
        directory = str(self.home / "device")
        opts = dict(cwd=self.home, stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.child = await asyncio.create_subprocess_exec(
            str(args.connector), "pair", "--legacy", "--name", "fixture",
            "--server", self.server, "--workspace", str(self.home / "project"),
            "--harness", self.harness, "--state-dir", directory,
            env=dict(env(self.home), CHAMBER_PAIRING_CODE=self.code), **opts)
        code = await asyncio.wait_for(self.child.wait(), 25)
        require(code == 0 and self.paired, f"product pair failed ({code})")
        self.child = await asyncio.create_subprocess_exec(
            str(args.connector), "run", "--state-dir", directory,
            env=env(self.home), **opts)
        await self.wait("catalog", lambda: self.session is not None)
        require(self.session["capabilities"].get("offline") == "catalog" and not self.messages,
                "unexpected initial offline catalog")
        print("PASS fixed project pair, hello and offline catalog", flush=True)

    async def wait(self, stage, predicate):
        try:
            async with asyncio.timeout(36):
                while not predicate():
                    item = await self.events.get()
                    if isinstance(item, Exception):
                        raise item
                    if item["type"] == "receipt":
                        receipt = item["receipt"]
                        require(self.pending == receipt["commandId"], "unrelated receipt")
                        self.result = receipt
                        self.pending = None
                    else:
                        self.session = item["update"]["session"]
                        for msg in item["update"]["messages"]:
                            self.messages[msg["messageId"]] = msg
        except TimeoutError as error:
            raise RuntimeError(f"timeout at {stage}, seq={self.seq}, "
                               f"exit={self.child.returncode}") from error

    def target(self):
        return {k: self.session[k] for k in (
            "installationId", "workspaceId", "nativeId", "runtimeId")}

    async def command(self, action, target=None, command_id=None):
        expires = datetime.now(timezone.utc) + timedelta(seconds=40)
        self.pending = command_id or uid()
        self.result = None
        await self.ws.send_json({"type": "command", "command": {
            "commandId": self.pending, "target": target or self.target(), "action": action,
            "expiresAt": expires.isoformat(timespec="milliseconds").replace("+00:00", "Z")}})
        await self.wait(action["kind"], lambda: self.result is not None)
        return self.result

    def check_history(self, expected):
        for key, text in expected:
            entry = self.messages.get(key, {})
            require(entry.get("text") == text and entry.get("status") == "completed",
                    "history text, ID or status differs from KAP")

    async def exercise(self):
        await self.run()
        opened = await self.command({"kind": "open"})
        require(opened["state"] == "applied", f"open failed ({opened.get('reason')})")
        self.check_history(self.native.expected)
        require(self.session["capabilities"].get("resume") is True, "missing explicit resume")
        old = self.target()
        print("PASS cloud open and existing KAP history IDs", flush=True)
        # Bring back the verified service ourselves. Never let a test spawn
        # another copy of an installed client against a default profile.
        require((await self.native.call("start"))["version"] == self.native.version,
                "native provider version changed")
        if not self.native.args.at_registration:
            # The /meta endpoint can come up before the persisted KAP index
            # settles. Verify the thread and its prior turn on this new host.
            history = await self.native.call("history", self.native.session)
            require(history["items"] == self.native.expected,
                    "native host lost the original history on restart")
            await asyncio.sleep(1)
        resumed = await self.command({"kind": "open", "resume": True})
        require(resumed["state"] == "applied"
                and self.target()["runtimeId"] != old["runtimeId"]
                and resumed.get("resumedRuntimeId") == self.target()["runtimeId"],
                f"resume failed ({resumed.get('reason')})")
        stale = await self.command({"kind": "open"}, target=old)
        require(stale["state"] == "rejected" and stale.get("reason") == "stale_target",
                "retired runtime accepted a command")
        await self.wait("resumed idle", lambda: self.session["phase"] == "idle")
        print("PASS explicit resume into same session and stale runtime rejection", flush=True)

        command = {"kind": "send", "expectedTurnId": None, "mode": "auto", "text": "RH20-B"}
        identifier = uid()
        delivered = await self.command(command, command_id=identifier)
        require(delivered["state"] in ("accepted", "applied", "queued"),
                f"continuation failed ({delivered.get('reason')})")
        await self.wait("continued reply", lambda: self.session["phase"] == "idle" and any(
            m["text"] == "OK-RH20-B" and m["status"] == "completed"
            for m in self.messages.values()))
        replayed = await self.command(command, command_id=identifier)
        require(replayed == delivered, "duplicate command changed receipt")
        await asyncio.sleep(0.8)
        second = (await self.native.call("history", self.native.session))["items"]
        require([item[1] for item in second] == ["RH20-B", "OK-RH20-B"],
                "native follow-up missing")
        self.check_history(second)
        trace = await self.native.call("trace")
        require([c for c in trace["calls"] if c] == [
            ["RH20-A"], ["RH20-A", "OK-RH20-A", "RH20-B"]],
            "native context lost or duplicate delivery")
        while not self.events.empty():
            event = self.events.get_nowait()
            if isinstance(event, Exception):
                raise event
            require(event["type"] == "update", "unexpected duplicate receipt")
        require(self.child.returncode is None, "connector exited unexpectedly")
        print("PASS paired continuation, native readback, one delivery and scope isolation", flush=True)


async def run(args):
    with tempfile.TemporaryDirectory(prefix="rh24-kimi-") as root:
        home = Path(root).resolve(strict=True)
        (home / "project").mkdir(mode=0o700)
        async with Native(args, home) as native:
            await native.seed()
            async with Device(native) as device:
                await device.exercise()
                frames = device.seq
        with args.connector.open("rb") as binary:
            digest = hashlib.file_digest(binary, "sha256").hexdigest()
        return {"mode": args.mode, "kimi": native.version, "connector_sha256": digest,
                "acknowledged_updates": frames, "continued_turns": 1,
                "duplicate_deliveries": 0, "foreign_sessions": 0}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mode", required=True, choices=("desktop", "web"))
    parser.add_argument("--kimi", type=Path, required=True, help="Kimi Code 2.10.x binary")
    parser.add_argument("--connector", type=Path, required=True, help="Rust Connector binary")
    parser.add_argument("--at-registration", action="store_true",
                        help="probe explicit resume immediately after KAP /meta")
    args = parser.parse_args()
    for key in ("kimi", "connector"):
        path = getattr(args, key).resolve(strict=True)
        require(path.is_file() and os.access(path, os.X_OK), f"invalid {key} program")
        setattr(args, key, path)
    require(shutil.which("node"), "Node required by Kimi test helper")
    print(json.dumps(asyncio.run(run(args))))
