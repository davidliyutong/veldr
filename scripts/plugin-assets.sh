#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
bun backend/scripts/chat-host-bundle.ts
bridge_dir=plugins/vscode/bridge

if [[ -z "${SKIP_EXT:-}" && -d "$bridge_dir" ]]; then
  echo "==> vscode bridge extension"
  # Fixed timestamps keep the VSIX (and so the signed plugin) reproducible.
  (cd "$bridge_dir" && pnpm install --frozen-lockfile >/dev/null && pnpm run build >/dev/null &&
    find . -path ./node_modules -prune -o -type f -exec touch -h -t 198001010000 {} + &&
    pnpm exec vsce package --no-dependencies --allow-missing-repository -o "bridge.vsix" >/dev/null)
  bun backend/scripts/zipnorm.ts "$bridge_dir/bridge.vsix"
fi
