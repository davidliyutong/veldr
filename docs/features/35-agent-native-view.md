# 35 · Coding agents' sessions, transcripts and Terminal Advanced Preview

## Context

Agent detection ([25](25-agent-detection.md)) tells which agent runs in a terminal, not which conversation; without that a restore can only continue the directory's latest one ([33](33-workspace-restore.md)) and users reading long structured responses must read raw ANSI terminal output. Six coding agents persist their sessions locally on disk:

- **Claude Code (`claude`)**: `<config dir>/sessions/<pid>.json` + `<config dir>/projects/<escaped>/<uuid>.jsonl`.
- **Codex (`codex`)**: `<codex home>/sessions/YYYY/MM/DD/rollout-<time>-<uuid>.jsonl` (and `archived_sessions`).
- **Antigravity (`agy`)**: `<agy dir>/conversation_summaries.db`, `conversations/<uuid>.db`, and main session transcript `<agy dir>/brain/<uuid>/.system_generated/logs/transcript.jsonl`.
- **Kimi Code (`kimi`)**: `<kimi home>/sessions/<workspace>/session_<uuid>/[agents/main/]wire.jsonl` + `state.json`.
- **Grok (`grok`)**: `<grok home>/sessions/<encodeURIComponent(cwd)>/<uuid>/updates.jsonl`.
- **OpenCode (`opencode`)**: `$OPENCODE_DB` / `$XDG_DATA_HOME/opencode/opencode.db` (`~/.local/share/opencode/opencode.db`) with `ses_*` or UUID session IDs, read strictly through an off-main-thread read-only SQLite worker (`ReadOnlySQLiteWorker`).

## Goals / non-goals

Goals:

- Find the session each agent terminal runs without modifying agent configuration.
- Enforce a **strict ambiguity rule**: only attach a transcript preview when the terminal's session is unambiguously identified (`argv`, `pid`, `fd`, `start`, `hook`). When competing sessions or peer terminals exist in the same working directory without disambiguation, report `session_status: 'ambiguous'` (`agent_session_status: 'ambiguous'`) and display a clear hint instead of guessing.
- Provide a read-only paged transcript endpoint (`GET /api/m/{id}/p/agents/tail`) for all 6 agents, parsed on the machine into bounded ACP-shaped events with no image base64 bytes forwarded.
- Provide a **Roll-Down Curtain** rich preview overlay inside terminal panes (`cli` / `split` / `fullscreen`) that never resizes the underlying PTY, preserves terminal keyboard focus in `split`, offers a guarded "Send to terminal" bar in `fullscreen` (bracketed paste + 250ms delayed Enter + terminal state rechecks, nothing into a selection list or dialog, input history on ArrowUp), and auto-slides up whenever the agent enters `blocked`.
- Display crisp colored vector SVG icons per agent kind in Chat panels, terminal tabs, and pane headers, and support bidirectional **Chat <-> Local CLI** switching.

Non-goals: writing hooks into agent configs; streaming raw image bytes in terminal preview; syncing curtain layout across machines.

## Design

### Agent kinds (`backend/shared/agents/kinds.ts`)

The registry defines all coding agent kinds (`start`, `newSession`, `continueLatest`, `resumeById`, `transcript`, `usageProvider`, `chat`). All 6 preview-capable agents (`claude`, `codex`, `agy`, `kimi`, `grok`, `opencode`) declare `transcript`, `continueLatest`, and `resumeById`. `validSessionIdFor(kind, id)` accepts lower-case UUIDs for all kinds and `ses_[A-Za-z0-9_-]{4,128}` for `opencode` (layout leaves in `web/src/term/layout.ts` remain UUID-only). `make tokens` writes the kinds into `spec/generated/registry.json`.

### Finding a session (`backend/machine/agents`)

`Resolver` (`sessions.ts`) dispatches to 6 `SessionDriver` implementations in `driver.ts` (`claude.ts`, `codex.ts`, `agy.ts`, `kimi.ts`, `grok.ts`, `opencode.ts`):

- `argv`: explicit session ID on the command line.
- `pid` (Claude Code): `<claude dir>/sessions/<pid>.json` owned by the user in a non-world-writable directory matching pid & process start time.
- `fd` (Linux): open transcript / conversation DB file descriptor in `/proc/<pid>/fd`.
- `start`: single unambiguous session created/active in `p.cwd` since process start when no peer terminals (`peers === 0`) run the same agent there.
- `ambiguous`: reported by `resolveStatus()` whenever `peers > 0` or multiple active sessions compete in `p.cwd` without `argv`/`pid`/`fd` disambiguation (never guessed for preview).

OpenCode and Antigravity SQLite reads execute exclusively inside `ReadOnlySQLiteWorker` (`sqlworker.ts`), opening databases read-only (`immutable=1` when no `-wal` side file exists), rejecting symlinks/FIFOs/foreign owners on `.db` and `-wal`/`-shm`/`-journal`, and never blocking the node event loop.

### Sessions in records, leaves and tail API

