// Settings module for managed external dependency update channels (section
// "deps", advanced).
//
// Air-gap default: `deps.channel` defaults to `'pinned'`, and `deps.autoCheck`
// and `deps.sdkAutoUpdate` default to `false`, so zero outbound network requests occur until an
// administrator explicitly opts into `'stable'`, `'beta'`, or a custom HTTPS
// manifest mirror.
import { bool, defineModule, enumOf, text, type Setting } from '../../../backend/plugin-api/settings.ts';
import { strictUrlRefusal } from '../../../backend/plugin-api/schema.ts';
/** Settings validate the mirror before it is saved. */
export function manifestUrlRefusal(raw: string): string | undefined {
  return strictUrlRefusal(raw, { label: 'manifest URL' });
}

export const DEPS_CHANNELS = ['pinned', 'stable', 'beta'] as const;
export type DepsChannel = (typeof DEPS_CHANNELS)[number];

export const DepsKey = {
  Channel: 'deps.channel',
  ManifestUrl: 'deps.manifestUrl',
  AutoCheck: 'deps.autoCheck',
  SdkAutoUpdate: 'deps.sdkAutoUpdate',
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
  }),
  [DepsKey.ManifestUrl]: text({
    owner: 'backend',
    default: '',
    section,
    group: 'depsChannel',
    order: 11,
    advanced: true,
    check: checkManifestUrl,
  }),
  [DepsKey.AutoCheck]: bool({
    owner: 'backend',
    default: false,
    section,
    group: 'depsChannel',
    order: 12,
  }),
  [DepsKey.SdkAutoUpdate]: bool({
    owner: 'backend',
    default: false,
    section,
    group: 'depsSdk',
    order: 20,
  }),
};

export const settings = defineModule({
  sections: [{ id: section, order: 92, domain: 'system' }],
  settings: defs,
});
