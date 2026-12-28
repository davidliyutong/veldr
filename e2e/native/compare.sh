#!/usr/bin/env bash
# Pass paths to the two linux-amd64 cores. The SSH target is the repository's
# dedicated Linux test host. No copy remains on the host after the run.
set -euo pipefail
cd "$(dirname "$0")/../.."
source scripts/load-env.sh
load_repo_dotenv "$PWD"
case "${IDLE_SECONDS:-0}" in
  0|90) ;;
  *) echo "IDLE_SECONDS must be 0 or 90" >&2; exit 2 ;;
esac
stage=$(mktemp -d)
echo "${IDLE_SECONDS:-0}" > "$stage/idle"
trap 'rm -rf "$stage"' EXIT
echo "${SMOKE_COMPARE:-0}" > "$stage/smoke"
if [[ "${IMPAIRED:-0}" == 1 ]]; then
  test -n "${SSH_IMAGE:-}" || exit 2
  FLOWS=1
  touch "$stage/impaired"
fi
cp "$1" "$stage/baseline"
cp "$2" "$stage/candidate"
cp e2e/native/{dial,compare,budget}.py "$stage/"
if [[ "${FLOWS:-0}" == 1 || -n "${AGENT_BASE:-}" || -n "${SSH_IMAGE:-}" ]]; then
  # The driver runs outside both measured process trees and uses the same
  # endpoint for each build. Neither core has bun or node on its PATH.
  cp "${BUN_LINUX_BIN:-$HOME/.bun/install/cache/bun-linux-x64-baseline-v$(bun --version)}" "$stage/runner"
  bun -p 'require("./backend/shared/lib/brand.ts").env("NATIVE_ADDON")' >"$stage/addon-var"
fi
if [[ -n "${SSH_IMAGE:-}" ]]; then
  # Load the pinned e2e/native/Dockerfile image on the test host first.
  [[ "$SSH_IMAGE" =~ ^sha256:[a-f0-9]{64}$ ]]
  printf '%s\n' "$SSH_IMAGE" >"$stage/image"
  mkdir -p "$stage/dist/native" "$stage/e2e/native" "$stage/backend/shared/lib"
  cp dist/native/native-linux-amd64.node "$stage/dist/native/"
  cp backend/shared/lib/brand.ts "$stage/backend/shared/lib/"
  cp e2e/native/{ssh.sh,ssh-compare.py} "$stage/"
  bun build e2e/native/ssh.ts --target bun --outfile "$stage/e2e/native/ssh.mjs" >&2
fi
if [[ "${TRACE_P0:-0}" == 1 ]]; then
  test -n "${SSH_IMAGE:-}" && test "${FLOWS:-}" == 1 || exit 2
  cp e2e/native/trace.sh "$stage/"
fi
if [[ "${FLOWS:-0}" == 1 ]]; then
  mkdir -p "$stage/dist/native" "$stage/client/src"
  cp -R cloud/migrations "$stage/migrations"
  if [[ ${IDLE_SECONDS:-0} == 90 || ${SMOKE_COMPARE:-0} == 1 ]]; then
    mkdir -p "$stage/agents"
    bun build e2e/native/idle.ts --target bun --minify --outfile "$stage/client/src/idle.mjs" >&2
    src=$PWD
    (cd "$stage" && bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --target=bun-linux-x64-baseline "$src/e2e/fakes/codex.ts" --outfile agents/codex >&2)
    rm -f "$stage"/.*.bun-build
  fi
  cp dist/native/native-linux-amd64.node "$stage/dist/native/"
  bun build e2e/native/flows.ts --target bun --minify --outfile "$stage/client/src/flows.mjs" >&2
fi
if [[ -n "${AGENT_BASE:-}" ]]; then
  holder=$(bun -p 'require("./backend/shared/lib/brand.ts").HOLDER_BIN')
  cp "dist/native/$holder-linux-amd64" "$stage/holder"
  for role in baseline candidate; do
    source_dir="$PWD"
    if [[ "$role" == baseline ]]; then
      source_dir=$(cd "$AGENT_BASE" && pwd)
      [[ $(git -C "$source_dir" rev-parse --short=8 HEAD) == 048d92e0 ]]
    fi
    mkdir -p "$stage/$role-src/e2e/native"
    cp e2e/native/agents.ts "$stage/$role-src/e2e/native/"
    ln -s "$source_dir/plugins" "$stage/$role-src/plugins"
    cp "$source_dir/dist/native/native-linux-amd64.node" "$stage/$role.node"
    bun build "$stage/$role-src/e2e/native/agents.ts" --target bun --minify --outfile "$stage/$role.mjs" >&2
    rm -rf "$stage/$role-src"
  done
fi
COPYFILE_DISABLE=1 tar --no-xattrs -C "$stage" -cf - . |
  ssh -o BatchMode=yes "${LINUX_TEST_HOST:?}" 'set -eu
    tmp=$(mktemp -d)
    trap '\''rm -rf "$tmp"'\'' EXIT
    dir="$tmp/test"
    mkdir "$dir"
    tar -C "$dir" -xf -
    chmod -R a+rX "$dir"
    if test -f "$dir/trace.sh"; then
      docker run --rm --init --hostname isolated --network none -v "$dir:/test:ro" -w /test "$(cat "$dir/image")" /bin/bash trace.sh
      exit
    fi
    if test -f "$dir/image"; then cd "$dir"; python3 -B ssh-compare.py; exit; fi
    image=$(docker image inspect sha256:3b9a1f80c82ad01905cb681abf7ca31f43e38d0f0fd7d698af00f380d38e6185 --format "{{.Id}}")
    echo "$image" >&2
    docker run --rm -e SMOKE_COMPARE="$(cat "$dir/smoke")" -e IMAGE_ID="$image" -e IDLE_SECONDS="$(cat "$dir/idle")" --network none --init --hostname isolated --user "$(id -u):$(id -g)" -v "$dir:/test:ro" -w /test "$image" /usr/bin/python3 -B compare.py'
