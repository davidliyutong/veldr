#!/usr/bin/env bash
# Writes licenses/native-rust/: the license and notice files of every
# third-party crate native/rust/Cargo.lock resolves from crates.io, one
# directory per "<name>-<version>", and CRATES, "<name> <version>" per line,
# which backend/scripts/native.ts --check compares with Cargo.lock.
# scripts/notices.sh copies them into THIRD_PARTY_NOTICES.md without needing
# Rust.
#
#   native/scripts/rust-notices.sh           regenerate
#   native/scripts/rust-notices.sh --check   fail if it is out of date
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
dest="$root/licenses/native-rust"

rust_bin=$("$here/toolchain.sh" rust)
export PATH="$rust_bin:$PATH"
export RUSTC="$rust_bin/rustc"
export CARGO="$rust_bin/cargo"
unset RUSTUP_TOOLCHAIN RUSTUP_HOME
tc=${NATIVE_TOOLCHAINS:-$root/.toolchains}
export CARGO_HOME="${CARGO_HOME:-$tc/cargo-home}"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
out="$tmp/native-rust"
mkdir -p "$out"

# Collect native/rust plus every plugin native Rust crate declared in
# spec/generated/registry.json (auto-discovered by `make tokens`).
manifests=("$root/native/rust/Cargo.toml")
reg="$root/spec/generated/registry.json"
if [[ -f "$reg" ]]; then
  while IFS= read -r rel; do
    [[ -n "$rel" ]] && manifests+=("$root/$rel/Cargo.toml")
  done < <(python3 - "$reg" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    doc = json.load(fh)
for item in doc.get("nativePlugins") or []:
    print(item["rust"])
PY
  )
fi

meta_files=()
idx=0
for manifest in "${manifests[@]}"; do
  # Ensure every locked crate is unpacked in CARGO_HOME before inspecting licenses.
  cargo fetch --manifest-path "$manifest" --locked >/dev/null
  meta_json="$tmp/metadata-$idx.json"
  cargo metadata --manifest-path "$manifest" --locked --format-version 1 > "$meta_json"
  meta_files+=("$meta_json")
  idx=$((idx + 1))
done

python3 - "$out" "${meta_files[@]}" <<'PY'
import glob
import json
import os
import re
import sys

out_dir, meta_paths = sys.argv[1], sys.argv[2:]

crates = []
seen = set()
for meta_path in meta_paths:
    with open(meta_path, "r", encoding="utf-8") as fh:
        meta = json.load(fh)
    for pkg in meta.get("packages", []):
        source = pkg.get("source") or ""
        if not source.startswith("registry+"):
            continue
        name = pkg["name"]
        version = pkg["version"]
        key = (name, version)
        if key in seen:
            continue
        seen.add(key)
        crates.append((name, version, pkg))

crates.sort(key=lambda item: (item[0], item[1]))

with open(os.path.join(out_dir, "CRATES"), "w", encoding="utf-8") as fh:
    for name, version, _ in crates:
        fh.write(f"{name} {version}\n")

patterns = ("LICENSE*", "LICENCE*", "COPYING*", "NOTICE*", "PATENTS*")
for name, version, pkg in crates:
    pkg_dir = os.path.dirname(pkg["manifest_path"])
    crate_out = os.path.join(out_dir, f"{name}-{version}")
    os.makedirs(crate_out, exist_ok=True)
    found = []
    for pat in patterns:
        for match in sorted(glob.glob(os.path.join(pkg_dir, pat))):
            if os.path.isfile(match):
                found.append(match)
    license_file = pkg.get("license_file")
    if license_file:
        cand = os.path.join(pkg_dir, license_file)
        if os.path.isfile(cand) and cand not in found:
            found.append(cand)
    if not found:
        spdx = (pkg.get("license") or "").strip()
        if not spdx:
            sys.stderr.write(f"rust-notices.sh: {name} {version} has no license file and no SPDX license field in {pkg_dir}\n")
            sys.exit(1)
        lines = [f"{name} {version}", f"License: {spdx}"]
        authors = pkg.get("authors") or []
        if authors:
            lines.append("Authors: " + ", ".join(authors))
        repo = (pkg.get("repository") or "").strip()
        if repo:
            lines.append(f"Repository: {repo}")
        lines.append("No license text file was included in the published crate archive; see declared SPDX license above.")
        dst = os.path.join(crate_out, "LICENSE")
        with open(dst, "w", encoding="utf-8") as lfh:
            lfh.write("\n".join(lines) + "\n")
        os.chmod(dst, 0o644)
    else:
        for src in found:
            dst = os.path.join(crate_out, os.path.basename(src))
            with open(src, "rb") as sfh:
                data = sfh.read().replace(b"\r\n", b"\n")
                # scripts/notices.sh writes the closing Markdown fence immediately after this file.
                data = re.sub(rb"(?m)[ \t]+$", b"", data).rstrip(b"\n") + b"\n"
            with open(dst, "wb") as dfh:
                dfh.write(data)
            os.chmod(dst, 0o644)
PY

if [[ "${1:-}" == "--check" ]]; then
  if ! diff -r "$out" "$dest" > /dev/null 2>&1; then
    echo "licenses/native-rust is out of date; run native/scripts/rust-notices.sh" >&2
    exit 1
  fi
  exit 0
fi
rm -rf "$dest"
mkdir -p "$(dirname "$dest")"
cp -R "$out" "$dest"
echo "wrote $dest"
