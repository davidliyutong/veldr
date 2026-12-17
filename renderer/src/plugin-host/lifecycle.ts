import { pluginHost as host } from './platform/host';

export { subscribeSuspendedPlugins } from './platform/host';
export const pluginHost: Readonly<Pick<typeof host, 'getManifest' | 'getState' | 'lifetime' | 'resources'>> = host;
