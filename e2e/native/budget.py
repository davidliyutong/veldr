"""Acceptance math for both isolated clients. Missing telemetry is an error."""
import hashlib
import json
import os
import platform
import statistics
from pathlib import Path

COUNT = 30


def digest(path):
    with Path(path).open("rb") as handle:
        h = hashlib.sha256()
        while block := handle.read(1 << 20):
            h.update(block)
    return h.hexdigest()


def environment(image):
    cpu = next(row.split(":", 1)[1].strip() for row in Path("/proc/cpuinfo").read_text().splitlines()
               if row.startswith("model name"))
    return dict(image=image, system=platform.system(), kernel=platform.release(), arch=platform.machine(),
                cpu=cpu, clockTicks=os.sysconf("SC_CLK_TCK"), runner=digest("runner"),
                network="isolated loopback", clientAddon=digest("dist/native/native-linux-amd64.node"))


def p95(values):
    rows = sorted(values)
    if len(rows) != COUNT or not all(0 < n < float("inf") for n in rows):
        raise ValueError("expected exactly 30 positive finite samples")
    return rows[28]


def compare_links(data, links):
    return {base + suffix: transport(base + suffix, data)
            for base in links for suffix in ("", "_parallel", "_slow")}


def transport(link, data):
    for row in data.values():
        rows = [sample.get("flows", sample)[link] for sample in row["samples"]]
        row[link] = dict(echoP95=p95(s["echoMs"] for s in rows),
                         uploadBps=statistics.median(s["bytes"] * 1000 / s["uploadMs"] for s in rows),
                         downloadBps=statistics.median(s["bytes"] * 1000 / s["downloadMs"] for s in rows))
    workload = {(s["bytes"], s["sha256"]) for row in data.values() for sample in row["samples"]
                for s in [sample.get("flows", sample)[link]]}
    if len(workload) != 1 or next(iter(workload))[0] <= 0:
        raise ValueError("mismatched payloads: " + link)
    for sample in data["candidate"]["samples"]:
        s = sample.get("flows", sample)[link]
        if any(s["traffic"][k] != 0 for k in ("workspaceChunks", "workspaceChunkBytes", "workspaceBinary", "workspaceBinaryBytes")):
            raise ValueError("workspace relay: " + link)
        if not s["nodes"] or any(n["traffic"] is None or n["traffic"]["extensionChunks"] or n["traffic"]["extensionBytes"]
                                 for n in s["nodes"]):
            raise ValueError("missing or unexpected machine data callbacks: " + link)
        if not s["stats"] or any(not 0 <= counters["peak" + key] <= counters["max" + key]
                                 for counters in s["stats"] for key in ("SessionBytes", "StreamBytes")):
            raise ValueError("receive budget exceeded: " + link)
    b, c = data["baseline"][link], data["candidate"][link]
    return dict(echoPass=c["echoP95"] <= b["echoP95"] * 1.10,
                uploadPass=c["uploadBps"] >= b["uploadBps"] * .95,
                downloadPass=c["downloadBps"] >= b["downloadBps"] * .95)


def finish(data, comparisons, checks, **metadata):
    ok = all(checks.values()) and all(all(result.values()) for result in comparisons.values())
    print(json.dumps(dict(**metadata, **checks, flows=comparisons, passed=ok, **data), allow_nan=False), flush=True)
    if not ok:
        raise SystemExit(1)
