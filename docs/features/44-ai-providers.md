# 44 · AI providers

The registry is one list, which the user edits in Settings › AI Providers, of every way the product reaches a model: API endpoints (OpenAI's Responses API, Anthropic's Messages API, Google Gemini, any endpoint speaking OpenAI's Chat Completions, several of each), the coding agents signed in on the machines, and the hub's local engine. Each feature chooses from it for each of its purposes: chats ([37](37-agent-chats.md)) and the AI assistant's tasks ([43](43-ai-assistant.md)).

## Context

Without a shared list each feature keeps its own idea of a provider: one official endpoint per kind, keys set outside the app, and an agent's models hidden in one place and shown in another. Users of the desktop app cannot set the hub's environment at all.

## Decisions

The [LiteLLM price table](57-model-pricing.md) provides estimates for known models. It cannot register providers or change how a request reaches them.

The HTTP receiver releases responses that arrive after cancellation. The provider controls authorization and refuses redirects before any model output can be consumed. Sharing the receiver with downloaders never forwards model credentials to an artifact host.

Connection failures can echo authorization headers. The provider cleans diagnostic details with the entry’s key before clipping the displayed text. An interrupted response never supplies diagnostic text from the stream error.

Public status feeds use their own destinations and headers. A configured model endpoint may be on a private network. Its credentials must never reach the public status feed.

The picker and the purpose status use the same machine when reading an agent's cached models. A list fetched while inspecting a remote machine cannot determine the status of the hub's own choice. The plugin's shared contract supplies the public view, purpose syntax and model ID validation to both clients and the hub. Only the hub resolves agent isolation and credentials.

Bind an edit to the provider entry and its credential generation. Two keys can have the same visible hint. Changing a manual model can leave discovery valid. An external edit or a restart may invalidate a pending change. On conflict, refresh without replaying it. Undo requires the resulting revision even when another edit restores identical values.

Keep endpoint configuration and credentials in separate files. A partial read may still supply usable entries but cannot authorize rewriting the file. Check each source before publication. Each replacement is atomic on its own. A failure between the two can leave a provider without its new key.

The picker shows discovered models and their capabilities first, then missing configured IDs. The hub and UI share that rule so a manual edit needs no new discovery.

Chat, dependencies and AI read a projection of the registry. The providers package alone uses the management entry, with the request, access check and publication of its reply kept together so an individual form cannot skip a step.

The providers plugin owns the catalog for the window. Chat and settings share discovery. Reconnecting or replacing the session invalidates pending reads and confirmations. Undoing a manual model removal requires the resulting model lists to be unchanged so it cannot replace later edits.

Provider panels declare their order next to the feature that supplies them. The provider catalog remains available when a contributing panel is disabled. Loading a settings contribution does not require mounting the feature's workbench. Each panel and row status has its own loading and error boundary. Replacing a panel preserves its position and invalidates its previous disposer. Removing its owner restores the catalog's model list.

- **One registry, always on**. The settings page belongs to the providers package and loads independently of the optional AI assistant. As a result, every feature that uses models reads it, and a new one declares its purposes (`plugins/providers/shared/purpose.ts`) instead of keeping a list of its own. Rejected: a provider list per feature (the same agent's models hidden in one place and not another, and a third list with the next feature).
- **One value per purpose**: `purpose.<id>` holds `<provider>/<model>`, split at the first slash since OpenRouter's model ids have slashes of their own; '' is off. Rejected: a provider setting and a model setting, where choosing another provider kept the previous one's model.
- **Which models an entry shows is the entry's**, the same in every picker and purpose, so hiding a model hides it everywhere. Its page lists them as a checklist always in the selection mode ([52](52-ui-components.md#selection)): each check applies at once, and Select All acts on the models the filter shows, so a filter narrows what one press changes. Rejected: Select All, Deselect All, Select Shown and Deselect Shown as four buttons of their own.
- **An entry is added in place** on the page (its kind, then its few fields), the model for the UI's forms in place ([52](52-ui-components.md#lists-dropdowns-and-fields)); it stays a form of its own rather than the kit's three-field `InlineForm`, since a compatible endpoint has four fields, each with its description, and a choice of completion style.
- **Agents and the local engine are served by the features that run them**, which extend the registry with what those entries can do and the models they list (`Registry.extend`): the chats with each agent's chats and the models its chat host reports, the AI assistant with one-shot text from verified agents and the local engine's models. Capabilities are computed, never stored. An agent no gate verifies is offered for chats only.
- **No fallback beyond the user's choice**: a purpose whose entry is off, gone, unusable now or without the model fails with that reason, which the UI says with where it is fixed, unless the feature takes a backup (`PurposeDecl.fallback`) and the user chose one: `purpose.<id>.fallback`, a value of the same kind ('' is none), chosen with the same picker under the purpose's own. A backup is a setting of its own rather than a second model in the purpose's value, which keeps one value per choice. Removing an entry resets the backups that named it as it resets the purposes. Chats take none: a chat stays on the agent it was started with.
- **A failure says what to fix**: which entry and model, the endpoint's HTTP status and code, and its own message, cleaned of anything shaped like a key and bounded (`errors.ts`, `backend/shared/lib/redact.ts`).
- **An agent missing from every connected machine is a neutral status on its row**, not the entry's: it may be installed before the next chat, and a chat's purpose is resolved on the machine it runs on (`plugins/chat/ui/AgentReach.tsx`).
- An API connection test and a refresh share one publication order. A CLI that stores models in the registry claims its refresh before discovery starts. A new writer aborts older readers and writers for its cache row. Changing the endpoint, replacing a credential or closing the registry also cancels pending discovery. The registry stops waiting even when a transport ignores cancellation. It checks the source again before submitting a cache write because cancellation cannot recall a database operation already submitted. Chat hosts keep independent lists on their own machines, so a refresh there cannot retire a hub CLI request.
- **Model lists are cached in the hub's database** (`modelcache.ts`), so pickers work after a restart and without the network. API results are bound to the normalized endpoint, provider kind, completion style and a private credential generation. Display hints can collide. The hub returns an opaque per-process revision for equality tests. The connection test and explicit refresh compete for the same row, so only the latest request in that registry can commit a response from the current source. Manually entered models and explicit visibility selections remain user preferences.
- Non-goal: usage accounting, which AI usage ([29](29-ai-usage.md)) reads from the accounts on the machines; it shares the providers' list control, not the registry.

### Keys

Keys are entered in the UI and kept in `ai-credentials.json` (0600) beside `settings.json`, apart from the entries in `ai-providers.json`, so the entries can be shared or backed up without them; each key is bound to its entry's normalized endpoint (`files.ts`). Rejected:

- **The hub's environment** (`OPENAI_API_KEY`): one endpoint per kind, set outside the app, and impossible to set for a desktop app.
- **`settings.json`**: it is returned by the settings endpoints, broadcast and backed up.
- **The variable vault**: it is locked after every start ([30](30-variable-vault.md)), so every model call would wait for an unlock.

## Invariants

- A key is used only with the endpoint it was set for: an entry pointed at another base URL, by the UI or a hand edit of `ai-providers.json`, fails `auth_required` until the key is set again.
- Keep raw keys out of replies, broadcasts, logs and audit records. Display hints reveal only part of a key.

## Security

Every [paired device](08-web-access-and-security.md) can change the endpoint for the whole hub. Check its destination before sending data. HTTPS endpoints can be external. Plain HTTP is limited to local or private endpoints. Reject embedded credentials, query strings, fragments and redirects. File routes must never serve `ai-credentials.json`. Outbound API calls use the shared proxy policy so loopback endpoints (`localhost`, `127.0.0.0/8`, `::1`) and `NO_PROXY` matches (including private CIDRs) bypass corporate proxies even when `HTTP_PROXY` or `ALL_PROXY` is set without `NO_PROXY`.

### Historical API estimates

An OpenAI-compatible proxy can charge different rates for the same model. Only a recognized provider hostname selects a price table for a compatible entry. The display name is editable and carries no pricing authority.

The AI assistant records the price version and coverage with daily usage. Two snapshots on the same day retain separate subtotals. A missing price or token count leaves the request in activity totals with an unknown cost. Calls served locally and cache hits without a provider call have no API estimate. Earlier aggregates keep their stored amounts and are marked as legacy because the original prompt sizes and price basis cannot be recovered.
