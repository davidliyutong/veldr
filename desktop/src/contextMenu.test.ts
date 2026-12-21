import test from 'node:test';
import assert from 'node:assert/strict';
import { appWindowMenu, browserViewMenu, isWebAddress, type ContextEntry, type ContextParams } from './contextMenu';
import { shellEn } from '@workspace/desktop-contract/shell.en';
import { shellZhCN } from '@workspace/desktop-contract/shell.zh-CN';

const none = { canUndo: false, canRedo: false, canCut: false, canCopy: false, canPaste: false, canSelectAll: false };
const params = (p: Partial<ContextParams> = {}): ContextParams => ({
  x: 10,
  y: 20,
  linkURL: '',
  srcURL: '',
  mediaType: 'none',
  hasImageContents: false,
  isEditable: false,
  selectionText: '',
  editFlags: none,
  ...p,
});
const names = (entries: ContextEntry[]) => entries.map((e) => (e === 'sep' ? '-' : (e.action ?? e.role)));

test("a web page's menu: navigation on the page, the link, the image, editing, Inspect", () => {
  assert.deepEqual(names(browserViewMenu(params(), { canGoBack: true, canGoForward: false })), [
    'back',
    'forward',
    'reload',
    '-',
    'inspect',
  ]);
  const nav = browserViewMenu(params(), { canGoBack: true, canGoForward: false });
  assert.equal((nav[1] as { enabled?: boolean }).enabled, false, 'Forward greyed out with nothing ahead');
  assert.deepEqual(
    names(browserViewMenu(params({ linkURL: 'https://example.com/a', selectionText: 'a' }), { canGoBack: false, canGoForward: false })),
    ['openLinkExternal', 'copyLink', '-', 'copy', '-', 'inspect'],
  );
  assert.deepEqual(
    names(
      browserViewMenu(params({ mediaType: 'image', hasImageContents: true, srcURL: 'data:image/png;base64,AA' }), {
        canGoBack: false,
        canGoForward: false,
      }),
    ),
    ['copyImage', '-', 'inspect'],
    'a data: image offers no address to copy',
  );
  assert.deepEqual(
    names(browserViewMenu(params({ isEditable: true, editFlags: { ...none, canPaste: true } }), { canGoBack: false, canGoForward: false })),
    ['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll', '-', 'inspect'],
  );
  // A javascript: or file: link is not offered to copy or open.
  assert.deepEqual(names(browserViewMenu(params({ linkURL: 'javascript:alert(1)' }), { canGoBack: false, canGoForward: false })), [
    'back',
    'forward',
    'reload',
    '-',
    'inspect',
  ]);
  assert.equal(isWebAddress('file:///etc/passwd'), false);
});

test("an app window's menu only where the page drew none, Inspect only in development", () => {
  assert.deepEqual(appWindowMenu(params(), { inspect: false }), [], 'nothing to offer: no menu');
  assert.deepEqual(names(appWindowMenu(params({ selectionText: 'x' }), { inspect: false })), ['copy']);
  assert.deepEqual(names(appWindowMenu(params(), { inspect: true })), ['inspect']);
  assert.deepEqual(
    names(appWindowMenu(params({ mediaType: 'image', hasImageContents: true, srcURL: 'https://h/i.png' }), { inspect: false })),
    ['copyImage', 'copyImageAddress'],
  );
});

test('every label of the menus is a shell message in both languages', () => {
  const all = [
    ...browserViewMenu(
      params({ linkURL: 'https://e/', mediaType: 'image', hasImageContents: true, srcURL: 'https://e/i', isEditable: true }),
      {
        canGoBack: true,
        canGoForward: true,
      },
    ),
    ...browserViewMenu(params(), { canGoBack: true, canGoForward: true }),
  ];
  for (const e of all) {
    if (e === 'sep') continue;
    assert.ok(shellEn[e.key], e.key);
    assert.ok(shellZhCN[e.key], e.key);
  }
});
