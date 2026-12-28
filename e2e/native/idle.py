"""Check machine host sleep, terminal ownership and local socket activation."""
import json
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from recovery import Client, wait_for_host
from dial import close, ping


def run(exe, home):
    env = dict(HOME=str(home), PATH="/usr/bin:/bin", SHELL="/bin/sh", LANG="C")
    client = Client(exe, home, env, "idle")
    try:
        info = client.call(dict(op="hello"))["info"]
        runtime = Path(info["run_dir"])
        assert not list(runtime.glob("m[0-9]*"))
        reply = client.call(dict(op="hc", action="start", core="internal"))
        assert reply["ok"], reply
        core = runtime / "hc.sock"
        before = core.stat().st_ino
        staged = client.call(dict(op="term.env", action="stage", params=dict(env={"EXPIRES": "unused"})))
        assert staged["ok"]
        assert not list(runtime.glob("m[0-9]*"))
        # A quiet, open subscription still owns the worker. Exercise the
        # original stream after crossing its idle deadline.
        watch = dict(op="plugin", plugin="files", action="watch", params={})
        client.send(1, json.dumps(watch).encode() + b"\n")
        assert client.receive()["ok"]
        pid = wait_for_host(runtime, info["pid"])
        until = time.monotonic() + 63
        while time.monotonic() < until:
            time.sleep(3)
            ping(client.proc, 1)
        assert (runtime / f"m{pid}").is_socket()
        path = home / "watched"
        path.write_text("active")
        client.send(0, json.dumps(dict(add=[str(path)])).encode() + b"\n")
        entry = client.receive()
        assert entry["exists"] and entry["size"] == 6, entry
        client.finish()
        started = time.monotonic()
        deadline = started + 85
        while (runtime / f"m{pid}").exists():
            if time.monotonic() >= deadline:
                raise TimeoutError("machine host did not sleep")
            ping(client.proc, 2)
            time.sleep(1)
        print(f"machine host retired after {time.monotonic() - started:.1f}s")
        # Outwait the standalone daemon's orphan grace period.
        for nonce in range(3, 7):
            time.sleep(3)
            ping(client.proc, nonce)
        assert client.call(dict(op="node.probe"))["ok"]
        assert not list(runtime.glob("m[0-9]*"))
        assert core.stat().st_ino == before
        with socket.socket(socket.AF_UNIX) as local:
            local.settimeout(15)
            local.connect(str(runtime / "env.sock"))
            local.sendall(json.dumps(dict(token=staged["termenv"]["token"])).encode() + b"\n")
            with local.makefile("rb") as reader:
                assert json.loads(reader.readline()) == {"ok": False}
        assert not list(runtime.glob("m[0-9]*"))
        with socket.socket(socket.AF_UNIX) as local:
            local.settimeout(15)
            local.connect(str(runtime / "open.sock"))
            local.sendall(b'{}\n')
            with local.makefile("rb") as reader:
                assert json.loads(reader.readline())["ok"] is False
        assert wait_for_host(runtime, info["pid"], pid) != pid
        assert client.call(dict(op="hc", action="status"))["hc"]["running"]
        assert core.stat().st_ino == before
    finally:
        close(client.proc)
        subprocess.run([exe, "node", "stop", "--terminal-core", "--instance", "dev"],
                       cwd=home, env=env, check=True, timeout=30)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="hie-idle-", dir="/tmp") as tmp:
        run(Path(sys.argv[1]).resolve(strict=True), Path(tmp))
