"""Exercise a packaged Connector against a real, isolated native Codex App Server.

python3 -I -B tests/codex-product/run.py --bin /absolute/chamber-connector \
    --codex /absolute/codex [--scratch /tmp]

Python 3.9+ stdlib. Pass a native executable with "app-server proxy" support.
The model and control plane are disposable HTTP/WS peers on loopback. No
desktop connection, user profile, real device, model key or service install.
"""
import argparse
import asyncio
import base64
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import sys
import tempfile
import uuid


def check(condition, why):
    if not condition:
        raise AssertionError(why)


def uid():
    return str(uuid.uuid4())


def passed(message):
    print("PASS", message, flush=True)


def accept_key(key):
    material = key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
    return base64.b64encode(hashlib.sha1(material.encode("ascii")).digest()).decode()


async def headers(reader):
    raw = (await reader.readuntil(b"\r\n\r\n")).decode("latin1")
    first, *lines = raw.rstrip("\r\n").split("\r\n")
    return first, {k.lower(): v.strip() for k, v in (line.split(":", 1) for line in lines)}


def masked(data, key):
    return bytes(b ^ key[i % 4] for i, b in enumerate(data))


class Frames:
    """RFC6455 JSON peer in the cloud server or the native observer client."""

    def __init__(self, reader, writer, client=False):
        self.reader = reader
        self.writer = writer
        self.client = client

    async def frame(self, data, opcode=1):
        size = len(data)
        check(size <= 65535, "oversized fixture frame")
        extra = b"" if size < 126 else size.to_bytes(2, "big")
        head = bytes((128 | opcode, (128 if self.client else 0) | min(126, size))) + extra
        key = secrets.token_bytes(4) if self.client else b""
        self.writer.write(head + key + (masked(data, key) if key else data))
        await self.writer.drain()

    async def send(self, **fields):
        await self.frame(json.dumps(fields, separators=(",", ":")).encode())

    async def receive(self):
        read = self.reader.readexactly
        while True:
            opcode, size = await read(2)
            check(opcode in (129, 137, 138) and bool(size & 128) != self.client,
                  "unexpected websocket frame")
            size &= 127
            if size > 125:
                size = int.from_bytes(await read(2 if size == 126 else 8), "big")
            check(size <= 32 << 20, "oversized reply")
            mask = b"" if self.client else await read(4)
            payload = await read(size)
            body = masked(payload, mask) if mask else payload
            if opcode == 129:
                return json.loads(body)
            if opcode == 137:
                await self.frame(body, 10)


def reply(text):
    ident = uid()
    result = []
    item = dict(id=ident, type="message", role="assistant", phase="final_answer", content=[])

    def emit(kind, **fields):
        data = json.dumps(dict(type=kind, **fields))
        result.append(f"event: {kind}\ndata: {data}\n\n")

    def part(value):
        return dict(type="output_text", text=value, annotations=[])

    emit("response.created", response=dict(id=ident, status="in_progress", object="response"))
    emit("response.output_item.added", item=item, output_index=0)
    emit("response.content_part.added", item_id=ident, output_index=0, content_index=0, part=part(""))
    emit("response.output_text.delta", item_id=ident, output_index=0, content_index=0, delta=text)
    item["content"].append(part(text))
    emit("response.output_item.done", item=item, output_index=0)
    emit("response.completed", response=dict(
        id=ident, status="completed", object="response", output=[],
        usage=dict(input_tokens=10, output_tokens=5, total_tokens=15)))
    return "".join(result).encode()


