// What a process gives a coding agent it is handed to (Hand to Agent and
// the context basket, docs/features/07-agent-native-workflow.md): its
// command line and state as the machine lists them when it is handed (the
// task manager's list may be seconds old), never a signal or anything
// else of it.
import type { AgentContextDef } from '@host/contributions';
import { hasMessage, t, type MessageKey } from '@host/i18n';
import { useStore } from '@host/windowState';
import { monitorApi, type ProcessInfo } from './api';
import { useMonitor } from './state';

const mib = (n: number) => `${Math.round(n / (1 << 20))} MiB`;

/** A process's state as the task manager names it. */
function stateName(state: string): string {
  const k = `monitor.tm.state.${state.charAt(0)}`;
  return hasMessage(k) ? `${t(k as MessageKey)} (${state})` : state;
}

/** What the agent reads of a process. */
export function processText(p: ProcessInfo, machine?: string): string {
  const head = t('monitor.context.process', { pid: p.pid, name: p.name });
  const rows: [MessageKey, string | undefined][] = [
    ['monitor.tm.colCommand', p.command || p.name],
    ['monitor.tm.colState', p.state ? stateName(p.state) : undefined],
    ['monitor.tm.colUser', p.user],
    ['monitor.tm.colCpu', `${p.cpuPct.toFixed(1)}%`],
    ['monitor.tm.colMem', mib(p.rssBytes)],
    ['monitor.context.elapsed', p.elapsed],
    ['monitor.context.parent', String(p.ppid)],
    ['monitor.context.cwd', p.cwd],
    ['monitor.context.machine', machine],
  ];
  return [head, ...rows.filter(([, v]) => v).map(([k, v]) => `- ${t(k)}: ${k === 'monitor.tm.colCommand' ? `\`${v}\`` : v}`)].join('\n');
}

export const processContext: AgentContextDef = {
  process: {
    async read(ref, o) {
      const { processes } = await monitorApi.processes(ref.m, o.signal);
      const p = processes.find((x) => x.pid === ref.pid);
      if (!p) return undefined;
      const machine = ref.m !== o.target ? useStore.getState().machines[ref.m]?.label || ref.m : undefined;
      return { text: processText(p, machine) };
    },
    label(ref) {
      const p = useMonitor.getState().machines[ref.m]?.processes?.processes.find((x) => x.pid === ref.pid);
      return p ? `${p.name} (${p.pid})` : undefined;
    },
  },
};
