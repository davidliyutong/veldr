# 12 · Internationalization

## Context

The first users work in Chinese; an open-source audience expects English. The UI and the documentation must serve both without drifting apart.

## Goals / non-goals

Goals: English and Simplified Chinese UI; missing translations caught at build time; no user-facing prose from the server; documentation canonical in English. Non-goals: right-to-left layouts; translating logs, protocol messages or reference documentation.

## Design

- `web/src/i18n/en.ts` defines the keys; other locales are typed against it, so a missing key fails `tsc`. The locale is the hub's `appearance.language`, shared by every client (`auto` follows the browser's languages, in the desktop shell's menus the system's).
- Plugins keep their messages in `web/src/plugins/<id>/i18n/`, under their own namespaces, merged into one table.
- The desktop shell's messages (its failures, menus, system prompts and dialogs, and the titles of the commands its menu lists) are `web/src/i18n/shell.en.ts` and `shell.zh-CN.ts`, which the UI's dictionaries spread; the shell imports `web/src/i18n/shell.ts` (`ShellKey`, `detectLocale`, `translateShell`) and none of the UI's messages, which keeps its main bundle small.
- The hub's settings and commands are labelled by keys built from their names (`settings.<key>`, `command.<id>`), listed in `spec/generated/registry.json`; one name per command everywhere. Words are shared by meaning: an enum of a vocabulary takes its values' words from `vocab.<vocab>.<value>`, and a setting about one member of a family (an agent, a usage provider) the family's label and description with the member's name in it (`settings.chat.permissionMode.$agent`, `settings.usage.providers.$usageProvider`; [13](13-settings-and-appearance.md#registry)).
- The server sends codes the UI translates. A failure is `{error: <code>, message, detail?}` (`backend/shared/lib/fail.ts`), a plain-text one (a file, a download, which a browser tab may show) carries its code in `X-Error-Code`; the message is English for the log. The detail is what a program or service outside the hub said (a provider's or an agent CLI's message, git, ssh, the system, a regular expression engine), verbatim but cleaned of escape sequences, control characters, keys and a URL's credentials and bounded to 500 characters (`backend/shared/lib/redact.ts`); a machine's agent passes it on in its refusal (`detail` of the agent protocol's reply). It is never the hub's own prose.
- `web/src/lib/api.ts` makes an `ApiError` of every failed answer (a feature's class under it; its `detail` is the answer's), and every place shows a failure with `errorText` (or `codeText` where only a code is known): the feature's `<namespace>.<code>` (`makeErrorText`; a namespace is a `MessageNamespace`, so one no message key is under fails the build), then the common `error.<code>` (`web/src/i18n/errors.*.ts`), followed by the detail as it was said (`withDetail`: `failure.withDetail`, `text — detail`, in Chinese `text——detail`). Not every failure can have a translated text (an agent's usage limit is worded as the agent words it, with its reset time), so the detail is what carries it. A code without a text is named in a translated generic text, followed by the detail, else by the hub's message, then the only account of the failure there is. Beside a code that has a text the hub's message is not shown: it is English whatever the language, and may hold the hub's details.
- What a program says about the user's own work is shown verbatim beside the translated text: git's output, a regular expression's error, an AI provider's answer, an agent's error output, ssh's output and a machine's connection error.
- Chinese uses the words of Chinese VS Code and Chrome (工作区, 标签页, 窗格, 智能体); herdr-core is the 终端服务.
- The VS Code extension has `package.nls*.json` and `l10n/`; `README.md` and `README.zh-CN.md` keep the same sections (`scripts/check.sh`).

A new locale goes into `appearance.language` (`backend/kernel/config/ui/ui.ts`, then `make tokens`), `web/src/i18n/index.ts`, the extension and the code-server loading page (`backend/features/vscode/loading.ts`).

## Alternatives considered

| Option | Why not |
| --- | --- |
| i18next / FormatJS | Heavier than needed for two locales without plurals. |
| Server-rendered translated messages | Ties the server to UI languages. |

## Testing

`web/src/__tests__/i18n.test.ts` (detection, placeholders, plugin namespaces), `web/src/__tests__/api.test.ts` (failure texts by code and their details in both languages, an unknown code with the hub's message; every code in `spec/hub-api/snapshot.json`, which `backend/scripts/hub-api.ts` scans from the hub's and the machines' `Fail`s, has an English and a Chinese text), `backend/shared/lib/fail.test.ts` (a failure's detail, cleaned and bounded), `tsc`, `settings.test.ts` (the registry's keys), `desktop/src/menu.test.ts`, `scripts/check.sh`.
