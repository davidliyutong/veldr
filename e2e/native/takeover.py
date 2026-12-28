"""Verify the native handoff using two builds, real holders and no machine host."""
import json
from pathlib import Path
import os
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time
from dial import close, frame, HEADER
from lifecycle import hc, machine_hosts
from recovery import Client, wait_for_host


def wait_drain(client):
    deadline = time.monotonic() + 20
    body = bytearray()
    while b"\n" not in body:
        _, _, stream, _, data = frame(client.proc, deadline)
        if stream and stream % 2 == 0:
            body.extend(data)
    assert json.loads(body) == {"op": "node.drain"}
    ack = b'{"ok":true}\n'
    client.proc.stdin.write(HEADER.pack(0, 0, 2 | 4, stream, len(ack)) + ack)
    client.proc.stdin.flush()


def draining_transfer(earlier, later, home):
    env = dict(HOME=str(home), PATH="/usr/bin:/bin", SHELL="/bin/sh", LANG="C")
    old = Client(earlier, home, env, "before")
    new = None
    try:
        info = old.call(dict(op="hello"))["info"]
        directory = Path(info["run_dir"])
        assert old.call(dict(op="plugin", plugin="git", action="repos", params=dict(dir=str(home))))["ok"]
        host = wait_for_host(directory, info["pid"])
        target = home / "target"
        request = dict(op="fs.write", upload_id="transfer-across-upgrade", path=str(target))
        old.send(1, json.dumps(request).encode() + b"\n" + struct.pack("!I", 3) + b"old")
        assert old.receive()["ok"]
        new = Client(later, home, env, "after")
        wait_drain(old)
        assert new.call(request)["code"] == "busy"
        assert wait_for_host(directory, info["pid"]) == host
        os.kill(host, signal.SIGKILL)
        end = time.monotonic() + 10
        while subprocess.run(["ps", "-p", str(host)], capture_output=True).returncode == 0:
            if time.monotonic() >= end:
                raise TimeoutError("retired host was not reaped")
            time.sleep(0.05)
        old.send(0, struct.pack("!I", 3) + b"new" + bytes(4))
        assert old.receive()["ok"]
        old.finish()
        assert target.read_bytes() == b"oldnew"
        assert new.call(dict(request, action="query"))["upload"]["commit"]["state"] == "committed"
        assert not old.call(dict(op="plugin", plugin="git", action="repos", params=dict(dir=str(home))))["ok"]
        assert not [pid for pid in machine_hosts(directory) if pid != host]
        print(json.dumps(dict(drained=True, singleWriter=True)))
    finally:
        for client in [old, new]:
            if client:
                close(client.proc)
        subprocess.run([later, "node", "stop", "--instance", "dev"], env=env, cwd=home, check=True, timeout=30)


