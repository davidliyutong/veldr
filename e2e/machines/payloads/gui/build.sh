#!/bin/sh
# Builds this payload on a computer with the repository: the TypeScript
# build's executables of linux/amd64 and linux/arm64 for glibc and musl
# (exe/, backend/scripts/build.ts, each with its GUI helper embedded), the
# X program bundled (bin/xclient.js, e2e/fakes/xclient.ts), the pinned
# video encoder (enc/encoder-linux-<arch>.gz) and the driver (driver.js).
# MATRIX_ARCHS="amd64 arm64" (default: both) selects architectures.
# Then: machines.py run-matrix payloads/gui/run.sh [IMAGE...].
set -eu
here=$(cd "$(dirname "$0")" && pwd)
exec sh "$here/../build-linux.sh" "$here"
