# 14 · GUI windows

## Context

Programs started in panes on remote machines sometimes open windows (a matplotlib figure, the MuJoCo viewer, a Qt tool); over plain ssh they fail with `cannot open display`. Machines are typically shared servers without root, so nothing may need system packages or listen on TCP. What is needed is the program's window, not a remote desktop, often drawn with the GPU (OpenGL, or Vulkan for Isaac Sim), on the one the user picks where there are several.

## Goals / non-goals

Goals: windows of programs on remote Linux machines in the browser, one browser window per program window, with keyboard, mouse, bidirectional clipboard, and Chinese / Unicode IME input; no privileged installation; OpenGL and Vulkan on the machine's GPU, the chosen one where there are several; programs surviving network interruptions; nothing to configure for the common case.

Non-goals: a full remote desktop; the local machine (its windows open on the user's screen); macOS machines (capturing windows needs a permission granted only in a GUI session); audio.

## Design

One X display per instance and machine; the agent is its window manager and captures each top-level window separately; the hub routes frames to browser windows and input back. A node adopts the display and windows an earlier node of the instance left running.

### The machine side and the GUI helper

The node (`backend/features/gui/machine.ts`, `machine/`) decides; a native helper does the X work. The helper is one static executable per Linux architecture without a C library (it runs on glibc as old as CentOS 7's and on musl), built from `native/gui-helper` by `native/build.sh` ([native/README.md](../../native/README.md)). The Linux machine build carries it and places it in `<data>/gui/<digest prefix>/` (0700), checking its SHA-256 before each start (`machine/helper.ts`, which also speaks its protocol, `native/gui-helper/src/proto.zig`). Its commands: `gui-wm` (the window manager: damage, capture through MIT-SHM, JPEG, PNG and video encoding, input through XTEST), `gui-probe`, `gui-keep` (the keeper) and `gui-wl` (the GPU display's compositor).

The node keeps the display (`machine/display.ts`), the GPUs (`gpu.ts`), gpupick (`pick.ts`) and the encoder (`video.ts`), and decides what is sent, when and to whom (`wm.ts`, `flow.ts`); pixels never cross its one thread. The helper checks every message against fixed bounds and connects only to the X server whose process the node recorded and whose peer credentials are the user's.

### Display

- **Two kinds**, chosen by `gui.display` (`auto` or `xvfb`). The *GPU display* is Xwayland drawing through glamor, which gives clients DRI3: OpenGL and Vulkan render on the GPU without VirtualGL. `auto` takes it where the machine has an Xwayland whose `-terminate` takes a delay and a render node the user may open; one that fails or lacks DRI3 is replaced by Xvfb. The *plain display* is Xvfb, fetched where missing with `apt-get download xvfb` (no privileges, verified by apt) into `~/.veldr/hosts/<host>/xvfb/`.
- **A compositor of our own.** Xwayland needs a Wayland compositor and machines have none. Nobody looks at Xwayland's screen, so `gui-wl` serves that one client over a socket pair and draws nothing: it offers the globals glamor needs (including `wl_drm` for Xwayland before 24.1) and releases buffers at once.
- **Display number and cookie.** The number is reserved in `gui.json` of the runtime directory ([40](40-shared-homes.md)) and kept across restarts, so terminals keep a valid `DISPLAY`; each start writes a new cookie (`xauth.server`, and `xauth` for terminals, 0600). Anyone can create sockets in `/tmp/.X11-unix` and X clients cannot authenticate the server, so a number is used only while no other user's lock, socket or listener is on it, and the cookie goes only to a server whose peer credentials are the process the node started.
- **Lifetime.** The server runs with `-nolisten tcp` in its own session (it survives the agent and ssh) and exits a minute after its last client. The keeper holds a connection while the instance's terminal core runs, so the display lives as long as terminals with its `DISPLAY`; the hub asks for it (action `keep`). A change of kind waits until only the instance's own processes use the display.

### GPUs

`machine/gpu.ts`, `pick.ts`, `backend/features/gui/state.ts`.

- **The display's GPU** is the one chosen for the machine (`gui.gpuChoice`, below), else NVIDIA's driver's first (`/dev/nvidia0`), else the first render node the user may open; a GPU blocked for now is never taken. NVIDIA's driver shares buffers with the X server only in a layout (modifier) both name, else it copies every frame through the CPU; the compositor loads no driver, so it offers every layout NVIDIA's modifier can name and the driver takes those it has.
- **Vulkan presents only from the driver's first GPU** on a display without NVIDIA's X driver, Xvfb included: a program told to render elsewhere (Isaac Sim with `CUDA_VISIBLE_DEVICES`) fails to create its swapchain. The display state names the GPU that works (`vulkan_gpu`).
- **gpupick** (`gui.gpuPick`, off by default; a library built from `native/gpupick` like the helper), on machines with two or more NVIDIA GPUs, is preloaded into new panes' programs: a program started with `CUDA_VISIBLE_DEVICES` sees only those GPUs, as in a container, so the chosen GPU is the driver's first. Indices are rewritten to count among the GPUs left. The machine build writes it to `~/.veldr/gpupick/<digest prefix>/` (0600) when the hub asks (action `pick`, on every machine with two or more NVIDIA GPUs), after checking the dynamic loader takes it.
- **Choosing a GPU** (`gui.gpuChoice`: `auto` or a GPU's UUID; set per machine in its "Program windows" page, which lists the machine's GPUs by index and model). The display draws with it, programs of new panes that name no GPU get it (gpupick's `GPUPICK_DEFAULT`, whatever `gui.gpuPick` says), VirtualGL renders on its DRI device (`VGL_DISPLAY=/dev/dri/cardN`, which VirtualGL 3's EGL back end takes), and H.264 is encoded on it with NVENC (the encoder gets `CUDA_VISIBLE_DEVICES=<UUID>`; VA-API still takes the first render node that encodes H.264, since the encoder chooses it). A pane can be opened on another GPU from its header's program windows menu ("New pane on GPU n": `terminal.run`'s hub-only `gpu`, stripped like `workspace`).
- **gpupick for programs that name no GPU.** `GPUPICK_DEFAULT` gives them the default GPU, `GPUPICK_BLOCK` every GPU but the blocked ones: gpupick sets `CUDA_VISIBLE_DEVICES` to their UUIDs (so CUDA agrees) and `GPUPICK_IMPLIED` to the same value, and sets no `GPUPICK_KEEP`: the pane is not pinned. A program started with a `CUDA_VISIBLE_DEVICES` of its own (not equal to `GPUPICK_IMPLIED`) gets what it names, a blocked GPU included; an empty one changes nothing.
- **Switching.** A new choice applies to new panes at once. The display changes GPU (or kind) once no program but the instance's own uses it: until then the agent's status says what is pending and which programs hold the old one, the hub looks again every 15 s, and pages show "Switches to … when no program uses the display (N programs now)" with **Switch now**, which after a confirmation naming the programs restarts the display (action `restart-display`, `POST /api/m/{id}/gui/restart`, audited); those programs keep running but lose their windows. Open panes take the new variables with "Enable in open panes".
- **For now** (`POST /api/m/{id}/gui/override`, audited; kept by the hub in memory, never written to the settings, ended by **Restore all** or a restart of the hub): **Pause program windows** (as `gui.enabled` off for the machine: new panes get no display and windows are not shown; programs and the display stay; resuming attaches again), **No GPU** (the plain display once free, video only as VP8 on the CPU, no GPU variables in new panes), and **Block** a GPU (neither the display, NVENC nor programs that name no GPU take it; a chosen GPU that is blocked falls back to auto, with a note). The machine's program windows status and the status bar show a **Temporary** badge while any is in force.

