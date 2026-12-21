// @vitest-environment jsdom
//
// WorkingCopyRegistry ownership: only the latest mount of a pane can detach
// a shared document after a file move.

import { expect, it, vi } from 'vitest';
import { documentGuard } from '../../state/panes';
import { fileCopyUri, WorkingCopyRegistry } from '../../editor/workingCopy';

it('only the latest mount of a pane can detach a shared document after a move', async () => {
  const registry = new WorkingCopyRegistry();
  const spec = { m: 'm', uri: fileCopyUri('m', '/old'), path: '/old', name: 'old' };
  const pane = 'view:one';
  const cleanup = vi.fn();
  const save = vi.fn(async () => true);
  try {
    const old = registry.acquire(spec, pane);
    registry.relocate(old.copy, fileCopyUri('m', '/new'), '/new');
    registry.registerSave('file', save);
    const live = registry.acquire({ ...spec, name: 'new', path: '/new', uri: fileCopyUri('m', '/new') }, pane);
    expect(old.copy).toBe(live.copy);
    live.copy.updateContent({ dirty: true, hydrated: true });
    old.release({ detachedCleanup: cleanup });
    old.release({ detachedCleanup: cleanup });
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(live.copy.holderCount).toBe(1);
    expect(documentGuard(live.copy.uri)?.name).toBe('new');
    expect(await live.copy.save()).toBe(true);
    expect(save).toHaveBeenCalledOnce();
    live.release();
    expect(live.copy.disposed).toBe(false);
    registry.retire(live.copy);
    expect(live.copy.disposed).toBe(true);
    expect(documentGuard(live.copy.uri)).toBeUndefined();
  } finally {
    registry.reset();
  }
});
