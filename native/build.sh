#!/usr/bin/env bash
# Builds and tests the native helpers of this repository (native/README.md).
#
#   native/build.sh release [helper...]   every platform of each helper (all
#                                         helpers without arguments) into
#                                         ${NATIVE_OUT:-dist/native}, and its
#                                         SHA256SUMS
#   native/build.sh release-e2e <plat...> only the helpers and platforms
#                                         needed for E2E (sets NATIVE_TARGETS)
#   native/build.sh host <helper> <out>   one helper for this host (tests)
#   native/build.sh test                  formatting, vet and the tests
#   native/build.sh --print-matrix        "<helper> <platform> <file>" lines
#
# zig and rust are the pinned ones of scripts/toolchains.env, from PATH or
# fetched by scripts/toolchain.sh. The holder name follows the brand in the hub.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/.." && pwd)
out=${NATIVE_OUT:-$root/dist/native}

slug=$(sed -n "s/^export const SLUG = '\(.*\)';$/\1/p" "$root/backend/shared/lib/brand.ts")
holder="${slug:?missing product slug}-holder"
HELPERS=("$holder" termcore vt native gui-helper gpupick)

# platform:zig target ($holder and termcore)
PTY_TARGETS=(
  darwin-arm64:aarch64-macos
  darwin-amd64:x86_64-macos
  linux-amd64:x86_64-linux-gnu.2.17
  linux-arm64:aarch64-linux-gnu.2.17
  linux-amd64-musl:x86_64-linux-musl
  linux-arm64-musl:aarch64-linux-musl
)
LINUX_TARGETS=(linux-amd64 linux-arm64)
# platform:rust-triple:zig-target (Rust N-API addon)
RUST_TARGETS=(
  darwin-arm64:aarch64-apple-darwin:aarch64-macos.12.0
  darwin-amd64:x86_64-apple-darwin:x86_64-macos.12.0
  linux-amd64:x86_64-unknown-linux-gnu:x86_64-linux-gnu.2.17
  linux-arm64:aarch64-unknown-linux-gnu:aarch64-linux-gnu.2.17
  linux-amd64-musl:x86_64-unknown-linux-musl:x86_64-linux-musl
  linux-arm64-musl:aarch64-unknown-linux-musl:aarch64-linux-musl
  windows-amd64:x86_64-pc-windows-gnu:x86_64-windows-gnu
  windows-arm64:aarch64-pc-windows-gnullvm:aarch64-windows-gnu
)

PYTHON=${PYTHON:-python3}
command -v "$PYTHON" >/dev/null 2>&1 || PYTHON=python

is_windows_host() {
  case "$(uname -s)" in
    MINGW* | MSYS* | CYGWIN*) return 0 ;;
    *) return 1 ;;
  esac
}

# A Windows subprocess converts inherited MSYS paths back to drive
# letters. Normalize before extending PATH, where ':' separates entries.
if is_windows_host; then
  here=$(cygpath -u "$here")
  root=$(cygpath -u "$root")
  out=$(cygpath -u "$out")
  if [[ -n "${NATIVE_TOOLCHAINS:-}" ]]; then NATIVE_TOOLCHAINS=$(cygpath -u "$NATIVE_TOOLCHAINS"); fi
  if [[ -n "${CARGO_TARGET_DIR:-}" ]]; then CARGO_TARGET_DIR=$(cygpath -u "$CARGO_TARGET_DIR"); fi
fi

to_win_mixed() {
  if is_windows_host && command -v cygpath >/dev/null 2>&1; then
    cygpath -m "$1"
  else
    printf '%s\n' "$1"
  fi
}

to_win_native() {
  if is_windows_host && command -v cygpath >/dev/null 2>&1; then
    cygpath -w "$1"
  else
    printf '%s\n' "$1"
  fi
}

toml_escape() {
  local s=$1
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  printf '%s' "$s"
}

# Discovers declared plugin native Rust crates from spec/generated/registry.json.
# Emits "<id> <rust_dir> <targets_csv>" lines (zero hardcoded plugin lists).
list_plugin_natives() {
  local reg="$root/spec/generated/registry.json"
  [[ -f "$reg" ]] || return 0
  "$PYTHON" - "$(to_win_mixed "$reg")" <<'PY' | tr -d '\r'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    doc = json.load(fh)
for item in doc.get("nativePlugins") or []:
    print(f"{item['id']} {item['rust']} {','.join(item['targets'])}")
PY
}

plugin_native_field() { # id field(rust|targets)
  local want=$1 field=$2 id rust targets
  while read -r id rust targets; do
    [[ -z "$id" ]] && continue
    if [[ "$id" == "$want" ]]; then
      if [[ "$field" == "rust" ]]; then echo "$rust"; else echo "$targets"; fi
      return 0
    fi
  done < <(list_plugin_natives)
  return 1
}

is_plugin_native() { # name
  plugin_native_field "$1" rust >/dev/null 2>&1
}

all_helpers() {
  local h id _rest
  for h in "${HELPERS[@]}"; do echo "$h"; done
  while read -r id _rest; do
    [[ -z "$id" ]] && continue
    echo "$id"
  done < <(list_plugin_natives)
}

