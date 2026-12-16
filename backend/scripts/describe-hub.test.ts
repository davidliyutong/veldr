import { test, expect } from 'bun:test';
import { withHubDescription } from './describe-hub.ts';

test('a reader failure closes the offline hub and cannot contaminate the next projection', () => {
  let closed = false;
  expect(() =>
    withHubDescription(({ hub }) => {
      const close = hub.presence.close.bind(hub.presence);
      hub.presence.close = () => {
        closed = true;
        close();
      };
      hub.http.app.get('/isolated-description', (c) => c.text('test'));
      throw new Error('reader failure');
    }),
  ).toThrow('reader failure');
  expect(closed).toBe(true);
  withHubDescription(({ hub }) => {
    const registered = new Set(hub.http.app.routes.map((r) => r.method + ' ' + r.path));
    expect(registered.has('GET /isolated-description')).toBe(false);
    expect(registered.has('POST /api/m/:id/p/chat/host/restart')).toBe(true);
    expect(hub.http.declaredRoutes().some((r) => r.method === 'POST' && r.path === '/api/m/:id/p/chat/host/restart')).toBe(true);
    expect(hub.machines.states()).toEqual([]);
  });
});
