import { registerMachineCleanup } from '../../../backend/plugin-api/store.ts';
import type { DB } from '../../../backend/plugin-api/store.ts';

function dropBindings(id: '?' | 'NEW.machine') {
  return [
    `UPDATE whiteboards SET revision=revision+1, bindings_version=bindings_version+1
      WHERE id IN (SELECT board_id FROM whiteboard_workspaces WHERE machine=${id})`,
    `DELETE FROM whiteboard_workspaces WHERE machine=${id}`,
  ] as const;
}

export function trackMachines(db: DB) {
  registerMachineCleanup(db, dropBindings('NEW.machine').join(';') + ';');
}

export function unbindMachine(db: DB, machine: string) {
  const [update, remove] = dropBindings('?');
  return db.update(() => {
    db.run(update, machine);
    return Number(db.run(remove, machine).changes);
  });
}
