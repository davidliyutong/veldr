#!/usr/bin/env bash
# Stage 2: The Electron desktop app on macOS, Windows and Linux.
#
# Runs the Stage 1 compiled Bun hub executable (`<slug> desktop`) directly
# and bundles all 6 Stage 1 machine release archives (<slug>-<platform>.tar.gz
# + SHA256SUMS) into the app (release and dev alike), so Desktop and CLI
# share the exact same hub runtime and remote deployment binaries.
#
#   build    ensures Stage 1 archives exist (runs scripts/build.sh unless
#            STAGE1_ARCHIVES is provided), stages the host hub binary + all
#            6 machine archives + licenses into dist/desktop-stage, and
#            builds the Electron shell
#   app      build, then the unpacked app in dist/desktop/<os>[-<arch>][-unpacked]/
#   dist     build, then the installers: macOS DMG and zip, Windows NSIS
#            setup, Linux AppImage and deb
#   install  (macOS) the .app, copied over INSTALL_DIR/<app> (default
#            /Applications)
#   dev      build, then unpackaged Electron against the compiled hub binary
#            (`make dev-desktop-build`; for source mode with Vite HMR and hub
#            auto-restart, use `make dev-desktop` / `scripts/dev-desktop.sh`)
#
# Stage 2 CI inputs:
#   STAGE1_ARCHIVES=<dir>   directory holding Stage 1's 6 *.tar.gz + SHA256SUMS
#   STAGE1_HUB_EXE=<file>   explicit Stage 1 hub binary (required when os=win
#                           and STAGE1_ARCHIVES is used)
#   STAGE1_AI_RUNTIME=<dir> explicit Hub-only local AI runtime directory
#   STAGE1_RTC_BIN=<file>   explicit Go/Pion WebRTC helper binary (<slug>-rtc[.exe])
#   SKIP_AI_RUNTIME=1       omit the Hub-only local AI runtime when unset
#   SKIP_BUILD=1            package what `build` already staged
set -euo pipefail
cd "$(dirname "$0")/.."

mode=${1:-dist}
case "$mode" in build|app|dist|install|dev) ;; *) echo "usage: $0 build|app|dist|install|dev" >&2; exit 2 ;; esac
case "$(uname -s)" in
  Darwin) host=mac ;;
  Linux) host=linux ;;
  MINGW*|MSYS*|CYGWIN*) host=win ;;
  *) echo "unsupported system $(uname -s)" >&2; exit 1 ;;
esac
os=${DESKTOP_OS:-$host}
case "$os" in
  mac|win|linux) ;;
  *) echo "DESKTOP_OS must be mac, win or linux" >&2; exit 2 ;;
esac
DESKTOP_ARCH=${ARCH:-$(node -p process.arch)}
case "$DESKTOP_ARCH" in
  arm64|x64) ;;
  *) echo "ARCH must be arm64 or x64" >&2; exit 2 ;;
esac
if [[ "$os" == win && "$DESKTOP_ARCH" != x64 ]]; then
  echo "The Windows app is built for x64." >&2
  exit 2
fi
if [[ "$os" != "$host" && "$mode" != build && "$mode" != app ]]; then
  echo "Installers and development runs are built on their own system ($os)." >&2
  exit 2
fi
if [[ "$mode" == dev && "$DESKTOP_ARCH" != "$(node -p process.arch)" ]]; then
  echo "Development requires the host Node/Electron architecture." >&2
  exit 2
fi
if [[ "$mode" == install && "$os" != mac ]]; then
  echo "install copies the macOS app; use the installers elsewhere (mode dist)." >&2
  exit 2
fi
export DESKTOP_OS="$os"
export DESKTOP_ARCH

INSTALL_DIR=${INSTALL_DIR:-/Applications}
if [[ "$mode" == install && ! ( -d "$INSTALL_DIR" && -w "$INSTALL_DIR" ) ]]; then
  echo "$INSTALL_DIR is not a writable directory." >&2
  exit 1
fi

# The app's version is its hub's (electron-builder.cjs reads VERSION).
source scripts/version.sh

slug=$(sed -n "s/^export const SLUG = '\(.*\)';$/\1/p" backend/shared/lib/brand.ts)
cpu=${DESKTOP_ARCH/x64/amd64}
stage=dist/desktop-stage

