# GUI helper

Static, C-library-free Linux helper of program windows ([14](../../docs/features/14-gui-windows.md)): the X11 window manager with MIT-SHM and damage capture, JPEG and PNG encoding, the driver of the video encoder process, the GPU display's Wayland compositor and the display keeper. Built with Zig by [`native/build.sh`](../README.md) for amd64 and arm64; `zig build test` runs its tests on Linux. Imported from `davidliyutong/veldr-gui-helper` at v0.2.1 (`92d60a18`).

Its protocol with the node is `src/proto.zig`, read by `backend/features/gui/machine/helper.ts`; change both together.

The window manager bridges plain-text X11 `CLIPBOARD` through XFIXES and the node protocol. It serves `UTF8_STRING`, `TARGETS`, and Latin-1 `STRING` where representable. It reads one selection at a time, accepts direct and incremental transfers up to 48 KiB, and abandons a stalled transfer after three seconds. Owned text stays in memory while the helper owns the selection.

Unicode input uses empty X11 keycodes outside the physical keyboard range. The helper reports available slots and invalidates the node's cache when an external change affects them. On orderly shutdown it restores the mappings it still owns.

The repository's Xvfb integration suite (`scripts/gui-it.sh`) runs the helper `native/build.sh release gui-helper` built; `GUI_TEST_HELPER` points it at another build.
