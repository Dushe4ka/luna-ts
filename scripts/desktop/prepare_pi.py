"""Assemble the public Windows bundle without access to the original installer."""

import hashlib
import io
import json
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.error import URLError
from urllib.request import urlopen
from zipfile import ZipFile

HERE = Path(__file__).resolve().parent
RESOURCES_SHA256 = "7cdf2fbef577bb0848c2e1e16f31a92c0db97ee40c37961323e47181da077fb5"


def put(root: Path, name: str, data: bytes) -> None:
    """Write only ordinary files to a fresh directory."""
    parts = name.replace("\\", "/").split("/")
    if any(p in ("", ".", "..") or ":" in p or p.endswith((" ", ".")) for p in parts):
        raise ValueError(name)
    target = root.joinpath(*parts)
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists():
        if target.read_bytes() != data:
            raise ValueError(f"Collision: {name}")
        return
    with target.open("xb") as stream:
        stream.write(data)


def unpack(root: Path, data: bytes, runtime: bool) -> None:
    """Lay out the NuGet tools and purelib/platlib wheels for Python -m."""
    with ZipFile(io.BytesIO(data)) as contents:
        for file in contents.infolist():
            name = file.filename
            if file.is_dir():
                continue
            if runtime:
                if not name.startswith("tools/"):
                    continue
                name = name[6:]
            else:
                if ".data/" in name:
                    category, name = name.split(".data/", 1)[1].split("/", 1)
                    if category == "scripts":
                        put(root, "Scripts/" + name, contents.read(file))
                        continue
                    if category not in ("purelib", "platlib"):
                        raise ValueError(name)
                name = "Lib/site-packages/" + name
            put(root, name, contents.read(file))


def fetch(entry: tuple[str, list[str]]) -> tuple[str, bytes]:
    """Fetch one pinned public distribution, retrying transient errors only."""
    name, (url, digest) = entry
    if not url.startswith(("https://files.pythonhosted.org/", "https://api.nuget.org/")):
        raise ValueError(name)
    for attempt in range(3):
        try:
            with urlopen(url, timeout=90) as response:
                data = response.read()
            if hashlib.sha256(data).hexdigest() != digest:
                raise ValueError(f"Checksum mismatch: {name}")
            return name, data
        except (URLError, OSError):
            if attempt == 2:
                raise
            time.sleep(2 ** attempt)
    raise RuntimeError(name)


def build(root: Path) -> None:
    """Expand public files without importing packages or running installer scripts."""
    payload = (HERE / "public-resources.zip").read_bytes()
    if hashlib.sha256(payload).hexdigest() != RESOURCES_SHA256:
        raise ValueError("Unexpected public resources")
    inventory = {}
    with ZipFile(io.BytesIO(payload)) as archive:
        for file in archive.infolist():
            name = file.filename
            data = archive.read(file)
            if name == "ida_pro_mcp-2.0.0-py3-none-any.whl":
                unpack(root / "python", data, False)
                name = "wheels/" + name
            elif name.startswith("skills/") or name in (
                "requirements.lock", "requirements-local.lock"
            ):
                put(root, name, data)
            else:
                raise ValueError(name)
            inventory[name] = hashlib.sha256(data).hexdigest()

    deps = json.loads((HERE / "public-lock.json").read_text(encoding="utf-8"))
    with ThreadPoolExecutor(max_workers=5) as pool:
        for name, data in pool.map(fetch, deps.items()):
            runtime = name == "python.nupkg"
            unpack(root / "python", data, runtime)
            inventory[name if runtime else "wheels/" + name] = deps[name][1]
    put(root, "inventory.json", json.dumps(inventory, sort_keys=True, indent=2).encode())
    put(root, "edition.txt", b"public")
    required = (
        "python/python.exe",
        "python/Lib/site-packages/ida_pro_mcp/idalib_supervisor.py",
        "python/Lib/site-packages/wireshark_mcp/__main__.py",
    )
    if len(list((root / "skills").glob("*/*/SKILL.md"))) != 12 or not all(
        (root / name).is_file() for name in required
    ):
        raise ValueError("Incomplete public bundle")


def prepare(dest: Path) -> None:
    """Publish only a complete verified tree, always into a fresh destination."""
    if dest.exists() or dest.is_symlink():
        raise FileExistsError(dest)
    with TemporaryDirectory(dir=dest.parent) as temp:
        root = Path(temp) / "pi"
        build(root)
        root.rename(dest)


if __name__ == "__main__":
    prepare(Path(sys.argv[1]))
