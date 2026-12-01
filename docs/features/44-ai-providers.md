# 44 · AI providers

## Context

Several features use models: chats run coding agents ([37](37-agent-chats.md)), the AI assistant writes commit messages, reviews diffs, explains, translates, completes code and transcribes speech ([43](43-ai-assistant.md)), and a built-in agent driven by APIs will follow. Each kept its own idea of a provider: chats had an on/off switch and a model allowlist per agent, the assistant a fixed list of kinds with one official endpoint each and keys read from the hub's environment, so a second OpenAI-compatible endpoint was impossible, a key had to be set outside the app, and the same agent's models were hidden in one place and not the other. The registry gathers every way the product reaches a model in one list the user edits, and lets each feature choose from it for each of its purposes.

## Goals / non-goals

- **Goals**:
  - One list of providers, always on (no plugin switch): API endpoints (OpenAI's Responses API, Anthropic's Messages API, Google Gemini's `generateContent` API, any endpoint speaking OpenAI's Chat Completions, several of each), the coding agents signed in on the machines, and the hub's local engine. Admins add, edit and remove them; anyone who may change things turns one on or off and chooses which of its models are shown.
  - One choice per purpose: what a feature uses a model for (`purpose.<id>`, e.g. `purpose.ai.commit`, `purpose.chat.claude`) names the provider and its model in one value, so choosing another provider can never leave the previous one's model behind.
  - Shared model visibility: the models an entry shows are the same wherever a model is chosen (a chat's picker, every purpose).
  - Keys entered in the UI, kept on the hub host apart from settings, never sent back.
  - A failure that says what to fix: which provider and model, and what the provider answered.
- **Non-goals**:
  - Falling back from the chosen provider to another one.
  - Usage accounting: AI usage ([29](29-ai-usage.md)) reads the accounts signed in on machines; it shares the providers' list control, not the registry.

## Design

### Entries and files (`backend/features/providers/`)

`ai-providers.json` beside `settings.json` holds the entries (`files.ts`, written atomically with mode 0600, read again when edited by hand): `{id, type, name, enabled, visibleModels, manualModels}`, plus `baseUrl` and an optional code completion style (`fim`: legacy `/completions` with `suffix`, as Ollama, llama.cpp's server, vLLM and DeepSeek serve it, or Mistral's `/fim/completions`) for API types, and `kind` for agents (an agent's id is its kind). Without the file the registry holds one entry per coding agent and the local engine, and writes nothing until the first change. `ai-credentials.json` (0600) holds the API entries' keys by id together with their bound normalized endpoint (`{apiKey, baseUrl, setAt}`), so the first file can be shared or backed up without them and editing `ai-providers.json` to another endpoint fails closed (`auth_required`) until an admin updates the key. The models an API entry listed (`GET /models`), and an agent's read on the hub's host while chats are off, are derived state in the hub's database (`ai_provider_models`, feature `providers`), so the pickers work after a restart and without the network.

### What entries can do (`registry.ts`)

Capabilities are computed, never stored: `text` for API entries, `fim` for an OpenAI-compatible entry with a completion style. Agents and the local engine are served by the features that run them, which extend the registry (`Registry.extend`): chats add `chat:<kind>` and list an agent's models from a machine's chat host (the hub's own unless another is chosen); the AI assistant adds `text` for agents whose one-shot isolation is verified (Claude Code, Codex), lists those agents' models when chats are off (its subscription runner asks the CLI on the hub's host with the one-shot's isolation, without sending a prompt, when the list is refreshed; the list is kept in the registry's cache, `EntryModels`), and lists the local engine's models, each with its one capability. An extension also says why a capability is missing (an unverified agent: `isolation_unverified`), so the ACP agents' one-shot runner stays in place behind its gate and they are offered for chats only.

An entry's models are those it lists, those added by hand and those shown; `visibleModels` empty shows every one.

### Purposes (`purpose.ts`)

A feature declares its purposes (`PurposeDecl`: id, plugin, the capability needed, whether an agent's own default model (`<kind>/`) and the model chosen last (`@last`, chats) are choices) and their settings (`purposeSettings`, in the `aiproviders` section); `hosts/common/compose.ts` builds the registry first with every feature's purposes and hands it to the features that extend it. A value is `''` (off) or `<provider>/<model>`, split at the first slash (OpenRouter's model ids have their own). `registry.resolve(purpose)` checks the entry exists, is on and usable (an API entry that needs a key has one), the model is shown and can do what the purpose needs; removing an entry resets the purposes that named it. A future feature (the built-in agent) adds one declaration.

### API clients (`clients.ts`, `errors.ts`, `url.ts`)

One request each to `<baseUrl>/responses` (`store: false`, retrying without `json_schema` on `400`/`422`), `/messages`, `/models/<id>:generateContent` (Google Gemini via `x-goog-api-key`, filtering thought parts, retrying without `responseJsonSchema` on `400`/`422`), `/chat/completions` (structured output asked, and asked again without it when the endpoint refuses with `400`/`422`/`501`, extracting both string and content-part-array responses), `/completions` or `/fim/completions`, and `/models`; redirects refused, responses streamed incrementally with a UTF-8 byte cap (`readBoundedText`: `MAX_ANSWER = 4 MiB`, `MAX_MODELS_ANSWER = 1 MiB`, cancelling the stream immediately on overflow without buffering), keys in headers only. A failed answer becomes a code (`auth_failed`, `quota_exceeded`, `rate_limited`, `upstream_rejected`, `upstream_error`, `upstream_unreachable`, `invalid_response`) with `provider` (`ProviderInfo`: the entry's id, the model, the HTTP status and the provider's own error code) and the provider's own message as the failure's `detail` ([12](12-internationalization.md): at most 500 characters, escape sequences and control characters removed, anything shaped like a key — including `AIza…` and `x-goog-api-key` — and a URL's credentials replaced, `backend/shared/lib/redact.ts`), which the UI shows as it is after the code's text, the entry and the model. Base URLs are https to any host, or http to this host, a private network or a `.local` name, without credentials, query or fragment.

### Routes (`routes.ts`) and the UI (`web/src/ai/`)

`/api/p/providers` lists the entries (keys only as set, and to admins their first three and last four characters), the purposes and what can be added; admins create, edit endpoints, set keys, remove and test; anyone who may change things switches entries and their shown models and refreshes model lists ([reference](../reference.md)). Changes are broadcast as `{t: "changed", rev}` and pages read the list again.

Settings › AI (a core page, `components/settings/pages.ts`) has two tabs. **Providers** is the list (mark, name, kind and what it can do, a switch, its own page): an API entry's page edits its name, base URL, completion style and key (write-only: replace or remove), tests the connection, and lists its models with boxes for those shown, Refresh and models added by hand; an agent's lists the models its chat host reports on a chosen machine; the local engine's downloads and removes its models (a panel the AI assistant adds, `panels.ts`). **Purposes** lists, per plugin that is on, each purpose with one picker (`ModelPicker.tsx`): Off, an agent's default and last used where they apply, then every shown model of the entries that can serve it, grouped by entry; a value no longer offered stays listed and marked; a typed model is used with the entry chosen and added to its models. The same picker is on the AI assistant's page, and the AI usage plugin's providers use the same list control (`ProviderRows.tsx`).

## Alternatives considered

| Alternative | Why not |
| --- | --- |
| Keys in the hub's environment (`OPENAI_API_KEY`) | One endpoint per kind, set outside the app; users of a desktop app cannot set it at all. |
| Keys in `settings.json` | It is returned by `GET /api/settings`, broadcast and backed up; a separate private file that no route returns keeps them out of client state. |
| Keys in the variable vault | The vault is locked after every start ([30](30-variable-vault.md)): every model call would wait for an unlock. |
| A provider list per feature | The same agent's models would be hidden in one place and not another, and a new feature would add a third list. |
| Purposes as two settings (provider, model) | Choosing another provider kept the previous one's model. |

## Failure modes

| Status & code | When |
| --- | --- |
| `400 bad_request` | A base URL that is not https (or http to a private host), a duplicate agent or local entry, an invalid model id or key. |
| `403 forbidden` | Below admin: creating, removing, keys, testing, a name or endpoint change; below operate: any change. |
| `404 not_found` | An unknown entry. |
| `409 exists` | The agent or the local engine is in the list already. |
| A file that does not parse | The entries read last stay; admins see the problems on the Providers tab. |
| An entry that is not valid | It is left out, named among the problems. |

## Security

- Only admins change what reaches outside the hub for every user: entries, endpoints and keys (`FeatureContext.admin`, [08](08-web-access-and-security.md#users-and-authorization)). The desktop app's windows are admin.
- Keys live in `ai-credentials.json` (0600, atomic writes) bound to each entry's normalized endpoint (`{apiKey, baseUrl, setAt}`), are never returned by the registry's routes (a hint to admins), broadcast, logged or audited; audit records name the entry, its type and its base URL's host. On every call (`generate`, `fim`, `test`, `models` refresh, `resolve`, `status`, `view`), the registry verifies that the provider's current normalized `baseUrl` matches the credential's bound `baseUrl` and fails closed (`auth_required`) if `ai-providers.json` was pointed at a different endpoint until an admin sets a key for the new endpoint (legacy unbound records are accepted only for official `openai`/`anthropic`/`gemini` entries still targeting their unmodified default URLs). On the hub's local machine, `backend/features/files/guard.ts` blocks `ai-credentials.json` from generic file reads, downloads and writes at all authorization levels (`403 forbidden`, audited as `denied.hub_file`), blocks non-admin (`view`/`operate`) file API access to the entire hub state directory (`ai-credentials.json`, `ai-providers.json`, `vault.json`, `hub-*.db*`, etc.) and ancestor archive downloads (resolving symlinks, dangling links, hard links by `dev:ino`, and case variants), and blocks generic `POST /api/m/local/upload` into the hub state directory.
- Base URLs: https to any host; http only to this host, private networks and `.local` names; redirects refused. An admin can point an entry at any https host, which receives what the features send it.
- Providers' error messages are cleaned of keys and control characters and bounded before they reach a client; HTTP response bodies are read incrementally with a streaming UTF-8 byte cap (`readBoundedText`: `4 MiB` for answers, `1 MiB` for `/models`) that cancels oversized streams immediately without buffering.

## Testing

- `backend/features/providers/providers.test.ts`: base URL rules, error mapping and cleaning, purpose values, the files (0600, keys apart, endpoint-bound credentials failing closed on endpoint change), streaming `readBoundedText` UTF-8 byte cap with early cancellation, bounded `waitPollTick` abort-listener cleanup, the routes (defaults, keys never answered, audited or broadcast, operator and viewer limits, removal resets purposes, redirects refused and keys in headers, resolve's checks, hand edits read again).
- `backend/features/files/guard.test.ts`: local hub-state file boundary blocking `ai-credentials.json` at all levels (`denied.hub_file`) and blocking non-admin access to hub state files and ancestor archives across symlinks, dangling links, hard links and case variants.
- `backend/features/ai/routes.test.ts`: tasks resolved through the registry (API, agents, local models); an agent's models read on the hub's host while chats are off, and kept.
- `backend/features/chat/machine/oneshot.test.ts`: Claude Code's and Codex's models read with the one-shot's isolation, no prompt or thread.
- `web/src/__tests__/aiProviders.test.tsx`: the model boxes, the picker (one value, an agent's default only for agents, values no longer offered), the Providers tab (switches, adding an endpoint, no key shown, a model list kept through the changes its boxes make), opening at a purpose or a provider, reading the list again; `chatSettings.test.tsx`: chats read the registry.
