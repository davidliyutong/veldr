// What a connecting machine's dial is doing (MachineState.deploy), as a long
// task of the window (the kit's ui/tasks.ts, as uploads and downloads are):
// its step as the title, and for the upload of its node how much of how
// much, with the speed and time left the kit measures; moving for a step of
// unknown length. It is registered while the machine connects with a
// deploy, whether or not anything shows it, and goes once the machine no
// longer does (ready, failed, stopped). TaskProgress draws it under the
// machine where the machine is shown (the sidebar's row, the machine's
// settings), in place of the machine's state, which its step says. It has
// no Cancel: the machine's Stop ends it (at the end of its first line in
// the sidebar). A step that changes registers it anew, so the upload's
// speed does not stay with the steps after it.
import { shareResident } from '@host/resident';
import type { ReactNode } from 'react';
import { t } from '@host/i18n';
import { deployText, type MachineState } from '@host/machine';
import { useStore } from '@host/windowState';
import { TaskProgress } from '@workspace/ui/TaskProgress';
import { registerTask, tasks, useTask, type TaskHandle, type TaskInit } from '@workspace/ui/tasks';

export const deployTaskId = (m: string) => `deploy:${m}`;

/** A deploying machine's task, or none while it is not deploying. */
export function deployTask(x: MachineState): TaskInit | undefined {
  const d = x.status === 'connecting' ? x.deploy : undefined;
  if (!d) return undefined;
  const upload = d.step === 'upload' && !!d.total;
  return {
    id: deployTaskId(x.id),
    // A step of a newer hub has no words here: the machine's state says it.
    title: deployText(d) || t('machine.connecting'),
    done: upload ? Math.min(d.sent ?? 0, d.total!) : undefined,
    total: upload ? d.total : undefined,
    unit: 'bytes',
  };
}

export const installDeployProgress = shareResident((own) => {
  /** The tasks of the deploying machines, with the step each was registered at. */
  const kept = new Map<string, { handle: TaskHandle; step: string }>();

  function sync(machines: Readonly<Record<string, MachineState>>) {
    const seen = new Set<string>();
    const registered = new Set(tasks().map((x) => x.id));
    for (const x of Object.values(machines)) {
      const init = deployTask(x);
      if (!init) continue;
      seen.add(x.id);
      const step = x.deploy!.step;
      const had = kept.get(x.id);
      if (had && had.step === step && registered.has(init.id!))
        had.handle.update({
          title: init.title,
          done: init.done,
          total: init.total,
        });
      else {
        had?.handle.remove();
        kept.set(x.id, { handle: registerTask(init), step });
      }
    }
    for (const [id, k] of kept) {
      if (seen.has(id)) continue;
      k.handle.done();
      kept.delete(id);
    }
  }

  own(() => {
    for (const task of kept.values()) task.handle.remove();
    kept.clear();
  });
  own(
    useStore.subscribe((s, prev) => {
      if (s.machines !== prev.machines) sync(s.machines);
    }),
  );
  sync(useStore.getState().machines);
});

/** Machine m's deploy where the machine is shown, what ends it (action:
 * the machine's Stop) at the end of its first line; nothing while it does
 * not deploy. */
export function DeployProgress({ m, action }: { m: string; action?: ReactNode }) {
  const task = useTask(deployTaskId(m));
  if (!task) return null;
  return (
    <div className="deploy-progress">
      <TaskProgress task={task} action={action} />
    </div>
  );
}
