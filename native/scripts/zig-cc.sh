#!/usr/bin/env bash
# Reproducible Zig C-compiler linker wrapper for Rust cross-compilation.
#
#   zig-cc.sh <zig-target> [linker-args...]
#
# Translates rustc linker invocations onto the pinned `zig cc -target <target>`
# so every target links against pinned libc/sysroot headers without host SDKs:
#   - macOS: pins `macos.12.0` and drops conflicting `-arch` / `-mmacosx-version-min`
#   - Linux glibc: links against Zig's `glibc 2.17` target
#   - Linux musl: dynamic `cdylib` against `libc.musl-*.so.1`
#   - Linux & Windows GNU: strips `-Wl,-O[0-9]` emitted by rustc at opt-level 2/3,
#     which Zig 0.17 ignores with a deprecation warning surfaced by rustc
#   - Windows GNU/gnullvm: strips `-lnode` (emitted by `napi`'s build.rs even when
#     `dyn-symbols` resolves Node-API symbols dynamically from the host process)
#     and `-nolibc`/`-static-libgcc` (emitted by `gnullvm` so Zig supplies its
#     own CRT); maps `--unwindlib=libunwind` and `-lgcc_eh` to `-lunwind`;
#     `SOURCE_DATE_EPOCH=0` zeroes the PE COFF header timestamp.
set -euo pipefail

target=${1:?usage: zig-cc.sh <zig-target> [args...]}
shift

zig=${ZIG_BIN:-zig}
export SOURCE_DATE_EPOCH=0
args=(-target "$target")
tmp_rsp=()

