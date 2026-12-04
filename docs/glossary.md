# Glossary / 术语表

Shared bilingual glossary of core components, protocols, state machines, and UI mechanisms across the repository. See [architecture.md](architecture.md) for the component map and [features/README.md](features/README.md) for feature design documents.

## Product & Hub

| Term (EN / Code) | 中文简称 | Definition | Code |
| --- | --- | --- | --- |
| **Hub** (`veldr desktop` / `veldr serve`) | 中心服务 | Server holding settings, authorization, and state. Runs embedded inside the Electron desktop app over stdio mux (`desktop`) or headless on `<run>/client.sock` (`serve`). | [compose.ts](../backend/hosts/common/compose.ts), [desktop.ts](../backend/hosts/bun/desktop.ts), [serve.ts](../backend/hosts/bun/serve.ts) |
| **Hub Halves & Ownership Registry** (`owner: 'ui' \| 'backend'`) | 双半边所有权 | Strict partition separating local UI preferences (`ui`, always `scope: 'app'`) from shared server state (`backend`), verified bidirectionally against routes, WebSockets, events, and imports. | [ownership.ts](../backend/kernel/ownership.ts), [ownership.ts (check)](../backend/scripts/ownership.ts) |
| **Namespace Hub Lock (`hublock`) & `hostdirs`** | 命名空间锁与共享家目录隔离 | Single-hub-per-namespace exclusion lock paired with per-host runtime/binary/database directories so NFS-shared homes never collide. | [hublock.ts](../backend/kernel/config/hublock.ts), [hostdirs.ts](../backend/shared/host/hostdirs.ts) |
| **Userfile Signature (`userfile.Sig`)** | 用户文件签名 | Optimistic concurrency and hand-edit detection primitive (`mtime` + `size` + `ino`) for atomic JSON/JSONC saves and `409 *_changed` conflict checks. | [userfile.ts](../backend/shared/host/userfile.ts) |
| **Host Contract (`HOST_ENDPOINTS`) & Domain Ports** | 宿主 IPC 契约与域端口 | Zero-import IPC channel table declaring direction, window/mode/OS allowlists, and runtime decoders; enforced in Electron main and exposed to the UI through typed domain ports. | [contract.ts](../web/src/host/contract.ts), [ipcContract.ts](../desktop/src/ipcContract.ts) |

## Transport & Protocols

| Term (EN / Code) | 中文简称 | Definition | Code |
| --- | --- | --- | --- |
| **Hublink (L0 / L1 / L2)** | 远端客户端协议栈 | Client-to-Hub remote protocol: L0 transport (`client.sock`, SSH, WSS, or Go/Pion WebRTC `veldr-rtc`), L1 multi-lane stream mux (`control`/`events`/`bulk`/`media`), L2 `Noise_IK_25519_ChaChaPoly_BLAKE2s` auth and hello negotiation. | [transport.ts](../backend/shared/proto/hublink/transport.ts), [mux.ts](../backend/shared/proto/hublink/mux.ts), [noise.ts](../backend/shared/proto/hublink/noise.ts) |
| **`DIAL_RELAY_MAGIC`** | 中继魔数 | Wire prefix written by `veldr dial` before piping to `client.sock` so SSH-relayed clients never receive local `socket-owner` privileges. | [server.ts](../backend/kernel/hublink/server.ts) |
| **Yamux Session** | Hub-Node 复用会话 | Stream multiplexer carrying Hub-to-Node `agentproto` streams over a single SSH `node dial` stdio pipe or local `node.sock`. | [yamux.ts](../backend/shared/proto/yamux.ts), [ssh.ts](../backend/kernel/machines/transport/ssh.ts) |
| **`agentproto` & `ChunkWriter` / `ChunkReader`** | 节点业务协议与分块帧 | Line-delimited JSON header/reply protocol on Hub-Node streams; uploads and streamed archives use `[u32 length][data]...[0]` chunk framing. | [proto.ts](../backend/shared/proto/agentproto/proto.ts), [agent.ts](../backend/machine/agent.ts) |
| **Terminal Protocol (`/api/v1/term`)** | 终端客户端协议 | WebSocket protocol between UI clients and the Hub: JSON frames for RPC/events, binary frames `[u32 stream][u8 kind][payload]` for terminal bytes. | [backend.ts](../backend/features/terminals/backend.ts), [client.ts](../backend/features/terminals/client.ts) |

