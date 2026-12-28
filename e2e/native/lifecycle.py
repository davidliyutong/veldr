"""Measure only processes belonging to a disposable machine namespace."""
import argparse
import ctypes
import hashlib
import sys
import json
from pathlib import Path
import socket
import struct
import subprocess
import tempfile
import time

from dial import close
from recovery import Client


def machine_hosts(run):
    return [int(p.name[1:]) for p in run.glob("m[0-9]*")
            if p.name[1:].isdigit() and p.is_socket()]


def private_memory(pid):
    if sys.platform == "darwin":
        # rusage_info_v0 includes reclaimable image pages in RSS only.
        class Usage(ctypes.Structure):
            _fields_ = [("uuid", ctypes.c_uint8 * 16), ("counters", ctypes.c_uint64 * 7),
                        ("footprint", ctypes.c_uint64), ("times", ctypes.c_uint64 * 2)]
        data = Usage()
        if ctypes.CDLL(None).proc_pid_rusage(pid, 0, ctypes.byref(data)):
            raise OSError("proc_pid_rusage")
        return data.footprint // 1024
    lines = Path(f"/proc/{pid}/smaps_rollup").read_text().splitlines()
    return int(next(row for row in lines if row.startswith("Pss:")).split()[1])


def sample(info):
    run = Path(info["run_dir"])
    processes = {"node": info["pid"]}
    for pid in machine_hosts(run):
        assert "machine_host" not in processes
        processes["machine_host"] = pid
    meta = run / "termcore.meta"
    if meta.is_file():
        processes["termcore"] = json.loads(meta.read_bytes())["pid"]
    cmd = ["ps", "-o", "pid=,rss=", "-p", ",".join(str(pid) for pid in processes.values())]
    rss = dict(map(int, line.split()) for line in subprocess.check_output(cmd, text=True).splitlines())
    sizes = {name: rss[pid] for name, pid in processes.items()}
    private = {name: private_memory(pid) for name, pid in processes.items()}
    key = "footprintKiB" if sys.platform == "darwin" else "pssKiB"
    return {"rssKiB": sizes, key: private, "totalKiB": sum(private.values())}


def hc(run, method, params):
    with socket.socket(socket.AF_UNIX) as sock:
        sock.settimeout(12)
        sock.connect(str(run / "hc.sock"))
        sock.sendall(b'{"jsonrpc":"2.0","id":0,"method":"hello","params":{"framed":true,"generation":1}}\n')
        with sock.makefile("rb") as reader:
            assert json.loads(reader.readline())["result"]["framed"]
            data = json.dumps(dict(jsonrpc="2.0", id=1, method=method, params=params)).encode()
            sock.sendall(bytes(5) + struct.pack("<I", len(data)) + data)
            assert reader.read(5) == bytes(5)
            size, = struct.unpack("<I", reader.read(4))
            assert 0 < size <= 1 << 20
            response = json.loads(reader.read(size))
            assert "result" in response, response
            return response["result"]


def check_namespace(client, exe, home, env, info):
    run = Path(info["run_dir"])
    assert run.stat().st_mode & 0o777 == 0o700
    for name in ("node.sock", "open.sock", "env.sock"):
        assert (run / name).stat().st_mode & 0o777 == 0o600
    peer = "10.0.0.2 51000 10.0.0.9 22"
    other = Client(exe, home, dict(env, SSH_CONNECTION=peer), "remote")
    try:
        ssh = other.call(dict(op="hello"))
        assert ssh["info"] == info and ssh["ssh"] == peer and "51000" not in json.dumps(info)
        assert "ssh" not in client.call(dict(op="hello"))
    finally:
        close(other.proc)
    # A second listener cannot steal the namespace or publish command links.
    subprocess.run([exe, "node", "--instance", "dev"], cwd=home, env=env, check=True, timeout=10)
    assert client.call(dict(op="hello"))["info"] == info
    slug = subprocess.check_output([exe, "version"], cwd=home, env=env).decode().split()[0]
    command = Path(info["cli_dir"]) / slug
    assert command.stat().st_mode & 0o777 == 0o700
    assert subprocess.check_output([command, "version"], cwd=home, env=env).decode().strip() == f"{slug} {info['version']}"
    # A CLI may be the first caller of a local plugin, before the machine
    # extension host has started.
    mcp = command.with_name(slug + "-mcp")
    assert mcp.stat().st_mode & 0o777 == 0o700
    result = subprocess.run([mcp, "--invalid-flag"], cwd=home, env=env, capture_output=True, timeout=15)
    assert result.returncode == 2 and b" mcp " in result.stderr and not result.stdout
    assert not machine_hosts(run)
    for hello in [dict(op="unknown"), dict(op="takeover", node=dict(build="fake", version="v99", exe_time=1, pid=1))]:
        with socket.socket(socket.AF_UNIX) as conn:
            conn.settimeout(5)
            conn.connect(str(run / "node.sock"))
            conn.sendall(json.dumps(hello).encode() + b"\n")
            assert not conn.recv(1)
    # A stale socket from a crash can be removed under the terminal lock.
    with socket.socket(socket.AF_UNIX) as stale:
        stale.bind(str(run / "hc.sock"))


