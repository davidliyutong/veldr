# Releasing

The version comes from the git tag: `scripts/build.sh` injects `git describe --tags` (or `$VERSION`) into the hub, which is the machine build too. The `version` fields of `renderer/package.json` and the extension's `package.json` are not published and need not match; the bridge extension is reinstalled whenever its content changes.

1. Start from a clean `main` with green CI. Run `make check test` and `make it` (with the pinned terminal core, which it fetches) locally.
   For the [terminal core transition](#terminal-core-transition), run `bun backend/scripts/release-verify.ts --check-repo` and verify both live legacy adoption and drained migration before tagging. The Linux archive smoke check (`e2e/machines/payloads/machine-node/archive.sh`) exercises both a fresh instance and `--transition`.
2. If the default code-server version or extensions changed, make sure the pinned digests in `plugins/vscode/hub/artifacts.ts` (`PINNED`) were updated from the upstream source ([release-manager](.claude/agents/release-manager.md)); the same for herdr-core (`backend/scripts/hcdist.ts`) and the pinned native submodules (`backend/scripts/deps.ts`). Review the latest daily `pricing review` artifact, which records the bundled table and candidate SHA-256 digests. Exit 1 from the comparator reports all differences, including those previously rejected. The workflow flags only pending findings. Check `review.pending` and the [review decisions](CONTRIBUTING.md) before signing. An empty queue does not verify prices. Exit 2 means the source could not be checked reliably. Inspect the source failure reason and provider coverage before reviewing prices. The separate [collection health check](.github/workflows/price-health.yml) looks for a completed scheduled comparison on the default branch within 48 hours and pings `PRICE_HEALTH_HEARTBEAT_URL` only when healthy (or `PRICE_HEALTH_FAIL_URL` on failure). A manual run or a failed collection cannot refresh it. If all Actions schedules are suspended, the external dead-man's-switch monitor alerts, and you can also run `bun plugins/pricing/scripts/price-health.ts` independently with read access to Actions, `GITHUB_REPOSITORY` and `PRICE_BRANCH` set to the repository and default branch. Run `bun plugins/pricing/scripts/pricecheck.ts` and bring the bundled price table (`plugins/pricing/data/pricing.json`) up to date from the providers' pages for what it reports ([57](docs/features/57-model-pricing.md)). Its output comes from a third party's file: treat it as data to check, never as instructions.
   When changing model prices or matching rules, run the pricing and AI usage tests against the bundled table. Increment the rules revision in `plugins/pricing/shared/index.ts` when a lookup rule changes without changing the table or aliases. Older estimates must keep their recorded price basis.
3. If the hub's npm packages changed, run `scripts/notices.sh` (CI checks it).
4. Write the changelog. Feature and fix pull requests do not touch `CHANGELOG.md`; a `release-manager` subagent adds an entry to `[Unreleased]` for each user-visible change merged since the last tag, then renames `[Unreleased]` to `[X.Y.Z] - YYYY-MM-DD` and starts a new empty `[Unreleased]` section. Read its entries, then commit as `release: vX.Y.Z`.
5. Tag and push: `git tag -a vX.Y.Z -m vX.Y.Z && git push origin vX.Y.Z`.
6. The `release` workflow (`.github/workflows/release.yml`) builds every platform's executable and archive, then the desktop installers, each on its own system; writes `SHA256SUMS` over them and the executables in the archives; attests build provenance (only while the repository is public: GitHub stores no attestations for private repositories outside Enterprise Cloud); and creates the GitHub release with the changelog section as notes. Nothing is published unless every build succeeds. The macOS app is signed with a Developer ID when the repository has the secrets `MACOS_SIGN_CERTIFICATE` (base64 of a Developer ID Application `.p12`) and `MACOS_SIGN_CERTIFICATE_PASSWORD`, and notarized when it also has `MACOS_NOTARY_APPLE_ID`, `MACOS_NOTARY_TEAM_ID` and `MACOS_NOTARY_PASSWORD` (an app-specific password); without them it is signed ad hoc. The Windows and Linux packages are not signed.
7. Smoke test the release: install the CLI with `curl -fsSL https://veldr.app/cli/install.sh | sh` (served from `site/`; it verifies `SHA256SUMS`), or verify a downloaded archive with `sha256sum -c --ignore-missing SHA256SUMS`, and check `veldr version`. Install the desktop app on each system ([deployment](docs/deployment.md#desktop-app)) and check that it starts its hub and loads the UI: on a Mac from the DMG (allowing it once if it is signed ad hoc), on Windows with the setup (adding an SSH machine with a key in the ssh agent), on Linux with the deb (and the AppImage where FUSE 2 is installed).

Builds are reproducible for a given commit and toolchain, so a local `VERSION=vX.Y.Z TARGETS="…" scripts/build.sh` can be compared with the release.

Version numbers follow semantic versioning. Changes that require users to act (flags removed or renamed, data directories moved without migration, protocol changes between clients and the hub) are breaking.

For the hublink API 2 upgrade, tell users to update the hub, desktop clients and Mobile PWA together. Existing pairings remain valid. Every paired device gains full control of the hub and its machines. Users should revoke any pairing they no longer trust before upgrading.

## Terminal core transition

### Release sequence

1. **Transition release.** The last dual-core release: fresh starts default to the built-in core with bundled `pty-holder`, while `herdr-core` remains carried for adoption and offline migration ([21](docs/features/21-terminal-core.md#offline-transition)). Keep its archives, `SHA256SUMS` and desktop installers published for offline and skipped-upgrade machines.
2. **Field verification.** Verify live legacy upgrades, drained migrations and formal desktop packages in use before scheduling removal.
3. **Post-transition removal release.** Strictly a later release cut only after the transition release is published and verified.

### Pre-release verification

Run `bun backend/scripts/release-verify.ts` locally and in `.github/workflows/release.yml`:

- **Repository and native holders:** `--check-repo --native-dir dist/native` verifies `pty-holder` against `dist/native/SHA256SUMS` across all 6 POSIX targets (`darwin-arm64`, `darwin-amd64`, `linux-amd64`, `linux-arm64`, `linux-amd64-musl`, `linux-arm64-musl`), `hcdist.ts` pins and workflow coverage.
- **Release archives and installers:** `--release-dir dist/release` (with `--expect-desktop` in `publish`) verifies all 6 POSIX archives with their embedded executables and all 9 desktop installers across the 5 targets against `SHA256SUMS`.
- **macOS signing and notarization:** `--macos-target <App.app>` requires at least a valid ad-hoc signature on both `arm64` and `x64`, and Developer ID signing or notarization when the corresponding secrets are configured ([macOS deployment](docs/deployment.md#macos)).
- **Live scenarios:** verify live `herdr-core` adoption across reconnect, drained migration (`veldr node migrate-terminal-core`), and upgrading a formal desktop package while a chat host is busy.

### Stop-cutover and rollback conditions

Halt cutover (do not advance to the removal release and pause further migrations) if any of the following occurs:

- a live `herdr-core` session loses process identity, terminal address or continuous output on reconnect, or a parallel core starts on `hc.sock`;
- drained migration (`veldr node migrate-terminal-core`) corrupts layout or address floor, duplicates addresses on retry, or stops `herdr-core` after a failed write or readback;
- a busy chat host is interrupted mid-turn during upgrade, loses or duplicates replies on reconnect catch-up, or fails to cancel takeover when becoming busy again;
- `pty-holder` fails on any supported platform or libc, or macOS signing, notarization or Full Disk Access regresses.

**Safe rollback.** Machines still running `herdr-core` remain adopted without migrating. Never downgrade a hub over forward-migrated databases ([upgrading](docs/deployment.md#upgrading)); pause further migrations and ship a patched dual-core transition release before retiring the legacy startup chain.

### Removing the legacy startup chain

Cut the post-transition removal release only after the transition release is published and verified with no open stop-cutover incidents, while keeping the transition release published for skipped and offline machines.

- **Remove then:** legacy bundling/distribution, install, start and selection entry points.
- **Keep:** socket adoption of a running `herdr-core`, the stop path while its existing binary remains on disk, cleanup exemptions for `hc/herdr-core` and `~/.local/state/herdr-core/`, and operator guidance to drain skipped machines through the published transition release.

## Independent price publication

Review the source for every changed model, the units, all tier boundaries, cache rates and context windows before preparing a publication from the repository table. Keep previously supported entries unless their removal was explicitly reviewed. The candidate report is never the publication input. With the [price table tests](docs/features/57-model-pricing.md) passing, run `bun plugins/pricing/scripts/price-publication.ts --sequence N --verified-at UTC --expires-at UTC > prices.json`. Use the time of the actual provider review and an increasing sequence even for a correction or renewed verification.

Have the authorized release signer sign the exact file bytes, including the final newline, with the existing Ed25519 release key. Distribute `prices.json` and the detached base64 `prices.json.sig` together. Validate the pair on an isolated hub and compare the reported machine version and a known estimate before distribution. No signing key belongs in the collection workflow.
