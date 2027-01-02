#!/usr/bin/env bash
# POSIX packaged smoke. Each probe owns a temporary HOME and namespace.
set -euo pipefail
cd "$(dirname "$0")/../.."
slug=$(bun -p 'require("./backend/shared/lib/brand.ts").SLUG')
core=${1:-"$PWD/dist/$slug-$(scripts/platform.sh)"}
[[ -x "$core" ]] || { echo "build the host core first" >&2; exit 1; }
# The packaged recovery probe selects the optional Chat service.
bun backend/scripts/chat-host-bundle.ts
for probe in hub dial lifecycle recovery workspace; do
  echo "Checking $probe ($core)"
  python3 -B "e2e/native/$probe.py" "$core"
done
bun e2e/native/storage.ts "$core"
bun e2e/native/workspace.ts "$core" --exhaust
bun e2e/native/bridge.ts "$core" --replace
bun e2e/native/terminal.ts "$core" --replace
bun e2e/native/remote.ts "$core" --wss-only --replace --admission
bun e2e/native/flows.ts "$core" --candidate --scenarios --stdio-only
