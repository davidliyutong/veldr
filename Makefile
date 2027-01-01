# Common tasks; see CONTRIBUTING.md and AGENTS.md.
SLUG := $(shell sed -n "s/^export const SLUG = '\(.*\)';$$/\1/p" backend/shared/lib/brand.ts)
# This host as <os>-<arch> (darwin-arm64, linux-amd64…).
HOST_PLATFORM := $(shell scripts/platform.sh)
EXT  := plugins/vscode/bridge
# Deployment configs (D1 id, custom domains, vars) live in git-ignored
# wrangler.local.* files created by `*-cf-init` / `*-cf-config`. Without them
# the committed open-source templates are used.
CLOUD_WRANGLER_CONFIG = $(if $(wildcard cloud/wrangler.local.toml),wrangler.local.toml,wrangler.toml)
MOBILE_WRANGLER_CONFIG = $(if $(wildcard mobile/wrangler.local.toml),wrangler.local.toml,wrangler.toml)
SITE_WRANGLER_CONFIG = $(if $(wildcard site/wrangler.local.jsonc),wrangler.local.jsonc,wrangler.jsonc)

.PHONY: test-offline deps deps-js build plugins-dev native native-test test test-cloud test-extended test-databases test-gui-latency test-grammars test-changed test-linux test-win test-remote check tokens it e2e e2e-headless e2e-changed screenshots ci-local test-doctor test-clean dev-hub desktop-app desktop-dist desktop-install desktop-icons dev-desktop dev-desktop-build dev-cloud dev-cloud-worker dev-mobile cloud-cf-init cloud-cf-config cloud-cf-secrets cloud-preview cloud-deploy mobile-cf-config mobile-deploy site-cf-config site-dev site-deploy clean

# Electron's binary runs the desktop app in development; checks and the
# launcher tests need only its types (ELECTRON_SKIP_BINARY_DOWNLOAD=1, as CI
# sets), and packaging downloads its own. fetch-deps.ts fetches and verifies
# the pinned native submodules (vt, encoder; the AI runtime when asked);
# native/build.sh builds the helpers of native/.
deps: deps-js
	bun backend/scripts/fetch-deps.ts

deps-js:
	bash scripts/install-client-packages.sh
	pnpm -C renderer install --frozen-lockfile
	pnpm -C $(EXT) install --frozen-lockfile
	pnpm -C desktop install --frozen-lockfile
	pnpm -C e2e install --frozen-lockfile
	pnpm -C backend install --frozen-lockfile
	pnpm -C site install --frozen-lockfile
	pnpm -C cloud install --frozen-lockfile
	pnpm -C cloud/web install --frozen-lockfile
	pnpm -C mobile install --frozen-lockfile

build:
	scripts/build.sh

plugins-dev:
	bash scripts/plugin-assets.sh
	bun backend/scripts/plugins-dev.ts

# The helpers of native/ for every platform into dist/native (with
# SHA256SUMS), and their formatting, vet and tests (native/README.md).
native:
	native/build.sh release

native-test:
	native/build.sh test

# Runs every standard unit test suite (backend, packages, web, desktop, site, mobile)
# without stopping at the first failure, printing a summary table and failure
# digest at the end. Pass TEST_ARGS='--suites ...' or TEST_ARGS='--retry 1'.
test:
	bun scripts/test-all.ts --preset default $(TEST_ARGS)

# Unit tests for the Cloud Worker and Cloud Portal (the Mobile PWA's run in
# make test), running both suites without stopping at the first failure.
test-cloud:
	bun scripts/test-all.ts --preset cloud $(TEST_ARGS)

# The extended tests of every suite (backend, web, desktop, site, mobile,
# cloud, cloud/web), which make test skips: those that wait on real time,
# programs, compiles or large inputs.
test-extended:
	bun scripts/test-all.ts --preset all --extended $(TEST_ARGS)

test-databases:
	cd backend && INTEGRATION_TESTS=1 bun test ../plugins/databases/tests/integration/integration.test.ts

test-gui-latency:
	EXTENDED_TESTS=1 GUI_LATENCY_TESTS=1 scripts/gui-it.sh ../plugins/gui/hub/__tests__/latency.test.ts

test-grammars:
	ALL_GRAMMARS=1 pnpm -C renderer test:packages highlight.test.ts

