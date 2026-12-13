#!/usr/bin/env bash
# Repository checks run by `make check` and CI (besides tests):
#   1. no copy of an executable that a compile left in the repository
#      (every `bun build --compile` runs in a temporary directory:
#      backend/scripts/build.ts)
#   2. the product slug appears in string literals only in the brand files
#      (so a rename stays a one-file change plus scripts/rename.sh)
#   3. every command-line flag and every HTTP route of the hub
#      (backend/scripts/reference.ts) is documented in docs/reference.md
#   4. THIRD_PARTY_NOTICES.md matches the hub's npm packages
#   5. README.md and README.zh-CN.md have the same section structure
#   6. CHANGELOG.md's [Unreleased] is one list without subsections
#   7. the files generated from spec/tokens.json and the settings
#      registry are current, and every var(--...) in web/src/**/*.css resolves
#      to a defined CSS custom property or allowlisted runtime property
#   8. the pinned native submodule releases (vt, encoder in
#      backend/scripts/deps.ts) and the staged vt Wasm match their recorded
#      SHA-256 digests; the helpers of native/ have well-formed toolchain
#      pins and license notices for every Go module, and built ones match
#      dist/native/SHA256SUMS (backend/scripts/native.ts)
#   9. every shared test vector (spec/vectors) is run by the web UI's
#      tests
#  10. Bun's APIs (Bun.*, bun:*) are used only by what runs under Bun alone:
#      the machine side (backend/machine, hosts/machine, the features'
#      machine.ts and machine/), the command line (hosts/bun) and tests
#  12. the types of Codex's app-server the chat host's Codex adapter
#      speaks are those its pinned schema makes (spec/codex-app-server,
#      backend/scripts/codex-schema.ts)
#  13. Anthropic's Agent SDK is imported for its types only outside the
#      tests, and is no production dependency: no executable carries it
#  14. desktopShell is referenced only inside web/src/host/desktop/ (plus
#      web/src/host/contract.ts and test mocks under web/src/__tests__/), and
#      web/src/host/contract.ts has zero imports
#  15. hub UI vs backend split: every HTTP route, WebSocket endpoint, /ws
#      event and setting carries an explicit owner ('ui' | 'backend'),
#      UI-owned settings have scope 'app', and UI-side modules do not
#      import backend internal modules (backend/scripts/ownership.ts)
#  16. hublink (`backend/shared/proto/hublink`) uses Node built-in modules
#      only, and L1+ modules depend only on the L0 `Transport` interface
#      (no concrete transports, no backend app imports)
#  17. backend API contract snapshot (`spec/hub-api/snapshot.json`,
#      `backend/scripts/hub-api.ts`) stays in sync with live backend routes,
#      WS protocols and error codes, requiring an `api` version bump on
#      breaking removals or changes
#  18. committed Wrangler deployment templates (cloud/wrangler.toml,
#      mobile/wrangler.toml, site/wrangler.jsonc) contain no non-commented
#      account_id, no non-placeholder database_id, and no custom-domain
#      routes, and no wrangler.local.* files are tracked in git
#  19. web plugin import & string boundaries (backend/scripts/plugin-boundaries.ts):
#      no plugin under web/src/plugins/<id>/ imports from another plugin's
#      directory, web/src/plugins/platform/ imports no plugin directory, the
#      core (web/src outside plugins/) imports a plugin only through the plugin
#      host and platform/, the Mobile PWA imports nothing under web/src/plugins/,
#      web/src/conversation/{chatProtocol,chatSourceCore}.ts stay transport-agnostic,
#      and plugin i18n prefixes, CSS class prefixes and plugin IDs are isolated
#      from core/other plugins
#  20. backend layer order (backend/scripts/layers.ts): shared/, kernel/,
#      machine/, features/, hosts/ import only the layers before them, and a
#      feature imports another only through its protocol.ts or for types
#  21. standard test hygiene (backend/scripts/test-hygiene.ts): non-extended
#      unit tests across all packages must not use Bun.which, scripts/build.ts,
#      external subprocesses, Bun.sleep, real non-zero setTimeout, setInterval,
#      or sleep() without fake timers or extended/extendedDescribe
#  22. unified shrink-only allowlists (backend/scripts/allowlists.ts): validates
#      schema/sort-order of every spec/allowlists/*.json file and prints every
#      allowlist's current entry count
#  23. the UI kit's rules (web/scripts/kitRules.mjs): React Aria is imported
#      only under web/src/ui (tests aside), and no DOM element in web/src or
#      mobile/src has a native title (the kit's Tooltip instead; the files
#      that still do are spec/allowlists/native-title.json, shrink-only) or
#      is a hand-written icon button (a <button> of class `icon`: the kit's
#      IconButton instead; spec/allowlists/icon-buttons.json, shrink-only),
#      and no stylesheet of web/src wraps a row (`flex-wrap: wrap`: the
#      kit's ActionBar folds instead, and content that flows takes the
#      kit's class ui-flow, the one rule that wraps;
#      spec/allowlists/flex-wrap.json, shrink-only); no menu is drawn by hand outside the kit (role="menu":
#      the kit's menu instead; spec/allowlists/role-menu.json, shrink-only)
#      and no plugin imports the old components/Picker (the kit's dropdowns)
set -euo pipefail
cd "$(dirname "$0")/.."
fail=0

