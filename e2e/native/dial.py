"""Exercise a packaged machine in a disposable HOME. No JS runtime on PATH."""
import argparse
import contextlib
import hashlib
import json
import os
from pathlib import Path
import selectors
import struct
import subprocess
import tempfile
import time

HEADER = struct.Struct("!BBHII")


def read_exact(proc, size, deadline):
    buf = bytearray()
    fd = proc.stdout.fileno()
    os.set_blocking(fd, False)
    with selectors.DefaultSelector() as selector:
        selector.register(fd, selectors.EVENT_READ)
        while len(buf) < size:
            left = deadline - time.monotonic()
            if left <= 0 or not selector.select(left):
                raise TimeoutError("missing Yamux reply")
            try:
                chunk = os.read(fd, size - len(buf))
            except BlockingIOError:
                continue
            if not chunk:
                raise RuntimeError(f"dial exited before reply ({proc.poll()})")
            buf.extend(chunk)
    return bytes(buf)


def frame(proc, deadline):
    while True:
        version, kind, flags, stream, value = HEADER.unpack(read_exact(proc, HEADER.size, deadline))
        if version != 0 or kind not in (0, 1, 2):
            raise RuntimeError("unexpected frame")
        if kind == 2 and flags == 1:
            if proc.stdin.closed:
                continue
            proc.stdin.write(HEADER.pack(0, 2, 2, 0, value))
            proc.stdin.flush()
            continue
        if kind == 0 and value > 1 << 20:
            raise RuntimeError("unexpected frame size")
        return kind, flags, stream, value, read_exact(proc, value, deadline) if kind == 0 else b""


def ping(proc, nonce, finish=False):
    proc.stdin.write(HEADER.pack(0, 2, 1, 0, nonce))
    proc.stdin.flush()
    if finish:
        proc.stdin.close()
    end = time.monotonic() + 20
    while True:
        kind, flags, stream, value, _ = frame(proc, end)
        if (kind, flags, stream, value) == (2, 2, 0, nonce):
            return


def services(exe, home, *ids):
    catalog = subprocess.check_output(["bun", Path(__file__).with_name("machine-fixtures.ts"), exe, home, *ids])
    return catalog, {key: (home / f"{key}.mjs").read_bytes() for key in ids}


class Streams:
    def __init__(self, proc):
        self.number = 1
        self.pending = bytearray()
        self.proc = proc

    def send(self, flags, data):
        if flags & 1:
            self.credit = 256 << 10
        self.credit -= len(data)
        self.proc.stdin.write(HEADER.pack(0, 0 if data else 1, flags, self.number, len(data)) + data)
        self.proc.stdin.flush()

    def receive(self):
        body = self.pending
        end = time.monotonic() + 15
        while b"\n" not in body:
            kind, flags, stream, value, data = frame(self.proc, end)
            if stream != self.number:
                continue
            if kind == 1:
                self.credit += value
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
            kind, flags, stream, value, data = frame(self.proc, end)
            if stream != self.number:
                continue
            if kind == 1:
                self.credit += value
            if flags & 8 or (flags & 4 and not data):
                raise ConnectionError("short body")
            self.pending.extend(data)
        body, self.pending = self.pending[:count], self.pending[count:]
        return body

    def call(self, header, body=b""):
        self.send(1, json.dumps(header).encode() + b"\n" + body)
        try:
            return self.receive()
        finally:
            self.finish()

    def select(self, catalog, modules):
        header = dict(op="plugin.sync", params_length=len(catalog))
        self.send(1, json.dumps(header).encode() + b"\n" + catalog)
        try:
            receipt = self.receive()
            assert receipt["ok"], receipt
            if not receipt["plugin"]:
                return
            # Keep each frame within the peer's advertised Yamux window.
            deadline = time.monotonic() + 30
            for key in receipt["plugin"]:
                data = modules[key]
                for i in range(0, len(data), 32768):
                    part = data[i:i + 32768]
                    chunk = struct.pack("!I", len(part)) + part
                    if i + len(part) == len(data):
                        chunk += bytes(4)
                    while self.credit < len(chunk):
                        kind, flags, stream, value, _ = frame(self.proc, deadline)
                        if stream == self.number:
                            if kind != 1 or flags & 12:
                                raise ConnectionError("module transfer rejected")
                            self.credit += value
                    self.send(0, chunk)
            receipt = self.receive()
            assert receipt == {"ok": True, "plugin": []}, receipt
        finally:
            self.finish()