# Runs only the unit tests affected by git-changed files (vitest related for
# web/mobile/cloud-web, TS import graph for backend/desktop/site/cloud).
# Pass CHANGED_ARGS='--list' to inspect or CHANGED_ARGS='--base origin/main'.
# CHANGED_ARGS='--evidence dist/changed.json' saves a new selection and results report.
test-changed:
	bun scripts/test-changed.ts $(CHANGED_ARGS)

# Runs scripts/check.sh and every package's typecheck, format check and web
# import-cycle check without stopping at the first failure.
check:
	bun scripts/check-all.ts $(CHECK_ARGS)

# The design tokens of the web UI and the hub's terminal color defaults,
# from spec/tokens.json; then what the clients take from the registered
# settings and commands (spec/generated), the tables of settings and commands
# in docs/reference.md, the zero-import ownership table (backend/kernel/ownership.ts)
# and the core and per-plugin snapshots of the backend API.
tokens:
	bun backend/scripts/contributions.ts
	bun backend/scripts/tokens.ts
	pnpm -C backend registry
	cd backend && bun scripts/ownership.ts --write
	cd backend && bun scripts/hub-api.ts --write

# Runs Linux-specific backend tests (sys, /proc sessions, gpupick, display,
# real Xvfb GUI integration) inside a Linux container from any host with Docker.
# LINUX_TEST_ALL=1 runs the full backend suite in Linux; TEST_ARGS selects files.
test-linux:
	scripts/test-linux.sh $(TEST_ARGS)

test-offline:
	e2e/offline/run.sh

# Runs Windows hub, web, desktop and packaging tests against a disposable
# Windows VM (macOS HVF or Linux KVM CoW overlay / dockurr/windows) or an
# existing SSH Windows host (WIN_TEST_HOST).
test-win:
	python3 e2e/machines/winvm.py test $(WIN_ARGS)

# Ships the working tree (excluding gitignored files like .env) to a remote
# Linux physical host (LINUX_TEST_HOST in gitignored .env or environment) and
# runs SUITE=doctor|check|test-linux|it|e2e|ci-e2e|ci-local|win-dockur.
test-remote:
	scripts/test-remote.sh $(REMOTE_ARGS)

it:
	scripts/it.sh

# Runs .github/workflows/ci.yml jobs locally via nektos/act (default JOB=check;
# also integration, desktop, e2e, cross-compile, all).
ci-local:
	scripts/ci-local.sh $(JOB)

# Diagnoses local toolchain, Docker, KVM/HVF virtualization, Xvfb, Playwright,
# act and leftover test artifacts on macOS and Linux.
test-doctor:
	scripts/test-doctor.sh

# Safely removes test containers, disposable VMs, stale /tmp/hie-* homes and
# test build directories without touching the user's instance.
test-clean:
	scripts/test-clean.sh $(CLEAN_ARGS)

# End-to-end tests: the hub of this platform on isolated instances,
# driven through the desktop app's Electron, and SSH machines in Docker
# containers (e2e/, scripts/e2e.sh); not part of make test.
# Arguments for Playwright: make e2e E2E_ARGS='plugins/chat/tests/chat.spec.ts'.
e2e:
	scripts/e2e.sh $(E2E_ARGS)

# Headless Docker-SSH and multi-version node-upgrade Bun E2E suite (zero
# Electron, Playwright, renderer or Xvfb; reuses incremental dist/e2e artifacts).
e2e-headless:
	scripts/e2e.sh --headless $(E2E_ARGS)

# Runs only the E2E specs (and headless SSH tests) impacted by git-changed files.
# Pass CHANGED_ARGS='--list' to inspect or CHANGED_ARGS='--base origin/main'.
e2e-changed:
	bun scripts/test-changed.ts --e2e $(CHANGED_ARGS)

# Documentation screenshots of every feature, in English and Chinese, from
# fixed demo data on isolated instances and Docker SSH machines (e2e/screenshots).
# SCREENSHOT_ONLY=overview,git selects scenes; SCREENSHOT_DIR changes the output.
screenshots:
	SCREENSHOT_ONLY="$(SCREENSHOT_ONLY)" SCREENSHOT_DIR="$(SCREENSHOT_DIR)" SKIP_BUILD="$(SKIP_BUILD)" E2E_CODE_SERVER_SEED="$(E2E_CODE_SERVER_SEED)" E2E_REQUIRE_DOCKER=1 scripts/e2e.sh --config=playwright.screenshots.config.ts

