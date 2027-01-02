// @state plugin-package-work | Settings package target (workspace or device) | access change or dismissal | retain pending review, source listing or failure across settings navigation | retire active uploads and scans on access change | Hub plugin package manager
// @state-input window-access | Identity changes retire active package uploads, source scans and reviews
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  readDependencyProblem,
  readPackagePlan,
  readPackagePreview,
  readPackageSnapshot,
  readPluginSources,
} from '@workspace/client-core/plugins';
import {
  packageRoutes,
  packageIssues,
  pluginZipLimit,
  type InstalledPackage,
  type DependencyProblem,
  type PackagePlan,
  type PackagePick,
  type PluginSource,
  type SourceRequest,
  type SourcePackage,
  type PackageChange,
  type PackageIssue,
  type PackagePreview,
  type PackageSnapshot,
} from '@workspace/hub-contract/plugins';
import { startVisiblePolling } from '@workspace/ui/scheduler';
import { useHubPlugins } from '../../core/hubPlugins';
import { pluginProcesses } from '../../host/desktop/extensions';
import { t } from '../../i18n';
import { request } from '../../lib/api';
import { bridgeTaskProgress, createWorkVisibility, toastUnhandledErrors, useWork, workOwner } from '../../plugin-host/workOwner';
import { captureWrite } from '../../state/writeContext';
import { useStore } from '../../state/store';

export type Target = 'workspace' | 'device';
export type Inventory = { snapshot: PackageSnapshot; desktop: Awaited<ReturnType<typeof pluginProcesses>> };
type Selection = {
  current: () => boolean;
  snapshot: PackageSnapshot;
};
export type Review = Selection &
  (
    | ({ action: 'install' | 'update'; pack: PackagePreview; plan: PackagePlan; previous?: InstalledPackage } & (
        { from: 'file'; bytes: ArrayBuffer } | { from: 'source'; source: string; location: string; also?: PackagePick[] }
      ))
    | { action: 'uninstall'; pack: InstalledPackage; others: InstalledPackage[] }
  );
type Issue = PackageIssue | 'read' | 'mismatch' | 'unknown';
type Operation =
  | { step: 'idle' }
  | { step: 'checking' | 'scanning' }
  | { step: 'failed'; issue: Issue; problem?: DependencyProblem }
  | { step: 'review' | 'warning'; review: Review }
  | { step: 'posting'; review: Review; warning: boolean };

interface PackageFailure {
  readonly issue: Issue;
  readonly problem?: DependencyProblem;
}

type PackageWorkValue =
  { readonly kind: 'sources' } | { readonly kind: 'review'; readonly review: Review } | { readonly kind: 'committed'; readonly id: string };

type RunningMeta =
  | { readonly step: 'scanning' }
  | { readonly step: 'checking' }
  | { readonly step: 'posting'; readonly review: Review; readonly warning: boolean };

class PackageWorkError extends Error {
  readonly issue: Issue;
  readonly problem?: DependencyProblem;
  constructor(issue: Issue, problem?: DependencyProblem) {
    super(issue);
    this.issue = issue;
    this.problem = problem;
  }
}

const idle = { step: 'idle' } as const;

function formatPackageFailure(err: PackageFailure): string {
  if (err.problem) {
    return t(`plugins.pack.problem.${err.problem.kind}`, {
      consumer: err.problem.consumer,
      plugin: err.problem.id,
      range: 'range' in err.problem ? err.problem.range : '',
    });
  }
  return t(`plugins.pack.error.${err.issue}`);
}

async function readFailure(response: Response, fallback: Issue): Promise<PackageWorkError> {
  if (response.status === 413) return new PackageWorkError('too_large');
  const json = await response.json().catch(() => null);
  return new PackageWorkError(packageIssues.find((code) => code === json?.error) ?? fallback, readDependencyProblem(json?.problem));
}

export function batchSize(review: Review) {
  if (review.action === 'uninstall') return review.others.length ? 1 + review.others.length : 0;
  return review.action === 'install' && review.from === 'source' && review.also ? 1 + review.plan.add.length : 0;
}

export function needsWarning(review: Review) {
  return review.action !== 'uninstall' && (!review.pack.signer || review.plan.add.some((p) => !p.signer));
}

function matches(target: Target, snapshot: PackageSnapshot) {
  const { document, local } = useHubPlugins.getState();
  if (target === 'device') return local?.bootId === snapshot.bootId;
  return (
    useStore.getState().connected &&
    document?.bootId === snapshot.bootId &&
    document.hubId === snapshot.hubId &&
    document.catalogRevision <= snapshot.catalogRevision
  );
}

