"""Exercise bare Luna through a POSIX terminal, with no user profile or network."""

import fcntl
import os
import pty
import select
import struct
import subprocess
import sys
import termios
import time
from pathlib import Path
from tempfile import TemporaryDirectory


def setup_screen(binary: Path, home: Path, mode: str, width: int) -> None:
    """Require a usable wizard before closing it without accepting any settings."""
    home.mkdir()
    env = {
        "HOME": str(home),
        "XDG_CONFIG_HOME": str(home / "config"),
        "XDG_STATE_HOME": str(home / "state"),
        "NODE_ENV": "test",
        "TERM": "xterm-256color",
        "COLORFGBG": "15;0",
        "LANG": "C.UTF-8",
        "LUNA_PLUGIN_MODE": mode,
        "PATH": "/usr/bin:/bin:/usr/sbin",
    }
    if mode == "local":
        env["LUNA_OFFLINE"] = "1"

    master, slave = pty.openpty()
    try:
        size = struct.pack("HHHH", 24, width, 0, 0)
        fcntl.ioctl(slave, termios.TIOCSWINSZ, size)
        with subprocess.Popen(
            [str(binary)], cwd=home, env=env, stdin=slave, stdout=slave, stderr=slave
        ) as proc:
            os.close(slave)
            slave = -1
            data = bytearray()
            chose_model = False
            cancelled = False
            deadline = time.monotonic() + 12
            try:
                while proc.poll() is None and time.monotonic() < deadline:
                    if not select.select([master], [], [], 0.1)[0]:
                        continue
                    try:
                        chunk = os.read(master, 16384)
                    except OSError:
                        break
                    if not chunk:
                        break
                    data.extend(chunk)
                    if len(data) > 1024 * 1024:
                        raise RuntimeError("Unexpected first-launch output")
                    # First launch offers the local planner before model setup.
                    if not chose_model and b"--planner" in data and b"Esc" in data:
                        chose_model = True
                        os.write(master, b"\r")
                    elif not cancelled and b"TUI" in data and b"Esc" in data:
                        cancelled = True
                        os.write(master, b"\x1b")
                if not cancelled or proc.wait(timeout=3) != 130:
                    raise RuntimeError(f"Wizard failed on first launch ({mode})")
            finally:
                if proc.poll() is None:
                    proc.kill()
    finally:
        os.close(master)
        if slave != -1:
            os.close(slave)
    if (b"Telegram" in data) != (mode == "online"):
        raise RuntimeError(f"Unexpected Telegram visibility ({mode})")
    if any(home.rglob("server.json")):
        raise RuntimeError("Cancelling the wizard started a server")


if __name__ == "__main__":
    with TemporaryDirectory() as tmp:
        for policy, columns in (("local", 60), ("online", 80)):
            setup_screen(
                Path(sys.argv[1]).resolve(), Path(tmp) / policy, policy, columns
            )
            print(f"smoke-setup: ok ({policy}, {columns}x24)")
