#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
SRC="$SCRIPT_DIR/pty-holder.c"

CFLAGS=(-std=c11 -O2 -Wall -Wextra -Werror)

usage() {
  cat <<'EOF'
Usage:
  ./native/pty-holder/build.sh host [outpath]
      Compile pty-holder for the current POSIX host using ${CC:-cc}.
      Default outpath: dist/pty-holder/pty-holder

  ./native/pty-holder/build.sh release [outdir]
      Cross-compile pty-holder for all 6 POSIX targets using `zig cc`:
        darwin-arm64, darwin-amd64,
        linux-amd64, linux-arm64,
        linux-amd64-musl, linux-arm64-musl
      Default outdir: dist/pty-holder
EOF
}

build_host() {
  local out="${1:-$REPO_ROOT/dist/pty-holder/pty-holder}"
  local cc="${CC:-cc}"
  local os
  os="$(uname -s)"

  local ldflags=()
  case "$os" in
    Linux)
      ldflags=(-s -lutil)
      ;;
    Darwin)
      ldflags=()
      ;;
    FreeBSD|OpenBSD|NetBSD)
      ldflags=(-s -lutil)
      ;;
    *)
      echo "pty-holder: unsupported host OS: $os" >&2
      exit 1
      ;;
  esac

  mkdir -p "$(dirname "$out")"
  "$cc" "${CFLAGS[@]}" -o "$out" "$SRC" "${ldflags[@]}"
  chmod 0755 "$out"
}

build_release() {
  local outdir="${1:-$REPO_ROOT/dist/pty-holder}"
  if ! command -v zig >/dev/null 2>&1; then
    echo "pty-holder: 'zig' is required for release cross-compilation (zig cc)" >&2
    exit 1
  fi

  local macos_sdk="${MACOS_SDK:-}"
  if [[ -z "$macos_sdk" && "$(uname -s)" == "Darwin" ]] && command -v xcrun >/dev/null 2>&1; then
    macos_sdk="$(xcrun --show-sdk-path 2>/dev/null || true)"
  fi

  mkdir -p "$outdir"

  local targets=(
    "darwin-arm64:aarch64-macos:darwin"
    "darwin-amd64:x86_64-macos:darwin"
    "linux-amd64:x86_64-linux-gnu.2.17:linux-gnu"
    "linux-arm64:aarch64-linux-gnu.2.17:linux-gnu"
    "linux-amd64-musl:x86_64-linux-musl:linux-musl"
    "linux-arm64-musl:aarch64-linux-musl:linux-musl"
  )

  for entry in "${targets[@]}"; do
    IFS=':' read -r name zig_target kind <<< "$entry"
    local out="$outdir/pty-holder-$name"
    local extra_flags=()
    case "$kind" in
      darwin)
        if [[ -z "$macos_sdk" ]]; then
          echo "pty-holder: set MACOS_SDK=/path/to/MacOSX.sdk to cross-compile $name on $(uname -s)" >&2
          exit 1
        fi
        extra_flags=(--sysroot "$macos_sdk" -isystem "$macos_sdk/usr/include")
        ;;
      linux-gnu)
        extra_flags=(-s -lutil)
        ;;
      linux-musl)
        extra_flags=(-Os -s -static)
        ;;
    esac
    echo "==> building pty-holder-$name ($zig_target)"
    zig cc -target "$zig_target" "${CFLAGS[@]}" "${extra_flags[@]}" -o "$out" "$SRC"
    chmod 0755 "$out"
  done
}

cmd="${1:-}"
case "$cmd" in
  host)
    build_host "${2:-}"
    ;;
  release)
    build_release "${2:-}"
    ;;
  -h|--help|"")
    usage
    [[ -n "$cmd" ]] && exit 0 || exit 2
    ;;
  *)
    echo "pty-holder: unknown command: $cmd" >&2
    usage >&2
    exit 2
    ;;
esac
