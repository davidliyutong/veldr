import { localExtension } from '@host/extensions';
import type { ExtHostBasket, MainThreadBasket, Mirror } from '../shared/contract.ts';

type Source = {
  current(): boolean;
  read(signal: AbortSignal): Promise<MainThreadBasket['read']['output']>;
};
const jobs = new Map<number, readonly Source[]>();
let nextJob = 0;

export const basketExtension = localExtension<ExtHostBasket, MainThreadBasket, Mirror>('basket', {
  async read({ job, index }, { signal }) {
    const source = jobs.get(job)?.[index];
    if (!source?.current() || signal.aborted) return { value: null };
    return { value: await source.read(signal) };
  },
  invalid({ job }) {
    const sources = jobs.get(job);
    if (!sources) throw Error('expired handoff');
    return { value: sources.flatMap((s, i) => (s.current() ? [] : [i])) };
  },
});

export async function assemble(
  sources: readonly Source[],
  labels: Pick<ExtHostBasket['assemble']['input'], 'cut' | 'stale' | 'gone'>,
  signal: AbortSignal,
) {
  const job = ++nextJob;
  const peer = await basketExtension.connect();
  jobs.set(job, sources);
  try {
    return (await peer.call('assemble', { ...labels, job, count: sources.length }, { signal })).value;
  } finally {
    jobs.delete(job);
  }
}
