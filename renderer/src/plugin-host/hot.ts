// Only editor-supplied Vite updates pass through this module. A view
// commits on first mount. A failed trial can restore just its own slot.
import { Component, createElement, type ComponentProps, type ComponentType } from 'react';
import type { EditorPreview } from '../editor/preview';
import type { CommandDef, PanelDef, PaneViewDef, PluginDef } from './api';
import { currentPlugin, pluginOn, isPluginPending, publishDefinition } from './catalog';
import { pluginHost } from './platform';

// Only the last successful raw definitions survive a series of edits.
// Keeping a previous wrapper here would retain its entire update history.
const paneMetadata = import.meta.env.DEV ? new WeakMap<PaneViewDef, PaneViewDef>() : undefined;
const acceptedBodies = import.meta.env.DEV ? new WeakMap<object, object>() : undefined;
const acceptedHandlers = import.meta.env.DEV ? new WeakMap<CommandDef['run'], CommandDef['run']>() : undefined;
const publishedFrom = import.meta.env.DEV ? new WeakMap<PluginDef, PluginDef>() : undefined;

function publishUpdate(owner: PluginDef, next: PluginDef, notify?: (owner: PluginDef) => void) {
  const stub = publishedFrom?.get(owner);
  if (stub) publishedFrom!.set(next, stub);
  return publishDefinition(owner, next, notify);
}

export function resetEdits(owner: PluginDef) {
  publishedFrom?.delete(owner);
  stagedEdits?.delete(owner);
}

export function applyStagedEdits(stub: PluginDef, next: PluginDef) {
  const edit = stagedEdits?.get(stub);
  stagedEdits?.delete(stub);
  const real = edit ? editedBuiltin(next, edit) : next;
  publishedFrom?.set(real, stub);
  return real;
}

export const paneSource = (pane: PaneViewDef) => paneMetadata?.get(pane) ?? pane;

interface BuiltinEdits {
  component?: PanelDef['component'];
  handlers?: Map<string, CommandDef['run']>;
}

// While the generated loader awaits an import, Vite may already have
// accepted a newer module. Keep only the latest valid edit of each kind.
// The host discards these on retirement just like the lazy message buffer.
const stagedEdits = import.meta.env.DEV ? new WeakMap<PluginDef, BuiltinEdits>() : undefined;

/** Only the generated stub that published this definition may edit it.
 * Command modules are independent of panel modules. An edit to the former
 * must survive a failed first render of the latter, in either update order. */
export function updateBuiltin(stub: PluginDef, change: { component: unknown } | { commands: unknown }) {
  if (!stagedEdits) return;
  const current = currentPlugin(stub.id);
  if (!current || !pluginOn(current)) return;
  const loading = current === stub;
  if (loading ? pluginHost.getState(stub.id) !== 'activating' : publishedFrom?.get(current) !== stub) return;
  const edit: BuiltinEdits = {};
  if ('commands' in change) {
    const handlers = change.commands;
    if (!handlers || typeof handlers !== 'object' || !stub.commands) return;
    edit.handlers = new Map();
    for (const id of Object.keys(stub.commands)) {
      const local = id.slice(stub.id.length + 1);
      const run = Object.getOwnPropertyDescriptor(handlers, local)?.value;
      if (typeof run !== 'function') return;
      edit.handlers.set(id, run);
    }
  } else {
    if (typeof change.component !== 'function') return;
    edit.component = change.component as PanelDef['component'];
  }
  if (loading) {
    stagedEdits.set(stub, { ...stagedEdits.get(stub), ...edit });
    return;
  }
  const next = editedBuiltin(current, edit);
  if (next !== current) publishUpdate(current, next);
}

function editedBuiltin(owner: PluginDef, edit: BuiltinEdits): PluginDef {
  if (edit.handlers) {
    const commands = { ...owner.commands };
    for (const [id, run] of edit.handlers) {
      if (!commands[id]) return owner;
      commands[id] = { ...commands[id], run };
    }
    owner = { ...owner, commands };
  }
  const panel = owner.panels?.[0];
  if (!edit.component || !panel || panel.id !== owner.id) return owner;
  return trialPanel(owner, panel.id, edit.component);
}

function editable(owner: PluginDef) {
  return import.meta.env.DEV && currentPlugin(owner.id) === owner && !isPluginPending(owner.id);
}

type Handler = CommandDef['run'];
interface ViewSlot<Props extends object> {
  read(plugin: PluginDef): ComponentType<Props> | undefined;
  write(plugin: PluginDef, renderer: ComponentType<Props>): PluginDef;
}

