"""One-shot official Claude Agent SDK client. No transcript writes outside the SDK."""
import json
import os
from pathlib import Path
import re
import sys
from uuid import UUID

from claude_agent_sdk import get_session_info, rename_session


def require(value):
    if not value:
        raise ValueError("Claude session metadata changed")


def check(expected, size=None):
    """Rule out the SDK's related-worktree fallback and an exchanged file."""
    require(file.resolve(strict=True) == file and cwd.resolve(strict=True) == cwd)
    st = file.stat()
    require(st.st_nlink == 1 and st.st_size > 0)
    require(st.st_ino & ((1 << 64) - 1) == request["ino"])
    if os.name != "nt":
        require(st.st_dev == request["dev"])
    if size is not None:
        require(st.st_size == size)
    info = get_session_info(sid, directory=str(cwd))
    require(info and info.session_id == sid and info.file_size == st.st_size)
    require(info.cwd and Path(info.cwd) == cwd and info.custom_title == expected)
    after = file.stat()
    require(os.path.samestat(after, st) and st.st_size == after.st_size)
    return st


request = json.loads(sys.stdin.readline())
sid = str(UUID(request["sid"]))
cwd = Path(request["cwd"])
config = Path(os.environ["CLAUDE_CONFIG_DIR"])
slug = re.sub("[^a-zA-Z0-9]", "-", str(cwd))
file = config / "projects" / slug / (sid + ".jsonl")
require(len(slug) <= 200 and file == Path(request["path"]))
require(config.is_absolute() and cwd.is_absolute() and not os.environ["PATH"])
expected = request["custom"]
size = request["size"]
before = check(expected, size)
print("ready", flush=True)

# The Rust worker checks lease, runtime, workspace and title *after* Python
# startup. EOF, timeout or connection loss before this line cannot mutate.
command = sys.stdin.readline()
if command:
    title = json.loads(command)["title"]
    require(isinstance(title, str) and title.strip() == title and title)
    require(len(title.encode("utf-16-le")) <= 400)
    require(os.path.samestat(before, check(expected, size)))
    rename_session(sid, title, directory=str(cwd))
    require(os.path.samestat(before, check(title)))
    print("confirmed", flush=True)
