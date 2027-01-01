#!/usr/bin/env bash
# Prints the bin directory of a pinned toolchain (zig or rust): the
# archives of toolchains.env, downloaded into ${NATIVE_TOOLCHAINS:-<repo>/.toolchains},
# checked by their SHA-256 before they are unpacked. Only the official archives
# give the pinned bytes (a packaged zig names its linker differently in every
# executable), so one on PATH is taken only with NATIVE_TOOLCHAIN_FROM_PATH=1
# and the same version, for builds whose digests nothing checks.
#
#   toolchain.sh zig
#   toolchain.sh rust [--all-targets | <target>...]
set -euo pipefail

tool=${1:?usage: toolchain.sh zig|rust [targets...]}
shift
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
if [[ "$os" == windows && ( "${PROCESSOR_ARCHITECTURE:-}" == ARM64 || "${PROCESSOR_ARCHITEW6432:-}" == ARM64 ) ]]; then
  arch=arm64
fi

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

fetch_and_unpack() { # url sha outdir
  local url=$1 sha=$2 outdir=$3
  local file="$outdir.archive"
  echo "toolchain.sh: fetching $url" >&2
  curl -sSfL --retry 3 --max-filesize $((512 << 20)) -o "$file" "$url"
  local got
  got=$(sha256_of "$file")
  if [[ "$got" != "$sha" ]]; then
    echo "toolchain.sh: $url has sha256 $got, expected $sha" >&2
    exit 1
  fi
  mkdir -p "$outdir"
  case "$url" in
    *.tar.xz) tar -xJf "$file" -C "$outdir" ;;
    *.tar.gz) tar -xzf "$file" -C "$outdir" ;;
    *.zip) unzip -q "$file" -d "$outdir" ;;
    *) echo "toolchain.sh: unknown archive format $url" >&2; exit 1 ;;
  esac
  rm -f "$file"
}

rust_target_key() { # triple or platform -> key in toolchains.env
  case "$1" in
    darwin-arm64 | aarch64-apple-darwin) echo darwin_arm64 ;;
    darwin-amd64 | x86_64-apple-darwin) echo darwin_amd64 ;;
    linux-amd64 | x86_64-unknown-linux-gnu) echo linux_amd64 ;;
    linux-arm64 | aarch64-unknown-linux-gnu) echo linux_arm64 ;;
    linux-amd64-musl | x86_64-unknown-linux-musl) echo linux_amd64_musl ;;
    linux-arm64-musl | aarch64-unknown-linux-musl) echo linux_arm64_musl ;;
    windows-amd64 | x86_64-pc-windows-gnu) echo windows_amd64 ;;
    windows-arm64 | aarch64-pc-windows-gnullvm) echo windows_arm64 ;;
    *) echo "toolchain.sh: unknown rust target $1" >&2; exit 2 ;;
  esac
}

rust_target_triple() { # key -> Rust target triple
  case "$1" in
    darwin_arm64) echo aarch64-apple-darwin ;;
    darwin_amd64) echo x86_64-apple-darwin ;;
    linux_amd64) echo x86_64-unknown-linux-gnu ;;
    linux_arm64) echo aarch64-unknown-linux-gnu ;;
    linux_amd64_musl) echo x86_64-unknown-linux-musl ;;
    linux_arm64_musl) echo aarch64-unknown-linux-musl ;;
    windows_amd64) echo x86_64-pc-windows-gnu ;;
    windows_arm64) echo aarch64-pc-windows-gnullvm ;;
    *) echo "toolchain.sh: unknown rust target key $1" >&2; exit 2 ;;
  esac
}

install_rust_component() { # prefix key dest
  local prefix=$1 key=$2 dest=$3
  local url_var="${prefix}_URL_${key}"
  local sha_var="${prefix}_SHA256_${key}"
  local url=${!url_var:-}
  local sha=${!sha_var:-}
  if [[ -z "$url" || -z "$sha" ]]; then
    echo "toolchain.sh: no pinned ${prefix} $RUST_VERSION for $key" >&2
    exit 1
  fi
  local unpack
  unpack=$(mktemp -d "$base/.fetch-XXXXXX")
  # Subshell ensures temp dir cleanup even on failure.
  (
    trap 'rm -rf "$unpack" "$unpack.archive"' EXIT
    fetch_and_unpack "$url" "$sha" "$unpack"
    local top comp d
    top=$(find "$unpack" -mindepth 1 -maxdepth 1 -type d | head -n 1)
    while IFS= read -r comp; do
      [[ -z "$comp" ]] && continue
      for d in bin lib libexec etc; do
        if [[ -d "$top/$comp/$d" ]]; then
          mkdir -p "$dest/$d"
          (cd "$top/$comp/$d" && tar -cf - .) | (cd "$dest/$d" && tar -xf -)
        fi
      done
    done < "$top/components"
  )
}