## Machine Node & Terminal Core

| Term (EN / Code) | 中文简称 | Definition | Code |
| --- | --- | --- | --- |
| **Node** (`veldr node`) | 机器节点 | Stateless per-namespace, per-host worker listening on `0600` `<run>/node.sock`, shared across hubs and idle-exiting when unattached. | [node.ts](../backend/machine/node.ts), [agent.ts](../backend/machine/agent.ts) |
| **Node Takeover & Drain (`NodeOp.Takeover` / `Op.NodeDrain`)** | 节点热接管与排空 | Hitless upgrade handshake where a newer node claims `node.lock`, atomically renames `node.sock`, and the older node hands over services and drains hubs. | [node.ts](../backend/machine/node.ts), [sockets.ts](../backend/machine/sockets.ts), [machine.ts](../backend/kernel/machines/machine.ts) |
| **Terminal Core (`herdr-core` / `hc`)** | 终端核心 | Detached per-instance terminal daemon managing PTY holders, server-side VT/scrollback/first-paint, OSC 7501 parsing, event subscriptions, and layout document KV (`doc.*`). | [hc.ts](../backend/machine/hc.ts), [conn.ts](../backend/shared/proto/hc/conn.ts) |
| **Hidden Terminal (`veldr.hidden`)** | 隐藏终端 | Internal helper terminal (`chat-host`) carrying both reserved name and `veldr.hidden` label so it inherits detached lifetime while remaining invisible to clients. | [hidden.ts](../backend/machine/hidden.ts), [hidden.ts (proto)](../backend/shared/proto/agentproto/hidden.ts) |
| **Parked Stream** | 驻留保活流 | Hub attachment kept open with discarded output when the last live viewer detaches so the terminal keeps its active grid size instead of dropping to headless dimensions. | [backend.ts](../backend/features/terminals/backend.ts) |
| **Stream Credit (`Kind.Credit` / `WINDOW`)** | 流控信用 | End-to-end 256 KiB per-channel byte credit flow from renderer `ack` to terminal core `Credit`, applying backpressure on slow viewers. | [wire.ts](../backend/shared/proto/hc/wire.ts) |
| **Sidecar Sockets (`serveSocket`)** | 边车 Socket 自愈监管 | Unix socket supervisor serving `vault.sock`, `open.sock`, `env.sock`, and `bridge.sock` with takeover detection and reclamation. | [sockets.ts](../backend/machine/sockets.ts) |
| **TermEnv Trampoline (`term-env` / `env.sock`)** | 一次性环境跳板 | Ephemeral in-memory vault env handoff fetched once over `<run>/env.sock` before `execve`, keeping secrets out of persisted terminal metadata. | [termenv.ts](../backend/machine/termenv.ts) |
| **Isolated Run (`isolatedRun` / `withPath`)** | 隔离执行包装 | Terminal launch wrapper stripping `HC_SESSION`/`HC_SOCKET` (preventing nested core hijacking) and prepending `<data>/bin` to `PATH` for `veldr open`. | [isolate.ts](../backend/shared/proto/hc/isolate.ts) |

## Agent Chat & Conversations

| Term (EN / Code) | 中文简称 | Definition | Code |
| --- | --- | --- | --- |
| **Chat Host (`veldr chat-host`) & `flow` / `made` / `epoch`** | 对话宿主与顺序日志管道 | Machine-side headless agent host storing events in SQLite; `flow[]` ensures subscribers only observe events in gapless `seq` order after journal commit. | [host.ts](../backend/features/chat/machine/host/host.ts), [chat.ts](../backend/features/chat/machine/host/chat.ts) |
| **Live Overlay (`c.live`) & Copy-on-Write Reducer (`Conversation` / `Work`)** | 实时覆盖层与归约器 | Frontend conversation reducer batching copy-on-write updates via `Work`, tracking uncommitted live increments in `c.live` for clean `reattach` rollback (`withoutLive`) and pagination merge. | [model.ts](../web/src/conversation/model.ts) |
| **Handoff Seed (`HandoffSeed` / `seed:<id>`)** | 跨智能体交接种子 | Token-budgeted structured conversation summary persisted on `Op.Switch` / `Op.Fork` and delivered via `injectHistory` or attributed prompt context. | [handoff.ts](../backend/features/chat/machine/host/handoff.ts) |
| **Virtualized Transcript Window (`browseRange`)** | 虚拟化对话窗口 | Windowed list slice mounted by `Conversation` for long transcripts, paired with session-scoped scroll restoration. | [Conversation.tsx](../web/src/conversation/Conversation.tsx) |
| **`CLAUDE_SDK` / `SdkProvision` / `SdkStore`** | Claude SDK 运行时下发 | Runtime-only provisioning and dual-hash verification (npm tarball SHA-512 SRI + `sdk.mjs` SHA-256) keeping Anthropic's Agent SDK out of compiled executables. | [claudesdk.ts](../backend/features/chat/claudesdk.ts), [sdkprovision.ts](../backend/features/chat/sdkprovision.ts) |

