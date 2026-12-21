import type { Layout } from '../../../e2e/harness/term';
import { ENV_PREFIX } from '../../../backend/shared/lib/brand.ts';
import { renameSync, mkdirSync, existsSync, unlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, type Page } from '../../../e2e/harness/fixtures';
import { openDocument, tearOff, pauseLayoutWrite } from '../../../e2e/harness/documents';
import { cdInTerminal, explorer, mod, newTerminalTab, terminalOfPane } from '../../../e2e/harness/ui';

const lines = (page: Page) => page.locator('.pane:not(.kept) .files-editor .view-lines').first();
async function edit(page: Page, text: string) {
  await lines(page).click();
  await expect(page.locator('.pane:not(.kept) .files-editor .monaco-editor.focused').first()).toBeVisible();
  await page.keyboard.press(mod + '+End');
  await page.keyboard.type(text);
  await expect(lines(page)).toContainText(text);
}

test('two auxiliary editors share typing and undo, and only the last presentation asks', async ({ remoteClient, instance }) => {
  const { win, desktop } = remoteClient;
  const path = join(instance.work, 'shared.txt');
  writeFileSync(path, 'initial');
  async function open() {
    await openDocument(win, { plugin: 'files', kind: 'editor', path, preview: true });
    await expect(lines(win)).toContainText('initial');
    const child = await tearOff(desktop, win);
    await expect(child.locator('.view-lines')).toContainText('initial');
    return child;
  }
  const first = await open();
  const second = await open();
  await first.locator('.view-lines').click();
  await first.keyboard.press(mod + '+End');
  await first.keyboard.type('draft');
  await expect(second.locator('.view-lines')).toContainText('draft');
  await second.locator('.view-lines').click();
  await second.keyboard.press(mod + '+z');
  await expect(first.locator('.view-lines')).not.toContainText('draft');
  await second.keyboard.type('changed');
  await expect(first.locator('.view-lines')).toContainText('changed');
  await Promise.all([first, second].map((child) => child.locator('[data-pane-close]').click()));
  await expect.poll(() => [first, second].filter((child) => child.isClosed()).length).toBe(1);
  const last = first.isClosed() ? second : first;
  await last.getByRole('button', { name: 'Cancel' }).click();
  await expect(last.locator('.view-lines')).toContainText('changed');
  const browser = await desktop.app.browserWindow(last);
  await browser.evaluate((w) => w.close());
  await browser.dispose();
  await expect.poll(() => last.isClosed()).toBe(true);
  await expect(win.locator('.pane:not(.kept) .view-lines')).toContainText('changed');
  await win.locator('.pane:not(.kept) .view-lines').click();
  await win.keyboard.press(mod + '+s');
  await expect.poll(() => readFileSync(path, 'utf8')).toContain('changed');
});

test('two auxiliary windows keep find, Tab focus and clipboard events in the right editor at different scales', async ({
  remoteClient,
  instance,
}) => {
  const { win, desktop } = remoteClient;
  async function open(text: string) {
    const path = join(instance.work, text + '.txt');
    writeFileSync(path, text);
    await openDocument(win, { plugin: 'files', kind: 'editor', path });
    await expect(lines(win)).toContainText(text);
    const child = await tearOff(desktop, win);
    await expect(lines(child)).toHaveText(text);
    return child;
  }
  const source = await open('alphaomega');
  const target = await open('target');
  const pages = [source, target];
  const sessions = await Promise.all(pages.map((page) => page.context().newCDPSession(page)));
  try {
    for (const [i, child] of pages.entries()) {
      const ratio = i + 1,
        scale = i ? 1.4 : 1;
      const native = await desktop.app.browserWindow(child);
      try {
        await native.evaluate((w) => w.webContents.setVisualZoomLevelLimits(1, 3));
      } finally {
        await native.dispose();
      }
      await sessions[i].send('Emulation.setDeviceMetricsOverride', { width: 900, height: 640, deviceScaleFactor: ratio, mobile: true });
      await sessions[i].send('Emulation.setPageScaleFactor', { pageScaleFactor: scale });
      await expect.poll(() => child.evaluate(() => window.devicePixelRatio)).toBe(ratio);
      await expect.poll(() => child.evaluate(() => window.visualViewport!.scale)).toBeCloseTo(scale);
    }

    await lines(source).click({ position: { x: 16, y: 8 } });
    await source.keyboard.press(mod + '+f');
    const find = source.locator('.monaco-find-bar .find-input:not([data-find-replace])');
    await expect(find).toBeFocused();
    await find.fill('omega');
    await expect(source.locator('.currentFindMatch').first()).toBeVisible();
    await expect(target.locator('.monaco-find-bar')).toHaveCount(0);
    await expect(win.locator('.monaco-find-bar')).toHaveCount(0);
    await find.press('Tab');
    await expect(find).not.toBeFocused();
    await expect(source.locator('.monaco-find-bar :focus')).toHaveCount(1);
    await source.keyboard.press('Escape');
    await expect(find).toHaveCount(0);

    // Exercise the real Monaco clipboard listeners without reading or
    // replacing the user's system clipboard.
    await source.keyboard.press(mod + '+a');
    const text = await source.evaluate(() => {
      const data = new DataTransfer();
      document.activeElement!.dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true }));
      return data.getData('text/plain');
    });
    expect(text).toBe('alphaomega');
    await lines(target).click({ position: { x: 16, y: 8 } });
    await target.keyboard.press(mod + '+a');
    await target.evaluate((value) => {
      const data = new DataTransfer();
      data.setData('text/plain', value);
      document.activeElement!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    }, text);
    await expect(lines(target)).toHaveText(text);
    await target.keyboard.press(mod + '+s');
    await expect.poll(() => readFileSync(join(instance.work, 'target.txt'), 'utf8')).toBe(text);
    await expect(lines(source)).toHaveText(text);
  } finally {
    await Promise.all(sessions.map((session) => session.detach()));
  }
});

