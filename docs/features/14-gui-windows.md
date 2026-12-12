# 14 · GUI windows

Windows that programs in panes open on remote Linux machines (a matplotlib figure, the MuJoCo viewer, Isaac Sim) appear as browser windows, one per program window, with keyboard, mouse, clipboard and IME input, rendered on the machine's GPU.

## Context

Over plain ssh such programs fail with `cannot open display`. Machines are typically shared servers without root, so nothing may need system packages or listen on TCP. What is needed is the program's window, not a remote desktop, often drawn with OpenGL or Vulkan on the GPU the user picks where there are several. Deliberately out of scope: a full remote desktop, the hub's own machine (its windows open on the user's screen), macOS machines (capturing windows needs a permission granted only in a GUI session) and audio.

## Decisions

### One display per instance and machine, the node its window manager

The node runs one X display per instance and machine, manages its windows and captures each top-level window on its own; the hub routes frames to browser windows and input back. VNC with noVNC, Xpra and GTK Broadway were rejected: they show a whole desktop or every window in one page, need root or conda to install, and Broadway serves GTK only.

### A native helper does the X work

The node decides what is sent, when and to whom; a native helper (`native/gui-helper`) captures, encodes, injects input, runs the GPU display's compositor and keeps the display alive. Capturing at frame rate on the node's single thread would hold back every terminal, and a keeper written in Bun idles at tens of MB. The helper is a static executable without a C library, so it runs on old glibc and on musl. The helper and gpupick live in this repository because their protocol and ABI change with the node's code and they build in seconds; the video encoder builds FFmpeg per architecture in Docker and so lives in its own repository.

### The GPU display, Xvfb as the fallback

The default display is Xwayland drawing through glamor, which gives clients DRI3, so OpenGL and Vulkan render on the GPU without VirtualGL. Xvfb alone has no DRI3: OpenGL falls back to the CPU and NVIDIA's Vulkan copies every frame (Isaac Sim ran at a third of the GPU display's frame rate). Machines have no Wayland compositor, and weston, cage or sway need libraries that are missing there, so the helper is a compositor of its own that serves Xwayland alone and draws nothing. Where no usable Xwayland or render node exists, the node uses Xvfb, fetched without privileges by `apt-get download` (verified by apt) when missing.

### Display lifetime follows the terminal core

The X server runs with `-nolisten tcp` in its own session, so it outlives the node and ssh, and exits a minute after its last client. A keeper connection holds it while the instance's terminal core runs, so the display lives exactly as long as terminals carry its `DISPLAY`. A long idle timeout was rejected because the display would outlive its terminal core as an orphan. The display number is kept across restarts so terminals keep a valid `DISPLAY`; a node adopts the display and windows an earlier node of the instance left running.

### Changes wait until no program uses the display

A change of display kind or GPU applies to new panes at once, but the display itself switches only when no program other than the instance's own uses it, since restarting it takes the windows from running programs. **Switch now** restarts it anyway after naming those programs. Temporary overrides (pause, no GPU, block a GPU) are kept by the hub in memory, never written to the settings, so a hub restart ends them.

### Choosing a GPU: gpupick rather than a display per GPU

On a display without NVIDIA's X driver, Vulkan presents only from the driver's first GPU, so a program told to render elsewhere (`CUDA_VISIBLE_DEVICES`) cannot create its swapchain. A display per GPU or Xwayland on the chosen GPU does not help: the driver still presents from its first GPU, and `DISPLAY` is set before a program chooses. gpupick (`native/gpupick`, off by default) is preloaded into new panes' programs and hides every GPU that `CUDA_VISIBLE_DEVICES` does not name, as a container would, so the chosen GPU becomes the driver's first. Namespaces or seccomp were rejected because unprivileged namespaces are often restricted; a wrapper command was rejected because projects' launch commands set `CUDA_VISIBLE_DEVICES` themselves and work unchanged with a preload. A program that names its own GPUs gets what it names.

### `DISPLAY` for new panes, typed only into idle shells

While a machine's display is ready, the hub adds `DISPLAY`, `XAUTHORITY` and the GPU variables to new terminals' environment, replacing any values the client sent. Open terminals keep their environment; enabling them types an `export` only into a known shell waiting at its prompt (with a leading space, so it stays out of history), and reports a terminal running a program with the command to copy. Setting `DISPLAY` only when asked would need setup in every pane, and typing into every pane would land in agents' prompts and editors.

### Pictures, and video for windows that keep changing

Changed areas go as JPEG tiles, and a window that settles goes again as PNG, so still pictures end up exact. A window that keeps changing goes as H.264 (NVENC or VA-API) or VP8 (CPU) while all its viewers decode that kind with WebCodecs: as pictures, MuJoCo at 60 fps needs 44 Mbit/s, as H.264 1.7 Mbit/s (a 1706×960 viewer, H.264 from NVENC, measured November 2026). The encoder is a small program on FFmpeg's libraries that writes each frame's packet at once; the `ffmpeg` program's muxers hold each frame until the next, which stalls acknowledgement-paced streams, and machines' own builds are missing or vary. No window waits for an encoder: it goes as pictures until the encoder runs, and any video failure falls back to pictures. Each key frame follows its stream's announcement, so a browser window that missed the start or lost its decoder joins at the next key frame. WebRTC was rejected because UDP does not pass the ssh connection and it would leave the guarded WebSocket.

