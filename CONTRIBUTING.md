# Contributing

Thanks for helping! Issues and pull requests are welcome in English or Chinese (中文也可以). Participation is governed by the [Code of Conduct](CODE_OF_CONDUCT.md).

[AGENTS.md](AGENTS.md) is the guide for humans and coding agents alike: the commands, the test groups and the repository's rules. [docs/architecture.md](docs/architecture.md) maps the components.

## Setup

Requirements: Bun 1.4.5, Node.js 22.12+ and pnpm; a C compiler (`cc`) for the tests that build `pty-holder`; on Windows, Git for Windows for its bash. `native/build.sh` fetches and checks the pinned zig and Go itself ([native/README.md](native/README.md)).

```bash
make deps          # the packages of every part, and the pinned native parts
make dev-desktop   # the desktop app on instance dev: the hub from its sources, the UI from Vite
```

Development never touches the state or the terminals of your daily veldr (AGENTS.md rule 1). Local test hosts and paths (`LINUX_TEST_HOST`, `WIN_TEST_HOST`, `WINVM_BASE`, `E2E_CODE_SERVER_SEED`) go into a gitignored `.env` ([`.env.example`](.env.example)); never commit it or keep keys or passwords in it.

The desktop app builds on the system it is for; on Windows, run `scripts/desktop.sh` in Git Bash (the make targets call it). Branch workspaces can live in the ignored `.worktrees/` directory.

## End-to-end tests

Build a test from the fixtures of `e2e/harness/fixtures.ts`, find elements by role and accessible name, and wait on conditions (`expect`, `waitFor`), never on time. Read what a terminal shows with the terminal protocol client (`e2e/harness/term.ts`): the page draws it on a canvas. A failure leaves a trace in `dist/e2e/results/` (`pnpm -C e2e exec playwright show-trace <trace.zip>`).

## Pull requests

- Keep each PR focused; describe the user-visible change and how you tested it (the template asks for this).
- `make check test` must pass; CI (`.github/workflows/ci.yml`) runs them with the extended tests, `make it`, the end-to-end tests, the cross-compiled builds and the desktop app on Linux, macOS and Windows.
- New npm packages of the hub: run `scripts/notices.sh` and commit `THIRD_PARTY_NOTICES.md` (checked by CI); the license must be compatible with MIT.
- Add or update tests with behavior changes, in their group ([AGENTS.md](AGENTS.md#tests-standard-and-extended-by-group)).
- Update the docs in the same PR (AGENTS.md rule 4). Leave [CHANGELOG.md](CHANGELOG.md) alone: it is written when a release is cut ([RELEASING.md](RELEASING.md)), from the pull requests' titles and descriptions, so describe user-visible changes there.
- Read [SECURITY.md](SECURITY.md) before touching the hub's guards, file or socket handling, or anything that downloads or executes.
- Commit messages: `type(scope): subject` in the imperative, the scope the area (`fix(web): …`, `feat(chat): …`, `docs: …`).
