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
        self.pending = bytearray()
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
        body = self.pending
        end = time.monotonic() + 15
        while b"\n" not in body:
            _, flags, stream, _, data = frame(self.proc, end)
            if stream != self.number:
                continue
            if flags & 8 or (flags & 4 and not data):
                raise ConnectionError("stream ended before receipt")
            body.extend(data)
        line, _, self.pending = body.partition(b"\n")
        return json.loads(line)

    def finish(self, abort=False):
        self.send(8 if abort else 4, b"")
        self.pending.clear()
        self.number += 2

    def payload(self, count):
        end = time.monotonic() + 15
        while len(self.pending) < count:
            _, flags, stream, _, data = frame(self.proc, end)
            if stream != self.number:
                continue
            if flags & 8 or (flags & 4 and not data):
                raise ConnectionError("short body")
            self.pending.extend(data)
        body, self.pending = self.pending[:count], self.pending[count:]
        return body

    def open_chat(self, start):
        header = dict(op="plugin", plugin="chat", action="open", transfer="service", service_start=start)
        self.send(1, json.dumps(header).encode() + b"\n")
        reply = self.receive()
        assert reply["ok"], reply
        return self.receive()["host"]["pid"]

    def finish_chat(self, op):
        self.send(0, json.dumps(dict(op=op)).encode() + b"\n")
        result = self.receive()
        self.finish()
        assert result["ok"], result
        return result

    def call(self, header, body=b"", module=None):
        self.send(1, json.dumps(header).encode() + b"\n" + body)
        try:
            reply = self.receive()
            if module is not None and reply.get("plugin") == ["sample"]:
                self.send(0, struct.pack("!I", len(module)) + module + bytes(4))
                return self.receive()
            return reply
        finally:
            self.finish()

    def install(self, release, value):
        module = ('export const actions={read:()=> ' + json.dumps(value) + '};').encode()
        entry = dict(id="sample", version="1.0.0", engines=dict(host="^1"), actions=["read"],
                     integrity=hashlib.sha256(module).hexdigest(), size=len(module), digest=release)
        catalog = json.dumps(dict(owner=release, entries=[entry])).encode()
        receipt = self.call(dict(op="plugin.sync", params_length=len(catalog)), catalog, module)
        assert receipt == {"ok": True, "plugin": []}, receipt

    def read(self, release):
        return self.call(dict(op="plugin", plugin="sample", action="read", digest=release))


def wait_for_host(runtime, parent, previous=None):
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        for endpoint in runtime.glob("m[0-9]*"):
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
    build = home / "agent" / "test"
    build.mkdir(mode=0o700, parents=True)
    exe = build / "core"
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

    os.utime(build, (1, 1))
    clients = []
    try:
        for name in ("one", "two"):
            clients.append(Client(exe, home, env, name))
        a, b = clients
        assert a.call(dict(op="node.probe"))["ok"]
        info = a.call(dict(op="hello"))["info"]
        run_dir = Path(info["run_dir"])
        parent = info["pid"]
        assert b.call(dict(op="hello"))["info"]["pid"] == parent
        assert not list(run_dir.glob("m[0-9]*")), "probe started a machine host"
        deadline = time.monotonic() + 3
        while build.stat().st_mtime < time.time() - 86400:
            if time.monotonic() >= deadline:
                raise AssertionError("cold node left its own build eligible for deletion")
            time.sleep(0.05)
        passive = a.call(dict(op="plugin", plugin="chat", action="open", transfer="service", service_start=False))
        assert passive["code"] == "not_running" and not (run_dir / "chat.sock").exists()
        chat_pid = a.open_chat(True)
        assert b.open_chat(False) == chat_pid
        b.finish_chat("host_status")
        assert not (run_dir / "hc.sock").exists()
        assert not list(run_dir.glob("m[0-9]*")), "a service started the machine host"
        # A service channel remains usable across replacement of the plugin host.
        assert b.call(dict(op="plugin", plugin="git", action="repos", params=dict(dir=str(home))))["ok"]
        pid = wait_for_host(run_dir, parent)
        subprocess.run([exe, "node", "restart-host", "--instance", "dev"], env=env, cwd=home, check=True, timeout=20)
        pid = wait_for_host(run_dir, parent, pid)
        status = a.finish_chat("host_status")["hostStatus"]
        assert status["pid"] == chat_pid and "terminalId" not in status
        assert b.open_chat(False) == chat_pid
        b.finish_chat("shutdown")
        assert not (run_dir / "hc.sock").exists()
        x, y = "a" * 64, "b" * 64
        a.install(x, "one")
        b.install(y, "two")
        assert a.read(x)["plugin"] == "one" and b.read(y)["plugin"] == "two"
        assert not a.read(y)["ok"] and not b.read(x)["ok"]
        assert wait_for_host(run_dir, parent) == pid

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
        assert wait_for_host(run_dir, parent) == pid
        os.kill(pid, signal.SIGKILL)
        new_pid = wait_for_host(run_dir, parent, pid)
        assert b.read(y)["plugin"] == "two"
        assert digest(runtime) == expected
        assert not (home / "wrong-generation").exists()
        # Replacing the extension cannot revoke or duplicate a native writer.
        assert b.call(dict(header, offset=len(prefix)))["code"] == "busy"
        a.send(0, struct.pack("!I", 3) + b"new" + bytes(4))
        assert a.receive()["ok"]
        a.finish()
        receipt = b.call(dict(header, action="query"))["upload"]
        assert receipt["commit"] == dict(state="committed", path=str(staged))
        assert a.read(x)["plugin"] == "one" and b.read(y)["plugin"] == "two"
        assert b.call(dict(op="hello"))["info"]["pid"] == parent
        assert staged.read_bytes() == prefix + b"new"
        # Only the damaged binding needs an explicit repair. The other
        # transport keeps its admission across worker generations.
        cached, = home.glob(f".*/**/node-plugins/{x}/sample/1.0.0/{x}/machine.mjs")
        cached.unlink()
        subprocess.run([source, "node", "restart-host", "--instance", "dev"], env=env, cwd=home, check=True, timeout=20)
        wait_for_host(run_dir, parent, new_pid)
        assert b.read(y)["plugin"] == "two"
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
