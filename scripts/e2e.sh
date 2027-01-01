#!/usr/bin/env bash
# End-to-end tests (make e2e / make e2e-headless): incrementally builds the
# required E2E artifacts into dist/e2e (content-hashed stamps under
# $OUT/.stamps/<stage>.sha256), then runs either the Playwright Electron suite
# or the Bun headless-SSH suite (`--headless`).
#
#   SKIP_WEB=1 scripts/e2e.sh         # reuse the web UI built into <E2E_DIR>/ui
#   SKIP_BUILD=1 scripts/e2e.sh       # reuse dist/e2e without rebuilding
#   SKIP_NATIVE=1 scripts/e2e.sh      # reuse dist/native (CI downloads artifact)
#   E2E_DIR=dist/e2e-b scripts/e2e.sh # build into another directory
#   scripts/e2e.sh --build-only       # build full dist/e2e + desktop/dist, no test run
#   scripts/e2e.sh --headless [args]  # build headless-only artifacts and run Bun SSH suite
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$PWD
# shellcheck source=scripts/load-env.sh
source "$ROOT/scripts/load-env.sh"
load_repo_dotenv "$ROOT"

SLUG=$(sed -n "s/^export const SLUG = '\(.*\)';$/\1/p" backend/shared/lib/brand.ts)
OUT=${E2E_DIR:-dist/e2e}
[[ "$OUT" == /* ]] || OUT="$PWD/$OUT"
# The harness finds the builds there (e2e/harness/paths.ts).
export E2E_DIR="$OUT"

BUILD_ONLY=0
HEADLESS=0
TEST_ARGS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --build-only) BUILD_ONLY=1; shift ;;
    --headless) HEADLESS=1; shift ;;
    *) TEST_ARGS+=("$1"); shift ;;
  esac
done

# This host's platform, as the builds name it.
case "$(uname -s)" in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  *) echo "no end-to-end tests on $(uname -s)" >&2; exit 1 ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) arch=amd64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) echo "no build for $(uname -m)" >&2; exit 1 ;;
esac

# Docker's architecture, empty without a Docker daemon.
darch=""
if command -v docker >/dev/null 2>&1 && darch=$(docker info --format '{{.Architecture}}' 2>/dev/null); then
  case "$darch" in
    x86_64 | amd64) darch=amd64 ;;
    aarch64 | arm64) darch=arm64 ;;
    *) echo "Docker on $darch: no machine build for it" >&2; darch="" ;;
  esac
else
  darch=""
fi
if [[ -z "$darch" && -n "${E2E_REQUIRE_DOCKER:-}" ]]; then
  echo "E2E_REQUIRE_DOCKER is set but Docker is not available" >&2
  exit 1
fi

# Selective / lazy auxiliary build planning when specific spec files are passed.
need_ui=1
need_desktop=1
need_mobile=1
need_plugin_hub=1
need_newer=1
need_docker=0
[[ -n "$darch" ]] && need_docker=1

if ((HEADLESS)); then
  need_ui=0
  need_desktop=0
  need_mobile=0
  need_plugin_hub=0
  # Scope discovery in Bun itself. Only prune the upgrade build for explicit
  # headless files. An option value or a partial filter is never proof.
  exact=1
  for i in "${!TEST_ARGS[@]}"; do
    arg=${TEST_ARGS[i]}
    case "$arg" in
      e2e/headless | ./e2e/headless | e2e/headless/ | ./e2e/headless/) TEST_ARGS[i]=. ;;
      e2e/headless/* | ./e2e/headless/* | "$ROOT"/e2e/headless/*) TEST_ARGS[i]=${arg#*e2e/headless/} ;;
    esac
    arg=${TEST_ARGS[i]#./}
    if [[ "$arg" != *.test.ts || "$arg" == */* || ! -f "$ROOT/e2e/headless/$arg" || "$arg" == nodes.test.ts ]]; then
      exact=0
    fi
  done
  if ((exact && ${#TEST_ARGS[@]} > 0)); then need_newer=0; fi
elif ((BUILD_ONLY == 0 && ${#TEST_ARGS[@]} > 0)); then
  # Inspect positional file arguments (ignoring Playwright flags & their values).
  spec_args=()
  skip_next=0
  for arg in "${TEST_ARGS[@]}"; do
    if ((skip_next)); then
      skip_next=0
      continue
    fi
    case "$arg" in
      -g | --grep | --grep-invert | --shard | --project | --workers | -j | --repeat-each | --retries | --timeout | --reporter | --output | --config | -c)
        skip_next=1
        continue
        ;;
      -*)
        continue
        ;;
    esac
    # Playwright also accepts directories, substrings and regular expressions.
    # Only concrete files give enough information to omit build stages.
    if [[ "$arg" != *.spec.ts || ( ! -f "$ROOT/$arg" && ! -f "$ROOT/e2e/$arg" ) ]]; then
      spec_args=()
      break
    fi
    spec_args+=("$arg")
  done

  if ((${#spec_args[@]} > 0)); then
    need_newer=0
    need_plugin_hub=0
    need_mobile=0
    need_docker=0
    for arg in "${spec_args[@]}"; do
      [[ "$arg" == *nodes* || "$arg" == *ssh.spec.ts* ]] && need_newer=1
      [[ "$arg" == *plugin-restart.spec.ts* ]] && need_plugin_hub=1
      [[ "$arg" == *paired-mobile.spec.ts* || "$arg" == *screenshots* ]] && need_mobile=1
      if [[ -n "$darch" ]]; then
        if [[ "$arg" == *forwards-lifecycle.spec.ts* || "$arg" == *ssh.spec.ts* || "$arg" == *ssh-merge.spec.ts* || "$arg" == *gui.spec.ts* || "$arg" == *layout-pipe.spec.ts* || "$arg" == *drop.spec.ts* || "$arg" == *core-interactions.spec.ts* || "$arg" == *plugin-package.spec.ts* || "$arg" == *screenshots* || "$arg" == *nodes* || "$arg" == *quic* || "$arg" == *sync* || "$arg" == *storage* ]]; then
          need_docker=1
        else
          cand=""
          [[ -f "$ROOT/$arg" ]] && cand="$ROOT/$arg"
          [[ -z "$cand" && -f "$ROOT/e2e/$arg" ]] && cand="$ROOT/e2e/$arg"
          if [[ -n "$cand" ]] && grep -qE 'sshd|SSHMachine|startThrowawaySshd|e2e-sshd' "$cand"; then
            need_docker=1
          fi
        fi
      fi
    done
  fi
fi

# Always honor screenshot config requiring mobile + Docker when running screenshots.
for arg in "${TEST_ARGS[@]+"${TEST_ARGS[@]}"}"; do
  if [[ "$arg" == *playwright.screenshots.config.ts* ]]; then
    need_mobile=1
    [[ -n "$darch" ]] && need_docker=1
  fi
done
[[ -n "${SKIP_WEB:-}" ]] && need_ui=0

# Portable SHA-256 helper.
sha256_of() {
  { sha256sum "$1" 2>/dev/null || shasum -a 256 "$1"; } | cut -d' ' -f1
}

# Skip redundant pnpm installs when node_modules is already fresh.
ensure_pnpm() { # dir
  local dir=$1
  if [[ ! -f "$dir/node_modules/.modules.yaml" || "$dir/pnpm-lock.yaml" -nt "$dir/node_modules/.modules.yaml" ]]; then
    pnpm -C "$dir" install --frozen-lockfile >/dev/null
  fi
}

ensure_client_packages() {
  local need=0 pkg
  for pkg in packages/hub-contract packages/client-core packages/desktop-contract packages/input packages/text packages/session-i18n packages/ui packages/terminal packages/conversation packages/session-views; do
    if [[ -f "$pkg/pnpm-lock.yaml" && ( ! -f "$pkg/node_modules/.modules.yaml" || "$pkg/pnpm-lock.yaml" -nt "$pkg/node_modules/.modules.yaml" ) ]]; then
      need=1
      break
    fi
  done
  if ((need)); then
    bash scripts/install-client-packages.sh >/dev/null
  fi
}

# Content-hashed stamp helpers ($OUT/.stamps/<stage>.sha256).
STAMPS="$OUT/.stamps"
stamp_file() { printf '%s/%s.sha256' "$STAMPS" "$1"; }
stamp_matches() { # stage hash required_path...
  local stage=$1 hash=$2 f
  shift 2
  [[ -f "$(stamp_file "$stage")" ]] || return 1
  [[ "$(cat "$(stamp_file "$stage")")" == "$hash" ]] || return 1
  for f in "$@"; do
    [[ -e "$f" ]] || return 1
  done
  return 0
}
write_stamp() { # stage hash
  mkdir -p "$STAMPS"
  printf '%s\n' "$2" > "$(stamp_file "$1")"
}

# Bun's compile target of a build key (empty: this host's).
target_of() {
  if [[ "$1" != "$os-$arch" ]]; then bun backend/scripts/targets.ts "$1"; fi
}

# Packs a Linux musl machine executable into a production-format .tar.gz archive
# (<slug>-<key>/<slug>) inside dir so SSH deployment skips live gzip.
pack_machine_archive() { # dir key
  local dir=$1 key=$2 name="${SLUG}-$2" tmp archive_tar=(tar)
  if [[ "$(uname -s)" == Darwin ]]; then
    archive_tar+=(--no-xattrs --no-mac-metadata)
  fi
  tmp=$(mktemp -d)
  mkdir -p "$tmp/$name"
  mv "$dir/$name" "$tmp/$name/$SLUG"
  chmod 0755 "$tmp/$name/$SLUG"
  COPYFILE_DISABLE=1 "${archive_tar[@]}" -C "$tmp" -czf "$dir/$name.tar.gz" "$name"
  rm -rf "$tmp"
}

write_machines_sums() { # dir host_key [musl_key]
  local dir=$1 host_key=$2 musl_key=${3:-}
  (
    cd "$dir"
    printf '%s  %s/%s\n' "$(sha256_of "${SLUG}-${host_key}")" "${SLUG}-${host_key}" "$SLUG"
    if [[ -n "$musl_key" && -f "${SLUG}-${musl_key}.tar.gz" ]]; then
      printf '%s  %s\n' "$(sha256_of "${SLUG}-${musl_key}.tar.gz")" "${SLUG}-${musl_key}.tar.gz"
      local member_sha
      member_sha=$(tar -xzf "${SLUG}-${musl_key}.tar.gz" -O "${SLUG}-${musl_key}/${SLUG}" | { sha256sum 2>/dev/null || shasum -a 256; } | cut -d' ' -f1)
      printf '%s  %s/%s\n' "$member_sha" "${SLUG}-${musl_key}" "$SLUG"
    fi
  ) > "$dir/SHA256SUMS"
}

write_host_fake_shims() {
  local bun_bin
  bun_bin=$(command -v bun)
  mkdir -p "$OUT/fakebin"
  local pair name file
  for pair in "kimi:acp" "codex:codex" "claude:claude"; do
    name=${pair%%:*}
    file=${pair#*:}
    cat > "$OUT/fakebin/$name" <<EOF
#!/bin/sh
exec "$bun_bin" --config=/dev/null --no-env-file "$ROOT/e2e/fakes/$file.ts" "\$@"
EOF
    chmod 0755 "$OUT/fakebin/$name"
  done
}

build_linux_fakes() {
  local t tmp
  t=$(target_of "linux-$darch-musl")
  mkdir -p "$OUT/linux-$darch"
  tmp=$(mktemp -d)
  if ! (cd "$tmp" && bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig ${t:+"--target=$t"} \
    "$ROOT/e2e/fakes/main.ts" --outfile "$OUT/linux-$darch/e2e-fakes" >/dev/null); then
    rm -rf "$tmp"
    return 1
  fi
  chmod 0755 "$OUT/linux-$darch/e2e-fakes"
  rm -rf "$tmp"
}

if [[ -z "${SKIP_BUILD:-}" ]]; then
  mkdir -p "$OUT" "$STAMPS"
  ensure_pnpm backend

  # 1. Native helpers (filtered to host + optional Docker musl) and pinned deps (without AI runtime).
  native_targets=("$os-$arch")
  ((need_docker)) && native_targets+=("linux-$darch-musl")

  if [[ -z "${SKIP_NATIVE:-}" ]]; then
    native_req=("dist/native/SHA256SUMS" "dist/native/ghostty-vt.wasm" "dist/native/native-${os}-${arch}.node" "dist/native/termcore-${os}-${arch}" "dist/native/${SLUG}-holder-${os}-${arch}")
    if ((need_docker)); then
      native_req+=("dist/native/native-linux-${darch}-musl.node" "dist/native/termcore-linux-${darch}-musl" "dist/native/${SLUG}-holder-linux-${darch}-musl" "dist/native/gui-helper-linux-${darch}" "dist/native/gpupick-linux-${darch}.so")
    fi
    native_inputs=(native spec/generated/registry.json backend/shared/lib/brand.ts)
    for pn in plugins/*/native; do
      [[ -d "$pn" ]] && native_inputs+=("$pn")
    done
    native_hash=$(bun scripts/e2e-stamp.ts --key "targets=${native_targets[*]}" -- "${native_inputs[@]}")
    if stamp_matches native "$native_hash" "${native_req[@]}"; then
      echo "==> native helpers (cached)"
    else
      echo "==> native helpers (native/build.sh release-e2e ${native_targets[*]})"
      native/build.sh release-e2e "${native_targets[@]}"
      write_stamp native "$native_hash"
    fi
  fi

  deps_hash=$(bun scripts/e2e-stamp.ts --key "skip_ai=1" -- backend/scripts/deps.ts backend/scripts/fetch-deps.ts dist/native/ghostty-vt.wasm)
  if stamp_matches deps "$deps_hash" packages/terminal/src/vt/ghostty-vt.wasm dist/deps/.staged-encoder.json; then
    echo "==> terminal module and encoder (cached)"
  else
    echo "==> terminal module and encoder"
    SKIP_AI_RUNTIME=1 bun backend/scripts/fetch-deps.ts
    write_stamp deps "$deps_hash"
  fi

  # herdr-core (only needed platforms: host + optional linux/$darch).
  hc_platforms="$os/$arch"
  ((need_docker)) && [[ "linux/$darch" != "$hc_platforms" ]] && hc_platforms="$hc_platforms linux/$darch"
  hc_req=("$OUT/hc/hc-${os}-${arch}.gz")
  ((need_docker)) && hc_req+=("$OUT/hc/hc-linux-${darch}.gz")
  hc_hash=$(bun scripts/e2e-stamp.ts --key "platforms=$hc_platforms" -- backend/scripts/hcdist.ts backend/scripts/fetch-hc.ts)
  if stamp_matches hc "$hc_hash" "${hc_req[@]}"; then
    echo "==> herdr-core for $hc_platforms (cached)"
  else
    echo "==> herdr-core for $hc_platforms"
    rm -rf "$OUT/hc" && mkdir -p "$OUT/hc"
    # shellcheck disable=SC2086
    bun backend/scripts/fetch-hc.ts --out "$OUT/hc" $hc_platforms
    write_stamp hc "$hc_hash"
  fi

  # 2. Host fakebin shims (tiny 2-line shims, ~10ms).
  write_host_fake_shims

  # 3. Pre-install needed JS packages before parallel builds.
  if ((need_ui || need_mobile)); then
    ensure_client_packages
  fi
  ((need_ui)) && ensure_pnpm renderer
  ((need_mobile)) && ensure_pnpm mobile

  # 4. Run independent stages in parallel: renderer, mobile, desktop, linux e2e-fakes,
  #    and the first host machine build (which populates $OUT/plugins and $OUT/.shared-stage).
  bg_pids=()
  bg_names=()

  if ((need_ui)); then
    ui_hash=$(bun scripts/e2e-stamp.ts --key "mode=e2e" -- renderer plugins packages spec/tokens.json spec/generated spec/languages.json backend/shared)
    if stamp_matches ui "$ui_hash" "$OUT/ui/index.html"; then
      echo "==> renderer (cached)"
    else
      (
        echo "==> renderer"
        (cd renderer && pnpm exec tsc --noEmit -p . && pnpm exec vite build --mode e2e --outDir "$OUT/ui" --emptyOutDir >/dev/null)
        write_stamp ui "$ui_hash"
      ) &
      bg_pids+=($!)
      bg_names+=("renderer")
    fi
  fi

  if ((need_mobile)); then
    mobile_hash=$(bun scripts/e2e-stamp.ts -- mobile packages spec/tokens.json spec/generated backend/shared)
    if stamp_matches mobile "$mobile_hash" "$OUT/mobile/index.html"; then
      echo "==> mobile PWA (cached)"
    else
      (
        echo "==> mobile PWA"
        (cd mobile && pnpm run build >/dev/null)
        rm -rf "$OUT/mobile" && mkdir -p "$OUT" && cp -R mobile/dist "$OUT/mobile"
        write_stamp mobile "$mobile_hash"
      ) &
      bg_pids+=($!)
      bg_names+=("mobile")
    fi
  fi

  if ((need_desktop)) && [[ -d desktop/node_modules/electron ]]; then
    desktop_hash=$(bun scripts/e2e-stamp.ts -- desktop packages plugins backend/shared)
    if stamp_matches desktop "$desktop_hash" desktop/dist/main.cjs desktop/dist/preload.cjs desktop/dist/frames.cjs; then
      echo "==> desktop app (cached)"
    else
      (
        echo "==> desktop app"
        pnpm -C desktop build >/dev/null
        write_stamp desktop "$desktop_hash"
      ) &
      bg_pids+=($!)
      bg_names+=("desktop")
    fi
  fi

  if ((need_docker)); then
    fakes_hash=$(bun scripts/e2e-stamp.ts --key "darch=$darch" -- e2e/fakes scripts/lib/playgroundSample.mjs)
    if stamp_matches fakes "$fakes_hash" "$OUT/linux-$darch/e2e-fakes"; then
      echo "==> fake agent and X program for linux/$darch (cached)"
    else
      (
        echo "==> fake agent and X program for linux/$darch (single e2e-fakes)"
        build_linux_fakes
        write_stamp fakes "$fakes_hash"
      ) &
      bg_pids+=($!)
      bg_names+=("linux-fakes")
    fi
  fi

  # Machine build inputs & flags.
  # Allow partial dist/native in non-release E2E builds (also when SKIP_NATIVE=1
  # reuses a local release-e2e build).
  common=(--all-plugins --hc "$OUT/hc" --encoder dist/deps/encoder --native dist/native --shared-stage "$OUT/.shared-stage" --no-require-all-native)
  bash scripts/plugin-assets.sh

  V1="0.0.0-1-g0000001"
  V2="0.0.0-2-g0000002"
  musl_key=""
  ((need_docker)) && musl_key="linux-$darch-musl"

  host_inputs=(backend plugins packages spec/plugin-roots.json spec/plugin-distribution.json spec/generated spec/tokens.json spec/languages.json dist/native/SHA256SUMS dist/deps/.staged-encoder.json "$OUT/hc")

  plugins_hash=$(bun scripts/e2e-stamp.ts --key "targets=${native_targets[*]}" --key "no_req_all=1" -- "${host_inputs[@]}")
  v1_host_hash=$(bun scripts/e2e-stamp.ts --key "v=$V1" --key "k=$os-$arch" --key "p=$plugins_hash" -- native/rust)
  v1_musl_hash=$(bun scripts/e2e-stamp.ts --key "v=$V1" --key "k=$musl_key" --key "p=$plugins_hash" -- native/rust)
  v2_host_hash=$(bun scripts/e2e-stamp.ts --key "v=$V2" --key "k=$os-$arch" --key "p=$plugins_hash" -- native/rust)
  v2_musl_hash=$(bun scripts/e2e-stamp.ts --key "v=$V2" --key "k=$musl_key" --key "p=$plugins_hash" -- native/rust)
  phub_hash=$(bun scripts/e2e-stamp.ts --key "v=$V1" --key "k=$os-$arch" --key "p=$plugins_hash" -- native/rust backend/hosts/bun/testdata/plugin-hub.ts)

  # Invalidate shared-stage if backend/plugin/icon sources changed.
  if ! stamp_matches shared-stage "$plugins_hash" "$OUT/plugins/SHA256SUMS" "$OUT/.shared-stage/icons.js.gz"; then
    rm -rf "$OUT/.shared-stage" "$OUT/plugins"
  fi

  # Step 4a: Build host v1 FIRST (populates $OUT/plugins and $OUT/.shared-stage/icons.js.gz).
  if stamp_matches machines-v1-host "$v1_host_hash" "$OUT/machines/${SLUG}-${os}-${arch}" "$OUT/hub" "$OUT/plugins/SHA256SUMS"; then
    echo "==> host machine build $V1 (cached)"
  else
    echo "==> host machine build $V1 (staging plugins + shared-stage)"
    mkdir -p "$OUT/machines"
    plugin_args=(--plugins-out "$OUT/plugins")
    [[ -f "$OUT/plugins/SHA256SUMS" ]] && plugin_args=(--plugins-in "$OUT/plugins")
    bun backend/scripts/build.ts --out "$OUT/machines/${SLUG}-${os}-${arch}" --version "$V1" "${common[@]}" "${plugin_args[@]}" >/dev/null
    # macOS can retain a previous signature for an executed inode.
    cp "$OUT/machines/${SLUG}-${os}-${arch}" "$OUT/hub.tmp"
    mv -f "$OUT/hub.tmp" "$OUT/hub"
    write_stamp shared-stage "$plugins_hash"
    write_stamp machines-v1-host "$v1_host_hash"
  fi

  # Step 4b: Remaining machine builds in two parallel pipelines grouped by Rust
  # target triple (host pipeline vs musl pipeline) so two concurrent cargo runs
  # never race on $CARGO_TARGET_DIR/$triple/release/host between lock release
  # and `install`. Both pipelines reuse --plugins-in and --shared-stage.
  run_host_v2=0
  run_phub=0
  if ((need_newer)); then
    if stamp_matches machines-v2-host "$v2_host_hash" "$OUT/machines-newer/${SLUG}-${os}-${arch}" "$OUT/hub-newer"; then
      echo "==> host machine build $V2 (cached)"
    else
      run_host_v2=1
    fi
  fi
  if ((need_plugin_hub)); then
    if stamp_matches plugin-hub "$phub_hash" "$OUT/plugin-hub"; then
      echo "==> plugin-hub (cached)"
    else
      run_phub=1
    fi
  fi
  if ((run_host_v2 || run_phub)); then
    (
      if ((run_host_v2)); then
        echo "==> host machine build $V2"
        mkdir -p "$OUT/machines-newer"
        bun backend/scripts/build.ts --out "$OUT/machines-newer/${SLUG}-${os}-${arch}" --version "$V2" "${common[@]}" --plugins-in "$OUT/plugins" >/dev/null
        cp "$OUT/machines-newer/${SLUG}-${os}-${arch}" "$OUT/hub-newer.tmp"
        mv -f "$OUT/hub-newer.tmp" "$OUT/hub-newer"
        write_stamp machines-v2-host "$v2_host_hash"
      fi
      if ((run_phub)); then
        echo "==> plugin-hub"
        bun backend/scripts/build.ts --out "$OUT/plugin-hub" --version "$V1" --main backend/hosts/bun/testdata/plugin-hub.ts "${common[@]}" --plugins-in "$OUT/plugins" >/dev/null
        write_stamp plugin-hub "$phub_hash"
      fi
    ) &
    bg_pids+=($!)
    bg_names+=("host-pipeline")
  fi

  run_musl_v1=0
  run_musl_v2=0
  if ((need_docker)); then
    if stamp_matches machines-v1-musl "$v1_musl_hash" "$OUT/machines/${SLUG}-${musl_key}.tar.gz"; then
      echo "==> ssh machine build $V1 ($musl_key, cached)"
    else
      run_musl_v1=1
    fi
    if ((need_newer)); then
      if stamp_matches machines-v2-musl "$v2_musl_hash" "$OUT/machines-newer/${SLUG}-${musl_key}.tar.gz"; then
        echo "==> ssh machine build $V2 ($musl_key, cached)"
      else
        run_musl_v2=1
      fi
    fi
  fi
  if ((run_musl_v1 || run_musl_v2)); then
    (
      t=$(target_of "$musl_key")
      if ((run_musl_v1)); then
        echo "==> ssh machine build $V1 ($musl_key)"
        mkdir -p "$OUT/machines"
        bun backend/scripts/build.ts --out "$OUT/machines/${SLUG}-${musl_key}" --version "$V1" --target "$t" "${common[@]}" --plugins-in "$OUT/plugins" >/dev/null
        pack_machine_archive "$OUT/machines" "$musl_key"
        write_stamp machines-v1-musl "$v1_musl_hash"
      fi
      if ((run_musl_v2)); then
        echo "==> ssh machine build $V2 ($musl_key)"
        mkdir -p "$OUT/machines-newer"
        bun backend/scripts/build.ts --out "$OUT/machines-newer/${SLUG}-${musl_key}" --version "$V2" --target "$t" "${common[@]}" --plugins-in "$OUT/plugins" >/dev/null
        pack_machine_archive "$OUT/machines-newer" "$musl_key"
        write_stamp machines-v2-musl "$v2_musl_hash"
      fi
    ) &
    bg_pids+=($!)
    bg_names+=("musl-pipeline")
  fi

  # Wait for all parallel build stages, failing if any exited non-zero.
  bg_failed=0
  for i in "${!bg_pids[@]}"; do
    if ! wait "${bg_pids[$i]}"; then
      echo "e2e build stage failed: ${bg_names[$i]}" >&2
      bg_failed=1
    fi
  done
  ((bg_failed == 0)) || exit 1

  # Write SHA256SUMS for machines/ and machines-newer/ (fast; hashes prebuilt files).
  write_machines_sums "$OUT/machines" "$os-$arch" "$musl_key"
  if ((need_newer)) && [[ -d "$OUT/machines-newer" ]]; then
    write_machines_sums "$OUT/machines-newer" "$os-$arch" "$musl_key"
  fi
fi

if ((need_docker)) && [[ -n "$darch" ]]; then
  # Cached by Docker: rebuilt only when e2e/sshd changes.
  echo "==> sshd image"
  docker build -q --label "${SLUG}.e2e=1" -t "${SLUG}-e2e-sshd" e2e/sshd >/dev/null
fi

if ((BUILD_ONLY)); then
  echo "==> e2e build complete ($OUT)"
  exit 0
fi

if ((HEADLESS)); then
  cd "$ROOT/e2e/headless"
  exec bun test "${TEST_ARGS[@]+"${TEST_ARGS[@]}"}"
fi

# Even with prebuilt apps, Playwright imports the inspection contract
# during discovery and the hot-update test starts a source renderer.
if [[ -n "${SKIP_BUILD:-}" ]]; then
  ensure_client_packages
  ensure_pnpm renderer
  bun backend/scripts/fetch-deps.ts --only vt
fi
ensure_pnpm e2e

# On Linux, start an isolated ephemeral D-Bus session + unlocked Secret Service
# (gnome-keyring-daemon) in a private temp dir so Electron's safeStorage works
# without touching any user keyring or weakening production fail-closed checks.
E2E_KR_DIR=""
E2E_DBUS_PID=""
E2E_KR_PID=""
cleanup_keyring() {
  [[ -n "$E2E_KR_PID" ]] && kill "$E2E_KR_PID" 2>/dev/null || true
  [[ -n "$E2E_DBUS_PID" ]] && kill "$E2E_DBUS_PID" 2>/dev/null || true
  [[ -n "$E2E_KR_PID" ]] && wait "$E2E_KR_PID" 2>/dev/null || true
  [[ -n "$E2E_DBUS_PID" ]] && wait "$E2E_DBUS_PID" 2>/dev/null || true
  [[ -n "$E2E_KR_DIR" ]] && rm -rf "$E2E_KR_DIR" || true
}
if [[ "$os" == linux && -z "${E2E_DBUS_SESSION_BUS_ADDRESS:-}" ]]; then
  if command -v dbus-daemon >/dev/null 2>&1 && command -v gnome-keyring-daemon >/dev/null 2>&1; then
    trap cleanup_keyring EXIT
    E2E_KR_DIR=$(mktemp -d "/tmp/${SLUG}-e2e-kr-XXXXXX")
    mkdir -p "$E2E_KR_DIR/run" "$E2E_KR_DIR/data" "$E2E_KR_DIR/config" "$E2E_KR_DIR/cache"
    chmod 700 "$E2E_KR_DIR" "$E2E_KR_DIR/run"
    dbus_sock="$E2E_KR_DIR/run/bus"
    dbus-daemon --session --address="unix:path=$dbus_sock" --nofork --nopidfile >/dev/null 2>&1 &
    E2E_DBUS_PID=$!
    for _ in $(seq 1 100); do
      [[ -S "$dbus_sock" ]] && break
      sleep 0.05
    done
    if [[ -S "$dbus_sock" ]]; then
      export E2E_DBUS_SESSION_BUS_ADDRESS="unix:path=$dbus_sock"
      env -i \
        HOME="$E2E_KR_DIR" \
        XDG_DATA_HOME="$E2E_KR_DIR/data" \
        XDG_CONFIG_HOME="$E2E_KR_DIR/config" \
        XDG_CACHE_HOME="$E2E_KR_DIR/cache" \
        XDG_RUNTIME_DIR="$E2E_KR_DIR/run" \
        DBUS_SESSION_BUS_ADDRESS="$E2E_DBUS_SESSION_BUS_ADDRESS" \
        PATH="/usr/bin:/bin" \
        gnome-keyring-daemon --unlock --foreground --components=secrets <<<"" >/dev/null 2>&1 &
      E2E_KR_PID=$!
      for _ in $(seq 1 100); do
        if [[ -S "$E2E_KR_DIR/run/keyring/control" ]]; then
          if ! command -v dbus-send >/dev/null 2>&1 \
            || DBUS_SESSION_BUS_ADDRESS="$E2E_DBUS_SESSION_BUS_ADDRESS" dbus-send --session --dest=org.freedesktop.DBus --type=method_call --print-reply /org/freedesktop/DBus org.freedesktop.DBus.NameHasOwner string:org.freedesktop.secrets 2>/dev/null | grep -q 'boolean true'; then
            break
          fi
        fi
        sleep 0.05
      done
    fi
  else
    echo "note: dbus-daemon or gnome-keyring-daemon not found; Electron safeStorage may be unavailable on Linux" >&2
  fi
fi

if [[ "$os" == linux && -z "${DISPLAY:-}" && -z "${WAYLAND_DISPLAY:-}" ]]; then
  if command -v xvfb-run >/dev/null 2>&1; then
    echo "==> headless Linux: wrapping Playwright in xvfb-run"
    xvfb-run -a -s "-screen 0 2200x1300x24" pnpm -C e2e exec playwright test "${TEST_ARGS[@]+"${TEST_ARGS[@]}"}"
    exit $?
  fi
  echo "note: no DISPLAY/WAYLAND_DISPLAY and no xvfb-run; desktop Electron tests will skip" >&2
fi
pnpm -C e2e exec playwright test "${TEST_ARGS[@]+"${TEST_ARGS[@]}"}"
