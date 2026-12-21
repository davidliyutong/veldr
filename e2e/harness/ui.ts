// Steps of the UI that several tests take.

import { expect, type Locator, type Page } from '@playwright/test';
import type { Desktop } from './desktop';
import { paths } from './paths';
import type { TermClient } from './term';
import { waitFor } from './wait';

/** Click a SelectionBar action directly or through its overflow menu on narrow bars. */
export async function clickBarAction(page: Page, bar: Locator, label: string) {
  const direct = bar.getByRole('button', { name: label, exact: true }).first();
  if (await direct.isVisible()) {
    await direct.click();
    return;
  }
  await bar.locator('[data-action-more]').click();
  await page.getByRole('menuitem', { name: label, exact: true }).click();
}

/** Opens a terminal tab with the New Tab button and waits for its shell. */
export async function newTerminalTab(page: Page) {
  const tabs = page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab');
  const before = await tabs.count();
  await page.locator('[data-new-tab]').first().click();
  await expect(tabs).toHaveCount(before + 1);
  await expect(focusedTerminal(page)).toBeFocused();
  // The shell can show its prompt to TermClient before the renderer can send input.
  await page.waitForFunction((slug) => {
    const pane = document.activeElement?.closest<HTMLElement>('.pane');
    const { m, pane: address } = pane?.dataset ?? {};
    type Debug = { pane(machine: string, terminal: string): { canSend?(): boolean } | undefined };
    const debug = (window as unknown as Record<string, Debug>)['__' + slug];
    return m && address && debug?.pane(m, address)?.canSend?.();
  }, paths.slug);
}

/** The input of the terminal in the focused pane. */
export function focusedTerminal(page: Page): Locator {
  return page.locator('.pane:has(> .pane-header.focused) textarea.term-input');
}

/** Clicks into the terminal of the focused pane. */
export async function focusTerminal(page: Page) {
  await page.locator('.pane:has(> .pane-header.focused) .term-host').click();
  await expect(focusedTerminal(page)).toBeFocused();
}

/** The modifier of the page's shortcuts on this system. */
export const mod = process.platform === 'darwin' ? 'Meta' : 'Control';

/** Types a command into the focused terminal and waits for its output. */
export async function run(page: Page, term: TermClient, addr: string, command: string, expect: RegExp) {
  await page.keyboard.type(command);
  await page.keyboard.press('Enter');
  return term.waitScreen(addr, expect);
}

export async function startTerminalProbe(page: Page, term: TermClient, addr: string, input: 'wheel' | 'arrow') {
  // Keep the program alive without a redraw, keyboard input, or a new
  // mode request. Finish a split cursor movement after the first input.
  await page.keyboard.type(
    [
      'stty raw -echo',
      "printf '\\033[?1049h\\033[H\\033[?1;1000;1006h\\033[?25l\\033[48;2;238;30;144mPROBE-READY\\033[0m\\033[2;'",
      `bytes=$(dd bs=1 count=${input === 'wheel' ? 6 : 3} 2>/dev/null | od -An -tx1)`,
      'printf \'3Hreceived:%s\' "$bytes"',
      'cat >/dev/null',
    ].join('; '),
  );
  await page.keyboard.press('Enter');
  await term.waitScreen(addr, /^PROBE-READY$/m);
}

export async function expectTerminalProbe(host: Locator, desktop: Desktop) {
  // Check pixels before any input. The PTY would still report the right
  // screen if the compositor had lost the pane's texture.
  await expect
    .poll(
      async () => {
        const png = (await host.screenshot({ scale: 'css' })).toString('base64');
        return desktop.app.evaluate(({ nativeImage }, image) => {
          const bytes = nativeImage.createFromDataURL('data:image/png;base64,' + image).toBitmap();
          let pink = 0;
          for (let i = 0; i < bytes.length; i += 4) {
            if (bytes[i + 2] > 200 && bytes[i + 1] < 80 && bytes[i] > 100 && bytes[i] < 190) pink++;
          }
          return pink;
        }, png);
      },
      { timeout: 30_000 },
    )
    .toBeGreaterThan(100);
}

/** Changes the focused terminal's directory and waits until the terminal
 * core reports it. */
export async function cdInTerminal(page: Page, term: TermClient, addr: string, dir: string) {
  await run(page, term, addr, `cd '${dir}' && echo "in-$((6*7))"`, /^in-42$/m);
  await waitFor(
    async () => {
      const t = (await term.terminals()).find((x) => x.address === addr);
      const fg = t?.foreground as { cwd?: string } | undefined;
      return fg?.cwd === dir || t?.cwd === dir;
    },
    { what: `${addr} in ${dir}` },
  );
}

/** Shows a panel of the right sidebar (Explorer, Source Control, Chats…). */
export async function showPanel(page: Page, name: string): Promise<Locator> {
  const button = page.getByRole('navigation', { name: 'Panels' }).getByRole('button', { name, exact: true });
  if ((await button.getAttribute('aria-pressed')) !== 'true') await button.click();
  const panel = page.locator('aside.panel').filter({ has: page.locator('.ui-panel-header-title', { hasText: name }) });
  await expect(panel).toBeVisible();
  return panel;
}

/** Shows the Explorer and answers its tree. */
export async function explorer(page: Page): Promise<Locator> {
  const panel = await showPanel(page, 'Explorer');
  return panel.getByRole('tree', { name: 'Explorer' });
}

/** Waits until the machine has n live terminals (or more: a closed pane's
 * terminal lives on while Undo Close can bring it back) and answers the
 * newest, once its shell shows a prompt. */
export async function terminalOfPane(term: TermClient, n: number): Promise<string> {
  const live = await waitFor(
    async () => {
      const l = await term.live();
      return l.length >= n ? l : null;
    },
    { what: `${n} live terminals` },
  );
  const addr = live
    .map((t) => t.address)
    .sort(byAddress)
    .at(-1)!;
  await term.waitScreen(addr, /^\$ ?$/m);
  return addr;
}

/** Orders terminal addresses by their creation (t2 before t10). */
export function byAddress(a: string, b: string): number {
  return a.length - b.length || a.localeCompare(b);
}

export async function renameLocalMachine(client: { api<T>(method: string, path: string, body?: unknown): Promise<T> }, after: string) {
  const machines = await client.api<Array<{ id: string; label: string }>>('GET', '/api/machines');
  const local = machines.find((m) => m.id === 'local');
  if (!local) throw new Error('No local machine');
  await client.api('PUT', '/api/m/local/label', { before: local.label, after });
  return local.label;
}
