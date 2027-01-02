#!/usr/bin/env bash
# Container entrypoint for the isolated comparison. Mounted read-only, no
# network except loopback. Keys, homes, listeners and children die with it.
set -euo pipefail
test -f /.dockerenv && test -d /test/e2e/native || exit 2
# Some kernels also expose a dormant, unconfigured tunl0 in a fresh namespace.
for dev in /sys/class/net/*; do
  [[ "$dev" == */lo || "$(cat "$dev/operstate")" == down ]] || exit 2
done
case "$1" in baseline|candidate) ;; *) exit 2 ;; esac
if [[ "${2:-}" == --impaired ]]; then
  # Only this container's unconnected loopback. Count dropped packets too,
  # so a kernel lacking probability actions cannot produce a passing sample.
  test -f /test/impaired
  tc qdisc add dev lo clsact
  tc filter add dev lo egress protocol all prio 1 matchall action pass random determ drop 400
fi
export E2E_DIR=/tmp/ssh-drill
mkdir -p "$E2E_DIR/machines"
install -m 755 "/test/$1" "$E2E_DIR/hub"
echo isolated > /tmp/ssh-fixture
ssh-keygen -q -t ed25519 -N '' -f /tmp/host
ssh-keygen -q -t ed25519 -N '' -f /tmp/key
chown probe /tmp/key
cat >/tmp/config <<'CONFIG'
Host 127.0.0.1 workspace
  HostName 127.0.0.1
  HostKeyAlias machine
  IdentityFile /tmp/key
  IdentitiesOnly yes
  StrictHostKeyChecking yes
  UserKnownHostsFile /tmp/trusted
Host workspace
  User probe
Host 127.0.0.1
  User machine
CONFIG
printf 'machine %s\n' "$(cat /tmp/host.pub)" > /tmp/trusted
/usr/sbin/sshd -D -e -h /tmp/host -o ListenAddress=127.0.0.1 -o AuthorizedKeysFile=/tmp/key.pub -o PasswordAuthentication=no -o StrictModes=no &
server=$!
trap 'kill "$server" || true' EXIT
case "$(uname -m)" in x86_64) arch=amd64 ;; aarch64) arch=arm64 ;; *) exit 2 ;; esac
if [[ "${2:-}" == --local ]]; then
  addon=$(bun -p 'require("./backend/shared/lib/brand.ts").env("NATIVE_ADDON")')
  runuser -u probe -- env HOME=/home/probe "$addon=/test/dist/native/native-linux-$arch.node" \
    bun e2e/native/local.ts "$E2E_DIR/hub"
  exit
fi
if [[ "${2:-}" == --electron ]]; then
  # A second, UI-capable image uses the very same isolated OpenSSH fixture.
  cd /test
  runuser -u probe -- env HOME=/home/probe E2E_ELECTRON_NO_SANDBOX=1 \
    xvfb-run -a bash e2e/native/electron.sh "$E2E_DIR/hub" --ssh
  exit
fi
args=()
if [[ "$1" == candidate ]]; then args+=(--candidate); fi
case "${2:-}" in
  --immediate) args+=(--scenarios --immediate) ;;
  --trace-p0) args+=(--trace-p0) ;;
  --impaired) args+=(--impaired) ;;
  *) args+=(--scenarios) ;;
esac
runuser -u probe -- env HOME=/home/probe E2E_DIR="$E2E_DIR" "$(cat /test/addon-var)=/test/dist/native/native-linux-$arch.node" \
  /test/runner /test/e2e/native/ssh.mjs "$E2E_DIR/hub" "${args[@]}"
if [[ "${2:-}" == --impaired ]]; then
  runuser -u probe -- env HOME=/home/probe "$(cat /test/addon-var)=/test/dist/native/native-linux-$arch.node" \
    /test/runner /test/client/src/flows.mjs "/test/$1" --remote-only "${args[@]}"
  drops=$(tc -s filter show dev lo egress | awk '/dropped/ { print $7 }')
  [[ "$drops" =~ ^[0-9]+,$ ]]
  printf '{"dropped":%s}\n' "${drops%,}"
fi
