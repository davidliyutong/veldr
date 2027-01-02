"""Exercise the declared service launcher without a plugin runtime or a terminal."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from dial import close, ping
from lifecycle import machine_hosts
from recovery import Client


def run(exe, home):
    env = dict(HOME=str(home), PATH="/usr/bin:/bin", SHELL="/bin/sh", LANG="C")
    client = Client(exe, home, env, "services")
    runtime = None
    try:
        info = client.call(dict(op="hello"))["info"]
        runtime = Path(info["run_dir"])
        observe = dict(op="plugin", plugin="chat", action="open", transfer="service", service_start=False)
        assert client.call(observe)["code"] == "not_running"
        initial = client.open_chat(True)
        assert client.finish_chat("host_status")["hostStatus"]["pid"] == initial
        reply = client.call(dict(op="plugin", plugin="chat", action="restart", params={}))
        assert reply["ok"], reply
        pid = client.open_chat(False)
        status = client.finish_chat("host_status")["hostStatus"]
        assert initial != pid and status["pid"] == pid
        assert status["version"] == info["version"]
        assert not (runtime / "hc.sock").exists()
        assert not machine_hosts(runtime)
        # Keep the node connected beyond the service's own idle deadline.
        start = time.monotonic()
        while (runtime / "chat.sock").exists():
            if time.monotonic() - start > 85:
                raise TimeoutError("service remained after last disconnect")
            time.sleep(1)
            ping(client.proc, 5)
        assert client.call(observe)["code"] == "not_running"
        assert not machine_hosts(runtime)
        assert not (runtime / "hc.sock").exists()
        print(json.dumps(dict(restarted=True, idleSeconds=round(time.monotonic()-start, 1))))
    finally:
        close(client.proc)
        if runtime and (runtime / "chat.sock").exists():
            cleanup = Client(exe, home, env, "cleanup")
            try:
                cleanup.open_chat(False)
                cleanup.finish_chat("shutdown")
            finally:
                close(cleanup.proc)
        subprocess.run([exe, "node", "stop", "--instance", "dev"], cwd=home, env=env,
                       check=True, timeout=30, stdout=subprocess.DEVNULL)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="hie-services-", dir="/tmp") as tmp:
        run(Path(sys.argv[1]).resolve(strict=True), Path(tmp))
