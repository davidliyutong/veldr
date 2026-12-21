#!/usr/bin/env bash
# Source-mode development for the Electron desktop app (`make dev-desktop`):
#   - Hub runs directly from TypeScript source with `bun` on an isolated
#     development instance (`dev` by default, never `desktop`) and restarts
#     automatically when backend source files change while keeping windows open.
#   - Renderer static assets are proxied by the Electron main process behind
#     https://<slug>.localhost to a loopback Vite dev server, preserving HMR.
#   - Enables Chromium's CDP debug port on a random loopback port
#     (`--remote-debugging-port=0`, bound strictly to 127.0.0.1) for Playwright
#     connectOverCDP inspection unless DEV_CDP=0.
#
# For the previous full Stage 1 compiled build flow, run `make dev-desktop-build`
# (`scripts/desktop.sh dev`).
set -euo pipefail
cd "$(dirname "$0")/.."

slug=$(sed -n "s/^export const SLUG = '\(.*\)';$/\1/p" backend/shared/lib/brand.ts)
env_prefix=$(node -p "'${slug}'.toUpperCase().replaceAll('-', '_') + '_'")
host_plat=$(scripts/platform.sh)

bun_bin_var="${env_prefix}BUN_BIN"
bun_bin="${!bun_bin_var:-${BUN_BIN:-$(command -v bun || true)}}"
if [[ -z "$bun_bin" ]]; then
  echo "bun is required for source-mode desktop development (install bun or set ${bun_bin_var})" >&2
  exit 1
fi

if [[ "${SKIP_SHELL_BUILD:-}" != 1 ]]; then
  pnpm -C desktop build
fi

electron_bin=$(node -e "
  const { createRequire } = require('node:module');
  const req = createRequire(require('node:path').resolve('desktop/package.json'));
  const bin = req('electron');
  if (typeof bin !== 'string') process.exit(1);
  console.log(bin);
")
if [[ -z "$electron_bin" || ! -x "$electron_bin" ]]; then
  echo "Electron binary not found; run 'pnpm -C desktop install'" >&2
  exit 1
fi

if [[ -n "${VITE_PORT:-}" ]]; then
  if [[ ! "$VITE_PORT" =~ ^[0-9]+$ ]] || (( VITE_PORT < 1 || VITE_PORT > 65535 )); then
    echo "VITE_PORT must be an integer between 1 and 65535 (got: $VITE_PORT)" >&2
    exit 2
  fi
  vite_port=$VITE_PORT
else
  vite_port=$(node -e "
    const net = require('node:net');
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      console.log(s.address().port);
      s.close();
    });
  ")
fi

vite_url="http://127.0.0.1:${vite_port}"
vite_pid=""
electron_pid=""
cleaned=0

stop_proc() {
  local pid=$1
  [[ -n "$pid" ]] || return 0
  kill -0 "$pid" 2>/dev/null || return 0
  kill "$pid" 2>/dev/null || true
  for _ in $(seq 30); do
    kill -0 "$pid" 2>/dev/null || return 0
    sleep 0.1
  done
  kill -9 "$pid" 2>/dev/null || true
}

cleanup() {
  [[ "$cleaned" == 0 ]] || return 0
  cleaned=1
  stop_proc "$electron_pid"
  stop_proc "$vite_pid"
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM

echo "==> starting Vite dev server on ${vite_url}"
(cd renderer && exec env VITE_DESKTOP_HMR_PORT="$vite_port" ./node_modules/.bin/vite) &
vite_pid=$!

ready=0
for _ in $(seq 150); do
  if ! kill -0 "$vite_pid" 2>/dev/null; then
    echo "Vite dev server exited before becoming ready" >&2
    exit 1
  fi
  if node -e "
    fetch('${vite_url}/@vite/client', { signal: AbortSignal.timeout(500) })
      .then((r) => process.exit(r.ok ? 0 : 1))
      .catch(() => process.exit(1));
  "; then
    ready=1
    break
  fi
  sleep 0.2
done
if [[ "$ready" != 1 ]]; then
  echo "Vite dev server did not become ready on ${vite_url} within 30s" >&2
  exit 1
fi

dev_var="${env_prefix}DESKTOP_DEV"
hub_source_var="${env_prefix}DEV_HUB_SOURCE"
vite_url_var="${env_prefix}DEV_VITE_URL"
agent_dir_var="${env_prefix}AGENT_DIR"
ai_runtime_var="${env_prefix}AI_RUNTIME_DIR"
rtc_bin_var="${env_prefix}RTC_BIN"

export "${dev_var}=${!dev_var:-dev}"
export "${hub_source_var}=1"
export "${bun_bin_var}=${bun_bin}"
export "${vite_url_var}=${vite_url}"

if [[ -z "${!agent_dir_var:-}" && -d "$PWD/dist/release" ]]; then
  export "${agent_dir_var}=$PWD/dist/release"
fi
if [[ -z "${!ai_runtime_var:-}" ]]; then
  for d in "dist/ai-runtime-${host_plat}" "dist/ai-runtime" "dist/deps/ai-runtime/${host_plat}"; do
    if [[ -d "$d" ]]; then
      export "${ai_runtime_var}=$PWD/$d"
      break
    fi
  done
fi
if [[ -z "${!rtc_bin_var:-}" ]]; then
  rtc_ext=""
  case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*) rtc_ext=".exe" ;;
  esac
  rtc_os=$(uname -s | tr '[:upper:]' '[:lower:]')
  case "$rtc_os" in mingw* | msys* | cygwin*) rtc_os=windows ;; esac
  rtc_arch=$(uname -m)
  case "$rtc_arch" in x86_64) rtc_arch=amd64 ;; aarch64) rtc_arch=arm64 ;; esac
  rtc_candidate="$PWD/dist/native/rtc-${rtc_os}-${rtc_arch}${rtc_ext}"
  if [[ -x "$rtc_candidate" || ( -n "$rtc_ext" && -f "$rtc_candidate" ) ]]; then
    export "${rtc_bin_var}=$rtc_candidate"
  fi
fi

electron_args=()
has_cdp=0
for arg in "$@"; do
  case "$arg" in
    --remote-debugging-port|--remote-debugging-port=*) has_cdp=1 ;;
  esac
done
if [[ "${DEV_CDP:-1}" != 0 && "$has_cdp" == 0 ]]; then
  electron_args+=(--remote-debugging-port=0)
fi
if (( $# > 0 )); then
  electron_args+=("$@")
fi

echo "==> launching Electron (instance=${!dev_var}, hub=bun source, vite=${vite_url})"
"$electron_bin" desktop ${electron_args[@]+"${electron_args[@]}"} &
electron_pid=$!
status=0
wait "$electron_pid" || status=$?
electron_pid=""
exit "$status"
