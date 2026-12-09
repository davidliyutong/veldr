# Native helpers

The executables and libraries of our own that the hub, the machines and the desktop app run beside the TypeScript code. They live here because their wire protocols and ABIs change together with the hub's code. Large upstream projects that are only packaged (the terminal emulator `veldr-vt`, the video encoder `veldr-encoder`, the local AI runtime `veldr-ai-runtime`) stay in repositories of their own, pinned in `backend/scripts/deps.ts`.

| Helper | What it is | Platforms | Where it goes |
| --- | --- | --- | --- |
| `pty-holder/` | C11 process holding one terminal's PTY, so terminals outlive the node ([21](../docs/features/21-terminal-core.md)) | darwin, linux (glibc 2.17 and musl), amd64 and arm64 | embedded per platform in the hub's executable |
| `quic/` | Go QUIC transport between hub and node ([02](../docs/features/02-multi-machine-transport.md)) | darwin, linux, windows-amd64 | embedded per platform for nodes; beside the hub in the desktop app |
| `rtc/` | Go/Pion WebRTC transport of hublink ([46](../docs/features/46-remote-mode.md)) | darwin, linux, windows-amd64 | beside the hub: in each release archive (the glibc build in the musl ones) and in the desktop app |
| `gui-helper/` | Zig window manager, capture, compositor and keeper of program windows ([14](../docs/features/14-gui-windows.md)) | linux amd64 and arm64, static | embedded in Linux executables |
| `gpupick/` | C `LD_PRELOAD` library choosing NVIDIA GPUs ([14](../docs/features/14-gui-windows.md)) | linux amd64 and arm64, glibc 2.17 | embedded in Linux executables |

## Building

```sh
native/build.sh release [helper...]   # every platform into dist/native, with SHA256SUMS (make native)
native/build.sh host <helper> <out>   # one helper for this host (tests)
native/build.sh test                  # formatting, vet and the tests (make native-test)
```

The toolchains are the official zig and Go archives pinned with their SHA-256 in `native/scripts/toolchains.env`, which `native/scripts/toolchain.sh` fetches into `.toolchains/` and checks; only `host` builds of `pty-holder` need a C compiler of the system. A zig or Go on `PATH` is used only with `NATIVE_TOOLCHAIN_FROM_PATH=1`, because packaged builds of zig name their linker differently, which changes every executable's bytes.

- The builds are reproducible: the same sources give the same bytes on Linux and macOS, and CI builds on both and compares `SHA256SUMS`.
- Outputs carry no product name. `backend/scripts/build.ts` and `scripts/desktop.sh` name and place them, and take only files that match `dist/native/SHA256SUMS` (`backend/scripts/native.ts`).

## Licenses

The Go modules the QUIC and WebRTC helpers link are listed with their license files in `licenses/native-go/`. After changing `go.mod`, run `native/scripts/go-notices.sh` (CI runs it with `--check`) and then `scripts/notices.sh`, which copies them into `THIRD_PARTY_NOTICES.md`.

## Adding a helper

Add its directory and its build and platforms to `native/build.sh` (`platforms_of`, `file_of`, `release`) and to `NATIVE_PLATFORMS` in `backend/scripts/native.ts` (`native.test.ts` compares them), embed it (`backend/scripts/build.ts`) or stage it (`scripts/desktop.sh`), and add it to the table above.
