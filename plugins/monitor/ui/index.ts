// The System Monitor & Task Manager plugin
// (docs/features/34-system-monitor.md):
//  - Dashboard mode: Cmd+hover on any machine in the left sidebar AND a
//    bottom-right status bar button whose menu floats upward, both rendering
//    the same live CPU / memory / per-GPU / network / disk card.
//  - Task Manager mode: right-sidebar panel (and workspace pane/tab) showing
//    a searchable process list with parent→child Tree View and Flat List.
import type { PluginDef } from '@host/contributions';
import { manifestBase } from '@host/manifest';
import { processContext } from './context';
import { monitorManifest } from './manifest';
import { MachineHoverMonitor, MonitorStatusItem } from './StatusItem';
import { TaskManagerPanel } from './TaskManagerPanel';
import { bindMonitor, openTaskManagerTab } from './state';
import './monitor.css';

export const monitorPlugin: PluginDef = {
  ...manifestBase(monitorManifest, { widgets: { monitor: MonitorStatusItem } }),
  activate: (ctx) => bindMonitor(ctx.signal),
  panels: [{ ...monitorManifest.panels[0], component: TaskManagerPanel }],
  overlays: [{ ...monitorManifest.overlays[0], component: MachineHoverMonitor }],
  newTabItems: () => [{ ...monitorManifest.newTabItems[0], run: (m) => void openTaskManagerTab(m) }],
  agentContext: processContext,
};
