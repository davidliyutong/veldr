#!/bin/sh
# Shared Linux payload build for gui and machine-node. Only machine-node
# exercises the legacy terminal core.
set -eu
here=$1
kind=${here##*/}
root=$(cd "$here/../../../.." && pwd)
cd "$root"
archs=${MATRIX_ARCHS:-"amd64 arm64"}
set --
for a in $archs; do
  case $a in
    amd64|x64|x86_64) set -- "$@" linux/amd64 ;;
    arm64|aarch64) set -- "$@" linux/arm64 ;;
    *) echo "unsupported arch: $a" >&2; exit 1 ;;
  esac
done
[ "$#" -gt 0 ] || { echo "no architectures selected" >&2; exit 1; }

slug=$(bun -e "import { SLUG } from './backend/shared/lib/brand.ts'; console.log(SLUG)")
bun backend/scripts/fetch-deps.ts --only encoder,vt
if [ -z "${SKIP_NATIVE:-}" ]; then
  plugin_natives=$(bun -e 'import { readNativePlugins } from "./backend/scripts/native.ts"; console.log(readNativePlugins().map((p) => p.id).join(" "));')
  # shellcheck disable=SC2086
  native/build.sh release "$slug-holder" termcore gui-helper gpupick native $plugin_natives
fi
rm -rf "$here/exe"
mkdir -p "$here/exe"
hc_dir=
if [ "$kind" = machine-node ]; then
  hc_dir=$(mktemp -d)
  trap 'rm -rf "$hc_dir"' EXIT
  bun backend/scripts/fetch-hc.ts --out "$hc_dir" "$@"
else
  rm -rf "$here/bin" "$here/enc"
  mkdir -p "$here/bin" "$here/enc"
  bun build e2e/fakes/xclient.ts --target=bun --outfile "$here/bin/xclient.js"
fi
bun build "$here/driver.ts" --target=bun --outdir "$here" --asset-naming 'exe/[name].[ext]'
bun -p 'require("./backend/shared/lib/brand.ts").env("NATIVE_ADDON")' > "$here/exe/addon-var"
for platform do
  arch=${platform#linux/}
  if [ "$kind" = gui ]; then cp "dist/deps/encoder/encoder-linux-$arch.gz" "$here/enc/"; fi
  for key in "linux-$arch" "linux-$arch-musl"; do
    target=$(bun backend/scripts/targets.ts "$key")
    bun backend/scripts/build.ts --out "$here/exe/$slug-$key" --target "${target:?missing Bun target}" --version matrix --hc "$hc_dir" \
      --encoder dist/deps/encoder --native "${NATIVE_OUT:-dist/native}"
    [ -x "$here/exe/$slug-$key" ]
    # The test client needs its own runtime and addon. Do not rely on a
    # product executable accepting a JS program as an argument.
    bun build --compile --target "$target" --outfile "$here/exe/driver-${key#linux-}" "$here/driver.ts"
    cp "${NATIVE_OUT:-dist/native}/native-$key.node" "$here/exe/driver-${key#linux-}.node"
  done
done
echo "built $here ($archs)"
