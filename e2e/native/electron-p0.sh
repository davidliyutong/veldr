#!/usr/bin/env bash
# Rebuild Main from the frozen tree. Use exactly the candidate's window
# workload, observer and Electron version, with the original app sources.
set -euo pipefail
cd "$(dirname "$0")/../.."
base=$(cd "$1" && pwd)
test "$(git -C "$base" rev-parse HEAD)" = 048d92e09177e5635a6ddf4e4303563c2f9597ad
git -C "$base" diff --quiet HEAD --
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
mkdir -p "$root/e2e/native"
ln -s "$base/desktop" "$root/desktop"
ln -s "$base/backend" "$root/backend"
cp e2e/native/electron.mjs "$root/e2e/native/"
cp e2e/native/electron-p0.mjs "$root/e2e/native/electron-service.mjs"
desktop/node_modules/.bin/esbuild "$root/e2e/native/electron.mjs" --platform=node --format=cjs --bundle \
  --external:electron --define:import.meta.main=false --outfile="$2"