file_of() { # helper platform
  case "$1" in
    "$holder") echo "${holder}-$2" ;;
    termcore) echo "termcore-$2" ;;
    vt) echo "ghostty-vt.wasm" ;;
    gui-helper) echo "gui-helper-$2" ;;
    gpupick) echo "gpupick-$2.so" ;;
    native) echo "native-$2.node" ;;
    *)
      if is_plugin_native "$1"; then
        echo "$1-$2.node"
      else
        echo "native/build.sh: unknown helper $1" >&2; exit 2
      fi
      ;;
  esac
}

platforms_of() {
  local targets t p
  case "$1" in
    "$holder" | termcore) for t in "${PTY_TARGETS[@]}"; do echo "${t%%:*}"; done ;;
    vt) echo "wasm32-freestanding" ;;
    gui-helper | gpupick) printf '%s\n' "${LINUX_TARGETS[@]}" ;;
    native) for t in "${RUST_TARGETS[@]}"; do echo "${t%%:*}"; done ;;
    *)
      if targets=$(plugin_native_field "$1" targets); then
        for t in "${RUST_TARGETS[@]}"; do
          p=${t%%:*}
          if [[ ",$targets," == *",hub,"* ]]; then
            echo "$p"
          elif [[ "$p" != windows-* ]]; then
            echo "$p"
          fi
        done
      else
        echo "native/build.sh: unknown helper $1" >&2; exit 2
      fi
      ;;
  esac
}

print_matrix() {
  local h p
  while read -r h; do
    [[ -z "$h" ]] && continue
    while read -r p; do echo "$h $p $(file_of "$h" "$p")"; done < <(platforms_of "$h")
  done < <(all_helpers)
}

toolchains_dir() { echo "${NATIVE_TOOLCHAINS:-$root/.toolchains}"; }

use_zig() {
  local bin
  bin=$("$here/scripts/toolchain.sh" zig)
  export PATH="$bin:$PATH"
  export ZIG_GLOBAL_CACHE_DIR="${ZIG_GLOBAL_CACHE_DIR:-$(toolchains_dir)/zig-cache}"
  export ZIG_LOCAL_CACHE_DIR="${ZIG_LOCAL_CACHE_DIR:-$(toolchains_dir)/zig-cache}"
}

use_rust() { # [target...]
  local bin tc
  bin=$("$here/scripts/toolchain.sh" rust "$@")
  export PATH="$bin:$PATH"
  export RUSTC="$bin/rustc"
  export CARGO="$bin/cargo"
  unset RUSTUP_TOOLCHAIN RUSTUP_HOME
  tc=$(toolchains_dir)
  export CARGO_HOME="${CARGO_HOME:-$tc/cargo-home}"
  export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$tc/rust-target}"
  export CARGO_INCREMENTAL=0
}