class Loopback:
    def __init__(self):
        self.token = "rh1_" + secrets.token_urlsafe(32)
        self.code = secrets.token_hex(16)
        self.paired = False
        self.connections = asyncio.Queue()
        self.writers = set()
        self.failed = asyncio.get_running_loop().create_future()
        # B is never authorized. A is seeded natively, then continued twice.
        self.turns = [(uid(), uid()) for _ in range(4)]
        self.count = 0

    def model(self, body):
        schema = body.get("text", {}).get("format", {}).get("schema", {})
        if "title" in schema.get("properties", {}):
            return reply('{"title":"Fixture"}')
        data = json.dumps(body["input"])
        i = self.count
        check(i < len(self.turns), "extra model turn")
        prompt, answer = self.turns[i]
        check(prompt in data and answer not in data, f"unexpected model prompt at turn {i}")
        if i:
            check(all(x not in data for x in self.turns[0]), "private context crossed projects")
            for prior in self.turns[1:i]:
                check(all(x in data for x in prior), f"native context missing at turn {i}")
        self.count += 1
        return reply(answer)

    async def handle(self, reader, writer):
        self.writers.add(writer)
        upgraded = False
        try:
            request, h = await headers(reader)
            method, path, _ = request.split(" ")
            size = int(h.get("content-length", "0"))
            check(0 <= size <= 16 << 20, "unexpected request size")
            raw = await reader.readexactly(size)
            status = "200 OK"
            mime = "application/json"
            if method == "POST" and path == "/api/v1/remote/pairings/redeem":
                check(not self.paired and json.loads(raw) == dict(name="fixture", code=self.code),
                      "unexpected device pairing")
                self.paired = True
                body = json.dumps(dict(data=dict(endpointId=uid(), token=self.token))).encode()
            elif method == "POST" and path == "/v1/responses":
                mime, body = "text/event-stream", self.model(json.loads(raw))
            elif method == "GET" and path == "/ws/remote":
                check(self.paired and h.get("authorization") == "Bearer " + self.token,
                      "unexpected device identity")
                check(h["upgrade"].lower() == "websocket" and h["sec-websocket-version"] == "13",
                      "websocket handshake")
                for feature in ("session-tools", "offline", "presence", "directory"):
                    check(h.get("x-chamber-" + feature) == "1", "missing feature " + feature)
                key = accept_key(h["sec-websocket-key"])
                writer.write(("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\n"
                              f"Upgrade: websocket\r\nSec-WebSocket-Accept: {key}\r\n\r\n").encode())
                await writer.drain()
                upgraded = True
                self.connections.put_nowait(Frames(reader, writer))
                await writer.wait_closed()
                return
            else:
                status, body = "404 Not Found", b"{}"
            writer.write((f"HTTP/1.1 {status}\r\nContent-Type: {mime}\r\n"
                          f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n").encode() + body)
            await writer.drain()
        except (asyncio.IncompleteReadError, ConnectionError):
            # Probes may disconnect without issuing a request.
            pass
        except Exception as exc:
            if not self.failed.done():
                self.failed.set_result(exc)
        finally:
            self.writers.discard(writer)
            if not upgraded or not writer.is_closing():
                writer.close()


class Observer(Frames):
    async def connect(self, home):
        key = base64.b64encode(secrets.token_bytes(16)).decode()
        self.writer.write(("GET / HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\n"
                           f"Upgrade: websocket\r\nSec-WebSocket-Key: {key}\r\n"
                           "Sec-WebSocket-Version: 13\r\n\r\n").encode())
        await self.writer.drain()
        status, h = await headers(self.reader)
        check(status.startswith("HTTP/1.1 101 ") and h["sec-websocket-accept"] == accept_key(key),
              "proxy handshake")
        init = await self.call("initialize", clientInfo=dict(name="rh24_observer", version="1"),
                               capabilities=dict(experimentalApi=True))
        check(Path(init["codexHome"]).resolve() == home, "unexpected native Codex home")
        await self.send(method="initialized")
        version = re.search(r"/(0\.\d+\.\d+[\w.+-]*)", init["userAgent"])
        passed("isolated native App Server via proxy " + (version[1] if version else ""))

    async def call(self, method, **params):
        request = uid()
        await self.send(method=method, params=params, id=request)
        while True:
            event = await self.receive()
            if event.get("id") == request:
                check("result" in event, "native call failed " + method)
                return event["result"]

    async def seed(self, path, prompt):
        result = await self.call("thread/start", cwd=str(path), sandbox="read-only",
                                 approvalPolicy="on-request")
        native = result["thread"]["id"]
        turn = await self.call("turn/start", threadId=native, input=[dict(type="text", text=prompt)])
        while True:
            page = await self.call("thread/list", archived=False, modelProviders=[])
            if any(t["id"] == native and t["status"]["type"] == "idle" for t in page["data"]):
                return native, turn["turn"]["id"]
            await asyncio.sleep(.1)

    async def verify(self, native, turns):
        thread = (await self.call("thread/read", threadId=native, includeTurns=True))["thread"]
        check(thread["id"] == native and [t["id"] for t in thread["turns"]] == turns,
              "unexpected native turn ids, lost or duplicated turn")
        check(all(t["status"] == "completed" for t in thread["turns"]), "native turn failed")


class Cloud:
    def __init__(self, peer, project, native, hidden):
        self.peer = peer
        self.project = project
        self.native = native
        self.forbidden = (hidden, *peer.turns[0])
        self.grant = None
        self.session = {}
        self.messages = {}
        self.receipts = {}
        self.stream = None
        self.seq = 0
        self.passive = True
        self.inflight = None

    async def receive(self):
        frame = await self.ws.receive()
        raw = json.dumps(frame)
        check(not any(x in raw for x in self.forbidden), "excluded project's data on cloud socket")
        return frame

    async def connect(self):
        self.ws = await self.peer.connections.get()
        hello = await self.receive()
        check(hello["type"] == "hello" and hello["version"] == 1, "unexpected hello")
        grant, = hello["workspaces"]
        check(grant["harness"] == "codex" and grant["label"] == self.project.name
              and "cwd" not in grant and "projectId" not in grant, "unexpected fixed grant")
        check(not self.grant or self.grant == grant, "fixed grant changed on reconnect")
        self.grant = grant
        await self.ws.send(type="ready", version=1, offline=True, sessionTools=True,
                           presence=True, directory=True, collaboration=True,
                           discovery=dict(mode="selected", revision=1,
                                          excludedProjects=[], excludedHarnesses=[]))

    def target(self):
        return {k: self.session[k] for k in ("workspaceId", "installationId", "nativeId", "runtimeId")}

    async def pump(self):
        frame = await self.receive()
        kind = frame["type"]
        if kind == "ping":
            for row in frame.get("presence", {}).get("observations", []):
                check(row["nativeId"] == self.native, "foreign presence")
            await self.ws.send(type="pong")
        elif kind == "update":
            self.stream = self.stream or frame["streamId"]
            check(frame["streamId"] == self.stream and frame["seq"] == self.seq + 1,
                  "journal skipped or replayed a confirmed update")
            self.seq = frame["seq"]
            update = frame["update"]
            session = self.session = update["session"]
            check(session["nativeId"] == self.native and all(
                session[k] == self.grant[k] for k in ("installationId", "workspaceId")),
                "foreign session in fixed catalog")
            check(Path(session["directory"]["cwd"]).resolve() == self.project,
                  "unexpected session directory")
            if self.passive:
                check(not update["messages"] and not session["capabilities"]["send"],
                      "passive discovery disclosed content or enabled send")
            for message in update["messages"]:
                check("attachments" not in message, "unexpected attachments in plain message")
                self.messages[message["messageId"]] = message
            await self.ws.send(type="ack", streamId=self.stream, seq=self.seq)
        elif kind == "receipt":
            receipt = frame["receipt"]
            ident = receipt["commandId"]
            # The last receipts may be replayed unchanged on a new lease.
            check(ident == self.inflight or self.receipts.get(ident) == receipt, "unexpected receipt")
            self.receipts[ident] = receipt
        else:
            raise AssertionError("unexpected connector frame " + kind)

    async def until(self, test):
        while not test():
            await self.pump()

    async def command(self, action, target=None, expected="applied"):
        self.inflight = uid()
        expires = dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=45)
        await self.ws.send(type="command", command=dict(
            commandId=self.inflight, target=target or self.target(), action=action,
            expiresAt=expires.isoformat(timespec="milliseconds").replace("+00:00", "Z")))
        await self.until(lambda: self.inflight in self.receipts)
        receipt = self.receipts[self.inflight]
        self.inflight = None
        check(receipt["state"] == expected, f"{action['kind']} got {receipt['state']} "
              f"{receipt.get('reason', '')}")
        return receipt

    def complete(self, index, turn):
        if self.session["phase"] != "idle" or not self.session["capabilities"]["send"]:
            return False
        for role, text in zip(("user", "assistant"), self.peer.turns[index]):
            if not any(m["turnId"] == turn and m["role"] == role and m["status"] == "completed"
                       and m["text"].strip() == text for m in self.messages.values()):
                return False
        return True

    async def send_turn(self, index):
        receipt = await self.command(dict(kind="send", mode="auto", expectedTurnId=None,
                                          text=self.peer.turns[index][0]))
        check(receipt["delivery"] == "newTurn", "send did not start a new native turn")
        await self.until(lambda: self.complete(index, receipt["turnId"]))
        check(self.peer.count == index + 1, "unexpected native invocation count")
        return receipt["turnId"]

    async def exercise(self, first):
        await self.connect()
        await self.until(lambda: self.session)
        check("offline" not in self.session["capabilities"], "native proxy not connected")
        passed("fixed grant and passive catalog for one of two loaded projects")
        self.passive = False
        await self.command(dict(kind="open"))
        await self.until(lambda: self.complete(1, first))
        active = self.target()
        passed("explicit open restored the original user prompt and answer")
        second = await self.send_turn(2)
        check(self.target() == active, "runtime changed on continuation")
        passed("send confirmed on same native thread with original model context")

        # Cut only the cloud transport. Its replacement has no session cache.
        await asyncio.sleep(.25)
        self.ws.writer.close()
        self.session = {}
        self.messages.clear()
        await self.connect()
        await self.until(lambda: self.session)
        check(not self.messages and self.target() == active and self.session["capabilities"]["send"],
              "reconnect failed to refresh session metadata on the same native thread")
        passed("new cloud lease received session snapshot without replaying message content")
        send = dict(kind="send", mode="auto", expectedTurnId=None, text=uid())
        await self.command(send, dict(active, runtimeId=uid()), "rejected")
        third = await self.send_turn(3)
        check(self.target() == active and self.peer.connections.empty(), "unexpected reconnect")
        passed(f"stale runtime rejected, second send retained context across {self.seq} updates")
        return [first, second, third]


def isolated_env(root, home):
    keys = ("SystemRoot", "WINDIR", "COMSPEC", "PATHEXT", "OS", "PROCESSOR_ARCHITECTURE",
            "SystemDrive", "ProgramFiles", "ProgramFiles(x86)", "USERNAME", "LANG")
    env = {k: os.environ[k] for k in keys if k in os.environ}
    if os.name == "nt":
        system = Path(env["SystemRoot"]) / "System32"
        env["PATH"] = os.pathsep.join(map(str, [system, system / "WindowsPowerShell/v1.0"]))
    else:
        env["PATH"] = "/usr/bin:/bin"
    env.update(HOME=str(root), USERPROFILE=str(root), CODEX_HOME=str(home), GIT_CONFIG_NOSYSTEM="1")
    for key in ("APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME",
                "XDG_STATE_HOME", "XDG_RUNTIME_DIR", "KIMI_CODE_HOME", "CLAUDE_CONFIG_DIR", "TMP"):
        value = root / key.lower()
        value.mkdir(0o700)
        env[key] = str(value)
    env["TEMP"] = env["TMPDIR"] = env["TMP"]
    for key in ("HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"):
        env[key] = env[key.lower()] = "127.0.0.1,localhost" if key == "NO_PROXY" else "http://127.0.0.1:1"
    return env


async def reap(process):
    if process.returncode is not None:
        return
    if process.stdin:
        process.stdin.close()
    try:
        process.terminate()
        await asyncio.wait_for(process.wait(), 5)
    except asyncio.TimeoutError:
        process.kill()
        await process.wait()
    except ProcessLookupError:
        await process.wait()


async def exercise(args, root, peer, site):
    project, hidden, home, state = (root / name for name in ("project", "excluded", "c", "state"))
    for path in (project, hidden, home):
        path.mkdir(0o700)
    for path in (project, hidden):
        (path / ".git").mkdir(0o700)
    env = isolated_env(root, home)
    control = home / "app-server-control"
    check(len(os.fsencode(control / "app-server-control.sock")) < 104,
          "scratch path too long for native sockets")
    (home / "config.toml").write_text(f'''model = "gpt-5.4"
model_provider = "fixture"
check_for_update_on_startup = false
sandbox_mode = "read-only"
approval_policy = "on-request"
[analytics]
enabled = false
[model_providers.fixture]
name = "fixture"
wire_api = "responses"
base_url = "{site}/v1"
request_max_retries = 0
stream_max_retries = 0
[projects.{json.dumps(str(project))}]
trust_level = "trusted"
[projects.{json.dumps(str(hidden))}]
trust_level = "trusted"
''', encoding="utf-8")
    children = []
    pipe, null = asyncio.subprocess.PIPE, asyncio.subprocess.DEVNULL

    async def spawn(*argv, stdin=null, stdout=null):
        child = await asyncio.create_subprocess_exec(
            *map(str, argv), cwd=project, env=env, stdin=stdin, stdout=stdout, stderr=null,
            creationflags=0x08000000 if os.name == "nt" else 0)
        children.append(child)
        return child

    async def cli(command, *flags, data=None):
        child = await spawn(args.bin, command, "--state-dir", state, *flags,
                            stdin=pipe if data else null, stdout=pipe)
        output, _ = await asyncio.wait_for(child.communicate(data), 20)
        check(child.returncode == 0, f"connector {command} exited {child.returncode}")
        return output

    try:
        server = await spawn(args.codex, "app-server", "--listen", "unix://")
        for _ in range(250):
            check(server.returncode is None, "native App Server exited early")
            if control.is_dir() and "app-server-control.sock" in os.listdir(control):
                break
            await asyncio.sleep(.04)
        else:
            raise AssertionError("native socket deadline")
        await asyncio.sleep(.1)
        proxy = await spawn(args.codex, "app-server", "proxy", stdin=pipe, stdout=pipe)
        observer = Observer(proxy.stdout, proxy.stdin, True)
        await observer.connect(home)
        private, secret = await observer.seed(hidden, peer.turns[0][0])
        native, first = await observer.seed(project, peer.turns[1][0])
        await observer.verify(private, [secret])
        await observer.verify(native, [first])
        loaded = await observer.call("thread/loaded/list")
        check({private, native} <= set(loaded["data"]), "two loaded threads required")
        page = await observer.call("thread/list", archived=False, modelProviders=[], cwd=str(project),
                                   sourceKinds=["cli", "vscode", "appServer"])
        check([t["id"] for t in page["data"]] == [native], "native project filter failed")
        passed("two loaded native threads, fixed project filter returned one")
        await cli("pair", "--legacy", "--no-browser", "--server", site, "--name", "fixture",
                  "--workspace", project, "--harness", "codex", data=(peer.code + "\n").encode())
        worker = await spawn(args.bin, "run", "--proxy", args.codex, "--state-dir", state)
        cloud = Cloud(peer, project, native, private)
        turns = await cloud.exercise(first)
        check(server.returncode is None and worker.returncode is None, "process exited early")
        await cli("stop")
        check(await asyncio.wait_for(worker.wait(), 10) == 0, "worker did not stop cleanly")
        await observer.verify(native, turns)
        await observer.verify(private, [secret])
        check(server.returncode is None and peer.count == 4, "extra model call or lost server")
        passed("worker stop preserved independent App Server, three permitted turns and one excluded")
    finally:
        # Handles belong to this invocation only. Never enumerate or kill by image name.
        for child in reversed(children):
            await reap(child)


async def run(args, root):
    peer = Loopback()
    async with await asyncio.start_server(peer.handle, "127.0.0.1", 0) as listener:
        port = listener.sockets[0].getsockname()[1]
        test = asyncio.create_task(exercise(args, root, peer, f"http://127.0.0.1:{port}"))
        try:
            await asyncio.wait([test, peer.failed], timeout=100, return_when=asyncio.FIRST_COMPLETED)
            if peer.failed.done():
                raise peer.failed.result()
            check(test.done(), "fixture deadline")
            await test
        finally:
            if not test.done():
                test.cancel()
                await asyncio.gather(test, return_exceptions=True)
            for writer in peer.writers:
                writer.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bin", type=Path, required=True)
    parser.add_argument("--codex", type=Path, required=True)
    parser.add_argument("--scratch", type=Path, default=Path(
        "/tmp" if sys.platform == "darwin" else tempfile.gettempdir()))
    args = parser.parse_args()
    for path in (args.bin, args.codex):
        check(path.is_absolute() and path.is_file(), "absolute executable path required")
    check(args.scratch.is_absolute() and args.scratch.is_dir(), "absolute scratch parent required")
    parent = args.scratch.resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="rc", dir=parent) as directory:
        root = Path(directory).resolve(strict=True)
        check(root.parent == parent and not any(root.iterdir()), "unexpected scratch directory")
        if os.name != "nt":
            check(root.stat().st_uid == os.getuid() and not root.stat().st_mode & 0o077,
                  "scratch directory must be private")
        asyncio.run(run(args, root))


if __name__ == "__main__":
    main()
