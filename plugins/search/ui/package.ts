export { searchManifest as manifest } from './manifest';
export const loadPlugin = () => import('./index').then((module) => module.searchPlugin);