With `plugins.agents.enabled` on, `Detector` (`backend/features/agents/machine/detector.ts`) calls `resolveStatus()` and emits either `{ session, session_source }` (unambiguous) or `{ session_status: 'ambiguous' }`. The hub (`backend/features/terminals/agents.ts`) propagates `agent_session`, `agent_session_source`, and `agent_session_status` on terminal records and `agent` events.

Two read-only hub routes serve the UI (viewer level, `Cache-Control: no-store`, error codes only):

- `GET /api/m/{id}/p/agents/resolve?kind=&session=&cwd=`: confirms transcript existence and matching directory (bounded to 8 concurrent resolves per machine).
- `GET /api/m/{id}/p/agents/tail?s=<kind>~<session>~<from>[~b]&wait=<ms>`: returns bounded forward/backward pages of up to 8 transcripts (at most 512 KiB per page, 15s max long-poll, 16 concurrent calls / 6 waiting per machine, 2 concurrent reads on the machine).

### Transcript parsers (`backend/shared/agents/transcript`)

All 6 formats map into bounded ACP v1 `TranscriptEvent`s (`claude.ts`, `codex.ts`, `agy.ts`, `kimi.ts`, `grok.ts`, `opencode.ts`) with a unified forward/backward JSONL reader (`tailJsonlTranscript`) and OpenCode message-index pager (`parseOpenCodeSession`). Codex supports both modern `item_completed` and legacy `response_item` + `apply_patch` v2 diffs with bounded backward form/model lookback. All parsers treat input as hostile: lines > 8 MiB are skipped with a notice, text/tool output is truncated, and images emit only `{ type: 'text', text: '', _meta: { <slug>: { image: true } } }` placeholders (zero base64 forwarded).

### Roll-Down Curtain UI, Icons, and Bidirectional Switching (`web/src/components/terminalPreview`, `web/src/components/AgentIcon.tsx`, `web/src/plugins/agents`)

