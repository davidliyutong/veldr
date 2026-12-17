// Lightweight static manifest for the Model Pricing plugin: shared by the lazy
// shell and the full plugin in index.ts.
import { Coins } from 'lucide-react';
import type { LazyPluginStub } from '@host/manifest';

export const pricingManifest = {
  id: 'pricing',
  title: 'pricing.title',
  description: 'pricing.description',
  icon: Coins,
  settings: { section: 'pricing', hasLayout: true, controlKeys: ['pricing.prices'] },
  receivesMessages: true,
} as const satisfies LazyPluginStub;
