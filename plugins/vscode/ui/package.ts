export { vscodeManifest as manifest } from './manifest';
export const loadPlugin = () => import('./index').then((m) => m.vscodePlugin);
