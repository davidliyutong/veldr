import { expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { discard } from '#shared/lib/log.ts';
import { extended } from '#shared/testdata/extended.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { noDial, sshSpec } from '../testingMachines.ts';
import { Machines } from './manager.ts';
import { Registry } from './registry.ts';
import { loadSpecs, type Spec } from './spec.ts';

const file = () => join(tempDir('forget-'), 'machines.json');
const next = { id: 'box', target: 'new', label: 'new' };

function host(registry: Registry, forget: (id: string) => Promise<void>, specs: Spec[] = registry.specs()) {
  return new Machines({ specs, registry, dial: noDial, logger: discard, storage: { kind: 'persistent', forget } });
}

test('a deletion survives a crash without rejoining, and a manual or --ssh reuse waits for the same cleanup', async () => {
  const path = file();
  const before = Registry.open(path);
  before.put(sshSpec('absent'));
  before.delete('absent');
  before.delete('manual');
  expect(before.replace('cli', sshSpec('other'))).toBe(false);
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  saved.machines.push(sshSpec('manual', 'new', 'manual', false));
  writeFileSync(path, JSON.stringify(saved));
  const registry = Registry.open(path);
  const specs = loadSpecs(registry.specs(), [{ target: 'cli', enabled: false }], 'host');
  const gate = Promise.withResolvers<void>();
  const seen: string[] = [];
  const machines = host(
    registry,
    async (id) => {
      seen.push(id);
      await gate.promise;
    },
    specs,
  );
  const stop = new AbortController();
  const restored = Promise.withResolvers<void>();
  machines.subscribe({
    restored() {
      if (machines.get('cli') && machines.get('manual')) restored.resolve();
    },
  });
  const running = machines.run(stop.signal);
  try {
    expect(machines.list().map((m) => m.id)).toEqual(['local']);
    await expect(machines.add({ id: 'alias', target: 'cli', label: 'alias' })).rejects.toMatchObject({ code: 'machine_exists' });
    const joining = machines.add({ ...next, id: 'cli' });
    gate.resolve();
    await expect(joining).rejects.toMatchObject({ code: 'machine_exists' });
    await restored.promise;
    expect(seen.sort()).toEqual(['absent', 'cli', 'manual']);
    expect(Registry.open(path).pending()).toEqual([]);
    expect(machines.get('manual')?.target).toBe('new');
  } finally {
    stop.abort();
    await running;
  }
});

test('no durable registry or a failed compare-and-write preserves the live identity on delete and replace', async () => {
  const path = file();
  const registry = Registry.open(path);
  const box = sshSpec('box');
  registry.put(box);
  writeFileSync(path, '{"machines":[],"forgetting":[false]}');
  expect(() => Registry.open(path)).toThrow();
  for (const [r, code] of [
    [registry, 'machines_changed'],
    [Registry.memory(), 'machine_registry_unavailable'],
  ] as const) {
    let cleanups = 0;
    const machines = host(r, async () => {
      cleanups++;
    }, [box]);
    const original = machines.get('box');
    await expect(machines.remove('box')).rejects.toMatchObject({ code });
    expect(() => machines.replaceTarget('box', { ...next, id: 'new' })).toThrow(expect.objectContaining({ code }));
    expect(machines.get('box')).toBe(original);
    expect(r.pending()).toEqual([]);
    expect(cleanups).toBe(0);
  }
});

test('the old writer, live cleanup and durable worker must all finish before reusing an id', async () => {
  const path = file();
  const registry = Registry.open(path);
  registry.put(sshSpec('box'));
  const writer = Promise.withResolvers<void>();
  const live = Promise.withResolvers<void>();
  const durable = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const events: string[] = [];
  const machines = host(registry, async (id) => {
    events.push('disk ' + id);
    started.resolve();
    await durable.promise;
  });
  machines.subscribe({
    forget() {
      events.push('live');
      return live.promise;
    },
  });
  const old = machines.must('box');
  const writing = machines.write(old, (signal) => {
    signal.addEventListener('abort', () => events.push('abort'));
    return writer.promise;
  });
  const removing = machines.remove('box');
  const joining = machines.add(next);
  expect(Registry.open(path).pending()).toEqual(['box']);
  expect(() => machines.write(old, async () => {})).toThrow();
  expect(events).toEqual(['abort']);
  writer.resolve();
  await writing;
  live.resolve();
  await started.promise;
  expect(events).toEqual(['abort', 'live', 'disk box']);
  expect(machines.get('box')).toBeUndefined();
  durable.resolve();
  await removing;
  expect((await joining).target).toBe('new');
  expect(Registry.open(path).pending()).toEqual([]);
});

extended('reuse times out without passing a stalled cleanup or starting a second worker', async () => {
  const path = file();
  const registry = Registry.open(path);
  const exit = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  let workers = 0;
  const machines = new Machines({
    registry,
    specs: [sshSpec('box')],
    dial: noDial,
    logger: discard,
    removeWaitMs: 10,
    storage: {
      kind: 'persistent',
      async forget() {
        workers++;
        await exit.promise;
      },
    },
  });
  machines.subscribe({ forgotten: () => finished.resolve() });
  try {
    await machines.remove('box');
    await expect(machines.add(next)).rejects.toMatchObject({ code: 'machine_cleanup_pending' });
    expect(workers).toBe(1);
    expect(Registry.open(path).pending()).toEqual(['box']);
    expect(machines.get('box')).toBeUndefined();
  } finally {
    exit.resolve();
  }
  await finished.promise;
  expect((await machines.add(next)).target).toBe(next.target);
  expect(workers).toBe(1);
});

test('a failed cleanup never ages out, even for replacement of an ephemeral machine', async () => {
  const path = file();
  const registry = Registry.open(path);
  let fail = true;
  const machines = host(registry, async () => {
    if (fail) throw Error('read only');
  }, [sshSpec('box')]);
  const result = machines.replaceTarget('box', { id: 'other', target: 'live' });
  if (!result.replaced) throw Error('expected a new machine');
  await result.stopped;
  for (let i = 0; i < 6; i++) await expect(machines.add(next)).rejects.toMatchObject({ code: 'machine_cleanup_pending' });
  expect(Registry.open(path).pending()).toEqual(['box']);
  expect(Registry.open(path).specs()).toEqual([]);
  fail = false;
  await machines.add(next);
  expect(Registry.open(path).pending()).toEqual([]);
});
