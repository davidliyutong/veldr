// The desktop mounts its built-in renderer before the first workspace.
// Terminal sessions and the shared emulator outlive any individual view.
import { residentView } from '../core/residentView';

export interface TerminalViewProps {
  m: string;
  terminal: string;
  /** The tab's focused terminal. */
  focused: boolean;
  /** A press in the terminal focuses it in the layout. */
  onActivate(): void;
  /** False for a terminal kept mounted while its tab is not shown
   * (keptPanes.ts): it takes its output and draws nothing. */
  shown?: boolean;
}

export const { register: registerTerminalRenderer, Renderer: TerminalView } = residentView<TerminalViewProps>('terminal renderer');
