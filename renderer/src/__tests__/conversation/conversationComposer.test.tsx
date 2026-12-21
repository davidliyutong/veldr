// @vitest-environment jsdom
// Desktop host FilePicker integration in Composer (via app/desktopHosts).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createRef } from 'react';
import { withTestRoot } from '@test/teardown';
import '../../app/desktopHosts';
import { clearDrafts, Composer } from '@workspace/session-views/conversation/Composer';
import { NO_CAPABILITIES, type ContentBlock, type SourceEvent } from '@workspace/conversation/model';
import type { ChatSource } from '@workspace/conversation/source';
import { closeMenu, isItem, useMenu, type MenuItem } from '@workspace/ui/contextMenu';
import { t } from '../../i18n';

const ui = withTestRoot();

beforeEach(() => clearDrafts());
afterEach(() => {
  clearDrafts();
  useMenu.setState({ menu: undefined });
  vi.unstubAllGlobals();
});

const q = <E extends Element = HTMLElement>(sel: string) => document.body.querySelector<E>(sel);
const qa = <E extends Element = HTMLElement>(sel: string) => Array.from(document.body.querySelectorAll<E>(sel));
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
async function until(ready: () => unknown) {
  const deadline = Date.now() + 5000;
  while (!ready() && Date.now() < deadline) await settle();
  expect(ready()).toBeTruthy();
}

describe('Composer with desktop FilePicker host', () => {
  it('opens the desktop FilePicker from the + menu and attaches chosen files', async () => {
    const send = vi.fn(async (_content: ContentBlock[]) => {});
    const source: ChatSource = {
      id: 'desktop-picker',
      subscribe: (_fn: (e: SourceEvent) => void) => () => {},
      send,
      cancel: async () => {},
      respond: async () => {},
      answer: async () => {},
      setConfig: async () => {},
      cancelQueued: async () => {},
      compact: async () => {},
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ dir: { name: 'w' }, entries: [{ name: 'notes.md', is_dir: false, size: 12 }] }), { status: 200 }),
      ),
    );
    await ui.renderAsync(
      <Composer
        source={source}
        agent="claude"
        base={{ m: 'local', dir: '/w' }}
        chat={{ config: [], commands: [], capabilities: { ...NO_CAPABILITIES, images: false } }}
        viewOnly={false}
        working={false}
        state="ready"
        inputRef={createRef<HTMLTextAreaElement>()}
      />,
    );
    await act(async () => q<HTMLButtonElement>('[data-plus]')!.click());
    const pick = (useMenu.getState().menu?.entries ?? [])
      .filter(isItem)
      .find((e) => e.label === t('conversation.attach.filesItem')) as MenuItem;
    expect(pick).toBeDefined();
    await act(async () => {
      closeMenu(true);
      pick.run?.();
    });
    expect(q('.ui-popover.conv-file-picker-popover')).not.toBeNull();
    await until(() => q('.file-picker-row[data-path="/w/notes.md"]'));
    await act(async () => q<HTMLElement>('.file-picker-row[data-path="/w/notes.md"]')!.click());
    await act(async () => q<HTMLElement>('.file-picker-foot .primary')!.click());
    await settle();
    expect(qa('.conv-file-chip').map((c) => c.textContent)).toEqual(['notes.md']);
  });
});
