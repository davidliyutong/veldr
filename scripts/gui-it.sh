#!/usr/bin/env bash
# Runs the program windows' integration test (plugins/gui/tests/integration/
# integration.test.ts: the machine side and the GUI helper
# against a real Xvfb) in a Linux container, from any host with Docker:
# Bun's image with Xvfb, the repository mounted, the X program
# (e2e/fakes/xclient.ts) compiled by Bun for the container's architecture,
# as a user without privileges. `make it` runs the same test directly on a
# Linux host with Xvfb.
#
#   scripts/gui-it.sh [test file...]       (default ../plugins/gui/tests/integration/integration.test.ts)
#   GUI_TEST_HELPER=/absolute/path/to/gui-helper-linux-arm64 scripts/gui-it.sh
#   EXTENDED_TESTS=1 GUI_LATENCY_REPORT=1 scripts/gui-it.sh ../plugins/gui/hub/__tests__/latency.test.ts
#
# GUI_TEST_ENCODER names a gzip-compressed video encoder for the
# container's architecture (dist/deps/encoder/encoder-linux-<arch>.gz) for
# the latency test; EXTENDED_TESTS, GUI_LATENCY_REPORT and
# GUI_TEST_ENCODER_START_MS are passed on.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
SLUG=$(sed -n "s/^export const SLUG = '\(.*\)';$/\1/p" backend/shared/lib/brand.ts)
darch=$(docker info --format '{{.Architecture}}')
case "$darch" in
  x86_64 | amd64) target=bun-linux-x64-baseline ;;
  aarch64 | arm64) target=bun-linux-arm64 ;;
  *) echo "Docker on $darch: no GUI helper for it" >&2; exit 1 ;;
esac
if [[ ! -d backend/node_modules ]]; then
  echo "backend/node_modules is missing; run 'make deps' or 'pnpm -C backend install'" >&2
  exit 1
fi
tests=("$@")
[[ ${#tests[@]} -gt 0 ]] || tests=(../plugins/gui/tests/integration/integration.test.ts)
helper_args=()
if [[ -n "${GUI_TEST_HELPER:-}" ]]; then
  helper_dir=$(cd "$(dirname "$GUI_TEST_HELPER")" && pwd)
  helper="$helper_dir/$(basename "$GUI_TEST_HELPER")"
  [[ -x "$helper" ]] || { echo "GUI_TEST_HELPER is not executable: $helper" >&2; exit 1; }
  helper_args=(-v "$helper:/x-helper:ro" -e GUI_TEST_HELPER=/x-helper)
else
  [[ -n "${SKIP_NATIVE:-}" ]] || native/build.sh release gui-helper
fi
enc_args=()
if [[ -n "${GUI_TEST_ENCODER:-}" ]]; then
  enc=$(cd "$(dirname "$GUI_TEST_ENCODER")" && pwd -P)/$(basename "$GUI_TEST_ENCODER")
  [[ -f "$enc" ]] || { echo "GUI_TEST_ENCODER is not a file: $enc" >&2; exit 1; }
  enc_args=(-v "$enc:/x-encoder.gz:ro" -e GUI_TEST_ENCODER=/x-encoder.gz)
fi
pass_env=()
for v in EXTENDED_TESTS GUI_LATENCY_REPORT GUI_TEST_ENCODER_START_MS; do
  if [[ -n "${!v:-}" ]]; then pass_env+=(-e "$v=${!v}"); fi
done
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/x" "$tmp/stage"
# In a directory of its own: Bun leaves a .<hash>.bun-build copy of the
# executable in its working directory.
(cd "$tmp/stage" && bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --target="$target" \
  "$root/e2e/fakes/xclient.ts" --outfile "$tmp/x/e2e-xclient" >/dev/null)
image="${SLUG}-gui-it"
docker build -q --label "${SLUG}.gui-it=1" -t "$image" - >/dev/null <<'EOF'
FROM oven/bun:1.4.5
RUN apt-get update && apt-get install -y --no-install-recommends xvfb && rm -rf /var/lib/apt/lists/* \
  && useradd -m it
EOF
# On Linux match the host's non-root UID:GID so a restrictive home mode
# (0700/0750) remains readable inside the container; macOS's VM maps it.
user_args=(-u it)
home_env=()
if [[ "$(uname -s)" == Linux && "$(id -u)" != 0 ]]; then
  user_args=(-u "$(id -u):$(id -g)")
  home_env=(-e HOME=/tmp/it-home)
fi
docker run --rm --label "${SLUG}.gui-it=1" -v "$PWD:/w:ro" -v "$tmp/x:/x:ro" \
  -e GUI_TEST_XCLIENT=/x/e2e-xclient "${helper_args[@]+"${helper_args[@]}"}" "${enc_args[@]+"${enc_args[@]}"}" \
  "${pass_env[@]+"${pass_env[@]}"}" "${home_env[@]+"${home_env[@]}"}" "${user_args[@]}" \
  -w /w/backend "$image" \
  sh -c 'mkdir -p "${HOME:-/tmp}" && exec bun test "$@"' sh "${tests[@]}"
