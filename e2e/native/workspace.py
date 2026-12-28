"""Test a private installed service without relying on its JS workspace for diagnostics."""
import json
import os
from pathlib import Path
import selectors
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time


def owner(path, **op):
    message = b"HLCTRL\x01\x00" + (json.dumps(op).encode() if op else b"\x00\x00")
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(3)
        client.connect(path)
        client.sendall(struct.pack(">I", len(message)) + message)
        with client.makefile("rb") as response:
            header = response.read(4)
            assert len(header) == 4, "management closed before reply"
            return json.loads(response.read(struct.unpack(">I", header)[0]))


def run(exe, home, explicit):
    env = dict(HOME=str(home), PATH="/usr/bin:/bin", LANG="C", SHELL="/bin/sh")
    cmd = [exe, "serve", "--offline", "--instance", "dev", "--machine", "none", "--parent-stdio"]
    with tempfile.TemporaryFile(dir=home) as log, subprocess.Popen(
        cmd, cwd=home, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=log
    ) as core:
        try:
            with selectors.DefaultSelector() as sel:
                sel.register(core.stdout, selectors.EVENT_READ)
                assert sel.select(20)
                ready = json.loads(core.stdout.readline())
            path = ready["socket"]
            inode = os.stat(path).st_ino
            retired = set()

            def await_state(state):
                end = time.monotonic() + 20
                while time.monotonic() < end:
                    assert core.poll() is None
                    assert os.stat(path).st_ino == inode
                    status = owner(path)
                    assert status["pid"] == core.pid
                    if status["state"] == state and status["workspace"] not in retired:
                        return status["workspace"]
                    time.sleep(.1)
                raise TimeoutError(state)

            for attempt in range(4):
                workspace = await_state("ready")
                devices = owner(path, op="devices", action="list")
                assert devices["ok"] and devices["hubId"] == ready["hubId"]
                assert workspace > 1 and workspace != core.pid
                retired.add(workspace)
                os.kill(workspace, signal.SIGKILL)
            assert await_state("paused") is None
            second = subprocess.run(cmd, cwd=home, env=env, capture_output=True, timeout=20)
            assert second.returncode and b"another hub" in second.stderr
            if explicit:
                os.kill(core.pid, signal.SIGUSR1)
                assert await_state("ready") > 1
                assert owner(path, op="devices", action="list")["hubId"] == ready["hubId"]
            core.stdin.close()
            assert core.wait(timeout=10) == 0
            assert not core.stdout.read()
            assert not Path(path).exists()
            print(json.dumps(dict(automatic=3, paused=True, explicit=explicit, listener_preserved=True)))
        except BaseException:
            if core.poll() is None:
                core.terminate()
                try:
                    core.wait(5)
                except subprocess.TimeoutExpired:
                    core.kill()
            log.seek(0)
            print(log.read()[-2048:].decode(errors="replace"), file=sys.stderr)
            raise


if __name__ == "__main__":
    for explicit in (True, False):
        with tempfile.TemporaryDirectory(prefix="hie-ws-", dir="/tmp") as tmp:
            run(Path(sys.argv[1]).resolve(strict=True), Path(tmp), explicit)