# Builds all Stage 1 full-featured binaries (web, vsix, herdr-core, encoders,
# gpupick, gui-helper, host ai-runtime unless SKIP_AI_RUNTIME=1, and all 6
# platform archives in dist/release) and runs the compiled headless host hub on
# the isolated dev instance (listening on client.sock only; use make dev-desktop
# for the full desktop UI with Vite HMR).
ENV_PREFIX := $(shell echo $(SLUG) | tr 'a-z-' 'A-Z_')
dev-hub:
	scripts/build.sh
	@ai_dir=""; \
	for d in "dist/ai-runtime-$(HOST_PLATFORM)" "dist/ai-runtime" "dist/deps/ai-runtime/$(HOST_PLATFORM)"; do \
		if [ -d "$$d" ]; then ai_dir="$$PWD/$$d"; break; fi; \
	done; \
	if [ -n "$$ai_dir" ] && [ -z "$${$(ENV_PREFIX)_AI_RUNTIME_DIR:-}" ]; then \
		env "$(ENV_PREFIX)_AI_RUNTIME_DIR=$$ai_dir" ./dist/$(SLUG)-$(HOST_PLATFORM) serve --instance dev --agent-dir dist/release; \
	else \
		./dist/$(SLUG)-$(HOST_PLATFORM) serve --instance dev --agent-dir dist/release; \
	fi

desktop-app:
	scripts/desktop.sh app

desktop-dist:
	scripts/desktop.sh dist

desktop-install:
	scripts/desktop.sh install

desktop-icons:
	scripts/icons.sh

dev-desktop:
	scripts/dev-desktop.sh

dev-desktop-build:
	scripts/desktop.sh dev

# Local Cloud development: runs the local Bun+SQLite Cloud server (:8787,
# persistent DB at dist/cloud-dev.db) alongside the Cloud portal Vite dev
# server (:5174, proxying /api and /v1 to :8787) with clean trap shutdown.
dev-cloud:
	@mkdir -p dist
	@set -e; \
	  api_pid=""; web_pid=""; \
	  cleanup() { \
	    [ -n "$$web_pid" ] && kill "$$web_pid" 2>/dev/null || true; \
	    [ -n "$$api_pid" ] && kill "$$api_pid" 2>/dev/null || true; \
	    wait 2>/dev/null || true; \
	  }; \
	  trap 'cleanup; exit 130' INT; \
	  trap 'cleanup; exit 143' TERM; \
	  trap 'cleanup' EXIT; \
	  (cd cloud && exec env PORT="$${PORT:-8787}" CLOUD_DB_PATH="$${CLOUD_DB_PATH:-$(CURDIR)/dist/cloud-dev.db}" bun run local/server.ts) & api_pid=$$!; \
	  (cd cloud/web && exec ./node_modules/.bin/vite) & web_pid=$$!; \
	  wait

# Builds the Cloud portal and runs the real Cloudflare Worker locally
# (wrangler dev with local D1 + Durable Objects on :8787; place local secrets
# in cloud/.dev.vars).
dev-cloud-worker:
	pnpm -C cloud/web build
	cd cloud && pnpm exec wrangler dev --config $(CLOUD_WRANGLER_CONFIG) --port 8787

# Runs the Mobile PWA Vite dev server (:5175, proxying /api and /v1 to :8787).
dev-mobile:
	pnpm -C mobile dev

# ---- Cloudflare Workers self-host deployment --------------------------------

