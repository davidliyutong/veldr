// @vitest-environment jsdom
//
// WorkingCopyRegistry ownership: only the latest mount of a pane can detach
// a shared document after a file move.

import { expect, it, vi } from 'vitest';
import { unsavedPanes } from '../../state/panes';
import { fileCopyUri, WorkingCopyRegistry } from '../../editor/workingCopy';

it('only the latest mount of a pane can detach a shared document after a move', async () => {
  const registry = new WorkingCopyRegistry();
  const spec = { m: 'm', uri: fileCopyUri('m', '/old'), path: '/old', name: 'old' };
  const pane = 'view:one';
  const cleanup = vi.fn();
  const save = vi.fn(async () => true);
  try {
    const old = registry.acquire(spec, pane, async () => false);
    registry.moveFilePrefix('m', '/old', '/new');
    const live = registry.acquire({ ...spec, path: '/new', uri: fileCopyUri('m', '/new') }, pane, save);
    expect(old.copy).toBe(live.copy);
    live.copy.updateContent({ dirty: true, hydrated: true });
    old.release({ keepIfDirty: false, detachedCleanup: cleanup });
    old.release({ detachedCleanup: cleanup });
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(live.copy.holderCount).toBe(1);
    expect(unsavedPanes('m', [pane])).toHaveLength(1);
    expect(await live.copy.save()).toBe(true);
    expect(save).toHaveBeenCalledOnce();
    live.release({ keepIfDirty: false });
    expect(live.copy.disposed).toBe(true);
    expect(unsavedPanes('m', [pane])).toEqual([]);
  } finally {
    registry.reset();
  }
});
