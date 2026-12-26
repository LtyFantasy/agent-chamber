# /// script
# requires-python = ">=3.11"
# dependencies = ["aiohttp>=3.11,<4", "psutil>=6,<8"]
# ///
"""RH-24h. Compare two unmodified Connector programs over real loopback sockets.

Every process gets a new profile. Never start an installed provider, contact
a real site or install a startup trigger. See README.md for the measured work.
"""
import argparse
import asyncio
from collections import Counter
from datetime import datetime, timedelta, timezone
import hashlib
import json
from math import ceil
import os
from pathlib import Path
import platform
import secrets
import statistics
import subprocess
import sys
import tempfile
import time
import uuid

import aiohttp
from aiohttp import web
import psutil


THREAD = "a564c758-a423-42a8-b75f-c0768efb5221"
BODY = "Fixture · 已打开隔离工作区。0123456789 " * 8
TICK = time.perf_counter_ns
MIB = 1024 ** 2


def require(test, reason):
    if not test:
        raise RuntimeError(reason)


def elapsed(start):
    return (TICK() - start) / 1e6


def stats(values):
    if any(value is None for value in values):
        return None
    ordered = sorted(values)
    return {
        "n": len(ordered),
        "median": round(statistics.median(ordered), 3),
        **{f"p{p}": round(ordered[ceil(len(ordered) * p / 100) - 1], 3)
           for p in (95, 99)},
        "max": round(ordered[-1], 3),
    }


def memory(process):
    # Resident set and private resident pages. Never substitute commit size for USS.
    private = getattr(process, "memory_footprint", None)
    try:
        full = private() if private else process.memory_full_info()
        uss = full.uss / MIB
    except (AttributeError, NotImplementedError, psutil.AccessDenied):
        # Some account policies do not allow querying another task's private pages.
        uss = None
    return process.memory_info().rss / MIB, uss


def cpu(process):
    value = process.cpu_times()
    return 1000 * (value.user + value.system)


def environment(home):
    # Deliberately omit all parent application settings, proxies, tokens, shell
    # profiles and native daemon variables. No provider executable is on PATH.
    env = {k: os.environ[k] for k in (
        "SystemRoot", "WINDIR", "SystemDrive", "COMSPEC", "PATHEXT",
        "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS",
    ) if k in os.environ}
    env.update(HOME=str(home), USERPROFILE=str(home), PATH="", LANG="C.UTF-8",
               LC_ALL="C.UTF-8", NO_PROXY="*", TZ="UTC")
    if os.name == "nt":
        system = Path(env["SystemRoot"]) / "System32"
        env.update(HOMEDRIVE=home.drive, HOMEPATH=str(home)[len(home.drive):],
                   PATH=os.pathsep.join(map(str, (system, system / "WindowsPowerShell/v1.0"))))
    for key, name in {
        "APPDATA": "Roaming", "LOCALAPPDATA": "Local", "CODEX_HOME": ".codex",
        "KIMI_CODE_HOME": ".kimi-code", "CLAUDE_CONFIG_DIR": ".claude",
        "XDG_CONFIG_HOME": "config", "XDG_STATE_HOME": "state",
        "XDG_DATA_HOME": "data", "XDG_CACHE_HOME": "cache", "XDG_RUNTIME_DIR": "runtime",
        "TEMP": "tmp", "TMP": "tmp", "TMPDIR": "tmp",
    }.items():
        directory = home / name
        directory.mkdir(mode=0o700, exist_ok=True)
        env[key] = str(directory)
    return env