# Creates the Cloud D1 database and optional Web Push Queue, then writes
# git-ignored cloud/wrangler.local.toml via scripts/cloud-cf-config.sh.
# Honors optional CF_DOMAIN, PUBLIC_URL, COOKIE_DOMAIN, CORS_ALLOWED_ORIGINS,
# TURN_URLS, TURN_HMAC_ALG, VAPID_SUBJECT, CF_PREVIEW_D1_ID, SKIP_PUSH_QUEUE=1.
cloud-cf-init:
	@set -e; \
	  db_name="$${CF_D1_NAME:-$(SLUG)-cloud}"; \
	  echo "==> Creating D1 database $$db_name"; \
	  id=$$(cd cloud && pnpm exec wrangler d1 create "$$db_name" 2>&1 | tee /dev/stderr | grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | head -1); \
	  test -n "$$id" || { echo "could not parse D1 database_id from wrangler output" >&2; exit 1; }; \
	  push_queue="$${CF_PUSH_QUEUE:-}"; \
	  if [ -z "$$push_queue" ] && [ "$${SKIP_PUSH_QUEUE:-0}" != "1" ]; then \
	    q_name="$(SLUG)-push-relay"; \
	    echo "==> Creating Push Queue $$q_name (optional; falls back to inline waitUntil if unavailable)"; \
	    if (cd cloud && pnpm exec wrangler queues create "$$q_name"); then \
	      push_queue="$$q_name"; \
	    else \
	      echo "warning: could not create queue $$q_name; continuing without PUSH_QUEUE (inline push delivery)" >&2; \
	    fi; \
	  fi; \
	  CF_D1_ID="$$id" CF_PUSH_QUEUE="$$push_queue" scripts/cloud-cf-config.sh; \
	  echo; \
	  echo "Next steps:"; \
	  echo "  1. make cloud-cf-secrets"; \
	  echo "  2. cd cloud && pnpm exec wrangler d1 migrations apply DB --remote --config wrangler.local.toml"; \
	  echo "  3. make cloud-deploy"

# Generates git-ignored cloud/wrangler.local.toml from CF_D1_ID and optional
# CF_DOMAIN, PUBLIC_URL, COOKIE_DOMAIN, CORS_ALLOWED_ORIGINS, TURN_URLS,
# CF_PUSH_QUEUE, CF_PREVIEW_D1_ID.
cloud-cf-config:
	scripts/cloud-cf-config.sh

# Generates and stores Cloudflare Worker secrets for cloud/:
#   - APP_SECRET (random 48 bytes base64)
#   - BOOTSTRAP_SECRET (random 16 bytes hex; printed once for /setup)
#   - TURN_SHARED_SECRET (from env, interactive prompt, or WITH_TURN=auto)
#   - VAPID_PUBLIC_KEY + VAPID_PRIVATE_KEY_JWK (interactive prompt or WITH_VAPID=1)
cloud-cf-secrets:
	@set -e; \
	  cfg="$(CLOUD_WRANGLER_CONFIG)"; \
	  echo "==> Putting APP_SECRET (config: cloud/$$cfg)"; \
	  openssl rand -base64 48 | tr -d '\n' | (cd cloud && pnpm exec wrangler secret put APP_SECRET --config "$$cfg"); \
	  echo "==> Putting BOOTSTRAP_SECRET"; \
	  bootstrap=$$(openssl rand -hex 16); \
	  printf %s "$$bootstrap" | (cd cloud && pnpm exec wrangler secret put BOOTSTRAP_SECRET --config "$$cfg"); \
	  turn_val="$${TURN_SHARED_SECRET:-}"; \
	  turn_generated=""; \
	  if [ -z "$$turn_val" ] && [ "$${WITH_TURN:-}" = "auto" ]; then \
	    turn_val=$$(openssl rand -hex 32); \
	    turn_generated=1; \
	  elif [ -z "$$turn_val" ] && [ -t 0 ]; then \
	    printf "Set TURN_SHARED_SECRET? [enter secret, 'auto' to generate, or leave empty to skip]: "; \
	    IFS= read -r turn_ans || turn_ans=""; \
	    if [ "$$turn_ans" = "auto" ]; then \
	      turn_val=$$(openssl rand -hex 32); \
	      turn_generated=1; \
	    elif [ -n "$$turn_ans" ]; then \
	      turn_val="$$turn_ans"; \
	    fi; \
	  fi; \
	  if [ -n "$$turn_val" ]; then \
	    echo "==> Putting TURN_SHARED_SECRET"; \
	    printf %s "$$turn_val" | (cd cloud && pnpm exec wrangler secret put TURN_SHARED_SECRET --config "$$cfg"); \
	  else \
	    echo "==> Skipping TURN_SHARED_SECRET (set TURN_SHARED_SECRET=... or WITH_TURN=auto to configure)"; \
	  fi; \
	  do_vapid="$${WITH_VAPID:-}"; \
	  if [ -z "$$do_vapid" ] && [ -t 0 ]; then \
	    printf "Generate and store Web Push VAPID keys? [Y/n]: "; \
	    IFS= read -r vapid_ans || vapid_ans="n"; \
	    case "$$vapid_ans" in \
	      ""|[Yy]|[Yy][Ee][Ss]) do_vapid=1 ;; \
	      *) do_vapid=0 ;; \
	    esac; \
	  fi; \
	  vapid_pub=""; \
	  if [ "$$do_vapid" = "1" ]; then \
	    echo "==> Generating P-256 VAPID keypair and storing secrets"; \
	    vapid_tmp=$$(mktemp); \
	    trap 'rm -f "$$vapid_tmp"' EXIT; \
	    chmod 600 "$$vapid_tmp"; \
	    bun -e "const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']); const pub = Buffer.from(await crypto.subtle.exportKey('raw', kp.publicKey)).toString('base64url'); const priv = JSON.stringify(await crypto.subtle.exportKey('jwk', kp.privateKey)); console.log(pub); console.log(priv);" > "$$vapid_tmp"; \
	    vapid_pub=$$(sed -n '1p' "$$vapid_tmp"); \
	    sed -n '1p' "$$vapid_tmp" | tr -d '\n' | (cd cloud && pnpm exec wrangler secret put VAPID_PUBLIC_KEY --config "$$cfg"); \
	    sed -n '2p' "$$vapid_tmp" | tr -d '\n' | (cd cloud && pnpm exec wrangler secret put VAPID_PRIVATE_KEY_JWK --config "$$cfg"); \
	    rm -f "$$vapid_tmp"; \
	  else \
	    echo "==> Skipping VAPID keys (set WITH_VAPID=1 to generate)"; \
	  fi; \
	  echo; \
	  echo "  Bootstrap secret (open /setup once deployed): $$bootstrap"; \
	  if [ -n "$$turn_generated" ]; then \
	    echo "  Generated TURN_SHARED_SECRET (configure on your TURN server): $$turn_val"; \
	  fi; \
	  if [ -n "$$vapid_pub" ]; then \
	    echo "  VAPID_PUBLIC_KEY: $$vapid_pub"; \
	  fi; \
	  echo