if [[ -z "${SKIP_BUILD:-}" ]]; then
  if [[ -n "${STAGE1_ARCHIVES:-}" && -z "${STAGE1_HUB_EXE:-}" && "$os" == win ]]; then
    echo "STAGE1_HUB_EXE is required when STAGE1_ARCHIVES is set for Windows." >&2
    exit 2
  fi
  archives_dir=${STAGE1_ARCHIVES:-}
  if [[ -z "$archives_dir" ]]; then
    echo "==> Stage 1: building full cross-platform binaries"
    WITH_WINDOWS=$([[ "$os" == win ]] && echo 1 || echo 0) scripts/build.sh
    archives_dir=dist/release
  fi

  rm -rf "$stage"
  mkdir -p "$stage/bin" "$stage/machines" "$stage/licenses"

  # Copy all 6 Stage 1 machine release archives + SHA256SUMS.
  cp "$archives_dir/SHA256SUMS" "$stage/machines/SHA256SUMS"
  for k in linux-amd64 linux-arm64 linux-amd64-musl linux-arm64-musl darwin-amd64 darwin-arm64; do
    cp "$archives_dir/$slug-$k.tar.gz" "$stage/machines/$slug-$k.tar.gz"
  done

  # Extract third-party licenses from a Stage 1 archive so Stage 2 needs no
  # separate backend/web build when STAGE1_ARCHIVES is supplied.
  ref_pkg="$slug-linux-amd64"
  tmp_lic=$(mktemp -d)
  tar -xzf "$archives_dir/$ref_pkg.tar.gz" -C "$tmp_lic" "$ref_pkg/licenses.md" "$ref_pkg/licenses"
  cp "$tmp_lic/$ref_pkg/licenses.md" "$stage/licenses/licenses.md"
  cp -R "$tmp_lic/$ref_pkg/licenses/herdr-core" "$stage/licenses/herdr-core"
  cp -R "$tmp_lic/$ref_pkg/licenses/herdr-detect" "$stage/licenses/herdr-detect"
  cp -R "$tmp_lic/$ref_pkg/licenses/encoder" "$stage/licenses/encoder"
  rm -rf "$tmp_lic"

  # Place this desktop target's Stage 1 compiled Bun hub executable.
  # Unless STAGE1_HUB_EXE is explicitly given, POSIX targets always extract
  # the hub from the selected Stage 1 archive so an older dist/<slug>-<key>
  # from a previous local build cannot be mixed with newer machine archives.
  if [[ -n "${STAGE1_HUB_EXE:-}" ]]; then
    if [[ "$os" == win ]]; then
      cp "$STAGE1_HUB_EXE" "$stage/bin/$slug.exe"
    else
      cp "$STAGE1_HUB_EXE" "$stage/bin/$slug"
      chmod 755 "$stage/bin/$slug"
    fi
  elif [[ "$os" == win ]]; then
    cp "dist/$slug-windows-amd64.exe" "$stage/bin/$slug.exe"
  else
    hub_os=$([[ "$os" == mac ]] && echo darwin || echo linux)
    hub_key="$hub_os-$cpu"
    tar -xzf "$archives_dir/$slug-$hub_key.tar.gz" -O "$slug-$hub_key/$slug" > "$stage/bin/$slug"
    chmod 755 "$stage/bin/$slug"
  fi

  # Optional Go/Pion WebRTC helper binary (<slug>-rtc[.exe]) staged beside the
  # hub binary so packaged apps support Cloud WebRTC automatically when built.
  case "$os" in
    mac) rtc_plat="darwin-$cpu"; rtc_ext="" ;;
    win) rtc_plat="windows-$cpu"; rtc_ext=".exe" ;;
    *) rtc_plat="linux-$cpu"; rtc_ext="" ;;
  esac
  rtc_name="$slug-rtc$rtc_ext"
  host_cpu=$(node -p process.arch)
  host_cpu=${host_cpu/x64/amd64}
  if [[ -n "${STAGE1_RTC_BIN:-}" ]]; then
    if [[ ! -f "$STAGE1_RTC_BIN" ]]; then
      echo "STAGE1_RTC_BIN file not found: $STAGE1_RTC_BIN" >&2
      exit 2
    fi
    echo "==> staging WebRTC helper from $STAGE1_RTC_BIN"
    cp "$STAGE1_RTC_BIN" "$stage/bin/$rtc_name"
  elif [[ -f "dist/webrtc/$slug-rtc-$rtc_plat$rtc_ext" ]]; then
    echo "==> staging WebRTC helper from dist/webrtc/$slug-rtc-$rtc_plat$rtc_ext"
    cp "dist/webrtc/$slug-rtc-$rtc_plat$rtc_ext" "$stage/bin/$rtc_name"
  elif [[ -f "dist/webrtc/release/$slug-rtc-$rtc_plat.tar.gz" ]]; then
    echo "==> staging WebRTC helper from dist/webrtc/release/$slug-rtc-$rtc_plat.tar.gz"
    tar -xzf "dist/webrtc/release/$slug-rtc-$rtc_plat.tar.gz" -O "$rtc_name" > "$stage/bin/$rtc_name"
  elif [[ -f "$archives_dir/$slug-rtc-$rtc_plat.tar.gz" ]]; then
    echo "==> staging WebRTC helper from $archives_dir/$slug-rtc-$rtc_plat.tar.gz"
    tar -xzf "$archives_dir/$slug-rtc-$rtc_plat.tar.gz" -O "$rtc_name" > "$stage/bin/$rtc_name"
  elif [[ "$os" == "$host" && "$cpu" == "$host_cpu" && -f "dist/webrtc/$rtc_name" ]]; then
    echo "==> staging WebRTC helper from dist/webrtc/$rtc_name"
    cp "dist/webrtc/$rtc_name" "$stage/bin/$rtc_name"
  fi
  if [[ "$os" != win && -f "$stage/bin/$rtc_name" ]]; then
    chmod 755 "$stage/bin/$rtc_name"
  fi

  # Hub-only local AI runtime (llama.cpp + sherpa-onnx workers).
  # Precedence (unless SKIP_AI_RUNTIME=1 and STAGE1_AI_RUNTIME is unset):
  #   1. Explicit STAGE1_AI_RUNTIME=<dir> (fails if missing)
  #   2. In-repo staged dirs: dist/ai-runtime-<plat>, dist/ai-runtime,
  #      dist/deps/ai-runtime/<plat>
  #   3. Stage 1 archive: $archives_dir/<slug>-ai-runtime-<plat>.{tar.gz,zip}
  #   4. Auto-fetch pinned release via backend/scripts/fetch-deps.ts
  case "$os" in
    mac) ai_plat="darwin-$cpu" ;;
    win) ai_plat="windows-$cpu" ;;
    *) ai_plat="linux-$cpu" ;;
  esac
  if [[ -n "${STAGE1_AI_RUNTIME:-}" ]]; then
    if [[ ! -d "$STAGE1_AI_RUNTIME" ]]; then
      echo "STAGE1_AI_RUNTIME directory not found: $STAGE1_AI_RUNTIME" >&2
      exit 2
    fi
    echo "==> staging Hub AI runtime from $STAGE1_AI_RUNTIME"
    cp -RP "${STAGE1_AI_RUNTIME%/}" "$stage/ai-runtime"
  elif [[ "${SKIP_AI_RUNTIME:-}" != 1 ]]; then
    ai_runtime_src=
    for cand in "dist/ai-runtime-$ai_plat" "dist/ai-runtime" "dist/deps/ai-runtime/$ai_plat"; do
      if [[ -d "$cand" ]]; then
        ai_runtime_src=$cand
        break
      fi
    done
    if [[ -n "$ai_runtime_src" ]]; then
      echo "==> staging Hub AI runtime from $ai_runtime_src"
      cp -RP "${ai_runtime_src%/}" "$stage/ai-runtime"
    elif [[ "$os" == win && -f "$archives_dir/$slug-ai-runtime-$ai_plat.zip" ]]; then
      echo "==> staging Hub AI runtime from $archives_dir/$slug-ai-runtime-$ai_plat.zip"
      mkdir -p "$stage/ai-runtime"
      if command -v unzip >/dev/null 2>&1; then
        unzip -q "$archives_dir/$slug-ai-runtime-$ai_plat.zip" -d "$stage/ai-runtime"
      else
        tar -xf "$archives_dir/$slug-ai-runtime-$ai_plat.zip" -C "$stage/ai-runtime"
      fi
    elif [[ -f "$archives_dir/$slug-ai-runtime-$ai_plat.tar.gz" ]]; then
      echo "==> staging Hub AI runtime from $archives_dir/$slug-ai-runtime-$ai_plat.tar.gz"
      mkdir -p "$stage/ai-runtime"
      tar -xzf "$archives_dir/$slug-ai-runtime-$ai_plat.tar.gz" -C "$stage/ai-runtime"
    else
      echo "==> fetching pinned Hub AI runtime ($ai_plat)"
      bun backend/scripts/fetch-deps.ts --only ai-runtime --platform "$ai_plat"
      echo "==> staging Hub AI runtime from dist/deps/ai-runtime/$ai_plat"
      cp -RP "dist/deps/ai-runtime/$ai_plat" "$stage/ai-runtime"
    fi
  fi

  pnpm -C desktop install --frozen-lockfile
  pnpm -C desktop build
