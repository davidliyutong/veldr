// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { addToDraft, clearDrafts, draftOf, keepDraft, subscribeDraft } from '@workspace/conversation/drafts';

const chat = { id: 'chat-hand' };
afterEach(clearDrafts);

it('starts a draft or appends after a blank line without replacing local images', () => {
  addToDraft(chat.id, { text: 'first' });
  expect(draftOf(chat).text).toBe('first');
  const image = { id: 'pic', name: 'sample.png', mimeType: 'image/png', size: 3, data: 'AAAA' };
  keepDraft(chat, { ...draftOf(chat), text: 'mine\n', attachments: [image] });
  const heard = vi.fn();
  const off = subscribeDraft(chat.id, heard);
  addToDraft(chat.id, { text: 'context' });
  off();
  expect(heard).toHaveBeenCalledWith({
    kind: 'edit',
    preserveImages: true,
    draft: expect.objectContaining({ text: 'mine\n\ncontext', attachments: [image] }),
  });
});

it('adds files once and ignores empty hand-offs', () => {
  const file = { path: '/a', label: 'a' };
  const files = [file, { path: '/d', label: 'd', isDir: true }];
  addToDraft(chat.id, { files });
  addToDraft(chat.id, { text: '  ', files: [file] });
  expect(draftOf(chat)).toMatchObject({ text: '', attachedFiles: files });
  addToDraft('', { text: 'nowhere' });
  addToDraft('empty', {});
  expect(draftOf({ id: 'empty' }).text).toBe('');
});
