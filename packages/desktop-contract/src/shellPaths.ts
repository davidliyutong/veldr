// Shared by the built UI and Vite. Only navigation falls back to index.html.
export const programWindow = '/m/:id/gui/:positive';
export const shellPaths = {
  navigation: ['/', programWindow, programWindow + '/'],
  files: [
    '/index.html',
    '/assets/*',
    '/icon.svg',
    '/licenses.md',
    '/ai-pcm-worklet.js',
    '/src/*',
    '/@vite/*',
    '/@id/*',
    '/@fs/*',
    '/@react-refresh',
    '/node_modules/*',
  ],
} as const;

// The isolated workbench can only reach these operations on its bound machine.
// The hub keeps them reserved even while the implementation is absent.
export const workbenchRoutes = [
  { method: 'ALL', path: '/m/:id/code', target: 'proxy' },
  { method: 'ALL', path: '/m/:id/code/*', target: 'proxy' },
  { method: 'GET', path: '/api/m/:id/code/status', target: 'status' },
  { method: 'POST', path: '/api/m/:id/code/start', target: 'start' },
] as const;
