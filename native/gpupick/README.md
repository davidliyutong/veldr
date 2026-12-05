# gpupick

`LD_PRELOAD` library (`gpupick.so`) for Linux machines with several NVIDIA GPUs: a program started with `CUDA_VISIBLE_DEVICES` can open only the `/dev/nvidiaN` of the GPUs it names, so the chosen GPU is its first ([14](../../docs/features/14-gui-windows.md), "GPUs"). Cross-compiled against glibc 2.17 with Zig by [`native/build.sh`](../README.md). Imported from `davidliyutong/veldr-gpupick` at v0.1.0 (`7dc0f399`); `backend/features/gui/machine/pick.test.ts` runs it on Linux.
