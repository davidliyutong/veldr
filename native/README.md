# Native helpers

The executables and libraries of our own that the hub, the machines and the desktop app run beside the TypeScript code. They live here because their wire protocols and ABIs change together with the hub's code. Large upstream projects that are only packaged (the terminal emulator `veldr-vt`, the video encoder `veldr-encoder`, the local AI runtime `veldr-ai-runtime`) stay in repositories of their own, pinned in `backend/scripts/deps.ts`.

| Helper | What it is | Platforms | Where it goes |
| --- | --- | --- | --- |
| `pty-holder/` | C11 daemon holding one terminal's PTY, so terminals outlive the node ([21](../docs/features/21-terminal-core.md)) | darwin, linux (glibc 2.17 and musl), amd64 and arm64 | embedded per platform in the hub's executable; the node installs it at `<hostDir>/pty-holder` |
| `quic/` | Go QUIC transport between hub and node ([02](../docs/features/02-multi-machine-transport.md)) | darwin, linux, windows-amd64 | embedded per platform for nodes; beside the hub in the desktop app |
| `rtc/` | Go/Pion WebRTC transport of hublink ([46](../docs/features/46-remote-mode.md)) | darwin, linux, windows-amd64 | beside the hub in the desktop app |
| `gui-helper/` | Zig window manager, capture, compositor and keeper of program windows ([14](../docs/features/14-gui-windows.md)) | linux amd64 and arm64, static | embedded in Linux executables |
| `gpupick/` | C `LD_PRELOAD` library choosing NVIDIA GPUs ([14](../docs/features/14-gui-windows.md)) | linux amd64 and arm64, glibc 2.17 | embedded in Linux executables |

Each helper's wire protocol is in its own README (`pty-holder/`, `quic/`, `rtc/`) or source (`gui-helper/src/proto.zig`, read by `backend/features/gui/machine/helper.ts`).

## Building

```sh
native/build.sh release [helper...]   # every platform into dist/native, with SHA256SUMS
native/build.sh host <helper> <out>   # one helper for this host (tests)
native/build.sh test                  # gofmt, go vet, go test -race, zig fmt, zig build test, -Werror C builds
native/build.sh --print-matrix        # "<helper> <platform> <file>" lines
```

`make native` and `make native-test` run the first and third. `scripts/build.sh`, `scripts/e2e.sh` and the test scripts run `native/build.sh release` themselves (`SKIP_NATIVE=1` takes `dist/native` as it is).

The toolchains are the official zig and Go archives pinned with their SHA-256 in `scripts/toolchains.env`. `scripts/toolchain.sh` downloads them into `.toolchains/` (or `NATIVE_TOOLCHAINS`) and checks them before unpacking; nothing else needs installing, except a C compiler (`cc`) for `host` builds of `pty-holder`. A packaged zig or Go on `PATH` is used only with `NATIVE_TOOLCHAIN_FROM_PATH=1`: packaged builds of zig name their linker differently, which changes every executable's bytes. Go runs with `GOTOOLCHAIN=local`, `-mod=readonly` and `-trimpath`, so a build depends only on the pinned toolchain and `go.sum`.

The builds are reproducible: the same sources give the same bytes on Linux and macOS (CI builds on both and compares `SHA256SUMS`). Outputs carry no product name; `backend/scripts/build.ts` and `scripts/desktop.sh` name and place them, and embed or stage only files that match `dist/native/SHA256SUMS` (`backend/scripts/native.ts`).

## Licenses

The Go modules the QUIC and WebRTC helpers link are listed with their license files in `licenses/native-go/`, written by `native/scripts/go-notices.sh` (`--check` in CI) and copied into `THIRD_PARTY_NOTICES.md` by `scripts/notices.sh`. After changing `go.mod`, run both.

## Adding a helper

Add its directory, its platforms and build to `native/build.sh` (`platforms_of`, `file_of`, `release`) and to `NATIVE_PLATFORMS` in `backend/scripts/native.ts` (`native.test.ts` compares them), then decide where it goes (`backend/scripts/build.ts` to embed it, `scripts/desktop.sh` to stage it) and document it in the table above.
