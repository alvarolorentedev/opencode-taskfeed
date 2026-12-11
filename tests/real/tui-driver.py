#!/usr/bin/env python3
"""Drive the real OpenCode TUI in a pty and record the rendered transcript.

Used by the interactive Taskfeed regression test. It only sends keystrokes and
records what the terminal actually renders; it never calls Taskfeed RPC.
"""
import argparse
import fcntl
import os
import pty
import re
import select
import struct
import subprocess
import termios
import time

parser = argparse.ArgumentParser()
parser.add_argument("--root", required=True)
parser.add_argument("--project", required=True)
parser.add_argument("--out", required=True)
parser.add_argument("--mode", choices=["escape", "delete", "dashboard", "kanban", "aggregate", "activate"], required=True)
parser.add_argument("--columns", type=int, default=160)
parser.add_argument("--lines", type=int, default=50)
parser.add_argument("--binary", required=True)
parser.add_argument("--server")
parser.add_argument("--password", default=os.environ.get("TASKFEED_TUI_TEST_PASSWORD"))
args = parser.parse_args()

root = args.root
env = {
    **os.environ,
    "TERM": "xterm-256color",
    "NODE_ENV": "production",
    "XDG_CONFIG_HOME": os.path.join(root, "xdg", "config"),
    "XDG_DATA_HOME": os.path.join(root, "xdg", "data"),
    "XDG_STATE_HOME": os.path.join(root, "xdg", "state"),
    "XDG_CACHE_HOME": os.path.join(root, "xdg", "cache"),
    "XDG_RUNTIME_DIR": os.path.join(root, "runtime"),
    "COLUMNS": str(args.columns),
    "LINES": str(args.lines),
    "PATH": os.path.join(root, "bin") + ":" + os.environ.get("PATH", ""),
    "FAKE_GH_ROOT": os.path.join(root, "fake"),
    "FAKE_PROJECT": args.project,
    "MOCK_API_KEY": "test",
}
if args.password:
    env["OPENCODE_SERVER_PASSWORD"] = args.password
    env["OPENCODE_SERVER_USERNAME"] = "opencode"
for key in ("VITEST", "VITE_", "NODE_OPTIONS"):
    for name in list(env):
        if name.startswith(key):
            env.pop(name, None)

master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", args.lines, args.columns, 0, 0))
command = [args.binary]
if args.server:
    command.extend(["--server", args.server, args.project])
else:
    command.append("--standalone")

child = subprocess.Popen(
    command,
    cwd=args.project,
    env=env,
    stdin=slave,
    stdout=slave,
    stderr=slave,
    preexec_fn=os.setsid,
)
os.close(slave)
buffer = b""
initial_board = ""


def pump(seconds):
    global buffer
    end = time.time() + seconds
    while time.time() < end:
        ready, _, _ = select.select([master], [], [], 0.2)
        if ready:
            try:
                chunk = os.read(master, 65536)
            except OSError:
                return False
            if not chunk:
                return False
            buffer += chunk
        if child.poll() is not None:
            return False
    return True


def send(data):
    os.write(master, data)


def rendered():
    text = re.sub(rb"\x1b\][^\x07]*\x07", b"", buffer)
    text = re.sub(rb"\x1b\[[0-9;?]*[A-Za-z]", b"", text)
    return text.decode("utf-8", "replace")


def wait_for(needle, seconds):
    end = time.time() + seconds
    while time.time() < end:
        pump(0.4)
        if needle in rendered():
            return True
    return False


