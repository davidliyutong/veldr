// Built-in Activity Output plugin: always on, placed in the bottom Dock by
// default (Cmd+J / Ctrl+Shift+J), exposing OutputService for other plugins and
// core components to log structured diagnostics or open a specific channel.
import { TerminalSquare } from 'lucide-react';
import { initDesktopDiagnostics, recordUiDiagnostic, setSelectedDiagnosticChannel } from '../../diagnostics';
import { panelPlace, useStore } from '../../state/store';
import type { PluginDef } from '../api';
import { OutputService } from '../platform';
import { OutputPanel } from './OutputPanel';

export const OUTPUT_PANEL = 'output';

let stopShell: (() => void) | undefined;

export const outputPlugin: PluginDef = {
  id: 'output',
  title: 'output.title',
  description: 'output.description',
  icon: TerminalSquare,
  enableSetting: null,
  activationEvents: ['onStartupFinished', 'onService:output.diagnostics'],
  panels: [
    {
      id: OUTPUT_PANEL,
      title: 'output.title',
      icon: TerminalSquare,
      component: OutputPanel,
      command: 'view.panel.output',
      defaultPlace: 'bottom',
    },
  ],
  activate(ctx) {
    stopShell?.();
    stopShell = initDesktopDiagnostics();
    ctx.disposables.add(
      ctx.services.provide(OutputService, {
        open(channel?: string) {
          if (channel) setSelectedDiagnosticChannel(channel);
          const s = useStore.getState();
          if (panelPlace(OUTPUT_PANEL, s.panelPlaces) === 'bottom') {
            s.setDock(OUTPUT_PANEL);
          } else {
            s.setPanel(OUTPUT_PANEL);
          }
        },
        log(entry) {
          recordUiDiagnostic({ ...entry, level: entry.level ?? 'info' });
        },
      }),
    );
  },
  deactivate() {
    stopShell?.();
    stopShell = undefined;
  },
};
