# Releasing

The version comes from the git tag: `scripts/build.sh` injects `git describe --tags` (or `$VERSION`) into the hub, which is the machine build too. The `version` fields of `renderer/package.json` and the extension's `package.json` are not published and need not match; the bridge extension is reinstalled whenever its content changes.

1. Start from a clean `dev` that contains `main`; CI runs only on pull requests, so the release's pull request into `main` is what tests it. Run `make check test` and `make it` (with the pinned terminal core, which it fetches) locally.
   For the [terminal core transition](#terminal-core-transition), run `bun backend/scripts/release-verify.ts --check-repo` and verify both live legacy adoption and drained migration before tagging. The Linux archive smoke check (`e2e/machines/payloads/machine-node/archive.sh`) exercises both a fresh instance and `--transition`.
2. If the default code-server version or extensions changed, make sure the pinned digests in `plugins/vscode/hub/artifacts.ts` (`PINNED`) were updated from the upstream source ([release-manager](.claude/agents/release-manager.md)); the same for herdr-core (`backend/scripts/hcdist.ts`) and the pinned native submodules (`backend/scripts/deps.ts`).
   When changing price conversion or matching rules, update the pricing rules revision, run the pricing and Usage fixture tests and verify offline operation. Rates are fetched at runtime and require no release artifact.
3. After dependency changes regenerate Rust notices with `native/scripts/rust-notices.sh` and run `scripts/notices.sh`. Review the license files as well as the summary.
4. Write the changelog. Feature and fix pull requests do not touch `CHANGELOG.md`; a `release-manager` subagent adds an entry to `[Unreleased]` for each user-visible change merged since the last tag, then renames `[Unreleased]` to `[X.Y.Z] - YYYY-MM-DD` and starts a new empty `[Unreleased]` section. Read its entries, commit as `release: vX.Y.Z` on `dev`, and merge the pull request into `main` once its CI is green (`main` takes no direct pushes).
5. Update the local `main` to the merge and tag it: `git tag -a vX.Y.Z -m vX.Y.Z main && git push origin vX.Y.Z`.
6. The `release` workflow builds the archives and installers, writes `SHA256SUMS` over them and the archived executables, and creates the GitHub release with the changelog notes. Public repositories also attest build provenance. All targets must pass. macOS release builds require `MACOS_SIGN_CERTIFICATE` (base64 Developer ID Application `.p12`), `MACOS_SIGN_CERTIFICATE_PASSWORD`, `MACOS_NOTARY_APPLE_ID`, `MACOS_NOTARY_TEAM_ID` and `MACOS_NOTARY_PASSWORD` (an app-specific password). Ad hoc signing remains available for local verification. The Windows and Linux packages are unsigned.
7. Smoke test the release: install the CLI with `curl -fsSL https://veldr.app/cli/install.sh | sh` (served from `site/`; it verifies `SHA256SUMS`), or verify a downloaded archive with `sha256sum -c --ignore-missing SHA256SUMS`, and check `veldr version`. Install the desktop app on each system ([deployment](docs/deployment.md#desktop-app)) and check that it starts its hub and loads the UI: on a Mac from the DMG (allowing it once if it is signed ad hoc), on Windows with the setup (adding an SSH machine with a key in the ssh agent), on Linux with the deb (and the AppImage where FUSE 2 is installed).

Builds are reproducible for a given commit and toolchain, so a local `VERSION=vX.Y.Z TARGETS="…" scripts/build.sh` can be compared with the release.

Version numbers follow semantic versioning. Changes that require users to act (flags removed or renamed, data directories moved without migration, protocol changes between clients and the hub) are breaking.

Hub API 7 changes the terminal credit frame. Tell users to update the hub, desktop clients and Mobile PWA together. For upgrades from 0.8 or earlier, also call out the removal of device and user grants and the move of model pricing routes under `/api/p/pricing`. Existing pairings remain valid. Every paired device gains full control of the hub and its machines. Users should revoke any pairing they no longer trust before upgrading.

## Terminal core transition

### Release sequence

1. **Transition release.** The last dual-core release: fresh starts default to the built-in core with bundled `veldr-holder`, while `herdr-core` remains carried for adoption and offline migration ([21](docs/features/21-terminal-core.md#offline-transition)). Keep its archives, `SHA256SUMS` and desktop installers published for offline and skipped-upgrade machines.
2. **Field verification.** Verify live legacy upgrades, drained migrations and formal desktop packages in use before scheduling removal.
3. **Post-transition removal release.** Strictly a later release cut only after the transition release is published and verified.

### Pre-release verification

Run `bun backend/scripts/release-verify.ts` (see `--help` for checks and flags) locally before tagging (`--check-repo`) and automatically in `.github/workflows/release.yml` (Stage 1 archives, macOS desktop signing/notarization, and `publish` with `--expect-desktop`). Any failure blocks tagging or publishing until fixed and re-verified.

Finalize the embedded host and helpers before signing the outer executable. Compute machine checksums over the final archive and its executable. The macOS desktop signature can change the app’s local core digest. Keep the original machine archives intact. Verify the signed helper’s embedded runtime against the staged runtime.

Build installers on each target OS. The packaging step opens each final installer, checks the installed bytes against the packaged app, exercises the private desktop connection and tests both holder modes on the matching POSIX platform. Keep the generated `evidence/*.json` with the matching installers until `--expect-desktop` checks all ten against the six machine archives. A rebuilt installer needs fresh evidence. Never upload the evidence as a user download.

Run the [isolated upgrade and performance checks](e2e/native/README.md) with both the previous release and the recorded baseline. On a signed, notarized Mac install, verify the stable holder path under **Settings › Terminal › Permissions**. Check denied access, grant it in System Settings, and check a fresh terminal after relaunch. Keep an existing terminal alive across the update.

Before tagging, also verify the live scenarios manually: live `herdr-core` adoption across reconnect, drained migration (`veldr node migrate-terminal-core`), and upgrading a formal desktop package while a chat host is busy.

### Stop-cutover and rollback conditions

Halt cutover (do not advance to the removal release and pause further migrations) if any of the following occurs:

- a live `herdr-core` session loses process identity, terminal address or continuous output on reconnect, or a parallel core starts on `hc.sock`;
- drained migration (`veldr node migrate-terminal-core`) corrupts layout or address floor, duplicates addresses on retry, or stops `herdr-core` after a failed write or readback;
- a busy chat host is interrupted mid-turn during upgrade, loses or duplicates replies on reconnect catch-up, or fails to cancel takeover when becoming busy again;
- `veldr-holder` fails on any supported platform or libc, or macOS signing, notarization or Full Disk Access regresses.

**Safe rollback.** Machines still running `herdr-core` remain adopted without migrating. Never downgrade a hub over forward-migrated databases ([upgrading](docs/deployment.md#upgrading)); pause further migrations and ship a patched dual-core transition release before retiring the legacy startup chain.

### Removing the legacy startup chain

Cut the post-transition removal release only after the transition release is published and verified with no open stop-cutover incidents, while keeping the transition release published for skipped and offline machines.

- **Remove then:** legacy bundling/distribution, install, start and selection entry points.
- **Keep:** socket adoption of a running `herdr-core`, the stop path while its existing binary remains on disk, cleanup exemptions for `hc/herdr-core` and `~/.local/state/herdr-core/`, and operator guidance to drain skipped machines through the published transition release.

## Plugin registry

Keep the root key (`veldr-root`) outside CI. Only the release key (`veldr-release`) belongs in `PLUGIN_SIGNING_KEY` in the protected GitHub `release` environment. Restrict the environment to approved release tags and reviewers. The secret contains an Ed25519 PKCS#8 PEM or unencrypted OpenSSH private key. The workflow checks the key against the [signed public roots](spec/plugin-roots.json) before signing. The site and application ship the same public history.

Run `bash scripts/plugin-assets.sh` after staging native helpers. For a local release with the 1Password SSH agent, set `SSH_AUTH_SOCK` to its socket and `RELEASE_URL` to the GitHub release download prefix. Run `bun backend/scripts/plugin-registry.ts --agent dist/previous` with the preceding `roots.json`, `registry.json` and `registry.sig` in that directory. Omit the directory only for the first publication. No private key export is needed locally.

Publish a fresh catalog before its expiry (at most 90 days). Retain old public assets referenced by the index. Bump each changed ZIP's SemVer, including every package re-signed on key rotation. Verify the catalog and installation on an isolated instance after publication.

### Rotation and revocation

Run `bun backend/scripts/plugin-root.ts status` to verify the chain and check its expiry and key IDs. Renew before expiry. Identify new agent keys independently with `ssh-add -l`. Use `public` to obtain the base64 public key and its hexadecimal key ID.

```sh
bun backend/scripts/plugin-root.ts public "$SSH_FINGERPRINT"
bun backend/scripts/plugin-root.ts draft next.json --expires "$EXPIRY_DATE" --release "$NEW_PUBLIC_KEY"
bun backend/scripts/plugin-root.ts sign next.json
bun backend/scripts/plugin-root.ts apply next.json
```

Use a UTC date (`YYYY-MM-DD`). Omit `--release` for renewal. To rotate roots, supply the complete set of `--root PUBLIC_KEY` values and `--threshold N`. Review the draft independently before signing. Collect signatures on that same proposal with `sign next.json --key SSH_FINGERPRINT` until both the previous and proposed thresholds are met. Keep each signed version permanently. Commit the updated chain, update the release secret if it changed, and deploy the site and release from that history.

For a compromised release key, replace it and include `--revoke-key OLD_HEX_KEY_ID` in the same draft. The prior catalog signed by that key is discarded. For a bad build use `--revoke-version ID@VERSION` to block all copies or `--revoke-zip HEX_DIGEST` for exact bytes. Revocations are permanent. Deploy the updated site immediately so clients can withdraw affected installations even before a replacement release is available.

The initial root has one custodian. Loss or compromise of a root quorum requires a new application trust anchor distributed through an independently authenticated channel. Move to a threshold across independent custodians before relying on recovery from the loss of any single root key.
