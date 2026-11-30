// UI-side services of the hub: local UI configuration, UI settings,
// keybindings, the UI event channel (/api/ui/ws) and static UI assets.
export { uiRoutes, type UiRoutesDeps } from './routes.ts';
export { serveUI } from '../http/static.ts';
