# GUI helper

The static, C-library-free Linux helper of program windows ([14](../../docs/features/14-gui-windows.md)): the X11 window manager with capture, the image encoding, the driver of the video encoder process, the GPU display's Wayland compositor and the display keeper. Imported from `davidliyutong/veldr-gui-helper` at v0.2.1 (`92d60a18`); built with Zig by [`native/build.sh`](../README.md).

Its protocol with the node is `src/proto.zig`, read by `backend/features/gui/machine/helper.ts`; change both together.
