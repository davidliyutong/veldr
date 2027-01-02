# veldr

English | [简体中文](README.zh-CN.md)

A desktop-first, multi-machine, agent-native IDE: the terminals, coding agents and files of your local and remote machines in one app. A hub you run yourself, inside the desktop app or headless on a server, reaches the machines over ssh; desktop apps and phones reach the hub end-to-end encrypted. Terminals live on their machines and keep running when the app closes.

![A workstation and GPU server in one window: Claude Code waiting in the agent inbox, with an agent chat and terminal in split panes and a GPU monitor](docs/images/overview.png)

## Features

- **Terminals.** Desktop and phone use Ghostty with WebGL, kitty keyboard input, mouse, IME, scrollback, find and OSC 52 copy ([26](docs/features/26-web-terminals.md)).
  When you reconnect to a running terminal on the built-in service, its screen and input modes return even if the program has been quiet.
- **Workspaces, tabs and splits.** Devices share workspaces, tabs and split arrangements. Each desktop remembers its own machine, workspace, active tab, focused pane and divider positions. Drag, split, pin or move a tab into a window of its own. Panels show at the right or in a dock under the panes ([04](docs/features/04-layout-and-keyboard.md)), and a panel's tabs (Git's History, the vault's Presets) drag out into sections stacked one below another ([52](docs/features/52-ui-components.md#panels)).
  A detached window only shows its tab: closing it returns the whole tab to the main window and closes nothing.
  Editors and working-tree diffs share edits and undo across windows. If another device closes an editor, you can still edit and save its draft on this device.
