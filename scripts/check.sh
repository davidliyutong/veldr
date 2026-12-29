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
#      registry are current, and every var(--...) in renderer/src/**/*.css resolves
#      to a defined CSS custom property or allowlisted runtime property
#   8. the pinned terminal module and upstream releases (in
#      backend/scripts/deps.ts) and the staged vt Wasm match their recorded
#      SHA-256 digests; the helpers of native/ have well-formed toolchain
#      pins and license notices for every Rust crate, and built ones match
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
#  14. desktopShell is referenced only inside renderer/src/host/desktop/ (plus
#      packages/desktop-contract/src/contract.ts and test mocks under renderer/src/__tests__/), and
#      packages/desktop-contract/src/contract.ts permits only the platform-independent IPC validator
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
#  18. external sources, embedded pins, Wrangler templates, and GitHub workflows
#      (backend/scripts/external-sources.ts): every hardcoded external host
#      across production TS/JS/MJS/CJS sources, repo build/tooling scripts,
#      shell scripts, toolchain env, Wrangler templates, top-level spec JSON,
#      and GitHub workflows is declared, HTTPS-only, and free of URL userinfo
#      (excluding tests, i18n, notice generators, generated files, and loopback/
#      RFC-example hosts); embedded artifact pins match their digests/versions,
#      Wrangler templates stay free of personal IDs/routes/secrets (including
#      env.<name>.vars), and GitHub Actions workflows pin actions by commit SHA
#      and reference existing scripts; no wrangler.local.* files are tracked in git
#  19. web plugin import & string boundaries (backend/scripts/plugin-boundaries.ts):
#      no plugin under plugins/<id>/ui/ imports from another plugin's
#      directory, renderer/src/plugin-host/platform/ imports no plugin directory, the
#      renderer imports plugin implementations only through generated host
#      modules, the Mobile PWA imports nothing under renderer/src/plugin-host/,
#      and plugin i18n prefixes, CSS class prefixes and plugin IDs are isolated
#      from core/other plugins
#  20. backend layer order (backend/scripts/layers.ts): shared/, kernel/,
#      machine/, ../plugins/, hosts/ import only the layers before them, and a
#      feature imports another only through its protocol.ts or for types
#  21. standard test hygiene (backend/scripts/test-hygiene.ts): non-extended
#      unit tests across all packages must not use Bun.which, scripts/build.ts,
#      external subprocesses, Bun.sleep, real non-zero setTimeout, setInterval,
#      or sleep() without fake timers or extended/extendedDescribe
#  22. unified shrink-only allowlists (backend/scripts/allowlists.ts): validates
#      schema/sort-order of every spec/allowlists/*.json file and prints every
#      allowlist's current entry count
#  23. the UI kit's rules (renderer/scripts/kitRules.mjs): React Aria is imported
#      only under packages/ui/src/ui (tests aside), and no DOM element in renderer/src or
#      mobile/src has a native title (the kit's Tooltip instead; the files
#      that still do are spec/allowlists/native-title.json, shrink-only) or
#      is a hand-written icon button (a <button> of class `icon`: the kit's
#      IconButton instead; spec/allowlists/icon-buttons.json, shrink-only),
#      and no stylesheet of renderer/src wraps a row (`flex-wrap: wrap`: the
#      kit's ActionBar folds instead, and content that flows takes the
#      kit's class ui-flow, the one rule that wraps;
#      spec/allowlists/flex-wrap.json, shrink-only); no menu is drawn by hand outside the kit (role="menu":
#      the kit's menu instead; spec/allowlists/role-menu.json, shrink-only)
#      and no plugin imports the old components/Picker (the kit's dropdowns)
#  24. external reference datasets have a local owner, review and failure policy,
#      replay tests and no raw snapshot imports outside the declared owner
#  25. shared renderer reader and work-owner factories have state declarations
#      at direct production callers, including renamed imports and re-exports
set -euo pipefail
cd "$(dirname "$0")/.."
fail=0

