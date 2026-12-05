#!/usr/bin/env bash
# Writes licenses/native-go/: the license and notice files of every module
# native/go.mod requires (the QUIC and WebRTC helpers link them), one
# directory per module, and MODULES, "<path> <version>" per line, which
# backend/scripts/native.ts --check compares with go.mod. scripts/notices.sh
# copies them into THIRD_PARTY_NOTICES.md without needing Go.
#
#   native/scripts/go-notices.sh           regenerate
#   native/scripts/go-notices.sh --check   fail if it is out of date
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
dest="$root/licenses/native-go"

export PATH="$("$here/toolchain.sh" go):$PATH"
export GOTOOLCHAIN=local GOFLAGS=-mod=readonly
tc=${NATIVE_TOOLCHAINS:-$root/.toolchains}
export GOMODCACHE="${GOMODCACHE:-$tc/go-mod}"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
out="$tmp/native-go"
mkdir -p "$out"

reqs=$(cd "$root/native" && go list -m -f '{{if not .Main}}{{.Path}} {{.Version}}{{end}}' all | sort)
# Only the modules go.mod names: `all` also lists those of tests of
# dependencies, which nothing links.
named=$(awk '/^require \(/{b=1;next} b&&/^\)/{b=0} b&&NF{print $1" "$2} /^require [^(]/{print $2" "$3}' "$root/native/go.mod" | sort)
comm -12 <(echo "$reqs") <(echo "$named") > "$out/MODULES"

while read -r path version; do
  [[ -z "$path" ]] && continue
  dir=$(cd "$root/native" && go mod download -json "$path@$version" | sed -n 's/^[[:space:]]*"Dir": "\(.*\)",$/\1/p')
  mkdir -p "$out/$path"
  found=0
  for f in "$dir"/LICENSE* "$dir"/LICENCE* "$dir"/COPYING* "$dir"/NOTICE* "$dir"/PATENTS*; do
    [[ -f "$f" ]] || continue
    cp "$f" "$out/$path/$(basename "$f")"
    chmod 0644 "$out/$path/$(basename "$f")"
    found=1
  done
  if [[ $found == 0 ]]; then
    echo "go-notices.sh: $path@$version has no license file" >&2
    exit 1
  fi
done < "$out/MODULES"

if [[ "${1:-}" == "--check" ]]; then
  if ! diff -r "$out" "$dest" > /dev/null 2>&1; then
    echo "licenses/native-go is out of date; run native/scripts/go-notices.sh" >&2
    exit 1
  fi
  exit 0
fi
rm -rf "$dest"
mkdir -p "$(dirname "$dest")"
cp -R "$out" "$dest"
echo "wrote $dest"
