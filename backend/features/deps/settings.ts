// Settings module for managed external dependency update channels (section
// "deps", advanced).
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
} as const;

function checkManifestUrl(v: string): string | undefined {
  if (v === '') return undefined;
  return manifestUrlRefusal(v);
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
    advanced: true,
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
};

export const settings = defineModule({
  sections: [{ id: section, order: 92, domain: 'system' }],
  settings: defs,
});
