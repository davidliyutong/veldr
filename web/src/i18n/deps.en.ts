// English strings for managed external dependency update channels, manual
// pin overrides, offline ACP fallback, and Dependency Doctor.
// Exported standalone so it merges cleanly into web/src/i18n/en.ts.

export const depsEn = {
  // Settings section, groups, and individual settings (backend/features/deps/settings.ts).
  'settings.section.deps': 'Dependencies',
  'settings.group.depsChannel': 'Update Channel',
  'settings.group.depsFallback': 'Offline Fallback',
  'settings.deps.channel': 'Update channel',
  'settings.deps.channel.desc':
    'Controls how managed external dependency pins are resolved. Pinned keeps compiled digests with zero outbound network checks.',
  'settings.deps.channel.pinned': 'Pinned (air-gap default)',
  'settings.deps.channel.stable': 'Stable (signed manifest)',
  'settings.deps.channel.beta': 'Beta (signed preview)',
  'settings.deps.manifestUrl': 'Custom manifest URL',
  'settings.deps.manifestUrl.desc':
    'Optional HTTPS URL to a self-hosted deps-manifest.v1.json mirror (must be signed by a pinned release key; no redirects or credentials).',
  'settings.deps.autoCheck': 'Automatic daily update check',
  'settings.deps.autoCheck.desc':
    'Periodically verify signed manifests in the background. Only active when update channel is Stable or Beta.',
  'settings.deps.fallbackToAcp': 'Automatic offline fallback',
  'settings.deps.fallbackToAcp.desc':
    'Automatically route AI tasks to an available verified ACP, API, or local provider when a managed SDK cannot be provisioned offline.',
  'settings.deps.fallbackProvider': 'Preferred fallback provider',
  'settings.deps.fallbackProvider.desc':
    'Optional provider ID to try first during offline fallback (for example sub_codex, sub_kimi, sub_grok, or local). Leave blank for automatic priority.',

  // DependenciesPanel UI strings.
  'deps.channel.title': 'Update Channel & Signed Manifest',
  'deps.channel.airgapNote':
    'Pinned mode is active: zero outbound manifest checks will run until an administrator opts into Stable, Beta, or a custom HTTPS mirror.',
  'deps.channel.offlineNote': 'The Hub is running in offline mode; outbound update checks and registry lookups are disabled.',
  'deps.channel.current': 'Channel',
  'deps.channel.manifestSeq': 'Manifest sequence',
  'deps.channel.lastChecked': 'Last checked',
  'deps.channel.neverChecked': 'Never',
  'deps.channel.mirror': 'Custom mirror',
  'deps.channel.autoCheckOn': 'Auto-check: enabled',
  'deps.channel.autoCheckOff': 'Auto-check: off',
  'deps.channel.checkButton': 'Check for updates',
  'deps.channel.checking': 'Checking…',
  'deps.channel.refreshButton': 'Refresh',
  'deps.channel.upToDate': 'Verified manifest #{seq} ({channel}) is up to date.',
  'deps.channel.updated': 'Verified manifest #{seq} ({channel}) updated {count} dependency pin(s).',

  'deps.table.title': 'Managed Dependencies',
  'deps.table.dep': 'Dependency',
  'deps.table.compiled': 'Compiled Pin',
  'deps.table.manifest': 'Manifest',
  'deps.table.override': 'Override',
  'deps.table.active': 'Active',
  'deps.table.status': 'Status',
  'deps.table.actions': 'Actions',

  'deps.dep.claude-agent-sdk': 'Claude Agent SDK',
  'deps.dep.subscription-gates': 'Subscription Gates',
  'deps.dep.code-server': 'VS Code (code-server)',
  'deps.dep.ai-runtime': 'Local AI Runtime',
  'deps.dep.model-catalog': 'Local Model Catalog',

  'deps.source.compiled': 'Compiled',
  'deps.source.manifest': 'Manifest',
  'deps.source.override': 'Override',

  'deps.status.ok': 'OK',
  'deps.status.update_available': 'Update available',
  'deps.status.overridden': 'Overridden',
  'deps.status.degraded': 'Degraded',

  'deps.override.button': 'Override…',
  'deps.override.rollback': 'Rollback',
  'deps.override.rollingBack': 'Rolling back…',
  'deps.override.warning':
    'Manual overrides supersede signed release manifests and take effect immediately on the next session. Verify version and cryptographic digests before saving.',
  'deps.override.version': 'Version',
  'deps.override.integrity': 'Tarball integrity (sha512-…)',
  'deps.override.entrySha256': 'Entry SHA-256 (64 hex chars)',
  'deps.override.sha256': 'SHA-256 digest (optional, 64 hex chars)',
  'deps.override.minVersion': 'Minimum CLI version (semver)',
  'deps.override.reason': 'Reason (optional)',
  'deps.override.resolveFromRegistry': 'Resolve digests from npm registry online',
  'deps.override.confirmUnverified': 'I confirm pinning an unsigned registry tarball computed from the npm registry.',
  'deps.override.save': 'Save override',
  'deps.override.saving': 'Saving…',
  'deps.override.cancel': 'Cancel',
  'deps.override.pinnedMeta': 'Pinned by {by} at {at}',
  'deps.override.adminRequired': 'Administrator access is required to check for updates or change dependency pins.',

  'deps.fallback.title': 'Offline & Network-Failure Fallback',
  'deps.fallback.policy': 'Auto-fallback',
  'deps.fallback.enabled': 'Enabled',
  'deps.fallback.disabled': 'Disabled (recommendation only)',
  'deps.fallback.preferred': 'Preferred provider',
  'deps.fallback.auto': 'Automatic priority',
  'deps.fallback.recommended': 'Recommended fallback',
  'deps.fallback.candidates': 'Available candidates',
  'deps.fallback.none': 'None',

  'deps.doctor.title': 'Dependency Doctor',
  'deps.doctor.note': 'Read-only diagnostics from cached Hub and machine state. Never reads macOS Keychain or spawns external CLIs.',
  'deps.doctor.machines': 'Machines',
  'deps.doctor.machine': 'Machine',
  'deps.doctor.connection': 'Connection',
  'deps.doctor.platform': 'Platform',
  'deps.doctor.sdk': 'Agent SDK',
  'deps.doctor.clis': 'Cached CLIs',
  'deps.doctor.noMachines': 'No machines configured.',
  'deps.doctor.sdk.ready': 'Ready',
  'deps.doctor.sdk.failed': 'Failed',
  'deps.doctor.sdk.unknown': 'Not probed',
  'deps.doctor.hubProviders': 'Hub Providers',
  'deps.doctor.loading': 'Loading dependency diagnostics…',

  'deps.error.channel_pinned': 'Update channel is set to Pinned. Switch to Stable/Beta or configure a custom HTTPS manifest mirror first.',
  'deps.error.manifest_untrusted': 'Manifest signature did not match any compiled-in release signing key.',
  'deps.error.manifest_downgrade': 'Manifest sequence number is older than the last verified manifest (downgrade refused).',
  'deps.error.manifest_expired': 'The signed manifest has expired.',
  'deps.error.manifest_redirect_refused': 'Manifest mirror returned a redirect, which is refused for security.',
  'deps.error.manifest_url_refused': 'Manifest URL was refused (must be HTTPS to a public host without credentials or query parameters).',
  'deps.error.manifest_fetch_failed': 'Could not fetch the signed manifest from the configured channel or mirror.',
  'deps.error.confirmation_required': 'Confirm the security acknowledgement before resolving digests from the npm registry.',
  'deps.error.offline': 'The Hub is running offline; supply explicit digests or reconnect.',
} as const;

export type DepsMessageKey = keyof typeof depsEn;
