"""Exercise a real headless service, its offline CLI and early desktop EOF."""
import json
import os
from pathlib import Path
import selectors
import subprocess
import sys
import tempfile


def run(exe, home):
    env = dict(HOME=str(home), PATH="/usr/bin:/bin", LANG="C", SHELL="/bin/sh")
    options = dict(cwd=home, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    command = [exe, "serve", "--offline", "--instance", "dev", "--machine", "none", "--parent-stdio"]

    def cli(*args):
        result = subprocess.run([exe, *args], **options, timeout=20)
        if result.returncode:
            raise RuntimeError(f"{args[0]}: {result.stderr[-1024:]!r}")
        return result.stdout

    def list_plugins():
        result = json.loads(cli("plugin", "list", "--instance", "dev"))
        assert isinstance(result, dict)

    list_plugins()
    for stop in ("stdio", "signal"):
        p = subprocess.Popen(command, **options)
        try:
            with selectors.DefaultSelector() as sel:
                sel.register(p.stdout, selectors.EVENT_READ)
                if not sel.select(20):
                    raise TimeoutError("no service ready message")
                ready = p.stdout.readline()
                if not ready:
                    raise RuntimeError(p.stderr.read()[-1024:])
                identity = json.loads(ready)
                assert identity["event"] == "ready" and not identity.get("wss")
            list_plugins()
            second = subprocess.run(command, **options, timeout=20)
            assert second.returncode != 0 and b"another hub" in second.stderr, second.stderr[-1024:]
            if stop == "signal":
                p.terminate()
            else:
                p.stdin.close()
            assert p.wait(10) == 0, p.stderr.read()[-1024:]
            assert not Path(identity["socket"]).exists()
        finally:
            if p.poll() is None:
                p.kill()
                p.wait()
            for stream in (p.stdin, p.stdout, p.stderr):
                stream.close()
    list_plugins()
    # EOF before the desktop control handshake never opens a namespace.
    assert not cli("desktop")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="hie-hub-", dir="/tmp") as tmp:
        run(Path(sys.argv[1]).resolve(strict=True), Path(tmp))
