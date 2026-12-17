// The pricing plugin's English messages: the source of its message keys.
// Placeholders: {name}.

export const en = {
  'settings.plugins.pricing.enabled': 'Model pricing',
  'settings.plugins.pricing.enabled.desc':
    'Estimate API costs for AI Assistant requests and AI Usage logs using bundled, signed, or custom model price tables.',
  'pricing.title': 'Model Pricing',
  'pricing.description': 'Bundled, signed, and custom model price tables used to estimate API costs for AI Assistant and AI Usage.',

  // Settings section, groups, and settings (plugins/pricing/hub/settings.ts).
  'settings.section.pricing': 'Model Pricing',
  'settings.group.pricingCustom': 'Custom Prices',
  'settings.group.pricingUpdates': 'Signed Price Updates',
  'settings.pricing.prices': 'Your prices',
  'settings.pricing.prices.desc':
    'API prices for models the built-in price table does not know yet, or to correct it, in US dollars per million tokens.',
  'settings.pricing.url': 'Signed price table URL',
  'settings.pricing.url.desc': 'Optional public HTTPS URL of a release-signed price table. The hub also reads its .sig file.',
  'settings.pricing.autoUpdate': 'Automatically apply verified prices',
  'settings.pricing.autoUpdate.desc':
    'Check this source daily and activate valid signed prices. This subscription is independent of dependency updates.',

  // Custom prices table control (PricesEditor.tsx).
  'pricing.prices.table': 'Your prices',
  'pricing.prices.removed': 'Price of {model} removed',
  'pricing.prices.undoStale': 'The connection changed; this removal can no longer be undone.',
  'pricing.prices.model': 'Model',
  'pricing.prices.input': 'Input',
  'pricing.prices.output': 'Output',
  'pricing.prices.cached': 'Cache read',
  'pricing.prices.cacheWrite': 'Cache write',
  'pricing.prices.model.placeholder': 'e.g. grok-5',
  'pricing.prices.input.placeholder': 'e.g. 3',
  'pricing.prices.output.placeholder': 'e.g. 15',
  'pricing.prices.cached.placeholder': 'empty: = input',
  'pricing.prices.cacheWrite.placeholder': 'empty: = input',
  'pricing.prices.cell': '{column}, row {row}',
  'pricing.prices.add': 'Add a price',
  'pricing.prices.addModel': 'Add a price for {model}',
  'pricing.prices.remove': 'Remove the price of {model}',
  'pricing.prices.thisRow': 'this row',
  'pricing.prices.row': 'Row {row}',
  'pricing.prices.full': 'At most {max} prices.',
  'pricing.prices.unpriced': 'Without a price:',
  'pricing.prices.hint':
    'US dollars per million tokens, one price for any prompt length. A model’s name covers every model whose name starts with it (gpt-5 covers gpt-5-codex); the longest matching name wins, and yours replaces a built-in price of the same name.',
  'pricing.prices.error.model': 'Enter the model’s name.',
  'pricing.prices.error.modelChars': 'A model’s name has letters, digits and . _ : / @ - only, at most 100.',
  'pricing.prices.error.twice': 'This model has a price in a row above.',
  'pricing.prices.error.required': 'Enter the input and output prices.',
  'pricing.prices.error.number': 'Prices are numbers from 0 to 10000.',

  // Signed price table card (PublicationsCard.tsx).
  'pricing.publications.title': 'Signed price table',
  'pricing.publications.refresh': 'Refresh',
  'pricing.publications.active': 'In use',
  'pricing.publications.bundled': 'Bundled prices',
  'pricing.publications.available': 'Verified import',
  'pricing.publications.verified': 'Source verified',
  'pricing.publications.expires': 'Valid until',
  'pricing.publications.attempt': 'Last check attempt',
  'pricing.publications.success': 'Last successful check',
  'pricing.publications.scheduled': 'Automatic updates are on. A scheduled check can replace a manual selection.',
  'pricing.publications.check': 'Check signed prices',
  'pricing.publications.files':
    'Select a signed price table (.json, up to 512 KiB) and its signature (.sig, up to 1 KiB). Verification does not activate it.',
  'pricing.publications.verify': 'Verify files',
  'pricing.publications.apply': 'Use these prices',
  'pricing.publications.reset': 'Restore bundled prices',
  'pricing.publications.confirm': 'Change model prices?',
  'pricing.publications.message':
    'Use {name} for new estimates and recalculate usage from available logs. Historical AI request costs will stay unchanged.',
  'pricing.publications.lostSelection': 'The selected price table could not be verified. Estimates use the bundled prices.',
  'pricing.publications.lostCandidate':
    'The saved candidate is unavailable. Check the source or import the same signed revision or a newer one.',
  'pricing.publications.stale': 'The active price table has expired. Estimates still use its last verified rates.',

  // Pricing API error codes.
  'pricing.error.offline': 'The Hub is running in offline mode; outbound price checks are disabled.',
  'pricing.error.channel_pinned': 'No signed price table URL is configured. Enter a public HTTPS URL first.',
  'pricing.error.busy': 'A signed price table check is already in progress.',
  'pricing.error.cancelled': 'The price table check was cancelled.',
  'pricing.error.manifest_untrusted': 'The price table signature did not match any compiled-in release signing key.',
  'pricing.error.manifest_bad_signature': 'The price table’s signature could not be read.',
  'pricing.error.manifest_too_large': 'The price table file is too large.',
  'pricing.error.manifest_invalid_json': 'The price table is not valid JSON.',
  'pricing.error.manifest_invalid_schema': 'The price table does not have the expected fields.',
  'pricing.error.manifest_downgrade': 'Price table sequence number is older than the last verified table (downgrade refused).',
  'pricing.error.manifest_expired': 'The signed price table has expired.',
  'pricing.error.manifest_redirect_refused': 'The price table server returned a redirect, which is refused for security.',
  'pricing.error.manifest_url_refused':
    'Price table URL was refused (must be HTTPS to a public host without credentials or query parameters).',
  'pricing.error.manifest_fetch_failed': 'Could not fetch the signed price table from the configured URL.',
} as const;
