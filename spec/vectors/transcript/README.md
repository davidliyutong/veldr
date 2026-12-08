# Claude Code transcript vectors

Lines of Claude Code's transcripts (`~/.claude/projects/<dir>/<session>.jsonl`) with the events `backend/shared/agents/transcript/claude.ts` makes of them, run by the hub's tests and the web UI's. Each file's `note` says what it shows and which versions' shapes it follows. The lines are hand-written in the shapes measured on real transcripts: structure only, no real text, ids or paths. `UPDATE_TESTDATA=1 bun test shared/agents/transcript` in `backend/` rewrites `events`, `unknown` and `title` after a deliberate change of the mapping; review the diff.
