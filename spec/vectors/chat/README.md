# Chat protocol recordings

Recordings of coding agents driven headless over their own protocols, for the tests of the chat host's adapters (`backend/features/chat/machine`) and the web UI's. Each file is one scenario, named for what it shows, with one JSON object per line, `{"dir", "t", "msg"}`: `t` is milliseconds since the file's first message, `msg` the message as it went over the wire, and `dir` who wrote it as each recording's driver saw it, which differs by directory: in `claude/`, `out` is what the agent wrote and `in` what the client sent; in `codex/` and `acp/`, `out` is what the client sent and `in` what the agent wrote.

They were recorded on 2026-11-22 against real sign-ins and sanitized: the working directory is `/work`, the home `/home/user`, the account `user@example.com` of `Example Org`; ids are stable fake ids per file; thinking signatures and base64 longer than 200 characters are placeholders; the user's own skills, commands, custom agents and MCP servers are placeholders (`user-skill-N`, `mcp-command-N`, `custom-agent-N`, `mcp__serverN__toolM`, `mcp-server-N`, `mcp-server-N__tool-M`) with their descriptions replaced. The rest is as the agents sent it.

## `claude/`: Claude Code 2.1.330, SDK protocol

The CLI started as the TypeScript Agent SDK 0.3.323 starts it (`--output-format stream-json --verbose --input-format stream-json --include-partial-messages --permission-prompt-tool stdio`), with `--setting-sources=user,project,local` and the model `haiku` (`claude-haiku-5-5`; plan mode ran on `claude-sonnet-5-5`). `claude-transcript-headless.jsonl` holds the lines of a headless session's transcript file that its parser reads.

## `codex/`: Codex 0.171.0, `codex app-server --listen stdio://`

Protocol v2 with `experimentalApi`, the model `gpt-6-luna`, effort `low` unless a file says otherwise. One file per app-server process; a scenario in two processes is `.1` and `.2`. The version must be the one pinned in [spec/codex-app-server](../../codex-app-server/README.md).

## `acp/`: Agent Client Protocol v1 over stdio

The client advertised no file system and no terminal (`clientCapabilities {fs: {readTextFile: false, writeTextFile: false}, terminal: false}`). One directory per agent:

- `agy/`: Antigravity CLI 1.5.18, `agy acp --stdio`, models `gemini-4-neon`, `claude-opus-5-5`, `gpt-oss-120b-medium`, thinking `high`.
- `kimi/`: Kimi Code 2.7.2, `kimi acp`, the model `kimi-code/k3.1-pro`, thinking `max`.
- `grok/`: Grok 1.0.92, `grok agent --no-leader stdio`, the model `grok-4.7`, effort `high`. The user's configuration approves everything, which the `-always-approve` files show; the others started their session with `_meta: {"yoloMode": false}`.
