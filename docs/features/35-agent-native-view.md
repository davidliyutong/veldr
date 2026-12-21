# 35 · Coding agents' sessions, transcripts and Terminal Advanced Preview

## Context

[Detection](25-agent-detection.md) identifies a running program. [Workspace restore](33-workspace-restore.md) and the [phone preview](53-mobile-pwa.md#the-agents-preview) also need its conversation. Several agents can share a directory, and their session formats change across releases. Inspect the process and its files without installing hooks or migrating user data.

## Decisions

### One registry of agent kinds

Derive support for [providers](44-ai-providers.md), [collaboration](47-agent-collab.md) and other features from `backend/shared/agents/kinds.ts`. A new kind needs a matching detector manifest. Regenerate the public registry with `make tokens`. Keep headless launch arguments, environment, session metadata and minimum one-shot versions private to the hub and machine. An ACP subscription's advertised [isolation](43-ai-assistant.md#trust-and-execution) must match its sandbox.

The agents plugin owns preview ranking and streaming. [Chats](37-agent-chats.md) and [usage accounting](29-ai-usage.md) need the shared session drivers even when preview is disabled.

### Finding the session without touching the agent

A validated process record or an exclusively held root session can identify the current conversation. A shared daemon cannot. A launch argument describes the initial conversation and can survive a switch. Treat it and timing clues as suggestions. Resolve conflicts before using a session for input, transfer or restart.

The node can compare changes on the visible screen with recent assistant replies while a terminal is observed. Repeated text, shared history and missing candidates can all produce plausible matches. Even repeated matches only recommend a choice. Keep fingerprints local and ephemeral. A suggestion never opens a transcript or authorizes input.

Pi can close its session file while idle. Require an explicit UUID for preview. Pi v3 records a tree. Show changes of parent in file order to preserve abandoned branches without repeating ancestors. Reading an older format stops at a version notice because migration requires writes.

### Choosing a session

Bind the offered list and the choice to the observed process. Reject a selection from an earlier observation even when the address is unchanged. Direct process evidence overrides it. A new root session can indicate a conversation change, so reconsider the choice then. Use single-press controls outside the Tab order because a [selectable list](52-ui-components.md#lists-dropdowns-and-fields) would take keyboard input from the terminal.

### Transcripts parsed on the machine

Validate IDs for the agent kind before using them in paths or commands. OpenCode also accepts native `ses_*` IDs throughout preview and recovery. Read only user-owned regular files under the agent's session root. Limit record sizes and output, replace images with placeholders and isolate [read-only database access](29-ai-usage.md#other-programs-databases) from the node's event loop. Forward transcript tails and cached rollout metadata verify their consumed prefix or SQLite message snapshots (`backend/machine/agents/version.ts`) so in-place rewrites rotate the opaque file identity and reset the cursor while pure appends advance without reloading.

Show an agent's queue read-only when its transcript records it. An in-memory queue cannot be reconstructed safely.

### A curtain over the terminal

An overlay avoids resizing a shared terminal. Keep it inside the terminal's stacking context so other panes' menus stay above it. Capture pointer input over the preview and leave typing in the terminal in split view. Fold the preview when the agent needs a terminal response. The layout preference stays on the client.

Only macOS desktop assigns Cmd+Shift+V by default. Windows and Linux terminals use Ctrl+Shift+V for paste, and browsers reserve it too.

### Sending to the terminal

Send immediately as bracketed paste followed by a separate Enter. Agents can interpret a burst containing Enter as a multiline paste. Before each write, verify the same live connection, pane registration, foreground program and session. Stop on a blocked agent, selection list or dialog. A stray Enter can choose a model or approve an action.

Keep the draft if the terminal refuses input. Never replay terminal input. Shared input history stays in page memory because prompts can contain secrets.

### Switching between the terminal and a chat

Reserve one transfer per terminal across the header and preview. Resolve the receiving chat service before interrupting the agent. Bind confirmation and every keystroke to the original machine, plugin registrations, pane and confirmed session. Reopening the same address or republishing the service invalidates pending input.

Ask the CLI to exit and wait for detection to confirm it has gone before importing. A return to the shell can finish the wait but must never receive a delayed Enter. [The reverse transfer](37-agent-chats.md#moving-a-conversation) also protects the session from concurrent writers.