def check_tokens(client, home, env, info):
    run = Path(info["run_dir"])
    launch_env = dict(env, HC_TERMINAL_SOCKET=str(run / "hc.sock"), HC_SESSION="private", HC_SOCKET="private")

    def stage(**params):
        return client.call(dict(op="term.env", action="stage", params=params))

    for invalid in [dict(env={"BAD=KEY": "x"}), dict(env={"K": "x\0"}), dict(env={}, argv=[""]), dict(env={}, argv=["sh"], line="echo")]:
        assert stage(**invalid)["code"] == "bad_params"
    config = home / ".config/herdr-core"
    config.mkdir(parents=True, exist_ok=True)
    (config / "config.toml").write_text('shell = ["/bin/sh", "-c", \'printf "%s|%s|%s" "$$" "$VALUE" "$HC_SESSION$HC_SOCKET"\']\n')
    secret = "only-in-this-launch"
    launch = stage(env={"VALUE": secret})["termenv"]["launch"]
    assert secret not in str(launch)
    with subprocess.Popen(launch, cwd=home, env=launch_env, stdout=subprocess.PIPE) as proc:
        out, _ = proc.communicate(timeout=10)
        assert proc.returncode == 0 and out.decode() == f"{proc.pid}|{secret}|"
    dropped = stage(env={"VALUE": secret}, line="echo do-not-run")["termenv"]
    assert client.call(dict(op="term.env", action="drop", params={"token": dropped["token"]}))["ok"]
    for args in (launch, dropped["launch"]):
        result = subprocess.run(args, cwd=home, env=launch_env, capture_output=True, timeout=10)
        assert result.returncode == 126 and not result.stdout and secret.encode() not in result.stderr


def check_terminal(client, home, info):
    run = Path(info["run_dir"])
    before = (run / "hc.sock").stat().st_ino
    staged = dict(env={"ONCE": "available", "LARGE": "x" * 40000},
                  argv=["/bin/sh", "-c", 'printf "%s" "$ONCE" > proof; read line'])
    body = json.dumps(staged).encode()
    reply = client.call(dict(op="term.env", action="stage", params_length=len(body)), body)
    assert reply["ok"], reply
    launch = reply["termenv"]["launch"]
    assert "available" not in " ".join(launch)
    address = hc(run, "terminal.run", dict(argv=launch, cwd=str(home)))["address"]
    proof = home / "proof"
    deadline = time.monotonic() + 10
    while not proof.is_file() or proof.stat().st_size == 0:
        if time.monotonic() >= deadline:
            raise TimeoutError("terminal program could not consume its environment")
        time.sleep(0.05)
    assert proof.read_bytes() == b"available"
    with socket.socket(socket.AF_UNIX) as local:
        local.settimeout(5)
        local.connect(str(run / "env.sock"))
        local.sendall(json.dumps(dict(token=reply["termenv"]["token"])).encode() + b"\n")
        with local.makefile("rb") as reader:
            assert json.loads(reader.readline()) == {"ok": False}
    assert client.call(dict(op="hc", action="ensure"))["ok"]
    assert (run / "hc.sock").stat().st_ino == before
    inventory = client.call(dict(op="hc", action="status", hc_inventory="layout"))["hc"]["inventory"]
    assert inventory["state"] == "internal" and inventory["live"] == 1 and inventory["instance"] == "dev", inventory
    assert set(inventory) == {"host", "instance", "state", "live", "layoutVersion"}
    reply = client.call(dict(op="hc", action="restart"))
    assert reply["ok"] and reply["hc"]["running"], reply
    assert any(t["address"] == address for t in hc(run, "terminal.list", {})["terminals"])
    assert not machine_hosts(run), "a terminal request started the machine host"
    reply = client.call(dict(op="hc", action="stop"))
    assert reply["ok"] and not reply["hc"]["running"], reply
    assert not machine_hosts(run)