export function installedSelection(pack: InstalledPackage) {
  return {
    id: pack.id,
    previous: pack.digest ?? null,
    pending: pack.pending === 'remove' ? ('remove' as const) : (pack.nextDigest ?? null),
  };
}

function approval(review: Review, confirmed: boolean): PackageChange {
  const { snapshot, pack, action } = review;
  const previous = action === 'uninstall' ? pack : review.previous;
  const base = {
    hubId: snapshot.hubId,
    bootId: snapshot.bootId,
    catalogRevision: snapshot.catalogRevision,
    ...(previous ? installedSelection(previous) : { id: pack.id, previous: null, pending: null }),
  };
  if (review.action === 'uninstall')
    return { ...base, action: 'uninstall', digest: null, also: review.others.length ? review.others.map(installedSelection) : undefined };
  return {
    ...base,
    action: review.action,
    digest: review.pack.digest,
    approval: review.plan.approval,
    ...(review.from === 'source' && { source: review.source, also: review.also }),
    ...(confirmed && { unsigned: review.plan.approval }),
  };
}

// ---- Module-level package work ownership (outlives Settings navigation / unmount) ----

export const packageWork = workOwner<Target, PackageWorkValue, PackageFailure>({
  formatError: (err) => (err instanceof PackageWorkError ? { issue: err.issue, problem: err.problem } : { issue: 'unknown' }),
});
export const packageVisibility = createWorkVisibility<Target>();

const runningMeta = new Map<Target, RunningMeta>();
const listings = new Map<Target, { readonly bootId: string; readonly items: PluginSource[] }>();
const listingListeners = new Set<() => void>();
const reloadListeners = new Map<Target, Set<() => void>>();

function notifyListings() {
  for (const fn of [...listingListeners]) if (listingListeners.has(fn)) fn();
}

function subscribeListings(fn: () => void) {
  listingListeners.add(fn);
  return () => {
    listingListeners.delete(fn);
  };
}

function subscribeReload(target: Target, fn: () => void) {
  let set = reloadListeners.get(target);
  if (!set) {
    set = new Set();
    reloadListeners.set(target, set);
  }
  set.add(fn);
  return () => {
    set?.delete(fn);
    if (set?.size === 0) reloadListeners.delete(target);
  };
}

function notifyReload(target: Target) {
  const set = reloadListeners.get(target);
  if (!set) return;
  for (const fn of [...set]) if (set.has(fn)) fn();
}

packageWork.onEvent((event) => {
  if (event.type === 'settled' || event.type === 'removed') {
    if (!packageWork.isRunning(event.key)) runningMeta.delete(event.key);
  }
});

toastUnhandledErrors(packageWork, packageVisibility, {
  format: (err) => formatPackageFailure(err),
});

bridgeTaskProgress(packageWork, packageVisibility, (target) => {
  const meta = runningMeta.get(target);
  if (!meta) return undefined;
  if (meta.step === 'posting') {
    return {
      id: 'package:' + target,
      title: t(`plugins.pack.${meta.review.action}`),
      detail: meta.review.pack.id,
      unit: 'items',
    };
  }
  if (meta.step === 'checking') {
    return {
      id: 'package:' + target,
      title: t('plugins.pack.checking'),
      unit: 'items',
    };
  }
  return {
    id: 'package:' + target,
    title: t('plugins.sources.scanning'),
    unit: 'items',
  };
});

function clearVolatileState() {
  runningMeta.clear();
  if (listings.size) {
    listings.clear();
    notifyListings();
  }
}

function bindLivePackageWork() {
  const ac = new AbortController();
  packageWork.bind(ac.signal, clearVolatileState);
  return ac;
}

bindLivePackageWork();

export function resetPackageWork(): void {
  packageWork.retire();
  clearVolatileState();
  bindLivePackageWork();
}

if (import.meta.env?.MODE === 'test') globalThis.registerRendererReset?.('state', resetPackageWork);

function querySources(
  target: Target,
  { snapshot }: Selection,
  input: SourceRequest | { action: 'plan'; also?: PackagePick[]; spec: Pick<PackagePreview, 'id' | 'version' | 'digest' | 'dependencies'> },
  signal: AbortSignal,
) {
  const { hubId, bootId, catalogRevision } = snapshot;
  return request(packageRoutes[target] + '/sources', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hubId, bootId, catalogRevision, request: input }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
  });
}