def processes(home):
    # Read HOME only inside the networkless benchmark container. Detached
    # daemons reparent to init. Follow children too in case their HOME differs.
    if not (Path("/.dockerenv").is_file() and Path.cwd() == Path("/test")
            and Path("idle").is_file() and Path("/proc/self/stat").exists()):
        return None
    marker = b"HOME=" + os.fsencode(home)
    parents, owners = {}, set()
    for item in Path("/proc").glob("[0-9]*"):
        try:
            pid = int(item.name)
            stat = (item / "stat").read_text().rsplit(")", 1)[1].split()
            if stat[0] == "Z":
                continue
            parents[pid] = int(stat[1])
            if marker in (item / "environ").read_bytes().split(b"\0"):
                owners.add(pid)
        except (FileNotFoundError, ProcessLookupError, PermissionError):
            continue
    # A PTY supervisor can drop its own environment. Walk back from the
    # program to the detached leader, stopping at init and the test driver.
    boundary = {0, 1, os.getpid(), os.getppid()}
    while more := {parents[p] for p in owners if p in parents} - owners - boundary:
        owners.update(more)
    while more := {p for p, parent in parents.items() if parent in owners} - owners:
        owners.update(more)
    if not owners:
        raise RuntimeError("no visible processes for isolated HOME")
    tree = []
    for pid in sorted(owners):
        item = Path("/proc") / str(pid)
        try:
            exe = Path(os.readlink(item / "exe")).name
            stat = (item / "stat").read_text().rsplit(")", 1)[1].split()
            memory = {row.split(":")[0]: int(row.split()[1]) for row in
                      (item / "smaps_rollup").read_text().splitlines() if row.startswith(("Rss:", "Pss:"))}
            peak = next(row for row in (item / "status").read_text().splitlines() if row.startswith("VmHWM:"))
            if not (memory["Rss"] and memory["Pss"]):
                raise RuntimeError("incomplete process memory data")
            tree.append(dict(peakRss=int(peak.split()[1]), pid=pid, parent=int(stat[1]), name=exe,
                             start=int(stat[19]), cpuTicks=int(stat[11]) + int(stat[12]),
                             threads=int(stat[17]), fds=len(list((item / "fd").iterdir())), **memory))
        except (FileNotFoundError, ProcessLookupError):
            # The snapshot may overlap a short-lived detection or shell job.
            if item.exists():
                raise
    if not tree:
        raise RuntimeError("empty product process snapshot")
    return tree


def disk_bytes(home):
    files = {}
    for p in home.rglob("*"):
        if p.is_file() and not p.is_symlink():
            st = p.stat()
            files[(st.st_dev, st.st_ino)] = st.st_size
    return sum(files.values())


def measure(exe, home, samples, idle=0, tail=False):
    env = dict(HOME=str(home), PATH="/usr/bin:/bin", SHELL="/bin/sh", LANG="C")
    command = [exe, "node", "dial", "--instance", "dev", "--client", "probe"]
    dataset = home / "dataset"
    dataset.mkdir()
    git = services(exe, home, "git")
    raw, plugins, hot = [], [], []
    anchor_tree = None
    hot_pid = None
    anchor = None
    try:
        for i in range(samples + 1):
            start = time.monotonic_ns()
            proc = subprocess.Popen(command, env=env, cwd=home, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
            try:
                ping(proc, 0x17000000 + i)
                raw.append((time.monotonic_ns() - start) / 1e6)
                client = Streams(proc)
                client.select(*git)
                reply = client.call(dict(op="plugin", plugin="git", action="repos", params=dict(dir=str(dataset))))
                if not reply.get("ok") or not isinstance(reply.get("plugin"), dict):
                    raise RuntimeError(f"plugin failed: {reply}")
                plugins.append((time.monotonic_ns() - start) / 1e6)
                if i == 0:
                    anchor = proc
                    anchor_tree = processes(home)
                else:
                    hot = processes(home)
                    hot_pid = proc.pid
            finally:
                if proc is not anchor:
                    close(proc)
        ping(anchor, 0x18000000)
        if idle:
            end = time.monotonic() + idle
            while time.monotonic() < end:
                time.sleep(max(0, min(10, end - time.monotonic())))
                ping(anchor, 0x19000000)
        if tail:
            # Feed the last complete ping followed immediately by EOF. The
            # write half closes, the other half must still deliver its pong.
            ping(anchor, 0x1a000000, finish=True)
        started = None if not hot else [p for p in hot if p['pid'] not in {row['pid'] for row in anchor_tree}]
        if started is not None and not any(p["pid"] == hot_pid for p in started):
            raise RuntimeError("missing hot dial process")
        return {"coldMs": raw[0], "hotMs": raw[1:], "coldPluginMs": plugins[0],
                "hotPluginMs": plugins[1:], "duringHot": hot, "hotPid": hot_pid, "hotStarts": started,
                "tree": processes(home) if not tail else anchor_tree, "diskBytes": disk_bytes(home)}
    finally:
        try:
            if anchor:
                close(anchor)
        finally:
            subprocess.run([exe, "node", "stop", "--terminal-core", "--instance", "dev"], cwd=home,
                           env=env, stdout=subprocess.DEVNULL, check=True, timeout=20)


def close(proc):
    try:
        with contextlib.suppress(BrokenPipeError):
            proc.stdin.close()
        if proc.wait(timeout=5):
            raise RuntimeError(f"unexpected exit {proc.returncode}")
    finally:
        proc.stdout.close()
        if proc.poll() is None:
            proc.kill()
            proc.wait()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("exe", type=Path, nargs="?")
    parser.add_argument("--snapshot", type=Path)
    parser.add_argument("--samples", type=int, default=1)
    args = parser.parse_args()
    if args.snapshot:
        if not args.snapshot.as_posix().startswith('/tmp/hie-stdio-'):
            parser.error('isolated desktop HOME required')
        print(json.dumps(processes(args.snapshot)))
        raise SystemExit(0)
    if not args.exe:
        parser.error('pass a core path')
    exe = args.exe.resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="hie-dial-", dir="/tmp") as tmp:
        result = measure(exe, Path(tmp), args.samples, tail=True)
        print(json.dumps(dict(result, sha256=hashlib.sha256(exe.read_bytes()).hexdigest())))
