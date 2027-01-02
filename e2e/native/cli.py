"""Check public dispatch, link and usage exits against the frozen executable."""
import hashlib
import json
from pathlib import Path
import socket
import subprocess
import sys
import tempfile


def run(exe):
    with tempfile.TemporaryDirectory(prefix="hie-cli-", dir="/tmp") as root:
        home = Path(root).resolve()
        opts = dict(cwd=home, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        env = dict(HOME=str(home), PATH="/usr/bin:/bin", LANG="C", SHELL="/bin/sh")
        version = subprocess.run([exe, "version"], **opts, env=env, timeout=30, check=True)
        slug, tag = version.stdout.decode().strip().split()
        assert not version.stderr
        link = home / (slug + "-mcp")
        link.symlink_to(exe)
        outcomes = {}

        def invoke(*args, entry=exe, extra=None):
            result = subprocess.run([entry, *args], **opts, env={**env, **(extra or {})}, timeout=30)
            assert result.returncode >= 0, args
            key = ("link " if entry == link else "") + " ".join(args)
            outcomes[key] = dict(status=result.returncode, stdout=bool(result.stdout), stderr=bool(result.stderr))
            return result

        bad = "--invalid-flag"
        for command in ["mcp", "collab-mcp", "chat-host", "open", "plugin", "update", "fetch-assets", "node"]:
            invoke(command, bad)
        for command in ["cloud", "devices", "dial", "pair"]:
            invoke(command, "--instance", "dev", bad)
        for command in ["dial", "devices"]:
            invoke(command, "--instance", "dev")
        invoke("node", "dial", "--instance", "dev", bad)
        invoke("term-env")
        invoke("term-env", "a" * 48)
        invoke("ssh-askpass")
        invoke("nonexistent.file")
        invoke("open", "nonexistent.file")
        invoke("update", "--help")
        assert b" mcp " in invoke(bad, entry=link).stderr
        assert outcomes["link " + bad] == outcomes["mcp " + bad]
        file = home / "sample"
        file.write_bytes(b"")
        terminal = dict(HC_TERMINAL_SOCKET=str(home / "hc.sock"), HC_TERMINAL_ID="t1")
        with socket.socket(socket.AF_UNIX) as listener:
            listener.bind(str(home / "open.sock"))
            listener.settimeout(15)
            listener.listen()
            assert invoke(extra=terminal).returncode == 2
            for args in [["sample"], ["open", "sample"]]:
                with subprocess.Popen([exe, *args], **opts, env={**env, **terminal}) as child:
                    try:
                        conn, _ = listener.accept()
                        with conn, conn.makefile("rb") as reader:
                            conn.settimeout(5)
                            request = json.loads(reader.readline())
                            assert request["terminal"] == "t1" and request["files"][0]["path"] == str(file)
                            conn.sendall(b'{"ok":true}\n')
                        out, err = child.communicate(timeout=10)
                        assert child.returncode == 0 and not out and not err, args
                    finally:
                        if child.poll() is None:
                            child.kill()
        with exe.open("rb") as binary:
            return dict(version=tag, sha256=hashlib.file_digest(binary, "sha256").hexdigest(),
                        commands=outcomes, explicitAndImplicitOpen=True)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("pass baseline and candidate paths")
    before, after = (run(Path(arg).resolve(strict=True)) for arg in sys.argv[1:])
    print(json.dumps(dict(baseline=before, candidate=after)))
    assert before["commands"] == after["commands"], "CLI contract changed"
