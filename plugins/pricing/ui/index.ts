import type { PluginDef } from '@host/contributions';
import { manifestBase } from '@host/manifest';
import { notifyPricingChanged } from './api';
import { pricingManifest } from './manifest';
import { PricesEditor } from './PricesEditor';
import { PricingSettingsPage } from './SettingsPage';
import { bindPricingWork } from './work';
import './pricing.css';

export const pricingPlugin: PluginDef = {
  ...manifestBase(pricingManifest, {
    layout: PricingSettingsPage,
    controls: { 'pricing.prices': PricesEditor },
  }),
  activate(ctx) {
    bindPricingWork(ctx.signal);
  },
  onMessage() {
    notifyPricingChanged();
  },
  onMessageGap() {
    notifyPricingChanged();
  },
};
