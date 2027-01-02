"""Run on the dedicated host. Each sample gets a clean, isolated network."""
import json
from pathlib import Path
import statistics
import subprocess
import sys


from budget import COUNT, digest, environment, finish, p95, compare_links, transport

IMPAIRED = Path('impaired').exists()


def measure(role, image):
    cid = Path("container")
    command = ["docker", "run", "--cidfile", str(cid), "--rm", "--init", "--network", "none",
               "--hostname", "isolated", "-v", f"{Path.cwd()}:/test:ro", "-w", "/test", image,
               "/bin/bash", "ssh.sh", role]
    if IMPAIRED:
        command[2:2] = ["--cap-add", "NET_ADMIN"]
        command.append("--impaired")
    elif role == "candidate" and Path("smoke").read_text().strip() == "1":
        command.append("--immediate")
    try:
        lines = subprocess.check_output(command, timeout=240).splitlines()
        if not IMPAIRED:
            return json.loads(b"".join(lines))
        ssh, remote, stats = map(json.loads, lines)
        sessions = {**ssh.pop("reconnected"), **remote.pop("reconnected")}
        if stats["dropped"] <= 0 or set(sessions) != {"ssh", "quic", "wss", "rtc"}:
            raise ValueError("missing packet loss or reconnected session")
        if any(not (s["offset"] == 256 << 10 and s["offset"] < s["bytes"] and s["reconnectMs"] > 0) for s in sessions.values()):
            raise ValueError("missing file resume")
        return {**ssh, **remote, **stats, "reconnected": sessions}
    finally:
        if cid.exists():
            name = cid.read_text().strip()
            if name:
                subprocess.run(["docker", "rm", "-f", name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            cid.unlink()


def runs():
    image = subprocess.check_output(["docker", "image", "inspect", Path("image").read_text().strip(),
                                     "--format", "{{.Id}}"], text=True).strip()
    data = {role: {"sha256": digest(role), "samples": []} for role in ("baseline", "candidate")}
    if Path("smoke").read_text().strip() == "1":
        print(json.dumps({"smokeOnly": True, **{role: measure(role, image) for role in data}}))
        return
    for i in range(COUNT + 1):
        for role in data:
            print(i, role, file=sys.stderr, flush=True)
            sample = measure(role, image)
            if i:
                data[role]["samples"].append(sample)
    links = ("ssh", "quic")
    comparisons = ({k: transport(k, data) for k in (*links, "wss", "rtc")} if IMPAIRED else compare_links(data, links))
    for row in data.values():
        samples = row["samples"]
        row["medianFirstSshBytes"] = statistics.median(s["deployment"]["loopbackBytes"] for s in samples)
        if IMPAIRED:
            for link in comparisons:
                row[link]["reconnectP95"] = p95(s["reconnected"][link]["reconnectMs"] for s in samples)
        for link in links:
            row[link].update(handshakeP95=p95(s[link+"HandshakeMs"] for s in samples),
                             forwardP95=p95(s[link+"Forward"]["elapsedMs"] for s in samples))
    checks = dict(nodePreserved=all(s["nodePreserved"] for row in data.values() for s in row["samples"]))
    finish(data, comparisons, checks, driver=digest("e2e/native/ssh.mjs"),
           dropEvery=400 if IMPAIRED else None,
           flowDriver=digest("client/src/flows.mjs") if IMPAIRED else None, **environment(image))


if __name__ == "__main__":
    runs()
