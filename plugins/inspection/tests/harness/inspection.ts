// Control is bound to the main page of the isolated desktop that this
// process launched. No caller-provided script, selector, launch options,
// device identity or instance address crosses this boundary.
import { Desktop, ORIGIN } from '../../../../e2e/harness/desktop.ts';
import { paths } from '../../../../e2e/harness/paths.ts';
import { waitFor } from '../../../../e2e/harness/wait.ts';

import type { InspectionResult } from '../../../../packages/desktop-contract/src/contract/inspection.ts';
export type { InspectionResult } from '../../../../packages/desktop-contract/src/contract/inspection.ts';

export function bindInspection(desktop: Desktop) {
  const win = desktop.win;
  const expires = performance.now() + 60_000;
  let revoked = false;
  let interrupt: (() => void) | undefined;
  const current = () =>
    !revoked &&
    performance.now() < expires &&
    desktop.win === win &&
    desktop.activeHubId === 'local' &&
    /^e2e-[a-f0-9]{8}$/.test(desktop.home.name) &&
    !win.isClosed() &&
    win.url() === ORIGIN + '/';
  const unavailable = { ok: false, error: 'unavailable' } as const;
  const moved = (frame: ReturnType<typeof win.mainFrame>) => {
    if (frame === win.mainFrame()) revoke();
  };
  const timer = setTimeout(revoke, Math.max(0, expires - performance.now()));
  timer.unref();
  function revoke() {
    if (revoked) return;
    revoked = true;
    clearTimeout(timer);
    win.off('framenavigated', moved);
    win.off('close', revoke);
    interrupt?.();
  }
  win.on('framenavigated', moved);
  win.on('close', revoke);
  return {
    revoke,
    async request(raw: unknown): Promise<InspectionResult> {
      if (!current()) {
        revoke();
        return unavailable;
      }
      // The renderer may stall. Bound outstanding work and settle the
      // caller on revocation without waiting for a renderer response.
      if (interrupt) return unavailable;
      const cancelled = new Promise<InspectionResult>((resolve) => {
        interrupt = () => resolve(unavailable);
      });
      try {
        const read = win.evaluate(
          ({ key, raw }) => {
            const handles = window as unknown as Record<string, { fixtureInspection?: (raw: unknown) => InspectionResult }>;
            return handles[key]?.fixtureInspection?.(raw);
          },
          { key: '__' + paths.slug, raw },
        );
        const result = await Promise.race([read, cancelled]);
        if (!current()) revoke();
        return !revoked && result ? result : unavailable;
      } catch {
        return unavailable;
      } finally {
        interrupt = undefined;
      }
    },
  };
}

export async function launchInspection() {
  const desktop = await Desktop.launch();
  try {
    await desktop.localReady();
    // The fixture owns this empty terminal. Queries never open one.
    await desktop.win.locator('[data-new-tab]').first().click();
    await desktop.win.locator('.pane textarea.term-input').first().waitFor({ state: 'attached' });
    const scope = bindInspection(desktop);
    await waitFor(async () => (await scope.request({ op: 'window.list' })).ok, { what: 'isolated inspection capability' });
    return {
      request: scope.request,
      // One-shot CLI only. Never expose pixels through the layout reader.
      async capture(target: { window: string; revision: number }) {
        const check = () => scope.request({ op: 'layout.read', ...target });
        const mask = () =>
          desktop.win.evaluate((key) => {
            const api = (window as unknown as Record<string, { fixtureMaskTerminal?: () => boolean }>)[key];
            return api?.fixtureMaskTerminal?.() ?? true;
          }, '__' + paths.slug);
        const before = await check();
        if (!before.ok) return before;
        const hidden = await mask();
        const bytes = await desktop.win.screenshot({
          type: 'png',
          scale: 'css',
          timeout: 4000,
          caret: 'hide',
          mask: [desktop.win.locator('input[type=password]'), ...(hidden ? [desktop.win.locator('.term-host')] : [])],
        });
        if (!hidden && (await mask())) return { ok: false, error: 'unavailable' } as const;
        const after = await check();
        if (!after.ok) return after;
        return { ...after, maskedTerminal: hidden, png: bytes.toString('base64') };
      },
      close: async () => {
        scope.revoke();
        await desktop.close();
      },
    };
  } catch (error) {
    await desktop.close();
    throw error;
  }
}
