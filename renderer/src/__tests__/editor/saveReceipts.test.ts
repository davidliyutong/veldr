// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { saveReceipts, type Observation, type Submission } from '../../editor/saveReceipts';
import { fileCopyUri, workingCopies } from '../../editor/workingCopy';
import { useStore } from '../../state/store';
import { machineState, readyMachine, settle } from '@test/hub';

class FakeModel {
  version = 1;
  disposed = false;
  private listeners: Array<() => void> = [];
  constructor(public value = '') {}
  getValue() {
    return this.value;
  }
  setValue(v: string) {
    this.value = v;
    this.version++;
    this.listeners.forEach((l) => l());
  }
  getAlternativeVersionId() {
    return this.version;
  }
  onDidChangeContent(l: () => void) {
    this.listeners.push(l);
    return {
      dispose: () => {
        this.listeners = this.listeners.filter((x) => x !== l);
      },
    };
  }
  dispose() {
    this.disposed = true;
  }
}

beforeEach(() => {
  workingCopies.reset();
  useStore.setState({ connected: true, machines: { m: readyMachine('m') }, order: ['m'] });
});

afterEach(() => {
  workingCopies.reset();
  useStore.setState({ connected: false, machines: {}, order: [] });
  vi.restoreAllMocks();
});

describe('saveReceipts detached recovery', () => {
  it('auto-verifies a pending submission on reconnect for a dirty detached WorkingCopy with holderCount === 0', async () => {
    const observe = vi.fn(async (): Promise<Observation<{ text: string; size: number; mtime: number }>> => ({
      kind: 'match',
      text: 'saved text',
      size: 10,
      mtime: 2000,
    }));
    const accept = vi.fn((copy, p: Submission, result: { text: string; size: number; mtime: number }) => {
      copy.markSaved({
        raw: result.text,
        savedAt: p.at,
        fileVersion: { size: result.size, mtime: result.mtime },
      });
    });
    const receipts = saveReceipts(observe, accept);

    const uri = fileCopyUri('m', '/app/a.ts');
    const { copy, release } = workingCopies.acquire({ uri, m: 'm', path: '/app/a.ts', name: 'a.ts' }, 'view:e1');
    const model = new FakeModel('old');
    copy.attachModel(model);
    copy.markLoaded({ raw: 'old', fileVersion: { size: 3, mtime: 1000 }, savedAt: model.getAlternativeVersionId() });
    model.setValue('saved text');
    expect(copy.dirty).toBe(true);

    const claim = receipts.claim(copy, 'm', '/app/a.ts')!;
    receipts.remember(copy, {
      m: 'm',
      path: '/app/a.ts',
      at: model.getAlternativeVersionId(),
      size: 10,
      hash: 'deadbeef',
      current: claim.current,
    });
    // Disconnect while the save is unconfirmed, then unmount the editor (holderCount drops to 0 while dirty).
    useStore.setState({ connected: false, machines: { m: machineState('m', { status: 'error' }) } });
    claim.release();
    release();
    expect(copy.holderCount).toBe(0);
    expect(copy.dirty).toBe(true);
    expect(copy.disposed).toBe(false);

    // Reconnect: detached dirty copy must auto-verify and accept without waiting for a remount.
    useStore.setState({ connected: true, machines: { m: readyMachine('m') } });
    await settle();

    expect(observe).toHaveBeenCalledTimes(1);
    expect(accept).toHaveBeenCalledTimes(1);
    expect(copy.dirty).toBe(false);
    expect(copy.disposed).toBe(true);
  });

  it('keeps a detached dirty copy intact when reconnect verification reports different or unknown', async () => {
    let outcome: Observation<{ text: string }> = { kind: 'different' };
    const observe = vi.fn(async () => outcome);
    const accept = vi.fn();
    const receipts = saveReceipts(observe, accept);

    const uri = fileCopyUri('m', '/app/b.ts');
    const { copy, release } = workingCopies.acquire({ uri, m: 'm', path: '/app/b.ts', name: 'b.ts' }, 'view:e2');
    const model = new FakeModel('v1');
    copy.attachModel(model);
    copy.markLoaded({ raw: 'v1', fileVersion: { size: 2, mtime: 1000 }, savedAt: model.getAlternativeVersionId() });
    model.setValue('v2');

    const claim = receipts.claim(copy, 'm', '/app/b.ts')!;
    receipts.remember(copy, {
      m: 'm',
      path: '/app/b.ts',
      at: model.getAlternativeVersionId(),
      size: 2,
      hash: 'cafebabe',
      current: claim.current,
    });
    useStore.setState({ connected: false });
    claim.release();
    release();
    expect(copy.holderCount).toBe(0);

    useStore.setState({ connected: true, machines: { m: readyMachine('m') } });
    await settle();
    expect(observe).toHaveBeenCalledTimes(1);
    expect(accept).not.toHaveBeenCalled();
    expect(copy.dirty).toBe(true);
    expect(copy.disposed).toBe(false);

    // Disposing the copy stops further reconnect verification.
    outcome = { kind: 'unknown' };
    workingCopies.retire(copy);
    useStore.setState({ connected: false });
    useStore.setState({ connected: true, machines: { m: readyMachine('m') } });
    await settle();
    expect(observe).toHaveBeenCalledTimes(1);
  });
});