test('another paired desktop can close a tab without taking the draft or receiving a repair write', async ({
  app,
  desktop,
  instance,
  term,
}) => {
  const path = join(instance.work, 'private.txt');
  writeFileSync(path, 'baseline');
  const { win: other } = await desktop.connectRemote(instance, { deviceName: 'Other editor' });
  await openDocument(app, { plugin: 'files', kind: 'editor', path, preview: true });
  const lines = app.locator('.pane:not(.kept) .files-editor .view-lines');
  await expect(lines).toContainText('baseline');
  await lines.click();
  await app.keyboard.press(mod + '+End');
  await app.keyboard.type('local draft');
  await expect(lines).toContainText('draft');
  const remoteLines = other.locator('.pane:not(.kept) .files-editor .view-lines');
  await expect(remoteLines).toContainText('baseline');
  await expect(remoteLines).not.toContainText('draft');
  await expect.poll(async () => JSON.stringify(await term.layout())).toContain('"preview":false');
  await other.locator('.pane:not(.kept) [data-pane-close]').click();
  await expect(app.locator('.pane[data-pane^="held:"]')).toBeVisible();
  await expect(lines).toContainText('draft');
  await expect(remoteLines).toHaveCount(0);
  expect(JSON.stringify(await term.layout())).not.toContain('private.txt');
  const held = app.locator('.pane[data-pane^="held:"]');
  const id = await held.getAttribute('data-pane');
  await openDocument(other, { plugin: 'files', kind: 'editor', path, preview: false });
  await expect(remoteLines).toHaveText('baseline');
  await expect(app.locator('.tab')).toHaveCount(2);
  await expect(held).toHaveAttribute('data-pane', id!);
  await expect(lines).toContainText('draft');
  await other.locator('.pane:not(.kept) [data-pane-close]').click();
  await expect(remoteLines).toHaveCount(0);
  // Each disappearance keeps its own position, even when another
  // tab in this window already shows the same document.
  const heldTabs = app.locator('.tab[data-tab-pane^="held:"]');
  await expect(heldTabs).toHaveCount(2);
  await expect(held).toHaveAttribute('data-pane', id!);
  await lines.click();
  await app.keyboard.press(mod + '+s');
  await expect.poll(() => readFileSync(path, 'utf8')).toContain('draft');
  await expect(app.locator('.pane[data-pane^="held:"]')).toBeVisible();
  await held.locator('[data-pane-close]').click();
  await expect(heldTabs).toHaveCount(1);
  await expect(held).not.toHaveAttribute('data-pane', id!);
  await expect(lines).toContainText('draft');
  await held.locator('[data-pane-close]').click();
  await expect(heldTabs).toHaveCount(0);
  expect(JSON.stringify(await term.layout())).not.toContain('private.txt');
});

test('a missing file cannot overwrite a competing recreation and can be saved under a fresh path in the child', async ({
  remoteClient,
  instance,
}) => {
  const { win, desktop } = remoteClient;
  const path = join(instance.work, 'deleted.txt'),
    saved = join(instance.work, 'saved.txt');
  writeFileSync(path, 'original');
  await openDocument(win, { plugin: 'files', kind: 'editor', path });
  await expect(lines(win)).toContainText('original');
  const child = await tearOff(desktop, win);
  await edit(child, 'draft');
  unlinkSync(path);
  await child.keyboard.press(mod + '+s');
  const bar = child.locator('[data-notice="conflict"]');
  await expect(bar).toContainText('Recreate');
  writeFileSync(path, 'competing');
  await bar.locator('[data-action="mine"]').click();
  await expect(bar).toContainText('Overwrite');
  expect(readFileSync(path, 'utf8')).toBe('competing');
  unlinkSync(path);
  await lines(child).click();
  await child.keyboard.press(mod + '+s');
  await bar.locator('[data-action="save-as"]').click();
  const input = child.locator('.ui-quick-input input');
  await expect(input).toBeFocused();
  await input.fill(saved);
  await input.press('Enter');
  await expect
    .poll(() => {
      try {
        return readFileSync(saved, 'utf8');
      } catch {
        return '';
      }
    })
    .toContain('draft');
  await expect(bar).toHaveCount(0);
  await edit(child, 'again');
  await child.keyboard.press(mod + '+s');
  await expect.poll(() => readFileSync(saved, 'utf8')).toContain('again');
  await child.locator('[data-pane-close]').click();
  await expect.poll(() => child.isClosed()).toBe(true);
});