## Plugins, Settings & Runtimes

| Term (EN / Code) | 中文简称 | Definition | Code |
| --- | --- | --- | --- |
| **`FeatureDef` / `FeatureContext`** | Hub 特性契约 | Hub-side feature registration interface supplying gated routes, audit middleware, typed machine RPC, WS broadcast, and background services. | [feature.ts](../backend/kernel/feature.ts) |
| **`MachineSide` / `Served` (`defineMachine`)** | 机器侧特性契约 | Node-side Zod-validated handler bundle invoked via `agentproto` op `plugin`. | [feature.ts (machine)](../backend/machine/feature.ts), [dispatch.ts](../backend/machine/dispatch.ts) |
| **`PluginDef` & `lazyPlugin`** | 前端插件定义与懒加载 | Frontend plugin descriptor contributing panels, sidebar sections, pane views, commands, settings hooks, and status items. | [api.ts](../web/src/plugins/api.ts), [lazy.ts](../web/src/plugins/lazy.ts) |
| **`PluginBoundary`** | 插件错误边界 | React ErrorBoundary + Suspense wrapper isolating plugin render failures with a local retry action. | [PluginBoundary.tsx](../web/src/components/PluginBoundary.tsx) |
| **Registry Generation (`make tokens` → `registry.json`)** | 注册表生成流水线 | Build/check pipeline compiling settings defaults, ownership, commands, default keybindings, agent kinds, and `docs/reference.md` tables from backend sources. | [registry.ts](../backend/kernel/config/registry.ts), [registry.ts (script)](../backend/scripts/registry.ts) |
| **`RuntimeManager` & `AI_RUNTIME` Manifest** | 本地 AI 运行时管理器 | Hub-side downloader/verifier for `veldr-ai-runtime` (`llama.cpp` + `sherpa-onnx`) with streaming SHA-256 verification, traversal hardening, and atomic directory swap. | [manifest.ts](../backend/shared/ai-runtime/manifest.ts), [runtime-manager.ts](../backend/features/ai/native/runtime-manager.ts) |

## Workbench UI, Rendering & Input

| Term (EN / Code) | 中文简称 | Definition | Code |
| --- | --- | --- | --- |
| **`SharedWebGLHost` & `SlotTracker` (`deviceRect`)** | 共享 WebGL 合成画布 | Full-viewport WebGL2 canvas compositing visible terminals via scissored bounding rects tracked by `SlotTracker`. | [sharedCanvas.ts](../web/src/vt/sharedCanvas.ts), [slotTracker.ts](../web/src/vt/slotTracker.ts) |
| **Split Layout Tree & `paneRects`** | 分屏树与矩形布局 | Recursive binary split tree (`row`/`col`, `ratio`) flattened into pane rectangles inside each tab. | [layout.ts](../web/src/term/layout.ts), [Workspace.tsx](../web/src/components/Workspace.tsx) |
| **Native View Bounds (`nativeViews` / `scaleBounds`)** | 原生视图边界同步 | Bridge translating DOM placeholder rectangles into Electron main-process `WebContentsView.setBounds` DIP coordinates. | [nativeViews.ts](../web/src/lib/nativeViews.ts), [viewLifecycle.ts](../desktop/src/viewLifecycle.ts) |
| **Attention List & `<Inbox />` / `seen`** | 左上角待办通知栏 | Sidebar queue aggregating `blocked` and `done` items from live terminals, placed plugin views, and unopened chats, paired with `seen` tracking. | [Sidebar.tsx](../web/src/components/Sidebar.tsx), [seen.ts](../web/src/seen.ts), [status.ts](../web/src/plugins/chat/status.ts) |
| **Terminal Link Detector (`links.ts` / `openLink.ts`)** | 终端链接识别器 | CJK-boundary-aware scanner detecting OSC 8 links, URLs, and file paths with line/column/range suffixes, resolving against `cwd`/`home`. | [links.ts](../web/src/terminal/links.ts), [openLink.ts](../web/src/terminal/openLink.ts) |
| **Selection Scope (`selectScope` / `selectionActions`)** | 选区作用域 | Scopes `Cmd+A` and drag selection to a pane (`data-select-scope`) and attaches selection-based context menu actions. | [selectionScope.ts](../web/src/selectionScope.ts), [transcriptMenu.tsx](../web/src/conversation/transcriptMenu.tsx) |
| **Keymap Dispatch (`OWN_KEYS` / `EDIT_KEYS`)** | 快捷键三层分发 | Shortcut routing across Electron menu accelerators, native browser `before-input-event` forwarding, and renderer `handleKey`. | [keymap.ts](../web/src/keymap.ts), [menu.ts](../desktop/src/menu.ts), [browserHost.ts](../desktop/src/browserHost.ts) |
| **Design Token Pipeline (`tokens.json` → `tokens.css` → `base.css`)** | 设计令牌流水线 | Single-source color, size, and palette tokens generated into `--ds-*` CSS custom properties and aliased in `base.css`. | [tokens.json](../spec/tokens.json), [base.css](../web/src/styles/base.css) |

