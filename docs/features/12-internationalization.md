# 12 · Internationalization

An English and a Simplified Chinese UI that cannot drift apart, with no user-facing prose from the server.

## Context

The first users work in Chinese; an open-source audience expects English. Right-to-left layouts and translating logs, protocol messages or reference documentation are non-goals; the documentation is canonical in English, with `README.zh-CN.md` as the Chinese summary.

## Decisions

The kit owns the active locale for shared views. The desktop supplies its full dictionary, including plugin-specific error codes. A phone loads the session dictionary when opening a conversation, terminal or preview. It can switch language without resolving desktop plugin catalogs or shell messages. The Portal uses only the kit. This keeps the same translation keys and interpolation rules on every shared surface.

- A language change is published only when the kit and active session views have prepared their messages. A superseded load may warm the cache but cannot change the page or start fallback. This avoids a late error resetting a newer selection.
- **Typed dictionaries.** `renderer/src/i18n/en.ts` defines the keys and other locales are typed against it, so a missing translation fails `tsc`. Each plugin owns its locale pair under `plugins/<id>/ui/i18n/`. The generated desktop catalog merges those namespaces before activation. A plugin dictionary may depend only on its own dictionary files, so switching language cannot load the plugin or register commands. Session labels shared with the phone live in `packages/session-i18n`. The desktop shell (`packages/desktop-contract/src/shell*`) and the shared UI kit (`packages/ui/src/i18n/kit*`) each keep a small dictionary of their own that the UI's spreads, so the shell's main bundle, the Cloud Portal and the Mobile PWA's startup carry none of the desktop UI's full catalog. Rejected: i18next or FormatJS, heavier than needed for two locales without plurals.
- **The language is a setting of the UI half** (`appearance.language`, [13](13-settings-and-appearance.md)), so every window of the desktop app and its shell's menus speak the same language, also while a window shows a remote hub.
- **The server sends codes, not prose.** A failure is `{error: <code>, message, detail?}` (`backend/shared/lib/fail.ts`); the UI shows the translated text of the code, and the message is English for the log. Beside a code that has a text the hub's message is not shown: it is English whatever the language and may hold the hub's details. Rejected: server-rendered translated messages, which tie the server to the UI's languages.
- **Outside words verbatim.** The detail is only what a program or service outside the hub said (git, ssh, an agent CLI, an AI provider, a regular expression engine), cleaned of escape sequences and secrets and bounded (`backend/shared/lib/redact.ts`), and shown after the translated text, never the hub's own prose. Some failures cannot have a translated text (an agent's usage limit, worded by the agent with its reset time), so the detail carries them.
- **Words by meaning.** Settings and commands are labelled by keys built from their ids, with one name per command everywhere; an enum of a shared vocabulary takes its words from that vocabulary, and a setting about one member of a family (an agent, a usage provider) the family's label with the member's name in it ([13](13-settings-and-appearance.md#registry)).
- **Chinese uses the words of Chinese VS Code and Chrome** (工作区, 标签页, 窗格, 智能体); the terminal core is 终端服务.

## Invariants

- Every error code the hub and the machines can send (the core snapshot in `spec/hub-api/snapshot.json` and each plugin’s `hub-api.json`) has an English and a Chinese text (`renderer/src/__tests__/api.test.ts`).
- `README.md` and `README.zh-CN.md` keep the same sections (`scripts/check.sh`).
- A new locale goes into `appearance.language` (then `make tokens`), `renderer/src/i18n/index.ts`, the bridge extension's `package.nls*.json` and `l10n/`, and the code-server loading page (`plugins/vscode/hub/loading.ts`).
