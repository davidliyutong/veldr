// The sections plugins add to a workspace's form (PluginDef
// .workspaceDialogSections: the vault's presets), in the New Workspace and
// Edit Workspace dialogs: each section says whether what it holds can be
// saved and what to save once the workspace is (its handle); a section
// that crashes or goes releases its handle. A form asked for again (its
// key) starts over.

import { Suspense, useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { NewWorkspace } from '../dialog';
import type { PluginDef, WorkspaceDialogExtensionHandle, WorkspaceDialogSectionDef } from '../plugins/api';
import { recordPluginError } from '../plugins/platform';
import { useWorkspaceDialogSections } from '../plugins/registry';
import { t } from '../i18n';
import { PluginBoundary } from './PluginBoundary';

let nextFormId = 0;

interface Registered {
  pluginId: string;
  handle: WorkspaceDialogExtensionHandle;
}

type HandleFn = (key: string, pluginId: string, handle: WorkspaceDialogExtensionHandle) => void;

interface SlotProps {
  sectionKey: string;
  m: string;
  workspaceId?: string;
  viewOnly: boolean;
  onHandle: HandleFn;
  onRelease(key: string): void;
  onSubmit(): void;
  onCancel(): void;
}

function SectionInner({
  sectionKey,
  pluginId,
  component: Section,
  ...p
}: SlotProps & { pluginId: string; component: WorkspaceDialogSectionDef['component'] }) {
  const { onHandle, onRelease } = p;
  const onStateChange = useCallback(
    (handle: WorkspaceDialogExtensionHandle) => onHandle(sectionKey, pluginId, handle),
    [onHandle, sectionKey, pluginId],
  );
  // Its validity and commit go with it (also when PluginBoundary catches a
  // crash of its render and unmounts it).
  useLayoutEffect(() => () => onRelease(sectionKey), [onRelease, sectionKey]);
  return (
    <Section
      m={p.m}
      workspaceId={p.workspaceId}
      viewOnly={p.viewOnly}
      onStateChange={onStateChange}
      onSubmit={p.onSubmit}
      onCancel={p.onCancel}
    />
  );
}

function SectionSlot({ plugin, section, ...p }: SlotProps & { plugin: PluginDef; section: WorkspaceDialogSectionDef }) {
  const { onRelease, sectionKey } = p;
  useLayoutEffect(() => () => onRelease(sectionKey), [onRelease, sectionKey]);
  return (
    <PluginBoundary plugin={t(plugin.title)} pluginId={plugin.id} compact>
      <Suspense fallback={null}>
        <SectionInner {...p} pluginId={plugin.id} component={section.component} />
      </Suspense>
    </PluginBoundary>
  );
}

export interface WorkspaceSections {
  /** Every section can save what it holds. */
  valid: boolean;
  /** The sections, about machine m (and the workspace edited). */
  render(o: { m: string; workspaceId?: string; viewOnly: boolean; onSubmit(): void; onCancel(): void }): ReactNode;
  /** What the sections save once the workspace is made or saved; none when
   * none has anything to save. */
  commits(): NewWorkspace['commitExtensions'];
}

/** The plugins' sections of one workspace form; a new `key` (another
 * request) starts them over. */
export function useWorkspaceSections(key: unknown): WorkspaceSections {
  const sections = useWorkspaceDialogSections();
  const formId = useMemo(() => ++nextFormId, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const formRef = useRef(formId);
  formRef.current = formId;
  const handles = useRef(new Map<string, Registered>());
  const [valid, setValid] = useState(true);
  const mine = () => [...handles.current].filter(([k]) => k.startsWith(`${formRef.current}:`)).map(([, v]) => v);

  const sync = useCallback(() => setValid(mine().every((e) => e.handle.valid !== false)), []); // eslint-disable-line react-hooks/exhaustive-deps
  const onHandle = useCallback<HandleFn>(
    (k, pluginId, handle) => {
      handles.current.set(k, { pluginId, handle });
      sync();
    },
    [sync],
  );
  const onRelease = useCallback(
    (k: string) => {
      if (handles.current.delete(k)) sync();
    },
    [sync],
  );
  // Another request starts from its own sections' state.
  useLayoutEffect(() => sync(), [formId, sync]);

  return {
    valid,
    render: (o) =>
      sections.map(({ plugin, section }) => {
        const sectionKey = `${formId}:${plugin.id}:${section.id}`;
        return (
          <SectionSlot
            key={sectionKey}
            sectionKey={sectionKey}
            plugin={plugin}
            section={section}
            {...o}
            onHandle={onHandle}
            onRelease={onRelease}
          />
        );
      }),
    commits() {
      const list = mine().flatMap((e) =>
        typeof e.handle.commit === 'function' ? [{ pluginId: e.pluginId, commit: e.handle.commit }] : [],
      );
      if (!list.length) return undefined;
      return async (m: string, workspaceId: string) => {
        for (const { pluginId, commit } of list) {
          try {
            await commit(m, workspaceId);
          } catch (err) {
            console.warn(`plugin ${pluginId}: workspaceDialogSections.commit`, err);
            recordPluginError(pluginId, err, 'workspaceDialogSections.commit');
          }
        }
      };
    },
  };
}