- **Roll-Down Curtain (`TerminalPreviewCurtain.tsx`)**: mounted as an absolute overlay inside `.term-host` (underlying terminal width/height and PTY dimensions never change). Supports 3 modes (`cli`, `split`, `fullscreen`) persisted locally in `localStorage` under `storage.get('terminalPreview')` (UI-side only, never written to synced layout documents). The curtain is marked `data-term-overlay`: the terminal's pane (`vt/pane.ts`) leaves its wheel, presses, context menu and pointer moves to it, so the wheel scrolls the transcript and a press starts no terminal selection.
- **Drag & spring physics (`spring.ts`)**: pointer drag on the pull pill or bottom handle tracks smoothly, snaps magnetically at edges (`<= 0.14` -> `cli`, `>= 0.84` -> `fullscreen`) and on flick gestures, and settles via `requestAnimationFrame` spring physics — snapping instantaneously when `prefers-reduced-motion: reduce` is enabled. A press on the pill without a drag opens `split`. A drag follows the pointer on the window (its move, release and cancel), not on the element pressed, with the row-resize cursor wherever the pointer goes.
- **Handle and motion**: the curtain's height is a CSS variable of its layer (`--tp-f`, the fraction of the pane it covers) that each drag move and spring frame writes without drawing the component again; React draws again only when the curtain starts or stops being drawn. The pill hangs below the curtain's edge and rides it, so it stays under the pointer that drags it; the handle is pinned to the curtain's bottom 12 px at any height. One of them is always there: the pill while the curtain is folded or a release would fold it (dragged within the top 14 %), the handle while it is open; the pill slips up under the edge into the handle as the curtain opens (0.2 s, the app's ease-out) and comes back out as it folds. The spring is critically damped (stiffness 400, damping 40: no bounce, about 0.3 s), moves from its first frame, steps a late frame in sub-steps, and a spring interrupted by another (a click on another form, the header's toggle) hands its speed on, so the motion bends instead of stopping; a drag catches it where it is. A release takes the pointer's speed only as it fades over the 80 ms after its last move, so a pointer held still before its release flicks nothing.
- **Switch Agent Preview Layout (`cycle.ts`, `agents.preview.cycle`)**: steps the focused terminal's curtain through `cli`, `split` and `fullscreen` and back, enabled only on a terminal with a curtain (the agents plugin on, a live terminal whose agent's transcript the preview reads). The keyboard goes with it: to the terminal in `cli` and `split`, to the Send to Terminal bar in `fullscreen`, whose field takes the command's key too. Its default is Cmd+Shift+V in the desktop app on macOS, VS Code's key for a preview: Cmd keys never reach a terminal's program (`vt/input.ts`) and no menu item holds it there. Windows and Linux have no default, since Ctrl+Shift+V is their terminals' paste, nor do browsers, which keep it (Firefox's plain-text paste); any key can be bound on the Keyboard Shortcuts page. A browser pane never forwards its key to the app (`BrowserLayer.tsx`), so web apps keep their paste without formatting.
- **Focus, input & blocked auto-fold (`sendToTerminal.ts`)**: `split` keeps keyboard focus in the underlying terminal; `fullscreen` shows a bottom "Send to terminal" bar, the chat's composer ([37](37-agent-chats.md)) with a source of the terminal (`terminalComposer.ts`), which strips embedded `\x1b[200~`/`\x1b[201~`, rechecks terminal state (live, not view-only, not `blocked`, and the screen as the page draws it not ending in a selection list or dialog: `screenMenu.ts` reads the last 4 non-empty rows for a footer that names Enter as confirming or selecting, such as Codex's "Press enter to confirm or esc to go back"), sends bracketed paste, waits 250ms, rechecks terminal state again, and sends `\r`. Into such a list the text would be lost and Enter would pick the selected option (Codex's question near a rate limit switched the model so); a refusal says why in the composer's banner and offers **Show Terminal**, which folds the curtain. When the agent enters `blocked`, the curtain automatically folds to `cli` and focuses the terminal.
- **The bar is the chat's composer**: the same field, growing with its text, its Enter sending, Shift+Enter a new line, an IME composition's Enter (`isComposing`, key code 229) sending nothing, and read-only, keeping the keyboard, while a message goes. Without a chat's capabilities and with `textOnly` it offers text only: no images, files, `@` mentions, `/` commands, queue, steering or stop, no `+` menu or Markdown preview; its field, dictation and Send share one row instead of a toolbar below the field. Its draft is kept by the terminal (`terminal:<machine>\n<terminal>`), across the curtain's folding and other windows; it is a target of dictation as a chat's composer is ([43](43-ai-assistant.md)). Sending takes the transcript to its end, where it follows the prompt as the transcript has it (`ConversationHandle.scrollToEnd`). Switch Agent Preview Layout's key is taken in the bar before the composer's.
- **Input history (`conversation/inputHistory.ts`)**: the bar and the chat composer ([37](37-agent-chats.md)) share one (the bar's held by its terminal, `historyKey`): ArrowUp recalls the user's earlier prompts, ArrowDown goes forward and back to the draft as it was. A key is the history's only where it would not move the caret: no modifier, no selection, no IME composition, no open `/` or `@` list; ArrowUp from an empty field, the caret at the text's start or, while recalling, its first line; ArrowDown while recalling from the last line. The entries are the conversation's own prompts as loaded (the transcript's here, the chat's log in a chat), then what the page sent through the field that they lack yet, each once, at most 100. Only the latter is held, in the page's memory per terminal or chat (at most 200 fields, 1 M characters, entries up to 16 K characters), never in the browser's storage: prompts may hold what the user keeps off the disk, and the agents and the chat host already keep them, within their own bounds, which brings them back after a reload.
- **Rich rendering & placeholders**: reuses `Conversation` (`hideComposer`, `imagePlaceholderOnly`) so Markdown, tool diffs, thoughts, plans, notices and the minimap (`chat.minimap`) render identically to Chat panes, with images rendered as clean placeholder blocks.
- **Colored vector icons & bidirectional switching**: `AgentIcon.tsx` provides eager colored vector SVGs across Chat panels, terminal tabs (`TerminalTabAgentIcon.tsx`), pane headers, and the preview curtain. Users can switch from an active CLI session to Chat (`switchActiveCliToChat`: confirms if working/blocked, makes the CLI exit, waits until the machine reports it gone, then imports) and from Chat back to a local CLI terminal via the direct header button (`ChatHeader.tsx`). The CLI exits by its own command (`exitAgent`): a running turn or a question is interrupted with Ctrl+C first, and the switch goes on once the agent is no longer `working` or `blocked` (else `still_working`, after 4 s); then Ctrl+C clears its prompt, `/exit` is typed (every kind with a chat takes it) and its Enter is sent apart 300 ms later, since an Enter in the same write as the text, or close behind it, is a new line to these programs (Codex's paste-burst detection, Claude Code's pasted chunk), not a submit. Nothing is typed into a screen ending in a selection list or dialog (`menu`), nor once the terminal's foreground is no longer the agent's program (the keys would reach the shell). The agent has 12 s to exit (`timeout`); each failure is said with its step and offers **Show Terminal**.

## Failure modes

- **Multiple competing sessions or peers in the same folder** → `agent_session_status: 'ambiguous'`; preview shows an explicit hint and makes zero `/tail` requests.
- **No transcript written yet** → waiting hint; retries as files/DB update.
- **Compressed or hard-linked transcripts** → `compressed` or `not_found` code.
- **Read-only SQLite DB / missing write permissions (OpenCode, Antigravity)** → succeeds cleanly via read-only immutable/query-only worker without creating `-wal`/`-shm` side files.

## Security

See [SECURITY.md](../../SECURITY.md) (coding agents' sessions, transcripts, and terminal preview).

## Testing

- Backend: `backend/shared/agents/kinds.test.ts`, `backend/machine/agents/{sessions,drivers}.test.ts`, `backend/shared/agents/transcript/{transcript,parsers}.test.ts`, `backend/features/agents/{agents,machine,machine/detector}.test.ts`, `backend/features/terminals/sessions.test.ts`.
- Web: `web/src/__tests__/{terminalPreview,agentIconsAndSwitch,chatImport,chatHandoff,chatPane,agents,conversation,conversationView,conversationComposer,inputHistory,theme}.test.ts(x)`.
