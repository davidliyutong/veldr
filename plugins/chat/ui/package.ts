export { chatManifest as manifest } from './manifest';
export const loadPlugin = () => import('./index').then((m) => m.chatPlugin);
export { panels } from './providerPanels';
