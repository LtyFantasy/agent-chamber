"""Cross-platform native smoke. Invoke after cargo build --example claude-live.

python examples/claude-live/run.py --bin path/to/claude-live --claude path/to/claude \
    --python path/to/isolated/sdk/python --scratch path/to/private/test/parent

Keeps the run directory until the isolated background daemon exits. No real user
profile, tokens, remote API, project, approval or desktop process is involved.
"""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import tempfile
import threading
import time
import uuid


class Model(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers.get("content-length", "0"))) or "{}")

        def reply(body):
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(body).encode())

        if "count_tokens" in self.path:
            return reply({"input_tokens": 100})
        if not self.path.startswith("/v1/messages"):
            return reply({"data": []})
        content = json.dumps(data.get("messages", []))
        first = "RH24-FIRST" in content
        second = "RH24-SECOND" in content
        dispatch = "RH24-DISPATCH" in content
        approval = "decline" if "RH24-DECLINE" in content else "accept" if "RH24-ACCEPT" in content else None
        child = marker in content and not dispatch
        main = bool(data.get("stream") and data.get("tools") and not child)
        if main:
            turns.append((first, second, "RH24-ONE" in content, "RH24-title-" in content))
        text = marker + " result" if child else "RH24-TWO" if second else "RH24-ONE"
        if dispatch:
            text = "RH24-DISPATCHED"
        if approval:
            text = "RH24-RESULT-" + approval
        msg = dict(id="msg_" + str(uuid.uuid4()), model=data.get("model"), type="message",
                   role="assistant", content=[], stop_reason=None, stop_sequence=None,
                   usage={"input_tokens": 111, "output_tokens": 0})
        if not data.get("stream"):
            msg.update(content=[dict(type="text", text=text)], stop_reason="end_turn")
            return reply(msg)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        def event(kind, **fields):
            body = json.dumps({"type": kind, **fields})
            self.wfile.write(f"event: {kind}\ndata: {body}\n\n".encode())
            self.wfile.flush()

        event("message_start", message=msg)
        call = None
        if main and approval and approval not in tools:
            tools.add(approval)
            call = ("Write", {"file_path": str(project / (approval + ".txt")),
                              "content": "synthetic local fixture"})
        if main and dispatch and "dispatch" not in tools:
            tools.add("dispatch")
            call = ("Agent", {"description": "Isolated test", "prompt": marker,
                              "subagent_type": "general-purpose"})
        elif main and dispatch and not child and "dispatch" in tools:
            time.sleep(2)
        if call:
            name, arguments = call
            event("content_block_start", index=0, content_block=dict(
                type="tool_use", id="toolu_rh24_" + (approval or "fixture"), name=name, input={}))
            event("content_block_delta", index=0, delta=dict(
                type="input_json_delta", partial_json=json.dumps(arguments)))
        else:
            event("content_block_start", index=0, content_block=dict(type="text", text=""))
            event("content_block_delta", index=0, delta=dict(type="text_delta", text=text))
        event("content_block_stop", index=0)
        event("message_delta", delta=dict(stop_reason="tool_use" if call else "end_turn",
                                          stop_sequence=None), usage={"output_tokens": 12})
        event("message_stop")


def cli(*args):
    return subprocess.run([str(binary), *args], env=env, cwd=project, check=True, text=True,
                          stdin=subprocess.DEVNULL, capture_output=True, timeout=42).stdout