fi

# Signing secrets the release workflow passes are empty when they are not
# set; electron-builder would take an empty CSC_LINK as a path (the current
# directory) instead of signing ad hoc.
for v in CSC_LINK CSC_KEY_PASSWORD APPLE_ID APPLE_TEAM_ID APPLE_APP_SPECIFIC_PASSWORD; do
  [[ -n "${!v:-}" ]] || unset "$v"
done
builder=(pnpm -C desktop exec electron-builder "--$os" "--$DESKTOP_ARCH" --publish never)
case "$mode" in
  build) ;;
  dev)
    env_prefix=$(node -p "'${slug}'.toUpperCase().replaceAll('-', '_') + '_'")
    hub_bin_var="${env_prefix}HUB_BIN"
    agent_dir_var="${env_prefix}AGENT_DIR"
    ai_runtime_var="${env_prefix}AI_RUNTIME_DIR"
    rtc_bin_var="${env_prefix}RTC_BIN"
    hub_exe="$slug$([[ "$os" == win ]] && echo .exe || true)"
    rtc_exe="$slug-rtc$([[ "$os" == win ]] && echo .exe || true)"
    export "${hub_bin_var}=${!hub_bin_var:-$PWD/$stage/bin/$hub_exe}"
    export "${agent_dir_var}=${!agent_dir_var:-$PWD/$stage/machines}"
    if [[ -d "$PWD/$stage/ai-runtime" ]]; then
      export "${ai_runtime_var}=${!ai_runtime_var:-$PWD/$stage/ai-runtime}"
    fi
    if [[ -f "$PWD/$stage/bin/$rtc_exe" ]]; then
      export "${rtc_bin_var}=${!rtc_bin_var:-$PWD/$stage/bin/$rtc_exe}"
    fi
    pnpm -C desktop start
    ;;
  app|install) "${builder[@]}" --dir ;;
  dist) "${builder[@]}" ;;
