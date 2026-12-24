# Native helpers

The helpers in this tree share wire protocols or ABIs with the hub. Ghostty is built from one verified source revision: `pty-holder` and `termcore` import Ghostty's pure-Zig `ghostty-vt` module directly, while `vt/` builds the WebAssembly module for the web UI and Mobile PWA. Independently packaged upstream projects (`veldr-encoder`, `veldr-ai-runtime`) are pinned in `backend/scripts/deps.ts`.

| Helper | What it is | Platforms | Where it goes |
| --- | --- | --- | --- |
| `termcore/` (`pty-holder`) | Zig PTY owner with pure-Zig Ghostty VT ([21](../docs/features/21-terminal-core.md)) | darwin, linux (glibc 2.17 and musl), amd64 and arm64 | embedded per platform in the hub's executable |
| `termcore/` (`termcore`) | Standalone Zig `hc` Gen 1 terminal core daemon with pure-Zig Ghostty VT and vendored SQLite ([21](../docs/features/21-terminal-core.md)) | darwin, linux (glibc 2.17 and musl), amd64 and arm64 | embedded per platform in the hub's executable |
| `vt/` | Ghostty with helpers for isolated scrollback and reflow | WebAssembly | bundled with both clients (web UI and Mobile PWA) |
| `quic/` | Go QUIC transport between hub and node ([02](../docs/features/02-multi-machine-transport.md)) | darwin, linux, windows-amd64 | embedded per platform for nodes; beside the hub in the desktop app |
| `rtc/` | Go/Pion WebRTC transport of hublink ([46](../docs/features/46-remote-mode.md)) | darwin, linux, windows-amd64 | embedded per platform for headless hubs (the glibc build in the musl ones); beside the hub in the desktop app |
| `gui-helper/` | Zig window manager, capture, compositor and keeper of program windows ([14](../docs/features/14-gui-windows.md)) | linux amd64 and arm64, static | embedded in Linux executables |
| `gpupick/` | C `LD_PRELOAD` library choosing NVIDIA GPUs ([14](../docs/features/14-gui-windows.md)) | linux amd64 and arm64, glibc 2.17 | embedded in Linux executables |
| `rust/` (`native`) | Rust `napi-rs` in-process native addon linked with Zig | darwin, linux (glibc 2.17 and dynamic musl), windows-amd64 | loaded in-process by the hub, node and desktop shell (`backend/shared/native/`) |

## Building

```sh
native/build.sh release [helper...]   # every platform into dist/native, with SHA256SUMS (make native)
native/build.sh host <helper> <out>   # one helper for this host (tests)
native/build.sh test                  # formatting, vet and the tests (make native-test)
```

The toolchains are the official zig, Go and Rust archives pinned with their SHA-256 in `native/scripts/toolchains.env`, which `native/scripts/toolchain.sh` fetches into `.toolchains/` and checks. A zig, Go or Rust on `PATH` is used only with `NATIVE_TOOLCHAIN_FROM_PATH=1`, because packaged builds of zig name their linker differently, which changes every executable's bytes.

`native/scripts/vt.sh` pins the Ghostty archive (`--source-only` for Zig `termcore`/`pty-holder`, `wasm32-freestanding` for `vt`), and `native/scripts/sqlite.sh` pins the official SQLite amalgamation for `termcore`. Zig verifies upstream dependency hashes. After changing the Ghostty pin or the replica code, build `native/build.sh release vt pty-holder termcore`, verify interoperability and update the WASM digest in `backend/scripts/deps.ts`. A build on a different host must produce the same digest.

- The builds are reproducible: the same sources give the same bytes on Linux and macOS, and CI builds on both and compares `SHA256SUMS`.
- Outputs carry no product name. `backend/scripts/build.ts` and `scripts/desktop.sh` name and place them, and take only files that match `dist/native/SHA256SUMS` (`backend/scripts/native.ts`).

## Licenses

Ghostty and uucode licenses are under `licenses/ghostty/`. Both the standalone and web notices include them.

The Go modules the QUIC and WebRTC helpers link are listed with their license files in `licenses/native-go/`. After changing `go.mod`, run `native/scripts/go-notices.sh` (CI runs it with `--check`) and then `scripts/notices.sh`, which copies them into `THIRD_PARTY_NOTICES.md`.

The Rust crates the native addon links are listed with their license files in `licenses/native-rust/`. After changing `native/rust/Cargo.lock`, run `native/scripts/rust-notices.sh` (CI runs it with `--check`) and then `scripts/notices.sh`.

## Adding a helper

Add its directory and its build and platforms to `native/build.sh` (`platforms_of`, `file_of`, `release`) and to `NATIVE_PLATFORMS` in `backend/scripts/native.ts` (`native.test.ts` compares them), embed it (`backend/scripts/build.ts`) or stage it (`scripts/desktop.sh`), and add it to the table above.
