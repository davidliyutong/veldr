# Packaged service acceptance

Use the [pinned native toolchains](../../native/README.md) and build from two separate checkouts. Keep `BASE` at `048d92e09177e5635a6ddf4e4303563c2f9597ad` with its own dependencies, executables, native modules and release directory. Build that tree with `VERSION=v0.9.1-dirty.1797961049`. Install the desktop dependencies there as well. Build the candidate with `WITH_WINDOWS=1 make build`. Keep `PREVIOUS` as the verified release directory from the preceding tag. Neither a diagnostic build nor a locally installed hub is a timing input.

Run from the candidate repository root. Use a dedicated Linux amd64 test host for the paired runs. Each probe supplies a temporary home and its own instance or a disposable container. The simulated cloud, coding agents and SSH accounts need no external credentials. Keep only aggregate counters and timings from the processes. Do not archive stderr, profiles or data directories.

## Local and upgrade checks

```sh
key=$(scripts/platform.sh)
slug=$(bun -p 'require("./backend/shared/lib/brand.ts").SLUG')
core="$PWD/dist/$slug-$key"
python3 -B e2e/native/cli.py "$BASE/dist/$slug-$key" "$core"
bash e2e/native/smoke.sh "$core"
python3 -B e2e/native/lifecycle.py "$BASE/dist/$slug-$key" --baseline
python3 -B e2e/native/takeover.py "dist/e2e/machines/$slug-$key" "dist/e2e/machines-newer/$slug-$key"
python3 -B e2e/native/idle.py "$core"
python3 -B e2e/native/services.py "$core"
bun e2e/native/remote.ts "$core" --candidate --replace --admission
bash e2e/native/electron.sh "$core"
BASELINE_DESKTOP="$BASE" bash e2e/native/electron.sh "$BASE/dist/$slug-$key"
BASELINE_DESKTOP="$BASE" bash e2e/native/desktop-linux.sh
```

The takeover probe uses the two builds staged by `make e2e`. Use a resident-host build from the same platform for the lifecycle baseline. Record process roles alongside RSS and private memory. File-backed pages in the executable can dominate RSS even after the runtime is gone. The isolated probe measures a node without a workspace’s background plugin requests.

The [command contract](../../docs/reference.md#commands) covers the user entry points. Compare usage exits and output channels separately from successful operations. Version and hot `node dial` need no host runtime. A launcher waits for the matching readiness event or Yamux pong. SSH carries binary data on stdout. A successful write can precede a lost acknowledgement, so check durable state before taking another action. Test update, links, workers and managed child launches with the installed executable in place.

The Electron probes use a hidden window, an isolated profile and the same renderer on both builds. The baseline’s Main callbacks are the positive control for the counter used on the candidate. The Linux probe includes a real SSH relay and local forwarding. It builds a test image with network access, then runs each case with `--network none`. Use `BUN_LINUX_BIN` for a different path to the pinned Linux Bun executable for the Docker architecture.

After `make e2e` has built its fixtures, run both upgrade paths. Retain both versions’ digests with each result. Also run the [machine matrix and Windows installer checks](../machines/README.md), `make test-offline` and the [release verification](../../RELEASING.md#pre-release-verification).

```sh
for old in "$BASE/dist/release" "$PREVIOUS"; do
  bun e2e/native/installed.ts "$old" dist/release
  bun e2e/native/upgrade.ts "$old" dist/release
done
```

On macOS, verify both desktop ZIP checksums and extract them to separate temporary directories with `ditto -x -k`. Run `bun e2e/native/desktop-upgrade.ts "$OLD_APP" "$NEW_APP"` with the two extracted `.app` paths. This exercises the signed helpers over private stdio with their own machine archives. It does not install either app or grant terminal permissions.

Run `bun e2e/native/distribution.ts "$BASE/dist/release" "$ASSEMBLED"` after collecting all installers with their receipts and checksums. It verifies the assembled release and checks the 15% compressed-size limit independently for every POSIX target. [Formal macOS checks](../../RELEASING.md#pre-release-verification) also require the distribution identity, notarization and an installed terminal.

## Paired measurements

Set `LINUX_TEST_HOST` as described in [the machine guide](../machines/README.md#on-a-remote-kvm-or-gpu-host). Load `node@sha256:452a97b71465cc1dfb61eddf8e5f3b6f156bab7de21f37d25d8a61eaccc24844` on that host and build [the OpenSSH image](Dockerfile) there. Keep both image IDs fixed for the run. Set `SSH_IMAGE` to the resulting `sha256:…` ID, without exporting it to the non-SSH command. The traffic impairment case uses `NET_ADMIN` solely inside a fresh network namespace for loopback packet loss. The endpoint processes run as unprivileged users.

```sh
old="$BASE/dist/$slug-linux-amd64"
new="dist/$slug-linux-amd64"
mkdir -p dist/acceptance
python3 -B e2e/native/baseline.py "$BASE" dist/acceptance/counters v0.9.1-dirty.1797961049
SSH_IMAGE="$SSH_IMAGE" TRACE_P0=1 FLOWS=1 bash e2e/native/compare.sh dist/acceptance/counters "$old" >dist/acceptance/counters.json
SSH_IMAGE="$SSH_IMAGE" SMOKE_COMPARE=1 bash e2e/native/compare.sh "$old" "$new" >dist/acceptance/handoff.json
SSH_IMAGE="$SSH_IMAGE" bash e2e/native/compare.sh "$old" "$new" >dist/acceptance/ssh.json
SSH_IMAGE="$SSH_IMAGE" IMPAIRED=1 bash e2e/native/compare.sh "$old" "$new" >dist/acceptance/impaired.json
AGENT_BASE="$BASE" FLOWS=1 IDLE_SECONDS=90 bash e2e/native/compare.sh "$old" "$new" >dist/acceptance/desktop.json
```

Run the commands serially without other workloads on that host. The instrumented baseline records callbacks on each side of a boundary. Counts at different layers can include the same bytes. Do not add them together. The immediate handoff smoke checks the new terminal route before the old session drains. For timing, allow both builds to finish draining SSH before measuring QUIC.

Keep all 30 pairs after warmup. Use the 29th ordered latency and median throughput, CPU and memory. Count the whole product tree including detached daemons and four idle agents. The sum of process high-water marks is an upper bound on simultaneous peak RSS. Compare [the budgets](budget.py) for each scenario separately. Incomplete measurements, unequal payloads and excess queue use invalidate a run. After a correction, start again from warmup. Retain the raw JSON with the exact revisions, binary and image digests, package sizes and installer receipts.
