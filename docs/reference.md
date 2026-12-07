# Reference

Single source for commands, flags, settings, keyboard shortcuts, endpoints, environment variables and on-disk layout. `scripts/check.sh` fails when a flag or a route of the hub is missing here (`backend/scripts/reference.ts`); both READMEs link to this page instead of repeating it.

## Commands

On Linux and macOS the hub's executable is the machine build of its own platform too ([42](features/42-typescript-backend.md)): besides `serve`, `fetch-assets` and `version` it runs the machine's commands (`node`, `mcp`, `chat-host`, `collab-mcp`, `term-env`, `open`), and each machine runs its platform's from `~/.veldr/agent/<build>/veldr`, downloaded from the release or uploaded by the hub. On Linux machines the GUI helper it carries (`veldr-gui`, [14](features/14-gui-windows.md)) has the display's commands.

| Command | Description |
| --- | --- |
| `veldr [serve] [flags]` | Run the headless hub (default command). On Linux and macOS listens only on `<run>/client.sock` (mode `0600`) for Noise IK hublink sessions and local `pair`/`devices` commands — never binds a TCP port until an administrator publishes the WSS endpoint (`remote.wss.listen` or `--wss-listen`, [46](features/46-remote-mode.md#publishing-a-hub-both-hosts)). |
| `veldr dial [--instance NAME]` | Pipe stdin/stdout to this account's running hub over `<run>/client.sock`, sending `DIAL_RELAY_MAGIC` first so the connection can only establish a Noise IK hublink session and never gains `socket-owner` privileges; safe for OpenSSH `authorized_keys` `command="veldr dial --instance NAME",restrict`. Exit 0: clean close; 1: error; 2: bad arguments; 3: hub not running (`hub_not_running`); 4: unsupported platform (Windows). Linux and macOS. |
| `veldr pair [--instance NAME] [--pubkey KEY --name NAME [--user USER] [--device-class desktop\|mobile]]` | Register a paired device's X25519 public key via `<run>/client.sock` (`socket-owner`, flags or JSON on stdin), printing `{hubId, pubkey, device}` as JSON; defaults to user `owner` (also restoring `owner` as an enabled admin for owner recovery) and `device_class: "desktop"`. Same exit codes as `dial` (`0/1/2/3/4`). Linux and macOS. Phones pair by code instead ([46](features/46-remote-mode.md#pairing-codes)). |
| `veldr devices [--instance NAME] [list \| revoke ID] [--json]` | List paired devices or revoke and immediately disconnect a paired device via `<run>/client.sock` (`socket-owner`). Same exit codes as `dial` (`0/1/2/3/4`). Linux and macOS. |
| `veldr open [-g \| --goto] [--] PATH[:LINE[:COL]]...` | In a terminal the product started: shows each file in an editor to keep, and each folder in the file explorer, of the window whose user typed into that terminal last ([49](features/49-terminal-command.md)). Paths are relative to the shell's directory and must exist, at most 16; `-g` takes `:LINE[:COL]` at the end of a path. Asks the node over `open.sock` beside the core's socket (`HC_TERMINAL_SOCKET`), naming the terminal (`HC_TERMINAL_ID`); returns at once. Exit 0: shown; 1: not a terminal of the product, a path not there or not a file or folder, or refused (`no_hub`, `no_window`, `busy`, `unsupported`); 2: bad command line. Linux and macOS. |
| `veldr PATH...` | `veldr open PATH...`, for a first word that names no command, in a terminal the product started; elsewhere the usage error. A path named like a command is given as `./PATH` or after `open`. In such a terminal, `veldr` alone prints its usage instead of starting a hub. |
| `veldr fetch-assets [flags] DIR` | Download and verify code-server releases and extensions into `DIR` for air-gapped installs. |
| `veldr mcp [--instance NAME] [--socket PATH]` | The variable vault's MCP server on stdio for coding agents' CLIs; asks the instance's agent through `vault.sock`, exits when stdin closes or on SIGTERM/SIGINT/SIGHUP, killing the commands it runs first ([30](features/30-variable-vault.md)). Exit 2: bad command line; 1: no home directory, or a line over 4 MiB. Served by every executable. |
| `veldr version` | Print the version. |
| `veldr node [--instance NAME] [--takeover]` | The machine's node: serves the hub's protocol on `<run>/node.sock` (the namespace's runtime directory on this host, see [files](#files-and-directories)) to any number of hubs; started by them, ends 15 s after its last client; `--takeover` takes the socket from the running node, which drains ([39](features/39-nodes.md)). Linux and macOS. |
| `veldr node dial [--instance NAME] [--client ID]` | Pipes stdio to the node, starting one (or one that takes over from an older build's) when none answers; what a hub runs over ssh, `--client` naming the hub. |
| `veldr node stop [--instance NAME] [--terminal-core]` | Asks the instance's nodes to stop; `--terminal-core` also stops the instance's terminal core on this host, ending its terminals: herdr-core with its own `server stop`, the node's own core by ending every `pty-holder` (after the stopping node let go of them). |
| `~/.veldr[-<instance>]/bin/veldr` | The command in the terminals the product starts, which find it first in `PATH` ([49](features/49-terminal-command.md)): a shell script running `veldr-$(uname -s)-$(uname -m)` beside it, a link to the node's executable of that platform; linked by each node of a compiled build when it starts. Add the directory to `PATH` yourself to have it in other shells. |
| `~/.veldr[-<instance>]/bin/veldr-mcp` | The MCP server on a machine: a shell script running `veldr-mcp-$(uname -s)-$(uname -m)` beside it, a link to the installed machine build of that platform (the hub's executable, started by that name as `mcp`); takes no arguments and asks the agent of its data directory on this host. |
| `veldr-gui gui-wm --socket S --pid P --xauth F --hc-socket H --name N` | The GUI helper's X11 window manager and window capture (`proto.zig` on stdin and stdout); started by the agent when a hub attaches. |
| `veldr-gui gui-probe --socket S --pid P --xauth F` | Probes the instance's X server for DRI3 and client PIDs as one JSON line; started by the agent. |
| `veldr-gui gui-keep --socket S --pid P --xauth F --hc-socket H --lock L --display D` | The GUI helper's display keeper: holds a machine's virtual display while the instance's terminal core runs; started by the agent. |
| `veldr-gui gui-wl --device NODE [--nvidia]` | The GUI helper's compositor of a machine's GPU display: a Wayland server showing nothing, for the one Xwayland on file descriptor 3, drawing with the render node's GPU (`--nvidia`: NVIDIA's buffer layouts); started by the agent. |
| `veldr chat-host --base DIR --run DIR` | A machine's chat host ([37](features/37-agent-chats.md)), serving `chat.sock` in `--run` with its journal and log in `--base`; started by the agent as a hidden terminal of the terminal core. Ends on SIGHUP/SIGTERM/SIGINT, when asked to make way, or a minute after going idle. Exit 2: bad command line; 1: socket taken, directories not the user's alone, a newer host's journal, or not stopped within 30 s. Linux and macOS; with the ACP, Codex and Claude Code adapters, Claude Code's on Anthropic's Agent SDK, which the hub has the machine fetch before such a chat starts (a chat whose agent starts without it fails `sdk_unavailable`, [42](features/42-typescript-backend.md#claude-code)). |
| `veldr collab-mcp --session ID --socket PATH` | The agent collaboration MCP server on stdio that the chat host gives a collaborating chat's agent for the agent session `ID`, the chat's id ([47](features/47-agent-collab.md#collaborating-chats)): relays `tools/list` and `tools/call` through the node's `collab.sock` (`PATH`) to the hubs, exits when stdin closes or on SIGTERM/SIGINT/SIGHUP. Exit 2: bad command line; 1: a line over 4 MiB. Linux and macOS. |
| `veldr term-env <token>` | Internal trampoline started by herdr-core for a terminal with staged workspace vault preset variables ([30](features/30-variable-vault.md)): consumes the single-use 48-hex-character token over `<run>/env.sock` (5 s timeout), merges the variables and replaces itself in place via `execve` with the target shell or command. Exit 2: invalid token; 126: socket or token unavailable; 127: target command not found. Linux and macOS. |
| `veldr ssh-askpass <prompt>` | Internal: what ssh on the hub's host runs (through `SSH_ASKPASS`) during a sign-in the hub started ([02](features/02-multi-machine-transport.md#ssh-login)). It passes ssh's prompt and `SSH_ASKPASS_PROMPT` to the hub over the sign-in's socket (`VELDR_ASKPASS_SOCK`) with its token (`VELDR_ASKPASS_TOKEN`) and prints the answer for ssh. Exit 1 without an answer (no socket or token, a refused prompt, a host key question), and ssh goes on as if nobody answered. |

## `serve` flags

A flag given on the command line sets its setting ([settings](#settings)) for every machine and locks it in the UI; without it the settings tab and file change the value at runtime.

### Network and security

| Flag | Default | Description |
| --- | --- | --- |
| `--audit-log` | – | Append security-relevant events (connections, mutating calls, uploads, VS Code and bridge use, the Agent SDK's installs on machines, denials) as JSON lines. |
| `--wss-listen` | – | Serve the WSS direct endpoint on `host:port` (`[ipv6]:port`; the host is required, `0.0.0.0` or `[::]` for every interface; port `0` picks a free one): TLS WebSocket connections on `/hublink`, each a Noise IK hublink session of a paired device (an unknown device gets the pairing-only mode while pairing codes are on), for devices that do not come over SSH, such as the mobile PWA ([46](features/46-remote-mode.md#wss-direct-endpoint-backendkernelhublinkwssts)). Setting `remote.wss.listen`, which an administrator can also set in the UI; the flag fixes it, and `--wss-listen=` fixes it off. Off by default: without the flag or the setting the hub binds no TCP port. A bad address, or an endpoint the flag asks for that cannot start, stops the hub; one the setting asks for is reported in `GET /api/remote` instead. |
| `--wss-cert` | – | PEM certificate (chain) of the WSS endpoint, one its clients trust (a browser needs a system-trusted one); with `--wss-key` (a relative path is taken from the working directory). Without both, the hub's self-signed certificate (`hub-wss.json`), which clients pin by the SPKI SHA-256 the hub logs. Setting `remote.wss.cert`; the file is read again every hour, and a renewed certificate restarts the endpoint with it (open WSS sessions reconnect). |
| `--wss-key` | – | PEM private key of `--wss-cert`. Setting `remote.wss.key`. |
| `--cloud-url` | – | Base URL of a self-hosted or official Cloud server for WebRTC signaling and Cloud QR pairing (`https://…`, or `http://127.0.0.1[:port]` / `http://localhost[:port]` for local development; without credentials, query or fragment). Setting `remote.cloud.url`; also read from `VELDR_CLOUD_URL` when the flag is not passed. The flag fixes the setting (`--cloud-url=` fixes cloud off). |

### Machines

| Flag | Default | Description |
| --- | --- | --- |
| `--machine` | – | Connect only these machines, by id, label or ssh target (repeatable). |
| `--ssh` | – | Extra ssh target (`~/.ssh/config` alias or `user@host`) for this run, not stored (repeatable). At most 255 bytes, not starting with `-`, without whitespace, control characters or ``! " $ & ' ( ) * ; < > ? \ ` { \| }``; the hub refuses to start otherwise. |
| `--machine-download` | `true` | Have SSH machines download their platform's archive from the release before the hub uploads it (`false` skips the machine download). Setting `machines.download`, per machine. |
| `--instance` | – | The hub's instance: its ssh control directory (`/tmp/veldr-<uid>/s-<instance>` on Linux and macOS) and the default of `--node-instance`, so that a hub of another instance gets a namespace of its own: `~/.veldr-<instance>` on the hub host (its settings, keybindings, machines, vault and database) and on machines, with its own node, sockets, terminal core session `veldr-<instance>-<host id>` and code-server. |
| `--node-instance` | `--instance` | The namespace: its data directory `~/.veldr[-<instance>]` on the hub host, which holds the hub's files ([files](#files-and-directories)), and on machines, with their terminal core session. Hubs of the same namespace share the machines' nodes, terminals and chats; on a host one hub of the namespace runs, with its settings, keybindings, machines list, vault and hub database. Empty (`--node-instance=`) is the default one, which the desktop app uses ([39](features/39-nodes.md)). |

### code-server

| Flag | Default | Description |
| --- | --- | --- |
| `--code-server-version` | `4.144.0` | code-server release for machines; default versions have pinned SHA-256 digests. |
| `--code-server-idle` | `20m` | Stop a machine's code-server after this long without VS Code connections; `0` keeps it while the agent lives. |
| `--code-server-url` | GitHub releases | Download URL template (`{version}`, `{asset}`, `{file}`); point it at a mirror. An `http` or `https` URL without user information, query or fragment: machines get it on their command line (`--code-server-install=download`), so the hub refuses to start with credentials in it; serve a mirror that needs credentials through a `--seed-dir`. |
| `--extension-url` | Open VSX | Extension URL template (`{publisher}`, `{name}`, `{version}`, `{file}`). |
| `--seed-dir` | – | Directory of pre-downloaded tarballs and VSIXs (from `fetch-assets`), and of Anthropic's Agent SDK tarball (`claude-agent-sdk-0.3.322.tgz`, for Claude Code's chats on machines), searched before the cache (repeatable). |
| `--offline` | `false` | Never download; artifacts come from `--seed-dir` or the cache. Machines are not asked to download the Agent SDK either. |
| `--npm-registry` | `https://registry.npmjs.org` | npm registry or mirror from which the hub and the machines download Anthropic's Agent SDK when a Claude Code chat on a machine needs it; the tarball is checked against the pinned integrity whatever its source ([42](features/42-typescript-backend.md#claude-code)). An `http` or `https` URL without user information, query or fragment: machines get it on their command line, so the hub refuses to start with credentials in it; put the tarball of a mirror that needs credentials into a `--seed-dir`. |
| `--code-server-install` | `push` | `push` (the hub uploads), `download` (the machine fetches with curl or wget, same digest; off with `--offline`) or `existing`; the last two fall back to `push`. Setting `codeServer.install`. |
| `--code-server-path` | – | code-server on machines for `existing`; empty searches `PATH`, `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`, `/snap/bin`. Setting `codeServer.path`. |

code-server settings apply from the next code-server start on each machine.

### Program windows

| Flag | Default | Description |
| --- | --- | --- |
| `--gui` | `true` | Give new panes on remote Linux machines a virtual display whose windows open in browser windows ([14](features/14-gui-windows.md)); Xvfb is fetched in user space when missing. Setting `gui.enabled`. |
| `--gui-display` | `auto` | `auto` (Xwayland drawing with the GPU where the machine allows, else Xvfb) or `xvfb`. Setting `gui.display`. |
| `--gui-gpu` | `vglrun` | VirtualGL: `vglrun` (programs started with `vglrun`) or `all` (every program in new panes, except on a GPU display). Setting `gui.gpu`. |
| `--gui-gpu-pick` | `false` | On machines with several NVIDIA GPUs, preload gpupick so `CUDA_VISIBLE_DEVICES` also selects the GPU a Vulkan window shows from. Setting `gui.gpuPick`. |
| `--gui-video` | `true` | Send changing windows as video (H.264 on NVIDIA, Intel or AMD GPUs, else VP8) to browsers with WebCodecs; pictures otherwise or in builds without the encoder. Setting `gui.video`. |

Boolean flags of settings also accept `on` and `off`. GUI settings apply to panes created afterwards, video from the next frame; `gui.*` can be set per remote machine.

### Terminal history

| Flag | Default | Description |
| --- | --- | --- |
| `--history-capture` | `false` | Keep snapshots of terminals' output on each machine's disk, shown after its terminal core starts again ([36](features/36-terminal-history.md)); the output can hold secrets. Setting `history.capture`, also per machine. |

### Development

| Flag | Default | Description |
| --- | --- | --- |
| `--agent-dir` | – | Directory of machine builds, the hub's first source of them: the release's `SHA256SUMS` with the archives (`veldr-<os>-<arch>[-musl].tar.gz`) or the executables in them (`veldr-<os>-<arch>[-musl]`), each checked against that `SHA256SUMS`, which must name the hub's own executable (offline sites, [deployment](deployment.md#air-gapped-networks)). |
| `--ext-dir` | – | Directory containing `veldr-bridge.vsix`, used instead of the embedded one. |
| `--parent-stdio` | `false` | Launcher lifecycle (tests and embedded supervisors): write `{"event":"ready","socket":"…","hubId":"…","pubkey":"…"}` (with `"wss":{"url":"…","spkiPin":"sha256/…"}` when the WSS endpoint is published) to stdout after binding `<run>/client.sock`, and clean up when stdin closes (what stdin carries is not read). |

## `fetch-assets` flags

`--platforms` (default `linux-amd64,linux-arm64,macos-amd64,macos-arm64`) selects the code-server builds; `--code-server-version`, `--code-server-url`, `--extension-url`, `--seed-dir` and `--offline` behave as above.

## Settings

Every setting is defined in the hub (`backend/kernel/config` and the features' `settings`) and shown in the settings tab ([13](features/13-settings-and-appearance.md)). Values live in `settings.json` in the data directory of the hub's namespace on the hub host ([files](#files-and-directories)); it can be edited by hand, and the hub rereads it within two seconds. A setting with a scope can have a value per machine under `"[machine:<id>]"`. A string has no control characters; one of several lines (`string, several lines`) keeps line breaks and tabs. The table is generated by `backend/scripts/registry.ts` (`make tokens`; `make check` fails when it is stale).

<!-- make tokens: settings -->

| Setting | Values | Default | Flag | Scope | Owner |
| --- | --- | --- | --- | --- | --- |
| `appearance.theme` | `system`, `light`, `dark` | `"system"` | – | – | `ui` |
| `appearance.colorTheme` | `blue`, `vscode`, `teal`, `violet`, `rose`, `amber`, `graphite` | `"blue"` | – | – | `ui` |
| `appearance.language` | `auto`, `en`, `zh-CN` | `"auto"` | – | – | `ui` |
| `appearance.uiFontSize` | integer, 11–20 | `13` | – | – | `ui` |
| `appearance.uiFontFamily` | string | `""` | – | – | `ui` |
| `appearance.uiCjkFontFamily` | string | `""` | – | – | `ui` |
| `window.zoom` | integer, 50–300 | `100` | – | – | `ui` |
| `window.material` | `opaque`, `glass` | `"opaque"` | – | – | `ui` |
| `window.opacity` | integer, 30–100 | `80` | – | – | `ui` |
| `layout.undoClose` | integer, 3–120 | `5` | – | – | `ui` |
| `layout.swipeTools` | `auto`, `standard`, `reversed` | `"auto"` | – | – | `ui` |
| `layout.swipeTabs` | `auto`, `standard`, `reversed` | `"auto"` | – | – | `ui` |
| `notifications.sound` | `true`, `false` | `true` | – | – | `ui` |
| `notifications.system` | `true`, `false` | `true` | – | – | `ui` |
| `notifications.badge` | `true`, `false` | `true` | – | – | `ui` |
| `notifications.mutedAgents` | list of strings | `["droid"]` | – | – | `ui` |
| `terminal.fontFamily` | string | `""` | – | – | `ui` |
| `terminal.cjkFontFamily` | string | `""` | – | – | `ui` |
| `terminal.fontSize` | number, 6–40 | `13` | – | – | `ui` |
| `terminal.fontWeight` | `regular`, `medium` | `"regular"` | – | – | `ui` |
| `terminal.lineHeight` | number, 0.8–2 | `1.05` | – | – | `ui` |
| `terminal.cursorStyle` | `block`, `bar`, `underline` | `"bar"` | – | – | `ui` |
| `terminal.cursorWidth` | number, 0.5–4 | `1` | – | – | `ui` |
| `terminal.cursorBlink` | `true`, `false` | `true` | – | – | `ui` |
| `terminal.scrollback` | integer, 0–100000 | `10000` | – | – | `ui` |
| `terminal.bell` | `none`, `sound`, `visual` | `"visual"` | – | – | `ui` |
| `terminal.optionIsMeta` | `true`, `false` | `false` | – | – | `ui` |
| `terminal.mathHover` | `true`, `false` | `true` | – | – | `ui` |
| `terminal.sshEnv` | `true`, `false` | `true` | – | per remote machine | `backend` |
| `terminal.copyOnSelect` | `true`, `false` | `false` | – | – | `ui` |
| `terminal.programClipboard` | `auto`, `ask`, `off` | `"auto"` | – | – | `ui` |
| `terminal.colorScheme.dark` | `default`, `dracula`, `gruvbox-dark`, `gruvbox-light`, `nord`, `one-dark`, `one-light`, `solarized-dark`, `solarized-light`, `tomorrow`, `tomorrow-night` | `"default"` | – | – | `ui` |
| `terminal.colorScheme.light` | `default`, `dracula`, `gruvbox-dark`, `gruvbox-light`, `nord`, `one-dark`, `one-light`, `solarized-dark`, `solarized-light`, `tomorrow`, `tomorrow-night` | `"default"` | – | – | `ui` |
| `terminal.boldIsBright` | `true`, `false` | `false` | – | – | `ui` |
| `terminal.colors.dark.foreground` | color `#rrggbb` | `"#f0f0f0"` | – | – | `ui` |
| `terminal.colors.dark.background` | color `#rrggbb` | `"#0a0a0a"` | – | – | `ui` |
| `terminal.colors.dark.cursor` | color `#rrggbb` | `"#f0f0f0"` | – | – | `ui` |
| `terminal.colors.dark.selection` | color `#rrggbb` | `"#3b4a6b"` | – | – | `ui` |
| `terminal.colors.dark.palette` | 16 colors | 16 colors of `spec/tokens.json` | – | – | `ui` |
| `terminal.colors.light.foreground` | color `#rrggbb` | `"#0a0a0a"` | – | – | `ui` |
| `terminal.colors.light.background` | color `#rrggbb` | `"#ffffff"` | – | – | `ui` |
| `terminal.colors.light.cursor` | color `#rrggbb` | `"#0a0a0a"` | – | – | `ui` |
| `terminal.colors.light.selection` | color `#rrggbb` | `"#b6d4fe"` | – | – | `ui` |
| `terminal.colors.light.palette` | 16 colors | 16 colors of `spec/tokens.json` | – | – | `ui` |
| `history.capture` | `true`, `false` | `false` | `--history-capture` | per machine | `backend` |
| `history.interval` | integer, 10–600 | `30` | – | per machine | `backend` |
| `history.lines` | integer, 100–10000 | `2000` | – | per machine | `backend` |
| `history.maxTerminals` | integer, 1–128 | `32` | – | per machine | `backend` |
| `history.maxTotalMB` | integer, 1–512 | `64` | – | per machine | `backend` |
| `history.days` | integer, 1–30 | `7` | – | per machine | `backend` |
| `purpose.chat.claude` | string | `"claude/"` | – | – | `backend` |
| `purpose.chat.codex` | string | `"codex/"` | – | – | `backend` |
| `purpose.chat.agy` | string | `"agy/"` | – | – | `backend` |
| `purpose.chat.kimi` | string | `"kimi/"` | – | – | `backend` |
| `purpose.chat.grok` | string | `"grok/"` | – | – | `backend` |
| `purpose.ai.commit` | string | `""` | – | – | `backend` |
| `purpose.ai.review` | string | `""` | – | – | `backend` |
| `purpose.ai.explain` | string | `""` | – | – | `backend` |
| `purpose.ai.translate` | string | `""` | – | – | `backend` |
| `purpose.ai.polish` | string | `""` | – | – | `backend` |
| `purpose.ai.complete` | string | `""` | – | – | `backend` |
| `purpose.ai.speech` | string | `""` | – | – | `backend` |
| `ai.allowOptInSubscriptions` | `true`, `false` | `false` | – | – | `backend` |
| `ai.commit.format` | `standard`, `conventional`, `oneLine`, `custom` | `"standard"` | – | – | `backend` |
| `ai.commit.instructions` | string, several lines | `""` | – | – | `backend` |
| `ai.commit.language` | string | `""` | – | – | `backend` |
| `ai.commit.historyCommits` | integer, 0–50 | `0` | – | – | `backend` |
| `ai.commit.maxDiffKiB` | integer, 4–256 | `64` | – | – | `backend` |
| `ai.translate.defaultLanguage` | string | `""` | – | – | `ui` |
| `ai.speech.autoPolish` | `true`, `false` | `false` | – | – | `ui` |
| `ai.complete.debounceMs` | integer, 100–1500 | `300` | – | – | `ui` |
| `ai.complete.contextTokens` | integer, 256–3072 | `1024` | – | – | `ui` |
| `ai.complete.maxTokens` | integer, 16–256 | `64` | – | – | `backend` |
| `ai.complete.multiline` | `auto`, `never`, `always` | `"auto"` | – | – | `ui` |
| `chat.allowFullAccess` | `true`, `false` | `false` | – | per machine | `backend` |
| `chat.permissionMode` | `default`, `acceptEdits`, `plan`, `full` | `"default"` | – | per machine | `backend` |
| `chat.idleStopMinutes` | integer, 5–1440 | `30` | – | per machine | `backend` |
| `chat.maxLive` | integer, 1–32 | `8` | – | per machine | `backend` |
| `chat.maxChats` | integer, 50–2000 | `500` | – | per machine | `backend` |
| `chat.retentionDays` | integer, 1–365 | `30` | – | per machine | `backend` |
| `chat.maxTotalMB` | integer, 64–2048 | `512` | – | per machine | `backend` |
| `chat.maxChatMB` | integer, 8–256 | `64` | – | per machine | `backend` |
| `chat.handoffMaxKB` | integer, 16–512 | `96` | – | – | `ui` |
| `chat.compactOptions` | `true`, `false` | `false` | – | – | `ui` |
| `chat.minimap` | `true`, `false` | `true` | – | – | `ui` |
| `chat.permissionMode.claude` | `inherit`, `default`, `acceptEdits`, `plan`, `full` | `"inherit"` | – | per machine | `backend` |
| `chat.permissionMode.codex` | `inherit`, `default`, `acceptEdits`, `plan`, `full` | `"inherit"` | – | per machine | `backend` |
| `chat.permissionMode.agy` | `inherit`, `default`, `acceptEdits`, `plan`, `full` | `"inherit"` | – | per machine | `backend` |
| `chat.permissionMode.kimi` | `inherit`, `default`, `plan`, `full` | `"inherit"` | – | per machine | `backend` |
| `chat.permissionMode.grok` | `inherit`, `default`, `acceptEdits`, `full` | `"inherit"` | – | per machine | `backend` |
| `chat.newTabMenu.claude` | `true`, `false` | `true` | – | – | `ui` |
| `chat.newTabMenu.codex` | `true`, `false` | `true` | – | – | `ui` |
| `chat.newTabMenu.agy` | `true`, `false` | `true` | – | – | `ui` |
| `chat.newTabMenu.kimi` | `true`, `false` | `true` | – | – | `ui` |
| `chat.newTabMenu.grok` | `true`, `false` | `true` | – | – | `ui` |
| `chat.lastModel.claude` | string | `""` | – | – | `backend` |
| `chat.lastModel.codex` | string | `""` | – | – | `backend` |
| `chat.lastModel.agy` | string | `""` | – | – | `backend` |
| `chat.lastModel.kimi` | string | `""` | – | – | `backend` |
| `chat.lastModel.grok` | string | `""` | – | – | `backend` |
| `usage.refresh` | `manual`, `1`, `2`, `5`, `15`, `30`, `60`, `adaptive` | `"adaptive"` | – | – | `backend` |
| `usage.refreshOpen` | integer, 1–60 | `5` | – | – | `backend` |
| `usage.refreshWorking` | integer, 1–120 | `10` | – | – | `backend` |
| `usage.refreshIdle` | integer, 5–240 | `30` | – | – | `backend` |
| `usage.costRefresh` | integer, 1–1440 | `15` | – | – | `ui` |
| `usage.statusBar` | `true`, `false` | `true` | – | – | `ui` |
| `usage.statusBarWindow` | `auto`, `5h`, `7d`, `both` | `"auto"` | – | – | `ui` |
| `usage.statusBarProvider` | `auto`, `claude`, `codex`, `antigravity`, `kimi`, `grok` | `"auto"` | – | – | `ui` |
| `usage.alerts` | `true`, `false` | `true` | – | – | `backend` |
| `usage.thresholds` | list of strings | `["80","95"]` | – | – | `backend` |
| `usage.prices` | list of strings | `[]` | – | – | `backend` |
| `usage.providers.claude` | `true`, `false` | `true` | – | – | `backend` |
| `usage.claudeKeychain` | `true`, `false` | `true` | – | – | `backend` |
| `usage.providers.codex` | `true`, `false` | `true` | – | – | `backend` |
| `usage.codexHomes` | list of strings | `[]` | – | – | `backend` |
| `usage.providers.antigravity` | `true`, `false` | `true` | – | – | `backend` |
| `usage.antigravityCli` | `true`, `false` | `false` | – | – | `backend` |
| `usage.providers.kimi` | `true`, `false` | `true` | – | – | `backend` |
| `usage.kimiRefresh` | `true`, `false` | `true` | – | – | `backend` |
| `usage.providers.grok` | `true`, `false` | `true` | – | – | `backend` |
| `usage.providers.deepseek` | `true`, `false` | `true` | – | – | `backend` |
| `usage.providers.opencode` | `true`, `false` | `true` | – | – | `backend` |
| `collab.mcp.default` | `true`, `false` | `false` | – | – | `backend` |
| `collab.managedConfig.default` | `true`, `false` | `false` | – | – | `backend` |
| `collab.approvalTimeout` | integer, 10–600 | `60` | – | – | `backend` |
| `collab.waitTimeout` | integer, 1–120 | `30` | – | – | `backend` |
| `plugins.vscode.enabled` | `true`, `false` | `false` | – | – | `backend` |
| `plugins.browser.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `plugins.files.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `plugins.search.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `plugins.git.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `plugins.monitor.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `plugins.usage.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `plugins.vault.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `plugins.agents.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `plugins.chat.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `plugins.history.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `plugins.ai.enabled` | `true`, `false` | `false` | – | – | `backend` |
| `plugins.whiteboard.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `plugins.databases.enabled` | `true`, `false` | `false` | – | – | `backend` |
| `plugins.collab.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `files.showHidden` | `true`, `false` | `false` | – | – | `ui` |
| `files.exclude` | list of strings | `[".git",".svn",".hg","CVS",".DS_Store","Thumbs.db"]` | – | – | `ui` |
| `files.sortOrder` | `default`, `mixed`, `filesFirst`, `type`, `modified` | `"default"` | – | – | `ui` |
| `files.followFocus` | `true`, `false` | `true` | – | – | `ui` |
| `files.confirmTrash` | `true`, `false` | `false` | – | – | `ui` |
| `files.openLinks` | `editor`, `vscode` | `"editor"` | – | – | `ui` |
| `files.wordWrap` | `true`, `false` | `false` | – | – | `ui` |
| `git.mixedLineEndings` | `keep`, `unify`, `readOnly` | `"keep"` | – | – | `ui` |
| `git.changesView` | `list`, `tree` | `"list"` | – | – | `ui` |
| `git.untrackedChanges` | `mixed`, `separate` | `"mixed"` | – | – | `ui` |
| `git.diffCollapseUnchanged` | `true`, `false` | `true` | – | – | `ui` |
| `git.diffInline` | `true`, `false` | `false` | – | – | `ui` |
| `git.diffWordWrap` | `true`, `false` | `false` | – | – | `ui` |
| `git.autoFetch` | integer, 0–240 | `0` | – | – | `ui` |
| `git.confirmSync` | `true`, `false` | `false` | – | – | `ui` |
| `git.graphPageSize` | integer, 50–1000 | `300` | – | – | `ui` |
| `search.respectIgnoreFiles` | `true`, `false` | `true` | – | – | `ui` |
| `browser.openLinks` | `loopback`, `all`, `external` | `"loopback"` | – | – | `ui` |
| `browser.forwardIdle` | integer, 0–1440 | `30` | – | – | `backend` |
| `codeServer.install` | `push`, `download`, `existing` | `"push"` | `--code-server-install` | per machine | `backend` |
| `codeServer.path` | string | `""` | `--code-server-path` | per machine | `backend` |
| `gui.enabled` | `true`, `false` | `true` | `--gui` | per remote machine | `backend` |
| `gui.display` | `auto`, `xvfb` | `"auto"` | `--gui-display` | per remote machine | `backend` |
| `gui.gpu` | `vglrun`, `all` | `"vglrun"` | `--gui-gpu` | per remote machine | `backend` |
| `gui.gpuPick` | `true`, `false` | `false` | `--gui-gpu-pick` | per remote machine | `backend` |
| `gui.gpuChoice` | string | `"auto"` | – | per remote machine | `backend` |
| `gui.video` | `true`, `false` | `true` | `--gui-video` | per remote machine | `backend` |
| `databases.sessionIdle` | integer, 1–1440 | `10` | – | – | `backend` |
| `databases.maxSessions` | integer, 1–64 | `16` | – | – | `backend` |
| `vault.approvalTimeout` | integer, 10–600 | `60` | – | – | `backend` |
| `vault.autoLock` | integer, 0–1440 | `60` | – | – | `backend` |
| `vault.passphraseDays` | integer, 1–90 | `14` | – | – | `backend` |
| `vault.sessionIdle` | integer, 1–240 | `30` | – | – | `backend` |
| `vault.sessionMax` | integer, 1–24 | `12` | – | – | `backend` |
| `vault.runTimeout` | integer, 5–3600 | `120` | – | – | `backend` |
| `vault.runMaxTimeout` | integer, 5–3600 | `600` | – | – | `backend` |
| `vault.runOutput` | integer, 4–1024 | `64` | – | – | `backend` |
| `monitor.refreshSeconds` | integer, 1–30 | `2` | – | – | `ui` |
| `monitor.statusBar` | `true`, `false` | `true` | – | – | `ui` |
| `monitor.confirmKill` | `true`, `false` | `true` | – | – | `ui` |
| `remote.name` | string | `""` | – | – | `backend` |
| `remote.ssh` | `auto`, `on`, `off` | `"auto"` | – | – | `backend` |
| `remote.wss.listen` | string | `""` | `--wss-listen` | – | `backend` |
| `remote.wss.cert` | string | `""` | `--wss-cert` | – | `backend` |
| `remote.wss.key` | string | `""` | `--wss-key` | – | `backend` |
| `remote.wss.advertise` | list of strings | `[]` | – | – | `backend` |
| `remote.pairing.code` | `true`, `false` | `true` | – | – | `backend` |
| `remote.pairing.requests` | `true`, `false` | `true` | – | – | `backend` |
| `remote.cloud.url` | string | `""` | `--cloud-url` | – | `backend` |
| `remote.cloud.publish` | `true`, `false` | `false` | – | – | `backend` |
| `performance.keptTerminals` | integer, 0–64 | `12` | – | – | `ui` |
| `deps.channel` | `pinned`, `stable`, `beta` | `"pinned"` | – | – | `backend` |
| `deps.manifestUrl` | string | `""` | – | – | `backend` |
| `deps.autoCheck` | `true`, `false` | `false` | – | – | `backend` |
| `machines.download` | `true`, `false` | `true` | `--machine-download` | per machine | `backend` |
| `machines.transport` | `auto`, `quic`, `yamux` | `"yamux"` | – | per remote machine | `backend` |
| `machines.terminalCore` | `auto`, `internal`, `herdr-core` | `"auto"` | – | per machine | `backend` |

<!-- end of make tokens: settings -->

```json
{
  "appearance.theme": "dark",
  "terminal.fontSize": 14,
  "terminal.colors.dark.palette": ["#484f58", "#ff7b72", "…14 more"],
  "[machine:gpu-box]": { "gui.video": false }
}
```

VS Code is off by default ([05](features/05-vscode-panes.md)): enable `plugins.vscode.enabled` to open code-server panes inside the desktop app's isolated-origin `WebContentsView`s.

## Keyboard shortcuts

Keys come from `backend/kernel/config/keybindings` and can be changed in **Settings → Keyboard Shortcuts** or in `keybindings.json` beside the settings file on the hub host ([04](features/04-layout-and-keyboard.md)):

- A rule is `{"key", "command", "when"}`; `"command": "-<id>"` removes a key; `when` is `terminal` (the main window, terminals and VS Code panes included), `editor` (the main window except while a terminal has the keyboard), `vscode`, `dialog` or `always`.
- A key is modifiers (`cmd`, `ctrl`, `alt`, `shift`) and a key joined by `+`; a chord is strokes separated by spaces (`ctrl+k c`, the second within 3 s). The first stroke needs `cmd`, `ctrl` or `alt`, or is a function key. A stroke that starts a bound chord waits for the next one; pressed twice it reaches the terminal. Keys follow the keyboard layout's characters.
- A modifier alone is a gesture, only for `ai.pushToTalk`: `alt` is `Option` / `Alt` held alone (220 ms), `alt alt` it tapped twice (the second press within 400 ms); likewise `cmd`, `ctrl`, `shift`. Bound to another command it is reported and ignored.
- Platforms: `mac`, `windows`, `linux` (the desktop app on each system).
- `ctrl+b` (`pane.leave`, `editor`) moves focus between the active editor and its pane header; in a terminal it is the program's (tmux), unless a rule binds it there (`"when": "terminal"`). No other default is a chord, `ctrl`/`alt` with a letter alone or a function key, so every key not in the table reaches the terminal.
- A command without a key (–) runs from menus, buttons and the command palette. The desktop app's menu shows the keys; on Windows and Linux it takes none, so Ctrl keys reach terminals.
- While a VS Code pane has the keyboard, VS Code's keys come first, except `pane.close`.
- `app.fullDiskAccess` exists only in the desktop app on macOS.

The table is generated by `backend/scripts/registry.ts`.

<!-- make tokens: commands -->

| Command | When | `mac` | `windows` | `linux` |
| --- | --- | --- | --- | --- |
| `app.commandPalette` | `terminal` | `cmd+shift+p` | `ctrl+shift+p` | `ctrl+shift+p` |
| `app.keyboardShortcuts` | `terminal` | `cmd+slash` | `ctrl+shift+slash` | `ctrl+shift+slash` |
| `app.settings` | `terminal` | `cmd+comma` | `ctrl+comma` | `ctrl+comma` |
| `app.agentAttention` | `terminal` | `cmd+shift+a` | `ctrl+shift+a` | `ctrl+shift+a` |
| `app.addMachine` | `terminal` | – | – | – |
| `app.fullDiskAccess` | `terminal` | – | – | – |
| `ai.pushToTalk` | `always` | `alt` | `alt` | `alt` |
| `workspace.switch` | `terminal` | `cmd+p` | `ctrl+shift+k` | `ctrl+shift+k` |
| `workspace.next` | `terminal` | `cmd+ctrl+down` | `ctrl+shift+pagedown` | `ctrl+alt+down` |
| `workspace.previous` | `terminal` | `cmd+ctrl+up` | `ctrl+shift+pageup` | `ctrl+alt+up` |
| `workspace.new` | `terminal` | `cmd+n` | `ctrl+shift+n` | `ctrl+shift+n` |
| `workspace.edit` | `terminal` | – | – | – |
| `workspace.mute` | `terminal` | – | – | – |
| `workspace.unmute` | `terminal` | – | – | – |
| `workspace.close` | `terminal` | – | – | – |
| `workspace.closeOthers` | `terminal` | – | – | – |
| `tab.new` | `terminal` | `cmd+t` | `ctrl+t` | `ctrl+t` |
| `tab.rename` | `terminal` | – | – | – |
| `tab.next` | `terminal` | `cmd+shift+bracketright`, `ctrl+tab` | `ctrl+tab` | `ctrl+tab`, `ctrl+pagedown` |
| `tab.previous` | `terminal` | `cmd+shift+bracketleft`, `ctrl+shift+tab` | `ctrl+shift+tab` | `ctrl+shift+tab`, `ctrl+pageup` |
| `tab.select1` | `terminal` | `cmd+1` | `alt+1` | `alt+1` |
| `tab.select2` | `terminal` | `cmd+2` | `alt+2` | `alt+2` |
| `tab.select3` | `terminal` | `cmd+3` | `alt+3` | `alt+3` |
| `tab.select4` | `terminal` | `cmd+4` | `alt+4` | `alt+4` |
| `tab.select5` | `terminal` | `cmd+5` | `alt+5` | `alt+5` |
| `tab.select6` | `terminal` | `cmd+6` | `alt+6` | `alt+6` |
| `tab.select7` | `terminal` | `cmd+7` | `alt+7` | `alt+7` |
| `tab.select8` | `terminal` | `cmd+8` | `alt+8` | `alt+8` |
| `tab.select9` | `terminal` | `cmd+9` | `alt+9` | `alt+9` |
| `tab.close` | `terminal` | `cmd+shift+w` | `ctrl+shift+w` | `ctrl+shift+w` |
| `tab.closeOthers` | `terminal` | – | – | – |
| `tab.closeRight` | `terminal` | – | – | – |
| `tab.closeSelected` | `terminal` | – | – | – |
| `tab.pin` | `terminal` | – | – | – |
| `tab.unpin` | `terminal` | – | – | – |
| `tab.mute` | `terminal` | – | – | – |
| `tab.unmute` | `terminal` | – | – | – |
| `browser.open` | `terminal` | – | – | – |
| `browser.reload` | `terminal` | – | – | – |
| `browser.focusAddress` | `editor` | `cmd+l` | `ctrl+l` | `ctrl+l` |
| `chat.new` | `terminal` | – | – | – |
| `whiteboard.open` | `terminal` | – | – | – |
| `databases.open` | `terminal` | – | – | – |
| `pane.splitRight` | `terminal` | `cmd+d` | `alt+shift+equal` | `ctrl+shift+d` |
| `pane.splitDown` | `terminal` | `cmd+shift+d` | `alt+shift+minus` | `ctrl+shift+o` |
| `pane.close` | `terminal` | `cmd+w` | – | – |
| `pane.zoom` | `terminal` | `cmd+shift+enter` | `ctrl+shift+enter` | `ctrl+shift+enter` |
| `pane.leave` | `editor` | `ctrl+b` | `ctrl+b` | `ctrl+b` |
| `pane.rename` | `terminal` | – | – | – |
| `pane.actions` | `terminal` | – | – | – |
| `pane.focusLeft` | `terminal` | `cmd+alt+left` | `alt+shift+left` | `alt+shift+left` |
| `pane.focusDown` | `terminal` | `cmd+alt+down` | `alt+shift+down` | `alt+shift+down` |
| `pane.focusUp` | `terminal` | `cmd+alt+up` | `alt+shift+up` | `alt+shift+up` |
| `pane.focusRight` | `terminal` | `cmd+alt+right` | `alt+shift+right` | `alt+shift+right` |
| `pane.focusNext` | `terminal` | – | – | – |
| `pane.focusPrevious` | `terminal` | – | – | – |
| `pane.back` | `terminal` | `cmd+bracketleft` | `alt+left` | `alt+left` |
| `pane.forward` | `terminal` | `cmd+bracketright` | `alt+right` | `alt+right` |
| `pane.undoClose` | `terminal` | `cmd+shift+t` | `ctrl+shift+t` | `ctrl+shift+t` |
| `agents.preview.cycle` | `terminal` | `cmd+shift+v` | – | – |
| `view.toggleSidebar` | `terminal` | `cmd+b` | `ctrl+shift+b` | `ctrl+shift+b` |
| `view.togglePanel` | `terminal` | `cmd+alt+b` | `alt+shift+b` | `alt+shift+b` |
| `view.panel.next` | `terminal` | – | – | – |
| `view.panel.previous` | `terminal` | – | – | – |
| `view.panel.files` | `terminal` | `cmd+shift+e` | `ctrl+shift+e` | `ctrl+shift+e` |
| `view.zoomIn` | `always` | `cmd+shift+equal`, `cmd+equal` | `ctrl+shift+equal`, `ctrl+equal` | `ctrl+shift+equal`, `ctrl+equal` |
| `view.zoomOut` | `always` | `cmd+minus` | `ctrl+minus` | `ctrl+minus` |
| `view.zoomReset` | `always` | `cmd+0` | `ctrl+0` | `ctrl+0` |
| `view.panel.vault` | `terminal` | – | – | – |
| `view.panel.usage` | `terminal` | – | – | – |
| `view.panel.git` | `terminal` | `ctrl+shift+g` | `ctrl+shift+g` | `ctrl+shift+g` |
| `view.panel.monitor` | `terminal` | – | – | – |
| `view.panel.search` | `terminal` | `cmd+shift+f` | `ctrl+alt+f` | `ctrl+alt+f` |
| `view.panel.collab` | `terminal` | – | – | – |
| `view.panel.whiteboard` | `terminal` | – | – | – |
| `browser.forwards` | `terminal` | – | – | – |
| `find.open` | `terminal` | `cmd+f` | `ctrl+shift+f` | `ctrl+shift+f` |
| `find.next` | `terminal` | `cmd+g` | – | – |
| `find.previous` | `terminal` | `cmd+shift+g` | – | – |
| `code.open` | `terminal` | `cmd+j` | `ctrl+shift+j` | `ctrl+shift+j` |
| `code.diff` | `terminal` | – | – | – |
| `code.gitGraph` | `terminal` | – | – | – |
| `git.graph` | `terminal` | – | – | – |

<!-- end of make tokens: commands -->

In terminals ([26](features/26-web-terminals.md)):

- Keys are encoded for the program's mode (legacy, application cursor and keypad, kitty keyboard protocol); the bytes are in [`vt-keys.json`](../web/src/__tests__/testdata/vt-keys.json). Shift+Enter is `CSI 13;2u` under the kitty protocol; Alt+Enter is `ESC CR`.
- Drag selects (double click a word, triple click a line; Shift-drag where the program takes the mouse); `terminal.copyOnSelect` copies on release. The wheel scrolls the scrollback (arrow keys on the alternate screen).
- ⌘/Ctrl-click opens paths (by default in the File Explorer's preview editor, `files.openLinks = "editor"`; media in a preview pane, or code in VS Code when `files.openLinks = "vscode"`) and URLs.
- `find.open` searches the terminal and its scrollback (ASCII case-insensitive): Enter older, Shift+Enter newer, Escape closes.
- Pasting or dropping files uploads them to the terminal's machine and pastes their paths (dropped files go to the terminal's directory); the right-click menu downloads paths and chosen files (folders as zips). The downloads panel is in the status bar.

With the mouse: double-click a pane title, tab or workspace to rename it; drag a pane by its header onto another pane (swap or split), a tab or `+`; drag tabs, workspaces and machines to reorder; Escape cancels. Right-click a pane header, tab, workspace or machine for its commands.

## HTTP and WebSocket endpoints

Hubs accept these endpoints over authenticated hublink sessions on `client.sock` and on the WSS endpoint while an administrator publishes them; the desktop app's built-in hub also serves them to its own windows over stdio. Every endpoint passes the hub's guards (Host, Origin, hublink peer authentication, [SECURITY.md](../SECURITY.md)); those marked *writes* are refused below the `operate` level (`403 forbidden`), and a request whose user has no level is refused altogether ([08](features/08-web-access-and-security.md#users-and-authorization)). Messages are in [architecture](architecture.md); `{id}` is a machine's id. `make check` fails when a route of the hub is missing here (`backend/scripts/reference.ts`).

### Hub

| Endpoint | Writes | Purpose |
| --- | --- | --- |
| `GET /ws` | – | Backend event channel (WebSocket): machines, agents, program windows, downloads, VS Code bridge, plugin events, and legacy settings/keybindings pushes; each message only to a page whose caller may read what it is of ([08](features/08-web-access-and-security.md#users-and-authorization)). |
| `GET /api/ui/ws` | – | UI-side event channel (WebSocket): `ping`/`pong`, `ui.settings`, `keybindings`, and `webApps` pushes only. |
| `GET /api/v1/term` | – | Terminal protocol (WebSocket) ([22](features/22-terminal-protocol.md)); opened with a grant on any machine, each message checked against the level on the machine it names, re-evaluated when the grants change; a passive `sub` starts no terminal core. |
| `GET /api/ui/config` | – | UI-side identity: `name`, `slug`, `version`, and `client` (`desktop`). |
| `GET /api/backend/config` | – | Backend runtime info: `version`, `hub_name` (the hub's name as its pairing offers, the Cloud's directory and its notifications carry it: the `remote.name` setting, else the computer's name, without control characters, at most 64 UTF-16 units, any script; `null` when there is none: a paired phone names the hub by it on every connection), `level` (the user's global level: `view`, `operate`, `admin` or `null` for tag-only users), `ssh_login` (false on Windows), `device_class` (`desktop` or `mobile`), `user`, and effective `capabilities`. |
| `GET /api/config` | – | Combined config: name, slug, version, `level` (the user's global level: `view`, `operate`, `admin` or `null` for tag-only users), `ssh_login` (false on Windows), `client` (`desktop`), `device_class` (`desktop` or `mobile`), `user`, and effective `capabilities`. |
| `GET /api/ui/settings` | – | UI-owned setting definitions (`owner: "ui"`, `scope: "app"`), values, problems, `level`, `file`, and `client`. |
| `PUT /api/ui/settings` | writes | Sets one UI-owned value (`{"key", "value"}`); refuses backend-owned keys (`400 owner`) and per-machine scopes (`400 scope`). |
| `DELETE /api/ui/settings` | writes | Removes one UI-owned value (`?key=`). |
| `DELETE /api/ui/settings/unknown` | writes | Removes unknown keys from the UI settings file, returning UI settings state. |
| `GET /api/backend/settings` | – | Backend-owned setting definitions (`owner: "backend"`), values (per machine too), problems, `level`, `file`, and `client`. |
| `PUT /api/backend/settings` | writes | Sets one backend-owned value (`{"key", "value", "machine"?}`); refuses UI-owned keys (`400 owner`). |
| `DELETE /api/backend/settings` | writes | Removes one backend-owned value (`?key=&machine=`). |
| `DELETE /api/backend/settings/unknown` | writes | Removes unknown keys from the settings file, returning backend settings state. |
| `GET /api/settings` | – | Setting definitions (with `owner` and `scope`), values (per machine too), problems, the user's `level`, and `client`. |
| `PUT /api/settings` | writes | Sets one value (`{"key", "value", "machine"?}`). |
| `DELETE /api/settings` | writes | Removes one value. |
| `DELETE /api/settings/unknown` | writes | Removes the keys of the settings file no setting has (an earlier or later version's), globally and in machines' entries. |
| `GET /api/keybindings` | – | Commands, default keys per platform, user rules, bindings in effect, conflicts, the user's `level`. |
| `PUT /api/keybindings` | writes | Replaces the user's rules. |
| `GET /api/web-apps` | – | UI-side Web Apps and Profile definitions (`{version: 1, apps, profiles, rev}`); desktop client only. |
| `PUT /api/web-apps` | writes | Replaces UI-side Web Apps and Profile definitions (`max 64 apps`, `max 64 profiles`, `safeWebUrl`, a profile's apps share one `userAgent`, icons are curated lucide names or raster `data:` URLs of at most 32 KiB, a body of at most 4 MiB, stored in `web-apps.json` mode `0600`); desktop client only, audited as `webapps.set` without logging URLs, broadcasts `{t: "webApps", rev}` to desktop windows. |
| `GET /api/perf` | – | The hub process's own use: `{"cpu_ms", "memory", "uptime_ms", "cpus"}` ([13](features/13-settings-and-appearance.md)). |

### Access

Backend-owned authorization endpoints ([08](features/08-web-access-and-security.md#users-and-authorization)); management endpoints require `admin` (and a `desktop` device class), audit every mutation (`access.*`), take effect immediately without restart, and reconcile open `/ws` pages via `{t: "access", rev, kind, level}` (`kind`: `reload`, `user`, `grant`, `tags`, `pair_request`, `pair_code` on every change of a pairing code — issued, claimed, approved, rejected, cancelled, expired, burned —, `remote` when the hub's remote publishing changes).

| Endpoint | Writes | Purpose |
| --- | --- | --- |
| `GET /api/access/capabilities` | – | Effective global level, `deviceClass`, allowed `operations`, and per-resource capabilities (`machines`, of the machines it holds a level on or names with `?machine=`; `workspaces`, `plugins`, plus optional `?tags=`) for the authenticated caller. |
| `GET /api/access` | – | Full authorization management snapshot (`users`, `grants`, `resourceTags`, `pendingPairRequests`, `limits`); `admin` only. |
| `GET /api/access/users` | – | Lists users in `access_users`; `admin` only. |
| `POST /api/access/users` | writes | Creates a user (`{"id", "name"?, "defaultLevel"?, "disabled"?}`); `admin` only. |
| `PATCH /api/access/users/{uid}` | writes | Updates a user's display name, default level or `disabled` flag (disabling revokes access and closes open `/ws` sessions immediately); `admin` only. |
| `DELETE /api/access/users/{uid}` | writes | Deletes a user and their named grants (`?keepGrants=1` keeps grants); `admin` only. |
| `GET /api/access/grants` | – | Lists tag-based grant rules in `access_grants`; `admin` only. |
| `PUT /api/access/grants` | writes | Upserts a grant rule (`{"subject", "tag", "level"}`); `tag` accepts `*`, a single tag, or comma-separated multi-tag conjunctions (`gpu,prod`); `admin` only. |
| `DELETE /api/access/grants` | writes | Deletes a grant rule (`?subject=&tag=`); `admin` only. |
| `GET /api/access/tags` | – | Lists custom resource tags (`?kind=&resourceId=`); `admin` only. |
| `PUT /api/access/tags` | writes | Replaces custom tags on a machine, workspace or plugin (`{"kind", "resourceId", "tags"}`); `admin` only. |
| `DELETE /api/access/tags` | writes | Removes one tag (`&tag=`) or all custom tags from a resource (`?kind=&resourceId=`); `admin` only. |
| `GET /api/access/pair-requests` | – | Lists non-expired pending device pairing requests (prunes entries past the 24-hour TTL); `admin` only. |
| `POST /api/access/pair-requests/{rid}/approve` | writes | Approves a pending pairing request, binds it to an active user (`{"user"}`), invokes the `paired_devices` hook and removes the pending entry; `admin` only. |
| `DELETE /api/access/pair-requests/{rid}` | writes | Rejects and deletes a pending pairing request; `admin` only. |
| `GET /api/access/pair-codes` | – | Lists the one-time pairing codes, live and decided in the last 10 minutes, every administrator's (`{rev, codes, limits: {max, ttlMs, approvalMs, lockedUntil?}}`; a code's view, never the code itself, with `claim` once a device presented it: its key's `fingerprint`, name, transport, remote and `decideBy`) ([46](features/46-remote-mode.md#pairing-codes)); `admin` only. |
| `POST /api/access/pair-codes` | writes | Issues a pairing code for a user (`{"user"?, "deviceClass"}`; `user` defaults to `owner`, which is created on approval when missing) and answers `201 {rev, code, secret, offer, level, defaultGrant}`: the 10-character code (shown once), the pairing text (`veldr-pair:<base64url(JSON)>`, which the QR code holds), the user's level on the hub and whether the `*` admin grant gives it; `remote_not_published` when no endpoint fits the device class (a phone needs WSS, a desktop WSS or SSH), `pairing_codes_full` beyond 4 live codes; audited as `access.pair_code_issue`; `admin` only. |
| `GET /api/access/pair-codes/{cid}` | – | One pairing code (`{rev, code}`); `admin` only. |
| `POST /api/access/pair-codes/{cid}/approve` | writes | Approves the claim of a pairing code after the administrator compared the key's fingerprint: registers the device in `paired_devices` for the code's user and answers `{rev, approved: {…, deviceId}, code}`; `pairing_code_not_claimed`, `pairing_code_expired`, `conflict` (approved already, or in progress); audited as `access.pair_code_approve`; `admin` only. |
| `DELETE /api/access/pair-codes/{cid}` | writes | Cancels an unclaimed pairing code or rejects a claimed one (`{rev, code}`), audited as `access.pair_code_cancel`; `admin` only. |
| `GET /api/remote` | – | The hub's remote publishing (`RemoteStatus`): its id, key and fingerprint; SSH (`remote.ssh`, client.sock, the binary and the `authorized_keys` options of a restricted key, an error code: `ssh_unsupported_platform`, `ssh_listen_failed`); the WSS endpoint (address, URLs pairing offers name, the self-signed certificate's pin, the certificate's subject, names and end, an error code: `wss_address_in_use`, `wss_listen_denied`, `wss_cert_unreadable`, `wss_cert_key_pair`); pairing (codes, requests, limits); Cloud connectivity (`remote.cloud.url`, `remote.cloud.publish`, signed-in account, pending device-code login, signaling connection, active WebRTC sessions, RTC helper availability, error) ([46](features/46-remote-mode.md#publishing-a-hub-both-hosts)); `admin` only. |
| `POST /api/remote/cloud/login` | writes | Starts a Cloud device-code login against `remote.cloud.url`, polls in the background until approved, denied, expired or cancelled, stores credentials in `hub-cloud.json` (`0600`) and answers `{userCode, verificationUrl, verificationUrlComplete, expiresAt}`; audited as `remote.cloud_login`; `admin` only. |
| `DELETE /api/remote/cloud/login` | writes | Cancels a pending Cloud device-code login; audited as `remote.cloud_login_cancel`; `admin` only. |
| `POST /api/remote/cloud/logout` | writes | Signs out of Cloud (best-effort remote logout and unpublish), removes `hub-cloud.json`, closes Cloud WebRTC sessions and stops signaling; audited as `remote.cloud_logout`; `admin` only. |
| `POST /api/remote/cloud/pair` | writes | Starts a Cloud QR pairing session (`{"user"?, "deviceClass"?}`, defaults `owner` / `mobile`), including optional trusted WSS `directEndpoints`, and answers `201 {sessionId, qrPayload, qrText, expiresAt}`; audited as `remote.cloud_pair_start`; `admin` only. |
| `GET /api/remote/cloud/pair/{sid}` | – | Polls a Cloud QR pairing session (`{sessionId, status, deviceName?, fingerprint?, devicePubkey?, deviceClass?, expiresAt}`) so an administrator can compare the claimed device's key fingerprint before confirming; `admin` only. |
| `POST /api/remote/cloud/pair/{sid}/confirm` | writes | Confirms a claimed Cloud QR pairing session (`{"user"?, "expectedDevicePubkey"?}`): registers the claimed device in local `paired_devices` (creating `owner` if missing, audited as `device.pair` with `via: "cloud_qr"`), confirms on Cloud (rolling back local registration if Cloud fails), then keeps a `mobile` device's claimed push key (a 32-byte X25519 key; [53](features/53-mobile-pwa.md#notifications)) and answers `{device, session}`; audited as `remote.cloud_pair_confirm`; `admin` only. |
| `GET /api/devices` | – | Lists paired hublink devices together with `hubId`, X25519 static `pubkey`, `rev`, `readOnly`, `maxDevices` and `online` (the ids of the devices with an open session) ([46](features/46-remote-mode.md)); `admin` only. |
| `DELETE /api/devices/{did}` | writes | Revokes and deletes a paired device and immediately disconnects all of its active hublink sessions, audited as `device.revoke`; `admin` only. |
| `PUT /api/push/target` | writes | The calling phone's own lock-screen notification target ([53](features/53-mobile-pwa.md#notifications)): `{"routingId", "pushPubkey"}`, the Cloud routing id of its Web Push subscription and the push key it holds, which must be the one its Cloud pairing carried (`409 push_key_mismatch`; a phone paired without the Cloud has none, `409 push_unavailable`); answers `{enabled}`. The device is the session's, never the request's; only a paired `mobile` device's session (`403 device_class_denied` for desktop devices), at `view` or above, a tag-scoped user's too; audited as `device.push` (`state: "set"`) when it changes the target or is refused, not when the phone reports the same target again (it does on every connection). |
| `DELETE /api/push/target` | writes | Clears the calling phone's routing id (it switched notifications off), keeping its push key; answers `{enabled: false}`; as `PUT`, audited as `device.push` (`state: "cleared"`) when there was a routing id to clear. |
| `PUT /api/push/presence` | – | Whether the calling phone shows its app ([53](features/53-mobile-pwa.md#notifications)): `{"foreground"}`, `false` when its page is hidden (another app in front, the phone locked), `true` when it is shown again; answers `{foreground}`. It sets the state of the hublink session the request came over, in memory until the session ends (a session starts shown); while a phone has a session that shows its app, the hub holds its lock-screen notifications back and tells them once it has none. Only a paired `mobile` device's session (`403 device_class_denied` for desktop devices, `403 forbidden` without a session), at `view` or above, a tag-scoped user's too; the body names no device (`400 bad_request`). Not audited: the phone reports it at every change of its page. |

### Machines

| Endpoint | Writes | Purpose |
| --- | --- | --- |
| `GET /api/machines` | – | The state, agent info and terminal core state of every machine the caller holds a level on (as `/ws` lists them); never-connected machines carry `code` `invalid_target` or `local_unsupported`, machines whose build could not be deployed `failure` (`platform_unsupported`, `cpu_unsupported`, `libs_missing`, `build_unavailable`) with `error`; a connecting machine `deploy`, what its dial is doing (`step`: `probe`, `download`, `upload` with `sent` and `total` bytes, `install`, `start`); an auto-retrying error `retrying: true`; a user-interrupted machine `stopped: true`. |
| `POST /api/machines` | writes | Adds and stores an SSH machine (`{"target", "label"}`). |
| `PUT /api/machines/order` | writes | Stores the machines' order (`{"order": [ids]}`, each once). |
| `GET /api/ssh/hosts` | writes | Host aliases of the hub host's ssh configuration not yet machines (`[{"alias", "hostname"?, "user"?}]`) ([02](features/02-multi-machine-transport.md)). |
| `DELETE /api/m/{id}` | writes | Removes a stored machine. |
| `PUT /api/m/{id}/label` | writes | Renames a machine. |
| `PUT /api/m/{id}/target` | writes | Replaces an SSH machine's target atomically with a new id at the same position in the order (keeping a custom label and the machine's own settings, which move to the new id; forgets the old id in every feature including vault grants). |
| `PUT /api/m/{id}/enabled` | writes | Enables or disables a machine. |
| `GET /api/m/{id}/auth` | writes | Interactive ssh login (WebSocket, `?cols=&rows=`); `501 ssh_login_unsupported` on Windows. |
| `POST /api/m/{id}/auth/login` | writes | The ssh sign-in a page answers the prompts of ([02](features/02-multi-machine-transport.md#ssh-login)). `{}` starts one (ending the machine's earlier one); `{"login", "value", "remember"?}` answers the prompt it waits on (`value` at most 4096 bytes). Each answer is the next prompt, `{"login", "prompt": {"kind": "password"\|"passphrase"\|"other", "text", "remember"}}` (`text`: ssh's own words; `remember`: whether the answer can be kept), or the end, `{"done": true, "ok", "code"?, "detail"?, "saved"?, "save_error"?}`: `code` is `denied`, `host_key` (a new or changed host key, which only the terminal settles), `timeout`, `cancelled` or `failed` with ssh's last words in `detail`; `saved` when the remembered answer was sealed in the vault, else `save_error` with why not (`vault_locked`, `no_passphrase`, `plugin_disabled`, …). `409 login_gone` for an answer to no waiting prompt, `400 not_ssh`, `501 ssh_login_unsupported` on Windows. No answer carries a secret. Audited as `machine.ssh.login` (`step`, the prompt's kind, the outcome). |
| `DELETE /api/m/{id}/auth/login` | writes | Ends the machine's sign-in under way (`?login=` only that one): `{"cancelled"}`. |
| `GET /api/m/{id}/auth/secret` | writes | Whether the machine has a saved sign-in secret and whether the vault can keep or give one now: `{"saved": {"kind": "password"\|"passphrase", "updated"} \| null, "vault": "unlocked"\|"locked"\|"setup"\|"off"\|"unavailable"}`; never the secret. |
| `DELETE /api/m/{id}/auth/secret` | writes | Forgets the machine's saved sign-in secret (`{"removed"}`); works while the vault is locked. Audited as `machine.ssh.forget`. |
| `GET /api/m/{id}/hc` | – | Terminal core: installed, running, version. The machine's management (category `machines`): refused to mobile devices. |
| `POST /api/m/{id}/hc/{action}` | writes | `start`, `stop` or `restart` the terminal core. The machine's management (category `machines`): refused to mobile devices (`403 device_class_denied`). |
| `GET /api/m/{id}/privacy` | – | macOS Full Disk Access of the agent (`files`) and the terminal core (`terminals`): `granted`, `denied` or `unknown`; `hc` is the terminal core's executable. Starts no terminal core. |

### Files

| Endpoint | Writes | Purpose |
| --- | --- | --- |
| `GET /api/m/{id}/file` | – | A file (`?path=`, `&download=1` as attachment, `&max_size=` byte cap returning `413` if larger) with HTTP ranges; `404` missing, `403` denied, `502` machine error; a failure is plain text with its code in `X-Error-Code`. |
| `GET /api/m/{id}/list` | – | A directory's entries (`?path=`), at most 20 000; `not_found`, `not_dir` (a file), `denied`. |
| `GET /api/m/{id}/download` | – | One file, or several paths as a zip (`?path=`…, `&dl=<id>` to follow on `/ws`); a failure is plain text with its code in `X-Error-Code`. |
| `POST /api/m/{id}/upload` | writes | Writes the body to a file (`?name=`, `&dir=` absolute, else the upload directory). |

### VS Code and program windows

| Endpoint | Writes | Purpose |
| --- | --- | --- |
| `GET /api/m/{id}/code/status` | – | Whether code-server is installed and runs. The VS Code routes answer `404 plugin_disabled` while `plugins.vscode.enabled` is off. |
| `POST /api/m/{id}/code/start` | writes | Installs and starts code-server. |
| `POST /api/m/{id}/code/stop` | – | Releases code-server (allowed to viewers). |
| `/m/{id}/code/` | writes | code-server behind the hub's proxy (`/m/{id}/code` redirects here). |
| `POST /api/m/{id}/bridge` | writes | A command for a VS Code window (open, diff, Git Graph); the reply names the window that took it ([05](features/05-vscode-panes.md)); `no_window`, `timeout`, `command_failed`, `code_server_unavailable`. |
| `GET /api/gui` | – | Program windows of every machine whose windows the caller may view. |
| `POST /api/m/{id}/gui/enable` | writes | Gives open terminals the display (`{"terminals": [...]}`, empty for all). |
| `POST /api/m/{id}/gui/override` | writes | Overrides the machine's program windows for now (`{"paused", "noGPU", "blockedGPUs": [UUID...]}`, absent members stay; in the hub's memory until restored or the hub restarts); answers the machine's state. |
| `POST /api/m/{id}/gui/restart` | writes | Switch now: restarts the display with the kind and GPU asked for though programs use it (their windows go); answers the machine's state. |
| `GET /m/{id}/gui/{win}` | – | A program window's page. |
| `GET /m/{id}/gui/{win}/ws` | – | A window's frames, events and input (WebSocket; `?video=` the streams the browser decodes). |
| `POST /m/{id}/gui/{win}/close` | writes | Asks a window to close. |

### Plugins

Plugin routes answer `404 plugin_disabled` while their plugin is off; changes are audited as `<plugin>.<action>` with their outcome ([27](features/27-plugins.md)). Errors are `{error, message}`: the UI shows the code's text, the message is for the log.

| Endpoint | Writes | Purpose |
| --- | --- | --- |
| `POST /api/m/{id}/p/files/stat` | – | State of 1–200 paths (`{"paths"}`) for the explorer's poll; a POST only for size ([28](features/28-file-explorer.md)). |
| `POST /api/m/{id}/p/files/usage` | – | Properties: what 1–1000 paths (`{"paths"}`) hold, themselves included (`items` (each path's own state), `files`, `dirs`, `links`, `others`, `size`, `disk`, `skipped` (folders on another file system, not entered), `unreadable`, `partial` (`entries`, `time`): totals are then at least these); never follows symlinks, at most 2 walks per machine (`429 busy` after 3 s), capped at 200000 entries / 10 s; `outdated` from a node of an earlier release ([28](features/28-file-explorer.md)). |
| `GET /api/m/{id}/p/files/find` | – | Bounded recursive file and directory search below `?dir=` (`&query=`, `&limit=` 1–500, default 50, `&match=fuzzy\|name`, `&regex=1`, `&hidden=1`, `&exclude=`); `match=fuzzy` (default, for `@` path completion) respects `.gitignore` and caps at 2000 entries / 2 s, `match=name` (for the explorer's whole-project filename filter) honors `hidden` and `exclude` and caps at 50000 entries / 5 s; never follows symlinks; invalid regex answers `400 bad_regex`. |
| `POST /api/m/{id}/p/files/{action}` | writes | `mkdir` (`"unique"`), `mkdirs`, `create`, `rename`, `move`, `copy`, `trash`, `untrash` (`{"paths", "dests"}`: what `trash` answered, each back to the path of the same index; `outdated` from a node of an earlier release), `remove`; never replaces existing names. |
| `POST /api/m/{id}/p/files/write` | writes | Saves the body (≤ 32 MiB, streamed through the hub) to `?path=` if it still has `&mtime=&size=` (milliseconds since 1970, below 0 before it; bytes) (`&new=1`, `&force=1`); else `409 conflict`. |
| `POST /api/m/{id}/p/files/upload` | writes | Writes the body (≤ 64 GiB) to `?path=` under a free name, or over it with `&replace=1`. |
| `GET /api/m/{id}/p/files/reveal` | – | `{"available"}`: whether Reveal in Finder is offered (the hub's own machine, a client on the hub host). |
| `POST /api/m/{id}/p/files/reveal` | writes | Shows `{"path"}` in the hub host's file manager. |
| `GET /api/m/{id}/p/git/{read}` | – | Git reads ([31](features/31-git.md)): `repo`, `status`, `log`, `show`, `blob`, `branches`, `tags`, `stashes`, `diffStat`, `watch`, `repos` (the repositories below `?dir=`, found by their `.git` without running git: `&depth=` 1–4, default 3, `&limit=` ≤ 512, default 256, `&hidden=1` searches dot directories; at most 4000 directories looked at, `truncated` when a bound stopped it). |
| `GET /api/m/{id}/p/git/raw` | – | Git read ([31](features/31-git.md)): the bytes of `?path=` (from the top level `?repo=`) in `?source=` `index`, `head` or a revision (`&parent=` its parent's; not the working tree, which `GET /api/m/{id}/file` serves), at most 64 MiB (`413 too_large` above, `404 not_found` for a file the version does not have), streamed as git prints them; typed by its extension as the file route types it (HTML as text, a sandboxing CSP except for PDFs), `nosniff`, `ETag` the blob's object id (`If-None-Match` with it: `304`). As `blob`, refused (`403`) for a file of the hub's own state on its host as the file routes refuse it. |
| `POST /api/m/{id}/p/git/summaries` | – | Git read with a JSON body `{"repos": [...]}` (≤ 64 top levels): each repository's branch, ahead, behind and counts of staged, unstaged, untracked and conflicted files from a status without ignored files, or its `error` code; three at a time, 20 s for all. |
| `POST /api/m/{id}/p/git/{change}` | writes | Git changes (JSON ≤ 5 MiB): `stage`, `unstage`, `applyPatch`, `discard`, `commit`, `checkout`, `branchCreate`, `branchDelete`, `branchRename`, `merge`, `rebase`, `abort`, `continue`, `cherryPick`, `revert`, `reset`, `tagCreate`, `tagDelete`, `stashPush`, `stashApply`, `stashPop`, `stashDrop`, `fetch`, `pull`, `push`. |
| `GET /api/p/browser/forwards` | – | Port forwards (`mode`, optional `label`, `rev`), the kept manual forwards that could not be made again (`unrestored`: `{m, port, local, mode, label?, created, error, detail?, attempts, retrying}`) and whether this client can use them ([32](features/32-browser-and-ports.md)). |
| `POST /api/m/{id}/p/browser/forwards` | writes | Makes or reuses the forward of `{"port", "local"?, "label"?, "mode"?}`; without `local` it listens on the same port number when free (a port below 1024 on the one 10000 above it: 80 on 10080), else on another; hub-host clients only (`403 forward_local_only`), at most 32. |
| `PUT /api/m/{id}/p/browser/forwards/{port}` | writes | Creates or updates a forward (`{"local"?, "label"?, "mode"?}`); strict local rebind fails `409 port_in_use` while preserving the existing forward; a manual forward is kept and made again when the hub starts (audited as `browser.forward_restore`), and for one that could not be made again the request is the user's retry, on the local port it had unless `local` names another; hub-host clients only (`403 forward_local_only`), audited as `browser.forward_set` without logging raw labels. |
| `DELETE /api/m/{id}/p/browser/forwards/{port}` | writes | Stops a forward and its connections and forgets it when it was kept (also one that could not be made again), broadcasting `{t: "forwards", rev, stopped}`. |
| `GET /api/m/{id}/p/browser/listening` | – | TCP ports the user's programs listen on, each with its `process` (the program's name) and `pid` when known; `?probe=1` adds detected `protocol` (`http`, `https`, `other`, `unknown`) cached for 30 s (`unknown` on older nodes without `probe`). |
| `POST /api/m/{id}/p/browser/listening/{port}/stop` | writes | Ends the program listening on the port: `{"pid"}` as the listing gave it, sent `SIGTERM` only when a new read finds that process on the port (`404 not_found` when nothing of the user listens there, `409 stale` when another process does, `400 invalid_pid` for the node, the hub or what runs them, `403 permission_denied`); audited as `browser.listener_stop` with the port and the pid. |
| `GET /api/m/{id}/p/monitor/metrics` | – | Live CPU, memory, GPU, network and disk figures; `?summary=1` returns lightweight CPU, memory and GPU headline metrics for the closed status bar item without spawning disk, network, battery or deep sensor scans ([34](features/34-system-monitor.md)). |
| `GET /api/m/{id}/p/monitor/processes` | – | The machine's process table. |
| `POST /api/m/{id}/p/monitor/signal` | writes | Sends an allowlisted signal (`{"pid", "signal"}`, default `TERM`); `pid` > 1. |
| `POST /api/m/{id}/p/search/search` | – | Project Search: the files below `dir` whose contents match `query` (`regex`, `caseSensitive`, `wholeWord`, `include` and `exclude` comma-separated globs, `maxResults` up to 5000, 2000 by default; JSON of at most 16 KiB; reads only, allowed to viewers); answers `engine` (`rg` or `builtin`), `dir`, `files` (`path` relative to `dir`, `matches` with `line`, `col`, `preview`, `ranges`), `matchCount`, `truncated` and `reason` (`max_results`, `timeout`, `max_files`); failures `bad_regex`, `bad_glob`, `not_found`, `not_dir`, `denied`, `busy`, and 504 `timeout` after 45 s ([41](features/41-project-search.md)). |
| `GET /api/p/usage` | – | AI usage snapshot (accounts, windows, pace, status pages, alerts); `?watch=1` marks a panel open; `ETag` ([29](features/29-ai-usage.md)). |
| `GET /api/p/usage/cost` | – | Log cost at API prices by day, provider, model, project and machine (`?days=` 1–90, `&tz=`), and each machine's quarters of an hour with spend since `recentSince` (8 days back) by provider; `ETag`. |
| `POST /api/p/usage/refresh` | writes | Polls every machine now, at most every 30 s (`202 {queued, at}`). |
| `POST /api/m/{id}/p/usage/agy-read` | writes | The same poll, reading Antigravity with `agy` on that machine once, whatever `usage.antigravityCli` says (`202 {queued, at}`). |
| `GET /api/m/{id}/p/usage/deepseek-key` | reads | Whether the machine has a saved DeepSeek key file (`{"saved"}`); never returns the key. |
| `PUT /api/m/{id}/p/usage/deepseek-key` | writes | Writes the machine's DeepSeek key (`{"key"}`, `""` removes); never read back. |
| `GET /api/m/{id}/p/usage/session` | – | One agent session's use at API prices (`?kind=claude\|codex\|grok\|kimi\|agy\|opencode`, `&session=` UUID or OpenCode `ses_*`, or unambiguous `&cwd=` and optional `&pid=`). |
| `GET /api/m/{id}/p/agents/resolve` | – | Whether a session's transcript exists and ran in a directory (`?kind=&session=&cwd=`): `{ok}` or `{ok: false, code}` ([33](features/33-workspace-restore.md)). |
| `GET /api/m/{id}/p/agents/tail` | – | Bounded read-only transcript pages for up to 8 unambiguous sessions (`?s=<kind>~<session>~<from>[~b]&wait=<ms>`, woken via `fs.watch` on the transcript directory during long-polls): `{tails}` ([35](features/35-agent-native-view.md)). |
| `GET /api/m/{id}/p/agents/candidates` | – | The sessions offered for the agent in a terminal (`?terminal=<address>`), ranked, at most 8: `{kind, candidates: [{id, reason, cwd?, started?, modified?, title?}], code?}` ([35](features/35-agent-native-view.md)). |
| `POST /api/m/{id}/p/agents/choose` | writes | The user's choice of the session of the agent in a terminal (`{terminal, session}`, `""` for none of them), kept by the machine for the agent's process: `{ok}` or `{ok: false, code}` ([35](features/35-agent-native-view.md)). |
| `GET /api/m/{id}/p/history` | – | The machine's terminal output snapshots and whether herdr-core restores screens itself ([36](features/36-terminal-history.md)). |
| `GET /api/m/{id}/p/history/read` | – | One generation's bytes (`?terminal=&generation=current\|previous`), ≤ 2 MiB, as a sandboxed attachment. |
| `DELETE /api/m/{id}/p/history` | writes | Removes one terminal's (`?terminal=`) or all snapshots. |
| `POST /api/m/{id}/p/history/adopt` | writes | Gives terminal `?to=` the newest snapshot of `&from=` (which it replaced) as its previous one, and removes `from`'s. |

### Agent chats

The chat plugin ([37](features/37-agent-chats.md)). GETs never start a machine's chat host and answer `409 not_running` without one; changes start it; they are refused below `operate`.

| Endpoint | Writes | Purpose |
| --- | --- | --- |
| `GET /api/m/{id}/p/chat/agents` | – | Agent kinds the chat host can start, with version or reason (`not_found`, `unsupported`); hub-cached (bypass with `?refresh=1`). |
| `POST /api/m/{id}/p/chat/agents` | writes | The same, starting the host (optional `?refresh=1`). |
| `GET /api/m/{id}/p/chat/models` | – | Cached model list for an agent kind (`?kind=`), starting no host or agent. |
| `POST /api/m/{id}/p/chat/models` | writes | Refreshes or fetches the model list for an agent kind (`{kind, cwd?, refresh?}`), starting the host and probing the agent. |
| `GET /api/m/{id}/p/chat/chats` | – | The machine's chats, latest first. |
| `POST /api/m/{id}/p/chat/sessions` | writes | A page of an agent's sessions for a directory (`?kind=&cwd=&cursor=`, optional `&refresh=1` to bypass the hub cache); a change because listing may run the agent. |
| `POST /api/m/{id}/p/chat/new` | writes | A new chat (`{kind, cwd, resume?, import?, options?: {model?, effort?, mode?, models?}, workspace?}`; `models`: at most 64 models to start with, in order, when the agent does not offer `model`). When `workspace` has linked vault presets and the vault is unlocked, injects resolved preset env vars into the new agent process (never persisted to disk) and returns an optional non-secret `vault` summary. In a `workspace` whose Collaboration MCP is on the chat collaborates: its agent gets the collaboration MCP server, and the hub registers the agent session of the chat's id, bound to the machine's node ([47](features/47-agent-collab.md#collaborating-chats)); so do fork's and switch's chats there. |
| `POST /api/m/{id}/p/chat/fork` | writes | Forks a chat (`{chat, upToSeq?, title?, workspace?, side?}`) into a new chat using native session fork where supported or a context-seeded fallback. With `side` it is a side chat (`/btw`, [37](features/37-agent-chats.md)): forked through the chat's newest finished turn also while a later one runs (`upToSeq` is ignored), by the agent's own fork only (`unsupported` without one, `busy` before a turn has finished), and marked `sideOf` the chat in its state. |
| `POST /api/m/{id}/p/chat/switch` | writes | Exports a chat's conversation digest and creates a new chat of `targetKind` (`{chat, targetKind, options?, upToSeq?, maxBytes?, workspace?}`) seeded once with that context. |
| `GET /api/m/{id}/p/chat/export` | – | Bounded Markdown digest (`?chat=`, optional `&upToSeq=&maxBytes=`) or lossless raw JSON (`&format=json`) of a chat's conversation. |
| `GET /api/m/{id}/p/chat/events` | – | One page of a chat's stored events strictly before `&before=` or after `&after=` (`?chat=`, optional `&limit=`, 1–1000), starting no host; redacts `stderr` for viewers. |
| `POST /api/m/{id}/p/chat/close` | writes | Ends a chat's agent, keeping the chat (`?chat=`). |
| `POST /api/m/{id}/p/chat/collab` | writes | Lets a chat made while its workspace's Collaboration MCP was off collaborate ([47](features/47-agent-collab.md#collaborating-chats)): `{chat, workspace}`, in a workspace whose switch is on now (`409 collab_mcp_disabled` otherwise), by a caller who may collaborate there (`403 forbidden`); the chat host keeps it with the chat and starts its agent again with the collaboration server if it runs (chatproto `collab`), and the chat is registered as its agent session. `{chat, restarted}`; `409 chat_host_outdated` from a chat host of an earlier build. |
| `DELETE /api/m/{id}/p/chat/chat` | writes | Forgets a chat and its log; the agent's own session stays. A collaborating chat's agent session is closed. |
| `POST /api/m/{id}/p/chat/archive` | writes | Ends the agent and keeps the chat archived. |
| `POST /api/m/{id}/p/chat/unarchive` | writes | Takes an archived chat back. |
| `POST /api/m/{id}/p/chat/seen` | writes | Marks a chat seen up to `&seq=`. |
| `POST /api/m/{id}/p/chat/handoff` | writes | Ends the agent so its session continues in a terminal; `409 busy` during a turn. |
| `POST /api/m/{id}/p/chat/trust` | writes | Trusts a directory and those below (`?cwd=`); unsafe folders get `403 unsafe_folder`. |
| `POST /api/m/{id}/p/chat/untrust` | writes | Takes back the trust covering a directory. |
| `GET /api/m/{id}/p/chat/trusted` | – | Trusted folders (`{trusted: [{cwd, at}]}`). |
| `POST /api/m/{id}/p/chat/trusted` | writes | The same, starting the host. |
| `POST /api/m/{id}/p/chat/host/stop` | writes | Stops the chat host; `409 busy` while a chat works. |
| `GET /api/p/chat/hosts` | – | The chat host and its active sessions of every machine whose chats the caller may view, starting none. |
| `GET /api/p/chat/states` | – | The chat states of every machine whose chats the caller may view, as last read, with revisions continued on `/ws`; a discovery read. |
| `GET /api/p/chat/ws` | – | The chat WebSocket, one per page ([architecture](architecture.md#chats-backendsharedprotochatproto-backendfeatureschat)): subscriptions (≤ 64, 32 per machine; cold attaches accept `tail` and `around` for local-first windowing) and commands; opened with a grant on any machine, each attach refused `forbidden` below `view` and each command below `operate` on the machine it names, re-evaluated when the grants change. |

### Variable vault

Semantics (sessions, proofs, unlock entries, approvals, exemptions) are in [30](features/30-variable-vault.md). *Gated* routes answer `401 vault_session` without an open `X-Vault-Session`; *passphrase* means a session opened with the passphrase, not a proof or unlock. Values leave only through `reveal` and `export`, each recorded in the access log first. A request that would write over a vault file that changed meanwhile answers `409 vault_changed`; the next one takes the file as it is.

| Endpoint | Writes | Purpose |
| --- | --- | --- |
| `GET /api/p/vault` | – | Status, variables (never values), groups, presets, workspace links, session, authenticators, guard rule, exemptions, idle and auto-lock times, unlock ways; `503` with `unavailable`, `version`, `invalid` or `failed` when the store does not open. |
| `PUT /api/p/vault/vars/{name}` | writes, gated | Creates, changes or renames (`to`) a variable, including optional `group` (`""` ungroups). Names `^[A-Za-z_][A-Za-z0-9_]*$` (≤ 128), values ≤ 64 KiB. Widening access or assigning into a group used by a linked workspace preset needs a proof or the passphrase under the verify-every-Allow rule. |
| `DELETE /api/p/vault/vars/{name}` | writes, gated | Removes a variable. |
| `POST /api/p/vault/vars/delete` | writes, gated | Removes several variables: body `{names[]}` (at most 1000). Answers `{deleted[], missing[]}`: a name that is not there is skipped and listed as missing. Each removal is audited as `vault.deleted`; the pages are told once. |
| `POST /api/p/vault/vars/{name}/reveal` | writes, gated | Returns the value; logged as `revealed` before it is sent. |
| `POST /api/p/vault/groups` | writes, gated | Creates a variable group (`{name, description?}`); at most 128 groups. |
| `PUT /api/p/vault/groups/{id}` | writes, gated | Renames or updates a group's description. |
| `DELETE /api/p/vault/groups/{id}` | writes, gated | Deletes a group; its variables remain in the vault as ungrouped and the group is removed from presets. |
| `POST /api/p/vault/groups/assign` | writes, gated | Moves variables (`{names, group}`) to a group or ungroups them (`group: ""`) atomically; moving into a group used by a linked preset needs the passphrase under the verify-every-Allow rule. |
| `POST /api/p/vault/presets` | writes, gated | Creates a preset (`{name, description?, variables?, groups?}`); at most 128 presets. |
| `PUT /api/p/vault/presets/{id}` | writes, gated | Updates a preset; adding variables or groups to a preset linked to workspaces needs the passphrase under the verify-every-Allow rule. |
| `DELETE /api/p/vault/presets/{id}` | writes, gated | Deletes a preset and unlinks it from workspaces. |
| `PUT /api/p/vault/workspaces/{machine}/{workspace}` | writes, gated | Sets the presets linked to a workspace (`{presets}`, empty unlinks; ≤ 32 per workspace); adding links needs the passphrase under the verify-every-Allow rule. |
| `POST /api/p/vault/export` | writes, passphrase | An encrypted export file (Argon2id, AES-256-GCM) of the named variables; file passphrase ≥ 12 characters; ≤ 16 MiB. |
| `POST /api/p/vault/import/preview` | writes, passphrase | What an export file holds and how its machines map here, never values. |
| `POST /api/p/vault/import` | writes, passphrase | Imports chosen variables (`import`, `overwrite`, `rename`, `skip`) in one write; any refusal changes nothing. |
| `POST /api/p/vault/session` | writes | Opens a session with `{"passphrase"}`, an authenticator's `{"proof"}` while unlocked, or `{"unlock"}` (an authenticator's unlock entry within `vault.passphraseDays`) while locked. Failures back off up to 5 min (`429 wait`). |
| `DELETE /api/p/vault/session` | writes | Ends the request's session. |
| `POST /api/p/vault/passphrase` | writes | Sets (≥ 8 characters) or changes the passphrase, resealing every value; ends other sessions. |
| `POST /api/p/vault/lock` | writes | Locks, forgetting the key and ending every session; `{"forget": true}` also ends the passphrase's window. |
| `POST /api/p/vault/proof` | writes | Issues a one-time nonce (120 s) for a WebAuthn or desktop proof: `session`, `answer`, `reveal`, `change`, `register`. |
| `GET /api/p/vault/proof/{nonce}` | – | What a nonce is for; answered only to the desktop app, for its system prompt. |
| `POST /api/p/vault/authenticators` | writes, passphrase | Adds a WebAuthn credential (bound to the request's origin, with PRF) or the desktop authenticator, with its unlock entry. |
| `DELETE /api/p/vault/authenticators/{id}` | writes, passphrase | Removes an authenticator and its unlock entries. |
| `POST /api/p/vault/guard` | writes, passphrase | Sets the rule that every Allow needs a proof or the passphrase; ending it needs the passphrase. |
| `POST /api/p/vault/exempt` | writes, passphrase | Exempts an app (a process name; shells and interpreters refused) on named machines; needs the passphrase; at most 64. |
| `DELETE /api/p/vault/exempt/{id}` | writes, passphrase | Ends an exemption. |
| `GET /api/p/vault/requests` | – | MCP requests waiting for an answer. |
| `POST /api/p/vault/requests/{id}` | writes, gated (but `deny`) | Answers `once`, `always` or `deny`; allowing needs a session, a proof or the passphrase (only the last two under the verify-every-Allow rule). First answer wins. |
| `GET /api/p/vault/log` | gated | The access log, newest first: who asked (machine, tool, client, process chain), names and the result; never values. |
| `GET /api/p/providers` | – | The AI provider registry ([44](features/44-ai-providers.md)): every entry (API endpoints, coding agents, the local engine) with what it can do and whether it can be used now, never a key (whether one is set; its first and last characters to admins), the purposes, and what can be added. |
| `POST /api/p/providers` | admin | Adds an entry: `{type, name?, baseUrl?, fim?, kind?, apiKey?}` (https to any host, http only to this host or a private network). |
| `PATCH /api/p/providers/{pid}` | writes; name and endpoint admin | Changes an entry: `enabled`, `visibleModels`, `manualModels`; `name`, `baseUrl`, `fim` need admin. |
| `DELETE /api/p/providers/{pid}` | admin | Removes an entry, its key and its cached models; the purposes that used it go back to their defaults. |
| `PUT /api/p/providers/{pid}/key` | admin | Sets an API entry's key (`{apiKey}`), kept in `ai-credentials.json`. |
| `DELETE /api/p/providers/{pid}/key` | admin | Removes an API entry's key. |
| `GET /api/p/providers/{pid}/models` | – | The entry's models as last read, with those added by hand (`?machine=` for an agent's chat host). |
| `POST /api/p/providers/{pid}/models` | writes | Reads the entry's models again (an API's `/models`, an agent's chat host). |
| `POST /api/p/providers/{pid}/test` | admin | Asks an API entry for its models: `{ok, latencyMs, models}`, or the failure with the endpoint's status and message. |
| `GET /api/p/ai/status` | – | The AI assistant's readiness per task (the entry and model its purpose names, or why it cannot run), the local engines and Hub-managed native runtime state (`runtime`: `bundled`, `installed`, `downloading`, `verifying`, `not_installed`, `unsupported`, with platform/version/progress, canonical error codes such as `checksum_mismatch`/`too_large`/`provider_error`, and `canInstall`/`canRemove`), the local models, and the review cache's totals ([43](features/43-ai-assistant.md)). |
| `POST /api/p/ai/complete/warm` | writes | Loads the local completion model ahead of the first completion (`ready`, `loading` with `202`, or `unavailable` with a reason). |
| `POST /api/p/ai/events` | writes | What the client saw of answers, counts only (at most 64): completions shown, accepted, partly accepted, rejected or ignored (by `completionId`), dictation inserted, undone or polished. |
| `GET /api/p/ai/dictation/habits` | – | The user's last dictations polishing learns from (`habits`: `surface`, `raw` heard, `final` kept, `at`; newest first), with `limit` (20) and `days` (30): scoped to the authenticated hublink user, or one default list for the built-in desktop hub. |
| `POST /api/p/ai/dictation/habits` | writes | Keeps one dictation the user kept (`{surface, raw, final}`, each at most 8 KiB, cut to 1000 characters); propagates store/worker failures (`403 read_only`, `503 busy`/`service_unavailable`, `504 timeout`, `500 io`). |
| `DELETE /api/p/ai/dictation/habits` | writes | Forgets the user's dictations (`removed`); propagates store/worker failures (`403 read_only`, `503 busy`/`service_unavailable`, `504 timeout`, `500 io`) instead of returning `removed: 0`. |
| `GET /api/p/ai/stats` | – | Inline completion and dictation statistics over `?range=` (requests, latency buckets with median and 90th percentile, accept and cancel rates; sessions, audio, characters, inserts, undos). |
| `POST /api/p/ai/run` | conditional writes | Runs an AI assistant task (`commit`, `review`, `explain`, `translate`, `polish`, `complete`) on the model its purpose names, with per-task validation, concurrency/time bounds and disconnect cancellation; a provider's failure carries `detail` (entry, model, the endpoint's status and message). `complete` takes `multiline` and optional `sessionId` (1–128 chars; combined with the caller's principal so newer keystrokes supersede only that session while distinct sessions share a bounded queue returning `429 busy` when full) and answers a `completionId`, or `503 warming` while the local model loads; `translate` takes `targetLanguage`, `sourceHint` and, for a selection from a file, `codeLanguage` (the editor's language); `polish` takes `context` (the text dictated before, at most 2000 characters) and carries the user's dictation habits; `commit` follows `ai.commit.*` (format, the user's instructions, a language that wins over the request's, the subjects of HEAD's recent commits, the most of the staged diff sent). Viewers are refused `commit`, `complete` and `polish`. |
| `GET /api/p/ai/usage` | – | Long-term AI assistant usage aggregates from `hub-<host>.db` (`?range=7d\|30d\|90d\|365d\|all`). |
| `GET /api/p/ai/cache` | – | Review explanation cache totals and per-machine/repository breakdown; with `?machine=&repo=` also that repository's files (`files`: `path`, `entries`, `bytes`, `lastAccessedAt`, at most 500, `filesTruncated`), only the given ones with `&path=` (repeated, at most 64). |
| `DELETE /api/p/ai/cache` | writes | Clears review cache entries by scope (`all`, `machine`, `repo`, `file`, `hunk`); propagates store/worker failures (`403 read_only`, `503 busy`/`service_unavailable`, `504 timeout`, `500 io`) instead of returning `removed: 0`. |
| `GET /api/p/ai/models` | – | Lists the pinned local AI model catalog with version, size, license, SHA-256 and install/download state. |
| `POST /api/p/ai/models/{id}/install` | writes | Starts a single-flight download (or verified `--seed-dir` install when `--offline`) and SHA-256 verification for a pinned catalog model, with the models it requires that are not installed (`sensevoice-int8`: `silero-vad`) as the same download (`202`; `409 already_downloading` if already in progress). |
| `DELETE /api/p/ai/models/{id}/install` | writes | Cancels an in-progress model download and removes temporary staging files. |
| `DELETE /api/p/ai/models/{id}` | writes | Unloads any native worker holding the model and removes its files from disk, with the models it requires that no other installed model requires. |
| `POST /api/p/ai/runtime/install` | writes | Starts a single-flight download (or verified `--seed-dir` install when `--offline`) and SHA-256 verification for this host's pinned Hub-only `veldr-ai-runtime` (`202` `RuntimeInstallStatus`; `409 already_downloading` or `conflict` when bundled, `503 offline`, `400 unsupported` on musl/unsupported platforms). |
| `DELETE /api/p/ai/runtime/install` | writes | Cancels an in-progress Hub AI runtime download and cleans temporary staging files (`{ok, cancelled}`). |
| `DELETE /api/p/ai/runtime` | writes | Stops active native AI workers and removes the Hub-downloaded AI runtime directory (`{ok, removed}`; `409 conflict` when bundled/external). |
| `GET /api/p/ai/speech/ws` | writes | Protected WebSocket streaming 16 kHz mono Int16LE PCM audio in memory to local Silero VAD and SenseVoice INT8 for realtime dictation. |
| `GET /api/p/whiteboard/boards` | – | Lists whiteboards stored in the hub's SQLite database (`boards`: summaries with `id`, `title`, `version`, `bytes`, timestamps, and `workspaces`; optional `?machine=` and `?machine=&workspace=` filters; omits heavy scene data). |
| `POST /api/p/whiteboard/boards` | writes | Creates a whiteboard (`{title?, data?, workspaces?}`, ≤ 16 MiB payload, `413 payload_too_large`, `409 limit_exceeded`, version starts at `1`; audited `whiteboard.create`). |
| `GET /api/p/whiteboard/boards/{boardId}` | – | Returns a whiteboard record including its Excalidraw scene `data`, `version`, and bound `workspaces` (`404 not_found` when absent). |
| `PUT /api/p/whiteboard/boards/{boardId}` | writes | Saves a whiteboard (`{version, title?, data?}`, ≤ 16 MiB payload, `413 payload_too_large`; the UI sends `{version, data}` and renames by `…/title`); checks optimistic concurrency `version`, incrementing on success or failing with `409 version_conflict` returning the current `version` and `updatedAt` (audited `whiteboard.save`). |
| `PUT /api/p/whiteboard/boards/{boardId}/title` | writes | Renames a whiteboard (`{title}`, control characters dropped, trimmed, cut to 120 characters) without changing its `version` or scene; moves `updatedAt` and broadcasts `renamed` only when the title changed (audited `whiteboard.rename`, [51](features/51-whiteboard.md)). |
| `PUT /api/p/whiteboard/boards/{boardId}/workspaces` | writes | Atomically replaces the `(machine, workspace)` bindings of a whiteboard (at most 64; audited `whiteboard.bind`). |
| `DELETE /api/p/whiteboard/boards/{boardId}` | writes | Permanently removes a whiteboard and its workspace bindings (audited `whiteboard.delete`). |

### Database viewer

The database viewer ([50](features/50-database-viewer.md)). Gated by `plugins.databases.enabled` (default off; returns `404 plugin_disabled` while off). All routes are backend-owned (`owner: 'backend'`) and excluded from mobile v1 device classes. Read endpoints require `view`; connection management, session closes, tests and row writes require `operate` and are audited without logging passwords or row contents. Every SQL value is bound as a driver parameter with schema-whitelisted quoted identifiers; MongoDB fields forbid `$` prefixes and wrap values in explicit operators. Updates and deletes verify original row snapshots atomically, returning `409 conflict` with `current` on concurrent change. A row is addressed by a key that is unique and never NULL, and a `key` naming other columns or holding NULL is refused (`400`): the primary key (MongoDB's `_id`); on SQLite only a primary key whose columns are all NOT NULL (always so in a `WITHOUT ROWID` table) or the rowid's alias (`INTEGER PRIMARY KEY`), since an ordinary table's other primary keys may hold NULL in several rows, and otherwise the rowid as the synthetic column `__rowid__`. A table without such a key is not edited row by row (`400 no_primary_key`), and an update or delete that would change more than one row is rolled back (`409 ambiguous_row`). A failure the database engine reports (a constraint a change breaks, `409 constraint`; a query it cannot run, `400 query_failed`; a server's refusal of the sign-in or of a table) carries the engine's message as `detail` too (without the user part of a URI, at most 512 characters), on a SQLite file for `constraint`, `query_failed` and `busy`; the plugin's own refusals carry none.

| Endpoint | Writes | Purpose |
| --- | --- | --- |
| `GET /api/p/databases/connections` | – | Saved external connection summaries (PostgreSQL, MySQL, MongoDB; never passwords or DSNs), active hub sessions and `maxSessions`. |
| `POST /api/p/databases/connections` | writes | Creates a connection (at most 128); encrypts credentials at rest in `databases-credentials.json` using `databases.key` (AES-256-GCM with HKDF-SHA256 and endpoint-bound AAD). |
| `PATCH /api/p/databases/connections/{connId}` | writes | Updates a connection and closes any active session for it; changing engine, host or port without a replacement password clears the stored password. |
| `DELETE /api/p/databases/connections/{connId}` | writes | Closes any active session and removes the connection and its encrypted credentials. |
| `POST /api/p/databases/connections/{connId}/test` | writes | Opens a short-lived connection and pings the server (`{ok, latencyMs}`). |
| `DELETE /api/p/databases/connections/{connId}/session` | writes | Explicitly closes the pooled hub session for `{connId}`. |
| `GET /api/p/databases/connections/{connId}/schema` | – | Introspects tables, views or collections and columns. |
| `GET /api/p/databases/connections/{connId}/rows` | – | Paginated rows (`?table=&schema=&page=&pageSize=&filters=&sort=`, page size 1–200, ≤ 20 filters, ≤ 5 sorts). |
| `POST /api/p/databases/connections/{connId}/rows` | writes | Inserts a single row (`{schema?, table, values}`); refused (`403 read_only`) on read-only connections. |
| `PATCH /api/p/databases/connections/{connId}/rows` | writes | Updates a single row (`{schema?, table, key, original, changes}`) with optimistic conflict checking (`409 conflict` with `current`). |
| `POST /api/p/databases/connections/{connId}/rows/delete` | writes | Deletes a single row (`{schema?, table, key, original}`) with optimistic conflict checking (`409 conflict` with `current`). |
| `POST /api/p/databases/connections/{connId}/rows/delete-many` | writes | Deletes several rows of one table (`{schema?, table, rows: [{key, original}]}`, 1–200 rows, each key once, body at most 8 MiB) in one transaction: all or none, each row checked as a single delete is (`409 conflict` with the first stale row's `current`, `409 ambiguous_row`). MongoDB, without a transaction outside a replica set, checks every document first and deletes them with one `deleteMany` of the same checks, so `deleted` counts what went. The audit records how many rows, never which. |
| `GET /api/m/{id}/p/databases/sqlite/schema` | – | Introspects tables, views and columns of a regular SQLite 3 file at `?path=` on machine `{id}` (read-only; refuses protected data directories, symlinks into them and non-SQLite files). |
| `GET /api/m/{id}/p/databases/sqlite/rows` | – | Paginated, filtered, sorted rows of a machine SQLite file (`?path=&table=&page=&pageSize=&filters=&sort=`, read-only). |
| `POST /api/m/{id}/p/databases/sqlite/rows` | writes | Inserts a single row into a machine SQLite file (`{path, table, values, allowWrite}`); refused (`403 read_only`) unless `allowWrite: true`. |
| `PATCH /api/m/{id}/p/databases/sqlite/rows` | writes | Updates a single row in a machine SQLite file (`{path, table, key, original, changes, allowWrite}`) with optimistic conflict checking (`409 conflict` with `current`); requires `allowWrite: true`. |
| `POST /api/m/{id}/p/databases/sqlite/rows/delete` | writes | Deletes a single row in a machine SQLite file (`{path, table, key, original, allowWrite}`) with optimistic conflict checking (`409 conflict` with `current`); requires `allowWrite: true`. |
| `POST /api/m/{id}/p/databases/sqlite/rows/delete-many` | writes | Deletes several rows in a machine SQLite file (`{path, table, rows: [{key, original}], allowWrite}`, 1–200 rows) in one transaction, all or none, as `rows/delete-many` of a connection does; requires `allowWrite: true`; a node of an earlier release answers `400 outdated`. |
| `DELETE /api/m/{id}/p/databases/sqlite/session` | writes | Closes the cached SQLite handle for `?path=` on machine `{id}`. |

### Agent collaboration

The collaboration plugin ([47](features/47-agent-collab.md)). All routes are `backend`-owned (operation category `collab`, refused to mobile devices with `403 device_class_denied`); mutations require at least `operate` access and are audited as `collab.*`. Per-workspace Collaboration MCP and Managed Config toggles default to off.

| Endpoint | Writes | Purpose |
| --- | --- | --- |
| `GET /api/p/collab` | – | Overall snapshot: `hubId`, supported first-wave agent kinds, workspaces, active sessions (each with its chat's live `state`, `running`, `nickname`, the session that `startedBy` it and, for a chat, whether its agent has its collaboration server: `mcp: {status: injected \| pending \| failed \| off, reason?, at?}`, [47](features/47-agent-collab.md#whether-an-agent-has-its-server)), pending approvals and questions, managed config releases, node activations, the `openings` no page put in a tab yet, the agents' recent `activity` (tool, subject, outcome, a message's delivery, deliveries of messages that ended; kept 24 h, at most 500, in memory), and the browser views the user took over (`takeovers`). |
| `POST /api/p/collab/mcp` | writes | MCP JSON-RPC 2.0 endpoint (`initialize`, `ping`, `tools/list`, `tools/call`) exposing all 29 workspace-scoped collaboration and browser CDP tools (`X-Collab-Session` header or `_meta.sessionId`). A call acts only as a session bound to its caller (`session_principal_mismatch` otherwise); a caller of no authenticated identity gets `401 unauthenticated`, and a request carrying `X-Collab-Node` gets `403 node_identity_refused` (nodes relay their agents' calls over their own agent connection, op `collab.mcp`). |
| `GET /api/p/collab/workspaces` | – | Lists per-workspace Collaboration MCP, Managed Config, and cross-workspace access states. |
| `PUT /api/p/collab/workspaces/{node}/{workspace}` | writes | Updates per-workspace `mcpEnabled`, `managedConfigEnabled`, and `crossWorkspaceMode` (`always_ask` \| `full_access`); turning `mcpEnabled` off immediately cancels all deliveries of messages, approvals, questions, and waits for that workspace. |
| `POST /api/p/collab/workspaces/{node}/{workspace}/stop` | writes | Stops collaboration in a workspace ([47](features/47-agent-collab.md#the-panel-configuring-a-workspace-and-the-managed-configs-folders-websrcpluginscollab)): its Collaboration MCP off, the running agents that agents started there stopped, the terminals agents opened closed; the user's chats, the sessions and the settings stay. `{workspace, stoppedAgents, closedTerminals, failed}`. |
| `DELETE /api/p/collab/workspaces/{node}/{workspace}` | writes | Removes a workspace's collaboration setup: stops it as above, ends its agent sessions and forgets its switches. `{removed, stoppedAgents, closedTerminals, endedSessions}`; `409 workspace_busy` (nothing removed) while something could not be stopped. Tells the pages `workspace_removed`. |
| `GET /api/p/collab/sessions` | – | Lists collaboration agent sessions (`?node=&workspace=`), each with its chat's live `state`, `running`, `nickname` and `startedBy`. |
| `POST /api/p/collab/sessions` | writes | Registers an agent session bound to `(hubId, nodeId, workspaceId)` for a first-wave agent kind (`claude`, `codex`, `agy`, `kimi`, `grok`), and to the calling client (the desktop app's built-in windows or the paired device), which alone may call tools as it; registering another caller's session id is refused (`409 session_exists`). |
| `DELETE /api/p/collab/sessions/{sessionId}` | writes | Ends a collaboration agent session and cancels the deliveries of messages to it and its approvals. |
| `POST /api/p/collab/openings/{id}/done` | writes | A page put what an agent made or opened (an agent, a terminal, a file, a preview, a page; `openings` of the snapshot, event `opening`) in a tab of its workspace: the other pages drop it (`{ok}`). |
| `PUT /api/p/collab/sessions/{sessionId}/wake` | writes | Turns the automatic delivery of messages into an agent's work (its auto-wake, on by default) on or off (`{enabled}`); off, its messages wait for it to check them. |
| `PUT /api/p/collab/sessions/{sessionId}/permissions` | writes | Updates a managed chat session's permission `tier` (`restricted` \| `standard` \| `full_access`) or `crossWorkspace` mode (`always_ask` \| `full_access`). |
| `GET /api/p/collab/approvals` | – | Lists pending approval requests (`?all=1` includes resolved). |
| `POST /api/p/collab/approvals/{id}` | writes | Resolves a pending approval (`{decision: "approve" \| "deny"}`), bound strictly to `(agentSession, objectId, action)`. |
| `GET /api/p/collab/questions` | – | Lists pending `ask_user` prompts (`?all=1` includes resolved). |
| `POST /api/p/collab/questions/{id}` | writes | Answers or cancels a pending `ask_user` prompt (`{answer?, cancelled?}`). |
| `GET /api/p/collab/messages/{sessionId}` | – | An agent's messages, the latest first (`?limit=`, default 100): those it received (`received`: queued, delivered and how, withdrawn, failed) and those it sent (`sent`, its outbox), pruning those older than 7 days. |
| `POST /api/p/collab/messages/{id}/withdraw` | writes | The user takes back a message still queued for its receiver, as its sender's `withdraw_message` does: `{message}` (`withdrawn`, told to the pages as event `message`); `409 not_withdrawable` once it is delivered or on its way into a turn, `404 message_not_found`. |
| `GET /api/p/collab/config` | – | Lists published managed config versions, current files, the folders as they are on disk (`working: {files: [{path, state: same \| modified \| added}], removed, problems: [{path, code, reason?, key?}], dirty}`: `reason` a code of why, `key` the field or variable holding a credential), per-node activations (each with its node's `activePath`), and `autoVersion` (the hub makes a version itself as a file of the folders is saved); to an administrator also the repository's folder (`repository: {node, path}`: the hub's own machine and the directory, `null` for others), which the panel shows through the file explorer's routes. |
| `POST /api/p/collab/config/save` | writes | Administrators only (`403 forbidden`). Makes a managed config version of the repository's `skills/`, `agents/`, `rules/` and `mcp/` folders as they are on disk (the files the panel opens in the editor; [47](features/47-agent-collab.md#the-panel-configuring-a-workspace-and-the-managed-configs-folders-websrcpluginscollab)); body `{summary?, confirmExecutableMcp?, confirmationToken?}`. `200 {status, working, release?}`: `unchanged` (nothing to version), `invalid` (no version; `working.problems` says which file and why: `invalid_config_path`, `config_too_many_files`, `config_file_too_large`, `config_bundle_too_large`, `invalid_config_encoding`, `credentials_forbidden`, `invalid_mcp_json`) or `published`. `409 executable_mcp_confirmation_required` as a publication. |
| `POST /api/p/collab/config/file` | writes | Administrators only. Makes an empty file `{path}` of the managed config for the editor (`{"mcpServers": {}}` for `mcp/*.json`): `{path, file, working}`, `file` its absolute path on the hub's machine; `400 invalid_config_path` outside the four folders, `409 config_file_exists`. |
| `POST /api/p/collab/config/folders` | writes | Administrators only. Makes the managed config's four folders when absent. |
| `POST /api/p/collab/config/publish` | writes | Publishes a Git-versioned managed config bundle given whole in the request (a script's way; the panel saves files instead, below), rewriting the repository's folders: (`skills/`, `agents/`, `rules/`, `mcp/*.json`) with the publisher's `summary` (at most 200 characters; a release published without one keeps `summary: ''`); a git command that fails answers `500 git_failed` with git's output as `detail` (`503 git_missing` without git); rejects credentials (`400 credentials_forbidden`) and returns `409 executable_mcp_confirmation_required` with a digest-bound `confirmationToken` when adding or changing executable MCP commands. |
| `POST /api/p/collab/config/activate` | writes | Pushes and atomically activates a published config version on target nodes (`{version?, nodeIds}`), retaining the last 3 versions per node. |
| `POST /api/p/collab/config/deactivate` | writes | Stops target nodes injecting their active config version (`{nodeIds}`; collab action `deactivateConfig`): chats started there from then on get no managed config until a version is activated again; the versions a node retains stay. `{activations}`; `409 outdated` from a node of an earlier build. |
| `GET /api/p/collab/browser/{viewId}/status` | – | Returns desktop CDP takeover lock and active automation status for tracked browser view `{viewId}` ([48](features/48-agent-browser-cdp.md)). |
| `POST /api/p/collab/browser/{viewId}/takeover` | writes | Explicit user takeover of browser view `{viewId}`: aborts any in-flight agent CDP operation, cancels pending `browser_act:*` approvals, detaches `webContents.debugger`, and locks out agent automation until re-authorized. |
| `POST /api/p/collab/browser/{viewId}/reauthorize` | writes | Explicitly clears a user takeover lockout on browser view `{viewId}` so future per-action approved `browser_act` calls may run again. |
| `GET /api/p/collab/desktop` | writes | WebSocket: a paired `desktop` device's browser control channel over its hublink session (hello capability `browser.control`); the hub's `read_browser`, `list_browser`, `browser_act` and takeover calls reach the browser views of this hub's windows in that app ([48](features/48-agent-browser-cdp.md)). Other callers get `403 forbidden`; audited as `collab.desktop_attach`. |

### Managed dependencies

Always-on Hub feature (`backend/features/deps/`, `owner: "backend"`, operation category `settings`, refused to mobile devices with `403 device_class_denied`). Defaults to air-gapped `deps.channel = "pinned"` and `deps.autoCheck = false` (zero outbound network traffic until an administrator opts into `stable`, `beta`, or a custom HTTPS mirror). Signed manifests (`deps-manifest.v1.json` + `.sig`) are verified against compiled-in Ed25519 release public keys (zero TOFU, monotonic anti-downgrade `seq`, HTTPS-only with zero redirects and SSRF guard).

| Endpoint | Writes | Purpose |
| --- | --- | --- |
| `GET /api/p/deps/status` | – | Active update channel (`pinned` \| `stable` \| `beta`), custom mirror URL, auto-check/offline flags, latest verified manifest metadata (`seq`, `publishedAt`, `expiresAt`), admin overrides, and effective pins for all 5 managed dependencies (`claude-agent-sdk`, `subscription-gates`, `code-server`, `ai-runtime`, `model-catalog`). Read-only; never reads macOS Keychain or spawns CLIs. |
| `POST /api/p/deps/check` | admin | Fetches and verifies the signed `deps-manifest.v1.json` + `.sig` pair for the configured channel or custom HTTPS mirror (refused in `pinned` mode without a mirror URL or when `--offline`), persists the verified manifest and monotonic `lastSeq` in `<data>/artifacts/manifest-cache.json`, and returns changed pins (`deps.check`). |
| `PUT /api/p/deps/override` | admin | Pins an explicit manual version and cryptographic digest override for a managed dependency in `deps-overrides.json` (`0600`), superseding manifest and compiled pins immediately on the next session; optional `resolveFromRegistry: true` for `claude-agent-sdk` requires `confirmUnverifiedPin: true` and caches the verified tarball in `<data>/artifacts/` (`deps.override`). |
| `DELETE /api/p/deps/override/{id}` | admin | Atomically removes the manual override for `{id}` (or restores the previous override when `?toPrevious=1`) so resolution returns to the verified manifest or compiled pin immediately (`deps.rollback`). |
| `GET /api/p/deps/doctor` | – | Read-only Dependency Doctor matrix across all 5 managed dependencies, Hub AI providers (with isolation tiers), and cached machine SDK/CLI states; never reads macOS Keychain or spawns external CLIs. |

## Environment variables

| Variable | Where | Description |
| --- | --- | --- |
| `VELDR_BRIDGE_SOCKET` | set by the agent for code-server | Socket of the VS Code bridge extension. |
| `VELDR_DESKTOP_DEV` | Electron | Isolated development instance: `1` for `dev`, or a name (lowercase letters, digits, dashes, ≤ 32, not `desktop`). Local-only, own Electron profile and lock. Always on for unpackaged Electron. |
| `VELDR_DESKTOP_NO_OPEN` | Electron, development instances | Full Disk Access buttons print `no-open: …` to stderr instead of opening anything. |
| `VELDR_DESKTOP_DIALOGS` | Electron, development instances | `leave` answers the shell's native questions (unsaved changes when a page is left, the failure report) as Leave, printed `dialogs: …` to stderr, instead of a dialog that waits for a click (the end-to-end tests). |
| `VELDR_DESKTOP_PAYLOAD` | Electron, development instances | A directory laid out as `dist/payload` (machine builds, herdr-core, encoders, the extension) for the hub instead of the repository's (the desktop smoke test's). |
| `VELDR_UI_DIR` | Electron, development instances | The built web UI the shell serves its windows instead of `web/dist` (the end-to-end tests set it); unused with `VELDR_DEV_VITE_URL`, ignored by packaged builds. |
| `VELDR_AGENT_DIR` | Electron, development instances; `veldr node` | Machine builds searched first, as `--agent-dir`. |
| `VELDR_SEED_DIR` | Electron, development instances | A directory of code-server releases and extensions, as `--seed-dir`. |
| `--user-data-dir=<dir>` | Electron command line | Replaces the Electron profile and single-instance lock, for smoke tests beside another copy. |
| `VELDR_ASKPASS_SOCK`, `VELDR_ASKPASS_TOKEN` | set by the hub for the ssh of a sign-in it answers; read by `veldr ssh-askpass` | The sign-in's Unix socket in the ssh control directory and its random token, for that sign-in only ([02](features/02-multi-machine-transport.md#ssh-login)). |
| `HC_TERMINAL_SOCKET`, `HC_TERMINAL_ID` | set by the terminal core (either kind) in its terminals; read by `veldr open`, `term-env` and the chat host | The terminal core's socket, beside which the node's `open.sock` is, and the terminal the command runs in ([49](features/49-terminal-command.md)). |
| `VELDR_PTY_HOLDER_BIN` | `veldr node` | A `pty-holder` for the node's own terminal core instead of the one the build carries (runs from the sources, tests). |
| `VELDR_QUIC_BIN`, `VELDR_RTC_BIN` | hub, `veldr node` | The QUIC or WebRTC helper instead of the one the build carries or stages beside the hub. |
| `XDG_CONFIG_HOME` | agent | Configuration directory (default `~/.config`) where herdr-core's `config.toml` is read for `restore_screen` (while herdr-core is the machine's core) and `shell`. |
| `XDG_CACHE_HOME` | hub on Linux | Cache directory (default `~/.cache`) of code-server downloads, local AI model weights (`veldr/models/`), and Hub-downloaded AI runtime binaries (`veldr/ai-runtime/`). |
| `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GROK_HOME`, `KIMI_CODE_HOME` | agent | AI CLIs' credential, log and session directories when not the defaults; on Linux read from a running agent's environment to find its session ([35](features/35-agent-native-view.md)). |
| `KIMI_DISABLE_OAUTH_LOCK` | agent (AI usage) | `1`: Kimi Code renews without its lock, so the plugin does not renew it. |
| `XDG_DATA_HOME`, `OPENCODE_DB` | agent (AI usage) | OpenCode's database location when not `~/.local/share/opencode/opencode.db`. |
| `DEEPSEEK_API_KEY` | agent (AI usage) | DeepSeek key for the balance: after the key file the panel writes, before Claude Code's settings. |
| `VELDR_AI_RUNTIME_DIR` | hub, Electron (AI assistant) | Optional override directory containing the Hub-only native AI worker executables (`veldr-llama-worker`, `veldr-speech-worker`); `make dev-hub` forwards an in-repo `dist/` runtime directory automatically when unset, and in Electron it is read directly as a dev-instance override (`devPath`) and used as a fallback if the bundled runtime directory lacks the worker executable. |
| `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` | agent (AI usage), hub (status pages) | Proxy for the AI providers' hosts (the language server on loopback goes through none). |
| `SHELL` | chat host | Login shell run as `$SHELL -l -i -c env` for the chats' agents' environment; `/bin/sh -l` if not absolute ([37](features/37-agent-chats.md)). |
| `VELDR_VERSION`, `VELDR_INSTALL_DIR`, `VELDR_GITHUB_REPO`, `VELDR_GITHUB_URL`, `VELDR_RELEASE_URL` | `scripts/install.sh` | CLI installer overrides: release tag (default latest), target bin directory (default `~/.local/bin`), GitHub repo, GitHub base URL, and direct release asset base URL (mirrors/tests). |

Build scripts and tests:

| Variable | Where | Description |
| --- | --- | --- |
| `TARGETS` | `scripts/build.sh` | Hub platforms (default all 6 POSIX platforms: `linux/amd64`, `linux/arm64`, `linux/amd64-musl`, `linux/arm64-musl`, `darwin/amd64`, `darwin/arm64`, plus `windows/amd64` on Windows or when `WITH_WINDOWS=1`). |
| `WITH_WINDOWS` | `scripts/build.sh` | `1` also cross-compiles `dist/veldr-windows-amd64.exe` for Stage 2 Windows desktop packaging. |
| `RELEASE_URL` | `scripts/build.sh` | The release's download URL, from which machines get their platform's archive (none for a build of no release, whose machines get theirs from `--agent-dir` or the hub's own executable). |
| `HC_PLATFORMS` | `scripts/build.sh` | herdr-core platforms fetched (`backend/scripts/fetch-hc.ts`) whose digests the executables record (default all four). |
| `SKIP_WEB`, `SKIP_EXT` | `scripts/build.sh` | `1` reuses `web/dist` (which the desktop app carries; no hub embeds it) or the built bridge extension. |
| `SKIP_NATIVE` | `scripts/build.sh`, `scripts/e2e.sh`, `make it`, `make test-linux`, `scripts/gui-it.sh` | `1` takes `dist/native` as it is (still checked against its `SHA256SUMS`) instead of running `native/build.sh release`. |
| `NATIVE_OUT`, `NATIVE_TOOLCHAINS`, `NATIVE_TOOLCHAIN_FROM_PATH` | `native/build.sh` | Output directory (default `dist/native`); where the pinned zig and Go are fetched (default `.toolchains`); `1` takes a zig or Go of the pinned version from `PATH` (builds whose digests nothing checks). |
| `STAGE1_NATIVE` | `scripts/desktop.sh` | The native helpers with their `SHA256SUMS` (default `dist/native`; the rtc and quic helpers are staged beside the hub, required for installers). |
| `VERSION` | `scripts/build.sh`, `scripts/desktop.sh` | Reported version (default `git describe`); desktop metadata takes a semver and drops a leading `v`. |
| `SKIP_AI_RUNTIME` | `make deps`, `scripts/build.sh`, `scripts/desktop.sh`, `backend/scripts/fetch-deps.ts` | `1` skips fetching/staging the large Hub-only `veldr-ai-runtime` archive when `STAGE1_AI_RUNTIME` is unset and `--only` does not explicitly request `ai-runtime`. |
| `AI_RUNTIME_ARCHIVES`, `AI_RUNTIME_STAGE` | `scripts/package.sh` | Directories scanned for optional Hub-only `ai-runtime` release archives (default `dist/deps/ai-runtime-archives`, checked first) and unpacked platform directories (default `dist/deps/ai-runtime`) copied into `dist/release/` and recorded in `SHA256SUMS` (never bundled into SSH machine archives). |
| `STAGE1_ARCHIVES`, `STAGE1_HUB_EXE`, `STAGE1_UI`, `STAGE1_AI_RUNTIME` | `scripts/desktop.sh` | Stage 2 inputs from an earlier Stage 1 build (directory of the 6 `*.tar.gz` archives + `SHA256SUMS`, optional explicit host hub executable, the built web UI (default `web/dist`; required beside `STAGE1_ARCHIVES` when `web/dist` is not built), and optional explicit Hub-only native AI runtime directory — fails if missing; otherwise `scripts/desktop.sh` resolves `dist/ai-runtime[-<plat>]` / `dist/deps/ai-runtime/<plat>`, then `$STAGE1_ARCHIVES/<slug>-ai-runtime-<plat>.{tar.gz,zip}`, else auto-fetches via `fetch-deps.ts` unless `SKIP_AI_RUNTIME=1`). |
| `ARCH` | `scripts/desktop.sh` | `arm64` or `x64` (default the host's); Windows is `x64` only. |
| `DESKTOP_OS` | `scripts/desktop.sh` | `mac`, `win` or `linux`: package another system's unpacked app to check it; installers need their own system. |
| `SKIP_BUILD` | `scripts/desktop.sh` | `1` runs electron-builder alone on an earlier build. |
| `INSTALL_DIR` | `make desktop-install` | macOS install folder (default `/Applications`). |
| `CSC_LINK`, `CSC_KEY_PASSWORD` | `scripts/desktop.sh` on macOS | Developer ID certificate (`.p12`) and password; signs instead of ad hoc. |
| `CSC_NAME` | `scripts/desktop.sh` on macOS | Developer ID identity in the keychain, instead of `CSC_LINK`. |
| `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` | `scripts/desktop.sh` on macOS | Notarize with this Apple ID. |
| `ELECTRON_SKIP_BINARY_DOWNLOAD` | `make deps` | `1` skips Electron's binary (enough for checks and tests). |
| `HC_TEST_BIN` | `make it` | herdr-core for integration tests (default: auto-fetched pinned binary in `dist/it/`, or `hc` on `PATH` when `IT_SKIP_FETCH=1`). |
| `IT_CORE` | `bun test features/terminals/integration.test.ts` | `internal` runs it against the node's own core (the executable built with `dist/native`), else herdr-core (`HC_TEST_BIN`); `make it` runs both. |
| `IT_SKIP_FETCH`, `IT_NO_DOCKER`, `IT_WITH_VSCODE` | `make it` | `1` disables auto-fetching herdr-core; disables the macOS/Xvfb-less Docker GUI fallback (`scripts/gui-it.sh`); or seeds and runs the real code-server integration test. |
| `E2E_ARGS`, `E2E_DIR`, `SKIP_BUILD`, `SKIP_WEB` | `make e2e` | Playwright arguments; where the hub and fake agents under test are (default `dist/e2e`); `1` reuses an earlier build. |
| `E2E_REQUIRE_DOCKER`, `E2E_ELECTRON_NO_SANDBOX` | `make e2e` | `1` fails instead of skipping SSH machine tests without Docker (CI); forces `--no-sandbox` for Electron on Linux (auto-detected in containers and restricted AppArmor userns). |
| `GUI_TEST_XCLIENT` | `bun test features/gui/integration.test.ts` (`make it`, `scripts/gui-it.sh`) | The X program of the program windows' integration test (e2e/fakes/xclient.ts compiled for the machine); without it the test compiles one with bun build --compile. |
| `GUI_TEST_ENCODER`, `GUI_TEST_ENCODER_START_MS`, `GUI_LATENCY_REPORT` | `features/gui/latency.test.ts` (`EXTENDED_TESTS=1 scripts/gui-it.sh features/gui/latency.test.ts`) | The gzip-compressed video encoder of the container's architecture (`dist/deps/encoder/encoder-linux-<arch>.gz`), else a stand-in taking `GUI_TEST_ENCODER_START_MS` (1500) to start; `1` prints each scenario's measurements. `scripts/gui-it.sh` takes the test files to run (default the integration test) and passes these and `EXTENDED_TESTS` on. |
| `DOTENV_DISABLE` | Test/harness runners (`scripts/load-env.sh`, `scripts/dotenv.py`, `e2e/machines/`) | `1` disables loading the gitignored repository `.env` file (see `.env.example`; standard `make test` never reads `.env`). |
| `LINUX_TEST_ALL`, `TEST_ARGS` | `make test-linux` | `1` runs the full backend suite in a Linux container; `TEST_ARGS` forwards specific test paths to `bun test`. |
| `LINUX_TEST_HOST`, `LINUX_TEST_SSH_OPTS`, `SUITE`, `REMOTE_ARGS`, `KEEP_REMOTE` | `make test-remote` (`scripts/test-remote.sh`) | Remote Linux physical host SSH alias and extra SSH flags (read from `.env` or environment); suite (`doctor`, `check`, `test-linux`, `it`, `e2e`, `ci-e2e`, `ci-local`, `win-dockur`), extra CLI args, and `1` to keep the remote snapshot directory. |
| `JOB`, `ACT_ARCH`, `ACT_BASE_IMAGE`, `ACT_ARTIFACTS_DIR`, `ACT_ENV_FILE`, `ACT_FORCE_E2E` | `make ci-local` | CI job for `nektos/act` (`check`, `integration`, `desktop`, `e2e`, `cross-compile`, `all`); container platform, base runner image, artifact directory, `--env-file` passed to `act` (default `/dev/null`), and `1` to force `act` for `e2e` on macOS. |
| `MATRIX_ARCHS`, `MACHINES_WORK`, `MACHINES_CACHE`, `MACHINES_PREFIX`, `MACHINES_TTL`, `MACHINES_MANIFEST`, `MACHINES_ARCH`, `MACHINES_EMULATE`, `MACHINES_SSH_OPTS`, `MACHINES_UEFI_CODE` | `e2e/machines/machines.py` | Target Linux architectures for matrix payloads (default `amd64 arm64`); work/cache dirs, container/VM prefix, TTL watchdog seconds, image manifest path, target arch override, `1` to allow QEMU TCG fallback, extra SSH options for `remote`, and ARM64 UEFI firmware override. |
| `WIN_TEST_HOST`, `WINVM_BASE`, `WIN_ARGS`, `WINVM_WORK`, `WINVM_PREFIX`, `WINVM_TTL`, `WINVM_USER`, `WINVM_PASS`, `WINVM_SSH_OPTS`, `WINVM_DOCKUR_IMAGE`, `WINVM_UEFI_CODE`, `WINVM_UEFI_VARS` | `make test-win` (`e2e/machines/winvm.py`) | Existing SSH Windows host alias, golden Windows qcow2 base image (booted via macOS HVF or Linux KVM CoW overlay), extra CLI args for `winvm.py test`, work dir, VM prefix, TTL seconds, guest username, optional password override (random per run when unset), extra SSH options for `--host`, `dockurr/windows` image override, and UEFI code/vars overrides. |

## Files and directories

On every machine (the agent's `$HOME`); `<data>` is `~/.veldr[-<instance>]`, `<host>` what names the host in its files (data directories may be on a home several hosts share, [40](features/40-shared-homes.md#the-hosts-name-in-its-files)): its id, 8 hex digits of a hash of its machine id, which its name does not change; in files a release before that made, the key it had then, `<name>-<hash of its machine id>`, under which they stay; the host's name without a machine id. `<host id>` is that id (the host's name without a machine id). `<run>` is the namespace's runtime directory on this host: `/run/user/<uid>/veldr[-<instance>]-<hash of the data directory's path>` when `/run/user/<uid>` exists, is the user's and 0700, else `<data>/run-<host id>`. If the usual path would exceed the Unix socket address limit, a private directory under `/tmp` serves as `<run>`. Retention is summarized in [deployment](deployment.md#remote-resources).

| Path | Content | Lifetime |
| --- | --- | --- |
| `~/.veldr/agent/<build>/veldr` | The machine build: the executable (from its release archive, downloaded by the machine or uploaded by the hub), accepted only with the SHA-256 its release's `SHA256SUMS` names | Unused 14 days. |
| `~/.veldr/code-server/<version>-<os>-<arch>/` | code-server releases (shared by instances and by hosts of one platform) | Unused 14 days. |
| `~/.veldr/hosts/<host>/xvfb/<version>/` | Xvfb unpacked in user space (shared by this host's instances) | Unused 14 days, when another is unpacked. |
| `~/.veldr/video/<sha256 prefix>/encoder` | Video encoder (shared), run only while its digest matches | Unused 14 days, when another is installed; unfinished after 1 h. |
| `~/.veldr/gpupick/<sha256 prefix>/gpupick.so` | GPU selection library (0600, shared) | Unused 14 days, when another is installed. |
| `<data>/gui/<sha256 prefix>/veldr-gui` (0700 directory) | The GUI helper of the machine side (window manager and capture, compositor, keeper), run only while its digest is the build's | Another build's unused 14 days; unfinished after 1 h. |
| `<data>/hosts/<host>/` (0700) | This host's own files of the namespace (below) | Touched at each agent start and every 24 h; another host's unused 30 days loses all but `hc/`, and goes whole after 180 days. |
| `<data>/hosts/<host>/hc/herdr-core` (0700 directory) | Terminal core executable, accepted only with its SHA-256 | Replaced by the next build. |
| `~/.local/state/herdr-core/veldr[-<instance>]-<host id>/` (`$XDG_STATE_HOME`) | herdr-core's own state (records, saved screens, logs) | Until the user removes it. |
| `<run>/` (0700, the user's, never a link) | Sockets (0600): `client.sock` (hublink and local `pair`/`devices`, Linux and macOS), `node.sock` (with its lock `node.lock`), `hc.sock` and its holders', `cs.sock`, `bridge.sock`, `vault.sock`, `env.sock`, `open.sock`, `chat.sock`, `collab.sock`; `cs.pid`; `chat-agents/` (0700, the chat agents' process groups on record, 0600 each, [37](features/37-agent-chats.md#the-chat-host)); display files `gui.json`, `xauth`, `xauth.server` (0600), `gui.lock`, `gui-keep.lock` | Sockets while their owner runs; display files kept so terminals keep a valid environment; in `/run/user/<uid>` until the user's last session ends (kept while lingering). |
| `<data>/hosts/<host>/xvfb.log`, `xwayland.log`, `gui-keep.log` | Output of the last display, compositor and keeper | Replaced at each start; past 1 MiB while running, its end moved to `<name>.old.log`. |
| `<data>/hosts/<host>/node.log`, `node.old.log` (0600) | The nodes' log | Moved to `node.old.log` past 1 MiB when a node starts, and its end while a node runs (looked at every minute). |
| `<data>/hosts/<host>/code-server.log` | Output of the last code-server | Replaced at each start; past 1 MiB while running, its end moved to `code-server.old.log`. |
| `<data>/hosts/<host>/pending/` (0700) | Notes (0600) of uploads' temporary files being written beside their targets | Each removed with its upload; what a node that ended left, with its temporary file, at the next node's housekeeping. |
| `<data>/hosts/<host>/cs-data/`, `cs-ext/` | VS Code settings and extensions | Kept; logs pruned after 7 days. |
| `<data>/uploads/` | Pasted files, and dropped files without a terminal directory | 7 days. |
| `<data>/staging/` (0700) | Fallback staging for file explorer uploads (0600) | Removed when the upload ends; leftovers after 7 days. |
| `<data>/bin/veldr`, `veldr-<uname -s>-<uname -m>` (0700 directory) | Shell script of the command in terminals, first in their `PATH`, through the link of the host's platform, which points at that platform's machine build ([49](features/49-terminal-command.md)) | Each agent of a compiled build rewrites the script if it differs and repoints its platform's link at start. |
| `<data>/bin/veldr-mcp`, `veldr-mcp-<uname -s>-<uname -m>` (0700 directory) | Shell script serving the vault's MCP server through the link of the host's platform, which points at that platform's machine build | Each agent rewrites the script if it differs and repoints its platform's link at start. |
| `<data>/usage/deepseek.key` (0600) | DeepSeek API key | Until removed. |
| `<data>/machine-<host>.db` (0600, with `-wal`, `-shm`) | The agent's SQLite database ([38](features/38-sqlite-state.md)): terminal output snapshots while `history.capture` is on ([36](features/36-terminal-history.md)) and the AI usage records per log file | Snapshots within the `history.*` limits and days, removed when their terminal is gone or capture is turned off; usage records after 90 days. Another host's file unopened for 30 days is removed. |
| `<data>/chat-<host>.db` (0600, with `-wal`, `-shm`) | The chat host's journal ([37](features/37-agent-chats.md)): chats, their events, trusted folders, settings; never secret answers or agents' stderr | Within `chat.maxChatMB`, `chat.maxTotalMB`, `chat.maxChats`, `chat.retentionDays`. Agents' own session files are never touched. Another host's unopened for 30 days is removed. |
| `<data>/chat-host-<host>.log`, `chat-host.old-<host>.log` (0600) | Chat host log (no prompts or answers) | Rotated at 1 MiB; another host's removed after 30 days unwritten. |

On the hub host, in the data directory of the hub's namespace (`--node-instance`, by default `--instance`): `~/.veldr[-<instance>]/`, on Windows `%USERPROFILE%\.veldr[-<instance>]\`, the directory the local machine's node of that namespace uses (0700 with 0600 files on Linux and macOS, replaced atomically, kept until removed). One hub of the namespace runs on a host: it holds `hub-<host>[-<id>].lock` while it runs, and a second one does not start; the desktop app and `veldr` without `--instance` use those of `~/.veldr/`.

| File | Content |
| --- | --- |
| `settings.json` | Settings; hand-editable, reread within two seconds, unknown entries kept. |
| `keybindings.json` | Keybinding rules; hand-editable, reread within two seconds. |
| `web-apps.json` | UI-side Web Apps and Profile definitions (`{"version": 1, "apps": [{id, name, url, profile?, userAgent?, icon?}], "profiles": [{id, name, color}]}`, 0600, at most 64 apps and 64 profiles; desktop app only, reread within two seconds). |
| `hub-<host>[-<id>].lock` | Held by the namespace's hub on this host while it runs (an exclusive SQLite lock, which the system drops when the hub ends), so a second hub of the namespace there does not start. |
| `machines.json` | `{"version": 1, "machines": [{id, label, kind, target, enabled}], "order": [ids]}`: SSH machines, the local machine once changed, and the order. Read when the hub starts, written from the first change; unknown fields kept. A change over a file edited on disk meanwhile is refused (`409 machines_changed`) and the edit is taken at the next start; a file that is no machines file is left alone, the hub starting without its machines. |
| `vault.json` | Variable vault, values encrypted under a key derived from the passphrase ([30](features/30-variable-vault.md)). Read when the store opens; the hub keeps its unlock in memory; a write over a file changed on disk meanwhile (edited, restored from a backup) is refused (`409 vault_changed`) and the file is taken at the next start. |
| `ai-providers.json` | AI provider registry entries (0600, hand-editable, reread within two seconds, [44](features/44-ai-providers.md)). |
| `ai-credentials.json` | Endpoint-bound API provider keys (`{apiKey, baseUrl, setAt}`, 0600, [44](features/44-ai-providers.md)); never returned by provider routes and blocked from generic local-machine file routes at all authorization levels (`403 forbidden`, `denied.hub_file`). |
| `databases.json` | Database viewer connection metadata (`{version: 1, connections: [{id, name, engine, host, port, database, username, ssl, readOnly, createdAt, updatedAt}]}`, 0600, at most 128 connections; never holds passwords or DSNs). |
| `databases-credentials.json` | Encrypted database credentials per `connId` (`{version: 1, entries: {<id>: {v: 1, salt, nonce, ciphertext}}}`, AES-256-GCM + HKDF-SHA256 with endpoint-bound AAD, 0600); never returned by database routes and blocked from generic local-machine file routes at all levels (`403 forbidden`, `denied.hub_file`). |
| `databases.key` | 32-byte Hub private key sealing `databases-credentials.json` (0600, symlinks refused, blocked from generic local-machine file routes at all levels). |
| `hub-identity.json` | Stable random DNS-safe `hubId` and X25519 static keypair for Noise IK hublink sessions (0600, atomic write, symlinks refused, [46](features/46-remote-mode.md)); blocked from generic local-machine file routes at all authorization levels (`403 forbidden`, `denied.hub_file`). |
| `audit.log` (with `audit.log.1`) | The desktop app's built-in hub's audit log: security-relevant events as JSON lines (0600), rotated at 5 MiB with one earlier file kept, so at most about 10 MiB ([16](features/16-desktop-packaging.md)). `serve` writes its own to `--audit-log`. |
| `hub-wss.json` | The WSS endpoint's self-signed ECDSA P-256 certificate and its private key, written when the endpoint is first published without `remote.wss.cert` (0600, atomic write) and certified again with the same key 30 days before it expires, so its SPKI pin stays ([46](features/46-remote-mode.md)); blocked from generic local-machine file routes like `hub-identity.json`. |
| `deps-overrides.json` | Admin-pinned manual version and cryptographic digest overrides (with `previous` rollback snapshots) for managed dependencies (0600, atomic write, symlink-refused; written via `PUT`/`DELETE /api/p/deps/override`). |
| `artifacts/` | Unified content-verified `ArtifactStore` (0700 dirs, 0600 files): `manifest-cache.json` (latest Ed25519-verified `deps-manifest.v1.json` and persistent monotonic anti-downgrade `lastSeq`) plus SHA-256/SHA-512-verified cached dependency artifacts (unused entries pruned after 14 days). |
| `hub-<host>[-<id>].db` (with `-wal`, `-shm`) | The hub's SQLite database ([38](features/38-sqlite-state.md)), one per host of a shared home, opened by the hub of the namespace on this host: authorization (`access_users`, `access_grants`, `access_resource_tags`, `access_pending_pair_requests`; a new database grants every user `admin`, [08](features/08-web-access-and-security.md#users-and-authorization)), paired hublink devices (`paired_devices`, max 32, deleted immediately on revoke, [46](features/46-remote-mode.md)), the vault's access log (last 1000 releases, 500 other records; never values), the AI usage history (30 days of windows' use, alert periods), the Hub AI Assistant's long-term daily usage aggregates (`ai_usage_daily`) and review explanation cache (`ai_review_cache`: 30-day TTL, ≤ 1024 MiB, a viewer's review writes none; [43](features/43-ai-assistant.md)), and the Whiteboard plugin's scenes and multi-workspace bindings (`whiteboards`, `whiteboard_workspaces`: ≤ 16 MiB per save, ≤ 500 boards, optimistic concurrency versions). The hub removes this host's `core-<host>[-<id>].db` beside it, if there is one, when it starts, without reading it. |

Also on the hub host: ssh control sockets in `/tmp/veldr-<uid>/s` (`s-<instance>` for another instance, `h-<hash>` for one longer than 16 characters; Linux and macOS; owned by you, 0700), code-server downloads with `.sha256` sidecars (`~/Library/Caches/veldr/code-server`, `~/.cache/veldr/code-server`, `%LocalAppData%\veldr\code-server`), SHA-256-verified local AI model weights (`~/Library/Caches/veldr/models`, `~/.cache/veldr/models`, `%LocalAppData%\veldr\models`, 0700) and Hub-downloaded AI runtime binaries (`~/Library/Caches/veldr/ai-runtime/<version>/<platform>`, `~/.cache/veldr/ai-runtime/<version>/<platform>`, `%LocalAppData%\veldr\ai-runtime\<version>\<platform>`, 0700; managed by the Hub via `/api/p/ai/runtime*`) in the user cache directory, and what the hub fetched from its release (`~/.veldr/cache/machine/`: `SHA256SUMS-<version>` and the archives machines needed, `veldr-<platform>-<digest>.tar.gz`, checked when read, removed unused for 14 days).

A release directory holds the hub, `LICENSE`, `THIRD_PARTY_NOTICES.md` and `licenses/` (`herdr-core/`, `herdr-detect/`, `encoder/`). These are not copied to SSH machines. The web UI's notices (`licenses.md`) are the desktop app's, which carries the UI.

In the UI, `localStorage` under `veldr.*` holds only that client's state: the sidebar's state and width (`sidebarOpen`, `sidebarWidth`), right-rail panel order and hidden icons (`railOrder`, `hiddenRailPanels`), the selected machine (`machine`), collapsed AI usage account cards (`usage.collapsedAccounts`), per-client editor word-wrap override (`files.wordWrap`), last-used chat models (`chat.lastModel.<kind>`, migrated from `settings.json` with one-way fallback), the last 50 uploads and downloads (`uploads`, `downloads`; names and paths, no contents), the last 30 whiteboards this client opened (`whiteboard.recent`; ids and times) and the whiteboard panel's workspace filter (`whiteboard.panel.hereOnly`). Settings and layouts are the hub's.

Desktop artifacts in `dist/desktop/` (`make desktop-app` unpacked, `make desktop-dist` installers):

- macOS: `mac-arm64/veldr.app`, `mac/veldr.app` (x64), `veldr-<version>-mac-arm64.dmg`, `-mac-arm64.zip`, `-mac-x64.dmg`, `-mac-x64.zip`
- Windows: `win-unpacked/veldr.exe`, `veldr-<version>-win-x64.exe`
- Linux: `linux-unpacked/veldr`, `linux-arm64-unpacked/veldr`, `veldr-<version>-linux-x86_64.AppImage`, `-linux-arm64.AppImage`, `-linux-amd64.deb`, `-linux-arm64.deb`

The desktop app embeds this host's Stage 1 compiled Bun hub executable (`Contents/Helpers/veldr` on macOS, `resources/bin/veldr[.exe]` on Linux and Windows), all 6 Stage 1 machine release archives (`resources/machines/*.tar.gz` + `SHA256SUMS`), the built web UI without source maps in `app.asar/ui` (served to its windows by the shell at `https://veldr.localhost/`, its bundle's notices at `/licenses.md` and in `resources/licenses.md`), and this host's Hub-only native AI runtime (code-only `Contents/Helpers/ai-runtime/` with license texts in `Contents/Resources/licenses/ai-runtime/` on macOS, `resources/ai-runtime/` on Linux and Windows, staged by `scripts/desktop.sh` from `STAGE1_AI_RUNTIME`, `dist/ai-runtime[-<plat>]` / `dist/deps/ai-runtime/<plat>`, Stage 1 archive, or `backend/scripts/fetch-deps.ts` unless `SKIP_AI_RUNTIME=1`). Shell code builds into `desktop/dist/`; `make clean` removes the outputs. Icon sources are in `desktop/assets/` (`make desktop-icons` regenerates them on macOS). Electron's profile is `veldr-desktop` (`veldr-desktop-<instance>` for a development instance, or `--user-data-dir`) in the system's application data directory and survives uninstalling; on macOS `veldr-desktop-keychain.json` beside it records which build owns the safeStorage keychain item ([30](features/30-variable-vault.md)). The desktop hub's namespace is the default one: on its host and on machines it uses `~/.veldr/`, with the settings, keybindings, machines list, vault and database of `veldr` without `--instance`. No desktop log files are kept: the last 16 KiB of the hub's stderr stay in memory for error dialogs.
