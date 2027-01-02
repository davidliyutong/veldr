# Changelog

All notable changes are documented here, newest version first, and the
project uses [Semantic Versioning](https://semver.org/). A version's changes
are one list without subsections, written when the version is released from
the pull requests merged since the previous one. Versions up to 0.3.0 group
theirs under Added, Changed and Fixed, after
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [0.10.0] - 2027-01-03

- **Breaking:** update the hub, desktop apps and Mobile PWA together
  for Hub API 7, then reload open PWA tabs. Paired devices keep their
  keys. Save work in VS Code's integrated terminals before restarting
  the hub. If upgrading from 0.8 or earlier, review your paired devices
  first. Each now has full access and per-user grants are gone.
  Update pricing integrations to use `/api/p/pricing`.

- **Breaking:** install Chat, VS Code, Agent Collaboration and other
  optional features separately in **Settings → Plugin marketplace**.
  Terminal history is part of Terminals. The AI assistant is now on
  by default. Turn it off in **Plugin management**.

- **Breaking:** replace `--code-server-install` and `--code-server-path`
  in startup scripts with the `codeServer.install` and `codeServer.path`
  settings on each machine that needs them.

- Browse the [signed plugin directory](https://veldr.app/plugins)
  or add a local folder of ZIPs for offline use. Select several plugins
  to review and install their dependencies together. Uninstalling a group
  keeps its settings. The hub stops loading revoked packages. On the
  command line, use `veldr plugin install ID --source registry`.

- Windows on ARM now has a native desktop installer. It connects to
  machines over SSH and does not include the local AI runtime.

- On macOS, **Settings → Terminal → Permissions** shows which programs
  have Full Disk Access and Accessibility access. Choose **Grant Access…**
  and drag the programs into System Settings. Grant Full Disk Access
  again if you granted it to the previous terminal helper.

- Browser tabs and Web Apps can reach private sites through a machine
  that can resolve and connect to them. Rules apply across profiles on
  this computer. Save edits before changing a rule because affected
  pages reload.

- Run `veldr .` in a terminal to open its current folder as a workspace.
  Naming a folder that already has a workspace brings it to the front.

- The file explorer streams matching names as it searches instead of
  stopping at a fixed count. Project search skips ignored files by
  default and lets you page through large result sets.

- If another device moves or deletes a file you are editing, saving
  recreates it at the original path. A new file there raises a conflict.
  If the folder is gone, use **Save As** to keep the draft elsewhere.

- Git can ask for an SSH key passphrase, a password or confirmation
  of a new host key when you fetch, pull, push or delete a remote
  branch or tag.

- Update the Claude Agent SDK once or turn on automatic updates in
  **Settings → Dependencies**. Rolling back to the version tested
  with this release also turns off automatic updates.

- Commit message generation and batch reviews continue when you hide
  their panel. Background agents report their status more reliably.

- Switching panels, resizing busy terminals and scrolling through long
  chats are smoother. Terminal history keeps the previous frame
  visible while it redraws after a resize. Terminal programs that
  subscribe to color scheme changes now receive them.

- Cloud registration failures now show the reason. Interacting with
  the desktop app cancels pending phone notifications.

## [0.9.1] - 2026-12-22

- The command line is a single file again: `veldr` contains the WebRTC
  helper, so a headless hub installed with the command on veldr.app can
  be published through a Cloud with nothing else to install.
  `veldr update` of 0.9.0 cannot install this version and says that
  `SHA256SUMS` does not name `veldr-rtc`: run the install command again
  instead. Later updates work with `veldr update`. You can then delete
  the `veldr-rtc` beside `veldr`, if there is one.

## [0.9.0] - 2026-12-22

- **Breaking:** every paired device, phones included, now has full
  access to the hub and all its machines. Users, grants and tags are
  gone, **Users & Access** with them, and so is the `--user` flag of
  `veldr pair`; existing pairings stay valid and former viewers become
  full users. Before upgrading, revoke in **Settings → Remote Access**
  (or with `veldr devices`) every device whose holder you would not give
  a shell on every machine. People who should have different access need
  hubs of their own, under separate accounts.

- **Breaking:** upgrade the hub, the desktop apps and the Mobile PWA
  together, and reload open PWA tabs: a hub and a client of different
  versions no longer open a workspace with each other (Hub API 6). If
  you host a Cloud, apply its new D1 migrations, deploy the Cloud and
  the PWA again, and sign each publishing hub in once more. The updated
  PWA converts its data on the phone, which an older PWA then cannot
  open.

- **Breaking:** an unlocked variable vault is open to use: agents on
  connected machines read its variables, and paired devices reveal,
  change and export them, without asking each time. Machine lists per
  variable, inject-only variables, approvals, exempt apps, **Verify
  every Allow** and the settings `vault.approvalTimeout`,
  `vault.sessionIdle` and `vault.sessionMax` are gone. Existing vaults
  still open. Every release is still written to the access log first;
  lock the vault, or set `vault.autoLock`, when you do not need it,
  since locking also stops releases under way.

- **Breaking:** agents of the workspaces where you turned **Agent
  Collaboration** on message one another without asking, across
  workspaces and also when the receiver has more permissions. Closing
  your terminals, ending agents you started, moving the focus and
  driving a browser tab still ask, in full access too. Leave
  collaboration off where an agent must not influence a more powerful
  one.

- **Breaking:** the terminal service can no longer be set to herdr-core:
  `machines.terminalCore` with that value now means the built-in
  service. A herdr-core that is running is still adopted with its
  terminals. To switch such a machine, let its programs and chats
  finish, disconnect every hub and run `veldr node
  migrate-terminal-core` there, which keeps the layout and refuses while
  a terminal is alive; **Check occupancy** in the machine's settings
  shows what still runs.

- **Breaking:** AI costs use LiteLLM's public price table, which the hub
  downloads daily, instead of a table shipped with the app; without a
  first download, as on an offline hub, costs are unknown. Your own
  prices moved from `usage.prices` to **Settings → Model Pricing**
  (`pricing.prices`) and are not carried over: enter them again. Costs
  once recorded no longer change with later prices.

- **Breaking:** the **Scratchpad** is removed. Copy or save what your
  scratchpads hold before upgrading.

- **Breaking:** ⌘J (Ctrl+Shift+J) now shows and hides the new bottom
  panel, and opening VS Code has no default key; bind `code.open` to
  have one again. F6 moves between the window's regions and no longer
  reaches terminal programs.

- **Breaking:** stopping the hub or restarting plugins now also stops
  code-server on the machines, unless another hub is using it there, and
  ends what runs in VS Code's own terminals: finish that work before
  upgrading or restarting a hub.

- **Breaking:** whiteboards move to a database of their own on first
  use, which older versions cannot open. Back up the stopped hub before
  upgrading.

- **Breaking:** Claude Code chats that get MCP servers, as in agent
  collaboration, need Claude Code 2.1.326 or newer on the machine.

- Plugins can be installed: **Settings → Plugins** adds one from a ZIP
  or from **Local sources**, lists the dependencies it needs, checks its
  signature and asks a second time for an unsigned one, and the hub
  brings its machine side to every node by itself. A plugin has the full
  access of your account, so install only what you trust. Twelve of the
  app's own plugins are such packages, which you can remove, replace or
  export; the `veldr plugin` commands do the same from a shell and
  create, sign and pack plugins of your own. Changes that need it wait
  for **Restart Plugins**, which leaves terminals running.

- `veldr update` moves an installed command line to the latest release: it
  checks and tries the new version first and changes nothing if that
  fails. `--check` only looks, and `--restart` also restarts the systemd
  or launchd service that runs it. The desktop app looks for a newer
  version when it starts and in **Check for Updates…**, downloads the
  installer once you agree, then quits and opens it; **Settings →
  Notifications** turns the look at startup off. Both work from this
  version on, so install this one by hand.

- Desktop apps reach hubs through your Cloud too, without SSH or an open
  port: **+ › Cloud** in the hub switcher lists the hubs you published.
  A headless hub signs in, publishes and pairs from its console with
  `veldr cloud login`, `veldr cloud publish` and `veldr pair --cloud`,
  and phones can choose a hub from the same list instead of scanning a
  code. Compare both fingerprints before you approve. The Cloud's portal
  is redesigned, for narrow windows too.

- Workspaces, tabs and splits are still shared, but each desktop now
  keeps its own machine, workspace, tab, focused pane and divider
  positions, so working on one device no longer switches the view on
  another.

- **Hand to Agent** in the menu of a file, folder, terminal, Git change,
  commit, process or selected text puts it in a chat, or at the prompt
  of an agent in a terminal, and leaves the sending to you. The
  **Context Basket** collects such things from any panel to hand over
  together, and `@` in a chat or a commit message names a file, a
  machine or a terminal.

- Chats run **Pi** too, in full access only, and its sessions count in
  AI Usage. A new **Auto mode** approves safe operations and still asks
  before risky ones. New settings hold instructions for every agent and
  set the context window and when it is compacted. A switch to another
  agent can hand the work over: replies go to the new chat and the old
  one stays read-only. A pending upgrade of the chat host now happens by
  itself once all chats are idle.

- **LaTeX Studio** opens beside TeX and BibTeX files with an outline,
  formula preview and citations from your bibliographies, adds
  references by DOI or arXiv ID, and builds a PDF with the machine's
  pdfTeX after you confirm; clicking the PDF finds the source line and
  back. **Project Statistics** counts a folder's files and lines by
  language.

- Panels also open in a dock below the panes, and the tabs of a panel
  can be dragged out into sections stacked one below another. **Settings
  → Appearance** gains density, contrast and motion, `layout.wrapTabs`
  wraps the tab bar, and a chord's first key shows the keys that can
  follow.

- ⌘Z (Ctrl+Z) outside terminals, editors and text fields takes back the
  last close, move, trash or archive, and **Undo History** lists the
  earlier ones. The bell in the status bar keeps past notifications and
  counts those you have not seen.

- Files are copied straight from one machine to another by dragging them
  onto its explorer or terminal, or by cut and paste. Interrupted
  uploads and downloads resume, and the status bar lists all transfers.
  The explorer has Back and Forward and an address bar, and a terminal's
  menu opens its folder or starts a workspace there.

- An open file is one document in every pane and window of the app, its
  working-tree diff included, with shared edits and undo. Unsaved edits
  follow a rename or move made in the app and stay on your device when
  another one closes the editor; a file deleted meanwhile can be
  recreated or saved under another name. Saving checks what is on disk
  first, and a save or replacing upload through a link writes to the
  file it points to.

- **Source Control**: the staged side of a diff can be edited in place,
  **Pull** and **Push** have buttons beside the branch, and staging,
  branches, tags and stashes are in the command palette. Long subjects
  in the history no longer cover the time column.

- **Whiteboard** sends strokes to the hub as you draw, and every window
  shows a board live. One window draws at a time; another device takes
  over with **Draw Here**, and a board is view-only while the hub cannot
  be reached.

- A machine's settings show the transport in use, with **Reconnect** to
  apply a changed one at once; the machine stays usable, and a failed
  attempt keeps the current connection. Large transfers no longer delay
  typing in terminals on slow links, nor break a connection that is
  merely busy.

- Reconnecting to a terminal brings back its screen and input modes,
  such as mouse reporting and bracketed paste, even if its program is
  silent; a terminal opened before the upgrade must be opened anew for
  this. After a machine restarts, an agent's terminal offers its last
  confirmed session, another one or a new one instead of resuming by
  itself. A pane zoomed on its own shows the zoom in its header; click
  it to reset.

- **Task Manager** shows disk and network activity with their history,
  and lists removable storage to mount, unmount and eject safely. Each
  Task Manager can follow the current machine or stay locked to one.

- Every AI Assistant task but dictation can name a **Backup model**,
  used when its own is unavailable or fails.

- **Notifications**: phones stay quiet while you are active at a desktop
  (**Phone notifications while at desktop** changes this). A phone lists
  actions whose outcome a lost connection left unknown and never repeats
  them by itself.

- **Port Forwards** can disable a forward and keep its port and label
  for later. Web Apps and their profiles belong to the computer, so they
  are the same whichever hub a window shows.

- The **Database Viewer** detects rows changed meanwhile, also when only
  the case of letters differs, and no longer edits MySQL tables whose
  engine has no transactions.

- **Output** gathers the logs of the hub, the app and the machines with
  secrets masked, and **Review Diagnostics…** shows a report before you
  copy or save it, without log messages unless you include them. A
  program that starts the desktop app with `--layout-stdio` or
  `--layout-mcp` can ask to read the window's layout: nothing is shared
  before you allow it, and sharing ends after a minute at most.

- With `--offline` the hub makes no request to releases, subscription
  limits or service status and marks saved limits as stale. Online, its
  downloads also work behind proxies that answer DNS with reserved
  (fake-IP) addresses and from internal mirrors, and interrupted ones
  resume.

## [0.8.0] - 2026-12-09

- **Breaking:** the headless hub (`veldr serve`) no longer serves a web
  UI and opens no TCP port by default; the UI is the desktop app's alone.
  `--listen`, `--insecure-listen`, `--proxy-secret-file`,
  `--user-header`, `--allowed-origin`, `--local-only` and `--web-dir` are
  gone, and a hub started with any of them stops with an error: remove
  them from systemd and launchd units. Reach a hub by pairing a desktop
  app with it, over SSH (`veldr pair` on the hub's host) or with a
  one-time code over WSS (`remote.wss.listen`, `--wss-listen`), or from a
  Mobile PWA you host (over WSS with a certificate the phone trusts, or
  through a Cloud you host). Reverse-proxy identity headers are no longer
  read: grants name the users of paired devices, so a grant for a former
  proxy user name matches only a user created with that id. Pairing over
  SSH with a hub of 0.7 or earlier says the hub must be upgraded.

- **Breaking:** a `view` grant now only observes terminals, agents and
  chats; files, Git, search, databases, the vault, the monitor, AI and
  the rest need `operate`.

- **Breaking:** the hub keeps known hosts of its own beside its settings
  and no longer reads or writes `~/.ssh/known_hosts`. Its first start
  copies once what `~/.ssh/known_hosts` and the system's file hold for
  the stored machines and their jump hosts, so an upgrade asks nothing:
  start it that first time with `ssh` installed and without `--machine`,
  or the machines left out ask for their keys again. From then on a new
  or changed key is asked about, with its fingerprint, in the machine's
  sign-in, whatever `StrictHostKeyChecking` says in `~/.ssh/config`;
  **Settings → Machines → Known Hosts** lists and removes keys. On
  Windows, accept a new host's key once with
  `ssh -F "$env:USERPROFILE\.veldr\ssh_config" <target>`.

- **Breaking:** push-to-talk dictation is now the keybinding
  `ai.pushToTalk` (Alt or Option by default; any key, a held or a
  double-tapped modifier) instead of the setting `ai.speech.pushToTalk`:
  if you had turned it off, unbind it again. Inline completion's context
  is a token budget, `ai.complete.contextTokens`, replacing
  `ai.complete.prefixLines` and `ai.complete.suffixLines`, whose values
  are not carried over. Settings that no longer exist are shown as
  ignored entries of the settings file.

- **Breaking:** the command line's archives carry `veldr-rtc` beside
  `veldr`, and the install script installs both; when deploying by hand,
  copy it beside `veldr` too. Only publishing through a Cloud needs it.

- **Breaking:** databases are migrated forward only, so installing 0.7
  again does not undo the upgrade: after a downgrade a machine's chats
  stay unavailable until its `chat-<host>.db` is moved away.

- **Breaking:** machines run a terminal core of the node's own by
  default, each terminal in a small process of its own that keeps running
  while the node stops or upgrades. A herdr-core already running is
  adopted with its terminals, and **Terminal service** in a machine's
  settings can still choose herdr-core, which a later release removes.
  Agent collaboration and side chats work on a machine once its older
  chat host is idle and replaced (**Restart Chat Host** in the Chats
  panel).

- **Breaking:** nothing of the Go program of 0.5.0 and earlier is read
  any more: upgrade a hub or machine still on 0.5.x to 0.7 first, so
  that its files are adopted and its node taken over.

- **Settings → Remote Access** publishes a hub, headless or the desktop
  app's own, over SSH, on a WSS endpoint or through a Cloud you host on
  Cloudflare, which reaches phones across NATs over WebRTC; every session
  is end-to-end encrypted with Noise IK. **Pair a Device** shows a
  one-time code and its QR code, an administrator approves the device
  after comparing the key fingerprint both screens show, and **Users &
  Access** manages devices, users and grants by tag. The desktop app
  connects to remote hubs as well as its own, keeping its preferences,
  keybindings and Web Apps on your computer; `veldr pair` and `veldr
  devices` pair and revoke devices from the hub's host, and **Hub name**
  names a hub to its clients.

- The **Mobile PWA**, hosted by you, shows on a phone what waits for you
  first, with permissions answered from the list, chats as the desktop
  app draws them, an agent CLI's transcript read as a chat with a bar
  that types into it, and terminals with a key bar. Phones paired through
  your Cloud get end-to-end encrypted lock-screen notifications when an
  agent waits or finishes. Phones reach only the inbox, chats and
  terminals.

- **Agent Collaboration**, turned on per workspace, gives the chats
  started there an MCP server to message one another (waiting for the
  reply or not, by priority), start and stop agents, and work with the
  workspace's terminals and the desktop app's browser tabs, which you can
  take over at any moment. A message to an agent with more permissions
  than its sender waits for your approval, and agent configuration shared
  through the workspace is versioned in Git without touching the agents'
  own.

- Chats: `/btw` opens a **Side chat**, a fork beside the chat that stays
  out of it; Mermaid diagrams are drawn and tables wrap; a minimap
  (`chat.minimap`) jumps through the conversation; several selected
  chats export as one zip; **Hide from List** hides an agent's earlier
  session from your list without touching its files; a line of a diff
  opens the file there; ⌘F finds text; ArrowUp and ArrowDown recall
  earlier messages. A Codex side chat no longer starts your MCP servers
  a second time.

- An agent CLI in a terminal shows its transcript as a chat pulled down
  over the terminal (**Switch Agent Preview Layout** cycles CLI, split
  and full), whose composer types into the CLI. Codex's and Antigravity's
  terminals are matched to their current sessions, asking you when
  unsure, and **Restart Program** brings an agent back with its session.

- `veldr FILE` (or `veldr open FILE:LINE`) in a terminal the app started
  opens the file in your window's editor, and a folder in the explorer,
  as VS Code's `code` does.

- The desktop app's browser tabs are native browser views with separate
  identity **Profiles**; **Web Apps** pins sites in the sidebar (select
  several, rename in place, remove with Undo); the **Port Forwards** panel
  adds forwards by hand and keeps them across restarts, made again only
  for a machine with the same host key; VS Code panes run in an origin of
  their own.

- The **Database Viewer** plugin (off by default) shows the tables and
  rows of PostgreSQL, MySQL and MongoDB connections and of SQLite files
  on any machine, read-only until you turn editing on. **Whiteboard**
  keeps Excalidraw boards in tabs on the hub, with **Duplicate**.

- **Explorer**: a move, copy, paste or drop onto a name that is taken
  asks once per name (**Replace**, which Undo takes back, **Keep Both**
  or **Skip**); **Select for Compare** and **Compare with Selected** diff
  two files; **Properties** shows a selection's size; open files and the
  tree follow changes on the machine at once; PDFs are drawn with pdf.js;
  the editor opens files up to 32 MB.

- **Source Control**: **Stage Change** and **Unstage Change** beside
  **Revert** in diffs, a review row per hunk, a band dragged over the
  changes selects them, history filtered by branch and remote, worktrees
  and submodules in the repository picker and diffs, and word wrap in
  diffs. The AI commit message takes a format, instructions, a language
  and the style of recent commits.

- **Project Search** can include ignored files
  (`search.respectIgnoreFiles`), and ⌘F finds text in chats, Markdown
  previews and browser tabs too.

- Settings are grouped into six areas, each row showing where its value
  applies, and **Machine Differences** lists the values set per machine.
  **Dependencies** shows the pinned dependencies' health; an
  administrator can opt into a signed update channel (`deps.channel`),
  pin one by hand and roll back.

- Program windows have a toolbar (key combinations, a virtual keyboard,
  **Collapse**), share the clipboard and take Unicode input; **GPU for
  program windows** chooses a machine's GPU, and GPUs can be switched,
  blocked or paused for a while. Windows appear faster, no longer freeze
  after a lost announcement, and machines on musl get video encoders.

- Lists across the app select with Shift, Cmd or Ctrl and a dragged
  band, rename in place, close or delete with one **Undo**, and remember
  their state; workspaces are selected across machines, and closing
  several selected tabs takes one click. Questions about what Undo takes
  back offer **Don't ask again** (also `git.confirmCommitAll` and
  `layout.confirmBulkClose`), the new-tab menu's items can be chosen, and
  a pane header's path has the explorer's menu. A binding of yours now
  wins over another command's default on the same key.

- An SSH machine's sign-in can keep its password and its key's
  passphrase in the vault, each answering only its own prompt and
  forgotten when it fails. **Task Manager** shows which terminal a
  process runs in.

- **Allow opt-in agent subscriptions** lets Antigravity serve AI
  Assistant tasks, and Kimi Code and Grok serve them in an isolated home;
  translation has a language switch in the status bar and translates
  prose files whole. **AI Usage** reads Antigravity's quotas with agy
  only when you allow it, showing a closed Antigravity as unavailable.

- Machines push file and Git changes instead of being polled, an idle or
  hidden window makes no periodic requests, terminals share one WebGL
  canvas per window, and large uploads are no longer truncated.
  **Connection transport** can move SSH machines to QUIC (off by
  default).

- Project Search and file name search below `admin` no longer reach the
  hub's own state directory, and the hub runs its helper programs only
  from beside its executable. A kept terminal whose program exited while
  no node was attached stays ended instead of starting a new shell.

## [0.7.0] - 2026-11-30

- **Breaking:** the hub keeps its settings, keybindings, machines list,
  variable vault and database in its namespace's directory on its own
  computer, `~/.veldr/` (`~/.veldr-<instance>/` with `--instance`,
  `%USERPROFILE%\.veldr\` on Windows), and no longer reads the user
  configuration directory (`~/Library/Application Support/veldr/`,
  `~/.config/veldr/`, `%AppData%\veldr\`). Nothing is moved: to keep
  them, copy `settings.json`, `keybindings.json`, `machines.json` and
  `vault.json` into the new directory, dropping the instance from their
  names (the desktop app's `settings-desktop.json` becomes
  `~/.veldr/settings.json`); the vault's access log and the AI usage
  history start fresh. Terminals, workspaces and chats on machines are
  not affected. One hub of a namespace runs on a computer: the desktop
  app and `veldr` without `--instance` share these files, and while one
  of them runs the other does not start (with `--instance`, the command
  line's hub has files and machine terminals of its own).

- **Breaking:** what each user may do comes from the hub's grants, kept
  in its database: `view` watches, `operate` also makes changes, and
  `admin` also manages AI providers and opens the hub's own files on its
  computer. Every user is `admin` until the grants say otherwise, and the
  desktop app's windows always are. `--read-only` is gone, and a hub
  started with it stops with an error: grant every user (`*`) `view` for
  a watch-only hub, or give `view` to the users who should only watch
  (the `access_grants` table; "Users and levels" in the deployment
  guide).

- **Breaking:** `--user-header` no longer has a default list of headers.
  Behind an authenticating proxy, pass the one header it sets and
  overwrites (`--user-header Tailscale-User-Login`, for example); without
  it every request is anonymous, the audit log names no user, and only
  grants for every user (`*`) apply.

- The **AI Assistant** plugin, off by default (**Settings → Plugins**),
  works from the hub, whose computer alone holds the keys and local
  models: **Generate** writes a commit message from the changes staged
  in **Source Control**; diffs explain their changed hunks on request, a
  file's (**Review File**) or a whole change's, with a cache of
  explanations you can see and clear; **AI: Explain Selection** and **AI:
  Translate** work in editors, and **Translate** on chat messages;
  editors suggest code as you type; and voice dictation writes into
  terminals, chats and editors (hold Option or Alt, or **AI: Start
  Dictation**), with **Polish after dictating** tidying each sentence
  after your recent dictations. Its settings page shows each task's
  statistics and long-term use. The desktop app carries the local models'
  runtime; the command line's hub downloads, checks and removes it under
  **Local AI runtime**. The desktop app lets only its own page use the
  microphone, never VS Code or browser panes.

- **Settings → AI** lists every way the app reaches a model, under
  **Providers** and **Purposes**: OpenAI, Anthropic and OpenAI-compatible
  endpoints (several of each, with **Test Connection**; their keys stay
  on the hub's computer and are never shown again), the coding agents
  signed in on the machines (**Subscription**) and local models. Each
  purpose, a chat agent's or an AI Assistant task's, chooses provider and
  model with one picker, and the models checked for a provider are the
  ones offered everywhere. Adding, removing and connecting providers
  needs `admin`.

- **Agent Chats** are now **Chats**, and run Antigravity too
  (**Antigravity Chat** in the new-tab menu), showing its subagents.
  **Switch Agent** hands a conversation to another agent with a bounded
  digest of it (**Handoff & Markdown export budget**, 96 KB by default;
  Codex takes it as history), **Fork Chat** continues it in a new chat
  (from a summary, after asking, where the agent cannot fork), **Rewind
  Chat** goes back to an earlier message, and **Export** saves it as
  Markdown or raw JSON. Background tasks and subagents are listed, each
  with a stop button, and clicking the context ring compacts the
  conversation (**Show options before compacting** asks for focus
  instructions first).

- Messages written during an agent's turn wait in a queue where each can
  be edited, withdrawn, steered into the turn (**Steer**) or sent at
  once, stopping the turn (**Send now**); one the agent has taken shows
  **Steered**. `@` completes paths anywhere below the chat's folder,
  skipping ignored files, a file picker attaches files, the composer
  continues lists, quotes and code fences and previews Markdown, and an
  agent's icon marks its tab and composer. Making a workspace checks
  which agents its machine can start, and menus offer only those.

- **Settings → Chats** sets a permission mode per agent. New chats start
  with the model their purpose names, a fixed one or the last one
  chosen, skipping models no longer offered, so Claude Code no longer
  fails to start on a withdrawn model. Long chats open at their end and
  load earlier messages as you scroll up, keep your reading position and
  come back at once when you return to them, and twice as many stay open
  per page. A finished background task or foreground command no longer
  stays listed as running.

- Antigravity in terminals is tracked by its session, as Claude Code and
  Codex are: the status bar shows its context and cost, and a workspace
  that comes back resumes the session it ran.

- The variable vault sorts variables into groups (**New Group**, **Move
  to Group…**) and combines variables and groups into presets (**New
  Preset**). A preset linked to workspaces (**Link Workspaces**, or
  **Vault presets** in the workspace dialog) gives its variables to new
  terminals and chats there while the vault is unlocked, in the kinds of
  clients the vault is enabled for, without writing them to the
  machine's disk; terminals on machines of earlier releases start without
  them. Adding to what a linked preset gives needs the passphrase.

- **Move to New Window**, or dragging a tab out of the window, shows a
  tab in a window of its own, in browsers and the desktop app; it stays
  in the machine's layout, asks about unsaved edits before it closes, and
  **Move Back to Main Window** docks it again. The right sidebar's panel
  icons can be dragged into another order or hidden per browser (**Show
  All Panels**, **Reset Order**).

- Hold Cmd (Alt on Windows and Linux) and swipe with two fingers left or
  right to pick a tab, up or down to pick a sidebar tool, or over the
  left sidebar a workspace or an agent of its **Agents** section; release
  the key to show it (marking an agent's finished turn read), or press
  Escape. The desktop app on macOS ticks the trackpad at each step, and
  **Settings → Panes and Tabs** can reverse either direction.

- **Undo Close** is now `cmd+shift+t` (`ctrl+shift+t` on Windows and
  Linux), and **New Tab** on Windows and Linux `ctrl+t`. `cmd+[` and
  `cmd+]` go back and forward from editors too, which no longer indent
  or outdent with them (Tab does); `cmd+1`…`cmd+9` (`alt+1`…`alt+9`
  elsewhere) switch tabs from editors, and `cmd+w` closes an open dialog
  or the palette instead of a pane. Closing the shown tab shows the tab
  used most recently.

- Settings open in a tab, searchable and laid out as VS Code's, beside
  each browser's terminals without changing what other clients show. A
  settings file that cannot be read leaves the defaults in use and offers
  to open it, and **Remove the unknown entries from the file** clears
  entries no setting has. The interface and terminals each take a Latin
  and a Chinese/CJK font. On macOS and Windows 11 the desktop app's
  **Window material** can be **Glass**, showing the desktop blurred
  through the window as far as **Window opacity** allows.

- **Explorer**'s filter finds file names anywhere below its folder, with
  **Use Regular Expression** if you like, and Git colors cover the
  repositories inside a folder such as `~/Projects`. Markdown files open
  as **Markdown Preview**, **Split Preview** or **Markdown Source**
  (`cmd+shift+v`, `ctrl+shift+v` elsewhere, toggles the preview),
  editors have **Toggle Word Wrap** (`alt+z`), and a **Scratchpad** from
  the new-tab menu keeps Markdown notes in the browser until **Save As…**
  puts them on a machine. Rows dropped on a terminal paste their paths,
  and on a chat attach them. Every folder field has the same path bar and
  completion.

- `cmd`/`ctrl`-click on a file path in a terminal opens the file in a
  preview editor beside it, which the next link replaces, and **Project
  Search** results open in the same preview (**Open file links in**
  chooses VS Code for both instead); a folder is revealed in
  **Explorer**. Paths with Chinese characters or line ranges, and paths a
  terminal wrapped onto the next row or a program drew inside borders,
  are found whole.

- **AI Usage** merges several accounts of one provider into one estimate
  weighted by what each is worth, with a compact summary and collapsible
  cards; the status bar can show the 5-hour or 7-day window or both
  (**Status bar window**) and a chosen provider while no agent has the
  focus (**Default status bar provider**). Antigravity's Gemini quota
  comes first, quotas an account is not entitled to raise no alerts,
  disabled machines keep their last numbers, and Antigravity's check no
  longer opens a browser sign-in on a machine where it was never set up.

- While a machine connects or retries, its row offers only **Stop**,
  which leaves it for **Retry** or **Disable**. An ssh connection that
  times out, now after 5 seconds, waits for **Retry** instead of trying
  again in the background, and an offline machine is disabled without
  asking. An SSH machine's host can be changed in its settings (**Edit**,
  suggesting hosts from `~/.ssh/config`): it reconnects as a new machine
  in the same place with the same name, without its vault permissions and
  per-machine settings. A machine that has only an earlier build is used
  through it at once while the new one installs in the background, and
  workspaces come back more reliably after a machine reboots or is
  disabled and enabled again.

- Tabs and panels reading the same thing from a machine (Git, the
  monitor, AI usage, ports, agent sessions) share one read, panels drop
  reads you switched away from, the app starts faster, and after a
  reconnect terminals attach a few at a time, retrying busy ones with
  growing delays. Chat panes stay loaded across tab switches, as
  terminals and editors do.

- **Project Search** on machines without ripgrep and **Explorer**'s
  filter match regular expressions in linear time, so an expression can
  no longer hold up a machine's service; backreferences and lookaround
  are refused, as ripgrep refuses them.

- Terminals run on herdr-core 0.1.22, and a herdr-core program run in a
  terminal, such as herdr's app, no longer takes over the machine's
  terminal core. Terminals in no pane (another app's, or a closed one
  awaiting **Undo Close**) are no longer listed, notified or counted, and
  muted tabs and workspaces show no blocked or done badges and no longer
  count in the app's badge. Program windows on a machine whose
  `/tmp/.X11-unix` is unsafe say why, with the commands to fix it.

- **Amend** in **Source Control** starts from the last commit's message,
  and staging no longer makes the list jump. A workspace with a folder of
  its own keeps that folder's name while its panes go elsewhere.

- `curl -fsSL https://veldr.app/cli/install.sh | sh` installs the
  command line on Linux and macOS, checked against the release's
  `SHA256SUMS`.

- The desktop app runs on Electron 45.4.1, with the fixes it backports
  from Chromium and V8.

## [0.6.0] - 2026-11-26

- **Breaking:** renamed from herdr-ide to veldr: the executable, the
  `~/.veldr` directories on machines, `VELDR_*` variables, the
  `veldr-bridge` extension and the desktop app (`app.veldr.desktop`, so
  macOS asks again for Full Disk Access, notifications and keychain
  access). Nothing of herdr-ide is read, moved or removed: settings,
  machines, keybindings, the vault, workspaces and browser preferences
  start fresh, as do the AI usage history and the vault's access log, and
  herdr-ide's terminals keep running in its own terminal core until you
  stop it.

- **Breaking:** the server is now one executable per platform built with
  Bun, and is also that platform's machine side; the Go program is gone,
  and a machine still running one from an earlier release is taken over
  when the new version connects. A machine that lacks its build downloads
  its platform's archive from the GitHub release, checked against the
  release's `SHA256SUMS`, or the server uploads it over ssh; **Settings →
  Machines → Machines download their build** (`--machine-download`) turns
  the machines' own download off. `--agent-dir` now takes the release's
  `SHA256SUMS` with its archives, for offline sites. Linux machines on
  x86-64 need a processor with SSE4.2, and musl systems such as Alpine
  need `libstdc++` and `libgcc`; a machine that cannot run the build says
  why. The server is called the hub in the documentation; for development,
  `make dev-hub` and `VELDR_HUB` replace `make dev-core` and the old
  variable. `--code-server-url` and `--npm-registry` refuse URLs with
  credentials, a query or a fragment (serve such a mirror through
  `--seed-dir`).

- The desktop app runs its server inside the app and listens on no port,
  so other programs on the computer cannot reach it. It shares the
  machines' terminals, workspaces and chats with a server of the default
  instance reaching the same machines. Its server is the same executable
  as the command line's, and the app carries the build of every machine
  platform, so it sets up Linux and macOS machines without fetching the
  release from GitHub.

- While a machine connects, the sidebar and its settings show what its
  setup is doing: checking the machine, the machine's own download,
  the upload of its build with a progress bar, installing and starting.

- Several servers and desktop apps reaching one machine share its
  terminals, workspaces, chats, VS Code and program windows, as tmux
  clients share a session. One of them controls the program windows;
  the others show **View only** with **Take Control**. A newer version
  takes over a machine's service without interrupting the others' panes,
  and machines whose home directory several hosts share over NFS keep
  each host's sockets, processes and terminals apart.

- **Agent Chats** run Claude Code, Codex, Kimi Code and Grok on a machine
  without a terminal, in chat panes: streamed replies and thinking,
  permissions, questions and plans in cards, model, effort and mode per
  chat, compacting, images, `@` files, queued messages, subagents under
  the call that started them, and usage, context and limits. Start one
  from the new-tab menu or **New Agent Chat**; the **Chats** panel lists,
  renames, archives and restores chats and opens an agent's **Earlier
  Sessions**. **Continue in Chat** moves a terminal's Claude Code or Codex
  session into a chat and **Continue in Terminal** moves it back. Chats
  keep going when the page, the server or ssh go away, appear in
  notifications and the attention list, and are bounded per machine under
  **Settings → Agent Chats** (permission mode of new chats, **Allow full
  access**, idle stop, how many chats and how much space they keep).
  Project settings load only in trusted folders, managed with chat hosts
  under **Manage Chat Hosts & Trusted Folders**. Claude Code chats run on
  Anthropic's Agent SDK, which is never shipped: machines fetch the pinned
  version from the npm registry when needed (`--npm-registry` for a
  mirror, `--seed-dir` for offline sites).

- Claude Code and Codex in terminals are tracked by their session: after
  the terminal core starts again, each comes back in its own conversation
  instead of the folder's latest, and the status bar shows the focused
  agent's session cost at API prices, tokens and context. Codex reviews
  and spawned agents count toward their session.

- **Terminal History** keeps snapshots of terminal output on a machine's
  disk when **Keep snapshots of terminal output** is on for it (off by
  default; `--history-capture`), and shows what each terminal showed above
  its new shell after the terminal core started again, such as after a
  reboot. Lines, terminals, space and days are bounded, and **Clear Saved
  Output** removes the snapshots.

- **Project Search** searches the contents of files in a folder of a
  machine from a **Search** panel, as VS Code's search view: **Match
  Case**, **Match Whole Word**, regular expressions, files to include and
  exclude, results by file that open at the match. It follows the focused
  pane's folder and uses ripgrep when the machine has it.

- **AI Usage** shows what each limit window has cost so far at API
  prices and the whole window at that rate, every model's tokens and
  requests, and a status bar item that follows the focused agent's
  service and model. **Your prices** is a form with a row per model, the
  built-in prices cover newer GPT, Grok and Claude models, and spend
  statistics include disabled machines.

- **Mute Tab** and **Mute Workspace** silence their agents and terminals,
  bell included, while status and badge counts still show. The desktop
  app shows the system's own notifications, and browsers ask for
  permission from **Settings** with **Allow browser notifications**;
  notifications name the machine, workspace and tab and focus the pane or
  chat when clicked. A blocked agent is announced again only after 10
  minutes unless you looked at it.

- **Explorer** reveals the focused editor's file, remembers expanded
  folders, selection, filter and scroll position per machine and folder,
  and uploads files pasted from the system clipboard. Editors keep their
  undo history, cursor, selection, scrolling and folding when their tab
  is hidden or closed and reopened.

- **Source Control** finds repositories nested in the folder and
  submodules, offers them in a list and with **Open Repository**, and
  follows the focused editor or diff's repository.

- **System Monitor** shows hardware temperatures and fan speeds of Linux
  machines, with their high and critical marks, and the battery's
  temperature on macOS.

- Default shortcuts are separate for Windows and Linux, with back and
  forward, undo close, sidebar, **Explorer**, split, workspace and tab
  keys of their own. `ctrl+b` (**Focus App Chrome**) moves the keyboard
  from an editor to its pane header and back; in terminals it stays the
  program's. Editing keys such as `cmd+z`, `cmd+[`, `cmd+]`, `cmd+d` and
  `cmd+f` stay with editors and text fields. The settings and keybindings
  files accept comments and trailing commas, which changes from the UI
  keep.

- The variable vault forgets its key whenever it locks. Touch ID, Windows
  Hello or a passkey with the PRF extension unlock it again within
  **Biometric unlock for** (14 days by default) of the last passphrase,
  replacing **Passphrase again after**; the per-unlock auto-lock choice
  and countdown are gone, and authenticators without PRF can no longer be
  added. Its access log is shown only while it is unlocked.

- `cmd+w` keeps the last pane of a pinned tab. A rebuilt desktop app on
  macOS no longer asks for keychain access at every launch. **Task
  Manager** refuses process ids outside the valid range: a crafted request
  could make a machine signal every process of the user.

- Terminals, chats, program windows and the page's connection to the
  server reconnect after a drop with growing, randomized delays. A
  machine's slow disk no longer holds up its other panes while terminal
  history, AI usage and chats store their data, several servers setting
  up one machine share its download and install, and machines whose home
  directory has a long path keep their sockets in a short private
  directory under `/tmp`.

## [0.5.0] - 2026-11-22

- **Breaking:** VS Code is off by default. Enable it under **Settings →
  Plugins** separately for the desktop app and for browsers; browsers
  first ask you to accept that VS Code's extensions and webviews can
  access every connected machine through the page. Turning it off closes
  its open views for that kind of client and prevents new installations
  and starts; its panes stay in the layout for when it is enabled again.

- **Breaking:** pages on another loopback host or port can no longer
  connect to the server unless their origin is explicitly allowed with
  `--allowed-origin`. Custom frontends and reverse proxies must use the
  server's own host and port or an allowed origin.

- **Breaking:** custom `--agent-dir` overrides now take
  `herdr-ide-<os>-<arch>` executables. Custom launchers using
  `--parent-stdio` must send a JSON hello line before waiting for
  readiness (`{}` when no desktop identity is needed).

- Plugins have a sidebar on the right, their own settings pages and
  switches under **Settings → Plugins**. Drag a panel's button or title
  into the workspace to split it beside another pane or give it a tab,
  or use **Open in Pane**; **Move to Sidebar** takes it back. Uploads,
  downloads, program windows and VS Code can be turned off there too.

- **Explorer** follows the focused terminal's directory on each machine:
  file-type icons, filtering, hidden files, excluded names, sorting,
  creating files and folders, rename, cut, copy, paste, drag to move and
  **Move to Trash**. Select several files to act on them together. Drop
  files or folders from your computer, or use **Upload Files…** and
  **Upload Folder…**, to upload their structure with choices for names
  already taken; drag files out to download them. The local machine also
  offers to reveal a file in its file manager.

- Files open in an editor tab without starting VS Code: a click reuses
  the preview editor, a double click or an edit keeps it, and **Open to
  the Side** splits beside the focused pane. Saves check for changes on
  the machine and preserve links, ownership, permissions and mixed line
  endings; files changed elsewhere offer to reload or keep editing.
  Unsaved text stays while switching tabs, workspaces or machines, and
  deleted files keep their text with a struck-through title. `cmd+s`
  (`ctrl+s` elsewhere) saves the editor that has the keyboard.

- **Source Control** works without VS Code: staged, unstaged, untracked
  and merge changes as a list or tree, actions on several files or
  folders, commits and amend, branch creation and checkout, stashes,
  fetch, pull, push and synchronization. Search branches and repositories
  with the keyboard; when several remotes exist, operations use the
  branch's upstream or ask which remote to use. Changed files are
  colored and ignored files muted in **Explorer**, and editors mark
  changed lines in their gutter with **Open Changes**.

- **Show Git Graph** opens the repository's history in its own tab, with
  branch and tag lanes, search, filters for several branches, a commit's
  files and menus for checkout, branches, tags, merge, rebase,
  cherry-pick, revert and reset. History is also docked in **Source
  Control**. Diffs open side by side or inline, let you edit the working
  file and stage, unstage or discard selected ranges; unsaved edits are
  checked before discarded files' editors close.

- **Variable Vault** keeps encrypted API keys and environment variables
  for coding agents on every machine. Choose which machines may read
  each variable; other requests ask you to allow once, always or deny.
  Connect Claude Code, Codex and other MCP clients from the panel's setup
  guide, or let a command use variables without returning their values
  to the model. Every read is logged with its requester. Unlock with a
  passphrase, then use Touch ID, Windows Hello or a browser authenticator
  during its remembered period; **Verify every Allow** verifies each
  approval, and trusted apps can be exempted per machine. The vault locks
  after an hour without use by default, with a countdown and a choice for
  this unlock. Export and import variables in encrypted files, previewing
  conflicts and choosing which machines and variables to keep.

- **AI Usage** shows Claude, Codex, Grok, Antigravity, Kimi Code and
  DeepSeek accounts across machines, merging shared accounts: limits,
  reset countdowns, pace, credits, balances and provider incidents, with
  configurable alerts that do not repeat for the same period. **Spend**
  and **Tokens** show local usage by day, model, project and machine,
  including Antigravity, Kimi Code and OpenCode sessions; spend estimates
  use API prices, with **Your prices** for overrides and unpriced models
  still counted in tokens. Choose refresh intervals and providers in its
  settings. Kimi Code's sign-in is renewed when needed, except in
  read-only mode.

- **Browser** panes open development servers on a machine's localhost
  through port forwards when the client runs on the server's computer.
  **Ports** lists listening ports and stops forwards; forwards are opened
  by your action and end when unused. `cmd`/`ctrl`-click a localhost link
  in a terminal to open it in a new browser tab of the workspace; document
  links ask before making a new forward. The desktop app can also browse
  other web addresses. The new-tab button's menu chooses terminal,
  browser and other enabled pane types.

- **System Monitor** shows live CPU, memory, swap, per-GPU utilization
  and memory, temperatures, power, network throughput, disk activity and
  mounted disks for Linux and macOS machines. Hover or click its status
  bar item, or hold `cmd` (`ctrl`/Meta elsewhere) while hovering a machine
  in the sidebar. **Task Manager** has searchable, sortable process trees
  and flat lists, process details, and actions to terminate, force kill,
  pause or resume a process; it can also open as a pane or tab.

- Program windows use a GPU-backed display where a Linux machine has
  Xwayland and an accessible GPU, so OpenGL and Vulkan programs such as
  Isaac Sim can render on it; other machines keep Xvfb. **Follow
  CUDA_VISIBLE_DEVICES**, off by default, lets programs on machines with
  several NVIDIA GPUs show their windows from the GPU their launch
  command selects.

- Workspaces, tabs and splits come back after a machine or its terminal
  service restarts, with shells in their directories. Claude Code and
  Codex resume the directory's latest conversation in their panes;
  other programs return to shells. Recovery works with several browsers
  open and when the app was closed during the restart.

- Closing panes, tabs and workspaces acts at once with **Undo Close**
  (`cmd+z` in the desktop app on macOS), keeping their programs running
  until the undo time expires. **Settings → Panes and Tabs → Undo close
  for** adjusts it from 3 to 120 seconds (5 by default). Unsaved edits
  still ask before closing; quitting the desktop app lists the files
  with **Show**, **Save All**, **Don't Save** and **Cancel**.

- **Pin Tab** keeps a tab first and protects it from middle-click,
  **Close Other Tabs** and **Close Tabs to the Right**. Drag a whole tab
  onto another tab's pane to combine them into a split; resting on a tab
  while dragging shows it. Panes and panels dropped on the tab bar's
  empty space open in a new tab. **Go Back** and **Go Forward**
  (`cmd+[` and `cmd+]` in the desktop app on macOS) revisit focused panes.

- Select several machines, workspaces or tabs with `cmd`/`ctrl`-click or
  Shift to reorder, move, close, enable or disable them together. Their
  lists, pane headers, agent inbox and transfer panels work from the
  keyboard, including rename and context menus; dragging near the
  sidebar's edge scrolls to rows out of view. **Close Other Workspaces**
  and the tab-closing commands act on groups with one undo.

- Workspace dialogs check the folder on the machine while you type,
  explain invalid folders and resolve `~` and relative paths before
  saving. A folder is optional for a new workspace; without one, new
  terminals start in the focused terminal's directory.

- Terminals shown recently stay attached in the background, so switching
  tabs returns to their current output and remembered scroll position.
  Switching tabs keeps full-screen programs at their size. **Settings →
  Performance** controls how many terminals stay attached, shows app and
  server resource use and counts the terminals shown or kept. The cursor is a
  thin bar by default, with adjustable **Cursor thickness**, and input
  method composition no longer triggers app shortcuts.

- New SSH terminals let programs recognize that the clipboard is remote,
  so selecting in Codex copies through the terminal automatically; long
  mouse selections also copy without an extra prompt. Agent turns already
  seen stay seen after restarting the app, avoiding repeated completion
  notifications.

- Code in editors, diffs and previews is colored in about 125 languages,
  including Makefiles, TOML, Dockerfiles and scripts without extensions.
  Markdown previews render tables, task lists and formulas and open
  relative file links. Editors can scroll beyond the last line and no
  longer flag ordinary Chinese punctuation as confusable characters.

- Settings, menus and the command palette have searchable choices,
  highlighted matches and keyboard navigation through long lists;
  settings pages fit narrow windows with a page picker. **Color theme**
  chooses the interface's accent from blue, VS Code blue, teal, violet,
  rose, amber and graphite, with consistent controls and text sizes.
  **Customize Status Bar** or its right-click menu shows or hides widgets,
  kept per browser; hovering uploads, downloads or AI usage shows their
  panel or a compact summary.

- VS Code keeps its own keyboard shortcuts: `cmd+w` closes an editor,
  then the pane when no editor remains. **Give the Keyboard Back**
  (`ctrl+b` on macOS, `ctrl+alt+shift+b` elsewhere) returns focus to the
  pane header; **Open in VS Code** from there returns to the pane focused
  before it.

- Desktop app on macOS: the window buttons sit inside the sidebar or tab
  header, with no separate title bar. Their placement follows interface
  size, zoom and full-screen changes.

## [0.4.0] - 2026-11-16

- **Breaking:** herdr is no longer used or shipped. Each machine's
  terminals now live in a terminal core of herdr-ide's own (herdr-core),
  which the binary carries for Linux and macOS on amd64 and arm64 and
  installs on a machine the first time its terminals are shown; the
  browser emulates every terminal itself with Ghostty's terminal library
  (WebGL, Canvas 2D without it). Programs keep running when the browser
  closes or the core stops. Terminals, workspaces and tabs of herdr
  sessions are not carried over (they keep running in herdr); herdr's
  saved SSH machines, browser preferences and the desktop app's shortcut
  settings are imported once (see "Migrating from versions that used
  herdr" in the deployment guide). **Manage herdr**, **Restart herdr…**
  and the `herdr` subcommand are gone; a machine's menu has
  **Troubleshooting** ▸ **Start Terminal Service**, **Restart Terminal
  Service…** and **Stop Terminal Service…**. The `--local-session` and
  `--remote-session` flags are removed. Which coding agent runs in a
  terminal and whether it works, waits or is done is still recognized
  with herdr's rules.

- **Breaking:** the `ctrl+b` prefix chords are gone. `ctrl+b` and every
  key that is not a default reach the program in the terminal; the
  commands are in the menus, context menus, pane headers and the command
  palette (`cmd+shift+p` on macOS, `ctrl+shift+p` on Windows and Linux in
  the desktop app, `cmd+k` in a browser on macOS). Chords can be bound
  again. In the desktop app `cmd+w` closes the focused pane, not the tab,
  and closes a workspace that has no tab left; the app also gets the keys
  of Terminal.app, iTerm, Chrome and VS Code on macOS (`cmd+1`…`cmd+9`,
  `cmd+shift+w`, `cmd+alt+arrows`, `ctrl+tab`…) and safe `ctrl+shift`,
  `ctrl+tab` and `alt+digit` keys elsewhere. Held keys repeat opening,
  closing and stepping commands.

- **Add Machine…**, **Rename Machine** and **Remove Machine…** in the
  sidebar's menus. Right-click the sidebar's free space (or use the
  command palette) to add an SSH machine: pick a host of your
  `~/.ssh/config` from the list or type any ssh destination OpenSSH
  accepts, and a label; a password or host key is asked for in a
  terminal, and the machine appears and connects without restarting.
  Targets holding whitespace, control or shell characters (`$`, `;`,
  `|`…) are refused; such a machine already saved is listed in error,
  never connected, and can be renamed or removed. Rename a machine in
  place by a double click; machines can be reordered by dragging.

- An uploads panel for pasted and dropped files, opened from the status
  bar: each upload's progress, speed and time left, **Cancel** for running
  and waiting uploads (a cancelled upload leaves nothing on the machine),
  and the history of the last 50 finished uploads in this browser, which
  can be previewed or have their path copied.

- With the theme set to **System**, the panes stayed dark after switching
  from **Dark** in the desktop app (and did not follow a later change of the
  system's theme) while the rest of the UI turned light.

- Disabled machines are folded in the sidebar; open one, or use its menu,
  to enable it.

- Closing a tab or a pane no longer asks when each of its terminals only
  has a shell waiting at its prompt; otherwise it asks and names the
  programs that would end, also when they are not agents (`vim`, a build,
  `ssh`).

- Formulas: rest the pointer on a LaTeX formula in a pane (`$…$`,
  `$$…$$`, `\(…\)`, `\[…\]`, also as agents' markdown renderers print
  them, without some backslashes) to see it typeset by KaTeX in a
  popover, with a button that copies its source. The popover stays while
  the pointer moves towards it across the rows of other formulas. KaTeX
  loads the first time a formula is shown; **Settings → Terminal →
  Formula preview** turns it off.

- Program windows: a machine that is disabled, removed or disconnected no
  longer leaves its display's error (or its windows) in the status bar;
  the settings show its display as not connected. A display error can be
  dismissed; it shows again only after the display recovered and failed
  anew.

- Settings and keyboard shortcuts are kept by the core in two JSON files
  that can also be edited by hand, the same in every browser and the
  desktop app. **Settings** is laid out as VS Code's: search, a scope
  bar for the user's settings and each machine's own (a machine's menu
  has **Machine Settings…**), a reset menu per setting, and a
  **Keyboard Shortcuts** page that records, removes and resets keys and
  names conflicts. New terminal settings: font (picked from the
  monospace fonts installed, with a preview), line height, cursor style
  and blink, scrollback (up to 100,000 lines), copy on select, bell, bold
  as bright, and color schemes per theme (Dracula, Nord, Solarized, One,
  Gruvbox, Tomorrow…) with your own colors on top. The desktop app's
  `--desktop-*-key` flags are replaced by keybindings.

- Notification sounds, system notifications and the Dock/taskbar badge
  each have their own switch under **Settings → Notifications**.

- The desktop app runs on Windows (x64 setup) and Linux (AppImage and
  deb, x64 and arm64) as well as macOS. On Windows it reaches SSH
  machines with keys from the ssh agent; the local machine needs Linux
  or macOS.

- Desktop app: **Zoom In**, **Zoom Out** and **Reset Zoom** (`cmd+=`,
  `cmd+-`, `cmd+0`; `ctrl` on Windows and Linux) zoom the interface, also
  from dialogs and VS Code, and are kept as a setting. Menu items carry
  the commands' names and keys and are disabled when they cannot run;
  the menus add **Add Machine…**, **Go to Agent Needing Attention** and
  full screen, and the **Window** menu is macOS's.

- Desktop app on macOS: **Settings → Terminal → Permissions** shows
  whether terminals and the app have Full Disk Access, opens System
  Settings, shows herdr-core in Finder to add it, and says what to restart
  afterwards (**Restart Terminal Service…** or **Quit and Reopen…**). The
  command palette has **Open Full Disk Access Settings…**.

- VS Code is a pane like a terminal instead of a side panel: **Open in
  VS Code** (pane header, pane menu, command palette, `cmd+j` in the
  desktop app) opens a folder as a tab of the workspace or selects its
  VS Code pane; changes and Git Graph open beside the pane they come
  from, and a `path:line` clicked in a terminal opens in the workspace's
  VS Code pane, else beside the terminal; media opens in a preview pane.
  VS Code panes split, move, maximize and survive restarts without
  reloading. **Send to Agent** goes to an agent of the VS Code pane's own
  workspace. VS Code is shown with VSCodium's logo. The
  `layout.panelPosition` setting is dropped.

- Downloads: right-click in a pane to download the path under the
  pointer, or **Download files…** to choose several files and folders of
  the pane's directory; VS Code's explorer gets **Download (folders as
  zip)**. Folders arrive as zip archives streamed from the machine. A
  downloads panel in the status bar shows each download's progress, speed
  and result, and cancels or repeats it. In the desktop app, code-server's
  own **Download…** of folders and of files over 32 MB works (it failed
  silently).

- Find: `cmd+f` (`ctrl+shift+f` on Windows and Linux, so `ctrl+f` stays
  with the program) or **Find…** in a pane's menu finds text in the
  pane's scrollback, highlights every match on screen and shows "n of
  N"; Enter and Shift+Enter step to older and newer matches.

- Workspaces: **Edit Workspace…** changes a workspace's name and folder
  (without a folder, new tabs start in the focused pane's); a workspace
  without a name of its own is shown with its folder's name. Move a pane
  to another workspace of its machine by dropping it on the workspace in
  the sidebar or with **Move to Workspace** (also into a new one). Tabs
  the user has not named show their number, and agents are named by
  workspace and tab ("website · 2") in the inbox, palette and
  notifications.

- Layout: drag the sidebar's edge to resize it; split handles are easier
  to grab and a double click shares the space equally; tabs, workspaces,
  pane titles and machines rename in place by a double click; a middle
  click closes a tab; rows have a ⋯ menu; pane buttons are larger and
  shown on the focused or pointed pane, moving into a menu when the
  header is narrow; status bar panels have a close button. The command
  palette ranks word starts first and leaves out what cannot run.

- The machines a browser or the desktop app showed are shown again when
  it reopens, each once it is connected.

## [0.3.0] - 2026-11-08

### Added

- **Manage herdr** and the new **Restart herdr…** work for SSH machines:
  start, stop or restart a machine's herdr server from its context menu,
  without an ssh terminal. A machine that rebooted stays *degraded* because
  its herdr server is gone and **Retry** only reconnects the agent; its
  status block now offers **Manage herdr** to start the server again.

- Program windows that keep changing (a simulator, a rotating 3D plot) are
  sent as video: H.264 through NVENC on NVIDIA GPUs or VA-API on Intel and
  AMD GPUs, else VP8 on the CPU, decoded in the browser with WebCodecs; once
  a window settles it is sent again as an exact picture. On by default
  (`gui-video`, also per machine in the settings). The core brings the
  encoder for linux/amd64 and linux/arm64 machines and pushes it to them;
  without WebCodecs (plain HTTP on a LAN) or when encoding fails, windows
  are sent as pictures. Measured with the MuJoCo viewer: 58 frames per
  second at 1.7 Mbit/s, against 29 pictures at 30 Mbit/s before, and 58
  instead of 8 on a 10 Mbit/s link.
- Program windows: `#stats` at the end of a program window's address shows
  frame statistics: what the machine spent capturing and encoding, the
  frames and bytes the browser received and how long it took to decode and
  draw them, and the time from capture to the picture being drawn.
- Desktop app: drag folders from Finder onto the sidebar or the app's Dock
  icon to create a workspace for each on the local machine. A drop on the
  Dock icon also launches the app, and the workspaces appear once the local
  machine is connected.
- Files dragged onto a pane are pasted as their paths. Files not on the
  pane's machine are uploaded into the pane's directory there first, under
  their own names (`-1`, `-2`… when taken; nothing is replaced); in the
  desktop app, files dropped on a pane of the local machine are pasted where
  they are. The pane shows what a drop does while files are over it.
  Before, only pasting files uploaded them, and a file dropped on the page
  replaced it in a browser.
- Right-clicking a pane opens a menu to copy the selection, paste, and
  preview, open in VS Code or copy the path (or URL) under the pointer or
  selected, also in programs that report the mouse such as Claude Code
  (programs no longer get the right button). Without a selection of the
  page, Copy (and ⌘/Ctrl+C) copies what the pane's program copied from its
  own selection. Before, the desktop app showed no menu at all.
- Every pane of a split tab has its own buttons in its header: program
  windows, VS Code, changes, Git Graph, split right / down, zoom and close,
  acting on that pane. The toolbar above the panes is shown only for a lone
  pane, as its header. Nothing is drawn over a pane's terminal any more.
- Setting **Programs copying to the clipboard** (terminal section):
  automatic, ask or off.
- Right-click a machine in the sidebar to disable or enable it (a disabled
  machine also has an **Enable** button). The choice is saved by herdr-ide
  (`machines.json` beside its settings) over herdr's saved machines and
  applies at once; disabling a connected machine asks first and keeps its
  panes running in herdr.
- Desktop app: `cmd+,` and **Settings…** in the app menu open the settings,
  `cmd+n` (File → New Workspace) creates a workspace, and `cmd+j` (View →
  Show or Hide VS Code) hides the VS Code panel or shows the last one again,
  also from inside VS Code (`desktop-settings-key`,
  `desktop-new-workspace-key`, `desktop-toggle-code-key`, changeable under
  Settings → Shortcuts; VS Code keeps its own `cmd+,` and `cmd+n`). The
  Tab menu is now the File menu.
- `make desktop-install` builds the macOS app and installs it into
  `/Applications`, quitting and reopening a running copy.

### Changed

- Program windows are captured through shared memory and encoded on
  several cores: a 1706×960 window takes about 4 ms to capture and encode
  as JPEG instead of 15–17 ms. How much a window may have on its way follows
  the connection (about twice what it delivers in a round trip) instead of
  three frames. The MuJoCo viewer's pictures are drawn at 48 whole windows
  per second instead of 29, 36 ms instead of 46 ms after capture; on a link
  they fill, they arrive as before.
- A program's copy (OSC 52) goes on the clipboard at once when it follows
  your own key or click in a pane within 10 s, such as selecting text in
  Claude Code, with a short toast saying what was copied; other copies, or
  ones the browser refuses, still wait for the toast's **Copy** button.
  Before, every copy needed that click.
- Pasted files' paths reach the pane as a paste instead of typed text, the
  way a terminal delivers dropped files.
- A tab is shown when it is pressed, not when the click is released, and a
  drag (of a tab, workspace or pane) starts only after the pointer moved on
  the screen. In macOS full screen the menu bar sliding down moved the page
  under the pointer, so clicking a tab often started reordering it instead.
- Clicking "Display on … failed" in the status bar shows the error, how it
  is retried, and buttons to copy it or open the settings; before, the error
  was only in a tooltip.

### Fixed

- Machines no longer stay *degraded* on slow or congested links: herdr
  drops an API connection whose request has not arrived within 5 s, and the
  core now sends the request with the stream instead of after the agent's
  reply, which could queue behind pane surfaces and program windows.
- **Retry** on a *degraded* machine reconnects it; before, it did nothing
  while the agent stayed connected. Read-only browsers cannot retry, and a
  session younger than 5 s is kept.
- After the network changed or the computer slept, a machine reconnects
  without waiting a minute for the old ssh connection: the core tells an
  ssh control master whose connection stopped answering to take no new
  sessions, so the next connection opens a new one.
- The panes of a machine that reconnects (after a network loss, or when it
  is enabled again) show again within seconds, instead of after the
  surface's reconnect backoff of up to 16 s.
- Stopping herdr's server on a machine no longer leaves its virtual
  display (Xvfb) running for six hours: the display lasts while the server
  runs, programs use it or the core is connected, and ends a minute after.
- Moving the window to a display with another pixel density (for example
  from a Retina screen to a 1x external monitor) no longer changes the
  terminal text's size: the cell is measured again for the new display.
- Selecting text by dragging is smooth, also while the drag scrolls past a
  pane's edge: only rows whose highlight changed are painted, scrolled rows
  are copied on the canvas instead of painted again, text is painted about
  three times faster, and scrolling past the edge keeps its speed (and
  speeds up while held) however long herdr takes to answer.
- The desktop app's title bar follows the UI's theme: a dark UI on a light
  macOS no longer has a white title bar.
- A path or URL wrapped over several rows, by the terminal or by a program
  such as Claude Code, is one link: ⌘/Ctrl+click opened only the part on
  the row under the pointer.

## [0.2.0] - 2026-11-01

### Changed

- Panes are drawn from the cell grid herdr renders through its endpoint
  protocol (generation 1, on herdr's client socket) instead of one
  `herdr terminal session` and one xterm.js terminal per pane. herdr encodes
  keys and mouse events for each pane's modes (application cursor keys,
  kitty keyboard protocol, mouse reporting), sends focus events, and
  answers programs' color queries with the UI theme's colors; OSC 52 from
  programs offers a **Copy** button for 5 s (pane output never writes the
  clipboard by itself) and the bell flashes the pane area. Selections stay inside their pane. Pane headers sit on the top
  border herdr draws. Requires herdr 0.9.5 or newer on every machine.
- One browser tab uses the session at a time, like a KVM console: another
  tab can take it over and the previous one says so. This replaces the
  control/observe arbitration of panes between browsers. A read-only
  browser never takes the session from a writable one.

### Added

- Each tab has one toolbar above its panes, a single row however many panes
  it has, with the focused pane's title and folder and buttons for program
  windows, VS Code, the repository's changes, Git Graph, split, zoom and
  close. Its title renames the pane, it has the pane's menu and drags the
  pane. Pane headers no longer carry buttons, and a lone pane, which has no
  border row since panes are drawn from herdr's grid, no longer gets a
  header that shows on hover. In narrow workspaces the toolbar drops the
  folder, the title and less used buttons instead of overflowing.
- Desktop app: `cmd+t` opens a tab and `cmd+w` closes the current tab after
  asking (`ctrl+shift+t` / `ctrl+shift+w` on other systems). While VS Code
  has focus, both keys stay VS Code's (`cmd+w` closes the editor). Keys
  follow the keyboard layout's characters, so `cmd+z` on AZERTY stays undo.
  They are core settings (`--desktop-new-tab-key`, `--desktop-close-tab-key`),
  recorded or removed under **Settings → Shortcuts**, and shown in the new
  **Tab** menu. Browsers are unchanged.
- Release archives for Linux/macOS on amd64/arm64 include herdr 0.9.5
  (verified at build time against pinned SHA-256 digests) with its license
  and dependency notices. The local machine uses it when no herdr is
  installed; it keeps herdr's usual configuration, sessions and machines.
  SSH machines still use their own herdr.
- `herdr-ide herdr [args]` runs the included herdr with the arguments and
  environment unchanged.
- **Manage herdr** (context menu of the local machine): start, stop and
  restart the local herdr server, and check for and install herdr updates for
  the application's copy of herdr through herdr's own updater, without a
  terminal. The server is never started automatically; local herdr
  installations of the user's are not updated.
- **Update herdr** for SSH machines (context menu, and a hint when a
  machine's herdr is older than the local one) runs herdr's own
  `herdr --remote` in a terminal, where herdr asks before installing its
  version there or replacing a running server.
- Terminal-pane app icon shared by the desktop and browser, with editable
  SVG sources, small-size artwork and a multi-resolution macOS ICNS for
  the app and DMG; regenerate with `make desktop-icons`.
- macOS Electron packaging: `make desktop-app` and `make desktop-dmg`
  produce an ad-hoc signed `.app` and a drag-to-Applications DMG for arm64
  or x64. The sandboxed desktop shell owns its bundled core, preserves the
  web UI and supports internal program/VS Code windows and external links.
  The app includes the bundled herdr and its notices. GitHub releases attach
  arm64 and x64 DMGs, covered by `SHA256SUMS` and build provenance like the
  archives; CI no longer uploads DMGs from `main`.
- `--parent-stdio` reports core readiness as JSON and stops on parent-pipe
  EOF; `make dev-desktop` uses the isolated development session and instance.
- Ignored `.worktrees/` directory for branch workspaces.
- **Terminal font weight** setting (regular or medium; medium comes close to
  Ghostty's `font-thicken`).
- **Notification sounds**: the browser plays a chime when an agent needs
  input and another when it finishes (not while its pane is on screen in a
  focused window), as herdr does in its own client. On by default with
  **Silent agents** (`droid` by default) in the new Notifications section of
  the settings. With several browsers open, only the one used most recently
  plays them. The sounds are synthesized; the desktop app's main window
  allows them without a prior click.

### Changed

- Terminals draw with JetBrains Mono 2.304, shipped in the UI (SIL Open Font
  License, listed in `licenses.md`), instead of the first monospace font a
  system happens to have (often SF Mono or Menlo), and rows are a little
  taller. The dark terminal palette is now GitHub Dark Default: brighter text
  and colors made for its background; black and dim text were nearly
  invisible before.

### Fixed

- The **Authenticate…** and **Update herdr** terminals could end before
  showing the command's last output (for example ssh's final error): the
  core now forwards what is left in the terminal before closing it.
- `make it` no longer leaves workspaces in the isolated `herdr-ide-it`
  session, where herdr restored them (each with a shell) on every later run:
  the test closes the workspaces it creates and deletes the session before
  and after the run.

## [0.1.0] - 2026-10-31

### Added

- Program windows: windows of programs on remote Linux machines (matplotlib,
  MuJoCo, …) open in browser windows, one per program window, with mouse and
  keyboard. New panes get a virtual display; Xvfb is fetched in user space
  with `apt-get download` when missing; VirtualGL renders OpenGL on the GPU
  (`vglrun`, or every program with `--gui-gpu=all`). Settings `--gui` and
  `--gui-gpu`, also per remote machine in the settings dialog, which shows
  each machine's display state. Panes opened before can be caught up
  ("Enable in open panes", or the palette for the focused pane): shells at
  their prompt get the variables typed in.
- Core settings can be defined per machine: the settings file keeps
  per-machine values, `PUT /api/settings` takes `machine`.
- A page loaded before the core was replaced offers to reload.
- `--remote-session`: use an isolated herdr session on remote machines
  (development and tests).
- Web IDE for herdr: workspaces, tabs and split layouts from herdr's socket
  API; one xterm.js terminal per pane fed by herdr terminal-session streams;
  herdr-compatible prefix keymap and command palette.
- Multiple machines from herdr's saved SSH machines, through a static agent
  (linux/macOS, amd64/arm64) uploaded automatically and multiplexed over one
  ssh session; interactive ssh authentication in the browser.
- Control/observe arbitration of panes across several browsers.
- VS Code panels via code-server per machine with Git Graph and a bridge
  extension (open files at a line, diffs, Git Graph, send code to agents).
- Preview of images, GIFs, video, audio, PDF, text and directories from
  terminal paths; uploads of pasted and dropped files.
- Agent inbox, notifications and starting agents from the palette.
- Air-gapped installs: `fetch-assets`, `--seed-dir`, `--offline`, mirror URL
  templates, pinned SHA-256 digests.
- Guardrails: loopback default, proxy secret, Host/Origin checks, herdr API
  allowlist, read-only mode, CSP, audit log.
- Reclamation of remote resources: code-server idle stop, ownership and
  orphan reaping, retention of uploads, logs and old versions; `--instance`.
- English and Simplified Chinese UI.
- Settings dialog (`prefix ,`) rendered from setting definitions: language,
  light/dark/system theme (VS Code panels follow it), interface and terminal
  font sizes, VS Code panel beside or below the terminals, Option as Meta,
  and core settings saved on the core host (`/api/settings`, flags lock them).
- code-server installation methods (`--code-server-install`): uploaded by the
  core, downloaded by each machine (verified), or an existing install
  (`--code-server-path`), with fallback to uploading.
- Dragging panes by their header to swap them, place them beside another pane
  or move them to another or a new tab; renaming panes, tabs and workspaces
  in place.
- In-app dialogs for creating workspaces (folder completion on the machine,
  optional name) and for confirming closes, instead of the browser's
  `prompt()` and `confirm()`.
- Dragging tabs along the tab bar and workspaces along their machine's list
  in the sidebar to reorder them (`tab.move`, `workspace.move`).
- Context menus on pane headers, tabs and workspaces with their commands and
  key bindings, usable from the keyboard; read-only mode keeps the browser's
  menu.
- Tabs that do not fit continue on more rows instead of scrolling the tab
  bar, so every tab stays visible and can be dragged anywhere; long labels
  are cut with an ellipsis.
- Selections longer than a pane: holding a selection drag above or below
  the pane scrolls herdr's scrollback (`pane.scroll`) and extends the
  selection; copying copies the whole range, read from herdr
  (`pane.selection.read`).
- Project tooling: one-step rename with state migration, repository checks,
  pane input contract tests (browser and herdr key encodings), reproducible
  builds, third-party notices, CI, release workflow with
  checksums and build provenance (from a public repository), Dependabot.

### Fixed

- A finished agent opened by hand (not from the inbox) stayed marked as
  pending: the pane focused in the UI is now focused in herdr when it is done.
- The VS Code panel showed "Not Found" when a code-server whose installation
  had moved (after a rename) still listened on the socket: such a process is
  replaced, the rename migration stops the old code-server first, and the
  core stops the local machine's code-server when it exits.
- Tabs were shown sorted by `Tab.number`, which herdr keeps with a tab when
  it moves; tabs and workspaces now follow herdr's order, and `prefix 1..9`
  picks tabs by position. A new tab created from another workspace's menu no
  longer takes the cwd of a pane elsewhere.

### Changed

- Pane header actions use icons with larger targets and stay visible; read-only
  mode hides actions it would refuse; the VS Code loading page follows the UI
  language and theme.
- Renamed from webherdr to herdr-ide: binaries, Go module, `~/.herdr-ide`,
  `HERDR_IDE_*` variables and the `herdr-ide.herdr-ide-bridge` extension.
  Existing installs migrate on first start: machines move `~/.webherdr` to
  `~/.herdr-ide`, browsers move their stored preferences, code-server drops
  the old bridge extension and the core removes the old download cache.

### Security

- code-server's port proxy (`/m/<machine>/code/proxy/<port>/`) is disabled
  and refused by the core: it served any service listening on a machine,
  including another user's on a shared machine, with the UI's origin, where
  its scripts could type into every pane.
- Pages are served with `Referrer-Policy: same-origin` instead of
  `no-referrer`, so same-origin POSTs carry their Origin (requests from other
  sites still get no referrer).
