// Settings module for managed external dependency update channels & offline
// ACP fallback (section "deps", advanced).
//
// Air-gap default: `deps.channel` defaults to `'pinned'` and `deps.autoCheck`
// defaults to `false`, so zero outbound network requests occur until an
// administrator explicitly opts into `'stable'`, `'beta'`, or a custom HTTPS
// manifest mirror.
import { bool, defineModule, enumOf, text, type Setting } from '#kernel/config/settings/index.ts';
import { manifestUrlRefusal } from './fetch.ts';

export const DEPS_CHANNELS = ['pinned', 'stable', 'beta'] as const;
export type DepsChannel = (typeof DEPS_CHANNELS)[number];

export const DepsKey = {
  Channel: 'deps.channel',
  ManifestUrl: 'deps.manifestUrl',
  AutoCheck: 'deps.autoCheck',
  FallbackToAcp: 'deps.fallbackToAcp',
  FallbackProvider: 'deps.fallbackProvider',
} as const;

const FALLBACK_PROVIDER_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

function checkManifestUrl(v: string): string | undefined {
  if (v === '') return undefined;
  return manifestUrlRefusal(v);
}

function checkFallbackProvider(v: string): string | undefined {
  if (v === '') return undefined;
  return FALLBACK_PROVIDER_RE.test(v) ? undefined : 'must be empty (auto) or a provider id such as sub_codex, sub_kimi, sub_grok, or local';
}

const section = 'deps';

const defs: Record<string, Setting> = {
  [DepsKey.Channel]: enumOf(DEPS_CHANNELS, {
    owner: 'backend',
    default: 'pinned',
    section,
    group: 'depsChannel',
    order: 10,
    admin: true,
  }),
  [DepsKey.ManifestUrl]: text({
    owner: 'backend',
    default: '',
    section,
    group: 'depsChannel',
    order: 11,
    admin: true,
    check: checkManifestUrl,
  }),
  [DepsKey.AutoCheck]: bool({
    owner: 'backend',
    default: false,
    section,
    group: 'depsChannel',
    order: 12,
    admin: true,
  }),
  [DepsKey.FallbackToAcp]: bool({
    owner: 'backend',
    default: true,
    section,
    group: 'depsFallback',
    order: 20,
  }),
  [DepsKey.FallbackProvider]: text({
    owner: 'backend',
    default: '',
    section,
    group: 'depsFallback',
    order: 21,
    check: checkFallbackProvider,
  }),
};

export const settings = defineModule({
  sections: [{ id: section, order: 96, advanced: true }],
  settings: defs,
});
