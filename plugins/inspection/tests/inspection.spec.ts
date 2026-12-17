import { Desktop, desktopUnavailable } from '../../../e2e/harness/desktop';
import { expect, test } from '../../../e2e/harness/fixtures';
import { bindInspection, type InspectionResult } from './harness/inspection';
import { inspectionMcp } from './harness/inspectionMcp';
import { paths } from '../../../e2e/harness/paths';
import { newTerminalTab } from '../../../e2e/harness/ui';
import { waitFor } from '../../../e2e/harness/wait';

test('the synthetic desktop exposes the same scoped read to the inspector and MCP, invalidating a stale tab', async ({}, info) => {
  const why = desktopUnavailable();
  info.skip(!!why, why);
  const d = await Desktop.launch();
  try {
    await d.localReady();
    await newTerminalTab(d.win);
    const session = bindInspection(d);
    const current = () =>
      waitFor(
        async () => {
          const list = await session.request({ op: 'window.list' });
          if (!list.ok || !('windows' in list)) return;
          const target = list.windows[0];
          const result = await session.request({ op: 'layout.read', ...target });
          return result.ok && 'layout' in result && result.layout.panes.some((p) => p.focused) ? result : undefined;
        },
        { what: 'a settled main-window revision' },
      );
    const first = await current();
    const pane = d.win.locator('.pane[data-pane]').first();
    const box = await pane.boundingBox();
    expect(box).toBeTruthy();
    expect(first.layout.panes[0]?.rect).toEqual({
      x: Math.round(box!.x),
      y: Math.round(box!.y),
      width: Math.round(box!.width),
      height: Math.round(box!.height),
    });
    expect(first.layout.viewport).toEqual(await d.win.evaluate(() => ({ width: innerWidth, height: innerHeight })));
    expect(first.layout.panels.some((p) => p.id === 'files')).toBe(true);
    const rpc = inspectionMcp(session.request);
    const call = async (args: Record<string, unknown>) => {
      const r = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read_fixture_layout', arguments: args } });
      if (!r || !('result' in r)) throw new Error('missing MCP result');
      return JSON.parse((r.result as { content: { text: string }[] }).content[0].text) as InspectionResult;
    };
    await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    expect(await call(first.target)).toEqual(first);
    expect(await call({ ...first.target, machine: 'other' })).toEqual({ ok: false, error: 'invalid_request' });
    await newTerminalTab(d.win);
    const next = await current();
    expect(next.target.revision).toBeGreaterThan(first.target.revision);
    expect(await call(first.target)).toEqual({ ok: false, error: 'stale_target' });
    // Hold a real renderer reply across revocation. The caller must finish
    // even when the page never answers. A second request must not queue.
    const key = '__' + paths.slug;
    await d.win.evaluate((key) => {
      const handles = (window as unknown as Record<string, Record<string, unknown>>)[key];
      const original = handles.fixtureInspection as (raw: unknown) => unknown;
      handles.fixtureInspection = (raw: unknown) =>
        new Promise((resolve) => {
          const result = original(raw);
          handles.releaseRead = () => {
            handles.fixtureInspection = original;
            delete handles.releaseRead;
            resolve(result);
          };
        });
    }, key);
    const pending = call(next.target);
    await d.win.waitForFunction(
      (key) => typeof (window as unknown as Record<string, Record<string, unknown>>)[key].releaseRead === 'function',
      key,
    );
    try {
      expect(await session.request({ op: 'window.list' })).toEqual({ ok: false, error: 'unavailable' });
      session.revoke();
      session.revoke();
      let settled: InspectionResult | undefined;
      void pending.then((r) => {
        settled = r;
      });
      await waitFor(() => settled, { what: 'revocation independent of renderer delivery' });
      expect(settled).toEqual({ ok: false, error: 'unavailable' });
    } finally {
      await d.win.evaluate((key) => (window as unknown as Record<string, { releaseRead: () => void }>)[key].releaseRead(), key);
    }
    expect(await session.request({ op: 'window.list' })).toEqual({ ok: false, error: 'unavailable' });
  } finally {
    await d.close();
  }
});

test('two local fixture desktops cannot use one another’s window targets', async ({}, info) => {
  const why = desktopUnavailable();
  info.skip(!!why, why);
  const first = await Desktop.launch();
  try {
    await first.localReady();
    await newTerminalTab(first.win);
    const second = await Desktop.launch();
    try {
      await second.localReady();
      await newTerminalTab(second.win);
      const a = bindInspection(first);
      const b = bindInspection(second);
      try {
        const list = async (scope: typeof a) =>
          waitFor(
            async () => {
              const response = await scope.request({ op: 'window.list' });
              return response.ok && 'windows' in response ? response.windows[0] : undefined;
            },
            { what: 'independent fixture window' },
          );
        const x = await list(a);
        const y = await list(b);
        expect(x.window).not.toBe(y.window);
        expect(await a.request({ op: 'layout.read', ...y })).toEqual({ ok: false, error: 'stale_target' });
        expect(await b.request({ op: 'layout.read', ...x })).toEqual({ ok: false, error: 'stale_target' });
        a.revoke();
        expect(await b.request({ op: 'layout.read', ...(await list(b)) })).toMatchObject({ ok: true });
      } finally {
        a.revoke();
        b.revoke();
      }
    } finally {
      await second.close();
    }
  } finally {
    await first.close();
  }
});
