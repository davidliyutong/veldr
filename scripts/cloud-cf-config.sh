#!/usr/bin/env bash
# Generates git-ignored cloud/wrangler.local.toml from cloud/wrangler.toml and the environment:
#   CF_D1_ID              D1 database id (required)
#   CF_DOMAIN             Custom domain, e.g. cloud.veldr.app or cloud.example.com (optional)
#   PUBLIC_URL            Canonical origin, e.g. https://cloud.veldr.app (optional)
#   COOKIE_DOMAIN         Cookie domain for same-site sharing, e.g. veldr.app (optional)
#   CORS_ALLOWED_ORIGINS  Comma-separated allowed origins, e.g. https://m.veldr.app (optional)
#   STUN_URLS             Comma-separated STUN URIs or "none" (optional; Worker defaults to stun:stun.cloudflare.com:3478)
#   CF_TURN_KEY_ID        Cloudflare Realtime TURN key ID (optional; pair with secret CF_TURN_API_TOKEN)
#   TURN_URLS             Comma-separated coturn TURN URIs (optional)
#   TURN_HMAC_ALG         TURN HMAC hash algorithm: SHA-1 or SHA-256 (optional)
#   VAPID_SUBJECT         VAPID contact URI, e.g. mailto:push@veldr.app (optional)
#   CF_PUSH_QUEUE         Optional Cloudflare Queue name for async push relay delivery
#   CF_PREVIEW_D1_ID      Separate D1 database id for Worker Previews (optional; must != CF_D1_ID)
set -euo pipefail
cd "$(dirname "$0")/../cloud"

: "${CF_D1_ID:?CF_D1_ID is required (the D1 database id)}"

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

assert_single_line CF_D1_ID "$CF_D1_ID"
assert_single_line CF_DOMAIN "${CF_DOMAIN:-}"
assert_single_line PUBLIC_URL "${PUBLIC_URL:-}"
assert_single_line COOKIE_DOMAIN "${COOKIE_DOMAIN:-}"
assert_single_line CORS_ALLOWED_ORIGINS "${CORS_ALLOWED_ORIGINS:-}"
assert_single_line STUN_URLS "${STUN_URLS:-}"
assert_single_line CF_TURN_KEY_ID "${CF_TURN_KEY_ID:-}"
assert_single_line TURN_URLS "${TURN_URLS:-}"
assert_single_line TURN_HMAC_ALG "${TURN_HMAC_ALG:-}"
assert_single_line VAPID_SUBJECT "${VAPID_SUBJECT:-}"
assert_single_line CF_PUSH_QUEUE "${CF_PUSH_QUEUE:-}"
assert_single_line CF_PREVIEW_D1_ID "${CF_PREVIEW_D1_ID:-}"

toml_escape() {
  local s="$1"
  case "$s" in
    *$'\n'*|*$'\r'*)
      echo "Invalid TOML value: must not contain newline or carriage return characters" >&2
      exit 1
      ;;
  esac
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  printf '%s' "$s"
}

tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT

d1_escaped="$(toml_escape "$CF_D1_ID")"
domain_escaped="$(toml_escape "${CF_DOMAIN:-}")"

while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in
    'database_id = '*)
      printf 'database_id = "%s"\n' "$d1_escaped"
      ;;
    '# routes = '*)
      if [ -n "${CF_DOMAIN:-}" ]; then
        printf 'routes = [{ pattern = "%s", custom_domain = true }]\n' "$domain_escaped"
      else
        printf '%s\n' "$line"
      fi
      ;;
    '# workers_dev = true')
      if [ -n "${CF_DOMAIN:-}" ]; then
        printf 'workers_dev = true\n'
      else
        printf '%s\n' "$line"
      fi
      ;;
    *)
      printf '%s\n' "$line"
      ;;
  esac
done < wrangler.toml > "$tmp"

if [ -n "${CF_PUSH_QUEUE:-}" ]; then
  q_escaped="$(toml_escape "$CF_PUSH_QUEUE")"
  cat >> "$tmp" <<EOF

[[queues.producers]]
binding = "PUSH_QUEUE"
queue = "${q_escaped}"

[[queues.consumers]]
queue = "${q_escaped}"
max_batch_size = 20
max_batch_timeout = 2
max_retries = 3
EOF
fi

vars_lines=()
if [ -n "${PUBLIC_URL:-}" ]; then
  vars_lines+=("PUBLIC_URL = \"$(toml_escape "$PUBLIC_URL")\"")
fi
if [ -n "${COOKIE_DOMAIN:-}" ]; then
  vars_lines+=("COOKIE_DOMAIN = \"$(toml_escape "$COOKIE_DOMAIN")\"")
fi
if [ -n "${CORS_ALLOWED_ORIGINS:-}" ]; then
  vars_lines+=("CORS_ALLOWED_ORIGINS = \"$(toml_escape "$CORS_ALLOWED_ORIGINS")\"")
fi
if [ -n "${STUN_URLS:-}" ]; then
  vars_lines+=("STUN_URLS = \"$(toml_escape "$STUN_URLS")\"")
fi
if [ -n "${CF_TURN_KEY_ID:-}" ]; then
  vars_lines+=("CF_TURN_KEY_ID = \"$(toml_escape "$CF_TURN_KEY_ID")\"")
fi
if [ -n "${TURN_URLS:-}" ]; then
  vars_lines+=("TURN_URLS = \"$(toml_escape "$TURN_URLS")\"")
fi
if [ -n "${TURN_HMAC_ALG:-}" ]; then
  vars_lines+=("TURN_HMAC_ALG = \"$(toml_escape "$TURN_HMAC_ALG")\"")
fi
if [ -n "${VAPID_SUBJECT:-}" ]; then
  vars_lines+=("VAPID_SUBJECT = \"$(toml_escape "$VAPID_SUBJECT")\"")
fi

if [ "${#vars_lines[@]}" -gt 0 ]; then
  printf '\n[vars]\n' >> "$tmp"
  for v in "${vars_lines[@]}"; do
    printf '%s\n' "$v" >> "$tmp"
  done
fi

if [ -n "${CF_PREVIEW_D1_ID:-}" ]; then
  if [ "$CF_PREVIEW_D1_ID" = "$CF_D1_ID" ]; then
    echo "CF_PREVIEW_D1_ID must not be the production database" >&2
    exit 1
  fi
  preview_escaped="$(toml_escape "$CF_PREVIEW_D1_ID")"
  cat >> "$tmp" <<EOF

# Worker Previews use a dedicated D1 database.
[[previews.d1_databases]]
binding = "DB"
database_id = "${preview_escaped}"
EOF
fi

mv "$tmp" wrangler.local.toml
chmod 600 wrangler.local.toml 2>/dev/null || true
echo "cloud/wrangler.local.toml written"
