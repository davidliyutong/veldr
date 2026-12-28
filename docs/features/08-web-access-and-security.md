# 08 · Device pairing and access

## Trust boundary

**Every paired device has full control of the hub and its connected machines.** A phone can run commands and pair other devices even if its UI omits those controls. Shell access as the hub account defeats resource filters. Use [separate accounts and hubs](../../SECURITY.md#threat-model) to isolate users.

Only private desktop stdio or an authenticated [hublink session](46-remote-mode.md#pairing-and-identity) establishes identity. Ignore headers, addresses and display names as evidence of identity. Restrict unknown keys to pairing. Revocation closes the device's sessions. The packaged hub checks both the authenticated key and its pairing ID again under the registry's read lock when installing a session. Deletion excludes that step until commit, so pairing the same key again cannot complete an older handshake.

[Upgrading](../deployment.md#upgrading) preserves pairings and their identities for personal data and audit history. Full access also applies to devices paired under earlier restrictions. Revoke unwanted pairings before upgrading. [Agent permissions](37-agent-chats.md#what-an-agent-may-do) and [collaboration approvals](47-agent-collab.md#identity-and-trust) remain independent.

## Local layout delegation

A [local launcher](../reference.md#local-layout-inspection) needs `--layout-stdio` or `--layout-mcp` on its launch pipes and one native confirmation to inspect the active workspace on the built-in or a paired hub. Once approved, all layout inspection operations (layout, activity, plugins, timing, masked screenshots and layout preferences) remain available until the user stops sharing, the pipe closes, the window or workspace changes, or the paired session disconnects or is revoked. A pane can move while the shell waits; discard results outside the approved window, connection and layout revision.

## Test window inspection

[Isolated inspection](../reference.md#isolated-development-inspection) uses a separate desktop, home and entry point so test fixtures cannot authorize changes to a real workspace.