cleanup() {
  local status=$?
  if ((${#tmp_rsp[@]} > 0)); then
    rm -f "${tmp_rsp[@]}"
  fi
  exit "$status"
}
trap cleanup EXIT

win_path() {
  case "$(uname -s)" in
    MINGW* | MSYS* | CYGWIN*) cygpath -m "$1" ;;
    *) printf '%s\n' "$1" ;;
  esac
}

run_final() {
  if ((${#tmp_rsp[@]} > 0)); then
    "$@"
    return $?
  fi
  exec "$@"
}

# Filters a GNU/MSVC @response-file for macOS ld64.lld linking.
filter_macos_lld_rsp() { # rsp_in rsp_out
  local rsp_in=$1 rsp_out=$2 line raw unq skip=0 part
  local -a wl_parts
  : > "$rsp_out"
  while IFS= read -r line || [[ -n "$line" ]]; do
    line=${line%$'\r'}
    raw=$line
    unq=$line
    if [[ "$unq" == \"*\" ]]; then
      unq=${unq#\"}
      unq=${unq%\"}
    fi
    if ((skip)); then
      skip=0
      continue
    fi
    case "$unq" in
      -arch | -isysroot | -syslibroot | -target)
        skip=1
        ;;
      --target=* | -dynamiclib | -nodefaultlibs | -m64 | -mmacosx-version-min=* | -liconv | -lSystem | -lc | -lm | -Wl)
        ;;
      -Wl,-macosx_version_min,* | -Wl,-syslibroot,*)
        ;;
      -Wl,*)
        IFS=',' read -ra wl_parts <<< "${unq#-Wl,}"
        for part in "${wl_parts[@]}"; do
          if [[ "$raw" == \"*\" ]]; then
            printf '"%s"\n' "$part" >> "$rsp_out"
          else
            printf '%s\n' "$part" >> "$rsp_out"
          fi
        done
        ;;
      *)
        printf '%s\n' "$raw" >> "$rsp_out"
        ;;
    esac
  done < "$rsp_in"
}

# Filters a GNU/MSVC @response-file for macOS zig cc linking (non-dylib).
filter_macos_cc_rsp() { # rsp_in rsp_out
  local rsp_in=$1 rsp_out=$2 line raw unq skip=0
  : > "$rsp_out"
  while IFS= read -r line || [[ -n "$line" ]]; do
    line=${line%$'\r'}
    raw=$line
    unq=$line
    if [[ "$unq" == \"*\" ]]; then
      unq=${unq#\"}
      unq=${unq%\"}
    fi
    if ((skip)); then
      skip=0
      continue
    fi
    case "$unq" in
      -arch | -isysroot | -syslibroot | -target)
        skip=1
        ;;
      --target=* | -mmacosx-version-min=* | -m64 | -Wl,-macosx_version_min,* | -Wl,-syslibroot,* | -liconv | -Wl)
        ;;
      *)
        printf '%s\n' "$raw" >> "$rsp_out"
        ;;
    esac
  done < "$rsp_in"
}

# Filters a GNU/MSVC @response-file for generic (Linux) zig cc linking.
filter_generic_rsp() { # rsp_in rsp_out
  local rsp_in=$1 rsp_out=$2 line raw unq skip=0
  : > "$rsp_out"
  while IFS= read -r line || [[ -n "$line" ]]; do
    line=${line%$'\r'}
    raw=$line
    unq=$line
    if [[ "$unq" == \"*\" ]]; then
      unq=${unq#\"}
      unq=${unq%\"}
    fi
    if ((skip)); then
      skip=0
      continue
    fi
    case "$unq" in
      -target)
        skip=1
        ;;
      --target=* | -Wl,-O[0-9])
        ;;
      *)
        printf '%s\n' "$raw" >> "$rsp_out"
        ;;
    esac
  done < "$rsp_in"
}

case "$target" in
  *-macos*)
    is_dylib=0
    for arg in "$@"; do
      if [[ "$arg" == "-dynamiclib" ]]; then
        is_dylib=1
        break
      elif [[ "$arg" == @* ]]; then
        rsp=${arg#@}
        if [[ -f "$rsp" ]] && tr -d '\r' < "$rsp" | grep -qE '^"?-dynamiclib"?$'; then
          is_dylib=1
          break
        fi
      fi
    done

    # For Mach-O addons and the core, link with rustc's bundled `ld64.lld`
    # against Zig's pinned `libSystem.tbd`. Unlike `zig cc`'s Mach-O linker,
    # `ld64.lld` honors `-exported_symbols_list`, strips internal Rust symbols
    # (`-S -x`), and computes `LC_UUID` purely from output bytes so macOS and
    # Linux hosts produce byte-for-byte identical binaries.
    if [[ $is_dylib == 1 || ${RUST_MACH_EXECUTABLE:-} == 1 ]] && [[ -x "${RUST_LD64_LLD:-}" ]]; then
      zig_dir=$(cd "$(dirname "$zig")" && pwd)
      tbd=$(win_path "$zig_dir/lib/libc/darwin/libSystem.tbd")
      case "$target" in
        aarch64-macos*) mach_arch=arm64 ;;
        x86_64-macos*) mach_arch=x86_64 ;;
        *) echo "zig-cc.sh: unsupported macos target $target" >&2; exit 2 ;;
      esac
      lld_args=(
        -arch "$mach_arch"
        -platform_version macos 12.0 26.6
        -S -x
        -adhoc_codesign
      )
      if ((is_dylib)); then
        lld_args+=(-dylib -install_name "${RUST_DYLIB_INSTALL_NAME:-@rpath/native.node}")
      fi
      skip_next=0
      for arg in "$@"; do
        if ((skip_next)); then
          skip_next=0
          continue
        fi
        case "$arg" in
          -arch | -isysroot | -syslibroot | -target)
            skip_next=1
            ;;
          --target=* | -dynamiclib | -nodefaultlibs | -m64 | -mmacosx-version-min=* | -liconv | -lSystem | -lc | -lm | -Wl)
            ;;
          -Wl,-macosx_version_min,* | -Wl,-syslibroot,*)
            ;;
          -Wl,*)
            IFS=',' read -ra wl_parts <<< "${arg#-Wl,}"
            lld_args+=("${wl_parts[@]}")
            ;;
          @*)
            rsp=${arg#@}
            if [[ -f "$rsp" ]]; then
              filtered=$(mktemp)
              tmp_rsp+=("$filtered")
              filter_macos_lld_rsp "$rsp" "$filtered"
              lld_args+=("@$(win_path "$filtered")")
            else
              lld_args+=("$arg")
            fi
            ;;
          *)
            lld_args+=("$arg")
            ;;
        esac
      done
      lld_args+=("$tbd")
      run_final "$RUST_LD64_LLD" "${lld_args[@]}"
      exit $?
    fi

    skip_next=0
    for arg in "$@"; do
      if ((skip_next)); then
        skip_next=0
        continue
      fi
      case "$arg" in
        -arch | -isysroot | -syslibroot | -target)
          skip_next=1
          ;;
        --target=* | -mmacosx-version-min=* | -m64 | -Wl,-macosx_version_min,* | -Wl,-syslibroot,* | -liconv | -Wl)
          ;;
        @*)
          rsp=${arg#@}
          if [[ -f "$rsp" ]]; then
            filtered=$(mktemp)
            tmp_rsp+=("$filtered")
            filter_macos_cc_rsp "$rsp" "$filtered"
            args+=("@$(win_path "$filtered")")
          else
            args+=("$arg")
          fi
          ;;
        *)
          args+=("$arg")
          ;;
      esac
    done
    ;;
  *-windows-gnu*)
    # Strip `-lnode` (from napi's build.rs) so the PE import table never binds
    # to `node.dll`/`libnode.dll`/`node.exe`; napi-sys loads symbols dynamically
    # from the current host executable (`bun.exe`, `node.exe`, `electron.exe`).
    skip_next=0
    for arg in "$@"; do
      if ((skip_next)); then
        skip_next=0
        continue
      fi
      case "$arg" in
        -target)
          skip_next=1
          ;;
        --target=* | -Wl,-O[0-9] | -lnode | -Wl,-lnode | -l:libnode.dll | -l:libnode.dll.a | -Wl,-Bdynamic | -Wl,--disable-auto-image-base | -nodefaultlibs | -nolibc | -static-libgcc | -l:libpthread.a | -lmsvcrt | -lgcc | -lmingwex | -lmingw32)
          ;;
        -lgcc_eh | --unwindlib=libunwind)
          # Zig ships LLVM libunwind (with Windows SEH _GCC_specific_handler)
          # instead of GCC's libgcc_eh; gnullvm requests it via --unwindlib=libunwind.
          args+=(-lunwind)
          ;;
        -lsynchronization)
          # Zig's mingw-w64 ships the WaitOnAddress/WakeByAddress imports in
          # api-ms-win-core-synch-l1-2-0 rather than a monolithic synchronization.a.
          args+=(-lapi-ms-win-core-synch-l1-2-0)
          ;;
        -Wl,*.def)
          # zig cc takes .def export files as direct inputs rather than via -Wl,.
          args+=("${arg#-Wl,}")
          ;;
        @*)
          rsp=${arg#@}
          if [[ -f "$rsp" ]]; then
            filtered=$(mktemp)
            tmp_rsp+=("$filtered")
            tr -d '\r' < "$rsp" \
              | grep -vE '^"?(--target=.*|-Wl,-O[0-9]|-lnode|-Wl,-lnode|-l:libnode\.dll(\.a)?|-Wl,-Bdynamic|-Wl,--disable-auto-image-base|-nodefaultlibs|-nolibc|-static-libgcc|-l:libpthread\.a|-lmsvcrt|-lgcc|-lmingwex|-lmingw32)"?$' \
              | sed -E 's/^("-Wl,)(.*\.def")$/"\2/; s/^-Wl,(.*\.def)$/\1/; s/^("?)-lsynchronization("?)$/\1-lapi-ms-win-core-synch-l1-2-0\2/; s/^("?)(-lgcc_eh|--unwindlib=libunwind)("?)$/\1-lunwind\3/' > "$filtered" || true
            args+=("@$(win_path "$filtered")")
          else
            args+=("$arg")
          fi
          ;;
        *)
          args+=("$arg")
          ;;
      esac
    done
    run_final "$zig" cc "${args[@]}"
    exit $?
    ;;
  *)
    skip_next=0
    for arg in "$@"; do
      if ((skip_next)); then
        skip_next=0
        continue
      fi
      case "$arg" in
        -target)
          skip_next=1
          ;;
        --target=* | -Wl,-O[0-9])
          ;;
        @*)
          rsp=${arg#@}
          if [[ -f "$rsp" ]]; then
            filtered=$(mktemp)
            tmp_rsp+=("$filtered")
            filter_generic_rsp "$rsp" "$filtered"
            args+=("@$(win_path "$filtered")")
          else
            args+=("$arg")
          fi
          ;;
        *)
          args+=("$arg")
          ;;
      esac
    done
    ;;
esac

run_final "$zig" cc "${args[@]}"