test('a reused view id is hidden behind the local draft until the user closes that presentation', async ({
  app,
  instance,
  term,
  remoteClient,
}) => {
  const x = join(instance.work, 'original.txt'),
    y = join(instance.work, 'next.txt');
  writeFileSync(x, 'original');
  writeFileSync(y, 'replacement');
  await openDocument(app, { plugin: 'files', kind: 'editor', path: x, preview: true });
  await expect(lines(app)).toContainText('original');
  const child = await tearOff(remoteClient.desktop, app);
  await edit(child, 'draft');
  await expect.poll(async () => JSON.stringify(await term.layout())).toContain('"preview":false');
  const doc = await term.call<{ version: number; value: object }>('doc.get', { name: 'layout' });
  const value = JSON.parse(JSON.stringify(doc.value).replace(x, y));
  await term.call('doc.set', { name: 'layout', version: doc.version, value });
  await expect(child.locator('.pane[data-pane^="held:"]')).toBeVisible();
  await expect(lines(child)).toContainText('draft');
  await expect(lines(child)).not.toContainText('replacement');
  const native = await remoteClient.desktop.app.browserWindow(child);
  await native.evaluate((w) => w.close());
  await native.dispose();
  await expect.poll(() => child.isClosed()).toBe(true);
  await expect(lines(app)).toContainText('draft');
  await app.locator('.tab.active').click({ button: 'right' });
  await expect(app.getByRole('menuitem', { name: 'Pin Tab' })).toHaveCount(0);
  await app.getByRole('menuitem', { name: 'Close Tab', exact: true }).click();
  await app.getByRole('button', { name: 'Don’t Save' }).click();
  await expect(lines(app)).toContainText('replacement');
  expect(readFileSync(x, 'utf8')).toBe('original');
  expect(await term.layout()).toEqual(value);
});

test('two devices with unsaved edits share no text and the second save detects a conflict', async ({ app, desktop, instance }) => {
  const path = join(instance.work, 'conflict.txt');
  writeFileSync(path, 'initial');
  const { win: other } = await desktop.connectRemote(instance, { deviceName: 'Concurrent edits' });
  await openDocument(app, { plugin: 'files', kind: 'editor', path });
  await expect(lines(app)).toContainText('initial');
  await expect(lines(other)).toContainText('initial');
  await edit(app, 'alpha');
  await edit(other, 'beta');
  await expect(lines(app)).not.toContainText('beta');
  await lines(app).click();
  await app.keyboard.press(mod + '+s');
  await expect.poll(() => readFileSync(path, 'utf8')).toContain('alpha');
  await expect(app.locator('.files-dirty')).toHaveCount(0);
  await lines(other).click();
  await other.keyboard.press(mod + '+s');
  await expect(other.locator('[data-notice="conflict"]')).toContainText('Overwrite');
  await expect(lines(other)).toContainText('beta');
  expect(readFileSync(path, 'utf8')).not.toContain('beta');
  await other.locator('.pane:not(.kept) [data-pane-close]').click();
  await other.getByRole('dialog').getByRole('button', { name: 'Don’t Save' }).click();
  await expect(lines(other)).toHaveCount(0);
  // The initiating window hides it optimistically. The other device
  // sees the removal only once the hub has accepted it.
  await expect(lines(app)).toHaveCount(0);
  // The editor can disappear before the reviewed draft has been released.
  // Both devices must now be free to leave without a second prompt.
  for (const page of [other, app]) {
    await expect.poll(() => page.evaluate(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })))).toBe(true);
  }
});

