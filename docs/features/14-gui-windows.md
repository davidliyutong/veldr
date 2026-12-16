# 14 · GUI windows

## Context

Programs launched through SSH on shared Linux machines often lack a display. A plot or simulator needs its own interactive window and may require GPU rendering. Support individual top-level windows without root privileges or a network listener. The local desktop already shows its own windows. Capturing macOS programs would require permission in a graphical session.

## Decisions

### A display shared by the instance

Use one X display per machine and instance. The node decides how to route windows and input. A [native helper](../../native/gui-helper/README.md) handles pixels, encoding and input so capture at frame rate cannot block terminal traffic on the node. Its static build supports older Linux libraries and musl.

Run the X server in its own session. A keeper connection holds it while the terminal core runs. Without that connection an idle display could exit while shells still carry its `DISPLAY`. Preserve the display number across restarts and adopt existing windows on [node takeover](39-nodes.md#upgrades-without-interruption). Bound helper and encoder lifetimes [separately](../deployment.md#remote-resources).

A change of display kind or GPU can destroy running windows. Wait for external clients to leave unless the user confirms an immediate switch with the affected programs identified. Temporary overrides expire with the hub.

### GPU selection

Use Xwayland with glamor and DRI3 for direct GPU rendering. The helper supplies a compositor dedicated to Xwayland because servers may lack a desktop environment. Where Xwayland or a usable render node is unavailable, use Xvfb. Missing packages can be downloaded and unpacked without privileges through apt. Xvfb lacks DRI3, which can force software rendering or additional frame copies.

Without NVIDIA's X driver, Vulkan presentation can depend on the first visible GPU even when a program selects another for computation. Choosing the display's GPU alone cannot fix that. The optional [gpupick preload](../../native/gpupick/README.md) limits device visibility according to `CUDA_VISIBLE_DEVICES` at program startup. Treat it as a compatibility aid. It offers no security isolation.

### Existing and new terminals

Supply display, authentication and GPU settings at [terminal launch](22-terminal-protocol.md#environment-and-file-requests). Display values override conflicting client values. Existing shells retain their original environment. On request, type an export only into a known idle shell. A leading space keeps it out of history on shells configured to honor that convention. Offer the command for manual use when another program owns the terminal.

### Frame delivery

Use JPEG tiles for changed areas and a lossless PNG after motion settles. For sustained motion, switch to video only when active viewers support a common codec. Keep pictures available while a hardware or software encoder starts and on failure. Emit packets promptly because waiting for a later frame can stall an acknowledgement-driven stream. Announce the stream before each key frame so a restarted decoder can rejoin.

Pace a window from the controlling hub's acknowledgements while it watches, otherwise from the longest-attached active viewer. Reset delivery estimates when that viewer changes. Bound frames in flight by throughput and round-trip time. Slow viewers can skip frames and recover with a complete image. Preserve ordered window and control events. Disconnect a viewer if its event queue fills. Stop capturing when no visible viewer needs the window.

### Input across hubs

One hub controls keyboard, pointer, focus and closing. Other hubs can take control. Release held keys and buttons during transfer. If the controller leaves, the longest-attached hub takes over.

Send physical keys to the US X keymap so Shift and Lock apply once. Keep Caps Lock keystrokes local because macOS can use them to change input source. Synchronize the browser's lock state on key presses. Clear it before injecting text and during orderly handover.

Keep composition separate from key events. Send committed Unicode through temporary X key mappings or paste through the X clipboard for programs that mishandle synthetic key symbols. Bound input and clipboard data. Only the current controller receives clipboard updates. Suppress echoes and discard replies to a former controller. Apply the [terminal clipboard policy](26-web-terminals.md).

### Window lifetime

Overlay the toolbar so showing it cannot resize the application. Closing a viewer requests window closure after a grace period that a reload can cancel. Collapsing keeps the program running and pauses delivery. A disconnected viewer cannot authorize closure.

## Security

X11 clients on one display can affect each other. Disable TCP and issue a fresh private cookie on startup. Other users can create X sockets, and clients cannot authenticate the server. Reject occupied display numbers and verify the server's peer credentials before sending the cookie. Old shells can retain a display number after its server exits.

Verify the helper, encoder, preload and downloaded packages before use. Keep the [native protocol](../../native/gui-helper/src/proto.zig) and [node implementation](../../plugins/gui/machine/helper.ts) in sync. Use clipboard and Unicode messages only when the helper advertises support. See [program window safeguards](../../SECURITY.md#terminals-and-program-windows).