## Core Feature Internals (Files / Git / Search / Usage / AI)

| Term (EN / Code) | 中文简称 | Definition | Code |
| --- | --- | --- | --- |
| **Pushed vs. Polled File Watch (`followFile` / `isPushed`)** | 文件推送监听与降级轮询 | Machine-side directory `fs.watch` (75 ms coalescing, NFS detection) pushed over `/ws`, with batched stat fallback only when watching is unavailable. | [watch.ts](../backend/features/files/machine/watch.ts), [gone.ts](../web/src/plugins/files/gone.ts) |
| **`isKeepableFileLeaf` (`keptPanes`)** | 保活文件面板判定 | Predicate keeping mounted file panes hidden across tab switches to preserve editor/viewer state. | [keptPanes.ts](../web/src/keptPanes.ts), [PdfView.tsx](../web/src/components/PdfView.tsx) |
| **`gitProtocol` / `Slots` & `DiffPrefs`** | Git 机器并发槽与差异偏好 | Bounded 8-slot machine git runner (`GIT_OPTIONAL_LOCKS=0`, fixed argv) and cross-window Monaco diff view preferences. | [run.ts](../backend/features/git/machine/run.ts), [diffPrefs.ts](../web/src/plugins/git/diffPrefs.ts) |
| **Project Search (`rgArgs` / `walk` / `SKIPPED`)** | 项目搜索执行器 | Machine-side ripgrep runner and JS directory-walker fallback streaming bounded matches to `SearchPanel`. | [rg.ts](../backend/features/search/machine/rg.ts), [walk.ts](../backend/features/search/machine/walk.ts) |
| **`antigravityAuthStamp` & `Memo`** | Antigravity 状态指纹与缓存 | Machine-side fingerprint invalidating memoized Antigravity language-server endpoints and `agy` CLI probe results. | [antigravity.ts](../backend/features/usage/machine/antigravity.ts) |
| **`Registry` & `PurposeDecl`** | AI 服务商注册表与用途路由 | Unified AI provider registry (`ai-providers.json` + `ai-credentials.json`) mapping `purpose.ai.<task>` by computed capability (`text`, `fim`, `speech`, `chat:<kind>`). | [registry.ts](../backend/features/providers/registry.ts), [types.ts](../backend/features/providers/types.ts) |
| **`DEFAULT_SUBSCRIPTION_GATE` & `createBunSubscriptionRunner`** | 订阅门禁与一次性执行器 | Hub-host one-shot coding-agent CLI runner enforcing isolation verification and CLI version checks. | [ai-subscriptions.ts](../backend/hosts/bun/ai-subscriptions.ts) |
| **`ReviewService` & `extractReviewHunks`** | Diff 审查服务与区块指纹 | Hunk-identity (`sha256(path + normalized diff)`) diff review service with epoch-fenced SQLite cache and coalescing. | [review.ts](../backend/features/ai/tasks/review.ts), [hunks.ts](../web/src/plugins/ai/hunks.ts) |