test('two devices keep different edits at the same id after every workspace disappears without restoring the shared layout', async ({
  app,
  desktop,
  instance,
  term,
}) => {
  const x = join(instance.work, 'x.txt'),
    y = join(instance.work, 'y.txt');
  writeFileSync(x, 'first');
  writeFileSync(y, 'second');
  const { win: other } = await desktop.connectRemote(instance, { deviceName: 'Different edits' });
  await openDocument(app, { plugin: 'files', kind: 'editor', path: x, preview: false });
  await expect(lines(app)).toContainText('first');
  await expect(lines(other)).toContainText('first');
  await edit(app, 'alpha');
  const read = () => term.call<{ version: number; value: object }>('doc.get', { name: 'layout' });
  const first = await read();
  const retargeted = JSON.parse(JSON.stringify(first.value).replace(x, y));
  await term.call('doc.set', { name: 'layout', version: first.version, value: retargeted });
  await expect(app.locator('.pane[data-pane^="held:"]')).toBeVisible();
  await expect(lines(other)).toContainText('second');
  await edit(other, 'beta');
  const second = await read();
  const empty = { version: 3, workspaces: [] };
  await term.call('doc.set', { name: 'layout', version: second.version, value: empty });
  await expect(other.locator('.pane[data-pane^="held:"]')).toBeVisible();
  await expect(lines(app)).toContainText('alpha');
  await expect(lines(other)).toContainText('beta');
  const deleted = await read();
  for (const [page, path, text] of [
    [app, x, 'alpha'],
    [other, y, 'beta'],
  ] as const) {
    await lines(page).click();
    await page.keyboard.press(mod + '+s');
    await expect.poll(() => readFileSync(path, 'utf8')).toContain(text);
    await page.locator('.pane[data-pane^="held:"] [data-pane-close]').click();
    await expect(page.locator('.pane[data-pane^="held:"]')).toHaveCount(0);
  }
  expect((await read()).version).toBe(deleted.version);
  expect(await term.layout()).toEqual(empty);
});

test('renaming in the main explorer retargets the child and opening the old path cannot acquire its draft', async ({
  app,
  remoteClient,
  instance,
  term,
}) => {
  const path = join(instance.work, 'before.txt'),
    next = join(instance.work, 'after.txt');
  writeFileSync(path, 'baseline');
  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), instance.work);
  const tree = await explorer(app);
  const file = tree.getByRole('treeitem', { name: 'before.txt' });
  await file.dblclick();
  await expect(lines(app)).toContainText('baseline');
  const child = await tearOff(remoteClient.desktop, app);
  await edit(child, 'unsaved');
  await file.click({ button: 'right' });
  await app.getByRole('menuitem', { name: /^Rename/ }).click();
  const field = tree.locator('input').first();
  await field.fill('after.txt');
  await field.press('Enter');
  await expect.poll(() => existsSync(next)).toBe(true);
  await expect(child.locator('.pane-header')).toContainText('after.txt');
  await expect(lines(child)).toContainText('unsaved');
  expect(existsSync(path)).toBe(false);
  writeFileSync(path, 'replacement');
  await file.dblclick();
  await expect(lines(app)).toContainText('replacement');
  await expect(lines(app)).not.toContainText('unsaved');
  await lines(child).click();
  await child.keyboard.press(mod + '+s');
  await expect.poll(() => readFileSync(next, 'utf8')).toContain('unsaved');
  expect(readFileSync(path, 'utf8')).toBe('replacement');
  await child.locator('[data-pane-close]').click();
  await expect.poll(() => child.isClosed()).toBe(true);
});

test.describe('desktop close questions', () => {
  test.use({ appOptions: { desktopEnv: { [ENV_PREFIX + 'DESKTOP_DIALOGS']: '' } } });
  test('switching hubs saves the first file once and keeps the child open on the second file conflict', async ({
    remoteClient,
    instance,
  }) => {
    const { win, desktop } = remoteClient;
    const a = join(instance.work, 'first.txt'),
      b = join(instance.work, 'second.txt');
    writeFileSync(a, 'one');
    writeFileSync(b, 'two');
    await openDocument(win, { plugin: 'files', kind: 'editor', path: a });
    await expect(lines(win)).toContainText('one');
    await edit(win, 'firstDraft');
    await openDocument(win, { plugin: 'files', kind: 'editor', path: b });
    await expect(lines(win)).toContainText('two');
    const child = await tearOff(desktop, win);
    await expect(lines(child)).toContainText('two');
    await edit(child, 'secondDraft');
    await expect(lines(win)).toHaveText('onefirstDraft');
    const ime = await child.context().newCDPSession(child);
    try {
      await ime.send('Input.imeSetComposition', { text: '拼', selectionStart: 1, selectionEnd: 1 });
      await ime.send('Input.insertText', { text: '字' });
    } finally {
      await ime.detach();
    }
    await expect(lines(child)).toHaveText('twosecondDraft字');
    await expect(lines(win)).toHaveText('onefirstDraft');
    writeFileSync(b, 'external change');
    const switching = win.evaluate(() =>
      (
        window as unknown as { desktopShell: { hubs: { switchWindowHub(id: string): Promise<boolean> } } }
      ).desktopShell.hubs.switchWindowHub('local'),
    );
    const question = win.getByRole('dialog', { name: 'Save Changes Before Switching Hubs?' });
    await expect(question).toContainText('first.txt');
    await expect(question).toContainText('second.txt');
    await expect(child.getByRole('dialog')).toHaveCount(0);
    await question.getByRole('button', { name: 'Save All' }).click();
    expect(await switching).toBe(false);
    expect(readFileSync(a, 'utf8')).toBe('onefirstDraft');
    expect(readFileSync(b, 'utf8')).toBe('external change');
    await expect(lines(child)).toContainText('secondDraft');
    await expect(child.locator('[data-notice="conflict"]')).toBeVisible();
    await child.locator('[data-pane-close]').click();
    await child.getByRole('button', { name: 'Don’t Save' }).click();
    await expect.poll(() => child.isClosed()).toBe(true);
  });
});

