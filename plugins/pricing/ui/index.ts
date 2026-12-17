// The Model Pricing plugin: custom price overrides, signed price table updates
// and offline verification, and live change notifications from the hub.
import type { PluginDef } from '@host/contributions';
import { manifestBase } from '@host/manifest';
import { notifyPricingChanged } from './api';
import { pricingManifest } from './manifest';
import { PricesEditor } from './PricesEditor';
import { PricingSettingsPage } from './SettingsPage';
import './pricing.css';

export const pricingPlugin: PluginDef = {
  ...manifestBase(pricingManifest, {
    layout: PricingSettingsPage,
    controls: { 'pricing.prices': PricesEditor },
  }),
  onMessage() {
    notifyPricingChanged();
  },
  onMessageGap() {
    notifyPricingChanged();
  },
};