- **Keyboard.** The few default shortcuts leave nearly every key to the terminal, and every key can be rebound or unbound. After a chord's first key a strip lists the keys that can follow ([04](docs/features/04-layout-and-keyboard.md)). Scrolling over a panel button follows the tool swipe direction within its group.
- **Undo.** Closing panes, tabs and workspaces, moving tabs, trashing files and archiving chats happen at once with an Undo, a closed terminal's programs still running while it can be undone; ⌘Z (Ctrl+Z) outside terminals, editors and text fields takes back the newest, and Undo History lists the rest ([04](docs/features/04-layout-and-keyboard.md)).
- **Notification history.** Toasts and requests stay under the status bar's bell once they go, the bell counting those you did not see; an Undo still possible can be taken from there ([52](docs/features/52-ui-components.md#feedback)).
- **Terminals that outlive the app.** Each terminal lives in a small process on its machine, so programs keep running while the app, the hub or the machine's node stops or upgrades ([21](docs/features/21-terminal-core.md)). After a machine restarts, its tabs come back as shells in their directories, and you can resume the last confirmed agent session or choose another ([33](docs/features/33-workspace-restore.md)). Restart Program rechecks the terminal before ending the old process. If a launch is interrupted, inspect the machine’s Other Terminals list before retrying. A notice identifies panes restored with a new shell. The built-in service records an explicit close before ending a kept program so an interrupted shutdown does not reopen it. You can check terminal and chat host occupancy in **Settings › Machines**. Existing external terminal services keep running until you [switch after their programs finish](docs/deployment.md#switching-an-idle-legacy-terminal-service).
- **Multi-machine.** Add any host of `~/.ssh/config` or any ssh target: one ssh connection per machine, nothing to install beforehand and no network port opened there ([02](docs/features/02-multi-machine-transport.md)). Switching machines in the SSH sign-in dialog clears the previous answer. Cluster nodes sharing one home directory stay separate machines ([40](docs/features/40-shared-homes.md)).
- **Agent-native.** An inbox of the agents that wait for you or finished, on every machine, with notifications; Claude Code, Codex, Antigravity, Gemini, OpenCode, Pi and more are detected in terminals, with their sessions' context usage ([07](docs/features/07-agent-native-workflow.md), [35](docs/features/35-agent-native-view.md)).
- **Chats.** A tab can be a chat with Claude Code, Codex, Antigravity, Kimi Code or Grok running headless on any machine: Markdown with formulas and diagrams, permissions and questions answered in cards, images and files, queued messages, side chats, fork, rewind and switching agents. After a standalone handover, the original chat stays read-only across windows and on mobile. Exporting several chats together preserves Unicode names and numbers duplicate filenames. A session moves between a terminal and a chat either way ([37](docs/features/37-agent-chats.md)). Pi text chats require Full mode and the machine's full access switch. Their sessions stay separate from terminal sessions. Stopping the terminal service leaves independently started chats running. A pending chat host upgrade resumes automatically once all chats are idle. If delivery is unconfirmed, reopening the chat in the same window keeps the warning with the unchanged in-memory draft. Check the conversation and queue before retrying.
- **Hand to Agent.** Right-click a file, folder, terminal, Git change, commit, process or selected text to hand it to a chat or a terminal's coding agent, where it waits at the prompt for you to send; or gather such things from any panel in the context basket and hand them over together ([07](docs/features/07-agent-native-workflow.md#handing-work-to-agents)).
- **@ mentions.** Type `@` in a chat or a commit message to name a file, a machine or a terminal, whose screen comes in as text ([52](docs/features/52-ui-components.md#lists-dropdowns-and-fields)).
- **Terminal history.** Opt in per machine and each terminal shows its earlier output above the new shell after the terminal core restarts ([36](docs/features/36-terminal-history.md)).
- **VS Code.** This optional plugin opens [VS Code](docs/features/05-vscode-panes.md) beside your terminals. The hub can install code-server on each machine without internet access on that machine. Turning off VS Code or restarting plugins releases code-server. Unless another hub has a VS Code connection open on the same node, code-server stops and processes in its integrated terminals end.
- **Program windows.** Windows of programs on remote Linux machines (matplotlib, MuJoCo, Isaac Sim) open in app windows, drawn on the machine's GPU where there is one and streamed only while you look at them ([14](docs/features/14-gui-windows.md)).
- **Quick Look.** ⌘/Ctrl-click a path in a terminal to preview images, video, audio, PDFs, code or Markdown beside it, shown anew when a build writes the file again ([06](docs/features/06-quick-look-and-files.md)).
- **Files to and from machines.** Paste or drop files into a pane to upload them; drag a file from one machine onto another machine's terminal or file explorer, or cut it and paste it there, to copy it across; download any path, folders as zip archives; follow them all from the status bar ([06](docs/features/06-quick-look-and-files.md), [52](docs/features/52-ui-components.md#drops-and-cut-and-paste)). When selected items share a name, the explorer lets you choose one or keep both before uploading. After a cut and paste, skipped and incomplete items stay on the explorer clipboard for another attempt.
- **`veldr` in every terminal.** `veldr FILE` in a terminal the app started opens the file in your window's editor, as VS Code's `code FILE` does, and `veldr FOLDER` opens the folder as a workspace ([49](docs/features/49-terminal-command.md)).
- **Formulas.** Rest the pointer on a LaTeX formula an agent printed to see it typeset and copy its source ([19](docs/features/19-formulas-in-panes.md)).
- **File explorer.** A tree of the machine's files that follows the focused terminal, and an editor that checks for changes before saving ([28](docs/features/28-file-explorer.md)). Double-click a folder to enter it, or click the current folder in the address bar to type a path. Back and Forward revisit folders. Right-click a terminal to open its folder or start a workspace there. The tree and filename search use the same `files.exclude` patterns. Filename and text search each have a button beside the query to include files ignored by `.gitignore`. Turn Markdown preview on or off in Plugins or the file settings. Both controls keep unsaved changes in the same editor. If the desktop reports that a paired hub cannot check edits, update the hub and reconnect before saving. If an older node cannot check file contents or staged file permissions, reconnect the machine before saving again. If a file save is unconfirmed, keep the editor open while reconnecting. It checks the saved bytes and keeps subsequent edits.
  Rename or move a file in this app and your edits follow it. If another device moves or deletes it, saving restores your draft at the original path. If another file appears during creation, the editor reports a conflict. If the folder is gone, choose Save As to keep the draft elsewhere.
- **Git.** VS Code's Source Control and Git Graph without VS Code, for the focused pane's repository on any machine ([31](docs/features/31-git.md)). If the editor verifies a staged save after a lost reply, check the working tree before committing or unstaging.
- **Project search.** Find text in a folder on any machine, as VS Code's search view does ([41](docs/features/41-project-search.md)).
- **Project statistics.** Choose a machine and folder to count saved files and lines by language. The desktop receives summaries without source text ([54](docs/features/54-project-statistics.md)).
- **LaTeX Studio.** TeX and BibTeX files open with LaTeX Studio when it is the only matching panel. If several panels match, choose one or stay in the editor. Use the file menu to set a default per extension on this device. Navigate sections, preview a formula and insert citations from multiple bibliographies, optionally including unsaved edits. In a BibTeX file, look up a DOI or arXiv ID and review the entry before appending it. With isolated system pdfTeX, confirm a one-time build of your unsaved sources. Include saved PNG, JPEG or PDF figures with explicit relative paths such as `\includegraphics{figures/plot.png}`. From an included chapter, choose the main document to rebuild the project with your current edits, or compile the chapter separately. Editing or replacing an included file disables line jumps once detected. Compile again to restore navigation ([55](docs/features/55-latex-studio.md)). In a narrow window, use Show source and Show LaTeX Studio to keep the PDF open while you edit.
- **Browser and port forwards.** Browser tabs show a machine's `localhost` services through port forwards made when you open them, and can reach hosts you name through a machine's network, with Web Apps pinned in the sidebar and separate identity profiles ([32](docs/features/32-browser-and-ports.md), [45](docs/features/45-web-apps.md)).
- **System monitor and task manager.** CPU, memory, GPUs, network, disks and a process tree of each machine ([34](docs/features/34-system-monitor.md)).
- **Whiteboard.** Excalidraw boards in tabs, kept by the hub as you draw ([51](docs/features/51-whiteboard.md)). Every window shows a board live and one window draws at a time: another window of the same app takes over by drawing, and another device draws once the board loses focus in the drawing window, or takes over with **Draw Here**. Closing panes or windows and quitting ask nothing about boards, unless the hub has not stored strokes while it is out of reach or cannot store them; meanwhile the board is view only. If another window changes the linked workspaces, review the refreshed selection before trying again.
- **Database viewer.** Optional plugin: tables and rows of PostgreSQL, MySQL and MongoDB connections and of SQLite files on any machine, read-only until you turn editing on. MySQL editing requires a transactional storage engine ([50](docs/features/50-database-viewer.md)). Switching SQLite files resets editing to read-only. Refreshing the page or turning editing off cancels pending delete confirmations. All four engines detect concurrent changes in letter case. SQL generated columns stay read-only. MongoDB replica sets use transactions for batch deletes. Standalone MongoDB can report a partial deletion if another writer changes a document during the operation.
- **Variable vault.** API keys encrypted under your passphrase on the hub's computer, read by coding agents through an MCP server with your approval or injected into new terminals and chats ([30](docs/features/30-variable-vault.md)); it can also remember an SSH machine's password ([02](docs/features/02-multi-machine-transport.md)).
- **AI usage.** Check subscription limits and estimated API costs. The hub updates prices from LiteLLM daily. Settings › Model Pricing shows when the table was fetched and how its last check went, fetches it on demand and adds model rates. Costs are unknown offline or before the first successful download. Missing prices can be filled later. Changes leave recorded costs intact, including in the chat status bar. Turning off pricing also removes table-supplied context limits ([29](docs/features/29-ai-usage.md), [57](docs/features/57-model-pricing.md)).
- **Layout inspection.** A trusted launcher can request [layout access](docs/reference.md#local-layout-inspection) for up to a minute. Check the workspace and hub before sharing. You can stop at any time. Plugin status, frame timing and a single screenshot each require separate consent. Check the whole window before sharing a screenshot. With the built-in hub you can also share visible terminal and chat status and whether editors have unsaved changes. You decide separately whether to let the launcher show the sidebar once or change one named plugin setting for the app or current machine.
- **Diagnostics.** Review a filtered report in Output before copying it or saving a compressed file. Log messages are excluded by default. You can inspect anonymous action sequences, check compile and scan timings and compare observed pricing versions ([56](docs/features/56-diagnostic-evidence.md)).
- **AI providers.** One list of every way the app reaches a model (API endpoints, the coding agents signed in on the machines, local models), chosen per purpose ([44](docs/features/44-ai-providers.md)). After changing an endpoint or API key, refresh its models to see the new list. If another window changed the same entry, review the refreshed settings before saving again.
- **AI assistant.** The built-in assistant writes commit messages, reviews diffs, explains and translates selected text, completes code inline and supports voice dictation. Each task except dictation may name a backup model, used when its own cannot be used or fails ([43](docs/features/43-ai-assistant.md)).
- **Agent collaboration (optional).** Install Agent Collaboration in Settings, then turn it on for a workspace. Chats started there get an MCP server to message one another and work with the workspace's terminals and the desktop app's browser tabs, with approvals you control, and shared Git-versioned agent configuration that never touches `$HOME` ([47](docs/features/47-agent-collab.md), [48](docs/features/48-agent-browser-cdp.md)).
- **Plugins.** Terminal history is part of Terminals. The installer includes the [core plugins](spec/plugin-distribution.json). You can turn off the built-in AI assistant. Install optional features such as Chat and VS Code separately. Use **Settings › Plugin management** to switch installed plugins on or off, usually immediately. [Install a ZIP](docs/deployment.md#installing-plugins) or open **Plugin marketplace** to browse the [official catalog](https://veldr.app/plugins), bundled packages and your own folders. Filter by installation status. Select multiple plugins to install them with their missing dependencies or uninstall them together. The hub prevents disabling or removing a plugin while others need it. Uninstalling a plugin keeps its settings in the file. They take effect again when you reinstall it. Open **Details** to update or uninstall it, check the version and signing key, see where it runs and track each node’s sync status. The app verifies official updates automatically and stops loading revoked plugins. Unsigned packages require a second confirmation. You can export any preinstalled ZIP plugin and [develop a replacement on its own](CONTRIBUTING.md#developing-a-shipped-plugin). Install once on the hub. It sends only the machine code needed by enabled plugins to each node, including nodes that reconnect later. A plugin marked for restart keeps its current state until you confirm **Restart Plugins**, including pending removals and updates. The dialog tells you whether the restart affects the local or remote hub. When plugins will be disabled or removed, it also counts the panes in this window that will become unavailable. Plugin connections on all devices briefly drop and reconnect. Ordinary terminals keep running.
- **Settings.** One searchable settings tab (language, themes, density, contrast and motion, terminal font and colors, notifications, every shortcut), with values per machine, kept in JSON files on the hub's host that you can also edit by hand ([13](docs/features/13-settings-and-appearance.md)). Machine settings check for concurrent changes before saving. If a text field changes elsewhere while you type, you can keep your edit or use the latest value. Earlier changes in a batch stay saved. You can clear leftover settings for removed machines.
- **Remote access.** Connect a desktop or phone to a [published hub](docs/features/46-remote-mode.md). Every paired device has full access to the hub and its machines. [Revoke devices](docs/deployment.md#remote-mode-hublink) you no longer trust.
- **Mobile PWA.** On a phone: what waits for you first, chats as the desktop app draws them, an agent CLI's terminal read as a chat, and the desktop's terminals with a key bar; phones paired through your Cloud get end-to-end encrypted lock-screen notifications when an agent waits or finishes ([53](docs/features/53-mobile-pwa.md)). The phone checks pending approvals again after reconnecting. If it detects missing chat updates, the inbox shows a warning and offers a refresh. After a disconnect, check unknown outcomes on the phone. The phone drops unsent requests and removes a prompt from review once the chat host confirms acceptance. Tabs sharing one browser database coordinate confirmed retries. After seven days, check the result on the hub. The phone discards saved retry details the next time it accesses the record. If a retry was interrupted, check the result on the hub before acting again. Terminal input is never resent automatically or saved for replay after a reload. If Cloud pairing is interrupted, check the device lists on both the hub and the Cloud before pairing again.
- **Cloud Portal.** The Cloud you host has a portal for your account, its sessions, paired devices and Hubs, and for the Cloud's users and settings, arranged as the desktop app's settings in a wide window and as the Mobile PWA in a narrow one ([52](docs/features/52-ui-components.md#the-cloud-portal)).

## Screenshots

Click a screenshot to see it at full size.

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/vscode.png"><img src="docs/images/vscode.png" width="100%" alt="The fixed nanoGPT project with train.py open in a VS Code pane"></a>
      <br><b>VS Code beside the terminals.</b> An agent's <code>path:line</code> can open in VS Code on the machine where the pane runs; the pane header opens its folder, its diff or Git Graph.
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/windows.png"><img src="docs/images/windows.png" width="100%" alt="A fixed two-source interference plot from the GPU server, composed over the terminal that started it"></a>
      <br><b>Program windows.</b> A matplotlib window on a remote Linux machine opens in a dedicated app window, with mouse and keyboard.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/quicklook.png"><img src="docs/images/quicklook.png" width="100%" alt="A training loss curve previewed from the file explorer"></a>
      <br><b>Quick Look.</b> Preview images, video, audio, PDFs, code, Markdown or directories without leaving the workspace.
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/chat.png"><img src="docs/images/chat.png" width="100%" alt="A training review with a diff and a file-change permission request in an agent chat"></a>
      <br><b>Chats.</b> Headless agents stream Markdown, formulas, tool results and diffs into the same layout as the terminals, with permissions answered in cards.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/files.png"><img src="docs/images/files.png" width="100%" alt="The nanoGPT file tree beside train.py in the editor"></a>
      <br><b>File explorer.</b> Follow the focused terminal's directory and edit code with conflict-safe saves.
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/git.png"><img src="docs/images/git.png" width="100%" alt="Source Control beside a fixed commit graph and a train.py diff"></a>
      <br><b>Git.</b> Source Control, a branch and tag graph, and Monaco diffs work without VS Code.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/monitor.png"><img src="docs/images/monitor.png" width="100%" alt="CPU, memory, two GPUs, network, disk and training processes on the GPU server"></a>
      <br><b>System monitor and task manager.</b> Live machine resources and a searchable process tree share a pane.
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/settings.png"><img src="docs/images/settings.png" width="100%" alt="The appearance settings with color themes and the plugin and keyboard navigation"></a>
      <br><b>Settings.</b> Search settings, choose appearance and themes, and configure plugins and keybindings.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/security.png"><img src="docs/images/security.png" width="100%" alt="Remote access settings and paired devices"></a>
      <br><b>Remote access.</b> Publish the hub over SSH, WSS or a Cloud you host, pair devices and revoke them in Settings.
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/browser.png"><img src="docs/images/browser.png" width="100%" alt="The remote training dashboard in a browser pane with its port-forward list"></a>
      <br><b>Browser and port forwards.</b> Open a machine's localhost service through a loopback forward and inspect its listening and forwarded ports.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/search.png"><img src="docs/images/search.png" width="100%" alt="learning_rate results in Python files beside the matched source"></a>
      <br><b>Project search.</b> Search with filters and open a match in the editor.
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/vault.png"><img src="docs/images/vault.png" width="100%" alt="The unlocked variable vault with three demonstration variables and no values shown"></a>
      <br><b>Variable vault.</b> Keep encrypted variables with per-machine access while their values stay hidden.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/usage.png"><img src="docs/images/usage.png" width="100%" alt="Fixed Claude, Codex, Kimi Code and Grok usage with daily cost charts"></a>
      <br><b>AI usage.</b> Compare subscription windows, resets, balances and API-equivalent spend across providers and machines.
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/terminal-history.png"><img src="docs/images/terminal-history.png" width="100%" alt="Two restored terminals with their saved training and GPU output"></a>
      <br><b>Terminal history.</b> Restored workspaces keep their split layout and show saved output above each new shell.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/latex.png"><img src="docs/images/latex.png" width="100%" alt="Formula preview, section navigation and bibliography controls for the active document"></a>
      <br><b>LaTeX Studio.</b> Preview a selected expression and jump to a section in the source.
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/statistics.png"><img src="docs/images/statistics.png" width="100%" alt="Files and lines by language in a Python training project"></a>
      <br><b>Project statistics.</b> Count files, code, comments and blank lines on the selected machine.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/formula.png"><img src="docs/images/formula.png" width="100%" alt="A learning-rate formula in a terminal with its KaTeX popover"></a>
      <br><b>Formulas.</b> Rest the pointer on a LaTeX formula in a terminal to see it typeset and copy its source.
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/desktop.png"><img src="docs/images/desktop.png" width="100%" alt="The isolated desktop app showing a terminal, the file explorer and train.py"></a>
      <br><b>Desktop app.</b> The same workspaces and features run in the Electron shell with an in-process hub.
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <a href="docs/images/diagnostics.png"><img src="docs/images/diagnostics.png" width="70%" alt="Preview of a diagnostic report with log messages excluded"></a>
      <br>Review diagnostics. Check the report before copying and include log messages only when needed.
    </td>
  </tr>
</table>

The Mobile PWA on a phone, paired with the same hub:

<table>
  <tr>
    <td width="25%" valign="top">
      <a href="docs/images/mobile-home.png"><img src="docs/images/mobile-home.png" width="100%" alt="The phone's home list: a chat's permission with Approve and Deny and Claude Code waiting, above the workspaces' chats, agents and terminals"></a>
      <br><b>What needs you</b> first, a permission answered from its row, then what is open in each workspace.
    </td>
    <td width="25%" valign="top">
      <a href="docs/images/mobile-preview.png"><img src="docs/images/mobile-preview.png" width="100%" alt="Claude Code's preview: its transcript as a chat, with the bar that types into its terminal"></a>
      <br><b>An agent CLI's preview:</b> its transcript read as a chat, with a bar that types into the CLI.
    </td>
    <td width="25%" valign="top">
      <a href="docs/images/mobile-terminal.png"><img src="docs/images/mobile-terminal.png" width="100%" alt="Claude Code asking for a permission in its terminal, with the key bar"></a>
      <br><b>The terminal and its keys</b> when the agent waits for an answer there.
    </td>
    <td width="25%" valign="top">
      <a href="docs/images/mobile-chat.png"><img src="docs/images/mobile-chat.png" width="100%" alt="The training review chat with a diff, a formula and a permission card"></a>
      <br><b>A chat</b> as the desktop app draws it, its permission answered in a card.
    </td>
  </tr>
</table>

## Quick start

Download the [desktop app](#desktop-app) for macOS, Windows or Linux from [GitHub Releases](https://github.com/davidliyutong/veldr/releases); it brings its own hub. Add machines with **Add Machine…** in the sidebar: any host your OpenSSH client reaches.

To run a headless hub on an always-on Linux or macOS host, install the CLI into `~/.local/bin` (verified against the release's `SHA256SUMS`) and start it:

```bash
curl -fsSL https://veldr.app/cli/install.sh | sh
veldr
```

The [single executable](docs/features/42-typescript-backend.md) includes the runtime for the hub, machine service and bundled plugins. You can copy it to another machine of the same platform without installing Node.js or Bun. Use an executable home directory with room for the verified first-start cache.

`veldr update` moves it to the latest release. It opens no TCP port: desktop apps reach it over SSH, and [Remote access](#remote-access) says how to publish it otherwise. Pair a device in **Settings › Remote Access › Pair a Device**, which shows a one-time code and its QR code; a desktop app with an SSH login to the hub's host can also pair over SSH (`veldr pair`). On a phone, open the Mobile PWA you host ([deployment](docs/deployment.md#self-hosting-cloud--mobile-pwa-on-cloudflare)) and pair it the same way.

To build from source you need Bun 1.4.5, Node.js 22.12+ and pnpm (`corepack enable`):

```bash
make deps && make build
dist/packages/veldr-$(scripts/platform.sh)/veldr --agent-dir dist/release
```

`make build` puts every platform's archive in `dist/release/`; without `--agent-dir` a hub built here serves only machines of its own platform. All flags are in [docs/reference.md](docs/reference.md).

## Download from GitHub Releases

Each release on [GitHub Releases](https://github.com/davidliyutong/veldr/releases) has the command line for Linux and macOS, the desktop app for macOS, Windows and Linux, and a `SHA256SUMS` file covering all of them:

| System | Command line (hub and machine side) | Desktop app |
| --- | --- | --- |
| macOS, Apple Silicon | `veldr-darwin-arm64.tar.gz` | `veldr-<version>-mac-arm64.dmg` or `.zip` |
| macOS, Intel | `veldr-darwin-amd64.tar.gz` | `veldr-<version>-mac-x64.dmg` or `.zip` |
| Linux x86-64 | `veldr-linux-amd64.tar.gz` | `veldr-<version>-linux-amd64.deb`, `veldr-<version>-linux-x86_64.AppImage` |
| Linux ARM64 | `veldr-linux-arm64.tar.gz` | `veldr-<version>-linux-arm64.deb`, `veldr-<version>-linux-arm64.AppImage` |
| Linux with musl (Alpine) | `veldr-linux-amd64-musl.tar.gz`, `veldr-linux-arm64-musl.tar.gz` | – |
| Windows x64 | – (the hub runs inside the desktop app) | `veldr-<version>-win-x64.exe` |
| Windows ARM64 | – (the hub runs inside the desktop app) | `veldr-<version>-win-arm64.exe` |

To install the command line by hand, check the archive against `SHA256SUMS` and run the executable inside it:

```bash
name=veldr-linux-amd64        # your archive's name without .tar.gz
base=https://github.com/davidliyutong/veldr/releases/latest/download
curl -fL -O "$base/$name.tar.gz" -O "$base/SHA256SUMS"
sha256sum -c --ignore-missing SHA256SUMS    # macOS: shasum -a 256 -c --ignore-missing SHA256SUMS
tar -xzf "$name.tar.gz"
"./$name/veldr"
```

- For a particular release, replace `latest/download` with `download/<tag>`.
- On macOS, Gatekeeper refuses an executable from an archive a browser downloaded: download it with `curl` as above, or run `xattr -d com.apple.quarantine "$name.tar.gz"` before extracting it.
- Musl builds need `libstdc++` and `libgcc` (Alpine: `apk add libstdc++ libgcc`).
- [Update the hub and clients together](docs/deployment.md#upgrading). Machines take the new build when the hub next connects. Ordinary terminal sessions survive the update.

## Desktop app

An unreadable pairing or Web App configuration leaves stored sessions intact. Keep the desktop app and its built-in hub together when upgrading or restoring. If a refresh fails, Settings keeps the list and your draft visible and pauses saving until it can reload. If another window changes Web Apps while you edit, reload and review your changes before saving. If profile cleanup is interrupted, local sign-in data may remain. The desktop app does not retry an old removal against a replacement folder.

The desktop app (Electron, for macOS, Windows and Linux) has a built-in hub that opens no port until you publish it in **Settings › Remote Access**, and it connects to remote hubs too. The built-in hub keeps its state in `~/.veldr/`, as `veldr` run without `--instance` does, so only one of the two runs on a computer at a time. When it starts it tells you of a newer release, and after you agree it downloads the installer, checks it and opens it.

- **macOS:** drag the app from the DMG to Applications. If macOS says it cannot check the app for malicious software, Control-click the app and choose **Open** (on macOS 15 and later: **Open Anyway** under System Settings → Privacy & Security). For terminals to open Desktop, Documents, Downloads or external disks, grant Full Disk Access under **Settings › Terminal** (Accessibility too, for programs that control other apps); a build signed ad hoc needs the grant again after each update.
- **Windows:** run the x64 or ARM64 setup; at SmartScreen choose **More info** → **Run anyway**. The app reaches SSH machines only (no local terminals), through Windows' OpenSSH Client, and cannot sign in with a password there: accept each host key once with `Push-Location "$env:USERPROFILE\.veldr"; ssh -F ssh_config <target>; Pop-Location` (the app keeps its own known hosts, apart from yours) and load your key into the ssh agent (`ssh-add`). On Windows ARM64 the bundled local AI runtime awaits an upstream `veldr-ai-runtime` package.
- **Linux:** `sudo apt install ./veldr-<version>-linux-amd64.deb`; on Ubuntu 24.04 and later use the deb, since Chromium's sandbox cannot start in the AppImage there. The AppImage needs `chmod +x` and FUSE 2 (`libfuse2`, `libfuse2t64` on Ubuntu 24.04).

To build the app for the system you are on:

```bash
make desktop-app                 # the unpacked app in dist/desktop/
make desktop-dist                # this system's installers
make desktop-install             # macOS: the .app, copied into /Applications
```

Paths, signing and isolated development: [docs/deployment.md](docs/deployment.md#desktop-app).

## Remote access

Open **Settings › Remote Access** to publish a hub over SSH, WSS or a [self-hosted Cloud](docs/deployment.md#self-hosting-cloud--mobile-pwa-on-cloudflare). TCP is off by default. Use a direct pairing code or choose a published hub from the Cloud directory. A phone can also scan a Cloud QR code.

For a [server without inbound SSH or a display](docs/deployment.md#pair-a-headless-hub-through-cloud), sign in and publish at its console, then run `veldr pair --cloud`. Choose **+ › Cloud** on desktop or **Hubs** on mobile. Compare both fingerprints and approve on both screens. Cloud entries try trusted WSS before WebRTC. Direct entries remain independent.

**Before upgrading**, revoke any device that should no longer control the hub. Every device that stays paired, including phones and former viewers, gets full access. Update the hub and clients together. Existing pairings carry over. See the [upgrade guide](docs/deployment.md#upgrading) and [security model](SECURITY.md).

## Air-gapped networks

Machines need no internet access: the hub brings them over ssh what they cannot download themselves (their build, code-server and its extensions, the Agent SDK of Claude Code's chats), and every download is verified by its digest. AI usage reads subscription limits from machines with internet access. With `--offline`, the hub disables machine build downloads, skips limit and service status checks, marks cached limits as stale and still calculates costs from session logs. If the hub's host is offline too, run `veldr fetch-assets DIR` on a connected computer, carry `DIR` over and start the hub with `--offline --seed-dir DIR`; for machines of another platform than the hub's, add `--agent-dir` with a directory holding the release's `SHA256SUMS` and their archives. Details in [docs/deployment.md](docs/deployment.md#air-gapped-networks).

## Documentation

- [docs/reference.md](docs/reference.md) – flags, shortcuts, environment, files
- [docs/deployment.md](docs/deployment.md) – headless hubs, remote mode, self-hosting the Cloud and the Mobile PWA, air-gapped installs, remote resources, services
- [cloud/README.md](cloud/README.md) and [mobile/README.md](mobile/README.md) – the Cloud's variables and secrets, the Mobile PWA on other static hosts
- [docs/architecture.md](docs/architecture.md) – components and protocols
- [docs/features/](docs/features/README.md) – one design document per feature, with the alternatives considered
- [SECURITY.md](SECURITY.md) – threat model and reporting

## Development

Use `make guide` to see the tests affected by local changes. `make playground` serves synthetic UI samples on loopback. `make playground PLAYGROUND_ARGS=--check` checks them in Chromium. The [Playground inspector](docs/reference.md#synthetic-command-inspection) can focus, expand and capture a synthetic command in a separate browser.

```bash
make dev-desktop   # desktop app from source (hot-reloaded UI, auto-restarting dev hub)
make dev-hub       # compiled headless hub with --instance dev
make check test    # before sending a PR
```

See [CONTRIBUTING.md](CONTRIBUTING.md); coding agents start with [AGENTS.md](AGENTS.md).

## Contributing

Issues and pull requests are welcome, in English or Chinese. Please read [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md) first.

## License

[MIT](LICENSE). Third-party licenses: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) (the hub's Bun runtime and npm packages) and `/licenses.md` served by the desktop app (the web UI bundle, with Ghostty's terminal library (MIT), KaTeX and the JetBrains Mono font). The hub embeds [herdr-core](https://github.com/herdrdev/herdr-core) (Apache-2.0) for machines; release archives carry its license and notices in `licenses/herdr-core/`. The machine side carries herdr's agent detection rules (Apache-2.0, [licenses/herdr-detect/](licenses/herdr-detect/)), and the hub the video encoder for Linux machines (FFmpeg, LGPL-2.1, with libvpx, libva and libdrm; [licenses/encoder/](licenses/encoder/)). code-server and Git Graph retain their own licenses and are downloaded at runtime. Git Graph restricts derivative distribution and does not clearly grant general redistribution of the original; it is excluded from public release packages.
