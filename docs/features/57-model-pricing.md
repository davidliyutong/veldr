# 57 · Model pricing

## Context

Session logs can predate the first time a hub reads them. A current API price can estimate the cost of that usage, but cannot reconstruct a historical invoice. The hub uses the [LiteLLM price table](https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json) so rates and context limits can change independently of releases. The root file is covered by [Berri AI’s MIT license](https://github.com/BerriAI/litellm/blob/main/LICENSE).

## Decisions

### A single snapshot for each hub

The pricing plugin downloads public metadata at startup and daily, backing off after failures. A manual refresh shares any in-flight request. A valid replacement takes effect immediately. The hub keeps one normalized snapshot across restarts. Download, validation or persistence failure leaves the last usable snapshot active. Background checks raise no notification, but **Settings › Model Pricing** shows when the table in force was fetched, how many models it prices, when the next check runs and why the last check failed: without them a stale table cannot be told from a current one, and a model missing from an old table looks like one LiteLLM never priced.

Without a successful download or in offline mode, all cost views show unknown, including saved charges, custom prices and agent-reported amounts. Disabling pricing on an online hub preserves charges but prevents new estimates. Neither state supplies context capacity from the price table. The CLI’s own reported context remains valid.

Bind estimates in progress to the current pricing service as well as the price revision. Restarting the plugin can publish identical rates while an earlier estimate is still in flight. Discard that result and refresh the machine’s offer even on an existing machine connection. Keep charges already recorded.

### Translating the upstream file

Only standard chat and responses token rates for the supported families enter the table. The provider comes from LiteLLM’s provider field and the model from the final path component.

| LiteLLM | Price table | Family |
| --- | --- | --- |
| xai | grok | Grok |
| anthropic | claude | Claude |
| openai | codex | GPT and o series |
| gemini | antigravity | Gemini |
| moonshot | kimi | Kimi |

Input, output, cache read, cache creation and one-hour cache creation rates are converted from dollars per token to dollars per million. Missing cache read and standard write rates use the input rate. A missing one-hour write rate uses twice input. A threshold of N thousand tokens applies strictly above N × 1000, inheriting unchanged rates. Other service classes, media prices and batch discounts do not describe the requests recorded in CLI logs. Context uses the maximum input count alone because input and output limits need not be additive.

Equivalent duplicate entries collapse. Conflicting rates or limits, invalid charges and missing families invalidate the replacement. Exact upstream names take precedence over explicit rate aliases. Aliases convey no context limit. Only valid date suffixes may inherit a family rate, except where dated releases have incompatible prices. A shared prefix alone is insufficient. Users can supply a model ID and rates in **Settings › Model Pricing**. The longest applicable name wins, with the user's price winning ties.

The cutover comparison against LiteLLM snapshot `bdb38e65125c` found 11 of 109 former primary IDs without a matching rate. They were grok-4.7-fast, claude-opus-4, claude-sonnet-4, gpt-3.5-turbo-0613, gemini-3-flash, gemini-3-pro, gemini-3.1-pro, gemini-3.8-flash-cyber, kimi-for-coding, kimi-for-coding-highspeed and kimi-k2.7-code-highspeed. The aliases grok-4.7-build-fast and claude-opus-4-1 also lost their targets. Missing rates remain unknown until upstream or a custom price covers them.

### Preserve the first successful estimate

Usage and the chat status bar share per-record charges in the machine database, partitioned by a persistent hub identifier. This keeps different hubs’ custom rates independent. A stable request identity and usage fingerprint distinguish corrections from unchanged records. Charges survive log cache eviction. The first successful write wins even across simultaneous scans. A zero charge is known. Missing prices are retried on subsequent reads.

The 90-day retention period starts at first pricing. Reading a charge never extends it. After expiry the next eligible read may estimate it again. Existing log visibility limits remain independent. A rate change affects only usage first priced after the hub accepts it, including older logs being scanned for the first time.

AI Assistant keeps individual unpriced requests with complete token counts for up to 90 days in the hub database. When a price arrives, moving each request between daily subtotals and removing its pending record is atomic. The original request sizes determine prompt tiers. Earlier aggregates alone cannot supply them.

## Invariants

- The snapshot version replaces the former build-time PRICE_VERSION. It hashes normalized contents, provider mappings and pricing rules. The effective revision includes custom prices. Historical charges retain their own evidence. A report’s current version describes the scan, not every charge it contains.
- Each authenticated node connection selects its own schema-validated snapshot. Machines never fetch upstream prices. A price update invalidates views so missing charges can be filled without changing recorded amounts.

## Security

The [public metadata boundary](../../SECURITY.md#model-pricing) limits an upstream change to estimates and context metadata. Prices cannot configure an endpoint, install software or change provider routing.
