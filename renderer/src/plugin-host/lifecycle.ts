import { pluginHost as host } from './platform/host';

export const pluginHost: Readonly<Pick<typeof host, 'getState' | 'lifetime' | 'resources'>> = host;
