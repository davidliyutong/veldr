import bridge from '../bridge/bridge.vsix?base64';
import { vscodePlugin } from './index.ts';

export function createPlugin() {
  return vscodePlugin({ bridgeVSIX: async () => Buffer.from(bridge, 'base64') });
}
