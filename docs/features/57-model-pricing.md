# 57 · Model pricing

## Context

API rates, long-prompt tiers, cache rates and context windows change independently of application releases, while Usage, AI Assistant and Chat all depend on consistent pricing behavior. Keeping the table, custom overrides and signed publications split across `deps`, `usage` and shared backend helpers forced unrelated features to coordinate through ad-hoc callbacks. Model pricing belongs in its own switchable plugin (`plugins/pricing/`) with one authoritative implementation of rate lookup, cost calculation, publication verification and health monitoring.

## Decisions

### One pricing plugin, shared through a typed service

`plugins/pricing/` owns the bundled price table (`plugins/pricing/data/pricing.json`), lookup and cost math, custom overrides (`pricing.prices`), signed publication storage and updates, settings UI and maintenance scripts. Usage and AI Assistant consume it through its hub `PricingService` rather than maintaining copies of the table or pricing rules. Chat does not compute prices; it only renders cost and context results.

### Disabling pricing or missing rates keeps tokens and marks cost unknown

Turning off `plugins.pricing.enabled` or encountering an unpriced model must never drop token counts, fail requests or display `$0.00`. Usage scans, session reads and AI Assistant telemetry still record all token counts while leaving cost unpriced (`priced: false` / `costStatus: 'missing_price'`), and Usage, AI Assistant and Chat render unknown cost explicitly through localized UI text.

### Explicit matching, signed publications and rollback protection

A shared prefix alone never establishes an official rate: bundled and signed tables cover exact identifiers, validated dated releases and reviewed aliases, while user overrides in `pricing.prices` deliberately match by longest prefix. A rate alias names one rate only and cannot establish a context window.

Signed publications are verified against pinned release keys in **Settings › Model Pricing**, independent of dependency updates and application releases. Air-gapped operation keeps offline import of a `.json` and `.sig` pair alongside bundled prices, and `pricing.url` / `pricing.autoUpdate` remain disabled by default. The hub stores the highest accepted sequence and envelope digest separately from publication rows so restoring bundled prices or encountering damaged rows never permits a rollback.

### Independent collection health and external heartbeat monitoring

Scheduled price comparison (`.github/workflows/pricecheck.yml`) and collection health (`.github/workflows/price-health.yml`) stay separate from human review decisions so a broken source or empty diff cannot look healthy. Because GitHub Actions can suspend repository schedules silently, `plugins/pricing/scripts/price-health.ts` checks for a completed scheduled comparison on the default branch within 48 hours and supports an independent external dead-man's-switch monitor (`PRICE_HEALTH_HEARTBEAT_URL`, plus optional immediate `PRICE_HEALTH_FAIL_URL`): healthy runs ping the heartbeat URL, while stale or missing scheduled runs exit non-zero, skip the healthy ping and trigger the external alert.

## Invariants

- Every consumer of the bundled price snapshot goes through `plugins/pricing/shared/index.ts`, verified by `scripts/dev-datasets.ts`.
- Changing `plugins.pricing.enabled`, `pricing.prices` or the active signed publication notifies listeners so Usage invalidates cached spend and session estimates immediately, while historical AI Assistant aggregates preserve their recorded `cost_status` and `price_version`.
- Nodes verify signed publications against pinned keys per authenticated hub connection (`PriceCache`) and never share selections across hubs.
- Outbound publication fetches and heartbeat pings require public HTTPS URLs without credentials or redirects (`strictUrlRefusal`) and never log heartbeat URLs or secret tokens.

## Security

Signed price publications and outbound checks follow the [verified downloads guardrail](../../SECURITY.md#machines-files-and-downloads). External heartbeat and failure webhook URLs contain bearer-style ping tokens: supply them only through repository secrets, never commit them and never log them in workflow output.