test('a remote merge keeps the draft in the main window and shows the replacement only in the other window', async ({
  app,
  remoteClient,
  instance,
  term,
}) => {
  const original = join(instance.work, 'draft.txt'),
    replacement = join(instance.work, 'replacement.txt'),
    peer = join(instance.work, 'peer.txt');
  for (const [path, content] of [
    [original, 'original'],
    [replacement, 'next'],
    [peer, 'peer'],
  ])
    writeFileSync(path, content);
  const key = await openDocument(app, { plugin: 'files', kind: 'editor', path: original, preview: false });
  await expect(lines(app)).toHaveText('original');
  await edit(app, 'draft');
  await openDocument(app, { plugin: 'files', kind: 'editor', path: peer, preview: false });
  await expect(lines(app)).toHaveText('peer');
  const child = await tearOff(remoteClient.desktop, app);
  await expect(lines(child)).toHaveText('peer');
  await expect(lines(app)).toContainText('draft');
  const read = () => term.call<{ version: number; value: Layout }>('doc.get', { name: 'layout' });
  await expect.poll(async () => JSON.stringify((await read()).value)).toContain('peer.txt');
  const { version, value } = await read();
  const ws = value.workspaces![0];
  const originalTab = ws.tabs!.find((t) => JSON.stringify(t.root).includes(original))!;
  const childTab = ws.tabs!.find((t) => t !== originalTab)!;
  const moved = JSON.parse(JSON.stringify(originalTab.root).replace(original, replacement));
  ws.tabs = [{ ...childTab, root: { id: 'merged', split: 'horizontal', children: [childTab.root, moved] } }];
  await term.call('doc.set', { name: 'layout', version, value });
  const held = app.locator('.pane[data-pane^="held:"]');
  await expect(held).toContainText('draft');
  const raw = child.locator(`[data-pane="${key}"] .files-editor .view-lines`);
  await expect(raw).toHaveText('next');
  await held.locator('[data-pane-close]').click();
  await app.getByRole('button', { name: 'Don’t Save' }).click();
  await expect(held).toHaveCount(0);
  await expect(raw).toHaveText('next');
  expect((await read()).version).toBe(version + 1);
});

test('a rename on another device leaves the local draft at its old path until explicit recreation', async ({
  app,
  desktop,
  instance,
  term,
}) => {
  const old = join(instance.work, 'old.txt'),
    next = join(instance.work, 'moved.txt');
  writeFileSync(old, 'disk');
  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), instance.work);
  const { win: other } = await desktop.connectRemote(instance, { deviceName: 'Renaming device' });
  const tree = await explorer(other);
  await openDocument(app, { plugin: 'files', kind: 'editor', path: old, preview: false });
  await expect(lines(app)).toHaveText('disk');
  await other.getByRole('tab', { name: /old\.txt/ }).click();
  await expect(lines(other)).toHaveText('disk');
  await edit(app, 'local');
  await tree.getByRole('treeitem', { name: 'old.txt' }).click({ button: 'right' });
  await other.getByRole('menuitem', { name: /^Rename/ }).click();
  const field = tree.locator('input').first();
  await field.fill('moved.txt');
  await field.press('Enter');
  await expect(other.locator('.pane:not(.kept) .pane-header')).toContainText('moved.txt');
  const held = app.locator('.pane[data-pane^="held:"]');
  await expect(held.locator('.pane-header')).toContainText('old.txt');
  await expect(lines(app)).toHaveText('disklocal');
  expect(existsSync(old)).toBe(false);
  await lines(app).click();
  await app.keyboard.press(mod + '+s');
  const conflict = held.locator('[data-notice="conflict"]');
  await expect(conflict).toContainText('Recreate');
  await conflict.locator('[data-action="mine"]').click();
  await expect.poll(() => existsSync(old) && readFileSync(old, 'utf8')).toBe('disklocal');
  expect(readFileSync(next, 'utf8')).toBe('disk');
  await held.locator('[data-pane-close]').click();
  await expect(lines(app)).toHaveText('disk');
});

