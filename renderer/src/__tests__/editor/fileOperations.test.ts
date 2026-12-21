// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { answerConfirm } from '../answerDialog';
import { changeFiles, reserveSave } from '../../editor/fileOperations';
import { workingCopies, fileCopyUri } from '../../editor/workingCopy';
import { allUnsaved } from '../../state/panes';

function draft(path: string, repo?: string) {
  const uri = repo ? 'git-index://m/' + encodeURIComponent(repo) + '/' + path : fileCopyUri('m', path);
  const { copy } = workingCopies.acquire({ m: 'm', uri, path, repo, name: path }, 'view:' + path);
  copy.updateContent({ dirty: true, hydrated: true });
  return copy;
}
afterEach(() => workingCopies.reset());

it('orders an in-flight index write, an ancestor move, and a queued save across schemes, without blocking siblings', async () => {
  const index = draft('a', '/repo');
  const file = draft('/repo/a');
  const sibling = draft('/repo-2/a');
  const order: string[] = [];
  let finish!: () => void;
  const saving = reserveSave(
    index,
    '/repo/a',
    async () => {
      order.push('index');
      await new Promise<void>((r) => {
        finish = r;
      });
      return true;
    },
    false,
  );
  const moving = changeFiles('m', ['/repo'], ['/new'], async () => {
    order.push('move');
    workingCopies.relocate(file, fileCopyUri('m', '/new/a'), '/new/a');
  });
  const queued = reserveSave(
    file,
    file.path,
    async () => {
      order.push('stale');
      return true;
    },
    false,
  );
  expect(
    await reserveSave(
      sibling,
      sibling.path,
      async () => {
        order.push('sibling');
        return true;
      },
      false,
    ),
  ).toBe(true);
  expect(order).toEqual(['index', 'sibling']);
  finish();
  expect(await saving).toBe(true);
  await moving;
  expect(await queued).toBe(false);
  expect(order).toEqual(['index', 'sibling', 'move']);
  expect(file.path).toBe('/new/a');
});
it('releases only a successful, reviewed revision and retains a failed sibling, a later edit and a new target', async () => {
  const a = draft('/dir/a'),
    b = draft('/dir/b'),
    c = draft('/dir/c');
  const reviewed = c.revision;
  const operation = changeFiles('m', [], ['/dir'], async (change) => {
    c.updateContent({ dirty: true, hydrated: true });
    const late = draft('/dir/late');
    change.replaced('/dir/a');
    change.replaced('/dir/c');
    change.replaced('/dir/late');
    return late;
  });
  const question = await answerConfirm();
  expect(question.message).toContain('/dir/b');
  expect(question.message).toContain('/dir/c (draft revision ' + reviewed + ')');
  const late = await operation;
  expect(a.disposed).toBe(true);
  expect([b, c, late].every((copy) => copy?.dirty && !copy.disposed)).toBe(true);
  expect(allUnsaved()).toHaveLength(3);
});
it('does not infer success on error or cancellation and releases reservations in either case', async () => {
  const copy = draft('/file');
  const run = vi.fn(async () => {
    throw new Error('lost reply');
  });
  const cancelled = changeFiles('m', [], ['/file'], run);
  await answerConfirm(false);
  await cancelled;
  expect(run).not.toHaveBeenCalled();
  const failed = changeFiles('m', [], ['/file'], run);
  await answerConfirm();
  await expect(failed).rejects.toThrow('lost reply');
  expect(copy.dirty).toBe(true);
  expect(await reserveSave(copy, copy.path, async () => true, false)).toBe(true);
});
it('a repository move leaves its index draft available only for copying or discard', async () => {
  const index = draft('a', '/repo');
  index.raw = 'mine';
  workingCopies.markUnavailable('m', '/repo');
  const { guard } = allUnsaved()[0];
  expect(guard.unavailable?.()).toBe(true);
  expect(guard.content?.()).toBe('mine');
  expect(await guard.save()).toBe(false);
  guard.discard?.();
  expect(index.disposed).toBe(true);
});