class Fixture:
    """Three endpoints on a single ephemeral 127.0.0.1 listener."""

    def __init__(self, home):
        self.home = home
        self.env = environment(home)
        self.state = home / "profile"
        self.workspace = home / "workspace"
        self.workspace.mkdir(mode=0o700)
        self.code = secrets.token_urlsafe(24)
        self.token = secrets.token_urlsafe(32)
        self.local = secrets.token_urlsafe(32)
        self.endpoint = str(uuid.uuid4())
        self.redeemed = False
        self.failed = asyncio.get_running_loop().create_future()
        self.updates = asyncio.Event()
        self.received = asyncio.Event()
        self.replies = Counter()
        self.calls = Counter()
        self.command_id = None
        self.seq = 0
        self.stream = None
        self.cloud = None
        self.target = None
        self.probe = {}
        self.peer = None
        self.closing = False
        self.thread = {
            "id": THREAD, "cwd": str(self.workspace), "source": "cli",
            "status": {"type": "idle"}, "modelProvider": "fixture",
            "preview": "A local fixture", "name": "Connector benchmark",
            "ephemeral": False, "archived": False, "cliVersion": "0.179.0",
            "createdAt": 1760000000, "updatedAt": 1760000005,
            "turns": [],
        }
        self.turns = [{
            "id": "local-turn", "status": "completed", "error": None,
            "items": [
                {"type": "userMessage", "id": "u1",
                 "content": [{"type": "text", "text": "打开工作区", "text_elements": []}]},
                {"type": "agentMessage", "id": "a1", "text": BODY},
            ],
        }]

    async def __aenter__(self):
        app = web.Application(client_max_size=8192)
        app.router.add_post("/api/v1/remote/pairings/redeem", self.redeem)
        app.router.add_get("/ws/remote", self.ws)
        app.router.add_get("/", self.ws)
        self.runner = web.AppRunner(app, access_log=None, shutdown_timeout=2)
        await self.runner.setup()
        site = web.TCPSite(self.runner, "127.0.0.1", 0)
        await site.start()
        self.host = f"127.0.0.1:{self.runner.addresses[0][1]}"
        return self

    async def __aexit__(self, *_):
        self.closing = True
        await self.runner.cleanup()

    async def redeem(self, request):
        body = await request.json()
        if self.redeemed or body.get("code") != self.code or body.get("name") != "fixture":
            raise web.HTTPForbidden()
        self.redeemed = True
        return web.json_response({"data": {"endpointId": self.endpoint, "token": self.token}})

    async def ws(self, request):
        cloud = request.path == "/ws/remote"
        expected = self.token if cloud else self.local
        if not self.redeemed or request.headers.get("Authorization") != "Bearer " + expected:
            raise web.HTTPForbidden()
        socket = web.WebSocketResponse(compress=False)
        await socket.prepare(request)
        try:
            if cloud:
                require(self.cloud is None, "unexpected cloud reconnect")
                self.cloud = socket
            else:
                require(self.peer is None, "unexpected native reconnect")
                self.peer = socket
            async for message in socket:
                require(message.type == aiohttp.WSMsgType.TEXT, "expected text frame")
                if cloud:
                    await self.remote(message.json())
                else:
                    await self.native(message.json())
            require(self.closing, "unexpected socket close")
        except Exception as error:
            if not self.closing and not self.failed.done():
                self.failed.set_result(error)
        return socket

    async def native(self, data):
        method = data["method"]
        self.calls[method] += 1
        if method == "initialized":
            return
        params = data.get("params", {})
        if method == "initialize":
            result = {"codexHome": self.env["CODEX_HOME"], "userAgent": "codex-cli/0.179.0"}
        elif method == "model/list":
            result = {"data": [], "nextCursor": None}
        elif method == "thread/loaded/list":
            result = {"data": [THREAD], "nextCursor": None}
        elif method == "thread/list":
            require(params.get("cwd") in (None, str(self.workspace)), "foreign workspace")
            result = {"data": [self.thread], "nextCursor": None}
        elif method in ("thread/read", "thread/resume", "thread/goal/get"):
            require(params["threadId"] == THREAD, "foreign thread")
            if method == "thread/read":
                result = {"thread": self.thread}
            elif method == "thread/resume":
                result = {
                    "thread": dict(self.thread, turns=self.turns), "cwd": str(self.workspace),
                    "model": "fixture", "modelProvider": "fixture", "reasoningEffort": "medium",
                    "sandbox": {"type": "readOnly"}, "approvalPolicy": "on-request",
                }
            else:
                result = {"goal": None}
        else:
            raise RuntimeError(f"unexpected App Server method {method!r}")
        await self.peer.send_json({"id": data["id"], "result": result})


    async def remote(self, frame):
        kind = frame["type"]
        self.replies[kind] += 1
        if kind == "hello":
            self.probe["hello_ms"] = round(elapsed(self.start), 3)
            require(frame["version"] == 1 and len(frame["workspaces"]) == 1,
                    "expected one granted workspace")
            self.grant = frame["workspaces"][0]
            require(self.grant["harness"] == "codex", "wrong harness")
            await self.cloud.send_json({
                "type": "ready", "version": 1, "offline": True, "presence": True,
                "collaboration": True, "directory": True, "sessionTools": True,
            })
        elif kind == "ping":
            await self.cloud.send_json({"type": "pong"})
        elif kind == "update":
            require(frame["seq"] == self.seq + 1, "unexpected stream sequence")
            self.seq += 1
            self.stream = self.stream or frame["streamId"]
            require(self.stream == frame["streamId"], "stream changed")
            session = frame["update"]["session"]
            target = {key: session[key] for key in (
                "installationId", "workspaceId", "runtimeId", "nativeId")}
            require(target["nativeId"] == THREAD and all(
                target[key] == self.grant[key] for key in ("installationId", "workspaceId")),
                "unexpected grant or session")
            require(self.target in (None, target), "native target changed")
            self.target = target
            self.probe.setdefault("first_update_ms", round(elapsed(self.start), 3))
            if any(BODY.strip() in row.get("text", "")
                   for row in frame["update"]["messages"]):
                self.replies["fixture_body"] += 1
            await self.cloud.send_json({"type": "ack", "seq": self.seq, "streamId": self.stream})
            self.updates.set()
        elif kind == "receipt":
            receipt = frame["receipt"]
            require(self.command_id is not None and receipt.get("commandId") == self.command_id,
                    "duplicate or unrelated receipt")
            self.command_id = None
            require(receipt["state"] == "applied",
                    f"open failed ({receipt['state']}, {receipt.get('reason', '-')})")
            require(self.seq > self.before and self.calls["thread/read"] > self.read_before,
                    "receipt without native read and acknowledged update")
            self.latency = elapsed(self.sent_at)
            self.received.set()
        else:
            raise RuntimeError(f"unexpected device frame {kind!r}")

    async def wait(self, event, operation, timeout):
        listener = asyncio.create_task(event.wait())
        try:
            done, _ = await asyncio.wait(
                (listener, self.failed, self.exit), timeout=timeout,
                return_when=asyncio.FIRST_COMPLETED)
            if self.failed in done:
                raise self.failed.result()
            if self.exit in done:
                raise RuntimeError(f"run exited during {operation} ({self.exit.result()})")
            require(listener in done, f"timeout during {operation}")
        finally:
            listener.cancel()

    async def open(self, uid):
        self.received.clear()
        self.command_id = uid
        self.before = self.seq
        self.read_before = self.calls["thread/read"]
        deadline = datetime.now(timezone.utc) + timedelta(minutes=1)
        body = json.dumps({
            "type": "command", "command": {
                "commandId": uid, "target": self.target, "action": {"kind": "open"},
                "expiresAt": deadline.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            }}, ensure_ascii=False, separators=(",", ":"))
        self.sent_at = TICK()
        await self.cloud.send_str(body)
        await self.wait(self.received, "open", 15)
        return self.latency

    async def spawn(self, exe, *args, **extra):
        return await asyncio.create_subprocess_exec(
            str(exe), *args, cwd=self.home, env=dict(self.env, **extra),
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    async def sample(self, exe, idle, warmup, ids):
        start = TICK()
        child = await self.spawn(
            exe, "pair", "--legacy", "--server", "http://" + self.host,
            "--state-dir", str(self.state), "--workspace", str(self.workspace),
            "--name", "fixture", "--harness", "codex", CHAMBER_PAIRING_CODE=self.code)
        try:
            code = await asyncio.wait_for(child.wait(), 90)
            require(code == 0 and self.redeemed, f"pair failed ({code}, redeemed={self.redeemed})")
        finally:
            if child.returncode is None:
                child.kill()
                await child.wait()
        self.probe["pair_total_ms"] = round(elapsed(start), 3)

        self.start = TICK()
        child = await self.spawn(
            exe, "run", "--state-dir", str(self.state),
            CHAMBER_CODEX_WS_URL="ws://" + self.host + "/", CHAMBER_CODEX_WS_TOKEN=self.local)
        self.exit = asyncio.create_task(child.wait())
        try:
            await self.wait(self.updates, "discovery", 60)
            self.probe["first_open_ms"] = round(await self.open(ids[0]), 3)
            self.probe["ready_ms"] = round(elapsed(self.start), 3)
            require(self.replies["fixture_body"] and self.calls["thread/resume"] == 1,
                    "first open must project fixture history")
            if not idle:
                return self.probe
            p = psutil.Process(child.pid)
            await asyncio.sleep(1)
            await self.measure_idle(p, idle)
            for uid in ids[1:warmup + 1]:
                await self.open(uid)
            await self.measure_load(p, ids[warmup + 1:])
            require(not p.children(), "unexpected resident child process")
            return self.probe
        except Exception as error:
            raise RuntimeError(f"{error} (RPC {dict(self.calls)}, frames {dict(self.replies)})") from error
        finally:
            self.closing = True
            if self.cloud is not None and not self.cloud.closed:
                try:
                    await self.cloud.send_json({"type": "revoked"})
                    await asyncio.wait_for(asyncio.shield(self.exit), 4)
                except (OSError, TimeoutError, RuntimeError):
                    pass
            if child.returncode is None:
                child.kill()
            await self.exit

    async def measure_idle(self, p, seconds):
        readings = []
        cpu_before = cpu(p)
        start = TICK()
        for i in range(seconds):
            await asyncio.sleep(max(0, i + 1 - elapsed(start) / 1000))
            if self.failed.done():
                raise self.failed.result()
            require(not self.exit.done(), "exit during idle")
            readings.append(memory(p))
        self.probe["idle"] = {
            "wall_s": round(elapsed(start) / 1000, 3),
            "cpu_ms": round(cpu(p) - cpu_before, 3),
            "rss_mib": stats([pair[0] for pair in readings]),
            "uss_mib": stats([pair[1] for pair in readings]),
        }

    async def measure_load(self, p, ids):
        before = self.calls.copy()
        previous = self.replies.copy()
        cpu_before = cpu(p)
        start = TICK()
        latencies = [await self.open(uid) for uid in ids]
        seconds = elapsed(start) / 1000
        cpu_delta = cpu(p) - cpu_before
        counts = self.calls - before
        replies = self.replies - previous
        require(counts["thread/read"] == replies["receipt"] == len(ids),
                "unexpected read/receipt volume")
        rss, uss = memory(p)
        self.probe["load"] = {
            "wall_s": round(seconds, 4), "cpu_ms": round(cpu_delta, 3),
            "commands_per_s": round(len(ids) / seconds, 3), "receipt_ms": stats(latencies),
            "rss_after_mib": round(rss, 3), "uss_after_mib": round(uss, 3) if uss is not None else None,
            "native": dict(counts), "frames": dict(replies),
        }


def describe(exe):
    with exe.open("rb") as f:
        digest = hashlib.file_digest(f, "sha256").hexdigest()
    return {"sha256": digest, "bytes": exe.stat().st_size}


def summarize(rows):
    grouped = {}
    for kind in sorted({row["kind"] for row in rows}):
        samples = [row for row in rows if row["kind"] == kind]
        summary = {name: stats([row[name] for row in samples])
                   for name in ("pair_total_ms", "hello_ms", "first_update_ms", "ready_ms")}
        loads = [row for row in samples if "load" in row]
        summary.update(
            idle_rss_mib=stats([row["idle"]["rss_mib"]["median"] for row in loads]),
            idle_uss_mib=stats([row["idle"]["uss_mib"] and row["idle"]["uss_mib"]["median"]
                                for row in loads]),
            idle_cpu_ms=stats([row["idle"]["cpu_ms"] for row in loads]),
            batch_cpu_ms=stats([row["load"]["cpu_ms"] for row in loads]),
            commands_per_s=stats([row["load"]["commands_per_s"] for row in loads]),
            round_p95_ms=[row["load"]["receipt_ms"]["p95"] for row in loads],
        )
        grouped[kind] = summary
    return grouped


async def run(args, executables):
    report = {
        "schema": 1, "workload": "connector-open-v1",
        "system": sys.platform, "machine": platform.machine(), "os_release": platform.release(),
        "driver_sha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
        "python": sys.version.split()[0], "psutil": psutil.__version__,
        "aiohttp": aiohttp.__version__, "fixture_user_agent": "codex-cli/0.179.0",
        "idle_s": args.idle, "warmup": args.warmup, "commands": args.commands,
        "cycles": args.cycles, "extra_start_cycles": args.starts,
        "runs": [],
    }
    ids = [str(uuid.uuid5(uuid.UUID(THREAD), str(i)))
           for i in range(1 + args.warmup + args.commands)]
    order = ("node", "rust", "rust", "node") if len(executables) == 2 else tuple(executables)
    for group in range(args.cycles + args.starts):
        for kind in order:
            # A new listener, state database, code, device, profile and credentials
            # on every launch. Cleanup is confined to this one temporary folder.
            print(f"run {len(report['runs']) + 1} {kind}", file=sys.stderr, flush=True)
            with tempfile.TemporaryDirectory(prefix="connector-bench-") as tmp:
                async with Fixture(Path(tmp).resolve(strict=True)) as fixture:
                    sample = await fixture.sample(executables[kind],
                                                  args.idle if group < args.cycles else 0,
                                                  args.warmup, ids)
                    report["runs"].append({"kind": kind, **sample})
    # Avoid reading both executable images into the OS cache before startup.
    report["programs"] = {k: describe(exe) for k, exe in executables.items()}
    report["summary"] = summarize(report["runs"])
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", type=Path, help="Node SEA Connector 1.118.0 executable")
    parser.add_argument("--rust", type=Path, help="Rust Connector release executable")
    parser.add_argument("--out", type=Path, help="new JSON report file, or stdout if omitted")
    parser.add_argument("--idle", type=int, default=30, help="idle seconds per measured run")
    parser.add_argument("--warmup", type=int, default=20)
    parser.add_argument("--commands", type=int, default=250)
    parser.add_argument("--cycles", type=int, default=1, help="ABBA cycles")
    parser.add_argument("--starts", type=int, default=0, help="extra ABBA startup-only cycles")
    args = parser.parse_args()
    programs = {kind: path.resolve(strict=True)
                for kind, path in (("node", args.node), ("rust", args.rust)) if path}
    if not programs or any(not exe.is_file() or not os.access(exe, os.X_OK)
                           for exe in programs.values()):
        parser.error("pass one or both executable files")
    if len(programs) == 2 and os.path.samefile(programs["node"], programs["rust"]):
        parser.error("expected distinct programs")
    if not (1 <= args.idle <= 300 and 0 <= args.warmup <= 500
            and 1 <= args.commands <= 10000 and 1 <= args.cycles <= 10 and 0 <= args.starts <= 10):
        parser.error("invalid benchmark duration or workload")
    if args.out and (args.out.exists() or not args.out.parent.is_dir()):
        parser.error("choose a new report file in an existing directory")
    report = asyncio.run(run(args, programs))
    if any(row["idle"]["uss_mib"] is None for row in report["runs"] if "idle" in row):
        print("Private resident memory unavailable. USS reported as null.", file=sys.stderr)
    if args.out:
        with args.out.open("x", encoding="utf-8") as out:
            json.dump(report, out, indent=2)
            out.write("\n")
        print(json.dumps(report["summary"], indent=2))
    else:
        print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