try:
    if not wait_for("Ask anything", 40):
        raise SystemExit("TUI prompt did not render")
    if args.mode == "dashboard":
        send(b"/taskfeed dashboard\r")
        # ANSI cursor positioning means the captured plain transcript can
        # concatenate adjacent words, so assert stable text fragments.
        if not wait_for("Allprojects", 30):
            send(b"\r")
            if not wait_for("Allprojects", 30):
                raise SystemExit("Taskfeed dashboard did not open")
        if not wait_for("owner/repo", 30):
            raise SystemExit("registered project did not appear in Taskfeed dashboard")
        if not wait_for("Filter:", 10):
            raise SystemExit("Taskfeed dashboard did not render the aggregate project filter")
        if not wait_for("Queued", 10):
            raise SystemExit("Taskfeed dashboard did not render aggregate lanes")
        time.sleep(0.5)
        send(b"\r")
        if not wait_for("Automation:", 30):
            raise SystemExit("dashboard project did not open its Taskfeed page")
        time.sleep(1.0)
        raise SystemExit(0)
    if args.mode == "aggregate":
        send(b"/taskfeed dashboard\r")
        if not wait_for("Allprojects", 30):
            send(b"\r")
            if not wait_for("Allprojects", 30):
                raise SystemExit("Taskfeed aggregate dashboard did not open")
        if not wait_for("Filter:", 30):
            raise SystemExit("Taskfeed aggregate dashboard did not render the project filter")
        for name in ("alpha", "beta", "gamma"):
            if not wait_for(name, 30):
                raise SystemExit(f"Taskfeed aggregate dashboard did not render project {name}")
        if not wait_for("Taskfeed fixture", 30) or not wait_for("owner/beta#1", 30):
            raise SystemExit("Taskfeed aggregate dashboard did not render the overlapping issue card")
        for lane in ("Queued", "Running", "Review", "Needs attention"):
            if not wait_for(lane, 10):
                raise SystemExit(f"Taskfeed aggregate dashboard did not render the {lane} lane")
        buffer = b""
        send(b"f")
        if not pump(0.5):
            raise SystemExit("Taskfeed aggregate dashboard exited after project filter")
        send(b"\x1b[C")
        if not pump(0.5):
            raise SystemExit("Taskfeed aggregate dashboard exited after lane navigation")
        raise SystemExit(0)
    if args.mode == "kanban":
        send(b"/taskfeed dashboard\r")
        if not wait_for("Allprojects", 30):
            send(b"\r")
            if not wait_for("Allprojects", 30):
                raise SystemExit("Taskfeed dashboard did not open")
        if not wait_for("owner/repo", 30):
            raise SystemExit("registered project did not appear in the Taskfeed dashboard")
        send(b"\r")
        if not wait_for("Automation:", 30):
            raise SystemExit("Taskfeed project board did not open")
        for lane in ("Queued", "Running", "Review", "Needs attention", "Done"):
            if not wait_for(lane, 10):
                raise SystemExit(f"Taskfeed board did not render the {lane} lane")
        if not wait_for("#1 Taskfeed fixture", 10):
            raise SystemExit("Taskfeed board did not render the queued card")
        initial_board = rendered()
        buffer = b""
        send(b"\x1b[C")
        if not pump(0.5):
            raise SystemExit("Taskfeed board exited after lane navigation")
        if "Running" not in rendered():
            raise SystemExit("Taskfeed lane navigation did not render the next lane")
        send(b"\r")
        send(b"\x1b")
        if not pump(0.5):
            raise SystemExit("Taskfeed board exited after navigation keys")
        raise SystemExit(0)
    if args.mode == "activate":
        # Connecting the native TUI installs the registered server.connected
        # listener. Keep it open for the startup restoration work; no slash
        # command or session prompt is sent.
        time.sleep(20)
        raise SystemExit(0)
    send(b"/taskfeed x\r")
    if not wait_for("TASKFEED", 20):
        send(b"\r")
        if not wait_for("TASKFEED", 30):
            raise SystemExit("Taskfeed page did not open")
    # Wait for the page's first snapshot so the job list is rendered.
    wait_for("#1", 30)
    time.sleep(1.0)
    if args.mode == "escape":
        send(b"z")
        wait_for("Delete Taskfeed job", 20)
        time.sleep(1.0)
        send(b"\x1b")
        time.sleep(2.0)
    else:
        send(b"z")
        if not wait_for("Delete Taskfeed job", 20):
            raise SystemExit("delete confirmation dialog did not open")
        time.sleep(0.8)
        send(b"\r")
        if not wait_for("Administrative override", 20):
            raise SystemExit("administrative override dialog did not open")
        time.sleep(0.8)
        send(b"\r")
        wait_for("Delete #1", 30)
        time.sleep(2.0)
finally:
    with open(args.out, "w", encoding="utf-8") as handle:
        handle.write(initial_board)
        handle.write(rendered())
    try:
        child.kill()
    except Exception:
        pass
