#!/usr/bin/env bash
# Runs Linux-specific backend tests inside a Linux container (oven/bun +
# Xvfb), from macOS or any host with Docker:
#   - default: Linux-only unit/extended/integration tests (sys, /proc
#     sessions, gpupick LD_PRELOAD, display, real Xvfb GUI integration);
#   - LINUX_TEST_ALL=1: stage Linux test cores and run the full backend suite;
#   - arguments: forwarded to `bun test` (e.g. ../plugins/gui/machine/__tests__/pick.test.ts).
#
#   make test-linux
#   scripts/test-linux.sh ../plugins/gui/machine/__tests__/pick.test.ts
#   LINUX_TEST_ALL=1 scripts/test-linux.sh
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
# shellcheck source=scripts/load-env.sh
source "$root/scripts/load-env.sh"
load_repo_dotenv "$root"
SLUG=$(sed -n "s/^export const SLUG = '\(.*\)';$/\1/p" backend/shared/lib/brand.ts)

if [[ ! -d backend/node_modules ]]; then
  echo "backend/node_modules is missing; run 'make deps' or 'pnpm -C backend install'" >&2
  exit 1
fi
if [[ -z "${SKIP_NATIVE:-}" ]]; then
  plugin_natives=()
  while IFS= read -r id; do
    [[ -n "$id" ]] && plugin_natives+=("$id")
  done < <(bun -e 'import { readNativePlugins } from "./backend/scripts/native.ts"; for (const p of readNativePlugins()) console.log(p.id);')
  native/build.sh release gpupick gui-helper "$SLUG-holder" termcore native "${plugin_natives[@]+"${plugin_natives[@]}"}"
fi
if ! command -v docker >/dev/null 2>&1 || ! darch=$(docker info --format '{{.Architecture}}' 2>/dev/null); then
  echo "Docker is not available (make test-linux needs it)" >&2
  exit 1
fi
case "$darch" in
  x86_64 | amd64) target=bun-linux-x64-baseline; parch=amd64; cpu=x64 ;;
  aarch64 | arm64) target=bun-linux-arm64; parch=arm64; cpu=arm64 ;;
  *) echo "Docker on $darch: unsupported architecture" >&2; exit 1 ;;
esac

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/x" "$tmp/stage"
if command -v bun >/dev/null 2>&1; then
  (cd "$tmp/stage" && bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --target="$target" \
    "$root/e2e/fakes/xclient.ts" --outfile "$tmp/x/e2e-xclient" >/dev/null)
else
  # Keep the compiler in the test image on Docker-only hosts.
  docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -w /tmp \
    -v "$root/e2e/fakes:/src:ro" -v "$tmp/x:/out" oven/bun:1.4.5 \
    bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --target="$target" \
    /src/xclient.ts --outfile /out/e2e-xclient >/dev/null
fi

# Only packaged tests need a cross-built host on the read-only source mount.
# A path filter for the installer alone needs neither binary.
fixtures=()
all=${LINUX_TEST_ALL:-}
deploy=$all
quic=$all
for filter in "$@"; do
  if [[ "${INTEGRATION_TESTS:-}" == 1 && kernel/machines/transport/deploy.test.ts == *"${filter#./}"* ]]; then deploy=1; fi
  if [[ kernel/machines/transport/quic.test.ts == *"${filter#./}"* ]]; then quic=1; fi
done
if [[ "$deploy" == 1 ]]; then
  bun backend/scripts/build.ts --out "$tmp/x/deploy" --target "$target" --version test-deploy
  fixtures+=(-e DEPLOY_TEST_BIN=/x/deploy)
fi
if [[ "$quic" == 1 ]]; then
  bun backend/scripts/build.ts --out "$tmp/x/core" --target "$target" --version it --native dist/native
  fixtures+=(-e AGENT_TEST_BIN=/x/core)
fi
# TypeScript loads a platform-specific optional dependency. Keep Linux's
# install separate from the developer's node_modules on other platforms.
if [[ "$all" == 1 && ! -d "backend/node_modules/typescript/../@typescript/typescript-linux-$cpu" ]]; then
  cp backend/{package.json,pnpm-lock.yaml,pnpm-workspace.yaml} "$tmp/stage/"
  pnpm -C "$tmp/stage" install --frozen-lockfile --ignore-scripts --os linux --cpu "$cpu" --libc glibc
  fixtures+=(-v "$tmp/stage/node_modules:/w/backend/node_modules:ro")
fi

image="${SLUG}-linux-test"
docker build -q --label "${SLUG}.test-linux=1" -t "$image" - >/dev/null <<'EOF'
FROM node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS node
FROM oven/bun:1.4.5
RUN apt-get update && apt-get install -y --no-install-recommends xvfb git openssh-client ca-certificates curl procps python3 ripgrep \
  && rm -rf /var/lib/apt/lists/* \
  && useradd -m tester
# The Bun image's fallback named node is a symlink to Bun. Exercise both
# installed runtimes when testing the chat host's selection and startup.
COPY --from=node /usr/local/bin/node /usr/local/bin/node
EOF

user_args=(-u tester)
home_env=()
if [[ "$(uname -s)" == Linux && "$(id -u)" != 0 ]]; then
  user_args=(-u "$(id -u):$(id -g)")
  home_env=(-e HOME=/tmp/linux-test-home)
fi

runner=test
if [[ $# -gt 0 ]]; then
  tests=("$@")
elif [[ "$all" == 1 ]]; then
  runner=scripts/test-backend.ts
  tests=()
else
  tests=(
    machine/sys/sys.test.ts
    machine/sys/dirnames.test.ts
    machine/agents/sessions.test.ts
    machine/termcore/leaks.test.ts
    ../plugins/chat/machine/__tests__/groups.test.ts
    ../plugins/browser/machine/__tests__/machine.test.ts
    ../plugins/gui/machine/__tests__/pick.test.ts
    ../plugins/gui/machine/__tests__/display.test.ts
    ../plugins/gui/tests/integration/integration.test.ts
    ../plugins/search/machine/__tests__/machine.test.ts
    ../plugins/search/machine/__tests__/project.test.ts
  )
fi

echo "==> Linux container tests ($darch): ${tests[*]:-all backend tests}"
docker run --rm --init --label "${SLUG}.test-linux=1" \
  -v "$PWD:/w:ro" -v "$tmp/x:/x:ro" \
  "${fixtures[@]+"${fixtures[@]}"}" \
  --add-host=canon-box.localhost.:127.0.0.1 --add-host=hop1.localhost.:127.0.0.1 \
  -e GUI_LATENCY_TESTS="${GUI_LATENCY_TESTS:-}" \
  -e EXTENDED_TESTS="${EXTENDED_TESTS:-1}" \
  -e GUI_TEST_XCLIENT=/x/e2e-xclient \
  -e HOLDER_BIN="/w/dist/native/$SLUG-holder-linux-${parch}" \
  -e TERMCORE_BIN="/w/dist/native/termcore-linux-${parch}" \
  "${home_env[@]+"${home_env[@]}"}" "${user_args[@]}" \
  -w /w/backend "$image" \
  sh -c 'mkdir -p "${HOME:-/tmp}" && exec bun "$@"' -- "$runner" "${tests[@]+"${tests[@]}"}"
