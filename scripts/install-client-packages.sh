#!/usr/bin/env bash
# Linked workspaces install their own dependencies. Leaf packages without
# a dependency graph do not need a node_modules directory.
set -euo pipefail
cd "$(dirname "$0")/.."
# Stage 2 uses a prebuilt renderer. The linked IPC package is the only
# desktop dependency with a separate install.
case "${1:-}" in
  desktop) locks=(packages/desktop-contract/pnpm-lock.yaml) ;;
  '') locks=(packages/*/pnpm-lock.yaml) ;;
  *) echo "usage: $0 [desktop]" >&2; exit 2 ;;
esac
for lock in "${locks[@]}"; do
  pnpm -C "${lock%/*}" install --frozen-lockfile
done
