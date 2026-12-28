"""Paired runs on a dedicated Linux test host. Use the same image for each run."""
import subprocess
import json
import os
import sys
import statistics
import tempfile
from pathlib import Path
from dial import measure
from budget import COUNT, digest, environment, finish, p95, compare_links


def flows(role, idle=0):
    with tempfile.TemporaryDirectory(prefix="hie-driver-", dir="/tmp") as home:
        # Give only the isolated caller a runtime override. The products use
        # the embedded addon of the exact build being measured.
        env = {"HOME": home, "PATH": "/usr/bin:/bin", "LANG": "C", "SHELL": "/bin/sh",
               Path("addon-var").read_text().strip(): str(Path("dist/native/native-linux-amd64.node").resolve())}
        driver = "idle" if idle else "flows"
        command = ["./runner", f"client/src/{driver}.mjs", str(Path(role).resolve())]
        if idle:
            command.append(str(idle))
        else:
            command.append("--scenarios")
        if role == "candidate":
            command.append("--candidate")
        return json.loads(subprocess.check_output(command, env=env, timeout=165))


def agents(role):
    with tempfile.TemporaryDirectory(prefix="hie-agents-", dir="/tmp") as home:
        env = {"HOME": home, "PATH": "/usr/bin:/bin", "LANG": "C", "SHELL": "/bin/sh",
               Path("addon-var").read_text().strip(): str(Path(role + ".node").resolve())}
        command = ["./runner", role + ".mjs"]
        if role == "candidate":
            command.append("holder")
        return json.loads(subprocess.check_output(command, env=env, timeout=30))


def runs():
    data = {}
    idle = int(os.environ.get("IDLE_SECONDS", "0"))
    for role in ["baseline", "candidate"]:
        binary = Path(role).resolve()
        data[role] = {"sha256": digest(binary),
                      "bytes": binary.stat().st_size, "samples": []}
    if os.environ.get("SMOKE_COMPARE") == "1":
        for role, row in data.items():
            print(role, file=sys.stderr, flush=True)
            row["flows"] = flows(role)
            row["idle"] = flows(role,idle or 1)
            with tempfile.TemporaryDirectory(prefix="hie-native-", dir="/tmp") as tmp:
                row["dial"] = measure(Path(role).resolve(), Path(tmp), 1, tail=role=="candidate")
        print(json.dumps({"smokeOnly": True, **data}))
        return
    if idle != 90 or not Path("holder").exists() or not Path("client/src/idle.mjs").exists():
        raise ValueError("full run requires IDLE_SECONDS=90 FLOWS=1 AGENT_BASE=<baseline>")
    for i in range(COUNT + 1):
        for role in data:
            print(i, role, file=sys.stderr, flush=True)
            with tempfile.TemporaryDirectory(prefix="hie-native-", dir="/tmp") as tmp:
                sample = measure(Path(role).resolve(), Path(tmp), 1, tail=role=="candidate")
            sample["flows"] = flows(role)
            sample["agents"] = agents(role)
            sample["desktop"] = flows(role, idle)
            if i:
                data[role]["samples"].append(sample)
    for role, row in data.items():
        samples = row["samples"]
        trees = [s["desktop"]["tree"] for s in samples]
        if len(trees)!=COUNT or any(not t for t in trees):
            raise ValueError("no complete process tree")
        row["treeMedianProcesses"] = statistics.median(map(len, trees))
        for key in ("Rss", "Pss", "peakRss", "cpuTicks", "threads", "fds"):
            row["treeMedian" + key] = statistics.median(sum(p[key] for p in tree) for tree in trees)
        row.update(coldP95=p95(s["coldMs"] for s in samples),
                   hotP95=p95(s["hotMs"][0] for s in samples),
                   coldPluginP95=p95(s["coldPluginMs"] for s in samples),
                   hotPluginP95=p95(s["hotPluginMs"][0] for s in samples),
                   medianDisk=statistics.median(s["diskBytes"] for s in samples),
                   medianIdleTicks=statistics.median(s["desktop"]["idleTicks"] for s in samples))
        row["driver"] = digest(role + ".mjs")
        row["addon"] = digest(role + ".node")
        snapshots = [s["agents"][-1] for s in samples]
        if any(len(s["agents"]) != 4 for s in snapshots):
            raise ValueError("wrong number of agents")
        if role == "candidate":
            row["holder"] = digest("holder")
            row["perHolder"] = {k: statistics.median(agent["holder"][k] for s in snapshots for agent in s["agents"])
                                for k in ("rssKiB", "pssKiB", "fds", "cpuTicks")}
        forwards = [s["flows"]["forward"] for s in samples]
        row["forward"] = dict(medianMs=statistics.median(s["elapsedMs"] for s in forwards),
                              p95Ms=p95(s["elapsedMs"] for s in forwards))
    candidate, baseline = data["candidate"], data["baseline"]
    comparisons = compare_links(data, ("stdio", "wss", "rtc"))
    checks = dict(idlePass=all(candidate[k] <= baseline[k]*1.1 for k in ("treeMedianPss","treeMedianRss")),
                  coldPluginPass=candidate["coldPluginP95"] <= baseline["coldPluginP95"]*1.1,
                  hotPluginPass=candidate["hotPluginP95"] <= baseline["hotPluginP95"]*1.1,
                  dialLatencyPass=candidate["hotP95"] <= baseline["hotP95"],
                  hotNativePass=all(len(s["hotStarts"])==1 and s["hotStarts"][0]["name"]=="candidate"
                                    and s["hotStarts"][0]["pid"]==s["hotPid"] for s in candidate["samples"]))
    finish(data,comparisons,checks,idleSeconds=idle,flowDriver=digest("client/src/flows.mjs"),
           idleDriver=digest("client/src/idle.mjs"),agent=digest("agents/codex"),**environment(os.environ["IMAGE_ID"]))


if __name__ == "__main__":
    runs()