def check_files(client, exe, home, env, info):
    run = Path(info["run_dir"])
    target = home / "files" / "transfer.bin"
    prefix = bytes(range(256)) * 256
    header = dict(op="fs.write", path=str(target), mkdirs=True, upload_id="resume-write",
                  source_fingerprint="file-id", total_bytes=len(prefix) + 3, early_reply=True)
    control = Client(exe, home, env, "observer")
    try:
        client.send(1, json.dumps(header).encode() + b"\n" + struct.pack("!I", len(prefix)) + prefix)
        assert client.receive()["upload"]["offset"] == 0
        end = time.monotonic() + 15
        while control.call(dict(header, action="query"))["upload"]["offset"] < len(prefix):
            if time.monotonic() > end:
                raise TimeoutError("short prefix")
            time.sleep(0.02)
        assert not target.exists()
        client.finish(abort=True)
        while True:
            refusal = control.call(dict(header, offset=1))
            if refusal.get("code") != "busy":
                break
            if time.monotonic() > end:
                raise TimeoutError("idle lease remained busy")
            time.sleep(0.02)
        assert refusal["code"] == "offset_mismatch" and refusal["detail"] == str(len(prefix)), refusal
        assert control.call(dict(header, source_fingerprint="changed"))["code"] == "upload_mismatch"
        resume = dict(header, offset=len(prefix), verify_prefix=True)
        client.send(1, json.dumps(resume).encode() + b"\n")
        ready = client.receive()
        assert ready.get("prefix_sha256") == hashlib.sha256(prefix).hexdigest(), ready
        client.send(0, struct.pack("!I", 3) + b"end" + bytes(4))
        stat = client.receive()["stat"]
        client.finish()
        assert target.read_bytes() == prefix + b"end"
        assert stat == client.call(dict(op="fs.stat", path=str(target)))["stat"]
        assert control.call(dict(header, action="query"))["upload"]["commit"]["state"] == "committed"
        assert client.call(header)["code"] == "upload_committed"
        assert client.call(dict(op="fs.list", path=str(target.parent)))["entries"][0]["name"] == target.name
        read = dict(op="fs.read", path=str(target), offset=len(prefix), verify_prefix=True, length=2)
        client.send(1, json.dumps(read).encode() + b"\n")
        assert client.receive()["prefix_sha256"] == ready["prefix_sha256"]
        assert client.payload(2) == b"en"
        client.finish()
        assert client.call(dict(read, max_size=1))["code"] == "too_large"
        abort = dict(header, upload_id="cancel-write")
        client.send(1, json.dumps(abort).encode() + b"\n")
        assert client.receive()["ok"]
        assert control.call(dict(abort, action="abort"))["removed"]
        assert client.receive()["code"] == "cancelled"
        client.finish()
        assert control.call(dict(abort, action="query"))["code"] == "not_found"
        assert target.read_bytes() == prefix + b"end"
        assert not machine_hosts(run), "a direct file operation started an extension host"
    finally:
        close(control.proc)


def check_inventory(client, exe, home, env, info):
    run = Path(info["run_dir"])
    release = "a" * 64
    other = Client(exe, home, env, "other")
    try:
        client.install(release, "one")
        other.install(release, "one")
        cached, = home.glob(f".*/**/node-plugins/{release}/sample/1.0.0/{release}/machine.mjs")
        empty = json.dumps(dict(owner=release, entries=[])).encode()
        header = dict(op="plugin.sync", params_length=len(empty))
        assert client.call(header, empty)["ok"]
        assert cached.is_file()
        assert not client.read(release)["ok"]
        assert not machine_hosts(run), "catalog negotiation or denied action woke the machine host"
        assert other.read(release)["plugin"] == "one"
        assert other.call(header, empty)["ok"]
        assert not cached.exists(), "release survived the last withdrawal"
        assert not other.read(release)["ok"]
    finally:
        close(other.proc)


def measure(exe, baseline):
    env = {"PATH": "/usr/bin:/bin", "SHELL": "/bin/sh", "LANG": "C"}
    with tempfile.TemporaryDirectory(prefix="hie-life-", dir="/tmp") as tmp:
        env["HOME"] = tmp
        home = Path(tmp)
        started = time.monotonic()
        client = Client(exe, home, env, "lifecycle")
        try:
            assert client.call({"op": "node.probe"})["ok"]
            info = client.call({"op": "hello"})["info"]
            assert Path(info["home"]).samefile(home)
            report = {"version": info["version"], "coldMs": round((time.monotonic() - started) * 1000)}
            report["idle"] = sample(info)
            status = client.call({"op": "hc", "action": "status"})
            assert status["ok"] and not status["hc"]["running"], status
            if not baseline:
                check_namespace(client, exe, home, env, info)
            start = time.monotonic()
            reply = client.call({"op": "hc", "action": "ensure", "core": "internal"})
            assert reply["ok"] and reply["hc"]["running"], reply
            report["ensureMs"] = round((time.monotonic() - start) * 1000)
            report["terminal"] = sample(info)
            if not baseline:
                assert set(report["idle"]["rssKiB"]) == {"node"}, report
                assert set(report["terminal"]["rssKiB"]) == {"node", "termcore"}, report
                check_terminal(client, home, info)
                check_tokens(client, home, env, info)
                check_files(client, exe, home, env, info)
                check_inventory(client, exe, home, env, info)
            return report
        finally:
            close(client.proc)
            subprocess.run([exe, "node", "stop", "--terminal-core", "--instance", "dev"],
                           cwd=home, env=env, check=True, timeout=30, stdout=subprocess.DEVNULL)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("exe", type=Path)
    parser.add_argument("--baseline", action="store_true", help="measure a resident host without enforcing cold paths")
    args = parser.parse_args()
    print(json.dumps(measure(args.exe.resolve(strict=True), args.baseline)))
