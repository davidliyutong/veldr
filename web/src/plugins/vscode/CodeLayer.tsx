// VS Code panes: mounts isolated-origin native Electron `WebContentsView`
// instances via `NativeCodeFrame` with rAF sync, `[data-float]` occlusion,
// and `host().vscode.onFocus` focus reporting, plus what a pane's body says
// in its pane's header and the terminal header's buttons.

import { memo, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { EyeOff, FileDiff, GitGraph, Power, RotateCw } from 'lucide-react';
import { useStore } from '../../state/store';
import { terms, useTerms } from '../../state/terms';
import { registerPane } from '../../state/panes';
import { host } from '../../host';
import { nudgeNativeViews } from '../../lib/nativeViews';
import * as L from '../../workbench/layout';
import { t } from '../../i18n';
import { actions } from '../../actions';
import { detachedRecordForPane, isDetachedWindow, useDetachedTabs } from '../../workbench/detachedWindow';
import { EmptyState, IconButton, usePaneHeader, type ActionBarItem } from '../../ui';
import type { TerminalHeaderProps } from '../api';
import { commandLabel } from '../../commands/keymap';
import { isPluginOn } from '../registry';
import { openCode, openDiff, openGitGraph, reloadCode } from './actions';
import {
  focusFrame,
  forgetNativeFrames,
  frameKey,
  nativeViewFocused,
  nextFrames,
  setFrameCrashed,
  setNativeFocused,
  setStopped,
  showSlot,
  useFrames,
  type Frame,
} from './frames';
import { NativeCodeFrame } from './native';
import { CodeIcon, VSCODE_PLUGIN } from './view';
import './vscode.css';

type Machines = ReturnType<typeof useStore.getState>['machines'];
let usableOf: { machines?: Machines; list: string } = { list: '' };

/** The ids of the machines that can have VS Code (the hub lists them and
 * they are not disabled), one per line: worked out again only when the
 * machines change, not on every change of the store. */
function usableMachines(s: { machines: Machines }): string {
  if (s.machines !== usableOf.machines) {
    const list = Object.values(s.machines)
      .filter((x) => x.status !== 'disabled')
      .map((x) => x.id)
      .sort()
      .join('\n');
    usableOf = { machines: s.machines, list };
  }
  return usableOf.list;
}

type Layouts = ReturnType<typeof useTerms.getState>['machines'];
let viewsOf: { machines?: Layouts; list: string } = { list: '' };

/** The VS Code views of every layout read, as machine|id, one per line, and
 * the machines whose layout was read, as machine|: worked out again only
 * when a layout changes. */
function codeViewsOfLayouts(s: { machines: Layouts }): string {
  const changed =
    !viewsOf.machines ||
    Object.keys(s.machines).length !== Object.keys(viewsOf.machines).length ||
    Object.entries(s.machines).some(([m, mt]) => viewsOf.machines![m]?.layout !== mt.layout);
  if (changed) {
    const out: string[] = [];
    for (const [m, mt] of Object.entries(s.machines)) {
      if (!mt.layout) continue;
      out.push(`${m}|`);
      for (const ws of mt.layout.workspaces) for (const v of L.codeViews(ws)) out.push(frameKey(m, v.view.id));
    }
    viewsOf = { machines: s.machines, list: out.sort().join('\n') };
  }
  return viewsOf.list;
}

/** Destroys all live native VS Code views owned by this window (hiding frames
 * detached into another window while the plugin remains enabled) and clears
 * frame state. */
export function destroyLiveFrames() {
  const cur = useFrames.getState().frames;
  const records = useDetachedTabs.getState().records;
  const det = isDetachedWindow();
  const keepDetached = !det && isPluginOn(VSCODE_PLUGIN);
  const v = host().vscode;
  for (const [k, fr] of Object.entries(cur)) {
    if (keepDetached && detachedRecordForPane(fr.m, L.codeKey(fr.id), records)) {
      v.place(k, null);
    } else {
      v.destroy(k);
    }
  }
  forgetNativeFrames({});
  useFrames.setState({ frames: {}, nativeFocused: undefined, crashed: {} });
}

/** Why a machine's VS Code panes show no VS Code: view only, the machine
 * disabled, or code-server stopped from this page (disabled-plugin panes are
 * handled generically by PluginPane). */
export type CodeOff = 'viewOnly' | 'disabled' | 'stopped';

export function useCodeOff(m: string): CodeOff | undefined {
  const viewOnly = useStore((s) => s.viewOnly);
  const disabled = useStore((s) => s.machines[m]?.status === 'disabled');
  const stopped = useFrames((s) => !!s.stopped[m]);
  return viewOnly ? 'viewOnly' : disabled ? 'disabled' : stopped ? 'stopped' : undefined;
}

/** The VS Code panes' layer: isolated native WebContentsView coordinator; once per page. */
export const CodeLayer = memo(function CodeLayer() {
  const frames = useFrames((s) => s.frames);
  const shown = useFrames((s) => s.shown);
  const stopped = useFrames((s) => s.stopped);
  const viewOnly = useStore((s) => s.viewOnly);
  const usableList = useStore(usableMachines);
  const viewsList = useTerms(codeViewsOfLayouts);
  const usable = useMemo(() => new Set(usableList ? usableList.split('\n') : []), [usableList]);
  const views = useMemo(() => new Set(viewsList ? viewsList.split('\n') : []), [viewsList]);
  const detachedRecords = useDetachedTabs((s) => s.records);
  const detachedWin = isDetachedWindow();

  useEffect(() => {
    // Disabled and removed machines have no code-server.
    const off = (m: string) => viewOnly || !usable.has(m) || !!stopped[m];
    const isDetached = (fr: Frame) => !detachedWin && !!detachedRecordForPane(fr.m, L.codeKey(fr.id), detachedRecords);
    // A view is alive while its machine's layout holds it and it has not moved
    // to a detached window; unknown while that layout is not read (away).
    const alive = (fr: Frame) => {
      if (isDetached(fr)) return false;
      return views.has(`${fr.m}|`) ? views.has(frameKey(fr.m, fr.id)) : undefined;
    };
    const s = useFrames.getState();
    const next = nextFrames(s.frames, s.shown, alive, off, Date.now());
    if (next !== s.frames) {
      const v = host().vscode;
      for (const [k, fr] of Object.entries(s.frames)) {
        if (k in next) continue;
        if (isDetached(fr) && !off(fr.m)) {
          // Moved to a detached window: hide without destroying so it
          // reparents cleanly without reloading.
          v.place(k, null);
        } else {
          v.destroy(k);
        }
      }
      forgetNativeFrames(next);
      useFrames.setState({ frames: next });
    }
  }, [shown, stopped, viewOnly, usable, views, detachedRecords, detachedWin]);

  // With the plugin turned off or unmounted, destroy live native views and clear state.
  useEffect(() => destroyLiveFrames, []);

  // Subscribe to main-process focus & crash events so bridge window matching
  // works and renderer crashes show a recovery prompt instead of a white screen.
  useEffect(() => {
    const v = host().vscode;
    const offFocus = v.onFocus((ev) => {
      nativeViewFocused(ev.viewId);
    });
    const offCrash =
      v.onCrash?.((ev) => {
        const detail =
          ev.description ||
          (ev.exitCode !== undefined
            ? `${ev.reason} (exit ${ev.exitCode})`
            : ev.errorCode !== undefined
              ? `${ev.reason} (${ev.errorCode})`
              : ev.reason);
        setFrameCrashed(ev.viewId, { reason: ev.reason, detail });
      }) ?? (() => {});
    const onHostFocus = () => setNativeFocused(undefined);
    window.addEventListener('focus', onHostFocus);
    return () => {
      offFocus();
      offCrash();
      window.removeEventListener('focus', onHostFocus);
    };
  }, []);

  return (
    <div className="code-layer">
      {Object.entries(frames).map(([k, fr]) => (
        <NativeCodeFrame key={k} k={k} frame={fr} />
      ))}
    </div>
  );
});

/** The body of a VS Code pane on screen: the layer places the pane's
 * window over it, or it says why there is none. Accepts both adapted
 * PluginView props (via PluginPane) and direct CodeView props (in tests).
 * Its header is the pane's (the generic one: its mark, its folder's name
 * and path), Reload VS Code among the pane's actions while it runs. */
export const CodeSlot = memo(function CodeSlot({ m, pane, view }: { m: string; pane: string; view: L.PluginView | L.CodeView }) {
  const ref = useRef<HTMLDivElement>(null);
  const off = useCodeOff(m);
  const k = frameKey(m, view.id);
  const crashed = useFrames((s) => s.crashed?.[k]);
  const folder = typeof view.folder === 'string' ? view.folder : '';
  const handleReload = () => {
    setFrameCrashed(k, undefined);
    reloadCode(m, view.id);
  };
  const actions: ActionBarItem[] = off
    ? []
    : [
        {
          id: 'code.reload',
          label: commandLabel('code.reload'),
          icon: RotateCw,
          command: 'code.reload',
          priority: 10,
          inMenu: true,
          onPress: handleReload,
        },
      ];
  usePaneHeader({ actions });
  useLayoutEffect(
    () => (off || crashed ? undefined : showSlot({ m, id: view.id, folder }, ref.current!)),
    [m, view.id, folder, off, crashed],
  );
  // The pane may have moved without changing its size.
  useLayoutEffect(() => {
    if (ref.current) nudgeNativeViews(ref.current.ownerDocument);
  });
  // Inside PluginPane, PaneViewDef.focus delegates focus to focusFrame(k);
  // keep direct registerPane only when CodeSlot is mounted standalone.
  useEffect(() => {
    if (ref.current?.closest('.plugin-pane')) return;
    return registerPane(m, pane, { focus: () => focusFrame(k) });
  }, [m, pane, k]);
  return (
    <div className="code-slot" ref={ref} data-frame={k}>
      {off ? (
        <CodeOffNote m={m} off={off} />
      ) : crashed ? (
        <div className="code-off" data-code-off="crashed">
          <EmptyState icon={<RotateCw />} action={{ label: t('command.code.reload'), onPress: handleReload }}>
            {t('code.crashed', { detail: crashed.detail || crashed.reason })}
          </EmptyState>
        </div>
      ) : null}
    </div>
  );
});

/** Terminal header action buttons contributed by VS Code (open folder, diff,
 * Git Graph): its commands' (their keys in their tooltips), on the
 * terminal of the header (code.*: CommandDef.targets). */
export function VscodeHeaderActions({ m, terminal }: TerminalHeaderProps) {
  const viewOnly = useStore((s) => s.viewOnly);
  if (viewOnly) return null;
  return (
    <>
      <IconButton
        icon={<CodeIcon />}
        label={t('command.code.open')}
        command="code.open"
        tabIndex={-1}
        onPress={() => void openCode(m, terms.directory(m, terminal))}
      />
      <IconButton
        icon={FileDiff}
        label={t('command.code.diff')}
        command="code.diff"
        tabIndex={-1}
        onPress={() => void openDiff(m, terms.directory(m, terminal), terminal)}
      />
      <IconButton
        icon={GitGraph}
        label={t('command.code.gitGraph')}
        command="code.gitGraph"
        tabIndex={-1}
        onPress={() => void openGitGraph(m, terms.directory(m, terminal), terminal)}
      />
      <span className="sep" />
    </>
  );
}

/** Why a pane has no VS Code, with the next step: start it again (stopped
 * from this page), enable the machine (disabled); a viewer has none to
 * take (no VS Code below operate: docs/features/05-vscode-panes.md). */
function CodeOffNote({ m, off }: { m: string; off: CodeOff }) {
  const label = useStore((s) => s.machines[m]?.label ?? m);
  return (
    <div className="code-off" data-code-off={off}>
      {off === 'stopped' ? (
        <EmptyState icon={<Power />} action={{ label: t('code.start'), onPress: () => setStopped(m, false) }}>
          {t('code.stopped', { machine: label })}
        </EmptyState>
      ) : off === 'disabled' ? (
        <EmptyState
          icon={<Power />}
          action={{ label: t('code.enableMachine', { machine: label }), onPress: () => void actions.setMachinesEnabled([m], true) }}
        >
          {t('code.machineDisabled', { machine: label })}
        </EmptyState>
      ) : (
        <EmptyState icon={<EyeOff />}>{t('code.viewOnly')}</EmptyState>
      )}
    </div>
  );
}
