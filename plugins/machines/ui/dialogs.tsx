import { lazy, Suspense } from 'react';
import { useMachineDialog } from './dialogState';

const AuthDialog = lazy(() => import('./AuthDialog').then((m) => ({ default: m.AuthDialog })));
const AddMachineDialog = lazy(() => import('./AddMachineDialog').then((m) => ({ default: m.AddMachineDialog })));

export function MachineDialogs() {
  const dialog = useMachineDialog();
  if (dialog.kind === 'closed') return null;
  return <Suspense fallback={null}>{dialog.kind === 'add' ? <AddMachineDialog /> : <AuthDialog />}</Suspense>;
}
