# 11 · Naming and renames

The product's name has one definition, and renaming the product is one mechanical step.

## Context

The name is in executables, directories on machines, terminal core sessions, environment variables, browser storage, the extension's and the desktop app's ids, and the docs. Renaming herdr-core's identifiers or the upstream repositories of native dependencies (`backend/scripts/deps.ts`) is a non-goal.

## Decisions

- **One definition per package, copied where it cannot be imported**: `backend/shared/lib/brand.ts` is the source; `packages/client-core/src/brand.ts` and the bridge extension's `src/brand.ts` are copies, and other packages re-export it. Display name and slug are apart, so the visible name changes without touching identifiers.
- **One rename command** (`scripts/rename.sh`) replaces slug and environment prefix in every tracked text file but `CHANGELOG.md`, moves the extension's directory and sets the display name. Rejected: a search-and-replace when needed, which orphans persisted state silently; a permanent internal id apart from the name, which keeps the old name in paths forever.
- **A renamed version is a namespace of its own**: what the old name left (data directories, sessions, storage) is not read, moved or removed. Carrying state across a rename is a non-goal.
- **What users redo after a rename**: macOS treats a new desktop app id as a new app, whose permissions are granted again; VS Code keybindings the user gave the bridge's commands (`<slug>.sendToAgent`, …) must be rebound. The hub's own command ids carry no product name.

## Invariants

- `backend/shared/lib/brand.test.ts` checks the copies against the hub's definition, and `scripts/check.sh` fails on the slug in a string literal of TypeScript outside the brand files and in `native/`.
