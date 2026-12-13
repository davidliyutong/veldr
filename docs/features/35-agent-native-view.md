# 35 · Coding agents' sessions, transcripts and Terminal Advanced Preview

The registry of the coding agents' kinds; which session the agent in a terminal runs; and the preview over its terminal, a curtain that shows the session's transcript as a chat pane does and sends text to the terminal.

## Context

Agent detection ([25](25-agent-detection.md)) tells which agent runs in a terminal, not which conversation: without that, a restore can only continue the directory's latest one ([33](33-workspace-restore.md)), and a long structured answer is read as raw terminal output. The agents keep their sessions in files and databases of their own, whose formats change with their releases and which this product only reads. On the phone the preview is the way to work with a coding agent CLI ([53](53-mobile-pwa.md#the-agents-preview)).

## Decisions

### One registry of agent kinds

A coding agent kind is a row of `backend/shared/agents/kinds.ts`, the one list of the agents: no feature keeps its own list of agent ids, each derives it from the row's fields, so a row is all a new agent needs to appear wherever its fields put it. A new kind follows these rules:

- It has a detector manifest of the same id (`backend/features/agents/machine/detect/manifests`); then `make tokens` writes the kinds into `spec/generated/registry.json`, which the web UI reads (`web/src/conversation/kinds.ts`).
- Its fields decide where it appears: a chat spec makes it one of the chats' agents ([37](37-agent-chats.md)), an agent entry of the AI provider registry ([44](44-ai-providers.md)) and an agent that agent collaboration starts ([47](47-agent-collab.md)); a chat spec's `oneShot` makes it a subscription of the AI assistant ([43](43-ai-assistant.md)), whose isolation tier an ACP agent's sandbox profile must match; `usageProvider`, `usageLimits` and `transcript` place it in AI usage ([29](29-ai-usage.md)); `transcript` also gives it sessions and the preview, which needs a session driver and a transcript parser.
- The registry's JSON carries only what the UI needs. The chat host's command line, its environment, session metadata and the one-shot's minimum version stay on the machine's and the hub's side (`chatSpec`), never in the JSON.
- Session ids are lower-case UUIDs (OpenCode's `ses_*` too, through `validSessionIdFor`); a layout leaf holds UUIDs only.
- `kinds.test.ts` and `web/src/__tests__/settings.test.ts` say what else a new kind is missing.

### Finding the session without touching the agent

The session is found from the agent's own process and files, never by writing hooks into the agents' configurations (`backend/machine/agents`, a driver per format). Sources are tried from the most certain:

- Exact signals of the agent's own process are used without a word: the session on the command line, Claude Code's record of its pid, and the session files the process (or a descendant) holds open, read from `/proc` on Linux and libproc on macOS. Codex run in the terminal holds its thread's writer lock from the thread's start, before any rollout exists, and Antigravity's CLI a presence lock for the conversation it shows; without such a lock the heuristics below apply.
- Confident heuristics are used and shown as correctable: the only root session of the directory made since the process started, when no other terminal runs the same agent there (`start`), and of several sessions one process holds open, the one written last (`recent`).
- Otherwise the terminal is `ambiguous` and the user chooses. Never a guess for the preview: a heuristic that could name another terminal's session makes the terminal ambiguous rather than wrong.

Codex in daemon mode (the TUI a client of a `codex app-server` daemon, which holds every thread's lock and rollout) gives no exact signal, so a lone new thread is `start` and anything more is ambiguous. The accepted failure: when another program (an IDE extension, another daemon client) makes the only new session of the directory before the terminal's agent wrote any, `start` names that session, which the curtain says was matched by time and offers to change.

### Choosing a session

When the machine cannot tell, the user chooses inside the preview curtain, never in a dialog over the terminal, so typing in the terminal goes on. Its rows are buttons out of the Tab order, as the curtain's other controls, so the terminal keeps the keyboard; the kit's `List` was rejected there, being a Tab stop with selection keys where a choice is one press ([52](52-ui-components.md#lists-dropdowns-and-fields)). The machine offers the directory's root sessions and those the process holds open, ranked by why. The choice is kept in the node's memory for the agent's process and overrides the heuristics until the process ends or changes, the agent's own process names a session, or a root session of the directory appears that the choice had not seen (a `/new`): the question is asked again only then.

### Transcripts parsed on the machine

Every format is parsed on the machine into bounded ACP-shaped events, the input treated as hostile (oversized lines skipped, text and tool output cut); image bytes are never forwarded, only a placeholder. OpenCode's and Antigravity's databases are read only in a read-only SQLite worker that never blocks the node and opens no file beside them, as AI usage reads them ([29](29-ai-usage.md#other-programs-databases)). Claude Code writes its queue of messages typed while it works into its transcript, so the preview shows that queue read-only (the program owns it); Codex and Antigravity keep theirs in memory, so it cannot be shown.

### A curtain over the terminal

- The preview is a shared cross-client overlay (`web/src/terminalPreview`, mounted inside the desktop terminal's host via the `agents` plugin's `terminalOverlays` contribution slot): it never changes the terminal's size, so the program never redraws for it, and `split` keeps the keyboard in the terminal. Its form is kept in the browser's storage only, never in the synced layout.
- The terminal's host is a stacking context of its own (`isolation: isolate` in `styles/workspace.css`), since a pane is not one: otherwise the curtain's z-index would be the page's and draw it over the app's overlays and other panes' menus.
- The curtain is marked `data-term-overlay`, so the terminal's pane leaves it the wheel, presses and context menu, and a press starts no terminal selection.
- What the curtain asks of its client is one injected object (`setTerminalPreviewHost` in `host.ts`), so its modules import no client's store and the Mobile PWA reuses them with its own records, routes and forms.
- When the agent waits for an answer (`blocked`), the curtain folds to show the terminal.

### Sending to the terminal

The Send to Terminal bar is the chat composer's field, not a chat: a message goes to the terminal at once whatever the agent does, never queued, steered or sent again, and the agent takes it as it takes typed input. It sends a bracketed paste, waits, and sends Enter separately, checking before each that the terminal is live, writable, attached, not `blocked` and that the screen does not end in a selection list or dialog (`sendToTerminal.ts`, `screenMenu.ts`): there the text would be lost and Enter would pick the selected option (Codex's question near a rate limit switched the model so). A refusal keeps the draft and says why.

### Input history only in memory

The bar and the chat composer share an input history; what the page sent is held only in the page's memory, never in the browser's storage, since prompts may hold what the user keeps off the disk, and the agents and the chat host already keep the conversation's own prompts (`conversation/inputHistory.ts`).

### Switching between the terminal and a chat

Switching a CLI session to a chat first makes the agent exit by its own `/exit`, and imports the session only once the machine reports the agent gone, so two processes never write one session. Enter is sent apart from the command, since in the same write or close behind it is a new line to these programs (Codex's paste-burst detection, Claude Code's pasted chunk), not a submit; nothing is typed into a selection list or dialog, or once the terminal's foreground is no longer the agent (`web/src/plugins/agents/switchToChat.ts`).

### Switch Agent Preview Layout's key

Cmd+Shift+V by default only in the desktop app on macOS, VS Code's key for a preview: Cmd keys never reach a terminal's program. Windows and Linux have no default, since Ctrl+Shift+V is their terminals' paste, nor do browsers, which keep it.

### Non-goals

Writing hooks into agents' configurations, streaming image bytes into the preview, and syncing the curtain's layout across machines.

## Invariants

- No preview is shown for a session that is only guessed; an ambiguous terminal reads no transcript until one is chosen.
- A session id reaches a path or a command only after validation for its kind, and a transcript is opened only as a regular file of the user's own inside the kind's session root.
- Nothing is typed into a terminal whose screen ends in a selection list or dialog.
