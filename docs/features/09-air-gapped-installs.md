# 09 · Air-gapped installs

Everything the product installs on machines reaches them verified, also where machines or the hub host have no internet. The operator's steps (`fetch-assets`, `--offline`, `--seed-dir`, `--agent-dir`) are in [deployment](../deployment.md#air-gapped-networks).

## Context

Lab and robot machines often have no internet access, and some sites have none at all. Offline builds from source are a non-goal.

## Decisions

- **Artifacts are resolved and verified on the hub host**, then uploaded: machine builds, code-server and its extensions come from an operator's directory, the hub's cache or a download (a mirror's URL templates, unless `--offline`), so machines never need to download. Machines may still download where allowed, checked against the digest the hub knows. Rejected: machines downloading code-server themselves, which fails offline and has no central verification.
- **Pinned digests, not HTTPS alone.** Default versions have pinned SHA-256 digests (`PINNED` in `backend/features/vscode/artifacts.ts`), machine builds the release's `SHA256SUMS`, other files a `<file>.sha256` sidecar; a mismatch is refused. Rejected: trusting HTTPS, since a compromised mirror would reach every machine.
- **Trust on first use for unpinned files**: a file with neither digest nor sidecar is used with a warning and its digest recorded, so an operator can bring their own versions.
- **What machines fetch themselves**: Xvfb comes from the machine's own package sources ([14](14-gui-windows.md)); Anthropic's Agent SDK for Claude Code's chats is downloaded by the machine where it can, else uploaded by the hub ([42](42-typescript-backend.md)).
- **Git Graph is not shipped.** Its license does not clearly grant redistribution, so it is downloaded for the user's installation, and a bundle holding it is not to be published without permission. Release archives carry the embedded components' licenses under `licenses/`.

## Invariants

- `PINNED` changes together with `DEFAULT_VERSION` and `DEFAULT_EXTENSIONS`, and herdr-core's digests with `VERSION` in `backend/scripts/hcdist.ts`.
- Extraction refuses an archive with an entry leaving the install directory.
