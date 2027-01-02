# Native helpers

The helpers in this tree share wire protocols or ABIs with the hub. Ghostty is built from one verified source revision: `veldr-holder` and `termcore` import Ghostty's pure-Zig `ghostty-vt` module directly, while `vt/` builds the WebAssembly module for the web UI and Mobile PWA. Independently packaged upstream projects (`veldr-encoder`, `veldr-ai-runtime`) are pinned in `backend/scripts/deps.ts`.

| Helper | What it is | Platforms | Where it goes |
| --- | --- | --- | --- |
| `rust/` (`core`) | Rust entry point linking the [hub transports and device registry](../docs/features/46-remote-mode.md), [node services](../docs/features/39-nodes.md) on POSIX and the [verified package](../docs/features/42-typescript-backend.md) | six POSIX targets, windows-amd64, and windows-arm64 | the installed executable |
| `veldr-holder/` | Zig process supervisor for one PTY with Ghostty VT or one agent with separate pipes ([21](../docs/features/21-terminal-core.md), [37](../docs/features/37-agent-chats.md)) | darwin, linux (glibc 2.17 and musl), amd64 and arm64 | a single platform payload for both modes |
| `termcore/` (`termcore`) | Standalone Zig `hc` Gen 1 terminal core daemon with pure-Zig Ghostty VT and vendored SQLite ([21](../docs/features/21-terminal-core.md)) | darwin, linux (glibc 2.17 and musl), amd64 and arm64 | embedded per platform in the hub's executable |
| `vt/` | Ghostty with helpers for isolated scrollback and reflow | WebAssembly | bundled with both clients (web UI and Mobile PWA) |
| `rust/` (`native`) | N-API for Electron, the machine host and plugins. The core links [Hublink](../docs/features/46-remote-mode.md), [machine transports](../docs/features/02-multi-machine-transport.md) and native streams directly | darwin, linux (glibc 2.17 and dynamic musl), windows-amd64, and windows-arm64 | embedded on POSIX, staged beside the desktop core as `<slug>-native.node` |
| `gui-helper/` | Zig window manager, capture, compositor and keeper of program windows ([14](../docs/features/14-gui-windows.md)) | linux amd64 and arm64, static | embedded in Linux executables |
| `gpupick/` | C `LD_PRELOAD` library choosing NVIDIA GPUs ([14](../docs/features/14-gui-windows.md)) | linux amd64 and arm64, glibc 2.17 | embedded in Linux executables |
| `plugins/<id>/native/` | Plugin-owned Rust `napi-rs` addons auto-discovered from `manifest.json` `"native"` (e.g. `plugins/search/native/`) ([27](../docs/features/27-plugins.md)) | 6 POSIX targets (`targets: ["machine"]`) or all 8 (`"hub"`) | packed per platform into `dist/plugins/<id>.zip` (`native/<id>-<platform>.node`, SHA-256 verified) |

## Building

Stage 1 builds the helpers first. [The packer](../backend/scripts/host-package.ts) verifies the compiled multi-role program and platform assets before embedding them in the Rust binary. Use `scripts/build.sh` for the complete executable. `native/build.sh release` alone builds helper inputs. A change to a Rust transport also needs a rebuilt desktop addon because both use the same crates.

```sh
native/build.sh release [helper...]   # every platform into dist/native, with SHA256SUMS (make native)
native/build.sh host <helper> <out>   # one helper for this host (tests)
native/build.sh test                  # formatting, lints and the tests (make native-test)
```

The toolchains are the official Zig and Rust archives pinned with their SHA-256 in `native/scripts/toolchains.env`, which `native/scripts/toolchain.sh` fetches into `.toolchains/` and checks. A Zig or Rust on `PATH` is used only with `NATIVE_TOOLCHAIN_FROM_PATH=1`, because packaged builds of Zig name their linker differently, which changes every executable's bytes.

`native/scripts/vt.sh` pins the Ghostty archive (`--source-only` for Zig `termcore`/`veldr-holder`, `wasm32-freestanding` for `vt`), and `native/scripts/sqlite.sh` pins the official SQLite amalgamation for `termcore`. Zig verifies upstream dependency hashes. After changing the Ghostty pin or the replica code, build `native/build.sh release vt veldr-holder termcore`, verify interoperability and update the WASM digest in `backend/scripts/deps.ts`. A build on a different host must produce the same digest.

- The builds are reproducible: the same sources give the same bytes on Linux and macOS, and CI builds on both and compares `SHA256SUMS`.
- Outputs carry no product name. `backend/scripts/build.ts` and `scripts/desktop.sh` name and place them, and take only files that match `dist/native/SHA256SUMS` (`backend/scripts/native.ts`).

## Licenses

Ghostty and uucode licenses are under `licenses/ghostty/`. Both the standalone and web notices include them.

The Rust crates linked by `native/rust/` and any declared plugin native crate (`plugins/<id>/native/`) are listed with their license files in `licenses/native-rust/`. After changing any `Cargo.lock`, run `native/scripts/rust-notices.sh` (CI runs it with `--check`) and then `scripts/notices.sh`, which copies them into `THIRD_PARTY_NOTICES.md`.

## Adding a helper

- **Core helper**: Add its directory and its build and platforms to `native/build.sh` (`platforms_of`, `file_of`, `release`) and to `NATIVE_PLATFORMS` in `backend/scripts/native.ts` (`native.test.ts` compares them), embed it (`backend/scripts/build.ts`) or stage it (`scripts/desktop.sh`), and add it to the table above.
- **Plugin native Rust addon**: Place a standalone `Cargo.toml` + `Cargo.lock` crate under `plugins/<id>/native/`, declare `"native": { "rust": "native", "targets": ["machine"] }` in `plugins/<id>/manifest.json`, and run `make tokens` (auto-discovered into `spec/generated/registry.json` with zero edits to `native/build.sh` or `backend/scripts/native.ts`).
