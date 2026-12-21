#!/usr/bin/env bash
# Build with the network available. The probe and every child then run in
# a fresh network namespace with only loopback, including the SSH target.
set -euo pipefail
cd "$(dirname "$0")/../.."
image=$(docker build -q - <<'BUILD'
FROM oven/bun:1.4.5
USER root
RUN apt-get update && apt-get install -y --no-install-recommends openssh-server strace procps && mkdir -p /run/sshd && useradd -m -s /bin/bash machine && passwd -d machine
BUILD
)
docker run -i --rm --init --network none \
  -v "$PWD/backend:/repo/backend:ro" -v "$PWD/plugins:/repo/plugins:ro" \
  -v "$PWD/packages:/repo/packages:ro" -v "$PWD/spec:/repo/spec:ro" \
  -v "$PWD/e2e:/repo/e2e:ro" -v "$PWD/dist/native:/repo/dist/native:ro" \
  -w /repo -e E2E_DIR=/tmp/offline "$image" bash -s <<'PROBE'
set -euo pipefail
: > /etc/resolv.conf
mkdir -p "$E2E_DIR/machines"
bun backend/scripts/build.ts --out "$E2E_DIR/hub" --version 0.0.0-1-g0000001 --native dist/native --release-url https://releases.invalid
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
  bun e2e/offline/check.ts
'
grep -q 'htons(22)' /tmp/net
# OpenSSH probes wildcard listen addresses while starting a session.
if grep -E 'sa_family=AF_INET6?' /tmp/net | grep -vE '<sshd[^>]*>.*htons\(22\).*("::"|"0\.0\.0\.0")' | grep -vE 'htons\(22\).*inet_addr\("127\.0\.0\.1"\)'; then
  echo 'unexpected network attempt in offline mode' >&2
  exit 1
fi
PROBE