test('replacing an upload reviews the child draft, preserves it on cancellation, then refreshes the child after success', async ({
  app,
  instance,
  term,
  remoteClient,
}) => {
  const path = join(instance.work, 'upload.txt');
  writeFileSync(path, 'old');
  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), instance.work);
  const tree = await explorer(app);
  const file = tree.getByRole('treeitem', { name: 'upload.txt' });
  await file.dblclick();
  await expect(lines(app)).toHaveText('old');
  const child = await tearOff(remoteClient.desktop, app);
  await expect(lines(child)).toHaveText('old');
  await edit(child, 'draft');
  const replace = async () => {
    await file.evaluate((el) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(['uploaded'], 'upload.txt', { type: 'text/plain' }));
      el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
    });
    await app.getByRole('dialog', { name: 'Replace or keep both?' }).getByRole('button', { name: 'Replace', exact: true }).click();
    const review = app.getByRole('dialog');
    await expect(review).toContainText(path);
    return review;
  };
  await (await replace()).getByRole('button', { name: 'Cancel' }).click();
  expect(readFileSync(path, 'utf8')).toBe('old');
  await expect(lines(child)).toHaveText('olddraft');
  await (await replace()).getByRole('button', { name: 'Don’t Save' }).click();
  await expect.poll(() => readFileSync(path, 'utf8')).toBe('uploaded');
  await expect(lines(child)).toHaveText('uploaded');
  await expect(child.locator('.files-dirty')).toHaveCount(0);
  await child.locator('[data-pane-close]').click();
  await expect.poll(() => child.isClosed()).toBe(true);
});

for (const destination of ['clean', 'reviewed', 'edited again'] as const) {
  test(
    'moving onto a target that is ' + destination + ' preserves the right drafts and undo histories',
    async ({ app, instance, remoteClient, term }) => {
      const from = join(instance.work, 'source'),
        to = join(instance.work, 'destination');
      mkdirSync(from);
      mkdirSync(to);
      const a = join(from, 'notes.txt'),
        b = join(to, 'notes.txt');
      writeFileSync(a, 'source');
      writeFileSync(b, 'target');
      await newTerminalTab(app);
      await cdInTerminal(app, term, await terminalOfPane(term, 1), instance.work);
      const tree = await explorer(app);
      await openDocument(app, { plugin: 'files', kind: 'editor', path: b });
      await expect(lines(app)).toHaveText('target');
      await openDocument(app, { plugin: 'files', kind: 'editor', path: a });
      await expect(lines(app)).toHaveText('source');
      const child = await tearOff(remoteClient.desktop, app);
      await app.getByRole('tab', { name: /destination\/notes/ }).click();
      await expect(lines(app)).toHaveText('target');
      await expect(lines(child)).toHaveText('source');
      await edit(child, 'draft');
      const target = destination === 'clean' ? app : await tearOff(remoteClient.desktop, app);
      if (target !== app) await edit(target, 'reviewed');
      const row = (p: string) => tree.locator(`[role="treeitem"][data-path="${p}"]`);
      await expect(row(from)).toBeVisible();
      if ((await row(from).getAttribute('aria-expanded')) !== 'true') await row(from).click();
      await row(a).click({ button: 'right' });
      await app.getByRole('menuitem', { name: /^Cut\b/ }).click();
      await row(to).click({ button: 'right' });
      await app.getByRole('menuitem', { name: /^Paste\b/ }).click();
      await app.getByRole('dialog', { name: 'Replace or keep both?' }).getByRole('button', { name: 'Replace', exact: true }).click();
      if (target !== app) {
        const review = app.getByRole('dialog');
        await expect(review).toContainText(b);
        if (destination === 'edited again') await edit(target, 'later');
        await review.getByRole('button', { name: 'Don’t Save' }).click();
      }
      await expect.poll(() => existsSync(a)).toBe(false);
      await expect(lines(child)).toHaveText('sourcedraft');
      if (destination === 'edited again') {
        await expect(lines(target)).toHaveText('targetreviewedlater');
        expect(readFileSync(b, 'utf8')).toBe('source');
        for (const page of [target, child]) {
          await lines(page).click();
          await page.keyboard.press(mod + '+s');
          await expect(page.locator('[data-notice="conflict"]')).toBeVisible();
          await page.locator('[data-pane-close]').click();
          await page.getByRole('button', { name: 'Don’t Save' }).click();
          await expect.poll(() => page.isClosed()).toBe(true);
        }
        expect(readFileSync(b, 'utf8')).toBe('source');
        expect(existsSync(a)).toBe(false);
        return;
      }
      await expect(lines(target)).toHaveText('sourcedraft');
      await lines(target).click();
      await target.keyboard.press(mod + '+z');
      await expect(lines(child)).toHaveText('source');
      await target.keyboard.press(mod + '+Shift+z');
      await expect(lines(child)).toHaveText('sourcedraft');
      await lines(child).click();
      await child.keyboard.press(mod + '+s');
      await expect.poll(() => readFileSync(b, 'utf8')).toBe('sourcedraft');
      expect(existsSync(a)).toBe(false);
      await child.locator('[data-pane-close]').click();
      await expect.poll(() => child.isClosed()).toBe(true);
      if (target !== app) {
        await target.locator('[data-pane-close]').click();
        await expect.poll(() => target.isClosed()).toBe(true);
      }
    },
  );
}

