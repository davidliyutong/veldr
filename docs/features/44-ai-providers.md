# 44 · AI providers

The registry is one list, which the user edits in Settings › AI Providers, of every way the product reaches a model: API endpoints (OpenAI's Responses API, Anthropic's Messages API, Google Gemini, any endpoint speaking OpenAI's Chat Completions, several of each), the coding agents signed in on the machines, and the hub's local engine. Each feature chooses from it for each of its purposes: chats ([37](37-agent-chats.md)) and the AI assistant's tasks ([43](43-ai-assistant.md)).

## Context

Without a shared list each feature keeps its own idea of a provider: one official endpoint per kind, keys set outside the app, and an agent's models hidden in one place and shown in another. Users of the desktop app cannot set the hub's environment at all.

## Decisions

- **One registry, always on**, not a plugin: every feature that uses models reads it, and a new one declares its purposes (`backend/features/providers/purpose.ts`) instead of keeping a list of its own. Rejected: a provider list per feature (the same agent's models hidden in one place and not another, and a third list with the next feature).
- **One value per purpose**: `purpose.<id>` holds `<provider>/<model>`, split at the first slash since OpenRouter's model ids have slashes of their own; '' is off. Rejected: a provider setting and a model setting, where choosing another provider kept the previous one's model.
- **Which models an entry shows is the entry's**, the same in every picker and purpose, so hiding a model hides it everywhere. Its page lists them as a checklist always in the selection mode ([52](52-ui-components.md#selection)): each check applies at once, and Select All acts on the models the filter shows, so a filter narrows what one press changes. Rejected: Select All, Deselect All, Select Shown and Deselect Shown as four buttons of their own.
- **An entry is added in place** on the page (its kind, then its few fields), the model for the UI's forms in place ([52](52-ui-components.md#lists-dropdowns-and-fields)); it stays a form of its own rather than the kit's three-field `InlineForm`, since a compatible endpoint has four fields, each with its description, and a choice of completion style.
- **Agents and the local engine are served by the features that run them**, which extend the registry with what those entries can do and the models they list (`Registry.extend`): the chats with each agent's chats and the models its chat host reports, the AI assistant with one-shot text from verified agents and the local engine's models. Capabilities are computed, never stored. An agent no gate verifies is offered for chats only.
- **No fallback beyond the user's choice**: a purpose whose entry is off, gone, unusable now or without the model fails with that reason, which the UI says with where it is fixed, unless the feature takes a backup (`PurposeDecl.fallback`) and the user chose one: `purpose.<id>.fallback`, a value of the same kind ('' is none), chosen with the same picker under the purpose's own. A backup is a setting of its own rather than a second model in the purpose's value, which keeps one value per choice. Removing an entry resets the backups that named it as it resets the purposes. Chats take none: a chat stays on the agent it was started with.
- **A failure says what to fix**: which entry and model, the endpoint's HTTP status and code, and its own message, cleaned of anything shaped like a key and bounded (`errors.ts`, `backend/shared/lib/redact.ts`).
- **An agent missing from every connected machine is a neutral status on its row**, not the entry's: it may be installed before the next chat, and a chat's purpose is resolved on the machine it runs on (`web/src/plugins/chat/AgentReach.tsx`).
- **Model lists are cached in the hub's database** (`modelcache.ts`), so pickers work after a restart and without the network.
- Non-goal: usage accounting, which AI usage ([29](29-ai-usage.md)) reads from the accounts on the machines; it shares the providers' list control, not the registry.

### Keys

Keys are entered in the UI and kept in `ai-credentials.json` (0600) beside `settings.json`, apart from the entries in `ai-providers.json`, so the entries can be shared or backed up without them; each key is bound to its entry's normalized endpoint (`files.ts`). Rejected:

- **The hub's environment** (`OPENAI_API_KEY`): one endpoint per kind, set outside the app, and impossible to set for a desktop app.
- **`settings.json`**: it is returned by `GET /api/settings`, broadcast and backed up.
- **The variable vault**: it is locked after every start ([30](30-variable-vault.md)), so every model call would wait for an unlock.

## Invariants

- A key is used only with the endpoint it was set for: an entry pointed at another base URL, by the UI or a hand edit of `ai-providers.json`, fails `auth_required` until an admin sets its key again.
- No route, broadcast, log or audit record carries a key; admins see only its first and last characters.

## Security

Only admins change what reaches outside the hub for every user (entries, endpoints, keys, tests); anyone who may change things switches entries and their shown models. A base URL is https to any host, or plain http only to this host, a private network or a `.local` name (where endpoints such as Ollama listen), without credentials, query or fragment, and redirects are refused: an admin can still point an entry at any https host, which receives what the features send it. The hub's own file routes never serve `ai-credentials.json`. [SECURITY.md](../../SECURITY.md) has the rest ("AI providers").