# Builds cloud/web and deploys a Cloudflare Worker Preview of cloud/
# (requires CF_PREVIEW_D1_ID in cloud/wrangler.local.toml).
cloud-preview:
	pnpm -C cloud/web build
	cd cloud && pnpm exec wrangler preview --config $(CLOUD_WRANGLER_CONFIG)

# Builds cloud/web and deploys the Cloud Worker (API + DO + portal assets + cron).
cloud-deploy:
	pnpm -C cloud/web build
	cd cloud && pnpm exec wrangler deploy --config $(CLOUD_WRANGLER_CONFIG)

# Generates git-ignored mobile/wrangler.local.toml and mobile/public/config.json
# from MOBILE_DOMAIN and optional CLOUD_URL.
mobile-cf-config:
	scripts/mobile-cf-config.sh

# Builds the Mobile PWA (main bundle + service worker) and deploys static assets
# to Cloudflare Workers (prefers mobile/wrangler.local.toml when present).
mobile-deploy:
	pnpm -C mobile build
	pnpm -C cloud exec wrangler --cwd ../mobile deploy --config $(MOBILE_WRANGLER_CONFIG)

# Generates git-ignored site/wrangler.local.jsonc from optional SITE_DOMAIN,
# CF_ACCOUNT_ID, and GITHUB_REPO.
site-cf-config:
	scripts/site-cf-config.sh

site-dev:
	cd site && pnpm exec wrangler dev --config $(SITE_WRANGLER_CONFIG)

site-deploy:
	cd site && pnpm exec wrangler deploy --config $(SITE_WRANGLER_CONFIG)

clean:
	rm -rf dist desktop/dist renderer/dist/assets site/.wrangler cloud/.wrangler cloud/web/dist mobile/dist mobile/.wrangler

.PHONY: guide playground
guide:
	bun scripts/dev.ts guide $(GUIDE_ARGS)

playground:
	bun scripts/dev.ts playground $(PLAYGROUND_ARGS)
