# 07 · Agent-native workflow

A view across machines of the coding agents that need the user, in terminals and chats alike, with notifications when one blocks or finishes.

## Context

The user runs several coding agents across machines at once. The scarce resource is attention: knowing which agent waits for a confirmation or has finished, and reaching it quickly. Interpreting agent output, answering approval prompts automatically and scheduling agents are non-goals.

## Decisions

- **States come from the agents, not from guesses.** A terminal's agent state is read from its screen or reported by the program ([25](25-agent-detection.md)), a chat's from its chat host ([37](37-agent-chats.md)); chats count like terminals. An agent the rules cannot classify is `unknown` and never notifies.
- **Only what can be shown counts.** A terminal that is not a pane of its machine's layout (started by another program, or a closed pane's waiting for Undo) is not listed, notified or counted on the badge, since the user could not reach it.
- **Seen means focused.** A finished turn becomes seen when its terminal gets the keyboard in a focused window, which switching to its tab does ([04](04-layout-and-keyboard.md)); no separate acknowledgement.
- **Muting** is a property of a tab or workspace in the layout document, so every client honours it.
- **One blocked announcement.** A blocked agent is announced once until the user looks at it (or a long while passes), so one that keeps failing and retrying does not chime on and on.
- **One page sounds.** The hub marks agent messages for the most recently used page only (`backend/kernel/pages.ts`). Rejected: every open window or device sounding at once.
- **Synthesized chimes** (Web Audio). Rejected: sound files, which need an asset and its license notice.
- **No prompt box for terminal agents.** The terminal is the prompt; a second input would hide the agent's own UI. A chat has a composer because its agent runs headless.
- **No Web Push to the desktop app**, which notifies natively while it runs. Lock-screen notifications are for phones paired through the Cloud, which holds the subscriptions; the hub decides them with the same rules, the layout and muting included ([53](53-mobile-pwa.md#notifications)). A hub without a Cloud has no push service to post to.
