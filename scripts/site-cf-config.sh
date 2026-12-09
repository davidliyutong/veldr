#!/usr/bin/env bash
# Generates git-ignored site/wrangler.local.jsonc from site/wrangler.jsonc and
# the environment (or positional argument):
#
#   SITE_DOMAIN    Custom domain, e.g. veldr.app or example.com (optional;
#                  adds apex + www.<domain> routes unless SITE_NO_WWW=1 or
#                  SITE_DOMAIN starts with www.; if omitted, enables workers.dev)
#   CF_ACCOUNT_ID  Cloudflare account id (32 hex chars, optional)
#   GITHUB_REPO    Override vars.GITHUB_REPO, e.g. org/repo (optional)
#   WORKER_NAME    Override Worker name from site/wrangler.jsonc (optional)
#   WORKERS_DEV    Explicitly set workers_dev (1 or 0; optional)
#   SITE_NO_WWW    Set to 1 to skip adding the www.<SITE_DOMAIN> custom-domain route
#
# Examples:
#   SITE_DOMAIN=veldr.app scripts/site-cf-config.sh
#   CF_ACCOUNT_ID=0123456789abcdef0123456789abcdef SITE_DOMAIN=example.com GITHUB_REPO=acme/fork scripts/site-cf-config.sh
set -euo pipefail

site_dir="$(cd "$(dirname "$0")/../site" && pwd)"
cd "$site_dir"

site_domain="${SITE_DOMAIN:-${1:-}}"
account_id="${CF_ACCOUNT_ID:-}"
github_repo="${GITHUB_REPO:-}"
worker_name="${WORKER_NAME:-}"
workers_dev="${WORKERS_DEV:-}"
site_no_www="${SITE_NO_WWW:-0}"

trim() {
  printf '%s' "$1" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//'
}

site_domain="$(trim "$site_domain")"
account_id="$(trim "$account_id")"
github_repo="$(trim "$github_repo")"
worker_name="$(trim "$worker_name")"
workers_dev="$(trim "$workers_dev")"

if [ -n "$site_domain" ]; then
  if ! printf '%s' "$site_domain" | grep -Eq '^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$'; then
    echo "Invalid SITE_DOMAIN: '$site_domain' (expected a bare hostname such as veldr.app or example.com)" >&2
    exit 1
  fi
fi

if [ -n "$account_id" ]; then
  if ! printf '%s' "$account_id" | grep -Eq '^[0-9a-fA-F]{32}$'; then
    echo "Invalid CF_ACCOUNT_ID: expected 32 hex characters" >&2
    exit 1
  fi
fi

if [ -n "$github_repo" ]; then
  if ! printf '%s' "$github_repo" | grep -Eq '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'; then
    echo "Invalid GITHUB_REPO: '$github_repo' (expected owner/repo)" >&2
    exit 1
  fi
fi

if [ -n "$worker_name" ]; then
  if ! printf '%s' "$worker_name" | grep -Eq '^[a-z0-9][a-z0-9-]*$'; then
    echo "Invalid WORKER_NAME: '$worker_name' (expected lowercase letters, digits, and hyphens)" >&2
    exit 1
  fi
fi

if [ -n "$workers_dev" ] && [ "$workers_dev" != "0" ] && [ "$workers_dev" != "1" ]; then
  echo "Invalid WORKERS_DEV: '$workers_dev' (expected 0 or 1)" >&2
  exit 1
fi

tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT

OUT_FILE="$tmp" \
SITE_DOMAIN="$site_domain" \
CF_ACCOUNT_ID="$account_id" \
GITHUB_REPO="$github_repo" \
WORKER_NAME="$worker_name" \
WORKERS_DEV="$workers_dev" \
SITE_NO_WWW="$site_no_www" \
node <<'EOF'
const fs = require('node:fs');
const raw = fs.readFileSync('wrangler.jsonc', 'utf8');
const stripped = raw.replace(/^\s*\/\/.*$/gm, '').replace(/,\s*([}\]])/g, '$1');
const base = JSON.parse(stripped);

const siteDomain = process.env.SITE_DOMAIN || '';
const accountId = process.env.CF_ACCOUNT_ID || '';
const githubRepo = process.env.GITHUB_REPO || '';
const workerName = process.env.WORKER_NAME || '';
const workersDevEnv = process.env.WORKERS_DEV || '';
const noWww = process.env.SITE_NO_WWW === '1';

const out = {};
if (base.$schema) out.$schema = base.$schema;
out.name = workerName || base.name;
if (accountId) out.account_id = accountId;
out.main = base.main;
out.compatibility_date = base.compatibility_date;

if (workersDevEnv === '1') out.workers_dev = true;
else if (workersDevEnv === '0') out.workers_dev = false;
else out.workers_dev = !siteDomain;

if (siteDomain) {
  const routes = [{ pattern: siteDomain, custom_domain: true }];
  if (!noWww && !siteDomain.toLowerCase().startsWith('www.')) {
    routes.push({ pattern: 'www.' + siteDomain, custom_domain: true });
  }
  out.routes = routes;
}

for (const [k, v] of Object.entries(base)) {
  if (k in out || k === 'account_id' || k === 'routes' || k === 'vars') continue;
  out[k] = v;
}

const vars = { ...(base.vars || {}) };
if (githubRepo) vars.GITHUB_REPO = githubRepo;
if (Object.keys(vars).length > 0) out.vars = vars;

fs.writeFileSync(process.env.OUT_FILE, JSON.stringify(out, null, 2) + '\n', 'utf8');
EOF

mv "$tmp" wrangler.local.jsonc
chmod 600 wrangler.local.jsonc 2>/dev/null || true
echo "site/wrangler.local.jsonc written"
