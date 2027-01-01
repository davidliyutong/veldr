# 25 · Agent detection in terminals

The node names the coding agent running in each terminal and reads its state (`working`, `blocked`, `idle`, `unknown`, and `done` for a turn that ended until the user looks), so the user's attention goes to the agents that wait for an answer or are done ([07](07-agent-native-workflow.md)).

## Context

The terminal core ([21](21-terminal-core.md)) knows only what a program reports through OSC 7501, and most agents report nothing. The terminal multiplexer herdr (Apache-2.0) detects agents in its panes: the agent is named by the foreground process (a shell or runtime running a script counts as the script's agent), and its state is read from the screen by a manifest per agent of prioritized rules over screen regions. This feature applies herdr's method to the terminal core's terminals. Out of scope: herdr's hooks and plugin integrations, manifests from the network or local overrides, Windows processes, interpreting output beyond the state.

## Decisions

### herdr's rules, unchanged, with amendments beside them

herdr's manifests are embedded exactly as herdr ships them ([licenses/herdr-detect](../../licenses/herdr-detect/README.md)), so a newer herdr's files replace them as they are; rules of our own, or herdr's converted, were rejected because herdr's follow each agent's releases. Screens herdr's rules do not know get amendments in the same format (`plugins/agents/machine/detect/amendments`), whose rules are added after those of herdr's manifest of the same id. herdr's timing carries over too: working→idle is confirmed by repeated reads, since a spinner between two frames reads as idle. The expressions run as RE2 (re2js, linear time), so no rule can stall the node.

### A program's own report first

The terminal and detection streams can arrive in either order. Once the detector identifies the agent, the hub follows the terminal core's ordered OSC 7501 reports for its activity until the program clears its report. A delayed detection can still update the session binding. It cannot roll back activity, since a program may report the start of a long turn only once.

### Detection runs next to the terminal core

The node (op `detect`) attaches to agent terminals as an observer whose output only schedules a screen read, and sends the hub one line per change. Detection in the hub was rejected because every screen read would cross ssh; detection in each client was rejected because every client would read every screen and `done` would differ between them.

### Only while someone follows the machine

Without the Agents service, the terminal hub waits for its registration and makes no detection requests. The detect stream is open only while some client follows the machine, or the hub follows it for devices that need its agents (a device with an open hublink session, a phone with lock-screen notifications on; [22](22-terminal-protocol.md#the-hubs-own-observers)). Nothing runs for machines nobody follows.

### Focus marks a turn seen

A client's focus on the terminal turns `done` into `idle`, as herdr does. Marking it seen on attach was rejected: clients attach to every shown pane, including unwatched tabs. A program that reports its own `done` (Codex) keeps reporting it until its next turn, so the hub labels the terminal with the turn it saw, and a new detection after a restart does not take that turn for news.

### The end of detection is not news

When detection ends, the hub clears the session binding immediately. A new program report still updates activity during the grace period but cannot confirm identity or restore a session. An agent is gone, and clients told so with `agent_left`, only once the next detection does not report it within a short grace, or the hub could not observe the machine for a minute. Observation ends whenever nobody follows the machine, so clients must not take its end for agents gone.

### When a status began is the hub's clock

`agent_status_ms` is when the hub saw the agent's status begin: the node's lines carry no time, and a node knows no more than the hub, whose detection runs only while the stream is open. An agent found again with the status clients were told of keeps its time.

## Invariants

Pi identification alone cannot identify the session. A quiet process can close the file between writes, so preview needs an explicit UUID and a matching transcript header.

- What herdr's manifests and the amendments parse to is pinned by `testdata/manifests.json` of the detector; after a deliberate change, regenerate it as [AGENTS.md](../../AGENTS.md) describes and review the diff.
- Hidden terminals are never read; a chat's agents report through the chat host ([37](37-agent-chats.md)).
- The detector never calls `terminal.read` with history lines.
- An agent message with a null agent and no `agent_left` comes from a hub of an earlier release, which cleared agents also when it only stopped observing; clients keep the agent then ([53](53-mobile-pwa.md)).

## Security

The node reads the user's own terminals' screens, as the user, and sends the hub only an agent name and a state word, plus the session's id and how it was found while the agents plugin is on ([35](35-agent-native-view.md)); no screen text or path leaves the machine through this path. See [SECURITY.md](../../SECURITY.md).