### Acknowledgement-paced flow; only frames are dropped

Frames in flight are bounded by a budget derived from the measured delivery rate and round trip of the window's viewers, so frames never queue in front of the next change. Each hub and browser window that falls behind skips frames and then gets the whole window, so a slow viewer never slows the fastest. Events (windows, roles, stream announcements) and commands to the agent are never dropped. The attach stream has a yamux window of its own, so the flow and not the stream bounds a link with a large bandwidth-delay product. A browser window whose page is hidden tells the hub, which stops sending it frames and stops capturing for it.

### Physical keys, and Caps Lock kept in the browser

Keys are sent as physical keys (`KeyboardEvent.code` → X keycode) on a US layout, so programs' key bindings work; typing resolved characters (`KeyboardEvent.key`) was rejected because the US layout would apply Shift and the Lock to them a second time. The Caps Lock key itself is never forwarded: on macOS a short press may only switch the input source without changing the lock, and Chrome on macOS reports one event per toggle, so the display's Lock would drift. Instead each key press carries the browser's Caps Lock state, and the node toggles the display's Lock before the key when they differ.

### Unicode and IME text, clipboard sync

Committed IME text is typed as Unicode KeySyms on transient keycodes the node maps on demand. For programs that mishandle synthetic KeySyms, a paste mode sets the X clipboard and sends Ctrl+V. The clipboard syncs both ways, but a remote change reaches only the controlling hub, is never cached for viewers who attach later, and passes the same `terminal.programClipboard` gate as terminals' OSC 52 writes ([26](26-web-terminals.md)).

### Several hubs: one controls, the others view

Several hubs ([39](39-nodes.md)) attach to one window manager. One controls (input, focus, closing); the others view and may take control, and when the controller leaves the hub attached longest takes over. Commands to the agent are built by the hub, never forwarded from the browser. Users below `operate` reach no window (a viewer only observes terminals, [08](08-web-access-and-security.md)), and a display is prepared by the hub itself (a machine ready, a setting changed), never by a page, so a page installs and starts nothing.

### The window's toolbar hides at the top edge

A program's window is the program's: the browser window shows it edge to edge, and its own toolbar (Send Keys, the virtual keyboard, the IME's mode, Collapse) waits behind a handle at the top edge, shown while the pointer is there or on it, while it has the keyboard or a menu open, or always once pinned. A fixed bar would cover the program's own menu bar or change the window's size, and so the program's. Its buttons are the kit's icon buttons, which say in their hints what they do and, for a connection that only views, why they cannot. For the same reason the page's notices (this connection only views, with Take Control; a dialog of the program the browser kept from opening, with Open) are the kit's one-line notices floating over the picture's top edge in one column, not a line under a header the page does not have.

### Closing and collapsing

Closing the browser window closes the program window after a grace that a reload cancels; losing the connection closes nothing. **Collapse** closes the browser window but leaves the program window open and sends nothing until it is shown again.

## Invariants

- The helper's wire protocol is `native/gui-helper/src/proto.zig` and `backend/features/gui/machine/helper.ts`, changed together; the node sends clipboard and KeySym messages only to a helper whose `Ready` advertises them.
- The node knows the display's Lock only from its own presses: it assumes it off on a new window manager, and turns it off before typing text (KeySyms or ASCII keystrokes) and before an orderly end (hand-over, agent close), so the next window manager finds it as assumed (`backend/features/gui/machine/wm/input.ts`).
- Pixels stay in the helper: the node's thread routes encoded frames only.
- The web UI's program-window feature lives inside `web/src/plugins/gui/` as a lazy plugin (`gui.enabled`) with `hubEventTypes: ['gui']` buffering initial `/ws` snapshots; its standalone popup page (`GuiWindowPage`) is loaded only through the dynamic `standaloneRoutes` entry (using `parseGuiPath` from `web/src/plugins/gui/route.ts`), keeping the popup streaming and input stack out of the main window bundle.
- Processes and files the feature leaves on machines are bounded as [deployment](../deployment.md#remote-resources) describes.

## Security

- The display is reachable only with its cookie (0600, new at each start), never over TCP. Anyone can create sockets in `/tmp/.X11-unix` and X clients cannot authenticate the server, so a display number is used only while no other user's lock, socket or listener is on it, and the cookie goes only to a server whose peer credentials are the process the node started. A terminal created earlier keeps `DISPLAY` after its display ended.
- Programs on the display run as the user, and X11 does not isolate them from each other.
- Window contents, input, clipboard and IME text travel the guarded paths of terminals; a client cannot override the display variables. Clipboard and IME commands are accepted only from the controlling hub at `operate` or higher, and are size-capped.
- What runs on the machine is verified: Xvfb packages by apt, the helper before each start, gpupick and the encoder by SHA-256. The compositor listens nowhere.

See [SECURITY.md](../../SECURITY.md).
