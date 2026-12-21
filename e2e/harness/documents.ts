import { expect, type Page } from '@playwright/test';
import type { Desktop } from './desktop';
import { paths } from './paths';

/** Open an additional presentation even if a matching editor already exists. */
export function openDocument(page: Page, view: Record<string, unknown>, tab = true) {
  return page.evaluate(
    ({ slug, view, tab }) => {
      const { actions } = (
        window as unknown as Record<string, { actions: { openView(m: string, v: object, opts: object): Promise<string> } }>
      )['__' + slug];
      return actions.openView('local', view, { tab });
    },
    { slug: paths.slug, view, tab },
  );
}
export async function tearOff(desktop: Desktop, win: Page) {
  await win.locator('.tab.active').click({ button: 'right' });
  const [child] = await Promise.all([
    desktop.app.waitForEvent('window'),
    win.getByRole('menuitem', { name: 'Move to New Window' }).click(),
  ]);
  await expect(child.locator('.detached-app')).toBeVisible();
  expect(child.url()).toBe('about:blank');
  return child;
}

// Gate a single write around the real hub call, to let another client
// win the version race or the user edit again before acknowledgement.
export async function pauseLayoutWrite(page: Page, phase: 'send' | 'reply') {
  const gate = await page.evaluateHandle(
    async ({ slug, phase }) => {
      type Model = { whenWritten(m: string): Promise<boolean>; call(m: string, method: string, ...args: unknown[]): Promise<unknown> };
      const model = (window as unknown as Record<string, { terms(): Model }>)['__' + slug].terms();
      await model.whenWritten('local');
      const original = model.call;
      let resume!: (lost: boolean) => void;
      const gate = new Promise<boolean>((resolve) => (resume = resolve));
      model.call = async function (m, method, ...args) {
        if (method !== 'doc.set') return original.call(this, m, method, ...args);
        model.call = original;
        if (phase === 'send') await gate;
        const result = await original.call(this, m, method, ...args);
        if (phase === 'reply' && (await gate)) throw new TypeError('lost reply');
        return result;
      };
      return (lost: boolean) => {
        model.call = original;
        resume(lost);
      };
    },
    { slug: paths.slug, phase },
  );
  return async (lost = false) => {
    await gate.evaluate((release, lost) => release(lost), lost);
    await gate.dispose();
  };
}
