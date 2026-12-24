#!/usr/bin/env bash
# Package each hub with its license notices, including those of the
# herdr-core the hub embeds (backend/scripts/fetch-hc.ts), into
# dist/release/<slug>-<platform>.tar.gz, and dist/release/SHA256SUMS: the
# archives' digests and those of the executables in them
# (<slug>-<platform>/<slug>, which a hub checks its machines' builds
# against, as the archives are also what machines download).
set -euo pipefail
cd "$(dirname "$0")/.."
SLUG=$(sed -n "s/^export const SLUG = '\(.*\)';$/\1/p" backend/shared/lib/brand.ts)
HC_VERSION=$(bun backend/scripts/fetch-hc.ts --version)
test -n "$HC_VERSION"
TARGETS=${TARGETS:-"$(scripts/platform.sh --slash)"}
# shellcheck disable=SC2086
bun backend/scripts/targets.ts --check $TARGETS
# Portable SHA-256 command (Linux coreutils sha256sum, macOS shasum).
sha256_cmd() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$@"
  else
    shasum -a 256 "$@"
  fi
}
# macOS provenance and AppleDouble sidecars belong to the build host.
archive_tar=(tar)
if [[ "$(uname -s)" == Darwin ]]; then
  archive_tar+=(--no-xattrs --no-mac-metadata)
fi
mkdir -p dist/packages dist/release
# What an earlier build left: SHA256SUMS lists the archives of this one only.
rm -f dist/release/*.tar.gz dist/release/*.gz dist/release/*.zip dist/release/SHA256SUMS
packaged=
for p in $TARGETS; do
  # Windows ships only in the desktop app.
  [[ "$p" == windows/amd64 ]] && continue
  packaged=1
  os=${p%/*}; arch=${p#*/}
  name=${SLUG}-${os}-${arch}
  dir=dist/packages/$name
  test -f "dist/$name"
  test -f dist/hc/licenses/LICENSE
  test -f dist/hc/licenses/THIRD-PARTY-NOTICES
  rm -rf "$dir"
  mkdir -p "$dir/licenses/herdr-core" "$dir/licenses/herdr-detect" "$dir/licenses/encoder"
  cp "dist/$name" "$dir/$SLUG"
  cp LICENSE THIRD_PARTY_NOTICES.md "$dir/"
  cp dist/hc/licenses/LICENSE dist/hc/licenses/THIRD-PARTY-NOTICES "$dir/licenses/herdr-core/"
  cp licenses/herdr-detect/* "$dir/licenses/herdr-detect/"
  cp dist/deps/licenses/encoder/* "$dir/licenses/encoder/"
  cat > "$dir/README.txt" <<EOF
$SLUG release for $p

$SLUG contains the unmodified herdr-core $HC_VERSION executable of its
platform (https://github.com/herdrdev/herdr-core, Apache-2.0) and the core
Rust N-API transport addon built from native/rust (THIRD_PARTY_NOTICES.md).

Licenses: LICENSE, THIRD_PARTY_NOTICES.md, licenses/herdr-core/,
licenses/herdr-detect/, licenses/encoder/.
EOF
  COPYFILE_DISABLE=1 "${archive_tar[@]}" -C dist/packages -czf "dist/release/$name.tar.gz" "$name"
  echo "    dist/release/$name.tar.gz"
done
# Optional Hub-only local AI runtime archives (never bundled into SSH machine archives).
AI_RUNTIME_ARCHIVES=${AI_RUNTIME_ARCHIVES:-dist/deps/ai-runtime-archives}
AI_RUNTIME_STAGE=${AI_RUNTIME_STAGE:-dist/deps/ai-runtime}
if [[ -d "$AI_RUNTIME_ARCHIVES" || -d "$AI_RUNTIME_STAGE" ]]; then
  for plat in darwin-arm64 darwin-amd64 linux-amd64 linux-arm64 windows-amd64; do
    ext=tar.gz
    [[ "$plat" == windows-* ]] && ext=zip
    dest="dist/release/${SLUG}-ai-runtime-${plat}.${ext}"
    if [[ -f "$AI_RUNTIME_ARCHIVES/${SLUG}-ai-runtime-${plat}.${ext}" ]]; then
      cp "$AI_RUNTIME_ARCHIVES/${SLUG}-ai-runtime-${plat}.${ext}" "$dest"
      echo "    $dest"
      continue
    fi
    src="$AI_RUNTIME_STAGE/$plat"
    [[ -d "$src" ]] || continue
    if [[ "$plat" == windows-* ]]; then
      if command -v zip >/dev/null 2>&1; then
        (cd "$src" && zip -qr "$OLDPWD/$dest" .)
        echo "    $dest"
      fi
    else
      COPYFILE_DISABLE=1 "${archive_tar[@]}" -C "$src" -czf "$dest" .
      echo "    $dest"
    fi
  done
fi

# The archives (including optional Hub-only ai-runtime archives) and the
# executables inside the main platform archives.
[[ -z "$packaged" ]] || (cd dist/release && {
  shopt -s nullglob
  files=(./*.tar.gz ./*.zip)
  (( ${#files[@]} == 0 )) || sha256_cmd "${files[@]}" | sed 's| \./| |'
  for a in *.tar.gz; do
    case "$a" in
      "${SLUG}-ai-runtime-"*.tar.gz) continue ;;
    esac
    n=${a%.tar.gz}
    s=$(tar -xzf "$a" -O "$n/$SLUG" | sha256_cmd | cut -d' ' -f1)
    echo "$s  $n/$SLUG"
  done
} > SHA256SUMS)
