"""Single fixed-grant authorization for disposable loopback product fixtures."""
import datetime as dt
import os
import re
import secrets
import subprocess
import sys
import threading
import uuid


class Authorization:
    def __init__(self, harness, name="fixture", *, node=False):
        self.harness, self.name, self.node = harness, name, node
        self.endpoint = str(uuid.uuid4())
        self.lock = threading.Lock()
        self.identity = self.device = self.approval = self.token = None
        self.claims = 0

    def respond(self, path, headers, body):
        with self.lock:
            return {"data": self._step(path, headers, body)}

    def _step(self, path, headers, body):
        prefix = "/api/v1/remote/authorizations/"
        identity = headers.get("x-chamber-identity", "")
        if path == prefix + "start" and self.device is None:
            grants = body.get("workspaces", [])
            if (set(body) != {"name", "workspaces"} or body["name"] != self.name
                    or len(grants) != 1 or grants[0].get("harness") != self.harness
                    or "cwd" in grants[0]):
                raise RuntimeError("unexpected fixture authorization scope")
            # Node SEA predates installation keys. Native fixtures always send
            # the key and a claim proof. Signature verification belongs to PG E2E.
            if not self.node and not re.fullmatch(r"[\w-]{43}", identity, re.ASCII):
                raise RuntimeError("missing device identity")
            self.identity = identity
            self.device = secrets.token_urlsafe(32)
            expires = dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=45)
            return dict(linkId=str(uuid.uuid4()), userCode="ABC234", deviceCode=self.device,
                        expiresAt=expires.isoformat(timespec="milliseconds"), intervalSeconds=1)
        if (self.device is not None and path == prefix + "poll"
                and body == {"deviceCode": self.device} and not self.claims):
            # Simulate browser approval only on this private fixture listener.
            self.approval = self.approval or str(uuid.uuid4())
            return dict(status="approved", approvalId=self.approval,
                        account="fixture", confirmOnDevice=False)
        if (path == prefix + "claim" and self.approval is not None and not self.claims
                and body == dict(deviceCode=self.device, approvalId=self.approval,
                                 token=body.get("token"))
                and re.fullmatch(r"rh1_[\w-]{43}", body["token"], re.ASCII)
                and self.identity == identity and (self.node or re.fullmatch(
                    r"[\w-]{86}", headers.get("x-chamber-proof", ""), re.ASCII))):
            self.token = body["token"]
            self.claims += 1
            return {"endpointId": self.endpoint}
        raise RuntimeError("unexpected fixture authorization request")


def enroll(argv, *, cwd, env, timeout=30):
    """Give only stderr a private terminal. Never log authorization output."""
    if ("--no-browser" not in argv or argv[1] not in ("pair", "install")
            or not re.fullmatch(r"http://127\.0\.0\.1:\d+", argv[argv.index("--server") + 1])):
        raise RuntimeError("enrollment outside the loopback fixture")
    opts = dict(cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE)
    if os.name == "nt":
        # The caller may itself be headless. Open CONOUT$ inside a dedicated
        # hidden console, leaving the JSON result on the original stdout pipe.
        info = subprocess.STARTUPINFO()
        info.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        info.wShowWindow = subprocess.SW_HIDE
        launcher = ("import subprocess,sys\n"
                    "with open('CONOUT$', 'wb', buffering=0) as console:\n"
                    "    sys.exit(subprocess.run(sys.argv[2:], stderr=console, "
                    "timeout=int(sys.argv[1])).returncode)")
        return subprocess.run([sys.executable, "-I", "-B", "-c", launcher,
                               str(timeout), *argv], **opts, stderr=subprocess.DEVNULL,
                              startupinfo=info, creationflags=subprocess.CREATE_NEW_CONSOLE,
                              timeout=timeout + 5)

    master, slave = os.openpty()

    def drain():
        try:
            while os.read(master, 4096):
                pass
        except OSError:
            pass  # Linux reports EIO when the last slave closes.

    reader = threading.Thread(target=drain, daemon=True)
    reader.start()
    try:
        return subprocess.run(argv, **opts, stderr=slave, timeout=timeout)
    finally:
        os.close(slave)
        reader.join(timeout=2)
        os.close(master)
