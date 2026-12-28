"""Packaged core fault tests. All children, paths and sockets belong to this disposable instance."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time
from dial import ping, close, HEADER, frame


class Client:
    def __init__(self, exe, home, env, name):
        self.number = 1
        self.proc = subprocess.Popen([exe, "node", "dial", "--instance", "dev", "--client", name],
                                     cwd=home, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        try:
            ping(self.proc, 1)
        except BaseException:
            close(self.proc)
            raise

    def send(self, flags, data):
        self.proc.stdin.write(HEADER.pack(0, 0 if data else 1, flags, self.number, len(data)) + data)
        self.proc.stdin.flush()

    def receive(self):
        body = bytearray()
        end = time.monotonic() + 15
        while b"\n" not in body:
            _, flags, stream, _, data = frame(self.proc, end)
            if stream != self.number:
                continue
            if flags & 8 or (flags & 4 and not data):
                raise ConnectionError("stream ended before receipt")
            body.extend(data)
        return json.loads(body)

    def expect_refresh(self):
        deadline = time.monotonic() + 15
        body = bytearray()
        while b"\n" not in body:
            _, _, stream, _, data = frame(self.proc, deadline)
            if stream and stream % 2 == 0:
                body.extend(data)
        assert json.loads(body) == {"op": "plugin.refresh"}
        ack = b'{"ok":true}\n'
        self.proc.stdin.write(HEADER.pack(0, 0, 2 | 4, stream, len(ack)) + ack)
        self.proc.stdin.flush()

    def call(self, header, body=b"", module=None):
        self.send(1, json.dumps(header).encode() + b"\n" + body)
        try:
            reply = self.receive()
            if module is not None and reply.get("plugin") == ["sample"]:
                self.send(0, struct.pack("!I", len(module)) + module + bytes(4))
                return self.receive()
            return reply
        finally:
            self.send(4, b"")
            self.number += 2

    def install(self, release, value):
        module = ('export const actions={read:()=> ' + json.dumps(value) + '};').encode()
        entry = dict(id="sample", version="1.0.0", engines=dict(host="^1"), actions=["read"],
                     integrity=hashlib.sha256(module).hexdigest(), size=len(module), digest=release)
        catalog = json.dumps(dict(owner=release, entries=[entry])).encode()
        receipt = self.call(dict(op="plugin.sync", params_length=len(catalog)), catalog, module)
        assert receipt == {"ok": True, "plugin": []}, receipt

    def read(self, release):
        return self.call(dict(op="plugin", plugin="sample", action="read", digest=release))


def wait_for_host(home, parent, previous=None):
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        for endpoint in home.glob(".*/run-*/m[0-9]*"):
            if not endpoint.is_socket() or not endpoint.name[1:].isdigit():
                continue
            pid = int(endpoint.name[1:])
            owner = subprocess.run(["ps", "-p", str(pid), "-o", "ppid="], capture_output=True, text=True)
            if pid != previous and owner.stdout.strip() == str(parent):
                return pid
        time.sleep(0.05)
    raise TimeoutError("no replacement machine host")


def digest(path):
    with path.open("rb") as src:
        return hashlib.file_digest(src, "sha256").hexdigest()


def reject_incompatible_host(runtime, exe, build, home):
    # Give the child a real private channel. A service cannot take over its
    # parent's duties even if the rest of the build identity is valid.
    version = subprocess.check_output([exe, "version"], cwd=home, env={"HOME": str(home)}, timeout=10).decode().split()[-1]
    context = dict(protocol=1, role="serve", parent=os.getpid(), build=build, version=version,
                   executable=str(runtime.with_name("core")), installation=str(exe), argv0=str(exe),
                   target=runtime.parent.parent.name, supervised=True)
    for change in (dict(protocol=0), dict(role="desktop"), dict(supervised=False)):
        parent, child = socket.socketpair()
        with parent, child:
            parent.sendall(json.dumps({**context, **change}).encode() + b"\n")
            parent.shutdown(socket.SHUT_WR)
            env = dict(HOME=str(home), PATH="/usr/bin:/bin", CORE_CONTROL_FD=str(child.fileno()))
            result = subprocess.run([runtime, "serve", "--instance", "dev", "--invalid-flag"], cwd=home,
                                    pass_fds=(child.fileno(),), env=env, capture_output=True, timeout=10)
            child.close()
            assert result.returncode != 0 and not result.stdout
            assert (b"invalid service owner" if "supervised" in change else b"host identity mismatch") in result.stderr
            assert parent.recv(1) == b"", "incompatible host declared ready"


def run(source, home):
    env = dict(HOME=str(home), PATH="/usr/bin:/bin", SHELL="/bin/sh", LANG="C")
    exe = home / "core"
    shutil.copyfile(source, exe)
    exe.chmod(0o700)
    script = home / "preload.js"
    script.write_text("require('node:fs').writeFileSync('injected','1')")
    (home / ".env").write_text("BUN_BE_BUN=1\n")
    (home / "bunfig.toml").write_text('preload=["./preload.js"]\n')
    env.update(BUN_OPTIONS=f"--preload={script}", NODE_OPTIONS=f"--require={script}", BUN_BE_BUN="1")

    def verify(_):
        result = subprocess.run([exe, "verify-host"], cwd=home, env=env, capture_output=True, timeout=20)
        assert result.returncode == 0 and result.stdout == b"host-ok\n", result.stderr[-200:]

    with ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(verify, range(2)))
    runtime, = home.glob(".*-runtime/*/*/*/runtime")
    expected = digest(runtime)
    assert runtime.stat().st_mode & 0o777 == 0o500
    assert digest(runtime.with_name("core")) == digest(source)
    reject_incompatible_host(runtime, exe, digest(source), home)
    assert not (home / "injected").exists()

    clients = []
    try:
        for name in ("one", "two"):
            clients.append(Client(exe, home, env, name))
        a, b = clients
        parent = a.call(dict(op="hello"))["info"]["pid"]
        assert b.call(dict(op="hello"))["info"]["pid"] == parent
        pid = wait_for_host(home, parent)
        x, y = "a" * 64, "b" * 64
        a.install(x, "one")
        b.install(y, "two")
        assert a.read(x)["plugin"] == "one" and b.read(y)["plugin"] == "two"
        assert not a.read(y)["ok"] and not b.read(x)["ok"]
        assert wait_for_host(home, parent) == pid

        # The previous host can die with an open native writer, without
        # knowing the total size or receiving an end marker.
        staged = home / "interrupted"
        header = dict(op="fs.write", upload_id="interrupted-1", path=str(staged))
        prefix = bytes(range(256)) * 256
        chunk = struct.pack("!I", len(prefix)) + prefix
        a.send(1, json.dumps(header).encode() + b"\n" + chunk)
        assert a.receive()["ok"]
        deadline = time.monotonic() + 10
        while b.call(dict(header, action="query")).get("upload", {}).get("offset") != len(prefix):
            if time.monotonic() > deadline:
                raise TimeoutError("stage did not advance")
            time.sleep(0.02)
        # Emulate an atomic upgrade followed by damage to the old payload.
        for path in (exe, runtime):
            temp = path.with_suffix(".replacement")
            temp.write_bytes(b"#!/bin/sh\ntouch \"$HOME/wrong-generation\"\nexit 1\n")
            temp.chmod(0o500)
            os.replace(temp, path)
        assert wait_for_host(home, parent) == pid
        os.kill(pid, signal.SIGKILL)
        new_pid = wait_for_host(home, parent, pid)
        assert digest(runtime) == expected
        assert not (home / "wrong-generation").exists()
        b.send(1, json.dumps(dict(header, offset=len(prefix), verify_prefix=True)).encode() + b"\n")
        resumed = b.receive()
        assert resumed.get("prefix_sha256") == hashlib.sha256(prefix).hexdigest(), resumed
        b.send(0, struct.pack("!I", 3) + b"new" + bytes(4))
        assert b.receive()["ok"]
        b.send(4, b"")
        b.number += 2
        # Even late data from the first stream cannot alter the published inode.
        a.send(0, struct.pack("!I", 3) + b"old" + bytes(4))
        a.send(4, b"")
        a.number += 2
        assert a.read(x)["plugin"] == "one" and b.read(y)["plugin"] == "two"
        assert b.call(dict(op="hello"))["info"]["pid"] == parent
        assert staged.read_bytes() == prefix + b"new"
        # Only the damaged binding asks for its bytes again.
        cached, = home.glob(f".*/**/node-plugins/{x}/sample/1.0.0/{x}/machine.mjs")
        cached.unlink()
        subprocess.run([source, "node", "restart-host", "--instance", "dev"], env=env, cwd=home, check=True, timeout=20)
        wait_for_host(home, parent, new_pid)
        a.expect_refresh()
        assert not a.read(x)["ok"]
        a.install(x, "one")
        assert a.read(x)["plugin"] == "one" and b.read(y)["plugin"] == "two"
        assert not (home / "wrong-generation").exists()
    finally:
        for client in clients:
            close(client.proc)
        subprocess.run([source, "node", "stop", "--instance", "dev"], env=env, cwd=home, check=True, timeout=20)
    runtime.unlink()
    runtime.symlink_to(exe)
    denied = subprocess.run([source, "verify-host"], cwd=home, env=env, capture_output=True, timeout=20)
    assert denied.returncode != 0 and b"unsafe cache" in denied.stderr and not (home / "wrong-generation").exists()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="hie-native-", dir="/tmp") as tmp:
        run(Path(sys.argv[1]).resolve(strict=True), Path(tmp))