// Poll only while this page is visible. A catalog push or a completed
// transaction invalidates any read already in flight, including a slow peer.
function useInventory(target: Target, refresh: number) {
  const [data, setData] = useState<Inventory>();
  const [failed, setFailed] = useState(false);
  const connected = useStore((s) => s.connected);
  const boot = useHubPlugins((s) => (target === 'workspace' ? s.document?.bootId : s.local?.bootId));
  const revision = useHubPlugins((s) => (target === 'workspace' ? s.document?.revision : s.local?.revision));
  const ready = !!boot && (target === 'device' || connected);
  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    const stop = startVisiblePolling(
      4000,
      async () => {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]);
        try {
          const [response, desktop] = await Promise.all([
            request(packageRoutes[target], { cache: 'no-store', signal }),
            pluginProcesses().catch(() => null),
          ]);
          if (!response.ok) throw Error('unavailable');
          const snapshot = readPackageSnapshot(await response.json());
          signal.throwIfAborted();
          if (!matches(target, snapshot)) throw Error('changed');
          setData({ snapshot, desktop });
          setFailed(false);
        } catch (error) {
          if (!controller.signal.aborted) setFailed(true);
          throw error;
        }
      },
      { immediate: true },
    );
    return () => {
      stop();
      controller.abort();
    };
  }, [ready, target, boot, revision, refresh]);
  return { data: ready && data?.snapshot.bootId === boot ? data : undefined, failed: !ready || failed };
}

