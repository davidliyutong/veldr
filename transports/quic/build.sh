#!/usr/bin/env bash
# Builds the standalone pure-Go quic-go transport helper (`transports/quic/`).
#
# Usage:
#   transports/quic/build.sh host      # Build host binary into dist/quic/<slug>-quic
#   transports/quic/build.sh release   # Cross-compile all release targets + archives + SHA256SUMS
#
# Derives the product slug from APP_SLUG, scripts/brand.env, or backend/shared/lib/brand.ts
# (no hardcoded product name).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"
BRAND_ENV="${ROOT_DIR}/scripts/brand.env"
BRAND_FILE="${ROOT_DIR}/backend/shared/lib/brand.ts"
OUT_ROOT="${OUT_DIR:-${ROOT_DIR}/dist/quic}"
VERSION="${QUIC_VERSION:-0.1.0}"

SLUG="${APP_SLUG:-}"
if [[ -z "${SLUG}" && -f "${BRAND_ENV}" ]]; then
  SLUG="$(sed -n "s/^APP_SLUG=['\"]\{0,1\}\([^'\"]*\)['\"]\{0,1\}$/\1/p" "${BRAND_ENV}" | head -n1)"
fi
if [[ -z "${SLUG}" && -f "${BRAND_FILE}" ]]; then
  SLUG="$(sed -n "s/^export const SLUG = '\(.*\)';$/\1/p" "${BRAND_FILE}")"
fi
if [[ -z "${SLUG}" ]]; then
  echo "error: unable to derive product SLUG from APP_SLUG, ${BRAND_ENV}, or ${BRAND_FILE}" >&2
  exit 1
fi
BIN_BASE="${SLUG}-quic"

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

build_target() {
  local goos="$1"
  local goarch="$2"
  local dest="$3"
  mkdir -p "$(dirname "${dest}")"
  (
    cd "${SCRIPT_DIR}"
    CGO_ENABLED=0 GOOS="${goos}" GOARCH="${goarch}" \
      go build -trimpath -ldflags="-s -w" -o "${dest}" ./cmd/quic-helper
  )
}

mode="${1:-host}"
case "${mode}" in
  host)
    host_os="$(go env GOOS)"
    host_arch="$(go env GOARCH)"
    ext=""
    [[ "${host_os}" == "windows" ]] && ext=".exe"
    bin="${OUT_ROOT}/${BIN_BASE}${ext}"
    echo "==> Building ${BIN_BASE} for ${host_os}/${host_arch} -> ${bin}"
    build_target "${host_os}" "${host_arch}" "${bin}"
    echo "==> Built: $("${bin}" --version) (sha256: $(sha256_file "${bin}"))"
    ;;
  release|all)
    rel_dir="${OUT_ROOT}/release"
    rm -rf "${rel_dir}"
    mkdir -p "${rel_dir}"
    sums_file="${rel_dir}/SHA256SUMS"
    : > "${sums_file}"

    targets=(
      "darwin/arm64"
      "darwin/amd64"
      "linux/amd64"
      "linux/arm64"
      "windows/amd64"
    )

    echo "==> Cross-compiling ${BIN_BASE} v${VERSION} into ${rel_dir}"
    declare -a pin_lines=()
    for target in "${targets[@]}"; do
      goos="${target%/*}"
      goarch="${target#*/}"
      plat="${goos}-${goarch}"
      ext=""
      [[ "${goos}" == "windows" ]] && ext=".exe"
      stage="${rel_dir}/.stage-${plat}"
      rm -rf "${stage}"
      mkdir -p "${stage}"
      bin_name="${BIN_BASE}${ext}"
      build_target "${goos}" "${goarch}" "${stage}/${bin_name}"
      archive="${BIN_BASE}-${plat}.tar.gz"
      tar -C "${stage}" -czf "${rel_dir}/${archive}" "${bin_name}"
      rm -rf "${stage}"
      digest="$(sha256_file "${rel_dir}/${archive}")"
      printf '%s  %s\n' "${digest}" "${archive}" >> "${sums_file}"
      pin_lines+=("    '${plat}': { name: \`\${UPSTREAM}-quic-${plat}.tar.gz\`, sha256: '${digest}' },")
      echo "    ${archive}  ${digest}"
    done

    echo ""
    echo "==> SHA256SUMS written to ${sums_file}"
    echo "==> Suggested backend/scripts/deps.ts pin entry:"
    echo "export const QUIC_TRANSPORT: SubmoduleRelease = {"
    echo "  repo: \`\${UPSTREAM}-quic\`,"
    echo "  version: '${VERSION}',"
    echo "  artifacts: {"
    for line in "${pin_lines[@]}"; do
      echo "${line}"
    done
    echo "  },"
    echo "};"
    ;;
  *)
    echo "usage: $0 [host|release]" >&2
    exit 2
    ;;
esac
