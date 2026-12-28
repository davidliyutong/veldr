# Feature design documents

One document per feature, recording the decisions behind it and their reasons. [architecture.md](../architecture.md) is the map of components and protocols; these documents are the reasoning behind them. Reference material (flags, shortcuts, paths) lives in [reference.md](../reference.md).

The [screenshot gallery](../../README.md#screenshots) shows every user-facing feature and representative results of the underlying ones. [The generator's manifest](../../e2e/screenshots/manifest.ts) maps every feature number here to a reproducible scene.

| # | Feature | Summary |
| --- | --- | --- |
| 02 | [Multi-machine transport](02-multi-machine-transport.md) | One ssh session per machine to its node; the machine build installed and verified. |
| 04 | [Layout and keyboard](04-layout-and-keyboard.md) | Workspaces, tabs and split panes; shortcuts that leave other keys to the terminal. |
| 05 | [VS Code panes](05-vscode-panes.md) | code-server per machine as a pane behind the hub's proxy. |
| 06 | [Quick Look and files](06-quick-look-and-files.md) | Paths in terminals, media preview, uploads and downloads. |
| 07 | [Agent-native workflow](07-agent-native-workflow.md) | The attention list, notifications and sending work to agents. |
| 08 | [Remote access and pairing](08-web-access-and-security.md) | Device trust, revocation and local desktop consent. |
| 09 | [Air-gapped installs](09-air-gapped-installs.md) | Installing without internet access: seeds, mirrors, pinned digests. |
| 10 | [Remote resource lifecycle](10-remote-resource-lifecycle.md) | An owner and an end for everything started on machines. |
| 11 | [Naming and renames](11-naming-and-renames.md) | Product names in one place; a renamed version keeps namespaces of its own. |
| 12 | [Internationalization](12-internationalization.md) | English and Chinese UI; codes, not prose, from the server. |
| 13 | [Settings, keybindings and appearance](13-settings-and-appearance.md) | One settings and keybinding system in the hub, with a generated settings UI. |
| 14 | [GUI windows](14-gui-windows.md) | Windows of programs on Linux machines, each shown in a window of its own. |
| 16 | [Desktop app](16-desktop-packaging.md) | The UI in an Electron shell with a hub of its own. |
| 19 | [Formulas in panes](19-formulas-in-panes.md) | LaTeX under the pointer, typeset in a popover. |
| 21 | [Terminal core](21-terminal-core.md) | The server of a machine's terminals, which outlives the node. |
| 22 | [Terminal protocol for clients](22-terminal-protocol.md) | `/api/v1/term`: terminals and their byte streams for clients that emulate them. |
| 24 | [Design tokens and design language](24-design-tokens.md) | One file of design tokens, generated into CSS and the settings' defaults. |
| 25 | [Agent detection in terminals](25-agent-detection.md) | Which coding agent runs in a terminal, its state and its session. |
| 26 | [Web terminals](26-web-terminals.md) | Ghostty's emulator as WebAssembly, drawn with WebGL2. |
| 27 | [Plugins](27-plugins.md) | Plugin packages, ownership, activation, switches and restart. |
| 28 | [File explorer](28-file-explorer.md) | A tree of a machine's files and an editor that never overwrites a change made there. |
| 29 | [AI usage](29-ai-usage.md) | AI subscriptions' limits and costs, merged per account. |
| 30 | [Variable vault](30-variable-vault.md) | Encrypted environment variables for coding agents and terminals. |
| 31 | [Git](31-git.md) | Source Control and Git Graph without VS Code. |
| 32 | [Browser pane and port forwards](32-browser-and-ports.md) | A machine's `localhost` services in a pane, through a forward on the hub host. |
| 33 | [Workspaces after the terminal core starts again](33-workspace-restore.md) | Tabs and agents' sessions back after the terminal core restarts. |
| 34 | [System monitor and task manager](34-system-monitor.md) | Live resource use per machine and a task manager. |
| 35 | [Coding agents' sessions and transcripts](35-agent-native-view.md) | The agent kinds, their sessions and transcripts, and the conversation view. |
| 36 | [Terminal history](36-terminal-history.md) | Opt-in snapshots of terminal output, shown after the terminal core restarts. |
| 37 | [Agent chats](37-agent-chats.md) | Coding agents run headless on each machine, drawn as conversations. |
| 38 | [State in SQLite](38-sqlite-state.md) | One private SQLite database per owner, its schema versioned per feature. |
| 39 | [Nodes](39-nodes.md) | One stateless program on every machine, shared by several hubs. |
| 40 | [Homes several hosts share](40-shared-homes.md) | Hosts sharing one home keep their runtime files apart. |
| 41 | [Project Search](41-project-search.md) | Text search in a machine's folders. |
| 42 | [Native services and TypeScript hosts](42-typescript-backend.md) | A single executable for each platform, activation and build identity. |
| 43 | [AI Assistant](43-ai-assistant.md) | Default-off AI helpers, each on the model its purpose names. |
| 44 | [AI providers](44-ai-providers.md) | Every way to reach a model in one list, chosen per purpose. |
| 45 | [Desktop Web Apps and identity pools](45-web-apps.md) | Browser panes and Web Apps of the desktop app, with sessions per profile. |
| 46 | [Remote mode and hublink](46-remote-mode.md) | hublink: paired devices reaching a hub over SSH, WSS or WebRTC. |
| 47 | [Agent collaboration](47-agent-collab.md) | Coding agents of a workspace working together through MCP, with approvals. |
| 48 | [Agent browser extraction and CDP automation](48-agent-browser-cdp.md) | Coding agents reading and driving browser panes, each action approved. |
| 49 | [The command in terminals](49-terminal-command.md) | `veldr open PATH` in a terminal shows files and opens folders as workspaces in the window that typed there last. |
| 50 | [Database viewer](50-database-viewer.md) | Database connections and SQLite files in tabs, read-only until asked. |
| 51 | [Whiteboard](51-whiteboard.md) | Excalidraw boards the hub keeps, in tabs. |
| 52 | [UI components and interaction rules](52-ui-components.md) | The UI kit and what each state means. |
| 53 | [Mobile PWA](53-mobile-pwa.md) | The phone's client of a hub, with lock-screen notifications through the Cloud. |
| 54 | [Project statistics](54-project-statistics.md) | On-demand counts of saved files and lines by language on a machine. |
| 55 | [LaTeX Studio](55-latex-studio.md) | Live formula previews, structural hints and local citations in the editor. |
| 56 | [Diagnostic evidence](56-diagnostic-evidence.md) | Redacted previews, local event ordering and synthetic replay. |
| 57 | [Model pricing](57-model-pricing.md) | LiteLLM updates, custom model rates and retained charges. |
| 58 | [Updates](58-updates.md) | How the command line and the desktop app move to a newer, verified release. |

## Writing a feature document

A feature document records what the code cannot: the decisions behind the feature and why they were made. Use these sections, leaving out any that would be empty:

1. **Context** – the problem, in a few sentences, and the constraints from outside the code that shaped the design (platforms, protocols, the threat model, compatibility across releases).
2. **Decisions** – one subsection or item per choice: what was chosen, why, and the alternatives rejected with their reasons. Deliberate non-goals and deliberate failure behavior (failing closed, giving up rather than retrying) are decisions too.
3. **Invariants** – rules that must keep holding and that a change could break without knowing them, each with where it is enforced.
4. **Security** – only when the feature affects the threat model in [SECURITY.md](../../SECURITY.md).

Leave out what the code, its tests or the UI already state: mechanisms step by step, fields and messages, defaults, limits and timeouts, file maps, lists of tests, edge-case enumerations and history. Link to another document instead of repeating it.

On `main`, describe the system as it is. Open questions and planned work are tracked in the issue tracker, not in these documents. A feature built in stages may have its document describe the goal on its branch, which merges once the code matches it. Update the document in the same pull request as the decision it records.