echo "==> leftovers of bun build --compile"
left=$(find . \( -name node_modules -o -path './.claude' -o -path './.git' \) -prune -o -name '.*.bun-build' -print)
if [[ -n "$left" ]]; then echo "a compile ran in the repository and left (remove them; run it in a temporary directory):"; echo "$left"; fail=1; fi
slug=$(sed -n "s/^export const SLUG = '\(.*\)';$/\1/p" backend/shared/lib/brand.ts)

echo "==> brand literals"
# String literals containing the slug outside the brand files, ignoring
# comments.
hits=$(grep -rnE --include='*.ts' --include='*.tsx' "[\"'\`][^\"'\`]*\b${slug}\b" renderer/src plugins packages/*/src desktop/src backend site/src cloud/src cloud/web/src mobile/src --exclude-dir=node_modules 2>/dev/null \
  | grep -vE '(packages/client-core/src/brand\.ts|backend/shared/lib/brand\.ts|plugins/vscode/bridge/src/brand\.ts|cloud/src/brand\.ts|cloud/web/src/brand\.ts|mobile/src/brand\.ts|\.test\.tsx?:|__tests__/|/testdata/|/testing\.ts:)' \
  | grep -vE '^[^:]+:[0-9]+:\s*(//|/?\*)' || true)
if [[ -n "$hits" ]]; then
  echo "hardcoded '${slug}' (use the package's brand.ts):"
  echo "$hits"
  fail=1
fi
# The helpers of native/ and plugin native crates carry no product name: the
# hub's build and the desktop packaging name them.
native_dirs=(native)
for d in plugins/*/native; do
  [[ -d "$d" ]] && native_dirs+=("$d")
done
hits=$(grep -rniE --include='*.zig' --include='*.c' --include='*.h' --include='*.sh' --include='*.rs' --include='*.toml' "\b${slug}\b" "${native_dirs[@]}" 2>/dev/null || true)
if [[ -n "$hits" ]]; then
  echo "the product name in native/ or plugins/*/native (helpers carry none):"
  echo "$hits"
  fail=1
fi

# The same test ownership as the import graph, including plugin fixtures.
# Only inspect the filename. A test path in a source line cannot exempt it.
runtime_matches() {
  bun -e '
    import { isBackendTest } from "./backend/scripts/import-graph.ts";
    for (const line of (await Bun.stdin.text()).split("\n")) {
      if (line && !isBackendTest(line.split(":", 1)[0])) console.log(line);
    }
  '
}

echo "==> Bun's APIs only where Bun alone runs"
# The hub's shared code, kernel and features' hub sides also run in the
# desktop app's Electron (Node); tsconfig.node.json typechecks them with
# Node's types, this catches the rest (the features' other modules).
hits=$(grep -rnE "\bBun\.[A-Za-z]|from 'bun:|import\('bun:" --include='*.ts' backend/shared backend/kernel plugins backend/hosts backend/machine --exclude-dir=node_modules 2>/dev/null \
  | grep -vE '^plugins/[^/]+/(machine|ui)/' \
  | grep -vE '^backend/(machine/|hosts/(bun|machine)/)' \
  | grep -vE '^[^:]+:[0-9]+:\s*(//|/?\*)' || true)
hits=$(runtime_matches <<< "$hits")
if [[ -n "$hits" ]]; then
  echo "Bun's APIs outside the machine side, hosts/bun and tests:"
  echo "$hits"
  fail=1
fi

echo "==> Anthropic's Agent SDK in no executable"
# The chat host loads it from the machine's data directory at run time
# (plugins/chat/shared/claudesdk.ts); the product's code takes only its
# types, so that no build bundles it (scripts/build.ts refuses one that
# does). Tests use the development dependency.
hits=$(grep -rnE "(from|import\(|require\()[[:space:]]*['\"]@anthropic-ai/claude-agent-sdk(/[^'\"]*)?['\"]" --include='*.ts' --include='*.tsx' --include='*.mjs' backend/shared backend/kernel plugins backend/hosts backend/machine backend/scripts renderer/src desktop/src --exclude-dir=node_modules 2>/dev/null \
  | grep -vE '^[^:]+:[0-9]+:\s*(//|/?\*)' \
  | grep -vE "import type (\{[^}]*\}|\* as [A-Za-z_]+) from '@anthropic-ai/claude-agent-sdk';" || true)
hits=$(runtime_matches <<< "$hits")
if [[ -n "$hits" ]]; then
  echo "@anthropic-ai/claude-agent-sdk imported outside the tests other than for its types:"
  echo "$hits"
  fail=1
fi
if grep -qE '"@anthropic-ai/claude-agent-sdk"' <(sed -n '/"dependencies"/,/}/p' backend/package.json); then
  echo "@anthropic-ai/claude-agent-sdk is in backend/package.json's dependencies: it is a development dependency only"
  fail=1
fi

echo "==> desktopShell confined to renderer/src/host/desktop"
# The web UI talks to the desktop shell exclusively through renderer/src/host/ ports.
# Direct desktopShell references are permitted only in renderer/src/host/desktop/,
# packages/desktop-contract/src/contract.ts and packages/desktop-contract/src/contract/ (its derived interface),
# and test files under renderer/src/__tests__/ or plugins/<id>/ui/__tests__/.
hits=$(grep -rnE --include='*.ts' --include='*.tsx' '\bdesktopShell\b' renderer/src plugins/*/ui --exclude-dir=node_modules 2>/dev/null \
  | grep -vE '^renderer/src/(host/desktop/|__tests__/)' \
  | grep -vE '(\.test\.tsx?:|/__tests__/)' \
  | grep -vE '^[^:]+:[0-9]+:\s*(//|/?\*)' || true)
if [[ -n "$hits" ]]; then
  echo "desktopShell referenced outside renderer/src/host/desktop/ (use renderer/src/host/ ports instead):"
  echo "$hits"
  fail=1
fi

echo "==> host contract imports only platform-independent validation code"
# packages/desktop-contract/src/contract.ts and packages/desktop-contract/src/contract/*.ts must stay strictly
# sandbox-compatible: zero require(), zero dynamic import(), zero bare side-effect
# imports, and every static import/export-from must point only to ./contract/<m>
# (from contract.ts), a sibling ./<m>, or the validator (from contract/*.ts).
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
    if [[ "$f" != "packages/desktop-contract/src/contract.ts" && "$spec" == "zod/mini" ]]; then continue; fi
    if [[ "$f" == "packages/desktop-contract/src/contract.ts" ]]; then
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
done < <(find packages/desktop-contract/src/contract.ts packages/desktop-contract/src/contract -type f -name '*.ts' 2>/dev/null | sort)
if [[ "$contract_bad" -ne 0 ]]; then
  fail=1
fi

echo "==> cross references between the renderer, the shell, the hub, the Mobile PWA and the Cloud"
# renderer/ (the renderer), desktop/ (the shell), backend/ (the hub), mobile/
# (the Mobile PWA) and cloud/ (the Cloud Worker and its portal) meet at
# named modules only. Desktop IPC and shell messages live in packages/desktop-contract.
# The input package is shared by the shell and all renderers.
# The renderer takes nothing of the hub,
# the shell, the Mobile PWA or the Cloud (spec/'s JSON is shared data); the
# hub takes nothing of the renderer, the shell or the Cloud; the Mobile PWA
# consumes session packages and shared backend code. The Cloud Portal
# takes only the shared UI package and the hub brand. The Cloud Worker (cloud/src,
# cloud/local) takes of the hub backend/shared/ alone, and nothing of the
# renderer, the shell or the Mobile PWA.
# renderer-layers.ts checks mobile and cloud/web with the build policy.
# Runtime code only: tests, their helpers and testdata, and the build's
# scripts (backend/scripts, which write renderer/src's generated files) may reach
# further.
xref_bad=0
renderer_entries=$(bun -e 'import {rendererEntries} from "./scripts/lib/workspace.mts"; console.log(rendererEntries.join(" "))')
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
xref_runtime() { grep -vE '(\.(test|spec)\.tsx?$|/__tests__/|/tests/harness/|/testdata/|/testing\.ts$|/node_modules/)'; }
while IFS= read -r entry; do
  f=${entry%%:*}; rest=${entry#*:}; line=${rest%%:*}; spec=${rest#*:}
  target=$(xref_resolve "$f" "$spec")
  # The import-free shell path declarations are checked against every hub route.
  if [[ "$target" == packages/desktop-contract/src/shellPaths.ts && "$f" == backend/kernel/* ]]; then continue; fi
  if [[ "$target" == packages/desktop-contract/* && "$f" != renderer/* && "$f" != desktop/* && "$f" != plugins/*/ui/* && "$f" != plugins/*/desktop/* ]]; then
    echo "$f:$line: desktop-only contract '$spec'"
    xref_bad=1
  fi
  if [[ "$target" == plugins/* ]]; then
    # Generated entries and client ownership are checked from the resolved
    # package paths by plugin-boundaries.ts and contributions.ts.
    if [[ " $renderer_entries " == *" $f "* || "$f" == plugins/*/build.ts ]]; then
      continue
    fi
    # Generated workbench catalogs run only in the utility process or web worker.
    if [[ ( "$f" == desktop/src/extensionCatalog.ts || "$f" == renderer/src/plugin-host/extensionCatalog.ts ) && "$target" =~ ^plugins/[^/]+/extension/index(\.ts)?$ ]]; then
      continue
    fi
    if [[ "$target" =~ ^plugins/[^/]+/extension(/|$) && "$f" != plugins/*/extension/* ]]; then
      echo "$f:$line: only extension hosts may load '$spec'"
      xref_bad=1
      continue
    fi
    # Generated desktop plugin catalog and endpoint registry wire plugins/<id>/desktop/{index,contract}.
    if [[ ( "$f" == desktop/src/plugins.ts || "$f" == desktop/src/pluginEndpoints.ts ) && "$target" =~ ^plugins/[^/]+/desktop(/|$) ]]; then
      continue
    fi
    # A plugin's own UI may import its own desktop IPC contract.
    if [[ "$f" =~ ^plugins/([^/]+)/ui/ && "$target" =~ ^plugins/${BASH_REMATCH[1]}/desktop/contract(\.ts)?$ ]]; then
      continue
    fi
    # The shell shares only the import-free Web App catalog contract.
    if [[ "$f" == desktop/* && "$target" =~ ^plugins/webapps/shared/contract(\.ts)?$ ]]; then
      continue
    fi
    if [[ "$target" =~ ^plugins/[^/]+/ui(/|$) && "$f" != plugins/*/ui/* ]]; then
      echo "$f:$line: only the renderer plugin host and the owning plugin may import '$spec'"
      xref_bad=1
    elif [[ "$target" =~ ^plugins/[^/]+/desktop(/|$) && "$f" != plugins/*/desktop/* ]]; then
      echo "$f:$line: only the desktop plugin catalog and the owning plugin may import '$spec'"
      xref_bad=1
    elif [[ ! "$target" =~ ^plugins/[^/]+/(ui|desktop)(/|$) && "$f" != backend/* && "$f" != plugins/* ]]; then
      echo "$f:$line: '$spec' belongs to a server plugin"
      xref_bad=1
    fi
  fi
  case "$f" in
    desktop/*)
      if [[ "$target" == renderer/* ]]; then
        echo "$f:$line: the shell cannot import renderer code '$spec'"
        xref_bad=1
      fi ;;
    renderer/*|plugins/*/ui/*|plugins/*/build.ts)
      if [[ "$target" =~ ^(backend|desktop|mobile|cloud)/ || ( "$target" == spec/* && "$target" != *.json ) ]]; then
        echo "$f:$line: the renderer imports '$spec' (nothing of backend/, desktop/, mobile/ or cloud/; spec/'s JSON only)"
        xref_bad=1
      fi ;;
    plugins/*/desktop/*)
      if [[ "$target" =~ ^(renderer|mobile|cloud)/ || ("$target" == desktop/* && ! "$target" =~ ^desktop/src/pluginHost(\.ts)?$) || ("$target" == backend/* && "$target" != backend/shared/*) ]]; then
        echo "$f:$line: desktop plugin imports forbidden module '$spec'"
        xref_bad=1
      fi ;;
    backend/*|plugins/*)
      if [[ "$target" =~ ^(renderer|desktop|cloud)/ ]]; then
        echo "$f:$line: '$spec' is the renderer's, the shell's or the Cloud's (the hub imports none of them)"
        xref_bad=1
      fi ;;
    cloud/*)
      if [[ "$target" =~ ^(renderer|desktop|mobile)/ || ( "$target" == backend/* && "$target" != backend/shared/* ) ]]; then
        echo "$f:$line: the Cloud Worker imports '$spec' (of backend/ only backend/shared/; nothing of renderer/, desktop/ or mobile/)"
        xref_bad=1
      fi ;;
  esac
done < <(
  {
    find desktop/src desktop/helper -type f \( -name '*.ts' -o -name '*.mjs' \) 2>/dev/null
    ls desktop/*.cjs desktop/*.mjs 2>/dev/null
    find renderer/src plugins -type d \( -name node_modules -o -name dist \) -prune -o -type f \( -name '*.ts' -o -name '*.tsx' \) -print 2>/dev/null
    find backend -type f -name '*.ts' -not -path 'backend/scripts/*' -not -path '*/node_modules/*' 2>/dev/null
    find cloud/src cloud/local -type f \( -name '*.ts' -o -name '*.tsx' \) 2>/dev/null
  } | xref_runtime | sort | xref_specs | grep -E ":[^:]*(^|/)(renderer|desktop|backend|mobile|cloud|spec|plugins|packages)/[^:]*$"
)
for f in packages/desktop-contract/src/shellPaths.ts packages/input/src/keys.ts packages/desktop-contract/src/portSocket.ts packages/hub-contract/src/pairing.ts; do
  hits=$(grep -nE "(\bfrom[[:space:]]+|^[[:space:]]*import[[:space:]]|import\(|require\()" "$f" | grep -vE '^[0-9]+:[[:space:]]*(//|/?\*)' || true)
  if [[ -n "$hits" ]]; then
    echo "$f must have no imports:"
    echo "$hits"
    xref_bad=1
  fi
done
while IFS= read -r entry; do
  spec=${entry##*:}
  if [[ "$spec" != "../../../spec/redaction.json" ]]; then
    echo "${entry%:*}: packages/redaction/src/index.ts imports '$spec' (only ../../../spec/redaction.json)"
    xref_bad=1
  fi
done < <(ls packages/redaction/src/index.ts | xref_specs)
while IFS= read -r entry; do
  spec=${entry##*:}
  if [[ ! "$spec" =~ ^\./shell\.(en|zh-CN)$ ]]; then
    echo "${entry%:*}: the shell's messages import '$spec' (only ./shell.en and ./shell.zh-CN)"
    xref_bad=1
  fi
done < <(ls packages/desktop-contract/src/shell.ts packages/desktop-contract/src/shell.en.ts packages/desktop-contract/src/shell.zh-CN.ts | xref_specs)
while IFS= read -r entry; do
  spec=${entry##*:}
  if [[ ! "$spec" =~ ^\./(kit\.(en|zh-CN)|selection)$ ]]; then
    echo "${entry%:*}: the kit's messages import '$spec' (only the kit dictionaries and locale selection)"
    xref_bad=1
  fi
done < <(ls packages/ui/src/i18n/selection.ts packages/ui/src/i18n/kit.ts packages/ui/src/i18n/kit.renderer.ts packages/ui/src/i18n/kit.en.ts packages/ui/src/i18n/kit.zh-CN.ts | xref_specs)
if [[ "$xref_bad" -ne 0 ]]; then
  fail=1
fi

echo "==> flags and endpoints documented"
# Every flag of the command line and every route of the hub, composed as
# serve composes it (backend/scripts/reference.ts).
(cd backend && bun scripts/reference.ts) || fail=1

echo "==> external reference dataset ownership and imports"
bun scripts/dev-datasets.ts || fail=1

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
bun backend/scripts/contributions.ts --check || fail=1
bun backend/scripts/tokens.ts --check || fail=1
bun backend/scripts/css-tokens.ts --check || fail=1
(cd backend && bun scripts/registry.ts --check) || fail=1

echo "==> Codex's app-server types"
(cd backend && bun scripts/codex-schema.ts --check) || fail=1

echo "==> pinned native submodules"
bun backend/scripts/fetch-deps.ts --check || fail=1

echo "==> native helpers"
bun backend/scripts/native.ts --check || fail=1

echo "==> shell scripts syntax"
for sh_file in scripts/*.sh native/scripts/*.sh; do
  if head -n1 "$sh_file" | grep -q 'bash'; then
    bash -n "$sh_file" || fail=1
  else
    sh -n "$sh_file" || fail=1
  fi
done

echo "==> external sources, embedded pins, wrangler templates and workflows"
bun backend/scripts/external-sources.ts --check || fail=1
if command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  tracked_local=$(git ls-files '*wrangler.local.toml' '*wrangler.local.jsonc' '*.dev.vars*' 2>/dev/null || true)
  if [[ -n "$tracked_local" ]]; then
    echo "git tracks local Wrangler config or secret file(s) (remove from index; must stay git-ignored):"
    echo "$tracked_local"
    fail=1
  fi
fi

echo "==> web plugin import and string boundaries"
bun backend/scripts/plugin-boundaries.ts --check || fail=1
bun backend/scripts/renderer-layers.ts || fail=1

echo "==> shared renderer reads and work owners have state declarations"
readers_json=$(bun scripts/dev.ts inventory --readers) || fail=1
if [[ -n "${readers_json:-}" ]]; then
  bun -e 'const r = JSON.parse(process.argv[1]!); if (!r.workOwnerEntry) throw Error("Missing @host/workOwner check in readerInventory");' "$readers_json" || fail=1
fi

echo "==> backend layer order and hublink transport boundaries"
bun backend/scripts/layers.ts --check || fail=1
bun backend/scripts/hub-boundaries.ts || fail=1

echo "==> standard test hygiene"
bun backend/scripts/test-hygiene.ts --check || fail=1

echo "==> shrink-only allowlists summary"
bun backend/scripts/allowlists.ts --check || fail=1

echo "==> the UI kit's rules: React Aria in packages/ui/src/ui only, no native title, no hand-written icon button, no wrapping row, no hand-drawn menu, no Picker in plugins"
bun renderer/scripts/kitRules.mjs --check || fail=1
echo "==> window ownership and embedded frames in first-party UI code"
node renderer/scripts/windowRules.mjs --check || fail=1

echo "==> shared test vectors"
# The web UI's tests (central or co-located under plugins/<id>/ui/), or the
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

const testSources = [
  ...walk('packages', /\.test\.tsx?$/),
  ...walk('renderer/src', /\.test\.tsx?$/),
  ...walk('plugins', /\.test\.tsx?$/).filter((f) => f.replaceAll('\\', '/').includes('/ui/')),
  ...walk('desktop/src', /\.test\.tsx?$/),
].map((f) => readFileSync(f, 'utf8'));
const vectors = walk('spec/vectors', /\.json$/).sort();
let bad = false;
for (const v of vectors) {
  const rel = relative('spec/vectors', v).replaceAll('\\', '/');
  const dir = rel.split('/')[0]!;
  const needles = [rel, `${dir}/*.json`, `vectors/${dir}"`, `vectors/${dir}'`];
  if (!testSources.some((src) => needles.some((n) => src.includes(n)))) {
    console.error(`${v} is run by no renderer, plugin UI or desktop test`);
    bad = true;
  }
}
if (bad) process.exit(1);
EOF

exit $fail