### Terminals

`backend/features/gui/state.ts`, `enable.ts`; `backend/features/terminals/client.ts`, `shells.ts`.

- **New terminals.** While a machine's display is ready, the hub adds `DISPLAY` and `XAUTHORITY` to `terminal.run`'s `env` ([22](22-terminal-protocol.md)), replacing a client's own values; with `gui.gpuPick`, a GPU chosen for the machine or the pane, or GPUs blocked, gpupick's variables, and where `vglrun` works `VGL_DISPLAY` (`egl0`, or the chosen GPU's DRI device) (with `gui.gpu` = `all` also VirtualGL's `LD_PRELOAD`, except on the GPU display, where it would only add a copy per frame).
- **Open terminals** keep their environment. "Enable in open panes" (per machine) and palette commands (`POST /api/m/{id}/gui/enable`) type ` export DISPLAY=… XAUTHORITY=…` (leading space: not in history) only into a known shell waiting at its prompt; a terminal running a program is reported with the command to copy.

### Capture and video

- The helper keeps windows at their requested size at the origin and treats menus and tooltips as layers. A window's terminal comes from `HC_TERMINAL_ID` in its program's environment when `HC_TERMINAL_SOCKET` is the instance's terminal core.
- **Pictures.** Composite gives each window its own pixmap; Damage reports changes. Each tick the changed areas of watched windows are sent as JPEG tiles (PNG for small areas), and a window that stays unchanged for 400 ms again as PNG, so still pictures end up exact. Windows the controller sent input to within the last second are served first when a batch cannot take every window's changes. The helper captures and encodes one batch while the next waits in it, so the node collects the next batch while the frames of the last go out.
- **Flow** (`machine/flow.ts`). Frames in flight are bounded by a budget of the window's pacing viewer: the highest delivery rate acknowledgements showed lately times the shortest round trip of the last 10 s, plus a bounded queue. A window idle for a while keeps the rate its link took (time without acknowledgements, and frames sent with room to spare in the budget, do not lower it), so the first frames after an interaction are not held to the 64 KB floor; before anything was measured the budget is two 1024² tiles' worth. JPEG and PNG sizes are estimated apart, and the lossless pictures of a settled window go only as far as the budget holds them, so they never queue in front of the next change. When the budget held frames back and no round trip near the shortest came for 10 s, the queue drains, one frame goes alone and a few follow until it is drawn, which measures the round trip again.
- **Video** (`gui.video`). A window that keeps changing (a simulator) is sent as a video stream while all its viewers decode a kind the machine makes (`?video=`: `avc1`, `vp8`; WebCodecs, secure contexts only); once still it goes as PNG, and any failure sends pictures (`#stats` says why). The encoder is a small program on ffmpeg's libraries (H.264 from NVENC or VA-API, VP8 on the CPU) that writes each frame's packet at once; every hub executable embeds both Linux encoders and pushes the machine's to `~/.veldr/video/<digest prefix>/`, run only when its SHA-256 matches. Which kinds the machine encodes is probed all at once while the hub attaches, and kept beside the encoder for a day.
- **Starting and resting a stream.** An encoder can take seconds to start (a GPU's initialization). The helper starts it beside the capture (`video_open`, answered by `video_ready`) as soon as a window has changed much in 4 of the last 12 ticks, and the window goes as pictures until it runs: no window's capture waits for an encoder. A stream ends for its viewers after 5 s without changes or once nobody watches the window, and its encoder stays 60 s: the window moving again resumes the stream at once with a key frame.
- **Streams the browser can always join.** Each key frame comes after its stream's announcement (`video` event), so a browser window that missed the start, or whose decoder failed, decodes from the next key frame. A browser window that gets a frame of a stream it does not know asks for a key frame (the hub sends it the stream again); a decoder that holds a frame back is not waited for (the frame is acknowledged after 150 ms and drawn when it comes out); one that does not configure, or fails three times in a row, has the window sent to its viewers as pictures (command `pictures`), also after a reconnect.
- **Input** is replayed with XTEST; keys are physical (`KeyboardEvent.code` → X keycode) on a US layout, so programs' key bindings work.
- **Caps Lock** stays in the browser (`web/src/gui/session.ts`): each key press carries its state (`capsLock`, `getModifierState('CapsLock')`), and the window manager (`machine/wm.ts`) presses and releases Caps Lock (keycode 66, which toggles the display's Lock) before the key when the display's Lock differs. The Caps Lock key itself is never sent, and the node drops it from any client: on macOS a short press may only switch the input source, leaving the lock as it was, and Chrome there reports the key as a keydown when the lock comes on and a keyup when it goes off, so forwarded presses left the display's Lock out of step and letters in the wrong case. The node knows the Lock only from its own presses: it assumes it off on a new window manager, turns it off before typing text as KeySyms or ASCII keystrokes (IME commits, pastes without the clipboard: the Lock would change the case of their letters) and before an orderly end (hand-over to a newer node, agent close), so the next window manager finds it as assumed. A client of an earlier release sends the key and no state, so with a hub or node of an earlier release Caps Lock does not reach the display (Shift does).

### Clipboard and Chinese / Unicode IME

`backend/features/gui/machine/helper.ts`, `keymap.ts`, `wm.ts`; `web/src/gui/clipboard.ts`, `ime.ts`, `session.ts`, `GuiWindowPage.tsx`.

- **Helper wire protocol (`helper.ts` ↔ `native/gui-helper/src/proto.zig`)**:
  - `Out.Ready (1)` remains backward compatible with older helpers sending the original 5-byte payload `[u8 shm][u16 width][u16 height]` (`caps = 0`, `freeKeycodes = []`). Newer helpers append `[u32 caps][u8 nFree][u8... freeKeycodes]` where `caps` is a bitmask of `HelperCaps.Clipboard = 1 << 0` (X11 `CLIPBOARD` selection + `XFIXES` `SelectionNotify`) and `HelperCaps.UnicodeKeymap = 1 << 1` (dynamic transient keycode remapping via `XChangeKeyboardMapping`), and `freeKeycodes` lists up to 64 unused X11 keycodes (`8..255`).
  - **Node → Helper**:
    - `In.ClipboardSet (11)`: `[u32 seq][u32 len][utf8 text]` (≤ `MAX_CLIPBOARD_BYTES` = 48 KiB) — helper claims X11 `CLIPBOARD` ownership and serves `UTF8_STRING` / `STRING` / `TARGETS` requests; echoes back `seq` when notifying changes so the node suppresses own-write loops.
    - `In.ClipboardRequest (12)`: `[u32 seq]` — helper queries the current X11 `CLIPBOARD` owner (`XConvertSelection` for `UTF8_STRING`) and answers with `Out.Clipboard`. Both clipboard commands use nonzero sequence numbers. The helper reserves zero for unsolicited X11 changes.
    - `In.KeySymMap (13)`: `[u8 keycode][u32 keysym]` — helper maps one transient X11 keycode to a Unicode KeySym (`0x01000000 | codepoint` for `U+0100..U+10FFFF`) before the node sends `In.Key` press/release.
  - **Helper → Node**:
    - `Out.Clipboard (10)`: `[u32 seq][u32 owner][u32 len][utf8 text]` (≤ 48 KiB) — emitted on `XFIXES` `CLIPBOARD` change or in reply to `In.ClipboardRequest`.
    - `Out.KeymapReset (11)`: optional `[u8 nFree][u8... freeKeycodes]` — emitted when an external X11 keymap change invalidates the available slots or cached mappings. If the pool becomes empty or available again, `Out.Ready` updates the node's capabilities and resets its keycode cache. Only the first `Out.Ready` resolves the startup wait.
  - **Graceful fallback for older helpers**: when `Out.Ready` carries `caps = 0`, the node never emits opcodes `11`, `12`, or `13`, omits `ev: 'caps'`, drops clipboard commands, and falls back to US-layout physical ASCII keystrokes (`asciiKeystrokes`) for text input.
- **Bidirectional clipboard gating (`web/src/gui/clipboard.ts`)**:
  - Remote X11 `CLIPBOARD` changes (`ev: 'clipboard'`) reach only the controlling hub (`wm.controller()`), are never cached across late-attaching viewers, and pass through `web/src/vt/clipboard.ts`'s `programCopied` gate (`terminal.programClipboard = auto | ask | off`, with `CLIP_AUTO_MS` user-input gating and in-window toasts rendered by `GuiWindowPage.tsx`).
  - Local paste events (`Cmd+V` / `paste`) and pre-paste `Ctrl+V` / `Shift+Insert` sync local text (trimmed cleanly on UTF-8 code-point boundaries to ≤ 48 KiB) to the remote X11 `CLIPBOARD` (or fall back to Unicode KeySym injection when `terminal.programClipboard === 'off'` or the helper lacks clipboard support).
  - The helper serves `UTF8_STRING`, `TARGETS`, and `STRING` for Latin-1 text. It reads direct and incremental selections one at a time, with a 48 KiB limit and a three-second timeout.
- **Chinese / Unicode IME (`web/src/gui/ime.ts`, `backend/features/gui/machine/keymap.ts`)**:
  - A hidden focusable `<textarea class="gui-ime-input">` placed at the active pointer coordinates captures OS IME composition (`compositionstart` / `compositionupdate` / `compositionend`), while `imeKey()` (`web/src/ime.ts`) plus a suppressed-code set isolates all composing `keydown` and matching `keyup` events from raw physical X11 keycodes.
  - By default (`mode: 'keysym'`), the node's `UnicodeKeycodePool` allocates transient keycodes on demand from the empty non-modifier slots the helper reports above the physical evdev+8 range. The helper keeps still-eligible slots when a new slot becomes free. The node sends `In.KeySymMap` on cache misses and synthesizes `In.Key` down/up per character. On orderly exit the helper waits for an X11 reply after releasing held input and restoring the mappings it still owns.
  - For remote X11 apps incompatible with synthetic Unicode KeySyms, the bottom-right toggle switches to clipboard-paste mode (`mode: 'paste'`, persisted locally via `gui.imeMode`). It writes the committed string via `In.ClipboardSet` and sends `Ctrl+V`. The front end uses paste automatically with a clipboard-only helper when clipboard sync is enabled. With `terminal.programClipboard = off`, IME commits use explicit KeySym mode and leave the clipboard alone.

### Routing and browser windows

`backend/features/gui/manager.ts`, `router.ts`; `web/src/gui/`.

- The hub prepares a machine's display once per connection (status, install, start, attach) and retries failures with a backoff. Every `/ws` client gets `gui` messages with each machine's phase (`installing`, `ready`, `error`, `unavailable`, `not_running`, `disconnected`, …) and windows.
- **Several hubs** ([39](39-nodes.md)) attach to the one window manager. One controls (input, focus, closing); the others show **View only** with **Take Control**; when the controller goes, the hub attached longest takes over. Each hub, and each browser window, that falls behind skips frames and then gets the whole window, so a slow viewer never slows the fastest. Commands to the agent are built by the hub, never forwarded from the browser.
- **Nothing but frames is dropped.** Events (windows, roles, stream announcements) reach a hub and a browser window behind on frames all the same; one that takes no events at all is disconnected and comes back. Commands to the agent are never dropped: acknowledgements of a window and pointer motion are coalesced, and an agent that takes none has its stream reset. The attach stream lets the node send 8 MiB ahead of the hub's reading (a yamux stream window of its own), so a link of large bandwidth-delay product is bounded by the flow, not by the stream.
- **Viewers** (below `operate`, [08](08-web-access-and-security.md#users-and-authorization)) only watch: their windows send no input and take no control, and closing is refused. A display is prepared by the hub itself (a machine ready, a setting changed), never by a page, so a viewer's page installs and starts nothing.
- `/m/{machine}/gui/{window}` shows one window at the program window's size. A window that appears while its terminal is on screen opens at once (else a toast offers it); others are marked on their pane header ([04](04-layout-and-keyboard.md)) and listed in the status bar. Closing the browser window closes the program window after a grace that a reload cancels; losing the connection closes nothing.

### Settings

`gui.enabled` (also the plugin's switch, [27](27-plugins.md)), `gui.display`, `gui.gpu` (`vglrun`, `all`), `gui.gpuPick`, `gui.gpuChoice` (chosen on a machine's page among its GPUs) and `gui.video`, in the "Program windows" section, per remote machine or fixed by flags ([reference](../reference.md#program-windows)). Turning the GUI off for a machine stops giving new panes the variables; running programs keep their windows. Processes and files on machines and their bounds: [deployment](../deployment.md#remote-resources).

## Alternatives considered

| Option | Why not |
| --- | --- |
| VNC with noVNC, Xpra, GTK Broadway | A whole desktop or all windows in one page, root or conda to install; Broadway is GTK only. |
| Only Xvfb | No DRI3: OpenGL on the CPU, NVIDIA Vulkan copies every frame (Isaac Sim at a third of the GPU display's frame rate). |
| An existing compositor (weston, cage, sway) | Not on machines and needs libraries missing there. |
| Xwayland on the chosen GPU, or a display per GPU | The driver presents Vulkan only from its first GPU regardless; `DISPLAY` is set before a program chooses. |
| Hiding GPUs with namespaces or seccomp, or a wrapper command | Unprivileged namespaces are restricted; projects' launch commands set `CUDA_VISIBLE_DEVICES` themselves and work unchanged with a preload. |
| WebRTC | UDP does not pass the ssh connection, and it leaves the guarded WebSocket. |
| Only pictures | MuJoCo at 60 fps needs 44 Mbit/s as pictures, 1.7 Mbit/s as H.264. |
| The ffmpeg program, or the machine's own | Its muxers hold each frame until the next, stalling acknowledgement-paced streams; machines' builds are missing or vary. |
| A long idle timeout instead of a keeper | The display would outlive its terminal core as an orphan. |
| `DISPLAY` only when asked, or typed into every pane | Setup in every pane; typing would land in agents' prompts and editors. |
| Forwarding the Caps Lock key | A macOS input source switch reaches the page as Caps Lock events that toggle nothing locally, and Chrome on macOS reports one event per toggle; the display's Lock drifts. |
| Typing resolved characters (`KeyboardEvent.key`) | Programs' key bindings need physical keys, and the US layout would apply Shift and Lock to them again. |
| The X client or the keeper in JavaScript | Capture at frame rate on the node's one thread would hold back every terminal; a Bun keeper idles at tens of MB. |
| The helper and gpupick in repositories of their own, like the encoder | Their protocol and ABI change with the node's code; a change would then need a release and a new pin in another repository. They build in seconds with a zig `native/build.sh` fetches itself, and reproducibly. The encoder stays apart: it builds FFmpeg and its libraries per architecture in Docker. |

## Failure modes

- **No Xvfb and no apt** → phase `unavailable`; panes behave as over plain ssh.
- **Preparation or attach error** → the status bar shows it with a link to the settings; an unsafe `/tmp/.X11-unix` (such as another user's `Xvfb` having created it first, or a missing sticky bit) reports the actual owner, mode and fix command; logs on the machine: `xvfb.log`, `xwayland.log`, `gui-keep.log` in the host's directory.
- **Network interruption** → browser windows show "Reconnecting"; programs and windows stay and are adopted again.
- **Display number taken by another user** after the display idled out → a new number; terminals created earlier point at the old one.
- **Vulkan on another GPU than the driver's first, gpupick off** → the swapchain fails; the settings name the GPU that works.
- **Another GPU or kind asked for while programs use the display** → it stays as it is, pending, until they end or Switch now; a GPU chosen that the machine no longer has → auto.
- **No GPU encoder** → VP8 on the CPU where viewers decode it, else pictures; a browser without WebCodecs or a secure context gets pictures.
- **An encoder slow to start** (a busy GPU) → pictures until it runs; `#stats` says the encoder is starting.
- **A browser that cannot decode the stream** (no decoder for its profile, or one that keeps failing) → pictures for the window's viewers while that browser window shows it.
- **No GUI helper in the build** (a run from the sources) → the attach fails with "this build carries no GUI helper for the machine"; panes still get the display.
- **The helper ends** → the hubs attach again with a new window manager; programs and windows stay.
- **The display's Lock on while the node assumes it off** (a window manager that ended without turning it off: killed, or a node of an earlier release that forwarded Caps Lock) → letters come out in the other case whatever Caps Lock is in the browser; pressing Caps Lock on the display from a pane (`xdotool key Caps_Lock`), or a new display, puts it back in step.

## Security

- The display is reachable only with its cookie (0600, new at each start), never over TCP; programs on it run as the user and X11 does not isolate them from each other.
- Other users cannot pose as the display while the node uses it (peer credentials, ownership checks in `/tmp`), but a terminal created earlier keeps `DISPLAY` after its display ended.
- Window contents, input, clipboard and IME text travel the guarded paths of terminals; a client cannot override the display variables. Clipboard and IME commands (`clipboard`, `clipboard_request`, `text`) are accepted only from the controlling hub at `operate` or higher and capped at 48 KiB (`MAX_GUI_CLIPBOARD_BYTES`) / 16 KiB (`MAX_GUI_IME_TEXT_BYTES`). Remote X11 clipboard updates are forwarded only to the controller, never cached for late viewers, and gated by `terminal.programClipboard` (`web/src/vt/clipboard.ts`).
- What runs on the machine is verified: Xvfb packages by apt, the helper (before each start), gpupick and the encoder by SHA-256. The compositor listens nowhere.

See [SECURITY.md](../../SECURITY.md).

## Testing

- `backend/features/gui/machine.test.ts`, `machine/*.test.ts`: the machine side with a fake helper (two hubs' control, malformed commands, flow on a simulated slow link, video decisions, display numbers against other users' files, placement by digest, `UnicodeKeycodePool` LRU allocation/reset and `asciiKeystrokes`, clipboard/IME wire codecs, legacy 5-byte `Ready` fallback, controller-only clipboard echo suppression, KeySym vs paste injection, and the display's Lock following key presses, off for text and at hand-over).
- `state.test.ts`, `manager.test.ts`, `router.test.ts`, `routes.test.ts`: GPU choice, pending displays, Switch now and the overrides (with their routes), terminal environments, enabling open panes, routing, forged acknowledgements, viewers, controller-only clipboard/IME gating and `caps` replay, the close request; `backend/features/terminals/terminals.test.ts` and `integration.test.ts` (`shells`): the variables in `terminal.run`.
- `backend/features/gui/integration.test.ts` (`make it` with Xvfb, or `scripts/gui-it.sh` in Docker): requires the pinned helper to advertise clipboard and Unicode input on Xvfb and tests the Lock modifier the window manager sets from key presses, direct and incremental clipboard transfers, Unicode KeySyms, remapping after an external keymap change, and clipboard-mode paste with `e2e/fakes/xclient.ts`. Set `GUI_TEST_HELPER` to exercise a locally built helper binary. Video uses a stand-in encoder.
- `backend/features/gui/latency.test.ts` (extended; `EXTENDED_TESTS=1 GUI_LATENCY_REPORT=1 scripts/gui-it.sh features/gui/latency.test.ts`): the real helper and a program that draws all the time, or for a few seconds after a key press once idle, watched by a simulated browser at the end of a 40 Mbit/s link with 30 ms round trips: the first frame, frames keep coming while the encoder starts (a stand-in taking 1.5 s, or the real encoder with `GUI_TEST_ENCODER`), the frame rate a second after the key press, and no stream left frozen.
- `web/src/__tests__/gui*.test.ts`: keycodes, decoding, the window session (Caps Lock kept local, its state on each key press), the status bar, `imeKey()` composition isolation, keysym/paste toggle persistence, and `vt/clipboard.ts` gating/fallback (`guiClipboardIme.test.ts`).
- `e2e/machines` (`payloads/gui`): the machine side on old kernels and C libraries (CentOS 7, Ubuntu 18.04, Alpine). `native/build.sh test` runs the helper's own tests (`zig build test`) and builds gpupick, the encoder is tested in its own repository; GPU displays, NVENC, VA-API and gpupick are checked by hand on NVIDIA and AMD machines.