def run(earlier, later, home):
    env = dict(HOME=str(home), PATH="/usr/bin:/bin", SHELL="/bin/sh", LANG="C")
    clients = []
    same = directory = None

    def connect(exe):
        client = Client(exe, home, env, f"client-{len(clients)}")
        clients.append(client)
        return client, client.call(dict(op="hello"))["info"]

    try:
        first, info = connect(earlier)
        directory = Path(info["run_dir"])
        path = directory / "hc.sock"
        # A foreign path must not be overwritten, even after taking the node lock.
        path.write_text("occupied")
        refusal = first.call(dict(op="hc", action="start", core="internal"))
        assert not refusal["ok"] and path.read_text() == "occupied"
        path.unlink()
        reply = first.call(dict(op="hc", action="ensure", core="internal"))
        assert reply["ok"], reply
        address = hc(directory, "terminal.run", {"argv": ["/bin/sh", "-c", "read line"], "cwd": str(home)})["address"]

        def program():
            return hc(directory, "terminal.get", {"terminal": address})["pid"]

        pid = program()
        assert pid > 1
        original = path.stat().st_ino
        chat = first.open_chat(True)
        assert first.finish_chat("host_status")["hostStatus"]["version"] == info["version"]
        slug = subprocess.check_output([earlier, "version"], cwd=home, env=env).decode().split()[0]
        command = Path(info["cli_dir"]) / slug
        # Stale metadata is not permission to terminate a different process.
        meta = directory / "termcore.meta"
        trusted = meta.read_bytes()
        try:
            meta.write_text(json.dumps(dict(json.loads(trusted), core_id="other")))
            refused = subprocess.run([later, "node", "--takeover", "--instance", "dev"],
                                     cwd=home, env=env, timeout=20, capture_output=True)
            assert refused.returncode != 0
            assert not first.call(dict(op="hc", action="restart"))["ok"]
            assert path.stat().st_ino == original and program() == pid
        finally:
            meta.write_bytes(trusted)
        with socket.socket(socket.AF_UNIX) as viewer:
            viewer.settimeout(10)
            viewer.connect(str(path))
            same = subprocess.Popen([earlier, "node", "--takeover", "--instance", "dev"],
                                    cwd=home, env=env, stdin=subprocess.DEVNULL)
            wait_drain(first)
            second, current = connect(earlier)
            assert current["pid"] == same.pid != info["pid"], current
            assert path.stat().st_ino == original and program() == pid
            viewer.sendall(b'{"jsonrpc":"2.0","id":0,"method":"hello","params":{"generation":1,"framed":true}}\n')
            with viewer.makefile("rb") as reader:
                assert json.loads(reader.readline())["result"]["version"] == reply["hc"]["version"]
        assert not machine_hosts(directory)
        assert second.open_chat(False) == chat
        second.finish_chat("host_status")
        mcp = command.with_name(slug + "-mcp")
        mcp.write_text("#!/bin/sh\nexit 99\n")
        mcp.chmod(0o700)
        stale = command.with_name(".tmp-0123456789abcdef")
        stale.symlink_to(command)
        os.utime(stale, (0, 0), follow_symlinks=False)
        recent = command.with_name(".tmp-0000000000000000")
        recent.write_bytes(b"other publisher")
        third, upgraded = connect(later)
        wait_drain(second)
        assert upgraded["pid"] != current["pid"] and upgraded["version"] != current["version"]
        assert program() == pid
        assert not machine_hosts(directory)
        for retired in (first, second):
            reply = retired.call(dict(op="hc", action="restart"))
            assert not reply["ok"] and program() == pid
        reply = third.call(dict(op="hc", action="status"))
        assert reply["hc"]["version"] == "internal-" + upgraded["version"], reply
        assert subprocess.check_output([command, "version"], cwd=home, env=env).decode().strip() == f"{slug} {upgraded['version']}"
        assert not stale.is_symlink() and recent.read_bytes() == b"other publisher"
        platform = f"{os.uname().sysname}-{os.uname().machine}"
        assert command.with_name(f"{slug}-mcp-{platform}").samefile(later)
        call = subprocess.run([mcp, "--invalid-flag"], env=env, cwd=home, capture_output=True, timeout=15)
        assert call.returncode == 2 and b" mcp " in call.stderr
        # Observing an old chat service must not authorize a replacement.
        assert third.open_chat(False) == chat
        assert third.finish_chat("host_status")["hostStatus"]["version"] == info["version"]
        changed = third.open_chat(True)
        assert changed != chat
        assert third.finish_chat("host_status")["hostStatus"]["version"] == upgraded["version"]
        assert program() == pid
        assert third.call(dict(op="hc", action="stop"))["ok"]
        assert third.open_chat(False) == changed
        third.finish_chat("shutdown")
        assert not machine_hosts(directory)
        print(json.dumps(dict(reused=True, upgraded=True, programPreserved=True, chatIndependent=True)))
    finally:
        for client in clients:
            close(client.proc)
        if directory and (directory / "chat.sock").exists():
            cleanup = Client(later, home, env, "cleanup")
            try:
                cleanup.open_chat(False)
                cleanup.finish_chat("shutdown")
            finally:
                close(cleanup.proc)
        subprocess.run([later, "node", "stop", "--terminal-core", "--instance", "dev"],
                       cwd=home, env=env, check=True, timeout=30)
        if same:
            same.wait(timeout=20)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="hie-takeover-", dir="/tmp") as tmp:
        run(Path(sys.argv[1]).resolve(strict=True), Path(sys.argv[2]).resolve(strict=True), Path(tmp))
    with tempfile.TemporaryDirectory(prefix="hie-drain-", dir="/tmp") as tmp:
        draining_transfer(Path(sys.argv[1]).resolve(strict=True), Path(sys.argv[2]).resolve(strict=True), Path(tmp))
