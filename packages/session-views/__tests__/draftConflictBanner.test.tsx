// @vitest-environment jsdom
//
// Draft conflict banner copy when the underlying storage row is removed during an
// unresolved conflict (verifying both English and Chinese i18n copy and actions).

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { setLocale } from '@workspace/ui/kit';
import { t } from '@workspace/session-i18n';
import { emptyDraft, type DraftSyncState } from '@workspace/conversation/drafts';
import { ComposerBanners } from '../src/conversation/composer/ComposerBanners';

let root: Root | undefined;
let host: HTMLDivElement | undefined;

async function renderBanners(draftSync: DraftSyncState, onResolveDraftConflict = vi.fn()) {
  if (!host) {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  }
  await act(async () => {
    root!.render(
      <ComposerBanners
        agent="Claude"
        viewOnly={false}
        waiting={false}
        handedOff={false}
        unsure={false}
        draftSync={draftSync}
        draft={{ ...emptyDraft(), text: 'local edits' }}
        onResolveDraftConflict={onResolveDraftConflict}
        failed={undefined}
        onDismissFailed={vi.fn()}
      />,
    );
  });
  return host;
}

afterEach(async () => {
  if (root) {
    await act(async () => root!.unmount());
    root = undefined;
  }
  host?.remove();
  host = undefined;
  setLocale('en');
});

describe('ComposerBanners conflict storage-removed notice', () => {
  it.each(['en', 'zh-CN'] as const)(
    'indicates when the local draft is no longer in browser storage while in conflict (%s)',
    async (locale) => {
      setLocale(locale);
      const remote = {
        draft: { ...emptyDraft(), text: 'peer edits' },
        revision: 'rev-peer',
        source: 'window' as const,
        at: Date.now(),
      };
      const onResolve = vi.fn();

      // Normal conflict shows standard conflict copy without storage-removed flag.
      const el = await renderBanners({ kind: 'conflict', remote }, onResolve);
      const normalNotice = el.querySelector('[data-draft-sync="conflict"]')!;
      expect(normalNotice).not.toBeNull();
      expect(normalNotice.textContent).toContain(t('conversation.draft.conflict'));
      expect(normalNotice.hasAttribute('data-draft-storage-removed')).toBe(false);

      // Once storage row is deleted while in conflict, banner surfaces storage-removed copy and keeps actions.
      await renderBanners({ kind: 'conflict', remote, storageRemoved: true }, onResolve);
      const removedNotice = el.querySelector('[data-draft-sync="conflict"]')!;
      expect(removedNotice).not.toBeNull();
      expect(removedNotice.hasAttribute('data-draft-storage-removed')).toBe(true);
      expect(removedNotice.textContent).toContain(t('conversation.draft.conflictStorageRemoved'));
      expect(removedNotice.querySelector('[data-action="compare"]')).not.toBeNull();
      expect(removedNotice.querySelector('[data-action="mine"]')).not.toBeNull();
      expect(removedNotice.querySelector('[data-action="theirs"]')).not.toBeNull();
    },
  );
});