def run():
    with ThreadingHTTPServer(("127.0.0.1", 0), Model) as server:
        env["ANTHROPIC_BASE_URL"] = f"http://127.0.0.1:{server.server_port}"
        threading.Thread(target=server.serve_forever, daemon=True).start()
        print(f"isolated {root.name}, {cli('--version').strip()}", flush=True)
        first = cli("-p", "RH24-FIRST", "--model", env["ANTHROPIC_MODEL"], "--session-id", sid)
        assert "RH24-ONE" in first and len(turns) == 1
        try:
            subprocess.run([str(args.bin.resolve(strict=True)), sid], cwd=project, env=env,
                           check=True, timeout=140, stdin=subprocess.DEVNULL)
            second = 2 if args.idle_wake else 1
            assert len(turns) > second and turns[second][:3] == (True, True, True), turns
            assert all(not t[3] for t in turns), "native title entered model context"
            assert not args.idle_wake or (len(turns) == 3 and not turns[1][1]), turns
            assert not args.dispatch or "dispatch" in tools
            if args.approval:
                assert (project / "accept.txt").read_text().strip() == "synthetic local fixture"
                assert not (project / "decline.txt").exists()
            print("PASS loopback confirms native continuity and clean model context", flush=True)
        finally:
            for row in json.loads(cli("agents", "--json")):
                if (row.get("sessionId") == sid and row.get("kind") == "background"
                        and Path(row.get("cwd", "")) == project
                        and len(row.get("id", "")) == 8
                        and all(c in "0123456789abcdef" for c in row["id"].lower())):
                    cli("stop", row["id"])
                    print("stopped isolated job", flush=True)
            server.shutdown()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    for opt in ["bin", "claude", "python", "scratch"]:
        parser.add_argument("--" + opt, type=Path, required=True)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--dispatch", action="store_true",
                        help="manually resume with Agent enabled for a real lifecycle test")
    modes.add_argument("--approval", action="store_true",
                       help="manually resume and exercise two isolated native Write prompts")
    modes.add_argument("--idle-wake", action="store_true",
                       help="continue a native background session without a Web open")
    args = parser.parse_args()
    root = Path(tempfile.mkdtemp(prefix="rh24-", dir=args.scratch.resolve(strict=True))).resolve()
    home, project, tmp = root / "home", root / "project", root / "tmp"
    config = home / ".claude"
    binary = home / ".local" / "bin" / ("claude.exe" if os.name == "nt" else "claude")
    sid = str(uuid.uuid4())
    marker = "RH24-private-" + str(uuid.uuid4())
    tools, turns = set(), []
    for folder in [config, project, tmp, binary.parent, home / "local", home / "roaming"]:
        folder.mkdir(mode=0o700, parents=True)
    shutil.copyfile(args.claude.resolve(strict=True), binary)
    binary.chmod(0o700)
    profile = {"hasCompletedOnboarding": True, "theme": "dark", "numStartups": 1,
               "projects": {project.as_posix(): {"hasTrustDialogAccepted": True,
                                                  "hasCompletedProjectOnboarding": True}}}
    (home / ".claude.json").write_text(json.dumps(profile), encoding="utf-8")
    settings = {"alwaysThinkingEnabled": False}
    if args.dispatch:
        settings["permissions"] = {"allow": ["Agent"]}
    if args.approval:
        settings["permissions"] = {"ask": ["Write"]}
    (config / "settings.json").write_text(json.dumps(settings), encoding="utf-8")
    (root / ".rh24-claude").write_text(sid, encoding="ascii")
    keep = {"PATH", "SYSTEMROOT", "USER", "USERNAME", "SHELL", "COMSPEC", "WINDIR",
            "PATHEXT", "PROGRAMFILES", "PROGRAMFILES(X86)", "TERM"}
    env = {k: v for k, v in os.environ.items() if k.upper() in keep}
    env.update(HOME=str(home), USERPROFILE=str(home), LOCALAPPDATA=str(home / "local"),
               APPDATA=str(home / "roaming"), XDG_CONFIG_HOME=str(home / ".config"),
               XDG_DATA_HOME=str(home / ".local/share"), XDG_STATE_HOME=str(home / ".local/state"),
               XDG_CACHE_HOME=str(home / ".cache"), TMP=str(tmp), TMPDIR=str(tmp), TEMP=str(tmp),
               TERM="xterm-256color", LANG="en_US.UTF-8", ENABLE_TOOL_SEARCH="false",
               RH37_CLAUDE_WAKE=str(int(args.idle_wake)),
               CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1", CLAUDE_CODE_DISABLE_TERMINAL_TITLE="1",
               DISABLE_AUTOUPDATER="1", DISABLE_ERROR_REPORTING="1", DISABLE_TELEMETRY="1",
               DISABLE_INSTALLATION_CHECKS="1", DISABLE_BUG_COMMAND="1",
               DISABLE_NON_ESSENTIAL_MODEL_CALLS="1", CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY="1",
               CLAUDE_CODE_DISABLE_AUTO_MEMORY="1", CLAUDE_CODE_DISABLE_CLAUDE_MDS="1",
               NO_PROXY="localhost,127.0.0.1", HTTP_PROXY="http://127.0.0.1:1",
               HTTPS_PROXY="http://127.0.0.1:1", ANTHROPIC_AUTH_TOKEN="local-only",
               ANTHROPIC_MODEL="claude-sonnet-4-6", RH24_CLAUDE_DISPATCH=str(int(args.dispatch)),
               RH24_CLAUDE_APPROVAL=str(int(args.approval)), RH24_CLAUDE_PRIVATE=marker,
               CHAMBER_CLAUDE_PYTHON=str(args.python.absolute())  # Preserve venv symlink identity.
               )
    run()
