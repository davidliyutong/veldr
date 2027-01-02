#!/usr/bin/env bash
# Build in a clean snapshot. The probes run in separate network namespaces,
# each with an isolated OpenSSH server, users and host keys.
set -euo pipefail
cd "$(dirname "$0")/../.."
case "$(docker info --format '{{.Architecture}}')" in
  aarch64|arm64) arch=arm64; runner=aarch64 ;;
  x86_64|amd64) arch=amd64; runner=x64-baseline ;;
  *) echo 'unsupported Docker architecture' >&2; exit 2 ;;
esac
slug=$(bun -p 'require("./backend/shared/lib/brand.ts").SLUG')
core="$PWD/dist/$slug-linux-$arch"
addon="$PWD/dist/native/native-linux-$arch.node"
test -x "$core" && test -f "$addon" || { echo 'build the Linux core and native addon first' >&2; exit 1; }
stage=$(mktemp -d)
cleanup() {
  if [[ -s "$stage/id" ]]; then docker rm -f "$(cat "$stage/id")" >/dev/null 2>&1 || true; fi
  rm -rf "$stage"
}
trap cleanup EXIT
cp "${BUN_LINUX_BIN:-$HOME/.bun/install/cache/bun-linux-$runner-v$(bun --version)}" "$stage/runner"
git ls-files -co --exclude-standard -z -- backend desktop e2e mobile cloud packages plugins spec scripts |
  python3 -c '
import os, shutil, sys
from pathlib import Path
root = Path(sys.argv[1])
for name in sys.stdin.buffer.read().split(b"\0"):
    if not name: continue
    p = Path(os.fsdecode(name))
    if not p.is_file() or p.is_symlink() or p.name.startswith(".env"): continue
    (root / p).parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(p, root / p)
' "$stage/src"
docker build --iidfile "$stage/image" -f e2e/native/Dockerfile.electron \
  --build-arg "BASE_IMAGE=${ACT_BASE_IMAGE:-catthehacker/ubuntu:act-24.04}" "$stage"
probe() {
  local role=$1 mode=$2 binary=$3
  shift 3
  echo "Checking $role $mode" >&2
  docker run --rm --init --cidfile "$stage/id" --network none --shm-size=512m \
    -v "$binary:/test/$role:ro" -v "$addon:/test/dist/native/native-linux-$arch.node:ro" \
    "$@" "$(cat "$stage/image")" bash e2e/native/ssh.sh "$role" "$mode"
  rm -f "$stage/id"
}
probe candidate --local "$core"
if [[ -n "${BASELINE_DESKTOP:-}" ]]; then
  base=$(cd "$BASELINE_DESKTOP" && pwd)
  mkdir "$stage/p0"
  bash e2e/native/electron-p0.sh "$base" "$stage/p0/main.cjs"
  cp "$base/dist/native/native-linux-$arch.node" "$stage/p0/native.node"
  probe baseline --electron "$base/dist/$slug-linux-$arch" -v "$stage/p0:/test/p0:ro"
fi
probe candidate --electron "$core"
