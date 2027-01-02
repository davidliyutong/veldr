export { collabManifest as manifest } from './manifest';
export const loadPlugin = () => import('./index').then((m) => m.collabPlugin);