// A candidate owns one view slot. The current plugin definition may have
// changed independently since the trial began. Restore only this slot,
// preserving other pending views, already accepted edits and subscriptions.
function trialView<Props extends object>(
  id: string,
  slot: ViewSlot<Props>,
  Body: ComponentType<Props>,
  notify?: (owner: PluginDef) => void,
  pair?: { id: string; run: Handler; dispatch: Handler },
): ComponentType<Props> {
  let committed = false;
  return class Trial extends Component<Props, { failed: boolean }> {
    readonly lifetime = pluginHost.lifetime(id);
    state = { failed: false };
    current() {
      if (!this.lifetime || this.lifetime !== pluginHost.lifetime(id)) return;
      const owner = currentPlugin(id);
      if (owner && slot.read(owner) === Trial && pluginOn(owner)) return owner;
    }
    static getDerivedStateFromError(error: unknown) {
      if (committed) throw error;
      return { failed: true };
    }
    componentDidMount() {
      if (this.state.failed || !this.current()) return;
      committed = true;
      acceptedBodies!.set(Trial, Body);
      if (pair) acceptedHandlers!.set(pair.dispatch, pair.run);
    }
    componentDidCatch() {
      const owner = this.current();
      if (committed || !owner) return;
      const previous = acceptedBodies!.get(Trial) as ComponentType<Props>;
      let recovered = slot.write(owner, previous);
      const command = pair && owner.commands?.[pair.id];
      if (pair && command?.run === pair.dispatch) {
        recovered = {
          ...recovered,
          commands: { ...owner.commands, [pair.id]: { ...command, run: acceptedHandlers!.get(pair.dispatch)! } },
        };
      }
      publishUpdate(owner, recovered, notify);
    }
    render() {
      return this.state.failed || !this.current() ? null : createElement(Body, this.props);
    }
  };
}

function replaceBody<Props extends object>(
  owner: PluginDef,
  slot: ViewSlot<Props>,
  Body: ComponentType<Props>,
  notify?: (owner: PluginDef) => void,
  pair?: { id: string; run: Handler; dispatch: Handler },
) {
  const previous = slot.read(owner)!;
  const Trial = trialView(owner.id, slot, Body, notify, pair);
  acceptedBodies!.set(Trial, acceptedBodies!.get(previous) ?? previous);
  return slot.write(owner, Trial);
}

function trialPanel(
  owner: PluginDef,
  id: string,
  component: PanelDef['component'],
  notify?: (owner: PluginDef) => void,
  pair?: { id: string; run: Handler; dispatch: Handler },
) {
  return replaceBody<object>(
    owner,
    {
      read: (p) => p.panels?.find((panel) => panel.id === id)?.component,
      write: (p, component) => ({ ...p, panels: p.panels!.map((panel) => (panel.id === id ? { ...panel, component } : panel)) }),
    },
    component,
    notify,
    pair,
  );
}

/** The command stays at the last accepted implementation until the
 * replacement panel mounts. A separately edited command has its own life. */
export function updatePanelCommand(
  owner: PluginDef,
  panelId: string,
  component: PanelDef['component'],
  commandId: string,
  run: Handler,
  restored?: (owner: PluginDef) => void,
): PluginDef {
  if (!editable(owner) || !pluginOn(owner) || typeof component !== 'function' || typeof run !== 'function') return owner;
  const command = owner.commands?.[commandId];
  if (!command || owner.panels?.filter((p) => p.id === panelId).length !== 1) return owner;
  const dispatch: Handler = (...args) => acceptedHandlers!.get(dispatch)!(...args);
  acceptedHandlers!.set(dispatch, acceptedHandlers!.get(command.run) ?? command.run);
  const trial = trialPanel(owner, panelId, component, restored, { id: commandId, run, dispatch });
  return publishUpdate(owner, { ...trial, commands: { ...owner.commands, [commandId]: { ...command, run: dispatch } } });
}

export function updatePreviewBody(owner: PluginDef, language: string, Body: unknown, notify: (owner: PluginDef) => void) {
  if (!editable(owner) || typeof Body !== 'function' || owner.editorPreviews?.filter((p) => p.language === language).length !== 1) return;
  const trial = replaceBody<ComponentProps<EditorPreview['Body']>>(
    owner,
    {
      read: (p) => p.editorPreviews?.find((entry) => entry.language === language)?.Body,
      write: (p, Body) => ({
        ...p,
        editorPreviews: p.editorPreviews!.map((entry) => (entry.language === language ? { ...entry, Body } : entry)),
      }),
    },
    Body as EditorPreview['Body'],
    notify,
  );
  publishUpdate(owner, trial, notify);
}

export function updatePaneBody(owner: PluginDef, kind: string, Body: unknown, notify: (owner: PluginDef) => void) {
  if (
    !editable(owner) ||
    !pluginOn(owner) ||
    typeof Body !== 'function' ||
    !Object.hasOwn(owner.paneViews ?? {}, kind) ||
    !owner.paneViews?.[kind]?.component
  )
    return;
  const trial = replaceBody<ComponentProps<PaneViewDef['component']>>(
    owner,
    {
      read: (p) => p.paneViews?.[kind]?.component,
      write: (p, component) => {
        const prior = p.paneViews![kind];
        const next = { ...prior, component };
        paneMetadata!.set(next, paneSource(prior));
        return { ...p, paneViews: { ...p.paneViews, [kind]: next } };
      },
    },
    Body as PaneViewDef['component'],
    notify,
  );
  publishUpdate(owner, trial, notify);
}
