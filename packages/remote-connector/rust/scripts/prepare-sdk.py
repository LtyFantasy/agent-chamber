"""Prepare a fresh per-architecture SDK tree before packaging a native release.

Run with a build Python with pip. On Windows use CPython 3.14 x64 and its
matching embeddable zip. On Unix uv installs an isolated relocatable runtime.
Only the final path on stdout should be used for RH_CONNECTOR_SDK_DIR.
"""
import argparse
import hashlib
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import urllib.request
import zipfile

PYTHON = "3.14.3"
WINDOWS_ZIP = "ad4961a479dedbeb7c7d113253f8db1b1935586b73c27488712beec4f2c894e6"
SDK = "claude-agent-sdk==0.2.204"


def run(*args):
    # Signing material and user environment overrides have no role in this step.
    env = {k: v for k, v in os.environ.items()
           if not k.startswith(("CHAMBER_", "RH_CONNECTOR_", "PYTHON"))}
    subprocess.run(args, check=True, env=env, stdout=sys.stderr)


def windows(root, archive):
    if sys.version_info[:2] != (3, 14):
        raise SystemExit("Use a Windows CPython 3.14 build interpreter")
    if archive is None:
        archive = root / "embed.zip"
        url = f"https://www.python.org/ftp/python/{PYTHON}/python-{PYTHON}-embed-amd64.zip"
        with urllib.request.urlopen(url, timeout=120) as response, archive.open("xb") as out:
            shutil.copyfileobj(response, out)
    if hashlib.sha256(archive.read_bytes()).hexdigest() != WINDOWS_ZIP:
        raise SystemExit("Unexpected embedded Python build")
    dest = root / "portable"
    with zipfile.ZipFile(archive) as package:
        package.extractall(dest)
    (dest / "python314._pth").write_text(
        "python314.zip\n.\ndeps\ndeps/win32\ndeps/win32/lib\ndeps/pywin32_system32\n",
        encoding="ascii")
    return dest, sys.executable, dest / "deps"


def unix(root):
    run("uv", "python", "install", PYTHON, "--install-dir", root, "--no-bin", "--no-config")
    python, = root.glob(f"cpython-{PYTHON}-*/bin/python3.14")
    dest = python.parent.parent
    return dest, python, dest / "lib/python3.14/site-packages"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="new directory outside the source tree")
    parser.add_argument("--embed-zip", type=Path, help="offline Windows runtime archive")
    args = parser.parse_args()
    root = args.output.resolve()
    if any((p / ".git").exists() for p in root.parents):
        parser.error("prepare release inputs outside Git")
    if (sys.platform, platform.machine().lower()) not in {
            ("win32", "amd64"), ("linux", "x86_64"), ("darwin", "arm64")}:
        parser.error("build on a supported native target")
    root.mkdir(mode=0o700)
    dest, python, deps = windows(root, args.embed_zip) if os.name == "nt" else unix(root)
    run(sys.executable, "-m", "pip", "--disable-pip-version-check", "--python", python,
        "install", "--target", deps, "--no-compile", "--no-binary=claude-agent-sdk",
        "--constraint", Path(__file__).with_name("sdk-constraints.txt"), SDK)
    # Same isolated import and no-CLI check used by the release packer.
    run("node", "-e", "require(process.argv[1]).pack(process.argv[2])",
        Path(__file__).resolve().with_name("sdk-pack.cjs"), dest)
    print(dest)


if __name__ == "__main__":
    main()
