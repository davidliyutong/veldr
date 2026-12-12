# 43 · AI Assistant

An optional plugin, off by default, for bounded help from models: commit messages from staged changes, explanations of a diff's hunks, explaining and translating selected text, inline code completion, and dictation with an optional polish. Which provider and model each task uses is one of its purposes in the AI provider registry ([44](44-ai-providers.md)), shared with chats, and so is the backup model a task may name.

## Context

The hub reaches remote machines over ssh, and its users work in the desktop app and the Mobile PWA. Machines must not receive API keys or model weights, and no client should carry the logic of its own. What a task sends is the user's code, diffs and words, so where it goes is the user's choice, task by task.

## Decisions

### Everything runs on the hub's host

- **Credentials, provider calls, the local engine's workers and models, the review cache and the statistics stay on the hub's host**; machines supply only Git and file data through their existing protocols. Commit messages are built from the existing `status`, `diffStat` and `blob` reads of HEAD and the index, the diff assembled on the hub. Rejected: a new git operation on machines, which existing machine builds would lack.
- **A commit message describes the staged changes only**, never unstaged edits of the working tree (`tasks/commit.ts`).
- **The local engine is hub-only**: llama.cpp and sherpa-onnx workers are stdio child processes of the hub, pinned by SHA-256 per platform (`backend/shared/ai-runtime/manifest.ts`), installed by the hub on demand or carried by the desktop app; machine archives and `scripts/install.sh` never carry them. musl hosts have no runtime.
- **Coding agents serve text tasks from the hub's host** (macOS and Linux; the Windows hub has none), run once per task rather than through a machine's chat host, with the isolation below.

### Off by default, and what leaves the hub

