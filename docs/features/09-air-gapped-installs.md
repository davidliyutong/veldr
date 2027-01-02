# 09 · Air-gapped installs

Everything the product installs on machines reaches them verified, also where machines or the hub host have no internet. The operator's steps (`fetch-assets`, `--offline`, `--seed-dir`, `--agent-dir`) are in [deployment](../deployment.md#air-gapped-networks).

## Context

Lab and robot machines often have no internet access, and some sites have none at all. Offline builds from source are a non-goal.

## Decisions

An unavailable model catalog leaves the operator’s selection intact. The resolver reports the bundled catalog it actually supplies, so a missing or unverifiable disk file cannot appear as a successful update. A broken override cannot activate a different manifest behind the operator’s back. The artifact digest can include serialization details. A separate digest of the parsed models detects changed file pins and metadata under a reused version.

The [outer file](42-typescript-backend.md#one-executable-per-platform) suffices for a machine of its own platform. Never select a host runtime from a project or download one during startup. Validate the archive, the executable and the embedded host in staging before publishing a cross-platform build.

A release build retains its recorded public URL even on an isolated installation. The release resolver withholds that URL in offline mode, so the same decision rules out a direct fetch, forwarding the manifest request through a machine and giving the machine an archive URL. Local lookup and verification still run, including comparison with the hub executable. An empty cache reports the missing build and the operator directory needed to supply it.

The offline decision also precedes [subscription and status polling](29-ai-usage.md). Status checks use only fixed feeds. Separating these from account reads keeps the public transport free of subscription credentials.

A resumable transfer has one deadline across address lookup, response headers, body reads and any restart from byte zero. A timeout permits a verified retry from a retained prefix. Explicit cancellation honors the installer's cleanup policy once the file handle closes. The final cancellation check precedes atomic publication. A rename already submitted to the filesystem may still succeed.

Retries wait until the previous writer has closed and finished cleaning the same partial. Cache sweeps skip these paths, including their sidecars. The installer identifies its scratch directories because a file suffix or an old timestamp alone cannot establish ownership of a directory.

Each machine waiting for the same SDK pin can leave independently. The shared load owns its deadline and cancels the actual transfer when that deadline expires. Dropping only its promise would leave the writer holding the staging file when another machine retries.

A release manifest received in part or interrupted after the response headers cannot trigger a retry through a machine. The Hub has already reached the origin. When a tunnel is permitted, its deadline includes opening every stream and following redirects. Late streams close before sending a request.

The manual SDK registry override is also cancellable while caching the tarball. Cached bytes are independent of the active pin. Only a live request may change it.

Use one Doctor report for the channel and dependency rows so a refresh cannot mix two revisions. A status refresh leaves an import running. Replacing the connection retires pending confirmations.

A manual override and its predecessor must both survive a round trip through the dependency descriptor. An unrecognized record, a missing field or a broken predecessor suspends the whole file. Rewriting a subset would discard other saved choices. The UI sends the revision of the report that opened the dialog. A change to any pin invalidates that revision because a save replaces the entire file. An explicit request to restore a missing predecessor leaves the current pin in place.

Retention preserves the selected pin, its previous version and the signed channel's files. An unreadable source suspends expiry. Before deleting, the sweep checks the current file identity and the selection it used to decide retention. A read failure cannot establish corruption. A digest mismatch can only retire the file that was actually checked.

An active dependency manifest must still be verifiable after restart. The store keeps the exact signed bytes because parsing and serializing JSON can change the bytes covered by Ed25519. It rechecks the signature and schema with the current release keys. Expiry or selecting another channel makes the manifest dormant without reducing the accepted sequence. An older cache with only parsed fields can supply a sequence floor but cannot choose executable dependencies. If the floor cannot be read reliably, even a signed update cannot replace the file.

Signed manifests share one deadline with their detached signatures, starting before DNS. Either failure cancels the companion transfer. Model pricing fetches a fixed LiteLLM source with a separate byte budget. Offline mode prevents automatic and manual refreshes and hides even cached charges. [Bibliography lookups](55-latex-studio.md) share the public metadata transport but accept only identifiers for fixed providers. The transport resolves the name once and connects to that address, including through a proxy tunnel, so a signed manifest and its signature come from the same server. It accepts private and reserved addresses: a fake-IP DNS proxy answers with them, and every paired device already has full access to the hub's network. The original authority still governs certificate checks and proxy exclusions. No metadata request carries model credentials. Resumable downloads retain their own verification and staging rules. Model APIs, public metadata and usage checks share the response byte limit implementation. It checks the complete stream because an oversized response can have a syntactically valid prefix. Each caller retains its destination policy and credential handling.

Model, subscription and Cloud requests share cancellation and redirect refusal. A transport can return headers after cancellation. In that case the caller has already stopped waiting and the transport must discard the late stream. Subscription checks retain the redirect status alone because a renewal distinguishes a refused redirect from a transient network failure. A submitted renewal continues under its own deadline to avoid losing a newly issued token. Public metadata carries none of these credentials.

All managed downloads, public metadata lookups, credentialed API calls, and Cloud signaling WebSockets resolve proxies through one shared policy (`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, and `NO_PROXY` including IPv4/IPv6 CIDRs, bracketed IPv6 ports, and mandatory loopback exclusions). Artifact downloads follow redirects hop by hop so each hop re-evaluates proxy exclusions, strips cross-origin credentials, and refuses HTTPS-to-HTTP downgrades. Unsupported proxy schemes fail closed rather than falling back to direct connections, and proxy credentials are stripped from error messages. Machine-side `curl` downloads likewise pin redirect protocols to HTTPS for HTTPS origins and preserve loopback exclusions in `NO_PROXY`. Offline mode rejects managed fetches and Cloud outbound traffic before any DNS lookup or socket connection.

- **Artifacts are resolved and verified on the hub host**, then uploaded: machine builds, code-server and its extensions come from an operator's directory, the hub's cache or a download (a mirror's URL templates, unless `--offline`), so machines never need to download. Machines may still download where allowed, checked against the digest the hub knows. Rejected: machines downloading code-server themselves, which fails offline and has no central verification.
- **Pinned digests, not HTTPS alone.** Default versions have pinned SHA-256 digests (`PINNED` in `plugins/vscode/hub/artifacts.ts`), machine builds the release's `SHA256SUMS`, other files a `<file>.sha256` sidecar; a mismatch is refused. Rejected: trusting HTTPS, since a compromised mirror would reach every machine.
- **Trust on first use for unpinned files**: a file with neither digest nor sidecar is used with a warning and its digest recorded, so an operator can bring their own versions.
- **What machines fetch themselves**: Xvfb comes from the machine's own package sources ([14](14-gui-windows.md)); Anthropic's Agent SDK for Claude Code's chats is downloaded by the machine where it can, else uploaded by the hub ([42](42-typescript-backend.md)).
- **Git Graph is not shipped.** Its license does not clearly grant redistribution, so it is downloaded for the user's installation, and a bundle holding it is not to be published without permission. Release archives carry the embedded components' licenses under `licenses/`.

## Invariants

- `PINNED` changes together with `DEFAULT_VERSION` and `DEFAULT_EXTENSIONS`, and herdr-core's digests with `VERSION` in `backend/scripts/hcdist.ts`.
- Extraction refuses an archive with an entry leaving the install directory.