test('a confirmed close restores a later editor revision in its original window', async ({ app, instance, remoteClient, term }) => {
  const path = join(instance.work, 'race.txt');
  writeFileSync(path, 'start');
  const view = { plugin: 'files', kind: 'editor', path, preview: false };
  await openDocument(app, view);
  await expect(lines(app)).toHaveText('start');
  const child = await tearOff(remoteClient.desktop, app);
  await expect(lines(child)).toHaveText('start');
  await edit(child, 'reviewed');
  const resume = await pauseLayoutWrite(app, 'reply');
  try {
    await child.locator('[data-pane-close]').click();
    await child.getByRole('button', { name: 'Don’t Save' }).click();
    await expect.poll(async () => JSON.stringify(await term.layout())).not.toContain('race.txt');
    expect(child.isClosed()).toBe(false);
    await openDocument(app, view);
    await expect(lines(app)).toHaveText('startreviewed');
    await edit(app, 'later');
  } finally {
    await resume();
  }
  const held = child.locator('.pane[data-pane^="held:"]');
  await expect(held).toBeVisible();
  await expect(lines(child)).toHaveText('startreviewedlater');
  expect(readFileSync(path, 'utf8')).toBe('start');
  await lines(child).click();
  await child.keyboard.press(mod + '+s');
  await expect.poll(() => readFileSync(path, 'utf8')).toBe('startreviewedlater');
  await held.locator('[data-pane-close]').click();
  await expect.poll(() => child.isClosed()).toBe(true);
  await expect(lines(app)).toHaveText('startreviewedlater');
});

for (const outcome of ['rejected', 'unknown'] as const) {
  test('the child keeps the reviewed draft when the close result is ' + outcome, async ({ app, term, instance, remoteClient }) => {
    const path = join(instance.work, 'pending.txt');
    writeFileSync(path, 'saved');
    await openDocument(app, { plugin: 'files', kind: 'editor', path, preview: false });
    await expect(lines(app)).toHaveText('saved');
    const child = await tearOff(remoteClient.desktop, app);
    await edit(child, 'draft');
    const resume = await pauseLayoutWrite(app, outcome === 'rejected' ? 'send' : 'reply');
    try {
      await child.locator('[data-pane-close]').click();
      await child.getByRole('button', { name: 'Don’t Save' }).click();
      await expect(lines(child)).toHaveCount(0);
      if (outcome === 'rejected') {
        const doc = await term.call<{ version: number; value: Layout }>('doc.get', { name: 'layout' });
        doc.value.workspaces![0].name = 'Concurrent edit';
        await term.call('doc.set', { name: 'layout', version: doc.version, value: doc.value });
      } else {
        await expect.poll(async () => JSON.stringify(await term.layout())).not.toContain(path);
      }
    } finally {
      await resume(outcome === 'unknown');
    }
    const held = child.locator('.pane[data-pane^="held:"]');
    await expect(held).toBeVisible();
    await expect(lines(child)).toHaveText('saveddraft');
    expect(JSON.stringify(await term.layout()).includes(path)).toBe(outcome === 'rejected');
    await edit(child, 'again');
    await child.keyboard.press(mod + '+s');
    await expect.poll(() => readFileSync(path, 'utf8')).toBe('saveddraftagain');
    await held.locator('[data-pane-close]').click();
    await expect.poll(() => child.isClosed()).toBe(true);
  });
}

test.describe('a disconnected paired desktop', () => {
  test.use({ appOptions: { isolated: true } });
  test('a partial layout and then a stopped hub leave the local draft editable and closable', async ({ app, instance, term }) => {
    const path = join(instance.work, 'offline.txt');
    writeFileSync(path, 'initial');
    await openDocument(app, { plugin: 'files', kind: 'editor', path, preview: false });
    await expect(lines(app)).toHaveText('initial');
    await edit(app, 'before');
    await expect.poll(async () => JSON.stringify(await term.layout())).toContain(path);
    const doc = await term.call<{ version: number; value: Layout }>('doc.get', { name: 'layout' });
    const partial = { ...doc.value, workspaces: [{ ...doc.value.workspaces![0], tabs: [{ id: 'opaque', root: { future: true } }] }] };
    await term.call('doc.set', { name: 'layout', version: doc.version, value: partial });
    const held = app.locator('.pane[data-pane^="held:"]');
    await expect(held).toBeVisible();
    await expect(lines(app)).toHaveText('initialbefore');
    await edit(app, 'partial');
    expect(await term.layout()).toEqual(partial);
    await instance.stopHub();
    await expect(app.locator('[data-status-conn].off')).toBeVisible();
    await expect(held).toBeVisible();
    await edit(app, 'offline');
    await expect(lines(app)).toHaveText('initialbeforepartialoffline');
    await held.locator('[data-pane-close]').click();
    await app.getByRole('button', { name: 'Don’t Save' }).click();
    await expect(held).toHaveCount(0);
    expect(readFileSync(path, 'utf8')).toBe('initial');
  });
});

