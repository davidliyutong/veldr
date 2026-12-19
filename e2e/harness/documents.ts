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