esac
[[ "$mode" == install ]] || exit 0

name=$(sed -n "s/^export const APP_NAME = '\\(.*\\)';$/\\1/p" web/src/brand.ts)
built=dist/desktop/mac$([[ "$DESKTOP_ARCH" == x64 ]] || echo "-$DESKTOP_ARCH")/$name.app
dest=$INSTALL_DIR/$name.app
if [[ ! -d "$built" ]]; then
  echo "electron-builder made no $built (ARCH=$DESKTOP_ARCH); nothing installed." >&2
  exit 1
fi
main="^$dest/Contents/MacOS/$name( |\$)"
reopen=
if pgrep -f "$main" >/dev/null; then
  echo "==> quitting $dest"
  reopen=1
  pkill -TERM -f "$main" || true
  for _ in $(seq 60); do
    pgrep -f "$main" >/dev/null || break
    sleep 0.5
  done
  if pgrep -f "$main" >/dev/null; then
    echo "$name did not quit within 30 s; quit it and run this again." >&2
    exit 1
  fi
fi
echo "==> installing $dest"
tmp=$INSTALL_DIR/.$name.app.installing
rm -rf "$tmp"
ditto "$built" "$tmp"
rm -rf "$dest"
mv "$tmp" "$dest"
if [[ -n "$reopen" ]]; then
  echo "==> reopening $name"
  open "$dest"
fi