host_native_platform() {
  local os arch suffix=""
  case "$(uname -s)" in
    Darwin) os=darwin ;;
    Linux)
      os=linux
      if command -v ldd >/dev/null 2>&1; then
        if ldd --version 2>&1 | grep -qi musl; then suffix="-musl"; fi
      elif ls /lib/ld-musl-*.so.1 >/dev/null 2>&1 && ! ls /lib*/ld-linux-*.so.* /lib/*-linux-gnu/ld-linux-*.so.* >/dev/null 2>&1; then
        suffix="-musl"
      fi
      ;;
    MINGW* | MSYS* | CYGWIN*) os=windows ;;
    *) echo "native/build.sh: unsupported host $(uname -s)" >&2; exit 1 ;;
  esac
  case "$(uname -m)" in
    x86_64 | amd64) arch=amd64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) echo "native/build.sh: unsupported architecture $(uname -m)" >&2; exit 1 ;;
  esac
  if [[ "$os" == windows && ( "${PROCESSOR_ARCHITECTURE:-}" == ARM64 || "${PROCESSOR_ARCHITEW6432:-}" == ARM64 ) ]]; then
    arch=arm64
  fi
  echo "${os}-${arch}${suffix}"
}

ensure_win_exec() { # linker_dir zig_bin
  local linker_dir=$1 zig_bin=$2
  local exe="$linker_dir/win-exec.exe"
  local src="$here/scripts/win-exec.c"
  if [[ ! -x "$exe" || "$src" -nt "$exe" ]]; then
    "$zig_bin" cc -O2 -Wall -Wextra -Werror -municode -o "$(to_win_mixed "$exe")" "$(to_win_mixed "$src")" >&2
  fi
  echo "$exe"
}

write_win_wrapper() { # linker_dir zig_bin name cfg_body
  local linker_dir=$1 zig_bin=$2 name=$3 cfg_body=$4
  local base_exe
  base_exe=$(ensure_win_exec "$linker_dir" "$zig_bin")
  local exe="$linker_dir/$name.exe"
  local cfg="$linker_dir/$name.cfg"
  if [[ ! -f "$exe" || "$base_exe" -nt "$exe" ]]; then
    cp "$base_exe" "$exe"
    chmod 0755 "$exe"
  fi
  if [[ ! -f "$cfg" ]] || [[ "$(cat "$cfg")" != "$cfg_body" ]]; then
    printf '%s\n' "$cfg_body" > "$cfg"
  fi
  to_win_mixed "$exe"
}

write_zig_linker() { # linker_dir zig_bin platform zig_target
  local linker_dir=$1 zig_bin=$2 platform=$3 zig_target=$4
  if is_windows_host; then
    local bash_win zig_win script_win cfg_body
    bash_win=$(to_win_mixed "$(command -v bash)")
    [[ "$bash_win" == *.exe ]] || bash_win="${bash_win}.exe"
    zig_win=$(to_win_mixed "$zig_bin")
    [[ "$zig_win" == *.exe ]] || zig_win="${zig_win}.exe"
    script_win=$(to_win_mixed "$here/scripts/zig-cc.sh")
    cfg_body=$(printf 'env:MSYS2_ARG_CONV_EXCL=*\nenv:ZIG_BIN=%s\narg:%s\narg:%s\narg:%s' \
      "$zig_win" "$bash_win" "$script_win" "$zig_target")
    write_win_wrapper "$linker_dir" "$zig_bin" "zig-cc-$platform" "$cfg_body"
    return 0
  fi
  local script="$linker_dir/zig-cc-$platform" body
  body=$(printf '#!/usr/bin/env bash\nexport ZIG_BIN="%s"\nexec "%s/scripts/zig-cc.sh" "%s" "$@"\n' "$zig_bin" "$here" "$zig_target")
  if [[ ! -f "$script" ]] || [[ "$(cat "$script")" != "$body" ]]; then
    printf '%s\n' "$body" > "$script"
    chmod 0755 "$script"
  fi
  echo "$script"
}

rust_target_info() { # platform -> "<triple>:<zig_target>"
  local want=$1 entry p
  for entry in "${RUST_TARGETS[@]}"; do
    p=${entry%%:*}
    if [[ "$p" == "$want" ]]; then
      echo "${entry#*:}"
      return 0
    fi
  done
  echo "native/build.sh: unsupported platform for native: $want" >&2
  return 1
}

rust_cdylib_info() { # manifest_path -> "<pkg_name> <lib_stem>"
  local manifest=$1 tmp
  tmp=$(mktemp)
  cargo metadata --no-deps --locked --manifest-path "$(to_win_mixed "$manifest")" --format-version 1 > "$tmp"
  "$PYTHON" - "$(to_win_mixed "$tmp")" <<'PY' | tr -d '\r'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    meta = json.load(fh)
for pkg in meta.get("packages", []):
    for tgt in pkg.get("targets", []):
        if "cdylib" in (tgt.get("crate_types") or []):
            name = pkg["name"]
            stem = tgt["name"].replace("-", "_")
            print(f"{name} {stem}")
            sys.exit(0)
sys.stderr.write("native/build.sh: no cdylib target found in Cargo.toml\n")
sys.exit(1)
PY
  local rc=$?
  rm -f "$tmp"
  return $rc
}

build_rust_target() { # manifest pkg lib_stem install_name platform rust_triple zig_target dest
  local manifest=$1 pkg=$2 lib_stem=$3 install_name=$4 platform=$5 triple=$6 zig_target=$7 dest=$8
  local zig_bin sysroot linker_dir linker_script
  zig_bin=$(command -v zig)
  sysroot=$(rustc --print sysroot | tr -d '\r')
  linker_dir="$CARGO_TARGET_DIR/linkers"
  mkdir -p "$linker_dir"
  linker_script=$(write_zig_linker "$linker_dir" "$zig_bin" "$platform" "$zig_target")

  # Also route host build scripts and proc-macros through pinned Zig so builds
  # succeed on minimal containers or Windows hosts without a system C compiler.
  local host_platform host_info host_triple host_zig_target host_linker host_upper host_lower
  host_platform=$(host_native_platform)
  host_info=$(rust_target_info "$host_platform")
  host_triple=${host_info%%:*}
  host_zig_target=${host_info#*:}
  host_linker=$(write_zig_linker "$linker_dir" "$zig_bin" "$host_platform" "$host_zig_target")
  host_upper=$(printf '%s' "$host_triple" | tr '[:lower:]-' '[:upper:]_')
  host_lower=$(printf '%s' "$host_triple" | tr '-' '_')

  local triple_upper triple_lower
  triple_upper=$(printf '%s' "$triple" | tr '[:lower:]-' '[:upper:]_')
  triple_lower=$(printf '%s' "$triple" | tr '-' '_')

  local ar_script ranlib_script rustc_wrapper zig_win bash_win
  if is_windows_host; then
    zig_win=$(to_win_mixed "$zig_bin")
    [[ "$zig_win" == *.exe ]] || zig_win="${zig_win}.exe"
    bash_win=$(to_win_mixed "$(command -v bash)")
    [[ "$bash_win" == *.exe ]] || bash_win="${bash_win}.exe"
    ar_script=$(write_win_wrapper "$linker_dir" "$zig_bin" zig-ar "$(printf 'arg:%s\narg:ar' "$zig_win")")
    ranlib_script=$(write_win_wrapper "$linker_dir" "$zig_bin" zig-ranlib "$(printf 'arg:%s\narg:ranlib' "$zig_win")")
    rustc_wrapper=$(write_win_wrapper "$linker_dir" "$zig_bin" rustc-repro \
      "$(printf 'env:MSYS2_ARG_CONV_EXCL=*\narg:%s\narg:%s' "$bash_win" "$(to_win_mixed "$here/scripts/rustc-repro.sh")")")
  else
    ar_script="$linker_dir/zig-ar"
    local ar_body
    ar_body=$(printf '#!/usr/bin/env bash\nexec "%s" ar "$@"\n' "$zig_bin")
    if [[ ! -f "$ar_script" ]] || [[ "$(cat "$ar_script")" != "$ar_body" ]]; then
      printf '%s\n' "$ar_body" > "$ar_script"
      chmod 0755 "$ar_script"
    fi
    ranlib_script="$linker_dir/zig-ranlib"
    local ranlib_body
    ranlib_body=$(printf '#!/usr/bin/env bash\nexec "%s" ranlib "$@"\n' "$zig_bin")
    if [[ ! -f "$ranlib_script" ]] || [[ "$(cat "$ranlib_script")" != "$ranlib_body" ]]; then
      printf '%s\n' "$ranlib_body" > "$ranlib_script"
      chmod 0755 "$ranlib_script"
    fi
    rustc_wrapper="$here/scripts/rustc-repro.sh"
  fi

  local cargo_home_real sysroot_real
  cargo_home_real=$(cd "$CARGO_HOME" 2>/dev/null && pwd -P || echo "$CARGO_HOME")
  sysroot_real=$(cd "$sysroot" 2>/dev/null && pwd -P || echo "$sysroot")

  # Order matters: rustc evaluates --remap-path-prefix last-match-wins, so
  # put $root=/src first and nested .toolchains paths after it.
  local rustflags_items=() cflags_repro
  if is_windows_host; then
    local root_w root_m ch_w ch_m chr_w chr_m ct_w ct_m sr_w sr_m srr_w srr_m
    root_w=$(to_win_native "$root"); root_m=$(to_win_mixed "$root")
    ch_w=$(to_win_native "$CARGO_HOME"); ch_m=$(to_win_mixed "$CARGO_HOME")
    chr_w=$(to_win_native "$cargo_home_real"); chr_m=$(to_win_mixed "$cargo_home_real")
    ct_w=$(to_win_native "$CARGO_TARGET_DIR"); ct_m=$(to_win_mixed "$CARGO_TARGET_DIR")
    sr_w=$(to_win_native "$sysroot"); sr_m=$(to_win_mixed "$sysroot")
    srr_w=$(to_win_native "$sysroot_real"); srr_m=$(to_win_mixed "$sysroot_real")
    rustflags_items=(
      "--remap-path-prefix=$root_w=/src"
      "--remap-path-prefix=$root_m=/src"
      "--remap-path-prefix=$ch_w=/cargo"
      "--remap-path-prefix=$ch_m=/cargo"
    )
    if [[ "$chr_w" != "$ch_w" ]]; then
      rustflags_items+=("--remap-path-prefix=$chr_w=/cargo" "--remap-path-prefix=$chr_m=/cargo")
    fi
    rustflags_items+=(
      "--remap-path-prefix=$ct_w=/target"
      "--remap-path-prefix=$ct_m=/target"
      "--remap-path-prefix=$sr_w=/rustc"
      "--remap-path-prefix=$sr_m=/rustc"
    )
    if [[ "$srr_w" != "$sr_w" ]]; then
      rustflags_items+=("--remap-path-prefix=$srr_w=/rustc" "--remap-path-prefix=$srr_m=/rustc")
    fi
    rustflags_items+=("-C" "symbol-mangling-version=v0")
    cflags_repro="-fno-sanitize=undefined -DNDEBUG -ffile-prefix-map=$root_m=/src -ffile-prefix-map=$ch_m=/cargo -ffile-prefix-map=$chr_m=/cargo -ffile-prefix-map=$ct_m=/target"
  else
    rustflags_items=(
      "--remap-path-prefix=$root=/src"
      "--remap-path-prefix=$CARGO_HOME=/cargo"
      "--remap-path-prefix=$cargo_home_real=/cargo"
      "--remap-path-prefix=$CARGO_TARGET_DIR=/target"
      "--remap-path-prefix=$sysroot=/rustc"
      "--remap-path-prefix=$sysroot_real=/rustc"
      "-C" "symbol-mangling-version=v0"
    )
    cflags_repro="-fno-sanitize=undefined -DNDEBUG -ffile-prefix-map=$root=/src -ffile-prefix-map=$CARGO_HOME=/cargo -ffile-prefix-map=$cargo_home_real=/cargo -ffile-prefix-map=$CARGO_TARGET_DIR=/target"
  fi
  case "$platform" in
    linux-*-musl)
      rustflags_items+=("-C" "target-feature=-crt-static" "-C" "link-self-contained=no")
      ;;
    windows-*)
      rustflags_items+=("-C" "link-self-contained=no")
      ;;
  esac
  if [[ "$triple" == aarch64-* ]]; then
    # The aes and polyval crates use the CPU's AES instructions on arm64 only
    # with these cfgs; they still detect them at runtime and fall back.
    rustflags_items+=("--cfg" "aes_armv8" "--cfg" "polyval_armv8")
  fi
  local rustflags_toml="["
  local item sep=""
  for item in "${rustflags_items[@]}"; do
    rustflags_toml+="${sep}\"$(toml_escape "$item")\""
    sep=","
  done
  rustflags_toml+="]"

  local extra_env=()
  if [[ "$triple" == *-pc-windows-gnu* ]]; then
    # napi's build.rs checks for libnode.dll on windows-gnu/gnullvm even when
    # dyn-symbols is enabled; provide a 0-byte sentinel and let zig-cc.sh strip
    # `-lnode` so the PE import table has zero static dependency on node/libnode.
    local stub_dir="$CARGO_TARGET_DIR/win-node-stub"
    mkdir -p "$stub_dir"
    : > "$stub_dir/libnode.dll"
    extra_env+=("LIBNODE_PATH=$(to_win_mixed "$stub_dir")")
  fi
  if [[ "$triple" == *-pc-windows-gnu* || "$host_triple" == *-pc-windows-gnu* ]]; then
    # rustc invokes `x86_64-w64-mingw32-dlltool` / `aarch64-w64-mingw32-dlltool` /
    # `llvm-dlltool` (cross) or `dlltool.exe` (native Windows host) for `raw-dylib`
    # imports; route all of them to pinned `zig dlltool` (which is llvm-dlltool).
    local dlltool_name
    if is_windows_host; then
      local dlltool_cfg
      dlltool_cfg=$(printf 'arg:%s\narg:dlltool' "$zig_win")
      for dlltool_name in x86_64-w64-mingw32-dlltool aarch64-w64-mingw32-dlltool llvm-dlltool dlltool; do
        write_win_wrapper "$linker_dir" "$zig_bin" "$dlltool_name" "$dlltool_cfg" >/dev/null
      done
    else
      local dlltool_script dlltool_body
      dlltool_body=$(printf '#!/usr/bin/env bash\nexec "%s" dlltool "$@"\n' "$zig_bin")
      for dlltool_name in x86_64-w64-mingw32-dlltool aarch64-w64-mingw32-dlltool llvm-dlltool; do
        dlltool_script="$linker_dir/$dlltool_name"
        if [[ ! -f "$dlltool_script" ]] || [[ "$(cat "$dlltool_script")" != "$dlltool_body" ]]; then
          printf '%s\n' "$dlltool_body" > "$dlltool_script"
          chmod 0755 "$dlltool_script"
        fi
      done
    fi
  fi

  local rust_host_triple rust_ld64_lld=""
  rust_host_triple=$(rustc -vV | tr -d '\r' | awk '/^host:/{print $2}')
  local sysroot_m
  sysroot_m=$(to_win_mixed "$sysroot")
  if [[ -x "$sysroot_m/lib/rustlib/$rust_host_triple/bin/gcc-ld/ld64.lld" ]]; then
    rust_ld64_lld="$sysroot_m/lib/rustlib/$rust_host_triple/bin/gcc-ld/ld64.lld"
  elif [[ -x "$sysroot_m/lib/rustlib/$rust_host_triple/bin/gcc-ld/ld64.lld.exe" ]]; then
    rust_ld64_lld="$sysroot_m/lib/rustlib/$rust_host_triple/bin/gcc-ld/ld64.lld.exe"
  fi

  local zig_bin_env="$zig_bin"
  if is_windows_host; then
    zig_bin_env=$zig_win
  fi

  (
    unset RUSTFLAGS CARGO_ENCODED_RUSTFLAGS CFLAGS CXXFLAGS CPPFLAGS LDFLAGS
    export PATH="$linker_dir:$PATH"
    export CARGO_HOME="$(to_win_mixed "$CARGO_HOME")"
    export CARGO_TARGET_DIR="$(to_win_mixed "$CARGO_TARGET_DIR")"
    export RUSTC_WRAPPER="$rustc_wrapper"
    export RUST_LD64_LLD="$rust_ld64_lld"
    export RUST_DYLIB_INSTALL_NAME="$install_name"
    export "CARGO_TARGET_${host_upper}_LINKER=$host_linker"
    export "CC_${host_lower}=$host_linker"
    export "AR_${host_lower}=$ar_script"
    export "RANLIB_${host_lower}=$ranlib_script"
    export "CFLAGS_${host_lower}=$cflags_repro"
    export "CARGO_TARGET_${triple_upper}_LINKER=$linker_script"
    export "CC_${triple_lower}=$linker_script"
    export "AR_${triple_lower}=$ar_script"
    export "RANLIB_${triple_lower}=$ranlib_script"
    export "CFLAGS_${triple_lower}=$cflags_repro"
    export ZIG_BIN="$zig_bin_env"
    if ((${#extra_env[@]} > 0)); then
      export "${extra_env[@]}"
    fi
    cargo build \
      --manifest-path "$(to_win_mixed "$manifest")" \
      --locked \
      --release \
      -p "$pkg" \
      --target "$triple" \
      --config "target.${triple}.rustflags=${rustflags_toml}"
  )

  local artifact
  if [[ "$pkg" == host ]]; then
    artifact="$CARGO_TARGET_DIR/$triple/release/host"
    if [[ "$platform" == windows-* ]]; then artifact+=.exe; fi
    install -m 0755 "$artifact" "$dest"
    return
  fi
  case "$platform" in
    darwin-*) artifact="$CARGO_TARGET_DIR/$triple/release/lib${lib_stem}.dylib" ;;
    linux-*) artifact="$CARGO_TARGET_DIR/$triple/release/lib${lib_stem}.so" ;;
    windows-*) artifact="$CARGO_TARGET_DIR/$triple/release/${lib_stem}.dll" ;;
  esac
  install -m 0755 "$artifact" "$dest"
}

build_native_target() { # platform rust_triple zig_target dest
  build_rust_target "$here/rust/Cargo.toml" native-addon native_addon "@rpath/native.node" "$1" "$2" "$3" "$4"
}

build_native_all() { # destdir
  local dest=$1 entry platform rest triple zig_target
  for entry in "${RUST_TARGETS[@]}"; do
    platform=${entry%%:*}
    target_selected "$platform" || continue
    rest=${entry#*:}
    triple=${rest%%:*}
    zig_target=${rest#*:}
    echo "    native ($platform / $triple)" >&2
    build_native_target "$platform" "$triple" "$zig_target" "$dest/$(file_of native "$platform")"
  done
}

build_plugin_native_all() { # id destdir
  local id=$1 dest=$2 rust_dir manifest info pkg lib_stem platform rest triple zig_target
  rust_dir=$(plugin_native_field "$id" rust)
  manifest="$root/$rust_dir/Cargo.toml"
  info=$(rust_cdylib_info "$manifest")
  pkg=${info%% *}
  lib_stem=${info#* }
  while read -r platform; do
    [[ -z "$platform" ]] && continue
    target_selected "$platform" || continue
    rest=$(rust_target_info "$platform")
    triple=${rest%%:*}
    zig_target=${rest#*:}
    echo "    $id ($platform / $triple)" >&2
    build_rust_target "$manifest" "$pkg" "$lib_stem" "@rpath/${id}.node" "$platform" "$triple" "$zig_target" "$dest/$(file_of "$id" "$platform")"
  done < <(platforms_of "$id")
}

# Filters platforms by NATIVE_TARGETS (space/comma-separated platform list).
# Empty NATIVE_TARGETS selects all platforms.
target_selected() { # platform
  local want=$1 filter=${NATIVE_TARGETS:-}
  [[ -z "$filter" ]] && return 0
  local norm=",${filter//[[:space:]]/,},"
  [[ "$norm" == *",$want,"* ]]
}

# Linux helper platforms (gui-helper, gpupick) use linux-<arch> for both glibc
# and musl Linux targets.
linux_target_selected() { # linux-<arch>
  local want=$1 filter=${NATIVE_TARGETS:-}
  [[ -z "$filter" ]] && return 0
  target_selected "$want" || target_selected "${want}-musl"
}

selected_csv() { # items...
  local out="" sep="" item
  for item in "$@"; do
    out+="${sep}${item}"
    sep=","
  done
  printf '%s' "$out"
}

build_termcore_zig() { # only($holder|termcore|all) destdir
  local only=$1 dest=$2
  local ghostty_src sqlite_args=() target_args=() selected_ptys=() prefix t p
  for t in "${PTY_TARGETS[@]}"; do
    p=${t%%:*}
    target_selected "$p" && selected_ptys+=("$p")
  done
  (( ${#selected_ptys[@]} > 0 )) || return 0
  if [[ -n "${NATIVE_TARGETS:-}" ]]; then
    target_args=(-Dtargets="$(selected_csv "${selected_ptys[@]}")")
  fi
  ghostty_src=$("$here/scripts/vt.sh" --source-only)
  if [[ "$only" != "$holder" ]]; then
    local sqlite_src
    sqlite_src=$("$here/scripts/sqlite.sh")
    sqlite_args=(-Dsqlite-src="$sqlite_src")
  fi
  prefix=$(mktemp -d)
  (cd "$here/termcore" && zig build \
    -Donly="$only" \
    -Dholder="$holder" -Dghostty-src="$ghostty_src" \
    "${target_args[@]+"${target_args[@]}"}" \
    "${sqlite_args[@]+"${sqlite_args[@]}"}" \
    --prefix "$prefix" \
    --cache-dir "$ZIG_LOCAL_CACHE_DIR/termcore")
  if [[ "$only" == "$holder" || "$only" == "all" ]]; then
    for p in "${selected_ptys[@]}"; do
      install -m 0755 "$prefix/bin/${holder}-$p" "$dest/${holder}-$p"
    done
  fi
  if [[ "$only" == "termcore" || "$only" == "all" ]]; then
    for p in "${selected_ptys[@]}"; do
      install -m 0755 "$prefix/bin/termcore-$p" "$dest/termcore-$p"
    done
  fi
  rm -rf "$prefix"
}

build_gui_helper() { # destdir
  local prefix selected_linux=() target_args=() p
  for p in "${LINUX_TARGETS[@]}"; do
    linux_target_selected "$p" && selected_linux+=("$p")
  done
  (( ${#selected_linux[@]} > 0 )) || return 0
  if [[ -n "${NATIVE_TARGETS:-}" ]]; then
    target_args=(-Dtargets="$(selected_csv "${selected_linux[@]}")")
  fi
  prefix=$(mktemp -d)
  (cd "$here/gui-helper" && zig build "${target_args[@]+"${target_args[@]}"}" --prefix "$prefix" --cache-dir "$ZIG_LOCAL_CACHE_DIR/gui-helper")
  for p in "${selected_linux[@]}"; do
    install -m 0755 "$prefix/bin/gui-helper-$p" "$1/gui-helper-$p"
  done
  rm -rf "$prefix"
}

build_gpupick() { # platform dest
  local arch
  case "$1" in
    linux-amd64) arch=x86_64 ;;
    linux-arm64) arch=aarch64 ;;
  esac
  zig cc -target "$arch-linux-gnu.2.17" -shared -fPIC -O2 -s -Wall -Wextra -Werror -o "$2" "$here/gpupick/gpupick.c" -ldl
  chmod 0644 "$2"
}

sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'; else shasum -a 256 "$1" | awk '{print $1}'; fi; }

# Rewrites SHA256SUMS: the lines of the helpers just built, kept for others.
write_sums() {
  local sums="$out/SHA256SUMS" tmp
  tmp=$(mktemp)
  [[ -f "$sums" ]] && cp "$sums" "$tmp"
  for h in "$@"; do
    while read -r p; do
      if [[ -n "${NATIVE_TARGETS:-}" ]]; then
        case "$h" in
          vt) ;;
          gui-helper | gpupick) linux_target_selected "$p" || continue ;;
          *) target_selected "$p" || continue ;;
        esac
      fi
      local f
      f=$(file_of "$h" "$p")
      grep -v "  $f\$" "$tmp" > "$tmp.n" || true
      mv "$tmp.n" "$tmp"
      echo "$(sha256 "$out/$f")  $f" >> "$tmp"
    done < <(platforms_of "$h")
  done
  LC_ALL=C sort -k2 "$tmp" > "$sums"
  rm -f "$tmp"
}

rust_triples_for_selected() {
  local entry platform rest triple
  for entry in "${RUST_TARGETS[@]}"; do
    platform=${entry%%:*}
    target_selected "$platform" || continue
    rest=${entry#*:}
    triple=${rest%%:*}
    echo "$triple"
  done
}

release() {
  local helpers=("$@") h
  if [[ ${#helpers[@]} -eq 0 ]]; then
    while read -r h; do
      [[ -n "$h" ]] && helpers+=("$h")
    done < <(all_helpers)
  fi
  mkdir -p "$out"
  local need_zig=0 need_rust=0 has_holder=0 has_core=0
  for h in "${helpers[@]}"; do
    platforms_of "$h" > /dev/null
    case "$h" in
      native) need_zig=1; need_rust=1 ;;
      "$holder") need_zig=1; has_holder=1 ;;
      termcore) need_zig=1; has_core=1 ;;
      vt | gui-helper | gpupick) need_zig=1 ;;
      *) need_zig=1; need_rust=1 ;;
    esac
  done
  ((need_zig)) && use_zig
  if ((need_rust)); then
    if [[ -n "${NATIVE_TARGETS:-}" ]]; then
      local rust_triples=() rt
      while read -r rt; do
        [[ -n "$rt" ]] && rust_triples+=("$rt")
      done < <(rust_triples_for_selected)
      use_rust "${rust_triples[@]+"${rust_triples[@]}"}"
    else
      use_rust --all-targets
    fi
  fi
  local built_termcore_all=0
  for h in "${helpers[@]}"; do
    case "$h" in
      "$holder" | termcore)
        if ((has_holder && has_core)); then
          if ((built_termcore_all == 0)); then
            echo "==> $holder + termcore" >&2
            build_termcore_zig all "$out"
            built_termcore_all=1
          fi
        else
          echo "==> $h" >&2
          build_termcore_zig "$h" "$out"
        fi
        ;;
      vt)
        echo "==> $h" >&2
        local vt
        vt=$("$here/scripts/vt.sh" wasm32-freestanding)
        cp "$vt/bin/ghostty-vt.wasm" "$out/ghostty-vt.wasm"
        ;;
      gui-helper)
        local p any_linux=0
        for p in "${LINUX_TARGETS[@]}"; do linux_target_selected "$p" && any_linux=1; done
        if ((any_linux)); then
          echo "==> $h" >&2
          build_gui_helper "$out"
        fi
        ;;
      gpupick)
        local p any_gpupick=0
        for p in "${LINUX_TARGETS[@]}"; do linux_target_selected "$p" && any_gpupick=1; done
        if ((any_gpupick)); then
          echo "==> $h" >&2
          for p in "${LINUX_TARGETS[@]}"; do
            linux_target_selected "$p" || continue
            build_gpupick "$p" "$out/$(file_of gpupick "$p")"
          done
        fi
        ;;
      native)
        echo "==> $h" >&2
        build_native_all "$out"
        ;;
      *)
        echo "==> $h (plugin native)" >&2
        build_plugin_native_all "$h" "$out"
        ;;
    esac
  done
  write_sums "${helpers[@]}"
  echo "==> $out/SHA256SUMS" >&2
}

release_e2e() {
  if [[ $# -eq 0 ]]; then
    echo "usage: native/build.sh release-e2e <platform> [platform...]" >&2
    exit 2
  fi
  NATIVE_TARGETS="$*" release
}

host() { # helper out
  local h=${1:?usage: native/build.sh host <helper> <out>} dest=${2:?usage: native/build.sh host <helper> <out>}
  mkdir -p "$(dirname "$dest")"
  case "$h" in
    "$holder" | termcore)
      use_zig
      local ghostty_src sqlite_args=() prefix
      ghostty_src=$("$here/scripts/vt.sh" --source-only)
      if [[ "$h" == "termcore" ]]; then
        local sqlite_src
        sqlite_src=$("$here/scripts/sqlite.sh")
        sqlite_args=(-Dsqlite-src="$sqlite_src")
      fi
      prefix=$(mktemp -d)
      (cd "$here/termcore" && zig build \
        -Dhost-only=true \
        -Donly="$h" \
        -Dholder="$holder" -Dghostty-src="$ghostty_src" \
        "${sqlite_args[@]+"${sqlite_args[@]}"}" \
        --prefix "$prefix" \
        --cache-dir "$ZIG_LOCAL_CACHE_DIR/termcore")
      install -m 0755 "$prefix/bin/$h" "$dest"
      rm -rf "$prefix"
      ;;
    native)
      use_zig
      local platform rest triple zig_target
      platform=$(host_native_platform)
      rest=$(rust_target_info "$platform")
      triple=${rest%%:*}
      zig_target=${rest#*:}
      use_rust "$triple"
      build_native_target "$platform" "$triple" "$zig_target" "$dest"
      ;;
    *)
      if is_plugin_native "$h"; then
        use_zig
        local platform supported=0 p rest triple zig_target rust_dir manifest info pkg lib_stem
        platform=$(host_native_platform)
        while read -r p; do
          [[ "$p" == "$platform" ]] && supported=1
        done < <(platforms_of "$h")
        if ((supported == 0)); then
          echo "native/build.sh: plugin $h does not target host platform $platform" >&2
          exit 1
        fi
        rest=$(rust_target_info "$platform")
        triple=${rest%%:*}
        zig_target=${rest#*:}
        use_rust "$triple"
        rust_dir=$(plugin_native_field "$h" rust)
        manifest="$root/$rust_dir/Cargo.toml"
        info=$(rust_cdylib_info "$manifest")
        pkg=${info%% *}
        lib_stem=${info#* }
        build_rust_target "$manifest" "$pkg" "$lib_stem" "@rpath/${h}.node" "$platform" "$triple" "$zig_target" "$dest"
      else
        echo "native/build.sh: $h has no host build; use release" >&2
        exit 2
      fi
      ;;
  esac
}

run_tests() {
  use_zig
  use_rust
  echo "==> zig fmt --check" >&2
  (cd "$here/gui-helper" && zig fmt --check build.zig src ../vt)
  (cd "$here/termcore" && zig fmt --check build.zig src)
  if [[ "$(uname -s)" == Linux ]]; then
    echo "==> zig build test (gui-helper)" >&2
    (cd "$here/gui-helper" && zig build test --cache-dir "$ZIG_LOCAL_CACHE_DIR/gui-helper")
  else
    echo "==> zig build test (gui-helper): skipped, its tests run on Linux" >&2
  fi
  echo "==> zig build test (termcore + $holder)" >&2
  local ghostty_src sqlite_src tmp
  ghostty_src=$("$here/scripts/vt.sh" --source-only)
  sqlite_src=$("$here/scripts/sqlite.sh")
  (cd "$here/termcore" && zig build test \
    -Dholder="$holder" -Dghostty-src="$ghostty_src" \
    -Dsqlite-src="$sqlite_src" \
    --cache-dir "$ZIG_LOCAL_CACHE_DIR/termcore")
  echo "==> cargo fmt --check" >&2
  (cd "$here/rust" && cargo fmt --check)
  echo "==> cargo clippy" >&2
  (unset CFLAGS CXXFLAGS CPPFLAGS LDFLAGS && cd "$here/rust" && cargo clippy --locked --workspace --all-targets -- -D warnings)
  echo "==> cargo test" >&2
  (unset CFLAGS CXXFLAGS CPPFLAGS LDFLAGS && cd "$here/rust" && cargo test --locked --workspace)
  local pid prust _ptargets
  while read -r pid prust _ptargets; do
    [[ -z "$pid" ]] && continue
    echo "==> plugin native ($pid): cargo fmt --check / clippy / test" >&2
    (cd "$root/$prust" && cargo fmt --check)
    (unset CFLAGS CXXFLAGS CPPFLAGS LDFLAGS && cd "$root/$prust" && cargo clippy --locked --all-targets -- -D warnings)
    (unset CFLAGS CXXFLAGS CPPFLAGS LDFLAGS && cd "$root/$prust" && cargo test --locked)
  done < <(list_plugin_natives)
  echo "==> cross-build $holder + termcore (6 POSIX targets)" >&2
  tmp=$(mktemp -d)
  build_termcore_zig all "$tmp"
  echo "==> gpupick with zig cc" >&2
  for p in "${LINUX_TARGETS[@]}"; do build_gpupick "$p" "$tmp/gpupick-$p.so"; done
  rm -rf "$tmp"
}

cmd=${1:-}
[[ $# -gt 0 ]] && shift
case "$cmd" in
  core)
    : "${CORE_DIGEST:?core requires the SHA-256 of the embedded runtime}"
    platform=$1
    rest=$(rust_target_info "$platform")
    triple=${rest%%:*}
    use_zig
    use_rust "$triple"
    export CORE_PLATFORM="$platform"
    export HOST_IMAGE="$(to_win_mixed "$2")"
    build_rust_target "$here/rust/Cargo.toml" host host "" "$platform" "$triple" "${rest#*:}" "$3"
    ;;
  release) release "$@" ;;
  release-e2e) release_e2e "$@" ;;
  host) host "$@" ;;
  test) run_tests ;;
  --print-matrix) print_matrix ;;
  *)
    sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'
    [[ "$cmd" == -h || "$cmd" == --help ]] && exit 0 || exit 2
    ;;
esac
