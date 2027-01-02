#!/usr/bin/env bash
# Fetch and SHA-256 verify the pinned official SQLite amalgamation source
# directory for the standalone termcore binary. Prints the unpacked directory
# containing sqlite3.c and sqlite3.h.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
base=${NATIVE_TOOLCHAINS:-$root/.toolchains}
mkdir -p "$base"
base=$(cd "$base" && pwd)

ver=3550000
year=2026
sha=c3408626159420e3096ff78825648787eb92e3e1250ecbae1ea096cfeb1fd782
url="https://www.sqlite.org/${year}/sqlite-amalgamation-${ver}.zip"

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

dir="$base/sqlite"
archive="$dir/sqlite-amalgamation-${ver}.zip"
src="$dir/$ver"
mkdir -p "$dir"
if [[ ! -f "$src/sqlite3.c" || ! -f "$src/sqlite3.h" ]]; then
  tmp=$(mktemp -d "$dir/.build-XXXXXX")
  trap 'rm -rf "$tmp"' EXIT
  if [[ ! -f "$archive" || $(sha256 "$archive") != "$sha" ]]; then
    curl -fsSL --retry 3 --max-filesize $((16 << 20)) -o "$tmp/archive" "$url"
    got=$(sha256 "$tmp/archive")
    if [[ "$got" != "$sha" ]]; then
      echo "sqlite.sh: $url has sha256 $got, expected $sha" >&2
      exit 1
    fi
    mv "$tmp/archive" "$archive"
  fi
  mkdir "$tmp/x"
  unzip -q "$archive" -d "$tmp/x"
  top=$(find "$tmp/x" -mindepth 1 -maxdepth 1 -type d | head -n 1)
  stage="$tmp/$ver"
  mv "$top" "$stage"
  # Publish atomically so concurrent builds race safely.
  mv "$stage" "$dir/" 2>"$tmp/error" || [[ -f "$src/sqlite3.c" ]] || { cat "$tmp/error" >&2; exit 1; }
fi
if command -v cygpath >/dev/null 2>&1; then cygpath -m "$src"; else echo "$src"; fi
