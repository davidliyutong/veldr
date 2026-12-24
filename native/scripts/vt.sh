#!/usr/bin/env bash
# Fetch the pinned Ghostty source tree (--source-only) or build the browser
# WebAssembly module from the same Ghostty revision. Snapshot format versions
# are independent of the public C ABI.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
target=${1:?usage: vt.sh --source-only|<zig-target>}
base=${NATIVE_TOOLCHAINS:-$root/.toolchains}
mkdir -p "$base"
base=$(cd "$base" && pwd)
# Pin source and both version strings. Otherwise upstream's build looks
# up the enclosing checkout's git hash and embeds it in the library.
rev=cf5519b22f910ddc7885d2ef62deb94d38d43f22
sha=481e3bc74e5711203f07fd1f5c0684c674cf22691738db6dca8f46dce7e39409
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
dir="$base/ghostty-vt"
archive="$dir/$rev.tar.gz"
src="$dir/$rev"
if [[ "$target" == wasm32-freestanding ]]; then
  src+="-$(sha256 "$root/native/vt/replica.zig")"
fi
mkdir -p "$dir"
if [[ ! -d "$src" ]]; then
  tmp=$(mktemp -d "$dir/.build-XXXXXX")
  trap 'rm -rf "$tmp"' EXIT
  if [[ ! -f "$archive" || $(sha256 "$archive") != "$sha" ]]; then
    curl -fsSL --retry 3 --max-filesize $((64 << 20)) -o "$tmp/archive" "https://codeload.github.com/ghostty-org/ghostty/tar.gz/$rev"
    [[ $(sha256 "$tmp/archive") == "$sha" ]] || { echo "Ghostty source digest mismatch" >&2; exit 1; }
    mv "$tmp/archive" "$archive"
  fi
  stage="$tmp/${src##*/}"
  mkdir "$stage"
  tar -xzf "$archive" -C "$stage" --strip-components=1
  if [[ "$target" == wasm32-freestanding ]]; then
    cp "$root/native/vt/replica.zig" "$stage/src/replica.zig"
    printf '\ncomptime { _ = @import("replica.zig"); }\n' >> "$stage/src/lib_vt.zig"
  fi
  # Publish the whole tree once, including when test suites build concurrently.
  mv "$stage" "$dir/" 2>"$tmp/error" || [[ -d "$src" ]] || { cat "$tmp/error" >&2; exit 1; }
fi
if [[ "$target" == --source-only ]]; then
  if command -v cygpath >/dev/null; then cygpath -m "$src"; else echo "$src"; fi
  exit 0
fi
zigbin=$("$here/toolchain.sh" zig)
export PATH="$(cd "$zigbin" && pwd):$PATH"
export ZIG_GLOBAL_CACHE_DIR="${ZIG_GLOBAL_CACHE_DIR:-$base/zig-cache}"
export ZIG_LOCAL_CACHE_DIR="$base/ghostty-vt/cache"
prefix="$src/out/$target"
features=-all,+snapshot
if [[ "$target" == wasm32-freestanding ]]; then
  features+=,+render-state,+input-encode,+selection,+color,+formatter,+search,+grid-introspection
fi
# Zig verifies the package hashes in the upstream build.zig.zon.
(cd "$src" && zig build -Demit-lib-vt -Dtarget="$target" -Doptimize=ReleaseSmall -Dsimd=false \
  "-Dversion-string=1.4.1-dev+${rev:0:8}" "-Dlib-version-string=1.1.0-dev+${rev:0:8}" \
  "-Dvt-features=$features" --prefix "$prefix") >&2
if command -v cygpath >/dev/null; then cygpath -m "$prefix"; else echo "$prefix"; fi
