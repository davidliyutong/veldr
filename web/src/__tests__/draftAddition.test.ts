// @vitest-environment jsdom
//
// What is handed to a composer's draft from elsewhere (drafts.ts
// addToDraft, Hand to Agent): after the draft's own text with a blank line
// between, its files beside the draft's own once each, kept as the draft
// is, and told to a composer that shows it as a change that leaves its
// images alone.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_SLUG } from '../brand';
import { addToDraft, clearDrafts, draftOf, flushKeptDrafts, keepDraft, subscribeDraft } from '../conversation/composer/drafts';
import type { ChatSource } from '../conversation/source';

const ID = 'chat-hand';
const chat = { id: ID } as ChatSource;

beforeEach(() => clearDrafts());

describe('a draft handed to', () => {
  it('starts one, or follows the text there with a blank line', () => {
    addToDraft(ID, { text: 'first' });
    expect(draftOf(chat).text).toBe('first');
    keepDraft(chat, { ...draftOf(chat), text: 'mine\n' });
    addToDraft(ID, { text: 'context' });
    expect(draftOf(chat).text).toBe('mine\n\ncontext');
  });

  it('adds its files once each, and nothing for an empty hand-off', () => {
    addToDraft(ID, {
      files: [
        { path: '/a', label: 'a' },
        { path: '/d', label: 'd', isDir: true },
      ],
    });
    addToDraft(ID, { text: '  ', files: [{ path: '/a', label: 'a' }] });
    expect(draftOf(chat)).toEqual({
      text: '',
      attachments: [],
      attachedFiles: [
        { path: '/a', label: 'a' },
        { path: '/d', label: 'd', isDir: true },
      ],
      mentions: [],
    });
    addToDraft('', { text: 'nowhere' });
    addToDraft('empty', {});
    expect(draftOf({ id: 'empty' } as ChatSource).text).toBe('');
  });

  it('tells a composer that shows the draft, leaving its images', () => {
    const heard = vi.fn();
    const off = subscribeDraft(ID, heard);
    addToDraft(ID, { text: 'look' });
    expect(heard).toHaveBeenCalledWith(expect.objectContaining({ text: 'look' }), false, true);
    off();
  });

  it('is kept in the browser as an edited draft is', () => {
    addToDraft(ID, { text: 'kept' });
    flushKeptDrafts();
    expect(localStorage.getItem(`${APP_SLUG}.composerDrafts`)).toContain('kept');
  });
});
