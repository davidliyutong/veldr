#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
root=$(mktemp -d /tmp/hie-electron-XXXXXXXX)
trap 'rm -rf "$root"' EXIT
export PROBE_CORE=$(realpath "$1")
addon=$(bun -p 'require("./backend/shared/lib/brand.ts").env("NATIVE_ADDON")')
key=$(scripts/platform.sh)
engine=$(cd desktop && node -p 'require("electron")')
bundle() {
  desktop/node_modules/.bin/esbuild "$1" --platform=node --format=cjs --bundle --external:electron \
    --define:import.meta.main=false --outfile="$root/$2.cjs"
}
unset PROBE_DESKTOP_ADDON
if [[ -n "${BASELINE_DESKTOP:-}" ]]; then
  base=$(cd "$BASELINE_DESKTOP" && pwd)
  test "$PROBE_CORE" -ef "$base/dist/$(bun -p 'require("./backend/shared/lib/brand.ts").SLUG')-$key"
  bash e2e/native/electron-p0.sh "$base" "$root/main.cjs"
  export PROBE_DESKTOP_ADDON="$base/dist/native/native-$key.node"
elif [[ -f /.dockerenv && -f /test/p0/main.cjs ]]; then
  cp /test/p0/main.cjs "$root/main.cjs"
  export PROBE_DESKTOP_ADDON=/test/p0/native.node
else
  bundle e2e/native/electron.mjs main
fi
if [[ -n "${PROBE_DESKTOP_ADDON:-}" ]]; then mkdir "$root/machine"; fi
bundle e2e/native/electron-renderer.mjs renderer
env -u ELECTRON_RUN_AS_NODE HOME="$root" "$addon=$PWD/dist/native/native-$key.node" \
  bun e2e/native/electron-run.ts "$engine" "$root" "${@:2}"
