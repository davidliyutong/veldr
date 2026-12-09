#!/usr/bin/env bash
# Prints the bin directory of a pinned toolchain (zig or go): the archive of
# toolchains.env, downloaded into ${NATIVE_TOOLCHAINS:-<repo>/.toolchains},
# checked by its SHA-256 before it is unpacked. Only the official archives
# give the pinned bytes (a packaged zig names its linker differently in every
# executable), so one on PATH is taken only with NATIVE_TOOLCHAIN_FROM_PATH=1
# and the same version, for builds whose digests nothing checks.
set -euo pipefail

tool=${1:?usage: toolchain.sh zig|go}
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
# shellcheck source=toolchains.env
source "$here/toolchains.env"

case "$(uname -s)" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  MINGW* | MSYS* | CYGWIN*) os=windows ;;
  *) echo "toolchain.sh: unsupported host $(uname -s)" >&2; exit 1 ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) arch=amd64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) echo "toolchain.sh: unsupported architecture $(uname -m)" >&2; exit 1 ;;
esac

case "$tool" in
  zig)
    want=$ZIG_VERSION
    have() { command -v zig >/dev/null 2>&1 && [[ "$(zig version)" == "$want" ]]; }
    ;;
  go)
    want=$GO_VERSION
    have() { command -v go >/dev/null 2>&1 && [[ "$(GOTOOLCHAIN=local go env GOVERSION)" == "go$want" ]]; }
    ;;
  *) echo "toolchain.sh: unknown tool $tool" >&2; exit 2 ;;
esac
upper=$(printf '%s' "$tool" | tr '[:lower:]' '[:upper:]')

if [[ "${NATIVE_TOOLCHAIN_FROM_PATH:-}" == 1 ]] && have; then
  dirname "$(command -v "$tool")"
  exit 0
fi

url_var="${upper}_URL_${os}_${arch}"
sha_var="${upper}_SHA256_${os}_${arch}"
url=${!url_var:-}
sha=${!sha_var:-}
if [[ -z "$url" || -z "$sha" ]]; then
  echo "toolchain.sh: no pinned $tool $want for $os-$arch" >&2
  exit 1
fi

base=${NATIVE_TOOLCHAINS:-$root/.toolchains}
dest="$base/$tool-$want-$os-$arch"
bin="$dest"
[[ "$tool" == go ]] && bin="$dest/bin"
exe=$tool
[[ "$os" == windows ]] && exe="$tool.exe"
if [[ ! -x "$bin/$exe" ]]; then
  mkdir -p "$base"
  tmp=$(mktemp -d "$base/.fetch-XXXXXX")
  trap 'rm -rf "$tmp"' EXIT
  file="$tmp/archive"
  echo "toolchain.sh: fetching $url" >&2
  curl -sSfL --max-filesize $((512 << 20)) -o "$file" "$url"
  if command -v sha256sum >/dev/null 2>&1; then got=$(sha256sum "$file" | awk '{print $1}'); else got=$(shasum -a 256 "$file" | awk '{print $1}'); fi
  if [[ "$got" != "$sha" ]]; then
    echo "toolchain.sh: $url has sha256 $got, expected $sha" >&2
    exit 1
  fi
  mkdir -p "$tmp/x"
  case "$url" in
    *.tar.xz) tar -xJf "$file" -C "$tmp/x" ;;
    *.tar.gz) tar -xzf "$file" -C "$tmp/x" ;;
    *.zip) unzip -q "$file" -d "$tmp/x" ;;
  esac
  # Each archive holds one top-level directory.
  top=$(find "$tmp/x" -mindepth 1 -maxdepth 1 -type d | head -n 1)
  rm -rf "$dest"
  mv "$top" "$dest"
fi
if [[ -n "${GITHUB_PATH:-}" ]]; then echo "$bin" >> "$GITHUB_PATH"; fi
echo "$bin"