- **The plugin is off by default** (`plugins.ai.enabled`); while it is off, or a task runs on the local engine, nothing of it leaves the hub's host.
- **A task's input goes only to the entry its purpose names, or to the backup the user named for it**: an API entry or an agent's subscription carries the code, diff or text (for polish also the user's dictation habits) off the hub's host; Settings › AI Providers says so when one is added, and the backup's row says that what the task sends then goes to the backup's provider.
- **Speech is transcribed only by the local engine** (only local models have the `speech` capability), so audio never leaves the hub's host, and it is held in memory only.
- **A backup only where the user chose one.** Each task that more than one model can serve (all but dictation, whose one model is the local engine's) may name a backup (`purpose.ai.<task>.fallback`). When the task's own choice cannot be used now (its entry off or gone, its key missing, its agent unverified, its local model not installed) or its model's call fails, the task runs once more on the backup; without one, or when the backup cannot be used either, it fails naming its own entry and model with what the provider said, and once the backup runs, the backup's failure is the task's. The answer, `GET /status`, the audit record and the usage name the backup and what it stood in for, and the UI marks its answers, so an answer is never silently another model's. Rejected: falling back to any entry that can serve the task, which would send the user's code where they did not choose; an ordered list of backups, more to set up and to read for what one second choice already covers.
- **Only the model's failures move a task to its backup** (`modelCall` and `canFallBack` in `resolver.ts`): the hub's own refusals (too many requests at once, a local model still loading, which answers at once rather than waits), a cancelled or timed-out task, and what fails before the model is asked (a machine offline, a commit's staged diff that cannot be read) stay what they are, since the backup would not change them. A prompt is built once and given to the backup as it is.
- **A backup that is the task's own choice again, or a task that is off, has none**: off stays off, and the same model would fail the same way.
- **The own attempt counts as a failed request** in the usage, and a backup's explanations are cached under the backup's key; a `cacheOnly` lookup shows them, naming the backup, for hunks the own choice has not explained.
- **Audit records and logs carry metadata only** (task, provider, model, duration, outcome), never prompts, code, responses, audio or keys; the client's statistics events carry counts only.

### Prompts treat input as data

- **Every input is fenced** in tags named by a per-request random nonce, which the input cannot predict or close, and the system prompt says that what is inside is data (`prompts.ts`).
- **The user's commit instructions shape only the message**: they sit in a block of their own between the hub's rules. Rejected: a template that replaces the whole prompt, which could drop the rule that the diff is data.
- **A repository's conventions come from the subjects of its recent commits** (one `log`). Rejected: whole messages, one `show` per commit, for little more than the subjects carry.

### Reviews and their cache

- **The unit is the hunk, computed one way** for the open diff and for a batch (Myers matching ignoring leading and trailing white space, as Monaco's diff editor shows by default), so a batch's results land on the open diff's hunks; Monaco's own line changes are not used (`web/src/plugins/ai/hunks.ts`).
- **A hunk's identity is its path and its normalized changed lines**, not line numbers: staging it or moving it keeps its cached explanation, and the same change in another file gets its own.
- **Explanations are the only AI content kept**, never source code; the cache key holds the provider, model, language and prompt version, failures are never cached, and clearing fences off answers still in flight (`tasks/review.ts`, `store.ts`).
- **Reviews run outside the pane**, keyed by the diff (`diffReviews.ts`): a pane's component unmounts whenever another tab shows, which would abort its review.

### Agents run once

- **Only agents whose isolation is verified serve tasks.** Each kind declares a tier and a minimum version (`oneShot` of its chat spec in `backend/shared/agents/kinds.ts`): `strict` agents (Claude Code, Codex) disable tools, MCP, hooks and persistence through their own flags; `ephemeral_home` agents (Kimi Code, Grok) run in a fresh 0700 home holding only a verified copy of their credentials; `opt_in` agents (Antigravity, whose sign-in is the user's own: the home and the macOS keychain) stay off until the user turns on `ai.allowOptInSubscriptions`. A kind no gate verifies, or an older CLI, is refused.
- **A run never touches the user's agent state**: no chat journal, session, project directory or vault variables, a fresh scratch directory each time; when Codex's isolated home cannot be made it is refused rather than run on the real one.
- **The failure's code is read only from the agent's structured data**, never by matching its text; its own words (a usage limit and its reset time) are the failure's detail (`oneshotfail.ts`).
- **One warm ACP process per kind**, ended after a minute idle and its credentials verified again before each reuse, so consecutive tasks skip the agent's start without keeping processes for long.

### Inline completion

- **The context is a size in tokens, filled with whole lines on both sides of the cursor**, about 1k tokens by default, because the local worker evaluates the whole prompt on every request (no KV cache reuse) and latency follows the context. Rejected: a larger default (every keystroke pays it); line counts before and after the cursor (a different size for every file, and long lines cut mid-token).
- **A newer request supersedes only its own editor's**, keyed by the authenticated user and the editor's session, never another user's or editor's.
- **A request that finds the model not loaded starts loading it and answers `503 warming` at once**, so the time limit covers generation only.

### The translation's language in the status bar

The status bar shows the language translations go to while translation has a model, and chooses another from a dropdown, the same searchable list as Settings: languages keep being added, so a segmented choice was rejected ([52](52-ui-components.md#choosing-a-control)). A language tag typed that no row lists is offered as a row of its own, so any language can be chosen without a "Custom…" step.

### The result of Explain and Translate

- **A card beside the selection** (below it, above when there is no room below), a float of the overlay stack that a press elsewhere leaves open, since the work it is about goes on beside it; Escape closes it from anywhere, and closed with the keyboard in it, it gives the keyboard back to the selection's place. Rejected: the kit's `Popover`, which closes on a press outside and when what its anchor is in scrolls, and anchors to an element or a fixed point, while the card follows a selection through an editor's own scrolling.
- **Regenerate asks the same request again**, and **Pin as Pane** moves the result into a pane beside the focused one, where it stays. The pane's leaf names only the task and the language; the result is kept by this browser, by machine and pane, as a scratchpad's text, and goes with its pane, at most 20 kept (`web/src/plugins/ai/pinned.ts`). Rejected: the result in the leaf, since a layout goes to every client on each change and a result may be tens of kilobytes; another browser shows the pane and says where its result is kept. **Hand to Agent** puts the result in a chat's or a terminal agent's composer as selected text would go ([07](07-agent-native-workflow.md#handing-work-to-agents)): an explanation is often the start of the next task.

### Dictation

- **The HUD says where the text goes**, and closed with the keyboard in it gives the keyboard to that pane. Escape discards what was not inserted yet, and the toast that says so offers it back; the × at the end of its head does what Escape does, so a pointer has the same way out.
- **A terminal never gets a dictated newline as Enter**: without bracketed paste, line breaks become spaces, so dictation cannot run a command (`normalizeTerminalDictationText`).
- **Switching the target pauses without inserting** into the old one; the user decides where the pending text goes.
- **Push-to-talk is a command with keybindings**, which may also be modifier gestures (Option held, tapped twice). Rejected: a setting of fixed choices, beside the one place where keys are recorded, shown and checked for conflicts.
- **Habits teach polish**: while polishing is set up, what the user kept of a dictation is stored on the hub with what was heard, per user and bounded, and sent with polish prompts as fenced data. One is forgotten alone at once, and Undo keeps it again as just kept: its age is not worth an endpoint that takes a time from the page. Settings lists them in the kit's `List`, a row each (what was kept, what was heard under it), so the keyboard reaches them and Delete forgets one as its button does; a long dictation is cut to the row with its whole text in the hint, rather than wrapping a page of them.
- **The desktop app grants the microphone only for audio, only to its own top-level frame** (`desktop/src/policy.ts`): never video, subframes, VS Code or program window views, or browser pages.

## Invariants

- Hub start, status and probes never start Antigravity or read the macOS keychain; it runs only for a task or a model-list refresh the user asked for (`backend/features/ai/providers/subscription-runner.ts`, `backend/features/deps/hub.ts`).
- A task runs on the entry and model its purpose names, or on the backup the user named for it, or fails; nothing else chooses another.
- A viewer (below `operate`) reaches no AI Assistant route or task; every read, task, dictation, install and cache clear is refused (`routes.ts`'s header, `VIEW_OPERATIONS` in `backend/kernel/access/types.ts`). Machine-scoped `commit`/`review` tasks (live and `cacheOnly`) and review-cache reads or clears also require per-machine `git` authorization (hub-wide `git` access for `scope=all` clears), and `GET /api/p/ai/cache` lists only scopes on machines the caller may access via `git`.

## Security

The data that leaves the hub, the agents' isolation and the viewers' limits are in [SECURITY.md](../../SECURITY.md) ("AI Assistant"); keys and endpoints are the registry's ([44](44-ai-providers.md#security)).
