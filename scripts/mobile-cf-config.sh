#!/usr/bin/env bash
# Writes git-ignored mobile/wrangler.local.toml and mobile/public/config.json
# from mobile/wrangler.toml and the environment (or positional arguments), for
# static Cloudflare Workers Assets deployments without checked-out domain config:
#
#   MOBILE_DOMAIN  custom domain, e.g. m.veldr.app or mobile.xxx.yy (optional;
#                  if omitted, keeps *.workers.dev enabled with no custom route)
#   CLOUD_URL      same-site Cloud Worker URL, e.g. https://cloud.veldr.app or
#                  https://cloud.xxx.yy (optional; omit for direct WSS-only mode)
#   WORKER_NAME    override Worker name from mobile/wrangler.toml (optional)
#   WORKERS_DEV    set to 1 to keep *.workers.dev active alongside MOBILE_DOMAIN
#
# Examples:
#   MOBILE_DOMAIN=m.veldr.app CLOUD_URL=https://cloud.veldr.app scripts/mobile-cf-config.sh
#   MOBILE_DOMAIN=mobile.xxx.yy CLOUD_URL=https://cloud.xxx.yy scripts/mobile-cf-config.sh
#   MOBILE_DOMAIN=mobile.xxx.yy scripts/mobile-cf-config.sh   # direct WSS-only mode
set -euo pipefail

mobile_dir="$(cd "$(dirname "$0")/../mobile" && pwd)"
cd "$mobile_dir"

mobile_domain="${MOBILE_DOMAIN:-${1:-}}"
cloud_url="${CLOUD_URL:-${2:-}}"
worker_name="${WORKER_NAME:-}"
workers_dev="${WORKERS_DEV:-0}"

assert_single_line() {
  local name="$1"
  local val="$2"
  case "$val" in
    *$'\n'*|*$'\r'*)
      echo "Invalid ${name}: must not contain newline or carriage return characters" >&2
      exit 1
      ;;
  esac
}

assert_single_line MOBILE_DOMAIN "$mobile_domain"
assert_single_line CLOUD_URL "$cloud_url"
assert_single_line WORKER_NAME "$worker_name"
assert_single_line WORKERS_DEV "$workers_dev"

# Trim surrounding whitespace
mobile_domain="$(printf '%s' "$mobile_domain" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')"
cloud_url="$(printf '%s' "$cloud_url" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')"
worker_name="$(printf '%s' "$worker_name" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')"

if [ -n "$mobile_domain" ]; then
  if ! printf '%s' "$mobile_domain" | grep -Eq '^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$'; then
    echo "Invalid MOBILE_DOMAIN: '$mobile_domain' (expected a bare hostname such as m.veldr.app or mobile.xxx.yy)" >&2
    exit 1
  fi
fi

if [ -n "$worker_name" ]; then
  if ! printf '%s' "$worker_name" | grep -Eq '^[a-z0-9][a-z0-9-]*$'; then
    echo "Invalid WORKER_NAME: '$worker_name' (expected lowercase letters, digits, and hyphens)" >&2
    exit 1
  fi
fi

if [ -n "$cloud_url" ]; then
  while [[ "$cloud_url" == */ ]]; do
    cloud_url="${cloud_url%/}"
  done
  if ! printf '%s' "$cloud_url" | grep -Eq '^(https://[^[:space:]"\\?#@]+|http://(127\.0\.0\.1|localhost)(:[0-9]+)?(/[^[:space:]"\\?#@]*)?)$'; then
    echo "Invalid CLOUD_URL: '$cloud_url' (must be https://... or loopback http://127.0.0.1 / http://localhost, with no credentials/query/fragment)" >&2
    exit 1
  fi
fi

sed_args=()
if [ -n "$worker_name" ]; then
  sed_args+=(-e "s|^name = .*|name = \"$worker_name\"|")
fi
if [ -n "$mobile_domain" ]; then
  sed_args+=(-e "s|^# routes = \[\{ pattern = \"m\.veldr\.app\".*|routes = [{ pattern = \"$mobile_domain\", custom_domain = true }]|")
  if [ "$workers_dev" = "1" ]; then
    sed_args+=(-e "s|^# workers_dev = .*|workers_dev = true|")
  else
    sed_args+=(-e "s|^# workers_dev = .*|workers_dev = false|")
  fi
fi

if [ "${#sed_args[@]}" -gt 0 ]; then
  sed -E "${sed_args[@]}" wrangler.toml > wrangler.local.toml
else
  cp wrangler.toml wrangler.local.toml
fi

mkdir -p public
if [ -n "$cloud_url" ]; then
  printf '{\n  "cloudUrl": "%s"\n}\n' "$cloud_url" > public/config.json
else
  printf '{}\n' > public/config.json
fi

echo "mobile/wrangler.local.toml written"
echo "mobile/public/config.json written"
