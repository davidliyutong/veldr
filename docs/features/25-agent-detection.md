# 25 · Agent detection in terminals

## Context

The user's attention goes to the coding agents in terminals that wait for an answer or are done with a turn ([07](07-agent-native-workflow.md)), but the terminal core ([21](21-terminal-core.md)) knows only what a program reports through OSC 7501, and most agents report nothing. The terminal multiplexer herdr (Apache-2.0) detects agents in its panes; this feature applies its method to the terminal core's terminals. The agent is named by the foreground process (a shell or runtime running a script counts as the script's agent). Its state (`working`, `blocked`, `idle`, `unknown`) is read from the screen by a manifest per agent of prioritized rules over regions of the screen, after output, rate-limited, with working→idle confirmed by repeated reads since a spinner between frames reads idle. A turn that ended is `done` until the user looks at the terminal.

## Goals / non-goals

Goals: herdr's identification, rules, timing and done, so its maintained rules carry over unchanged; a program's own OSC 7501 status first; results in the terminal records and the `/ws` agent message; nothing running for terminals nobody follows, the phones' notifications and home list included among who follows ([53](53-mobile-pwa.md)); an end of the detection that clients do not take for agents gone.

Non-goals: herdr's hooks and plugin integrations; manifests from the network or local overrides; Windows processes; interpreting output beyond the state.

## Design

**The rules** (`backend/features/agents/machine/detect`): herdr's manifests (`manifests/*.toml`), unchanged and embedded ([licenses/herdr-detect](../../licenses/herdr-detect/README.md)), and this project's amendments (`amendments/*.toml`, the same format), whose rules are added after those of herdr's manifest of the same id for screens herdr's rules do not know, so that a newer herdr's files replace its own as they are; all parsed strictly within herdr's limits, their expressions run as RE2 (re2js, linear time) with Rust-only spellings rewritten; what they parse to is held to `testdata/manifests.json` ([AGENTS.md](../../AGENTS.md), gotchas). `identify.ts` names the agent of a process; `tracker.ts` is one agent's state machine, in which the program's own report applies at once (`error` reads as blocked) and suspends screen reads.

**In the agent** (op `detect`, `backend/features/agents/machine/detector.ts`), open while some client follows the machine, or the hub follows it itself for the devices that need its agents (a device with an open hublink session, a phone with lock-screen notifications on, [22](22-terminal-protocol.md#design)): the agent attaches to an agent terminal as an observer whose output only schedules a `terminal.read`, and sends the hub one line per change, `{terminal, agent, status}`. Hidden terminals are skipped; a chat's agents report through the chat host ([37](37-agent-chats.md)). While the agents plugin is on, each line also carries the agent's session and how it was found (`session_source`: from the agent's own process `argv`, `pid`, `fd`, `hook`; by a confident heuristic `start`, `recent`; chosen by the user `user`), or why there is none (`session_status`: `ambiguous`, `declined`) ([35](35-agent-native-view.md)). The agent's process is read on Linux from `/proc` and on macOS through sysctl and libproc, so Codex's and Antigravity's own locks name their sessions on both. The detect streams of a node share the users' choices of sessions with the agents feature's actions (`machine/choices.ts`): which agent and process each terminal runs, for the candidates the page offers, and the session chosen, which the detector takes over its heuristics until the process ends, its own process names a session or a new session of its directory starts.

**In the hub** (`backend/features/terminals/agents.ts`): agents go into the terminal records as `agent` and `agent_status`, and to `/ws` clients as `agent {m, data, sound}` ([07](07-agent-native-workflow.md)). With them goes `agent_status_ms`, when the hub saw the agent's status begin (ms, the hub's clock; `null` in an event of no agent): the machine's lines carry no time, and a node knows no more than the hub, whose detection of a terminal runs only while the stream is open. A change of the session alone, or a client seeing an ended turn (`done` becoming `idle`), keeps it; an agent found again after the machines' sessions were switched keeps the time of the status the clients were told of; any other new detection (the hub started, an agent or status the clients were not told of) counts from when it saw the status. A client's focus on the terminal marks `done` seen (`idle`). A program that reports its own `done` (Codex) keeps reporting it until its next turn, so the hub labels a terminal `seen` with the record's turn number, and a new detection after a restart does not take that turn for news.

**When the detection ends** (its stream or the connection lost, the machines' sessions switched, the hub no longer following the machine) nobody is told anything: what the hub knows of each agent stands in the records, unconfirmed, and the next detection settles it. The same agent with the status the clients were told of is no news and keeps its time, also its ended turn reported the other way (`done` for one seen, `idle` for one not seen: the hub cannot tell a turn that ended while it did not observe from the one it told of); an agent whose screen the new detection has not read yet (`unknown`) settles nothing until its status comes; another status or agent is news as ever. An agent it does not report within 10 s of opening, or one the hub cannot observe for a minute while it goes on trying (the machine offline, its core stopped), is gone: only then are the clients told, the `/ws` agent message carrying `agent_left: true` with its null `agent`. A null without it comes from a hub of an earlier release, which cleared the agents also when it only stopped observing ([53](53-mobile-pwa.md#sync)).

## Alternatives considered

| Option | Why not |
| --- | --- |
| Detection in the hub | Every screen read would cross ssh; next to the terminal core only state changes travel. |
| Rules of our own, or herdr's converted | herdr's rules follow each agent's releases; the same files carry over without conversion. |
| Detection in each client | Every client reads every screen, and `done` would differ between them. |
| Marking done seen on attach | Clients attach to every shown pane, including unwatched tabs; focus is what herdr uses. |

## Failure modes

- **An agent's interface changes** → its rules stop matching until herdr's manifests follow.
- **A question herdr's rules do not know** → the terminal reads idle; an amendment reports it: Codex's question near a rate limit whether to switch to a smaller model ("Approaching rate limits", "Keep current model" on the last lines, as codex-cli 0.172.0 shows it; `amendments/codex.toml`) is `blocked`, so the terminal preview folds and sends nothing into it ([35](35-agent-native-view.md)). A list the user opened (`/model`) stays idle.
- **Unknown agent or launcher** → no agent; OSC 7501 still shows. **No manifest** → named, status `unknown`.
- **Detect stream ends** → the hub keeps the machine's agents as they were and reopens it with backoff (at once after a switch of the sessions); those its next detection does not report are gone; the users' choices stay in the node's memory for the processes they were made for.
- **Nothing follows the machine** (no client, no device that needs its agents) → no detection; the agents known stand for the next one, which tells only what changed meanwhile.
- **Codex in daemon mode** (its TUI a client of an app-server daemon outside the terminal) → the agent and its status are read from the screen as ever; its session only by time or the user's choice ([35](35-agent-native-view.md)).
- **Observer cannot attach** → the screen is read on every poll.

## Security

The agent reads the user's own terminals' screens, as the user, and sends only an agent name and a state word to the hub, plus the session's id and source word (or a status word) while the agents plugin is on; no screen text or path leaves the machine through this path. See [SECURITY.md](../../SECURITY.md).

## Testing

- `backend/features/agents/machine/detect/detect.test.ts` (manifests and amendments, the screens of `testdata/`, the tracker), `backend/features/agents/machine/detector.test.ts` (with the users' choices: `choices`) and `machine.test.ts` (the op on a fake clock and terminal core).
- `backend/features/terminals/terminals.test.ts` (`agents`, `the hub observes a machine`), `sessions.test.ts`: records, `/ws`, seen turns, since when an agent has its status, detected again after its detection ended (the same is no news, `unknown` settles nothing, not reported within the grace or unobservable for long is gone with `agent_left`), the switch of the sessions telling `/ws` nothing again.
- A fake `claude` in a real herdr-core: `make it` (`backend/features/terminals/integration.test.ts`, also in a terminal no client follows, observed for a phone; `backend/features/agents/integration.test.ts`), `e2e/tests/attention.spec.ts`, and in the node's own core for a phone that never followed the machine, `e2e/cloud-mobile.test.ts`.