echo "==> leftovers of bun build --compile"
left=$(find . -name '.*.bun-build' -not -path '*/node_modules/*' -not -path './.claude/*' 2>/dev/null)
if [[ -n "$left" ]]; then echo "a compile ran in the repository and left (remove them; run it in a temporary directory):"; echo "$left"; fail=1; fi
slug=$(sed -n "s/^export const SLUG = '\(.*\)';$/\1/p" backend/shared/lib/brand.ts)

echo "==> brand literals"
# String literals containing the slug outside the brand files, ignoring
# comments.
hits=$(grep -rnE --include='*.ts' --include='*.tsx' "[\"'\`][^\"'\`]*\b${slug}\b" web/src extensions/*/src desktop/src backend site/src cloud/src cloud/web/src mobile/src --exclude-dir=node_modules 2>/dev/null \
  | grep -vE '(web/src/brand\.ts|backend/shared/lib/brand\.ts|extensions/[^/]+/src/brand\.ts|cloud/src/brand\.ts|cloud/web/src/brand\.ts|mobile/src/brand\.ts|\.test\.tsx?:|__tests__/|/testdata/|/testing\.ts:)' \
  | grep -vE '^[^:]+:[0-9]+:\s*(//|/?\*)' || true)
if [[ -n "$hits" ]]; then
  echo "hardcoded '${slug}' (use the package's brand.ts):"
  echo "$hits"
  fail=1
fi
# The helpers of native/ carry no product name: the hub's build and the
# desktop packaging name them.
hits=$(grep -rniE --include='*.go' --include='*.zig' --include='*.c' --include='*.h' --include='*.sh' "\b${slug}\b" native 2>/dev/null || true)
if [[ -n "$hits" ]]; then
  echo "the product name in native/ (helpers carry none):"
  echo "$hits"
  fail=1
fi

echo "==> Bun's APIs only where Bun alone runs"
# The hub's shared code, kernel and features' hub sides also run in the
# desktop app's Electron (Node); tsconfig.node.json typechecks them with
# Node's types, this catches the rest (the features' other modules).
hits=$(grep -rnE "\bBun\.[A-Za-z]|from 'bun:|import\('bun:" --include='*.ts' backend/shared backend/kernel backend/features backend/hosts backend/machine --exclude-dir=node_modules 2>/dev/null \
  | grep -vE '^backend/(machine/|hosts/(bun|machine)/|features/[^/]+/machine(\.ts|/))' \
  | grep -vE '(\.test\.ts:|/testdata/|/testing\.ts:)' \
  | grep -vE '^[^:]+:[0-9]+:\s*(//|/?\*)' || true)
if [[ -n "$hits" ]]; then
  echo "Bun's APIs outside the machine side, hosts/bun and tests:"
  echo "$hits"
  fail=1
fi

echo "==> Anthropic's Agent SDK in no executable"
# The chat host loads it from the machine's data directory at run time
# (backend/features/chat/claudesdk.ts); the product's code takes only its
# types, so that no build bundles it (scripts/build.ts refuses one that
# does). Tests use the development dependency.
hits=$(grep -rnE "(from|import\(|require\()[[:space:]]*['\"]@anthropic-ai/claude-agent-sdk(/[^'\"]*)?['\"]" --include='*.ts' --include='*.tsx' --include='*.mjs' backend/shared backend/kernel backend/features backend/hosts backend/machine backend/scripts web/src desktop/src --exclude-dir=node_modules 2>/dev/null \
  | grep -vE '(\.test\.ts:|/testdata/|/testing\.ts:)' \
  | grep -vE '^[^:]+:[0-9]+:\s*(//|/?\*)' \
  | grep -vE "import type (\{[^}]*\}|\* as [A-Za-z_]+) from '@anthropic-ai/claude-agent-sdk';" || true)
if [[ -n "$hits" ]]; then
  echo "@anthropic-ai/claude-agent-sdk imported outside the tests other than for its types:"
  echo "$hits"
  fail=1
fi
if grep -qE '"@anthropic-ai/claude-agent-sdk"' <(sed -n '/"dependencies"/,/}/p' backend/package.json); then
  echo "@anthropic-ai/claude-agent-sdk is in backend/package.json's dependencies: it is a development dependency only"
  fail=1
fi

echo "==> desktopShell confined to web/src/host/desktop"
# The web UI talks to the desktop shell exclusively through web/src/host/ ports.
# Direct desktopShell references are permitted only in web/src/host/desktop/,
# web/src/host/contract.ts and web/src/host/contract/ (its derived interface),
# and test files under web/src/__tests__/ or web/src/plugins/<id>/.
hits=$(grep -rnE --include='*.ts' --include='*.tsx' '\bdesktopShell\b' web/src --exclude-dir=node_modules 2>/dev/null \
  | grep -vE '^web/src/(host/desktop/|host/contract(\.ts:|/)|__tests__/)' \
  | grep -vE '(\.test\.tsx?:|/__tests__/)' \
  | grep -vE '^[^:]+:[0-9]+:\s*(//|/?\*)' || true)
if [[ -n "$hits" ]]; then
  echo "desktopShell referenced outside web/src/host/desktop/ (use web/src/host/ ports instead):"
  echo "$hits"
  fail=1
fi

echo "==> host contract has zero external imports"
# web/src/host/contract.ts and web/src/host/contract/*.ts must stay strictly
# self-contained: zero require(), zero dynamic import(), zero bare side-effect
# imports, and every static import/export-from must point only to ./contract/<m>
# (from contract.ts) or a sibling ./<m> (from contract/*.ts).
contract_bad=0
while IFS= read -r f; do
  [[ -f "$f" ]] || continue
  dyn=$(grep -nE '(^|[^A-Za-z0-9_$])(require|import)[[:space:]]*\(|^[[:space:]]*import[[:space:]]+["'\'']' "$f" 2>/dev/null \
    | grep -vE '^[0-9]+:[[:space:]]*(//|/?\*)' || true)
  if [[ -n "$dyn" ]]; then
    echo "$f: forbidden require()/dynamic/side-effect import in host contract:"
    echo "$dyn"
    contract_bad=1
  fi
  specs=$(grep -nE '(^|[[:space:]}])from[[:space:]]+["'\''][^"'\'']+["'\'']' "$f" 2>/dev/null \
    | grep -vE '^[0-9]+:[[:space:]]*(//|/?\*)' \
    | sed -E "s/^([0-9]+):.*from[[:space:]]+['\"]([^'\"]+)['\"].*/\1:\2/" || true)
  while IFS= read -r entry; do
    [[ -z "$entry" ]] && continue
    line=${entry%%:*}
    spec=${entry#*:}
    if [[ "$f" == "web/src/host/contract.ts" ]]; then
      if [[ ! "$spec" =~ ^\./contract/[A-Za-z0-9_-]+$ ]]; then
        echo "$f:$line: host contract barrel must only re-export ./contract/<module> (found '$spec')"
        contract_bad=1
      fi
    else
      if [[ ! "$spec" =~ ^\./[A-Za-z0-9_-]+$ ]]; then
        echo "$f:$line: host contract module must only import sibling ./<module> (found '$spec')"
        contract_bad=1
      fi
    fi
  done <<< "$specs"
done < <(find web/src/host/contract.ts web/src/host/contract -type f -name '*.ts' 2>/dev/null | sort)
if [[ "$contract_bad" -ne 0 ]]; then
  fail=1
fi

echo "==> cross references between the renderer, the shell, the hub, the Mobile PWA and the Cloud"
# web/ (the renderer), desktop/ (the shell), backend/ (the hub), mobile/
# (the Mobile PWA) and cloud/ (the Cloud Worker and its portal) meet at
# named modules only. The shell takes from the renderer the host contract,
# the key parser (keys), the PortSocket it hands the pages (lib/portSocket)
# and its own messages (i18n/shell); keys and portSocket import nothing,
# i18n/shell only its dictionaries. The renderer takes nothing of the hub,
# the shell, the Mobile PWA or the Cloud (spec/'s JSON is shared data); the
# hub takes nothing of the renderer, the shell or the Cloud; the Mobile PWA
# may take the renderer's shared modules, never desktop/, cloud/ or
# desktop-only renderer code (web/src/plugins/, web/src/host/, lib/transport,
# lib/portSocket). The Cloud Portal (cloud/web) may take the renderer's
# shared modules (its design tokens, controls and kit) under the same rule,
# never the renderer's page base (styles/base.css, which keeps a page from
# scrolling), and of the hub only its brand; the Cloud Worker (cloud/src,
# cloud/local) takes of the hub backend/shared/ alone, and nothing of the
# renderer, the shell or the Mobile PWA.
# Runtime code only: tests, their helpers and testdata, and the build's
# scripts (backend/scripts, which write web/src's generated files) may reach
# further.
xref_bad=0
# The repository path of spec relative to file f's directory.
xref_resolve() {
  local IFS=/ part
  local -a parts out=()
  read -ra parts <<< "$(dirname "$1")/$2"
  for part in "${parts[@]}"; do
    case "$part" in
      '' | .) ;;
      ..) [[ ${#out[@]} -gt 0 ]] && unset 'out[${#out[@]}-1]' ;;
      *) out+=("$part") ;;
    esac
  done
  echo "${out[*]}"
}
# "file:line:spec" of every relative import, export-from, import() and
# require() of the files on stdin, comments aside.
xref_specs() {
  xargs grep -HnE "(\bfrom[[:space:]]+|^[[:space:]]*import[[:space:]]+|import\(|require\()[[:space:]]*['\"]\.[^'\"]*['\"]" 2>/dev/null \
    | grep -vE '^[^:]+:[0-9]+:[[:space:]]*(//|/?\*)' \
    | sed -E "s/^([^:]+:[0-9]+):.*(from[[:space:]]+|import[[:space:]]+|import\(|require\()[[:space:]]*['\"](\.[^'\"]*)['\"].*/\1:\3/"
}
xref_runtime() { grep -vE '(\.test\.tsx?$|/__tests__/|/testdata/|/testing\.ts$|/node_modules/)'; }
while IFS= read -r entry; do
  f=${entry%%:*}; rest=${entry#*:}; line=${rest%%:*}; spec=${rest#*:}
  target=$(xref_resolve "$f" "$spec")
  case "$f" in
    desktop/*)
      if [[ "$target" == web/* && ! "$target" =~ ^web/src/(host/contract(\.ts|/[A-Za-z0-9_-]+(\.ts)?)?|commands/keys(\.ts)?|lib/portSocket(\.ts)?|lib/redact(\.ts)?|i18n/shell(\.ts)?)$ ]]; then
        echo "$f:$line: the shell imports '$spec' of the renderer (only host/contract, commands/keys, lib/portSocket, lib/redact and i18n/shell)"
        xref_bad=1
      fi ;;
    web/*)
      if [[ "$target" =~ ^(backend|desktop|mobile|cloud)/ || ( "$target" == spec/* && "$target" != *.json ) ]]; then
        echo "$f:$line: the renderer imports '$spec' (nothing of backend/, desktop/, mobile/ or cloud/; spec/'s JSON only)"
        xref_bad=1
      fi ;;
    backend/*)
      if [[ "$target" =~ ^(web|desktop|cloud)/ ]]; then
        echo "$f:$line: '$spec' is the renderer's, the shell's or the Cloud's (the hub imports none of them)"
        xref_bad=1
      fi ;;
    cloud/web/*)
      if [[ "$target" =~ ^(desktop|mobile)/ || ( "$target" == backend/* && ! "$target" =~ ^backend/shared/lib/brand(\.ts)?$ ) || ( "$target" == spec/* && "$target" != *.json ) ]]; then
        echo "$f:$line: the Cloud Portal imports '$spec' (of backend/ only its brand; nothing of desktop/ or mobile/; spec/'s JSON only)"
        xref_bad=1
      elif [[ "$target" =~ ^web/src/(plugins(/|$)|host(/|$)|lib/transport(\.ts)?$|lib/portSocket(\.ts)?$|styles/base\.css$|i18n/(index|renderer|en|zh-CN)(\.ts)?$) ]]; then
        echo "$f:$line: '$spec' is desktop-only renderer code, the full web message catalog, or the renderer's page base (the Cloud Portal must not import web/src/plugins/, web/src/host/, lib/transport, lib/portSocket, styles/base.css, or the full web/src/i18n catalog — use web/src/i18n/kit)"
        xref_bad=1
      fi ;;
    cloud/*)
      if [[ "$target" =~ ^(web|desktop|mobile)/ || ( "$target" == backend/* && "$target" != backend/shared/* ) ]]; then
        echo "$f:$line: the Cloud Worker imports '$spec' (of backend/ only backend/shared/; nothing of web/, desktop/ or mobile/)"
        xref_bad=1
      fi ;;
    mobile/*)
      if [[ "$target" =~ ^(desktop|cloud)/ ]]; then
        echo "$f:$line: '$spec' is the shell's or the Cloud's (the Mobile PWA imports nothing of desktop/ or cloud/)"
        xref_bad=1
      elif [[ "$target" =~ ^web/src/(plugins(/|$)|host(/|$)|lib/transport(\.ts)?$|lib/portSocket(\.ts)?$) ]]; then
        echo "$f:$line: '$spec' is desktop-only renderer code (the Mobile PWA must not import web/src/plugins/, web/src/host/, lib/transport or lib/portSocket)"
        xref_bad=1
      fi ;;
  esac
done < <(
  {
    find desktop/src desktop/helper -type f \( -name '*.ts' -o -name '*.mjs' \) 2>/dev/null
    ls desktop/*.cjs desktop/*.mjs 2>/dev/null
    find web/src -type f \( -name '*.ts' -o -name '*.tsx' \) 2>/dev/null
    find backend -type f -name '*.ts' -not -path 'backend/scripts/*' -not -path '*/node_modules/*' 2>/dev/null
    find mobile/src -type f \( -name '*.ts' -o -name '*.tsx' \) 2>/dev/null
    find cloud/src cloud/local cloud/web/src -type f \( -name '*.ts' -o -name '*.tsx' \) 2>/dev/null
  } | xref_runtime | sort | xref_specs | grep -E ":[^:]*(^|/)(web|desktop|backend|mobile|cloud|spec)/[^:]*$"
)
for f in web/src/commands/keys.ts web/src/lib/portSocket.ts; do
  hits=$(grep -nE "(\bfrom[[:space:]]+|^[[:space:]]*import[[:space:]]|import\(|require\()" "$f" | grep -vE '^[0-9]+:[[:space:]]*(//|/?\*)' || true)
  if [[ -n "$hits" ]]; then
    echo "$f imports (the shell takes it as it is: it imports nothing):"
    echo "$hits"
    xref_bad=1
  fi
done
while IFS= read -r entry; do
  spec=${entry##*:}
  if [[ "$spec" != "../../../spec/redaction.json" ]]; then
    echo "${entry%:*}: web/src/lib/redact.ts imports '$spec' (only ../../../spec/redaction.json)"
    xref_bad=1
  fi
done < <(ls web/src/lib/redact.ts | xref_specs)
while IFS= read -r entry; do
  spec=${entry##*:}
  if [[ ! "$spec" =~ ^\./shell\.(en|zh-CN)$ ]]; then
    echo "${entry%:*}: the shell's messages import '$spec' (only ./shell.en and ./shell.zh-CN)"
    xref_bad=1
  fi
done < <(ls web/src/i18n/shell.ts web/src/i18n/shell.en.ts web/src/i18n/shell.zh-CN.ts | xref_specs)
while IFS= read -r entry; do
  spec=${entry##*:}
  if [[ ! "$spec" =~ ^\./kit\.(en|zh-CN)$ ]]; then
    echo "${entry%:*}: the kit's messages import '$spec' (only ./kit.en and ./kit.zh-CN)"
    xref_bad=1
  fi
done < <(ls web/src/i18n/kit.ts web/src/i18n/kit.renderer.ts web/src/i18n/kit.en.ts web/src/i18n/kit.zh-CN.ts | xref_specs)
if [[ "$xref_bad" -ne 0 ]]; then
  fail=1
fi

echo "==> flags and endpoints documented"
# Every flag of the command line and every route of the hub, composed as
# serve composes it (backend/scripts/reference.ts).
(cd backend && bun scripts/reference.ts) || fail=1

echo "==> hub UI vs backend ownership and dependency direction"
# Every HTTP route, WebSocket endpoint, /ws event and setting carries an
# explicit owner, UI settings have scope 'app', and UI-side modules do not
# import backend internals (backend/scripts/ownership.ts).
(cd backend && bun scripts/ownership.ts) || fail=1

echo "==> backend API contract snapshot"
# Every backend-owned route, /api/v1/term, chat WS, GUI WS, /ws backend event,
# proxy subtree, capability and error code matches spec/hub-api/snapshot.json;
# breaking removals or changes require bumping HUBLINK_API_VERSION.
(cd backend && bun scripts/hub-api.ts --check) || fail=1

echo "==> third-party notices"
scripts/notices.sh --check || fail=1

echo "==> README translations in sync"
a=$(grep -c '^## ' README.md); b=$(grep -c '^## ' README.zh-CN.md)
if [[ "$a" != "$b" ]]; then echo "README.md has $a sections, README.zh-CN.md has $b"; fail=1; fi

echo "==> changelog"
# A version's changes are one list; the release notes are cut from it.
if awk '/^## \[Unreleased\]/ {p=1; next} /^## \[/ {p=0} p' CHANGELOG.md | grep -n '^#'; then
  echo "CHANGELOG.md: [Unreleased] is one list, without headings"
  fail=1
fi

echo "==> design tokens and settings keys"
bun backend/scripts/tokens.ts --check || fail=1
bun backend/scripts/css-tokens.ts --check || fail=1
(cd backend && bun scripts/registry.ts --check) || fail=1

echo "==> Codex's app-server types"
(cd backend && bun scripts/codex-schema.ts --check) || fail=1

echo "==> pinned native submodules"
bun backend/scripts/fetch-deps.ts --check || fail=1

echo "==> native helpers"
bun backend/scripts/native.ts --check || fail=1

echo "==> CLI installer shell syntax"
sh -n scripts/install.sh || fail=1

echo "==> wrangler templates free of personal IDs"
# Committed Wrangler templates must remain safe for open-source distribution:
# no non-commented account_id, no real non-zero database_id (placeholder
# 00000000-0000-0000-0000-000000000000 only), and no non-commented routes.
bun - <<'EOF' || fail=1
import { readFileSync } from 'node:fs';

const ZERO_UUID = '00000000-0000-0000-0000-000000000000';
const templates = ['cloud/wrangler.toml', 'mobile/wrangler.toml', 'site/wrangler.jsonc'];
let bad = false;

function inspect(file: string, value: unknown, path: string): void {
  if (Array.isArray(value)) {
    value.forEach((item, i) => inspect(file, item, `${path}[${i}]`));
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const loc = path ? `${path}.${k}` : k;
    if (k === 'account_id') {
      console.error(`${file}: forbidden non-commented ${loc} (move personal account IDs to git-ignored wrangler.local.*)`);
      bad = true;
    } else if (k === 'database_id' || k === 'preview_database_id') {
      if (v !== ZERO_UUID) {
        console.error(`${file}: forbidden non-placeholder ${loc}=${JSON.stringify(v)} (template must use ${ZERO_UUID})`);
        bad = true;
      }
    } else if (k === 'routes' || k === 'route' || k === 'custom_domain') {
      console.error(`${file}: forbidden non-commented ${loc} (move live custom-domain routes to git-ignored wrangler.local.*)`);
      bad = true;
    }
    inspect(file, v, loc);
  }
}

for (const file of templates) {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    console.error(`${file}: failed to read template (${(err as Error).message})`);
    bad = true;
    continue;
  }
  let parsed: unknown;
  try {
    parsed = file.endsWith('.toml') ? Bun.TOML.parse(raw) : Bun.JSONC.parse(raw);
  } catch (err) {
    console.error(`${file}: failed to parse template (${(err as Error).message})`);
    bad = true;
    continue;
  }
  inspect(file, parsed, '');
}

if (bad) process.exit(1);
EOF
if command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  tracked_local=$(git ls-files '*wrangler.local.toml' '*wrangler.local.jsonc' '*.dev.vars*' 2>/dev/null || true)
  if [[ -n "$tracked_local" ]]; then
    echo "git tracks local Wrangler config or secret file(s) (remove from index; must stay git-ignored):"
    echo "$tracked_local"
    fail=1
  fi
fi

echo "==> hublink L1+ import boundary"
# L0 files (and the top-level barrel index.ts) may use Node built-ins and
# zero-import shared constants (brand, bunenv). Every other non-test module in
# backend/shared/proto/hublink/ is L1+ and may import ONLY node:* built-ins,
# ./transport, and other L1+ modules (never concrete L0 transports or app code).
hl_dir="backend/shared/proto/hublink"
if [[ -d "$hl_dir" ]]; then
  for f in "$hl_dir"/*.ts; do
    base=$(basename "$f")
    case "$base" in
      *.test.ts) continue ;;
    esac
    # Extract module specifiers from single-line, multi-line, side-effect, and dynamic imports/exports (ignoring comments).
    specs=$(grep -nE "(\bfrom[[:space:]]+|^[[:space:]]*import[[:space:]]+|import\(|require\()[[:space:]]*['\"][^'\"]+['\"]" "$f" \
      | grep -vE '^[0-9]+:[[:space:]]*(//|/?\*)' \
      | sed -E "s/^([0-9]+):.*(from[[:space:]]+|import[[:space:]]+|import\(|require\()[[:space:]]*['\"]([^'\"]+)['\"].*/\1:\3/" || true)
    while IFS= read -r entry; do
      [[ -z "$entry" ]] && continue
      line=${entry%%:*}
      spec=${entry#*:}
      case "$base" in
        transport.ts|framing.ts|stdio.ts|socket.ts|ssh.ts|memory.ts|index.ts)
          # L0 + barrel: allow node:*, relative ./*, (for ssh.ts) zero-import brand/bunenv,
          # and (for index.ts barrel) ../hublink-transports/* re-exports only.
          if [[ "$spec" == node:* || "$spec" == ./* ]]; then
            continue
          fi
          if [[ "$base" == "ssh.ts" && ( "$spec" == "../../lib/brand" || "$spec" == "../../lib/bunenv" ) ]]; then
            continue
          fi
          if [[ "$base" == "index.ts" && "$spec" == ../hublink-transports/* ]]; then
            continue
          fi
          echo "$f:$line: forbidden import '$spec' in hublink L0 (Node built-ins only)"
          fail=1
          ;;
        *)
          # L1+ modules: allow node:* and ./transport or peer L1+ modules only (no concrete L0 transports).
          if [[ "$spec" == node:* ]]; then
            continue
          fi
          if [[ "$spec" == ./* ]]; then
            target=${spec#./}
            target=${target%.ts}
            case "$target" in
              framing|stdio|socket|ssh|memory|rtc|wss|index)
                echo "$f:$line: hublink L1+ module imports concrete L0 transport '$spec' (must depend only on ./transport)"
                fail=1
                ;;
              *) ;;
            esac
            continue
          fi
          echo "$f:$line: forbidden import '$spec' in hublink L1+ (must depend only on node:* and ./transport)"
          fail=1
          ;;
      esac
    done <<< "$specs"
  done
fi

echo "==> hublink L0 transports' imports"
# The concrete transports beside hublink (WSS, WebRTC, the candidate
# fallback) may use Node built-ins, the ws package, each other and hublink's
# transport interface, never the layers above it or app code.
for f in backend/shared/proto/hublink-transports/*.ts; do
  case "$f" in *.test.ts) continue ;; esac
  while IFS= read -r spec; do
    [[ -z "$spec" ]] && continue
    case "$spec" in
      node:* | ./* | ws | ../hublink/transport | ../hublink/transport.ts) ;;
      *) echo "$f: forbidden import '$spec' in a hublink L0 transport"; fail=1 ;;
    esac
  done < <(grep -vE '^\s*(//|/?\*)' "$f" | grep -oE "(from|import)\s+['\"][^'\"]+['\"]" | sed -E "s/.*['\"]([^'\"]+)['\"]/\1/")
done

echo "==> web plugin import and string boundaries"
bun backend/scripts/plugin-boundaries.ts --check || fail=1

echo "==> backend layer order"
bun backend/scripts/layers.ts --check || fail=1

echo "==> standard test hygiene"
bun backend/scripts/test-hygiene.ts --check || fail=1

echo "==> shrink-only allowlists summary"
bun backend/scripts/allowlists.ts --check || fail=1

echo "==> the UI kit's rules: React Aria in web/src/ui only, no native title, no hand-written icon button, no wrapping row, no hand-drawn menu, no Picker in plugins"
bun web/scripts/kitRules.mjs --check || fail=1

echo "==> shared test vectors"
# The web UI's tests (central or co-located under web/src/plugins/), or the
# desktop shell's for vectors the hub shares with the shell alone (the vault's
# unlock keys), run every vector: they name the file (<dir>/<name>.json), the
# directory's files (<dir>/*.json) or the directory itself ("…/vectors/<dir>"),
# so a new vector file cannot go unrun.
bun - <<'EOF' || fail=1
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

function walk(dir: string, match: RegExp, out: string[] = []): string[] {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === 'dist') continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) walk(full, match, out);
    else if (match.test(e.name)) out.push(full);
  }
  return out;
}

const testSources = [...walk('web/src', /\.test\.tsx?$/), ...walk('desktop/src', /\.test\.tsx?$/)].map((f) =>
  readFileSync(f, 'utf8'),
);
const vectors = walk('spec/vectors', /\.json$/).sort();
let bad = false;
for (const v of vectors) {
  const rel = relative('spec/vectors', v).replaceAll('\\', '/');
  const dir = rel.split('/')[0]!;
  const needles = [rel, `${dir}/*.json`, `vectors/${dir}"`, `vectors/${dir}'`];
  if (!testSources.some((src) => needles.some((n) => src.includes(n)))) {
    console.error(`${v} is run by no test in web/src or desktop/src`);
    bad = true;
  }
}
if (bad) process.exit(1);
EOF

exit $fail
