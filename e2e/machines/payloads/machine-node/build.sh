#!/bin/sh
# Builds this payload on a computer with the repository: the TypeScript
# build's executables of linux/amd64 and linux/arm64 for glibc and musl
# (exe/, backend/scripts/build.ts: the hub and the machine side, each with
# the pinned herdr-core embedded, fetched by bun backend/scripts/fetch-hc.ts),
# which run.sh picks from, and the driver (driver.js).
# MATRIX_ARCHS="amd64 arm64" (default: both) selects architectures.
# Then: machines.py run-matrix payloads/machine-node/run.sh [IMAGE...].
set -eu
here=$(cd "$(dirname "$0")" && pwd)
exec sh "$here/../build-linux.sh" "$here"