test('a rejected layout write after rename cannot redirect the child save back to the old path', async ({
  app,
  instance,
  term,
  remoteClient,
}) => {
  const old = join(instance.work, 'before.txt'),
    dest = join(instance.work, 'after.txt');
  writeFileSync(old, 'start');
  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), instance.work);
  const tree = await explorer(app);
  const file = tree.getByRole('treeitem', { name: 'before.txt' });
  await file.dblclick();
  await expect(lines(app)).toHaveText('start');
  const child = await tearOff(remoteClient.desktop, app);
  await expect(lines(child)).toHaveText('start');
  await edit(child, 'draft');
  const resume = await pauseLayoutWrite(app, 'send');
  try {
    await file.click({ button: 'right' });
    await app.getByRole('menuitem', { name: /^Rename/ }).click();
    const field = tree.locator('input').first();
    await field.fill('after.txt');
    await field.press('Enter');
    await expect(child.locator('.pane-header')).toContainText('after.txt');
    const doc = await term.call<{ version: number; value: Layout }>('doc.get', { name: 'layout' });
    expect(JSON.stringify(doc.value)).toContain(old);
    doc.value.workspaces![0].name = 'Other layout';
    await term.call('doc.set', { name: 'layout', version: doc.version, value: doc.value });
  } finally {
    await resume();
  }
  await expect(app.getByRole('treeitem', { name: /Other layout/ }).first()).toBeVisible();
  await expect(lines(child)).toHaveText('startdraft');
  await expect(child.locator('.pane-header')).toContainText('after.txt');
  await lines(child).click();
  await child.keyboard.press(mod + '+s');
  await expect.poll(() => readFileSync(dest, 'utf8')).toBe('startdraft');
  expect(existsSync(old)).toBe(false);
  expect(JSON.stringify(await term.layout())).toContain(old);
  await child.locator('[data-pane-close]').click();
  await expect.poll(() => child.isClosed()).toBe(true);
});

test('a partial permanent delete discards only the draft of the file that was deleted', async ({ app, instance, remoteClient, term }) => {
  const folder = join(instance.work, 'folder'),
    spare = join(instance.work, 'moved');
  mkdirSync(folder);
  const a = join(instance.work, 'a.txt'),
    b = join(folder, 'b.txt');
  writeFileSync(a, 'first');
  writeFileSync(b, 'second');
  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), instance.work);
  const tree = await explorer(app);
  const open = async (path: string, content: string) => {
    await openDocument(app, { plugin: 'files', kind: 'editor', path });
    await expect(lines(app)).toHaveText(content);
    const child = await tearOff(remoteClient.desktop, app);
    await expect(lines(child)).toHaveText(content);
    await edit(child, 'draft');
    return child;
  };
  const first = await open(a, 'first'),
    second = await open(b, 'second');
  const row = (p: string) => tree.locator(`[role="treeitem"][data-path="${p}"]`);
  if ((await row(folder).getAttribute('aria-expanded')) !== 'true') await row(folder).click();
  await row(a).click();
  await row(b).click({ modifiers: [mod] });
  await expect(row(a)).toHaveAttribute('aria-selected', 'true');
  await expect(row(b)).toHaveAttribute('aria-selected', 'true');
  await row(a).click({ button: 'right' });
  await app.getByRole('menuitem', { name: /^Delete Permanently/ }).click();
  const question = app.getByRole('dialog');
  await question.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(question).toContainText(a);
  await expect(question).toContainText(b);
  // A competing operation turns one parent into a file after review.
  // This fails on the node even when the tests run as root.
  renameSync(folder, spare);
  writeFileSync(folder, 'other');
  await question.getByRole('button', { name: 'Don’t Save' }).click();
  await expect.poll(() => existsSync(a)).toBe(false);
  await expect(first.locator('.files-dirty')).toHaveCount(0);
  await expect(lines(second)).toHaveText('seconddraft');
  await expect(second.locator('.files-dirty')).toBeVisible();
  expect(readFileSync(folder, 'utf8')).toBe('other');
  expect(readFileSync(join(spare, 'b.txt'), 'utf8')).toBe('second');
  await second.locator('[data-pane-close]').click();
  await second.getByRole('button', { name: 'Don’t Save' }).click();
  await expect.poll(() => second.isClosed()).toBe(true);
});
