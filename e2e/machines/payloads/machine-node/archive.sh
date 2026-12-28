#!/usr/bin/env bash
# Exercise the actual archive on the glibc Linux builder before upload.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
cd "$here/../../../.."
key=$(scripts/platform.sh)
[[ "$key" == linux-* ]] && getconf GNU_LIBC_VERSION >/dev/null || exit 2
slug=$(bun -e "import { SLUG } from './backend/shared/lib/brand.ts'; console.log(SLUG)")
name=$slug-$key
archive=$name.tar.gz
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/exe"
cp "$here/run.sh" "$work/"
bun build "$here/driver.ts" --target=bun --outdir "$work"
driver=exe/driver-${key#linux-}
cp "$(command -v bun)" "$work/$driver"
cp "dist/native/native-$key.node" "$work/$driver.node"
bun -p 'require("./backend/shared/lib/brand.ts").env("NATIVE_ADDON")' > "$work/exe/addon-var"
release=$PWD/dist/release
cd "$work"
verify_member() {
  awk -v path="$1" '$2 == path' "$release/SHA256SUMS" | sha256sum -c -
}
ln -s "$release/$archive" .
verify_member "$archive"
tar -xzf "$archive" "$name/$slug"
verify_member "$name/$slug"
mv "$name/$slug" "exe/$name"
sh run.sh
env "$(cat exe/addon-var)=$PWD/$driver.node" bun --no-env-file --no-install --config=/dev/null ./driver.js --transition "$PWD/exe/$name"