install_rust() {
  local want=$RUST_VERSION
  local host_key="${os}_${arch}"
  local host_triple
  host_triple=$(rust_target_triple "$host_key")
  local targets=("$host_triple")
  local arg
  for arg in "$@"; do
    if [[ "$arg" == "--all-targets" ]]; then
      targets=(
        aarch64-apple-darwin
        x86_64-apple-darwin
        x86_64-unknown-linux-gnu
        aarch64-unknown-linux-gnu
        x86_64-unknown-linux-musl
        aarch64-unknown-linux-musl
        x86_64-pc-windows-gnu
        aarch64-pc-windows-gnullvm
      )
    else
      local tk
      tk=$(rust_target_key "$arg")
      targets+=("$(rust_target_triple "$tk")")
    fi
  done

  if [[ "${NATIVE_TOOLCHAIN_FROM_PATH:-}" == 1 ]] \
    && command -v rustc >/dev/null 2>&1 \
    && command -v cargo >/dev/null 2>&1 \
    && [[ "$(rustc --version)" == "rustc $want "* ]]; then
    local sysroot all_present=1 t
    sysroot=$(rustc --print sysroot)
    for t in "${targets[@]}"; do
      [[ -d "$sysroot/lib/rustlib/$t/lib" ]] || { all_present=0; break; }
    done
    if ((all_present)); then
      dirname "$(command -v rustc)"
      return 0
    fi
  fi

  local base=${NATIVE_TOOLCHAINS:-$root/.toolchains}
  local dest="$base/rust-$want-$os-$arch"
  local bin="$dest/bin"
  local exe=rustc
  [[ "$os" == windows ]] && exe=rustc.exe

  mkdir -p "$base"
  if [[ ! -f "$dest/.host-ready" || ! -x "$bin/$exe" ]]; then
    local stage
    stage=$(mktemp -d "$base/.rust-stage-XXXXXX")
    trap 'rm -rf "$stage"' EXIT
    install_rust_component RUSTC "$host_key" "$stage"
    install_rust_component CARGO "$host_key" "$stage"
    install_rust_component CLIPPY "$host_key" "$stage"
    install_rust_component RUSTFMT "$host_key" "$stage"
    if [[ "$os" == windows ]]; then
      local mingw_url_var="RUST_MINGW_URL_${host_key}"
      if [[ -n "${!mingw_url_var:-}" ]]; then
        install_rust_component RUST_MINGW "$host_key" "$stage"
      fi
    fi
    install_rust_component RUST_STD "$host_key" "$stage"
    touch "$stage/lib/rustlib/$host_triple/.ready"
    touch "$stage/.host-ready"
    # Publish atomically so concurrent invocations race safely.
    if ! mv "$stage" "$dest" 2>/dev/null; then
      rm -rf "$stage"
      if [[ ! -f "$dest/.host-ready" ]]; then
        echo "toolchain.sh: failed to publish $dest" >&2
        exit 1
      fi
    fi
    trap - EXIT
  fi

  # Install any requested cross-compilation rust-std targets into the sysroot.
  local t tk
  for t in "${targets[@]}"; do
    [[ -f "$dest/lib/rustlib/$t/.ready" ]] && continue
    tk=$(rust_target_key "$t")
    local tstage
    tstage=$(mktemp -d "$base/.rust-std-XXXXXX")
    trap 'rm -rf "$tstage"' EXIT
    install_rust_component RUST_STD "$tk" "$tstage"
    touch "$tstage/lib/rustlib/$t/.ready"
    mkdir -p "$dest/lib/rustlib"
    if ! mv "$tstage/lib/rustlib/$t" "$dest/lib/rustlib/$t" 2>/dev/null; then
      rm -rf "$tstage"
      if [[ ! -f "$dest/lib/rustlib/$t/.ready" ]]; then
        echo "toolchain.sh: failed to publish rust-std for $t" >&2
        exit 1
      fi
    else
      rm -rf "$tstage"
    fi
    trap - EXIT
  done

  if [[ -n "${GITHUB_PATH:-}" ]]; then echo "$bin" >> "$GITHUB_PATH"; fi
  echo "$bin"
}

if [[ "$tool" == rust ]]; then
  install_rust "$@"
  exit 0
fi

case "$tool" in
  zig)
    want=$ZIG_VERSION
    have() { command -v zig >/dev/null 2>&1 && [[ "$(zig version)" == "$want" ]]; }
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
exe=$tool
[[ "$os" == windows ]] && exe="$tool.exe"
if [[ ! -x "$bin/$exe" ]]; then
  mkdir -p "$base"
  tmp=$(mktemp -d "$base/.fetch-XXXXXX")
  trap 'rm -rf "$tmp" "$tmp/x.archive"' EXIT
  fetch_and_unpack "$url" "$sha" "$tmp/x"
  # Each archive holds one top-level directory.
  top=$(find "$tmp/x" -mindepth 1 -maxdepth 1 -type d | head -n 1)
  if ! mv "$top" "$dest" 2>/dev/null; then
    [[ -x "$bin/$exe" ]] || { echo "toolchain.sh: failed to publish $dest" >&2; exit 1; }
  fi
fi
if [[ -n "${GITHUB_PATH:-}" ]]; then echo "$bin" >> "$GITHUB_PATH"; fi
echo "$bin"
