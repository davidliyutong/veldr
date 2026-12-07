# veldr

English | [简体中文](README.zh-CN.md)

A desktop-first, multi-machine, agent-native IDE with a terminal core of its own (speaking [herdr-core](https://github.com/herdrdev/herdr-core)'s protocol): the workspaces and terminals of local and remote machines in one app, with isolated VS Code (code-server) panes one click away and remote headless hubs reached over encrypted hublink.

![A workstation and GPU server in one window: Claude Code waiting in the agent inbox, with an agent chat and terminal in split panes and a GPU monitor](docs/images/overview.png)

## Features

- **Hardware-accelerated terminals.** Ghostty's terminal library, compiled to WebAssembly, emulates each terminal; WebGL draws it. Keys are encoded for the program in the pane (kitty keyboard protocol included), with mouse, IME, scrollback and OSC 52 copy.
- **Workspaces, tabs and splits.** A layout document kept on each machine, shared across desktop windows and connected remote clients. Drag, rename, pin, split and reorder with the mouse, or detach a tab into its own standalone window and dock it back without interrupting it; right-click anything for its commands. A pinned tab stays first and `cmd+w` does not close it. Closing has an Undo that brings the same programs back, still running; closing several tabs or workspaces from a menu is held (the item says how many terminals end), and anything that would end an agent at work asks first. Hold Cmd (Alt on Windows and Linux) and swipe left or right, back and forth, to pick a tab, or up and down over the left sidebar to pick a workspace, or above them an agent of its Agents section, and release the key to show it (an agent's finished turn is then marked read); the direction of either swipe can be reversed in Settings › Panes and Tabs.
- **Keys left to the programs.** The few default keys take almost nothing from the terminals; `ctrl+b` moves the keyboard from an editor to its pane header and back, and stays the program's (tmux) in a terminal. Every key can be rebound or unbound, chords included.
- **Terminal core included.** Each terminal lives in a small process of its own on its machine, installed the first time the machine's terminals are shown; machines need nothing installed and no internet. Programs keep running when the desktop app, the hub or the machine's agent stops or is upgraded. herdr-core, the terminal core of earlier releases, stays usable as a fallback (Settings → machine → Terminal service) until a future release removes it.
- **Workspaces come back.** After a machine restarts, its tabs return as shells in their directories, and Claude Code, Codex and Antigravity resume the session each ran (`claude --resume <id>`, `codex resume <id>`, `agy --resume <id>`) once the machine confirms it, else the directory's latest conversation ([33](docs/features/33-workspace-restore.md)).
- **Multi-machine.** Add any host of `~/.ssh/config` or any ssh target. One ssh connection per machine runs a small static agent that multiplexes everything; nothing listens on the machines. Cluster nodes sharing one home directory (NFS) stay separate machines, each with its own sockets, terminal core and files ([40](docs/features/40-shared-homes.md)).
- **Agent-native.** An inbox of agents that are blocked or done on every machine, with notifications and sounds. Each machine detects Claude Code, Codex, Antigravity, Gemini, OpenCode and more, whether they work, wait or finished, and which session Claude Code, Codex and Antigravity run (from the files the agent's own process holds open, else by when it started; where that leaves several, you choose it in the terminal's preview), showing live context usage in the status bar ([35](docs/features/35-agent-native-view.md)).
- **Chats.** A tab can be a chat with Claude Code, Codex, Antigravity (ACP), Kimi Code or Grok running headless on any machine: streamed text (Markdown with formulas and Mermaid diagrams), permissions, questions and plans answered in cards, per-provider model filtering and start model (a fixed model or the last one chosen), effort and mode per chat (full access only where the machine allows it), images, recursive `@` files and a file picker, Markdown composer editing and preview, earlier prompts recalled with ↑/↓, a minimap of your messages and the agent's replies, per-message queuing with withdraw and explicit steer/interrupt, side chats (`/btw`: a question forked into a chat of its own beside a running turn, which it never enters), session fork, rewind and switch-agent handoff, background task and subagent controls, and click-to-compact context usage and cost. A chat host on each machine keeps chats across disconnects within limits you set and stops idle agents; chats count in the agent inbox. A session moves between a terminal and a chat either way ([37](docs/features/37-agent-chats.md)).
- **Terminal history.** Opt in per machine (terminal output can hold secrets) and the machine keeps bounded snapshots of its terminals' output; after its terminal core restarts, each terminal shows its old output above the new shell ([36](docs/features/36-terminal-history.md)).
- **VS Code on demand.** code-server per machine, installed from the hub host without internet on the machines, as a pane beside the terminals; terminal `path:line` links open in the file explorer's preview editor by default, or in VS Code when `files.openLinks` is set to `vscode`. Each machine's workbench runs in an isolated native `WebContentsView` with its own origin and storage partition ([05](docs/features/05-vscode-panes.md)).
- **Program windows.** Windows of programs on remote Linux machines (matplotlib, MuJoCo, Isaac Sim) open in dedicated app windows, drawn on the GPU where there is one (the one chosen per machine or per pane, with GPUs blocked or windows paused for now) and streamed as video while they change, and only while they are seen. A compatible GUI helper supports bidirectional text clipboard sync and Chinese IME. A toolbar sends key combinations the computer would keep, opens a virtual keyboard, and collapses a window: the program goes on and the window can be shown again from the app.
- **Quick Look.** ⌘/Ctrl-click or right-click a path in a terminal to preview images, video, audio, PDFs, code (about 125 languages) or Markdown (Mermaid diagrams included) beside it; a folder opens in the File Explorer's tree. Previews follow their files: a PDF a LaTeX or Typst build writes again, or a plot regenerated, is shown anew once written, the PDF at the page you were reading, and a preview shown again comes from a cache instead of the machine ([06](docs/features/06-quick-look-and-files.md)).
- **`veldr` in every terminal.** The terminals the app starts on any machine find `veldr` first in `PATH`; `veldr open FILE` (or just `veldr FILE`, relative to the shell's directory, `-g FILE:LINE` for a place) opens it in the editor of your window, as VS Code's `code FILE` does, and a folder in the file explorer ([49](docs/features/49-terminal-command.md)).
- **Formulas.** Rest the pointer on a LaTeX formula an agent printed to see it typeset and copy its source.
- **Find.** ⌘F (Ctrl+Shift+F elsewhere) finds text in a pane's output, scrollback included.
- **Files to and from machines.** Paste or drop files into a pane to upload them and paste their paths; download any path, folders as zip archives. The status bar shows the transfers' progress; in the desktop app a finished download is shown in Finder (File Explorer, the file manager) or opened from its row or its menu.
- **Remote mode and several users at once.** Run a headless hub (`veldr serve`) on any always-on Linux or macOS host, or publish the desktop app's built-in one, and connect paired desktop apps (over SSH or WSS) and the Mobile PWA (over direct WSS or an optional self-hostable Cloud Worker `cloud.xxx.yy` + same-site static PWA `mobile.xxx.yy` over WebRTC) with end-to-end Noise IK hublink — no TCP listener and no hardcoded Cloud URL by default. Devices pair with a one-time pairing code or a Cloud QR session the hub's administrator approves after comparing fingerprints. Phones paired through the Cloud get end-to-end encrypted lock-screen notifications when an agent waits for a decision (in a pane or not, such as a chat an agent started for a collaboration) or one in a pane finishes, muted tabs and workspaces aside, also when the app is left open behind another app or the phone is locked, and of a coding agent CLI in a terminal no desktop window shows (the hub watches its machine itself while a phone needs it); what happened while the app was on screen and still waits is told once it is not ([53](docs/features/53-mobile-pwa.md#notifications)). On a phone a chat looks as it does in the desktop app (Markdown, tool calls, permission and question cards), loading its latest messages and earlier ones as you scroll ([53](docs/features/53-mobile-pwa.md#sync)). A coding agent CLI in a terminal opens on a phone as its preview: the conversation read from its transcript, drawn as a chat, with a bar that types your message into the CLI; when the agent waits for an answer in the terminal the preview folds onto it and its keys, and comes back once the agent goes on ([53](docs/features/53-mobile-pwa.md#the-agents-preview)). A terminal on a phone is the desktop app's terminal (every color, mode and key), at the size the desktop gave it in readable text, the view following the cursor, zoomed with two fingers, or fitted to the phone with one tap and given back after; a key bar over the keyboard has Esc, Tab, held Ctrl, Alt and Shift, repeating arrows and pages of control keys, navigation, symbols and an agent's answers ([53](docs/features/53-mobile-pwa.md#terminals)). The phone's home list puts what waits for you first (a permission answered from its row) above the chats, agents and terminals open in your panes, with the rest one menu away; reading it starts no terminal service on a machine, which shows as having no open sessions until one runs; it is the desktop app's design at a finger's size, in light or dark, edge to edge and above the keyboard, the back gesture leaving one page at a time ([53](docs/features/53-mobile-pwa.md#screens)). Its rows are selected together from a row's actions (held, or its "⋯"), to mark finished turns seen, archive chats, stop agents or end terminals at once, each guarded as in the desktop app ([53](docs/features/53-mobile-pwa.md#selecting-rows)). Paired clients share terminals, layouts and chats, and what each user and device class may do comes from tag-based grants in the hub's database (every user has full access until grants say otherwise); a user hears of the machines, chats, agents and windows its grants let it see, and of nothing else.
- **Plugins and the right sidebar.** Features that come as plugins add panels, panes, commands and status bar items; each can be turned off in Settings › Plugins, and right-rail panel icons can be reordered by dragging or hidden locally; hold Cmd (Alt on Windows and Linux) and swipe up or down, back and forth, to pick one from a list and release the key to show it (with a tick of the trackpad on macOS).
- **File explorer.** A tree of the machine's files that follows the focused terminal, with a whole-project filename filter (regular expressions included); drag rows onto a terminal to paste their paths or onto a chat to attach them; an editor with Markdown Preview/Split/Source modes whose saves never overwrite a change made on the machine; and a Scratchpad tab for quick notes, kept until you save them where you choose ([28](docs/features/28-file-explorer.md)). Right-click an open file's tab, its pane's header or the picture, video or PDF itself to download it, copy its path or relative path, reveal it or rename it; renames, moves and Move to Trash run at once and can be undone, and an open editor follows its file when it moves.
- **Browser.** Native `WebContentsView` tabs show a machine's `localhost` service through an auto or manual port forward, managed from the **Port Forwards** panel, which lists the machine's forwarded and listening ports with their programs, forwards or opens one with a press and says why a forward failed, with lazy HTTP/HTTPS protocol probing, detached DevTools, Web Apps pinned in the sidebar with their sites' icons, and isolated identity profiles; forwards are made only when you open them, and those you keep until stopped come back after a restart ([32](docs/features/32-browser-and-ports.md), [45](docs/features/45-web-apps.md)).
- **Git.** VS Code's Source Control and Git Graph without VS Code, for the focused pane's repository on any machine: stage changes and selected ranges, compare images and PDFs version by version, commit, branch, pull and push ([31](docs/features/31-git.md)).
- **System monitor and task manager.** CPU, memory, GPUs, network and disks of each machine, hardware temperatures and fan speeds, and a process tree with guarded signals, also to several processes selected together ([34](docs/features/34-system-monitor.md)).
- **Project search.** A Search panel finds text in the files of a folder on any machine, as VS Code's search view: match case, whole word, regular expressions, include and exclude globs; a click opens the match. ripgrep where the machine has it, a bounded search of its own otherwise ([41](docs/features/41-project-search.md)).
- **Database viewer.** Optional plugin (off by default) for tables and rows of PostgreSQL, MySQL and MongoDB connections, whose passwords stay encrypted on the hub's computer, and of SQLite files on any machine, read-only until you turn editing on; filter, sort and page through rows, edit one at a time without overwriting a change made meanwhile, and select several to copy them (as TSV, JSON or INSERT statements) or delete them together in one transaction. A SQLite file opened in the editor is recognized by its header and opens in the viewer with one click ([50](docs/features/50-database-viewer.md)).
- **Variable vault.** API keys encrypted under your passphrase on the hub's computer, organized into groups and reusable presets: read by coding agents on every machine through an MCP server (allowed per machine or approved with your passphrase, Touch ID, Windows Hello or a WebAuthn credential), or injected opt-in into new terminals and chats of linked workspaces while unlocked ([30](docs/features/30-variable-vault.md)). It can also remember an SSH machine's password or key passphrase and sign in with it ([02](docs/features/02-multi-machine-transport.md#saved-sign-in-secrets)).
- **AI usage.** What the AI subscriptions signed in on your machines have left (Claude, Codex, Grok, Antigravity, Kimi Code, DeepSeek) with value-weighted multi-account merging and alerts, the local logs' cost at API prices, and what the focused coding agent session has cost so far ([29](docs/features/29-ai-usage.md)).
- **AI providers.** One list in Settings › AI Providers of every way the app reaches a model: OpenAI, Anthropic and any OpenAI-compatible endpoint (several of each, keys kept on the hub host and never shown again), the coding agents signed in on the machines, and local models; each feature's purposes (chats with each agent, every AI assistant task) choose provider and model with one picker, and the models an entry shows are the same everywhere ([44](docs/features/44-ai-providers.md)).
- **AI assistant.** Optional plugin (off by default) for Git commit descriptions from staged changes in the format, language and context size you choose (Conventional Commits, your own instructions, optionally following the branch's recent commits), hunk-by-hunk and batch diff review that goes on while you look elsewhere, with a cache you can see and clear (kept when a change is staged or moved), each explanation naming the provider and model that wrote it, explaining or translating text selected in editors, terminals and chats (from their context menus), translating whole chat messages, inline completion on local or API models with tuning and statistics, voice dictation into terminals, chats and editors that keeps listening until you end it, adding each sentence where the cursor is (push-to-talk on any key, Option/Alt held by default or tapped twice, polish that learns your habits, undo) with statistics, and long-term usage statistics ([43](docs/features/43-ai-assistant.md)).
- **Agent collaboration.** Per-workspace opt-in (default off) MCP interconnect for Claude Code, Codex, Antigravity, Kimi Code and Grok, which every chat started in such a workspace gets as an MCP server of its session, with 30 workspace-scoped tools, strict `(session, object, action)` approvals, messages delivered into the agents' work by priority (normal when idle, priority at the next step, urgent at once; waited for or not, with an outbox), and Git-backed managed config (`skills`, `agents`, `rules`, `MCP`) activated atomically on nodes into chat sessions only without touching `$HOME`, and edited as plain files in the app's editor, where a save makes a version. Each chat's header says whether its agent has the collaboration server (and why not) and lists the agents and terminals it reaches, and a chat started before its workspace's switch was on is enabled from there (its agent starts again with the server); a workspace's collaboration is stopped or deleted from the panel, several at once, and the hub makes a version of the managed config as a file is saved, whether or not the panel is open ([47](docs/features/47-agent-collab.md)).
- **Settings.** Language (English, Chinese), themes, terminal font and colors, notifications and every shortcut, in one searchable tab laid out as VS Code's, which each client opens beside its terminals without changing the layout other clients see. Its pages are grouped in six areas, from General & Appearance to System & Maintenance; the search also finds what pages list (trusted folders, users, devices…), shows matching titles first and says where each result is, and a setting a panel's button overrides in this browser says so, with a way back. A machine can keep values of its own, shown with the same controls; Machine Differences lists them side by side, to give a value to other machines or go back to yours. Kept on the hub's host in two JSON files you can also edit by hand ([13](docs/features/13-settings-and-appearance.md)). On macOS and Windows 11 the window can be glass, the desktop showing through it blurred.

## Screenshots

Click a screenshot to see it at full size.

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/vscode.png"><img src="docs/images/vscode.png" width="100%" alt="The fixed nanoGPT project with train.py open in a VS Code pane"></a>
      <br><b>VS Code beside the terminals.</b> Open an agent's <code>path:line</code> in VS Code on the machine where the pane runs (when <code>files.openLinks</code> is <code>vscode</code>); the pane header opens its folder, its diff or Git Graph.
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
      <a href="docs/images/security.png"><img src="docs/images/security.png" width="100%" alt="Remote access settings: users and tag-based grants"></a>
      <br><b>Remote access.</b> Publish the hub over SSH, WSS or optional self-hosted Cloud, pair devices with a one-time code or Cloud QR code, and manage paired devices, users and tag-based grants directly in Settings.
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
      <a href="docs/images/formula.png"><img src="docs/images/formula.png" width="100%" alt="A learning-rate formula in a terminal with its KaTeX popover"></a>
      <br><b>Formulas.</b> Rest the pointer on a LaTeX formula in a terminal to see it typeset and copy its source.
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/desktop.png"><img src="docs/images/desktop.png" width="100%" alt="The isolated desktop app showing a terminal, the file explorer and train.py"></a>
      <br><b>Desktop app.</b> The same workspaces and features run in the Electron shell with an in-process hub.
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

Download the [Desktop app](#desktop-app) from [GitHub Releases](https://github.com/davidliyutong/veldr/releases) to start right away on macOS, Windows or Linux.

To run a headless hub on an always-on Linux or macOS host (listening by default only on `<run>/client.sock`, mode `0600`, for paired desktop apps over SSH), install the CLI (`~/.local/bin/veldr`, verified against the release's `SHA256SUMS`):

```bash
curl -fsSL https://veldr.app/cli/install.sh | sh
veldr
```

Or build from source:

- an OpenSSH client with working access to the machines you want to use (this host needs none);
- to build: Bun 1.4.5 (the hub, its machine side and the build's tools), Node.js 22.12+ and pnpm (`corepack enable` picks the pinned version).

```bash
make deps && make build
cd dist/packages/veldr-$(scripts/platform.sh)
./veldr
```

Or extract the matching archive from `dist/release/` and run `./veldr`; to download a release by hand, see [Download from GitHub Releases](#download-from-github-releases). Add SSH machines with **Add Machine…** in the sidebar. A hub from GitHub Releases has each machine download its platform's build. One built here serves machines of its own platform only, unless you build the others too (`TARGETS="linux/amd64 linux/arm64 …" make build`, its own among them) and start it with `--agent-dir dist/release`.

Pair a desktop app or the Mobile PWA with a one-time code: **Settings › Remote Access › Pair a Device** shows the code and a QR code of its pairing text, which the device scans or pastes; a desktop app with an SSH login to the hub's host can also pair over SSH (`veldr pair`). See [Remote access](#remote-access). The status bar opens the command palette and the list of shortcuts. All flags are listed in [docs/reference.md](docs/reference.md).

## Download from GitHub Releases

Each release on [GitHub Releases](https://github.com/davidliyutong/veldr/releases) has the command line for Linux and macOS, the desktop app for macOS, Windows and Linux, and a `SHA256SUMS` file covering all of them. Pick the files for your system:

| System | Command line (hub and machine side) | Desktop app |
| --- | --- | --- |
| macOS, Apple Silicon | `veldr-darwin-arm64.tar.gz` | `veldr-<version>-mac-arm64.dmg` or `.zip` |
| macOS, Intel | `veldr-darwin-amd64.tar.gz` | `veldr-<version>-mac-x64.dmg` or `.zip` |
| Linux x86-64 | `veldr-linux-amd64.tar.gz` | `veldr-<version>-linux-amd64.deb`, `veldr-<version>-linux-x86_64.AppImage` |
| Linux ARM64 | `veldr-linux-arm64.tar.gz` | `veldr-<version>-linux-arm64.deb`, `veldr-<version>-linux-arm64.AppImage` |
| Linux with musl (Alpine) | `veldr-linux-amd64-musl.tar.gz`, `veldr-linux-arm64-musl.tar.gz` | – |
| Windows x64 | – (the hub runs inside the desktop app) | `veldr-<version>-win-x64.exe` |

To install the command line by hand, download the archive and `SHA256SUMS`, check the archive, and run the executable inside it:

```bash
name=veldr-linux-amd64        # your archive's name without .tar.gz
base=https://github.com/davidliyutong/veldr/releases/latest/download
curl -fL -O "$base/$name.tar.gz" -O "$base/SHA256SUMS"
sha256sum -c --ignore-missing SHA256SUMS    # macOS: shasum -a 256 -c --ignore-missing SHA256SUMS
tar -xzf "$name.tar.gz"
"./$name/veldr"
```

- For a particular release, replace `latest/download` with `download/v0.6.0` (its tag). With the GitHub CLI: `gh release download --repo davidliyutong/veldr -p "$name.tar.gz" -p SHA256SUMS`.
- To run it from anywhere, copy `$name/veldr` into a directory on your `PATH`, such as `~/.local/bin`; the install script in [Quick start](#quick-start) does exactly that.
- On macOS, an archive downloaded with a browser is quarantined and Gatekeeper refuses its executable: download it with `curl` as above, or run `xattr -d com.apple.quarantine "$name.tar.gz"` before extracting it.
- Musl builds need `libstdc++` and `libgcc` (Alpine: `apk add libstdc++ libgcc`).
- To update, install a newer release over the old one; the machines get the same version when the hub next connects to them, in the background while the hub works through the version they have, without closing a terminal.

For the desktop app, download its package for your system from the same release and follow [Desktop app](#desktop-app).

## Desktop app

The primary client is an Electron desktop app for macOS, Windows and Linux with a built-in hub (`veldr desktop`, instance `desktop`) that runs over multiplexed stdio and listens on no port until you publish it in **Settings › Remote Access**, and also connects to remote hubs over hublink (SSH, or a hub's WSS endpoint pinned to its certificate), paired over SSH or with a one-time pairing code that the hub's administrator approves after comparing the device's key fingerprint. The built-in hub keeps its settings, keybindings, machines and variable vault in `~/.veldr/`, as `veldr` run without `--instance` does, so while one of the two runs on a computer the other does not start; the machines' terminals and chats are shared with every hub of the default namespace. Download it from GitHub Releases:

| | macOS | Windows | Linux |
| --- | --- | --- | --- |
| Packages | `…-mac-arm64.dmg` (Apple Silicon), `…-mac-x64.dmg` (Intel), also as `.zip` | `…-win-x64.exe`, a setup for your user (no administrator) | `…-linux-amd64.deb`, `…-linux-arm64.deb`, `…-linux-x86_64.AppImage`, `…-linux-arm64.AppImage` |
| Signing | ad hoc, unless the release was built with a Developer ID (then notarized) | none | none |
| Local terminals | yes | no: the local machine needs Linux or macOS | yes |
| SSH machines | yes | yes, with key authentication | yes |
| VS Code | every machine | SSH machines | every machine |
| Program windows | of remote Linux machines | of remote Linux machines | of remote Linux machines |
| Notifications | yes, with a badge on the Dock icon | yes, with an overlay on the taskbar button | with a notification daemon (desktop environments run one) |

- **macOS:** drag the app from the DMG to Applications. If macOS says it cannot check the app for malicious software, Control-click the app and choose **Open** (on macOS 15 and later: **Open Anyway** under System Settings → Privacy & Security). For terminals to open Desktop, Documents, Downloads or external disks without asking, grant Full Disk Access under **Settings → Terminal → Permissions**; an app signed ad hoc needs it again after each update.
- **Windows:** run the setup; if SmartScreen says "Windows protected your PC", choose **More info** → **Run anyway**. The app needs Windows' OpenSSH Client and works on SSH machines only: accept each host key once with `ssh <target>` and use a key the ssh agent holds (`ssh-add`), since the app cannot ask for a password.
- **Linux:** `sudo apt install ./veldr-<version>-linux-amd64.deb` (Ubuntu 24.04 and later need the deb, which lets Chromium's sandbox run). The AppImage needs `chmod +x` and FUSE 2 (`libfuse2`, `libfuse2t64` on Ubuntu 24.04).

There are no automatic updates: install a newer release over the old one. Or build the app for the system you are on:

```bash
make desktop-app                 # the unpacked app in dist/desktop/
make desktop-dist                # this system's installers: DMG and zip, setup, or AppImage and deb
make desktop-install             # macOS: the .app, copied into /Applications
ARCH=x64 make desktop-dist       # another architecture; default is the host Node architecture
```

Drag folders onto the sidebar or the Dock icon to create a workspace for each on the local machine. The app's shortcuts are direct keys (`cmd+t`, `cmd+w`, `cmd+d` on macOS; `ctrl+t`, `ctrl+shift+w` on Windows and Linux; `cmd+shift+t` / `ctrl+shift+t` reopens what was closed, as in browsers); every other key, `ctrl+c` included, reaches the terminal. The full list is in [docs/reference.md](docs/reference.md#keyboard-shortcuts); change keys under **Settings → Keyboard Shortcuts**.

Quitting the app stops its hub; the machines' terminals keep running. See [desktop deployment](docs/deployment.md#desktop-app) for paths, versioning and isolated development.

## Remote access

Hubs bind no TCP port by default, embed no hardcoded Cloud URL, and serve no browser WebUI. On Linux and macOS a headless `veldr serve` hub listens only on a `0600` Unix socket (`<run>/client.sock`) for end-to-end encrypted Noise IK hublink sessions, reached over SSH (`veldr dial`, `veldr pair`, `veldr devices`, including restricted SSH `command="veldr dial --instance X",restrict` keys for non-owner users). An administrator publishes a hub in **Settings › Remote Access** (the same for `veldr serve` and the desktop app's built-in hub, which listens on nothing until published): SSH, a direct WSS endpoint (`remote.wss.listen` or `veldr serve --wss-listen <host:port>`, with `--wss-cert`/`--wss-key` for a browser-trusted certificate), or an optional self-hostable Cloud Worker on Cloudflare (`cloud/`, e.g. `cloud.xxx.yy`, paired with the pure static Mobile PWA in `mobile/` on a same-site subdomain `mobile.xxx.yy` configured via `/config.json`), which connects phones across NATs over WebRTC DataChannels (`veldr-rtc`) while keeping Noise IK end to end. A device pairs with a one-time direct pairing code or a v1 Cloud QR session from **Pair a Device**: it scans the QR code or pastes the pairing text, and the administrator approves after comparing the key fingerprint both screens show; a desktop app with an SSH login can also pair over SSH. Each hub takes the computer's name by default and can be renamed in **Settings › Remote Access** (`remote.name`) so paired desktops, phones and the Cloud directory can tell several hubs apart. Paired desktop apps and the Mobile PWA (`device_class: "mobile"`, limited to the attention inbox, chats and terminals) can use one hub at once: what each user may do (`view`, `operate`, `admin`) comes from tag-based grants and device classes in the hub's database, never from a flag; a new database gives every user full access. Use `--audit-log` to record security-relevant events; the desktop app's built-in hub keeps its own in `~/.veldr/audit.log`. See [docs/deployment.md](docs/deployment.md#self-hosting-cloud--mobile-pwa-on-cloudflare), [46](docs/features/46-remote-mode.md) and [SECURITY.md](SECURITY.md).

## Air-gapped networks

Machines need no internet access. A machine that has it downloads its platform's veldr from the GitHub release, checked against the release's `SHA256SUMS`; to one that has not, the hub uploads it over ssh, and a hub host that cannot reach the release fetches `SHA256SUMS` through the machine's ssh connection, with its own TLS end to end. Claude Code's chats need Anthropic's Agent SDK, which machines get from the npm registry the same way. code-server and extensions are resolved on the host running veldr and pushed to the machines (the AI usage plugin asks the AI providers' hosts from the machines whose CLIs are signed in to them; it fails quietly without internet). If the host running veldr is offline too, run `veldr fetch-assets DIR` on a connected machine, carry `DIR` over and start with `--offline --seed-dir DIR`; for machines of another platform than that host's, add `--agent-dir` with a directory holding the release's `SHA256SUMS` and their archives. Downloads are verified against pinned SHA-256 digests. Details in [docs/deployment.md](docs/deployment.md#air-gapped-networks).

## Documentation

- [docs/reference.md](docs/reference.md) – flags, shortcuts, environment, files
- [docs/deployment.md](docs/deployment.md) – headless hubs, remote mode, self-hosting Cloud & Mobile PWA on Cloudflare, air-gapped installs, remote resources, services
- [cloud/README.md](cloud/README.md) & [mobile/README.md](mobile/README.md) – deploying the self-hostable Cloud Worker (Account/Admin Portal, D1, signaling, STUN/TURN) and static Mobile PWA
- [docs/architecture.md](docs/architecture.md) – components and protocols
- [docs/features/](docs/features/README.md) – one design document per feature, with the alternatives considered
- [SECURITY.md](SECURITY.md) – threat model and reporting

## Development

```bash
make dev-desktop   # desktop app in source mode (hot-reload UI + auto-restarting dev hub)
make dev-hub       # compiled headless hub with --instance dev (client.sock only)
make check test    # before sending a PR
```

See [CONTRIBUTING.md](CONTRIBUTING.md); coding agents start with [AGENTS.md](AGENTS.md).

## Contributing

Issues and pull requests are welcome, in English or Chinese. Please read [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md) first.

## License

[MIT](LICENSE). Third-party licenses: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) (the hub's Bun runtime and npm packages) and `/licenses.md` served by the desktop app (the web UI bundle, with Ghostty's terminal library (MIT), KaTeX and the JetBrains Mono font). The hub embeds [herdr-core](https://github.com/herdrdev/herdr-core) (Apache-2.0) for machines; release archives carry its license and notices in `licenses/herdr-core/`. The agents carry herdr's agent detection rules (Apache-2.0, [licenses/herdr-detect/](licenses/herdr-detect/)), and the hub the video encoder for Linux machines (FFmpeg, LGPL-2.1, with libvpx, libva and libdrm; [licenses/encoder/](licenses/encoder/)). code-server and Git Graph retain their own licenses and are downloaded at runtime. Git Graph restricts derivative distribution and does not clearly grant general redistribution of the original; it is excluded from public release packages.
