import { useEffect, useRef, useState } from 'react';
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
        { from: 'file'; bytes: ArrayBuffer } | { from: 'source'; source: string; location: string }
      ))
    | { action: 'uninstall'; pack: InstalledPackage }
  );
type Issue = PackageIssue | 'read' | 'mismatch' | 'unknown';
type Operation =
  | { step: 'idle' }
  | { step: 'checking' | 'scanning' }
  | { step: 'failed'; issue: Issue; problem?: DependencyProblem }
  | { step: 'review' | 'warning'; review: Review }
  | { step: 'posting'; review: Review; warning: boolean };

const idle = { step: 'idle' } as const;

async function failure(response: Response, fallback: Issue): Promise<Operation> {
  if (response.status === 413) return { step: 'failed', issue: 'too_large' };
  const json = await response.json().catch(() => null);
  return {
    step: 'failed',
    issue: packageIssues.find((code) => code === json?.error) ?? fallback,
    problem: readDependencyProblem(json?.problem),
  };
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

function approval(review: Review, confirmed: boolean): PackageChange {
  const { snapshot, pack, action } = review;
  const previous = action === 'uninstall' ? pack : review.previous;
  const base = {
    hubId: snapshot.hubId,
    bootId: snapshot.bootId,
    catalogRevision: snapshot.catalogRevision,
    id: pack.id,
    previous: previous?.digest ?? null,
    pending: previous?.pending === 'remove' ? 'remove' : (previous?.nextDigest ?? null),
  };
  if (review.action === 'uninstall') return { ...base, action: 'uninstall', digest: null };
  return {
    ...base,
    action: review.action,
    digest: review.pack.digest,
    approval: review.plan.approval,
    ...(review.from === 'source' && { source: review.source }),
    ...(confirmed && { unsigned: review.plan.approval }),
  };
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
  const [operation, setOperation] = useState<Operation>(idle);
  const [listing, setListing] = useState<{ bootId: string; items: PluginSource[] }>();
  const file = useRef<HTMLInputElement>(null);
  const picking = useRef<(Selection & { expected?: string }) | undefined>(undefined);
  const lifetime = useRef<AbortController>(undefined);
  useEffect(() => {
    const owner = new AbortController();
    lifetime.current = owner;
    return () => owner.abort();
  }, []);
  const busy = operation.step === 'scanning' || operation.step === 'checking' || operation.step === 'posting';
  const reload = () => setRefresh((n) => n + 1);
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
  function uninstall(pack: InstalledPackage) {
    const selection = select();
    if (selection) setOperation({ step: 'review', review: { ...selection, action: 'uninstall', pack } });
  }
  function query(
    { snapshot }: Selection,
    input: SourceRequest | { action: 'plan'; spec: Pick<PackagePreview, 'id' | 'version' | 'digest' | 'dependencies'> },
    owner: AbortController,
  ) {
    const { hubId, bootId, catalogRevision } = snapshot;
    return request(packageRoutes[target] + '/sources', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hubId, bootId, catalogRevision, request: input }),
      signal: AbortSignal.any([owner.signal, AbortSignal.timeout(60_000)]),
    });
  }

  async function sources(input: SourceRequest = { action: 'sources' }) {
    const selection = select(),
      owner = lifetime.current;
    if (!selection || !owner || !selection.current()) return false;
    setOperation({ step: 'scanning' });
    try {
      const response = await query(selection, input, owner);
      if (!response.ok) {
        setOperation(await failure(response, 'source'));
        return false;
      }
      const items = readPluginSources(await response.json());
      owner.signal.throwIfAborted();
      if (!selection.current()) {
        setOperation({ step: 'failed', issue: 'changed' });
        return false;
      }
      setListing({ bootId: selection.snapshot.bootId, items });
      setOperation(idle);
      return true;
    } catch {
      if (!owner.signal.aborted) setOperation({ step: 'failed', issue: 'source' });
      return false;
    }
  }

  async function inspect(source: File | { pack: SourcePackage; location: string }) {
    const fromSource = 'pack' in source;
    const selection = fromSource ? select() : picking.current;
    picking.current = undefined;
    const owner = lifetime.current;
    if (!selection || !owner || busy) return;
    const fail = (issue: Issue) => setOperation({ step: 'failed', issue });
    if (!selection.current()) return fail('changed');
    setOperation({ step: 'checking' });
    try {
      let pack: PackagePreview;
      let input: { from: 'file'; bytes: ArrayBuffer } | { from: 'source'; source: string; location: string };
      if (fromSource) {
        pack = source.pack;
        input = { from: 'source', source: source.pack.source, location: source.location };
      } else {
        if (source.size > pluginZipLimit) return fail('too_large');
        const bytes = await source.arrayBuffer();
        owner.signal.throwIfAborted();
        const response = await request(packageRoutes.inspect, {
          method: 'POST',
          headers: { 'Content-Type': 'application/zip' },
          body: bytes,
          signal: AbortSignal.any([owner.signal, AbortSignal.timeout(30_000)]),
        });
        if (!response.ok) return setOperation(await failure(response, 'invalid'));
        pack = readPackagePreview(await response.json());
        input = { from: 'file', bytes };
        if ('expected' in selection && selection.expected && selection.expected !== pack.id) return fail('mismatch');
      }
      if (!selection.current()) return fail('changed');
      const { id, version, digest, dependencies } = pack;
      const previous = selection.snapshot.plugins.find((p) => p.id === id);
      const signer = previous?.nextSigner ?? previous?.signer;
      if (signer && signer !== pack.signer) return fail('signer_changed');
      if (version === (previous?.nextVersion ?? previous?.version)) return fail('version');
      // Only the version constraints go to a remote resolver before approval.
      let plan: PackagePlan = { add: [], approval: digest, disabled: [] };
      if (Object.keys(dependencies ?? {}).length || previous?.requiredBy?.length) {
        const result = await query(selection, { action: 'plan', spec: { id, version, digest, dependencies } }, owner);
        if (!result.ok) return setOperation(await failure(result, 'dependency'));
        plan = readPackagePlan(await result.json());
      }
      owner.signal.throwIfAborted();
      if (!selection.current()) return fail('changed');
      setOperation({ step: 'review', review: { ...selection, action: previous ? 'update' : 'install', pack, plan, previous, ...input } });
    } catch {
      if (!owner.signal.aborted) fail('read');
    }
  }
  async function confirm() {
    const owner = lifetime.current;
    if (!owner || (operation.step !== 'review' && operation.step !== 'warning')) return;
    const { review } = operation;
    if (!review.current()) {
      setOperation({ step: 'failed', issue: 'changed' });
      reload();
      return;
    }
    const warning = operation.step === 'warning';
    if (!warning && needsWarning(review)) {
      setOperation({ step: 'warning', review });
      return;
    }
    setOperation({ step: 'posting', review, warning });
    try {
      const response = await request(packageRoutes[target], {
        method: 'POST',
        headers: {
          'X-Plugin-Review': JSON.stringify(approval(review, warning)),
          ...('bytes' in review && { 'Content-Type': 'application/zip' }),
        },
        body: 'bytes' in review ? review.bytes : undefined,
        signal: AbortSignal.any([owner.signal, AbortSignal.timeout(90_000)]),
      });
      if (!response.ok) setOperation(await failure(response, 'unknown'));
      else if ((await response.json())?.ok === true) {
        setListing(undefined);
        setOperation(idle);
        if (!owner.signal.aborted) useStore.getState().toast(t('plugins.pack.done', { id: review.pack.id }));
      } else setOperation({ step: 'failed', issue: 'unknown' });
    } catch {
      // The server may have committed. Reconcile by reading, never replaying.
      if (!owner.signal.aborted) setOperation({ step: 'failed', issue: 'unknown' });
    } finally {
      if (!owner.signal.aborted) reload();
    }
  }
  return {
    target,
    data,
    failed,
    file,
    sources,
    listing: listing && listing.bootId === data?.snapshot.bootId ? listing.items : undefined,
    hideSources: () => setListing(undefined),
    operation,
    busy,
    pick,
    inspect,
    uninstall,
    confirm,
    cancel: () => setOperation(idle),
    reload,
  };
}
export type PackageManager = ReturnType<typeof usePackageManager>;