// The picker captures the exact target before leaving the window. Review
// immutable bytes locally and send them to the selected host only on approval.
export function usePackageManager(target: Target) {
  const [refresh, setRefresh] = useState(0);
  const { data, failed } = useInventory(target, refresh);
  const workState = useWork(packageWork, target, { visibility: packageVisibility });
  const listing = useSyncExternalStore(subscribeListings, () => listings.get(target));
  const [localOp, setLocalOp] = useState<
    { step: 'review' | 'warning'; review: Review } | { step: 'failed'; issue: Issue; problem?: DependencyProblem }
  >();
  const file = useRef<HTMLInputElement>(null);
  const picking = useRef<(Selection & { expected?: string }) | undefined>(undefined);

  useEffect(() => subscribeReload(target, () => setRefresh((n) => n + 1)), [target]);

  const reload = () => setRefresh((n) => n + 1);

  let operation: Operation = idle;
  if (workState?.kind === 'running') {
    const meta = runningMeta.get(target);
    operation = meta ?? { step: 'checking' };
  } else if (localOp) {
    operation = localOp;
  } else if (workState?.kind === 'failed') {
    operation = { step: 'failed', issue: workState.error.issue, problem: workState.error.problem };
  } else if (workState?.kind === 'done' && workState.value.kind === 'review') {
    operation = { step: 'review', review: workState.value.review };
  }

  const busy = operation.step === 'scanning' || operation.step === 'checking' || operation.step === 'posting';

  function select(): Selection | undefined {
    if (!data?.snapshot.canChange || busy || failed) return;
    const { snapshot } = data;
    const valid = captureWrite();
    return { snapshot, current: () => valid() && matches(target, snapshot) };
  }
  function pick(expected?: string) {
    const selection = select();
    if (!selection) return;
    picking.current = { ...selection, expected };
    file.current?.click();
  }
  function uninstall(pack: InstalledPackage, others: InstalledPackage[] = []) {
    const selection = select();
    if (!selection) return;
    packageWork.dismiss(target);
    setLocalOp({ step: 'review', review: { ...selection, action: 'uninstall', pack, others } });
  }

  async function sources(input: SourceRequest = { action: 'sources' }) {
    const selection = select();
    if (!selection || !selection.current() || packageWork.isRunning(target)) return false;
    setLocalOp(undefined);
    runningMeta.set(target, { step: 'scanning' });
    const settled = await packageWork.run(target, async ({ signal }) => {
      try {
        const response = await querySources(target, selection, input, signal);
        if (!response.ok) throw await readFailure(response, 'source');
        const items = readPluginSources(await response.json());
        signal.throwIfAborted();
        if (!selection.current()) throw new PackageWorkError('changed');
        listings.set(target, { bootId: selection.snapshot.bootId, items });
        notifyListings();
        return { kind: 'sources' };
      } catch (err) {
        if (err instanceof PackageWorkError) throw err;
        if (signal.aborted) throw err;
        throw new PackageWorkError('source');
      }
    });
    if (!settled) runningMeta.delete(target);
    return settled?.kind === 'done';
  }

  async function inspect(source: File | { pack: SourcePackage; location: string; also?: PackagePick[] }) {
    const fromSource = 'pack' in source;
    const selection = fromSource ? select() : picking.current;
    picking.current = undefined;
    if (!selection || busy || packageWork.isRunning(target)) return;
    const failLocal = (issue: Issue) => {
      packageWork.dismiss(target);
      setLocalOp({ step: 'failed', issue });
    };
    if (!selection.current()) return failLocal('changed');
    if (!fromSource && source.size > pluginZipLimit) return failLocal('too_large');
    setLocalOp(undefined);
    runningMeta.set(target, { step: 'checking' });
    const settled = await packageWork.run(target, async ({ signal }) => {
      try {
        let pack: PackagePreview;
        let input: { from: 'file'; bytes: ArrayBuffer } | { from: 'source'; source: string; location: string; also?: PackagePick[] };
        if (fromSource) {
          pack = source.pack;
          input = { from: 'source', source: source.pack.source, location: source.location, also: source.also };
        } else {
          const bytes = await source.arrayBuffer();
          signal.throwIfAborted();
          const response = await request(packageRoutes.inspect, {
            method: 'POST',
            headers: { 'Content-Type': 'application/zip' },
            body: bytes,
            signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
          });
          if (!response.ok) throw await readFailure(response, 'invalid');
          pack = readPackagePreview(await response.json());
          input = { from: 'file', bytes };
          if ('expected' in selection && selection.expected && selection.expected !== pack.id) throw new PackageWorkError('mismatch');
        }
        if (!selection.current()) throw new PackageWorkError('changed');
        const { id, version, digest, dependencies } = pack;
        const previous = selection.snapshot.plugins.find((p) => p.id === id);
        const also = input.from === 'source' ? input.also : undefined;
        if (also && previous) throw new PackageWorkError('changed');
        const signer = previous?.nextSigner ?? previous?.signer;
        if (signer && signer !== pack.signer && !(fromSource && (source.pack.source === 'registry' || source.pack.source === 'builtin')))
          throw new PackageWorkError('signer_changed');
        if (version === (previous?.nextVersion ?? previous?.version)) throw new PackageWorkError('version');
        // Only the version constraints go to a remote resolver before approval.
        let plan: PackagePlan = { add: [], approval: digest, disabled: [] };
        if (also || Object.keys(dependencies ?? {}).length || previous?.requiredBy?.length) {
          const result = await querySources(
            target,
            selection,
            { action: 'plan', also, spec: { id, version, digest, dependencies } },
            signal,
          );
          if (!result.ok) throw await readFailure(result, 'dependency');
          plan = readPackagePlan(await result.json());
        }
        signal.throwIfAborted();
        if (!selection.current()) throw new PackageWorkError('changed');
        return {
          kind: 'review',
          review: { ...selection, action: previous ? 'update' : 'install', pack, plan, previous, ...input },
        };
      } catch (err) {
        if (err instanceof PackageWorkError) throw err;
        if (signal.aborted) throw err;
        throw new PackageWorkError('read');
      }
    });
    if (!settled) runningMeta.delete(target);
  }

  async function confirm() {
    if (operation.step !== 'review' && operation.step !== 'warning') return;
    if (packageWork.isRunning(target)) return;
    const { review } = operation;
    if (!review.current()) {
      packageWork.dismiss(target);
      setLocalOp({ step: 'failed', issue: 'changed' });
      reload();
      return;
    }
    const warning = operation.step === 'warning';
    if (!warning && needsWarning(review)) {
      setLocalOp({ step: 'warning', review });
      return;
    }
    setLocalOp(undefined);
    runningMeta.set(target, { step: 'posting', review, warning });
    const settled = await packageWork.run(target, async ({ signal }) => {
      try {
        const response = await request(packageRoutes[target], {
          method: 'POST',
          headers: {
            'X-Plugin-Review': JSON.stringify(approval(review, warning)),
            ...('bytes' in review && { 'Content-Type': 'application/zip' }),
          },
          body: 'bytes' in review ? review.bytes : undefined,
          signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
        });
        if (!response.ok) throw await readFailure(response, 'unknown');
        if ((await response.json())?.ok !== true) throw new PackageWorkError('unknown');
        const n = batchSize(review);
        useStore
          .getState()
          .toast(
            n
              ? t(review.action === 'uninstall' ? 'plugins.market.removeDone' : 'plugins.market.done', { n })
              : t('plugins.pack.done', { id: review.pack.id }),
          );
        return { kind: 'committed', id: review.pack.id };
      } catch (err) {
        if (err instanceof PackageWorkError) throw err;
        if (signal.aborted) throw err;
        // The server may have committed. Reconcile by reading, never replaying.
        throw new PackageWorkError('unknown');
      } finally {
        notifyReload(target);
      }
    });
    if (!settled) runningMeta.delete(target);
  }

  return {
    target,
    data,
    failed,
    file,
    sources,
    listing: listing && listing.bootId === data?.snapshot.bootId ? listing.items : undefined,
    operation,
    busy,
    pick,
    inspect,
    uninstall,
    confirm,
    cancel: () => {
      setLocalOp(undefined);
      packageWork.dismiss(target);
    },
    reload,
  };
}
export type PackageManager = ReturnType<typeof usePackageManager>;
