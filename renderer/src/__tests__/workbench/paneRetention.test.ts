// @vitest-environment jsdom
// Records kept in this browser by machine and pane (state/paneRetention.ts):
// only a complete machine list proves a machine removed, a record goes with
// it only while followed, and what the records cannot read stays as it is.
import { expect, it } from 'vitest';
import { storage } from '@workspace/client-core/brand';
import { paneRecords } from '../../state/paneRetention';
import { useStore } from '../../state/store';
import { readyMachine } from '../fakeTerms';

const records = () => paneRecords('test.records', (v): v is string => typeof v === 'string');

it('forgets the records of a removed machine only on a complete list, and only while followed', () => {
  const kept = records();
  useStore.setState({ machines: {}, order: [], machinesLoaded: false });
  kept.set('gone', 'p1', 'kept');
  let off = kept.follow();
  // Machines arriving one by one do not prove the others gone.
  useStore.getState().upsertMachine(readyMachine('m'));
  expect(kept.get('gone', 'p1')).toBe('kept');
  off();
  useStore.getState().setMachines([]);
  expect(kept.get('gone', 'p1')).toBe('kept');
  // Followed again: a complete list, even an empty one, proves it.
  off = kept.follow();
  expect(kept.get('gone', 'p1')).toBeUndefined();
  useStore.getState().setMachines([readyMachine('m')]);
  kept.set('m', 'p1', 'kept');
  useStore.getState().setMachines([]);
  expect(kept.get('m', 'p1')).toBeUndefined();
  off();
});

it('leaves what it cannot read, and rows it does not know, as they are', () => {
  const kept = records();
  useStore.setState({ machines: {}, order: [], machinesLoaded: true });
  for (const raw of ['{', 'null', '[]', JSON.stringify({ version: 2, records: {} })]) {
    storage.set('test.records', raw);
    expect(kept.set('m', 'p1', 'x')).toBe(false);
    expect(storage.get('test.records')).toBe(raw);
  }
  // A complete, empty machine list: only the rows it knows would go.
  const foreign = JSON.stringify({ 'gone\np1': 42, opaque: 'x' });
  storage.set('test.records', foreign);
  kept.follow()();
  expect(storage.get('test.records')).toBe(foreign);
});
