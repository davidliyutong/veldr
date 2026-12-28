#!/usr/bin/env bash
# Deterministic RUSTC_WRAPPER for cross-OS reproducible Rust builds.
#
# Cargo folds host build-script and proc-macro unit hashes (which include the
# host OS/arch triple) into `-C metadata=<hash>` of target crates that depend
# on them. Even when the compiled code is identical, differing `-C metadata`
# values change v0 mangled symbol names (and thus Mach-O symbol tables and
# LLVM/LLD symbol sort order across Linux and macOS hosts).
#
# For cross-target crate compilations (`--target` present, non-probe calls),
# this wrapper replaces `-C metadata=...` with a deterministic hash derived
# purely from target-side inputs (package name/version, crate name/type,
# target triple, and `--cfg` flags) while leaving `-C extra-filename=...`
# untouched so Cargo's artifact paths and `--extern` wiring remain intact.
set -euo pipefail

rustc=$1
shift

# Expand any @response-file arguments passed by Cargo (e.g. on Windows when the
# rustc command line exceeds Win32 CreateProcessW's 32 KiB limit). rustc @files
# are UTF-8 with one raw argument per line.
in_args=()
used_rsp=0
for arg in "$@"; do
  if [[ "$arg" == @* && -f "${arg#@}" ]]; then
    used_rsp=1
    while IFS= read -r line || [[ -n "$line" ]]; do
      in_args+=("${line%$'\r'}")
    done < "${arg#@}"
  else
    in_args+=("$arg")
  fi
done

has_target=0
is_probe=0
crate_name=""
target=""
crate_types=""
cfgs=""

prev=""
for arg in "${in_args[@]}"; do
  case "$prev" in
    --crate-name) crate_name=$arg; prev=""; continue ;;
    --target) target=$arg; has_target=1; prev=""; continue ;;
    --crate-type) crate_types+="$arg,"; prev=""; continue ;;
    --cfg) cfgs+="$arg;"; prev=""; continue ;;
    *) prev="" ;;
  esac
  case "$arg" in
    --crate-name | --target | --crate-type | --cfg) prev=$arg ;;
    --crate-name=*) crate_name=${arg#*=} ;;
    --target=*) target=${arg#*=}; has_target=1 ;;
    --crate-type=*) crate_types+="${arg#*=}," ;;
    --cfg=*) cfgs+="${arg#*=};" ;;
    --print | --print=* | -vV | --version) is_probe=1 ;;
  esac
done

run_rustc() {
  case "$(uname -s)" in
    MINGW* | MSYS* | CYGWIN*)
      local joined="$*"
      if ((used_rsp == 1 || ${#joined} > 8000)); then
        local rsp rsp_win rc=0
        rsp=$(mktemp)
        printf '%s\n' "$@" > "$rsp"
        rsp_win=$(cygpath -m "$rsp")
        "$rustc" "@$rsp_win" || rc=$?
        rm -f "$rsp"
        return "$rc"
      fi
      ;;
  esac
  exec "$rustc" "$@"
}

if ((has_target == 0 || is_probe == 1)) || [[ -z "$crate_name" ]]; then
  run_rustc "${in_args[@]}"
  exit $?
fi

# The same wrapper also serves as the C compiler. Only route final Rust
# executable links through the Mach-O linker.
if [[ "$target" == *-apple-darwin && "$crate_types" == bin, ]]; then
  export RUST_MACH_EXECUTABLE=1
fi

# Sort cfg flags so flag order cannot perturb the deterministic metadata tag.
sorted_cfgs=$(printf '%s' "$cfgs" | tr ';' '\n' | LC_ALL=C sort | tr '\n' ';')
key="${CARGO_PKG_NAME:-}|${CARGO_PKG_VERSION:-}|${crate_name}|${target}|${crate_types}|${sorted_cfgs}"
if command -v sha256sum >/dev/null 2>&1; then
  det_meta=$(printf '%s' "$key" | sha256sum | awk '{print substr($1, 1, 16)}')
else
  det_meta=$(printf '%s' "$key" | shasum -a 256 | awk '{print substr($1, 1, 16)}')
fi

out_args=()
expect_c=0
for arg in "${in_args[@]}"; do
  if ((expect_c)); then
    expect_c=0
    case "$arg" in
      metadata=*) out_args+=("metadata=$det_meta") ;;
      *) out_args+=("$arg") ;;
    esac
    continue
  fi
  case "$arg" in
    -C)
      expect_c=1
      out_args+=("$arg")
      ;;
    -Cmetadata=*)
      out_args+=("-Cmetadata=$det_meta")
      ;;
    *)
      out_args+=("$arg")
      ;;
  esac
done

run_rustc "${out_args[@]}"
