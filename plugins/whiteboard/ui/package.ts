export { whiteboardManifest as manifest } from './manifest';
export const loadPlugin = () => import('./index').then((module) => module.whiteboardPlugin);
