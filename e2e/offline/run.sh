#!/usr/bin/env bash
# Build with the network available. The probe and every child then run in
# a fresh network namespace with only loopback, including the SSH target.
set -euo pipefail
cd "$(dirname "$0")/../.."
case "$(docker info --format '{{.Architecture}}')" in
  x86_64|amd64) arch=amd64 ;;
  aarch64|arm64) arch=arm64 ;;
  *) echo "unsupported Docker architecture" >&2; exit 2 ;;
esac
native=${NATIVE_OUT:-"$PWD/dist/native"}
native=$(cd "$native" && pwd)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
# The cross toolchains run on the build host. The test container receives
# one regular executable in an otherwise empty install directory.
target=$(bun backend/scripts/targets.ts "linux-$arch")
bash scripts/plugin-assets.sh
bun backend/scripts/build.ts --all-plugins --no-require-all-native --target "$target" --out "$out/hub" --version 0.0.0-1-g0000001 \
  --native "$native" --release-url https://releases.invalid
image=$(docker build -q - <<'BUILD'
FROM oven/bun:1.4.5
USER root
RUN apt-get update && apt-get install -y --no-install-recommends openssh-server strace procps && mkdir -p /run/sshd && useradd -m -s /bin/bash machine && passwd -d machine
BUILD
)
# Use private mounts for real ENOSPC and EACCES without filling the
# build host's filesystem or changing its mount options.
docker run -i --rm --init --network none \
  --tmpfs /full:rw,exec,size=1m,mode=0700 --tmpfs /restricted:rw,noexec,size=384m,mode=0700 \
  -v "$out:/install:ro" "$image" bash -s <<'CACHE'
set -euo pipefail
export LC_ALL=C
for dir in /full /restricted; do
  if HOME="$dir" /install/hub verify-host >/tmp/result 2>/tmp/error; then
    echo "host launched from $dir" >&2
    exit 1
  fi
  test ! -s /tmp/result
  if [[ "$dir" == /full ]]; then
    grep -E 'No space left on device|os error 28' /tmp/error
    test -z "$(find "$dir" -type f ! -name '*.lock' ! -name lease -print -quit)"
  else
    grep -E 'Permission denied|os error 13' /tmp/error
  fi
done
mkdir -m 700 /tmp/recovered
test "$(HOME=/tmp/recovered /install/hub verify-host)" = host-ok
CACHE

docker run -i --rm --init --network none \
  -v "$PWD/backend:/repo/backend:ro" -v "$PWD/plugins:/repo/plugins:ro" \
  -v "$PWD/packages:/repo/packages:ro" -v "$PWD/spec:/repo/spec:ro" \
  -v "$PWD/e2e:/repo/e2e:ro" -v "$native:/repo/dist/native:ro" -v "$out:/install:ro" \
  -w /repo -e E2E_DIR=/tmp/offline "$image" bash -s <<'PROBE'
set -euo pipefail
: > /etc/resolv.conf
mkdir -p "$E2E_DIR/machines"
install -m 700 /install/hub "$E2E_DIR/hub"
# Only the driver has a JS runtime. Even the non-login SSH shell cannot
# accidentally find it in the image's /usr/local/bin.
mv "$(command -v bun)" /tmp/offline-driver
if command -v node || command -v bun; then
  echo "unexpected system JavaScript runtime" >&2
  exit 1
fi
ssh-keygen -q -t ed25519 -N '' -f /tmp/host
ssh-keygen -q -t ed25519 -N '' -f /tmp/key
cat >/tmp/config <<'CONFIG'
Host offline-node
  HostName 127.0.0.1
  HostKeyAlias offline-node
  User machine
  IdentityFile /tmp/key
  IdentitiesOnly yes
CONFIG
# Trace the SSH side too. A failed connect, including the harness's dead
# HTTP proxy, is an attempt even if there was no way for a packet to leave.
timeout 120 strace -f -Y -qq -e trace=connect,sendto,sendmsg,sendmmsg -o /tmp/net bash -ec '
  /usr/sbin/sshd -D -e -h /tmp/host -o ListenAddress=127.0.0.1 -o AuthorizedKeysFile=/tmp/key.pub -o PasswordAuthentication=no -o StrictModes=no &
  server=$!
  trap "kill $server; pkill -x ssh || true" EXIT
  /tmp/offline-driver e2e/offline/check.ts
'
grep -q 'htons(22)' /tmp/net
# OpenSSH probes wildcard listen addresses while starting a session.
if grep -E 'sa_family=AF_INET6?' /tmp/net | grep -vE '<sshd[^>]*>.*htons\(22\).*("::"|"0\.0\.0\.0")' | grep -vE 'htons\(22\).*inet_addr\("127\.0\.0\.1"\)'; then
  echo 'unexpected network attempt in offline mode' >&2
  exit 1
fi
PROBE
